import { ApiError, type RouteDef, type RouteName, type Routes, routes } from "@glanis/api-contract";
import { CanonicalizationError, parseJson } from "@glanis/domain";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import type { z } from "zod";
import { DomainError } from "../errors";
import { devClinicians, getHostedOrganization, listOrganizations } from "../repos/organizations";
import { listPatients } from "../repos/patients";
import { authenticateClinician, authenticateDevice } from "../services/auth";
import * as clinical from "../services/clinical";
import * as consent from "../services/consent";
import type { ClinicianPrincipal, DevicePrincipal, NodeDeps } from "../services/context";
import { ingestDelivery } from "../services/delivery";
import { pullFeed } from "../services/feed";
import * as linking from "../services/linking";

export interface AppOptions {
  /** Exposes development endpoints (the seeded clinician token list). */
  dev: boolean;
  corsOrigin: string | string[];
}

type Body<R> = R extends { body: z.ZodType } ? z.output<R["body"]> : undefined;
type Query<R> = R extends { query: z.ZodType } ? z.output<R["query"]> : undefined;
type Principal<R> = R extends { auth: "clinician" }
  ? ClinicianPrincipal
  : R extends { auth: "device" }
    ? DevicePrincipal
    : undefined;

interface HandlerInput<R> {
  params: Record<string, string>;
  body: Body<R>;
  query: Query<R>;
  principal: Principal<R>;
}

type Handlers = {
  [K in RouteName]: (input: HandlerInput<Routes[K]>) => Promise<z.input<Routes[K]["response"]>>;
};

const bearer = (c: Context) => c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];

class ValidationError extends Error {
  constructor(readonly issues: unknown) {
    super("Request does not match the API contract");
  }
}

export function createApp(deps: NodeDeps, options: AppOptions) {
  const handlers: Handlers = {
    health: async () => ({ ok: true as const }),
    directory: async () => ({
      nodeId: deps.nodeId,
      organizations: (await listOrganizations(deps.db)).map(({ id, name, publicKey }) => ({ id, name, publicKey })),
    }),
    devClinicians: async () => {
      if (!options.dev) throw new DomainError(404, "not_found", "Not found");
      return { clinicians: await devClinicians(deps.db) };
    },
    me: async ({ principal: p }) => {
      const org = await getHostedOrganization(deps.db, p.organizationId);
      return {
        id: p.clinicianId,
        displayName: p.displayName,
        role: p.role,
        organization: { id: org.id, name: org.name, publicKey: org.publicKey },
      };
    },
    listPatients: async ({ principal: p }) => ({ patients: await listPatients(deps.db, p.organizationId) }),
    registerPatient: ({ principal, body }) => linking.registerPatient(deps, principal, body),
    issueLinkCode: ({ principal, params }) => linking.issueLinkCode(deps, principal, params.subject as string),
    createDraft: ({ principal, params, body }) => clinical.createDraft(deps, principal, params.subject as string, body),
    updateDraft: ({ principal, params, body }) => clinical.editDraft(deps, principal, params.draftId as string, body),
    signOffDraft: ({ principal, params }) => clinical.signOff(deps, principal, params.draftId as string),
    chart: ({ principal, params }) => clinical.chart(deps, principal, params.subject as string),
    createAccessRequest: ({ principal, params, body }) =>
      consent.createAccessRequest(deps, principal, params.subject as string, body),
    openReceived: ({ principal, params }) => clinical.openReceived(deps, principal, params.versionId as string),
    link: ({ body }) => linking.linkDevice(deps, body),
    feed: ({ principal, query }) => pullFeed(deps, principal, query.after),
    putManifest: ({ principal, body }) => consent.putManifest(deps, principal, body.manifest),
    submitGrant: ({ principal, body }) => consent.applyGrant(deps, principal, body.grant),
    submitRevocation: ({ principal, body }) => consent.revokeGrant(deps, principal, body.revocation),
    submitDecline: ({ principal, body }) => consent.declineRequest(deps, principal, body.decline),
    deliver: ({ principal, body }) => ingestDelivery(deps, principal, body.grantId, body.bundles),
  };

  const app = new Hono();
  app.use(
    "*",
    cors({
      origin: options.corsOrigin,
      allowHeaders: ["authorization", "content-type"],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "OPTIONS"],
      maxAge: 600,
    }),
  ); // Bound request bodies before parsing: deliveries carry records, everything else is small.
  const tooLarge = (c: Context) =>
    c.json({ error: { code: "payload_too_large", message: "Request body too large" } }, 413);
  app.use("/v1/deliveries", bodyLimit({ maxSize: 32 * 1024 * 1024, onError: tooLarge }));
  app.use("*", async (c, next) =>
    c.req.path === "/v1/deliveries" ? next() : bodyLimit({ maxSize: 256 * 1024, onError: tooLarge })(c, next),
  );

  for (const name of Object.keys(routes) as RouteName[]) {
    const route: RouteDef = routes[name];
    app.on(route.method, route.path, async (c) => {
      const principal =
        route.auth === "clinician"
          ? await authenticateClinician(deps.db, bearer(c))
          : route.auth === "device"
            ? await authenticateDevice(deps.db, bearer(c))
            : undefined;
      let body: unknown;
      if (route.body) {
        // Strict I-JSON before anything else sees the body: a duplicated member name must be
        // refused, not resolved last-wins as JSON.parse does (ADR-0009 §4).
        let raw: unknown;
        try {
          raw = parseJson(new Uint8Array(await c.req.arrayBuffer()));
        } catch (error) {
          if (!(error instanceof CanonicalizationError)) throw error;
          throw new ValidationError([{ code: error.reason, path: error.path, message: error.message }]);
        }
        const parsed = route.body.safeParse(raw);
        if (!parsed.success) throw new ValidationError(parsed.error.issues);
        body = parsed.data;
      }
      let query: unknown;
      if (route.query) {
        const parsed = route.query.safeParse(c.req.query());
        if (!parsed.success) throw new ValidationError(parsed.error.issues);
        query = parsed.data;
      }
      const handler = handlers[name] as (input: HandlerInput<RouteDef>) => Promise<unknown>;
      const result = await handler({
        params: c.req.param() as Record<string, string>,
        body,
        query,
        principal,
      } as never);
      // Always send the contract's parse of the result: fields the contract doesn't name never leave the node.
      return c.json(route.response.parse(result) as object, 200);
    });
  }

  app.notFound((c) => c.json({ error: { code: "not_found", message: "No such route" } }, 404));
  app.onError((err, c) => {
    if (err instanceof DomainError) {
      return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status);
    }
    if (err instanceof ValidationError) {
      return c.json({ error: { code: "bad_request", message: err.message, details: err.issues } }, 400);
    }
    if (err instanceof ApiError) {
      return c.json({ error: { code: err.code, message: err.message } }, 502);
    }
    console.error(err);
    return c.json({ error: { code: "internal", message: "Internal error" } }, 500);
  });
  return app;
}
