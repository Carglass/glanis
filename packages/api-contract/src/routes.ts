import { z } from "zod";
import {
  accessRequest,
  auditCheckpoint,
  categoryId,
  clinicianLabel,
  deliveryBundle,
  discoveryManifest,
  feedEntry,
  grant,
  linkStatement,
  purpose,
  recordContent,
  recordVersion,
  requestDecline,
  revocation,
  signed,
} from "./schemas";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH";
/** Who may call a route: anyone, an authenticated clinician, or a linked patient device. */
export type RouteAuth = "none" | "clinician" | "device";

export interface RouteDef {
  method: HttpMethod;
  path: string;
  auth: RouteAuth;
  body?: z.ZodType;
  query?: z.ZodType;
  response: z.ZodType;
}

const organizationSummary = z.object({ id: z.string(), name: z.string(), publicKey: z.string() });

const clinician = z.object({
  id: z.string(),
  displayName: z.string(),
  role: z.string(),
  organization: organizationSummary,
});

const patient = z.object({
  subject: z.string(),
  displayName: z.string(),
  birthDate: z.string(),
  linked: z.boolean(),
  createdAt: z.string(),
});

const draft = z.object({
  id: z.string(),
  subject: z.string(),
  category: categoryId,
  labels: z.array(clinicianLabel),
  content: recordContent,
  updatedAt: z.string(),
});

const draftInput = z.object({
  category: categoryId,
  labels: z.array(clinicianLabel).default([]),
  content: recordContent,
});

/** Received records are listed with metadata only: listing is not access (ADR-0003 §7). */
const receivedSummary = z.object({
  versionId: z.string(),
  recordId: z.string(),
  category: categoryId,
  sourceOrganization: z.object({ id: z.string(), name: z.string() }),
  signedOffAt: z.string(),
  receivedAt: z.string(),
});

const grantSummary = z.object({
  id: z.string(),
  categories: z.array(categoryId),
  includeSensitive: z.array(clinicianLabel),
  clinicianId: z.string().nullable(),
  status: z.enum(["active", "revoked", "expired", "replaced"]),
  issuedAt: z.string(),
  expiresAt: z.string(),
  deliveredCount: z.number().int(),
  lastDeliveryAt: z.string().nullable(),
});

const requestSummary = z.object({
  id: z.string(),
  categories: z.array(categoryId),
  sensitivityScopes: z.array(clinicianLabel),
  purpose,
  requestedDurationDays: z.number().int(),
  status: z.enum(["pending", "declined", "granted"]),
  createdAt: z.string(),
  requester: z.string(),
});

export const routes = {
  // ── Public ────────────────────────────────────────────────────────────
  health: { method: "GET", path: "/v1/health", auth: "none", response: z.object({ ok: z.literal(true) }) },
  directory: {
    method: "GET",
    path: "/v1/directory",
    auth: "none",
    response: z.object({ nodeId: z.string(), organizations: z.array(organizationSummary) }),
  },
  devClinicians: {
    method: "GET",
    path: "/v1/dev/clinicians",
    auth: "none",
    response: z.object({
      clinicians: z.array(z.object({ token: z.string(), displayName: z.string(), organizationName: z.string() })),
    }),
  },

  // ── Clinician ─────────────────────────────────────────────────────────
  me: { method: "GET", path: "/v1/me", auth: "clinician", response: clinician },
  listPatients: {
    method: "GET",
    path: "/v1/patients",
    auth: "clinician",
    response: z.object({ patients: z.array(patient) }),
  },
  registerPatient: {
    method: "POST",
    path: "/v1/patients",
    auth: "clinician",
    body: z.object({ displayName: z.string().min(1).max(200), birthDate: z.iso.date() }),
    response: patient,
  },
  issueLinkCode: {
    method: "POST",
    path: "/v1/patients/:subject/link-codes",
    auth: "clinician",
    response: z.object({ code: z.string(), expiresAt: z.string() }),
  },
  createDraft: {
    method: "POST",
    path: "/v1/patients/:subject/drafts",
    auth: "clinician",
    body: draftInput,
    response: draft,
  },
  updateDraft: {
    method: "PUT",
    path: "/v1/drafts/:draftId",
    auth: "clinician",
    body: draftInput,
    response: draft,
  },
  signOffDraft: {
    method: "POST",
    path: "/v1/drafts/:draftId/sign-off",
    auth: "clinician",
    response: recordVersion,
  },
  chart: {
    method: "GET",
    path: "/v1/patients/:subject/chart",
    auth: "clinician",
    response: z.object({
      patient,
      records: z.array(recordVersion),
      drafts: z.array(draft),
      received: z.array(receivedSummary),
      grants: z.array(grantSummary),
      manifest: z.object({ categories: z.array(categoryId), issuedAt: z.string() }).nullable(),
      requests: z.array(requestSummary),
    }),
  },
  createAccessRequest: {
    method: "POST",
    path: "/v1/patients/:subject/access-requests",
    auth: "clinician",
    body: z.object({
      categories: z.array(categoryId),
      sensitivityScopes: z.array(clinicianLabel).default([]),
      purpose,
      requestedDurationDays: z.number().int().min(1).max(365),
    }),
    response: requestSummary,
  },
  openReceived: {
    method: "GET",
    path: "/v1/received/:versionId",
    auth: "clinician",
    response: z.object({
      version: recordVersion,
      sourceOrganization: z.object({ id: z.string(), name: z.string() }),
      grantId: z.string(),
    }),
  },

  // ── Patient device ────────────────────────────────────────────────────
  link: {
    method: "POST",
    path: "/v1/links",
    auth: "none",
    body: z.object({ code: z.string().min(4).max(64), patientKey: z.string().regex(/^[0-9a-f]{64}$/) }),
    response: z.object({
      organization: organizationSummary,
      nodeId: z.string(),
      subject: z.string(),
      linkStatement: signed(linkStatement),
      deviceToken: z.string(),
    }),
  },
  feed: {
    method: "GET",
    path: "/v1/feed",
    auth: "device",
    query: z.object({ after: z.coerce.number().int().nonnegative().default(0) }),
    response: z.object({ entries: z.array(feedEntry), checkpoint: signed(auditCheckpoint) }),
  },
  putManifest: {
    method: "PUT",
    path: "/v1/manifest",
    auth: "device",
    body: z.object({ manifest: signed(discoveryManifest) }),
    response: z.object({ appliedAt: z.string() }),
  },
  submitGrant: {
    method: "POST",
    path: "/v1/grants",
    auth: "device",
    body: z.object({ grant: signed(grant) }),
    response: z.object({ appliedAt: z.string() }),
  },
  submitRevocation: {
    method: "POST",
    path: "/v1/revocations",
    auth: "device",
    body: z.object({ revocation: signed(revocation) }),
    response: z.object({ appliedAt: z.string(), sealed: z.array(z.string()), deleted: z.array(z.string()) }),
  },
  submitDecline: {
    method: "POST",
    path: "/v1/declines",
    auth: "device",
    body: z.object({ decline: signed(requestDecline) }),
    response: z.object({ appliedAt: z.string() }),
  },
  deliver: {
    method: "POST",
    path: "/v1/deliveries",
    auth: "device",
    body: z.object({ grantId: z.string(), bundles: z.array(deliveryBundle).max(500) }),
    response: z.object({
      accepted: z.array(z.string()),
      rejected: z.array(z.object({ versionId: z.string(), reasons: z.array(z.string()) })),
    }),
  },
} as const satisfies Record<string, RouteDef>;

export type Routes = typeof routes;
export type RouteName = keyof Routes;

export { accessRequest };
