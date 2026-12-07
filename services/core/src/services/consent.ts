import type { AccessRequestInput, Conflict, Forbidden, Invalid, NotFound, Unauthorized } from "@glanis/api-contract";
import {
  type AccessRequest,
  Crypto,
  type CryptoShape,
  type DiscoveryManifest,
  type Grant,
  hashCanonical,
  isSignedBy,
  newId,
  type OrganizationId,
  type RequestDecline,
  RequestId,
  type Revocation,
  type Signed,
  type Subject,
  signingInput,
  TAXONOMY_VERSION,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSigner, OrgSignerError } from "../crypto/org-signer";
import { conflict, forbidden, invalid, notFound, unauthorized } from "../errors";
import { appendAudit } from "../repos/audit";
import {
  dueForExpiryForOrg,
  endGrant,
  getGrant,
  getManifest,
  getRequest,
  insertGrant,
  insertRequest,
  listGrants,
  setRequestStatus,
  upsertManifest,
} from "../repos/consent";
import { appendFeed } from "../repos/feed";
import { careTeam, getHostedOrganization, listOrganizations } from "../repos/organizations";
import { getLink, getPatient, isValidDeviceTokenHash } from "../repos/patients";
import {
  type ClinicianPrincipal,
  CurrentDeviceTokenHash,
  DAY_MS,
  type DevicePrincipal,
  nowIso,
  orgRead,
  orgTransaction,
} from "./context";
import { signAsOrganization } from "./org-keys";
import { type HoldingChanges, reconcileHoldings } from "./retention";

const patientActor = (d: DevicePrincipal) => ({ kind: "patient" as const, id: d.subject });

/** Patient-signed objects must be about the caller's own link, signed with its key (K_O). Runs BEFORE orgTransaction. */
function checkPatientSigned(
  crypto: CryptoShape,
  device: DevicePrincipal,
  signed: Signed<{ type: string; patientRef: string }>,
  organizationId?: string,
): Effect.Effect<void, Forbidden | Invalid> {
  if (signed.body.patientRef !== device.subject) return Effect.fail(forbidden("Object is about another patient"));
  if (organizationId !== undefined && organizationId !== device.organizationId) {
    return Effect.fail(forbidden("Object is addressed to another organization"));
  }
  if (!isSignedBy(crypto, signed, device.patientKey)) return Effect.fail(invalid("Patient signature is invalid"));
  return Effect.void;
}

/**
 * Re-checks inside `orgTransaction` (with `FOR SHARE`) that the device credential has not been
 * revoked and the subject's current key still matches what was verified outside the lock (ADR-0009 §9).
 */
const assertCurrentDeviceLink = (
  device: DevicePrincipal,
): Effect.Effect<import("../repos/patients").PatientLink, Unauthorized | Invalid | SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const tokenHash = yield* CurrentDeviceTokenHash;
    const link = yield* getLink(device.organizationId, device.subject, { lock: "share" });
    if (!link || link.deviceRevokedAt !== null) {
      return yield* unauthorized("Device credential has been revoked");
    }
    if (tokenHash !== undefined && !isValidDeviceTokenHash(link, tokenHash)) {
      return yield* unauthorized("Device credential is no longer valid");
    }
    if (link.patientKey !== device.patientKey) {
      return yield* invalid("Patient signature does not match current linked key");
    }
    return link;
  });

const ack = (d: DevicePrincipal, objectType: string, id: string, at: string) =>
  appendFeed(d.organizationId, d.subject, "consent-ack", { objectType, id, appliedAt: at }, at);

/** The patient's discovery manifest for this organization (ADR-0003 §3). */
export const putManifest = (
  device: DevicePrincipal,
  manifest: Signed<DiscoveryManifest>,
): Effect.Effect<
  { appliedAt: string },
  Forbidden | Invalid | Conflict | Unauthorized | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    // Verify signature outside orgTransaction (ADR-0009 §9).
    yield* checkPatientSigned(crypto, device, manifest, manifest.body.organizationId);
    if (manifest.body.taxonomyVersion !== TAXONOMY_VERSION) return yield* invalid("Unknown taxonomy version");
    const manifestHash = hashCanonical(crypto, manifest.body);
    return yield* orgTransaction(
      device.organizationId,
      Effect.gen(function* () {
        yield* assertCurrentDeviceLink(device);
        const at = yield* nowIso;
        // Manifests apply in issue order. Re-sending the current one is a no-op; an older one is refused.
        if (!(yield* upsertManifest(manifest))) {
          const current = yield* getManifest(device.organizationId, device.subject);
          if (current && hashCanonical(crypto, current.body) === manifestHash) return { appliedAt: at };
          return yield* conflict("A newer discovery manifest is already applied");
        }
        yield* appendAudit(device.organizationId, {
          type: "manifest-updated",
          at,
          actor: patientActor(device),
          subject: device.subject,
          details: { categories: manifest.body.categories },
        });
        yield* ack(device, "manifest", manifest.body.issuedAt, at);
        return { appliedAt: at };
      }),
    );
  });

export const createAccessRequest = (
  c: ClinicianPrincipal,
  subject: string,
  input: AccessRequestInput,
): Effect.Effect<
  {
    id: RequestId;
    categories: readonly import("@glanis/domain").CategoryId[];
    sensitivityScopes: readonly import("@glanis/domain").ClinicianLabel[];
    purpose: AccessRequestInput["purpose"];
    requestedDurationDays: number;
    status: "pending";
    createdAt: string;
    requester: string;
  },
  NotFound | Conflict | Invalid | SqlError | OrgSignerError,
  SqlClient.SqlClient | Crypto | OrgSigner
> =>
  orgTransaction(
    c.organizationId,
    Effect.gen(function* () {
      const patient = yield* getPatient(c.organizationId, subject);
      if (!patient) return yield* notFound("Patient");
      // A care relationship (link) is a prerequisite for discovery and requests (ADR-0003 §2).
      if (!patient.linked) return yield* conflict("The patient has not linked their app to this organization yet");
      const at = yield* nowIso;
      // Named categories must come from the patient's current manifest; an empty list is an open request (§4).
      if (input.categories.length > 0) {
        const manifest = yield* getManifest(c.organizationId, subject);
        const offered = new Set(manifest?.body.categories ?? []);
        const unknown = input.categories.filter((cat) => !offered.has(cat));
        if (unknown.length) {
          return yield* invalid("Categories are not in the patient's discovery manifest", { categories: unknown });
        }
      }
      const org = yield* getHostedOrganization(c.organizationId);
      const body: AccessRequest = {
        type: "access-request",
        id: RequestId.make(newId()),
        organizationId: org.id,
        patientRef: patient.subject,
        requester: { clinicianId: c.clinicianId, displayName: c.displayName, role: c.role },
        categories: [...new Set(input.categories)],
        sensitivityScopes: [...new Set(input.sensitivityScopes)],
        purpose: input.purpose,
        requestedDurationDays: input.requestedDurationDays,
        createdAt: at,
      };
      const request = yield* signAsOrganization(org.id, body);
      yield* insertRequest(request);
      yield* appendFeed(org.id, subject, "access-request", request, at, {
        signedBytes: signingInput(body),
        signatures: request.signatures,
      });
      yield* appendAudit(org.id, {
        type: "request-created",
        at,
        actor: { kind: "clinician", id: c.clinicianId },
        subject: patient.subject,
        details: { requestId: body.id, categories: body.categories },
      });
      return {
        id: body.id,
        categories: body.categories,
        sensitivityScopes: body.sensitivityScopes,
        purpose: body.purpose,
        requestedDurationDays: body.requestedDurationDays,
        status: "pending" as const,
        createdAt: body.createdAt,
        requester: body.requester.displayName,
      };
    }),
  );

export const declineRequest = (
  device: DevicePrincipal,
  decline: Signed<RequestDecline>,
): Effect.Effect<
  { appliedAt: string },
  Forbidden | Invalid | NotFound | Conflict | Unauthorized | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    yield* checkPatientSigned(crypto, device, decline, decline.body.organizationId);
    const appliedAt = yield* orgTransaction(
      device.organizationId,
      Effect.gen(function* () {
        yield* assertCurrentDeviceLink(device);
        const at = yield* nowIso;
        const r = yield* getRequest(device.organizationId, decline.body.requestId, { lock: true });
        if (!r || r.request.body.patientRef !== device.subject) return yield* notFound("Request");
        // Replaying a decline is idempotent; a request decided otherwise is a conflict.
        if (r.status === "declined") return r.decidedAt ?? at;
        if (r.status !== "pending") return yield* conflict(`Request is already ${r.status}`);
        yield* setRequestStatus(device.organizationId, r.request.body.id, "declined", at);
        yield* appendAudit(device.organizationId, {
          type: "request-declined",
          at,
          actor: patientActor(device),
          subject: device.subject,
          details: { requestId: r.request.body.id },
        });
        yield* ack(device, "decline", r.request.body.id, at);
        return at;
      }),
    );
    return { appliedAt };
  });

/**
 * Applies a patient-signed grant (ADR-0003 §5). Signature verification runs BEFORE `orgTransaction`;
 * inside the transaction we lock `patient_links FOR SHARE` to verify the device & current patient key,
 * and record the accepted signer & link generation on the grant row (ADR-0009 §9).
 */
export const applyGrant = (
  device: DevicePrincipal,
  grant: Signed<Grant>,
): Effect.Effect<
  { appliedAt: string },
  Forbidden | Invalid | NotFound | Conflict | Unauthorized | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const g = grant.body;
    // Verify signature outside orgTransaction (ADR-0009 §9).
    yield* checkPatientSigned(crypto, device, grant, g.grantee.organizationId);
    if (g.taxonomyVersion !== TAXONOMY_VERSION) return yield* invalid("Unknown taxonomy version");
    if (Date.parse(g.expiresAt) <= Date.parse(g.issuedAt))
      return yield* invalid("Grant must expire after it is issued");
    const grantHash = hashCanonical(crypto, g);

    return yield* orgTransaction(
      device.organizationId,
      Effect.gen(function* () {
        const link = yield* assertCurrentDeviceLink(device);
        // Checked under the organization lock that feed reads also take: once a signed feed checkpoint
        // is dated at or after a grant's expiry without its acknowledgement, the grant can never apply.
        const at = yield* nowIso;
        // A replay of a grant already applied is idempotent, even if it arrives after expiry.
        const existing = yield* getGrant(device.organizationId, g.id);
        if (existing) {
          if (hashCanonical(crypto, existing.grant.body) === grantHash) {
            return { appliedAt: existing.appliedAt };
          }
          return yield* conflict("A different grant with this id exists");
        }
        if (Date.parse(g.expiresAt) <= Date.parse(at)) return yield* invalid("Grant has already expired");
        // Grants that expired before now are processed first, so a new grant can't rescue copies
        // that expiry should already have deleted (ADR-0003 §7).
        yield* expireDue(device.organizationId, device.subject, at);
        if (g.grantee.clinicianId && !(yield* careTeam(device.organizationId)).includes(g.grantee.clinicianId)) {
          return yield* invalid("The named clinician is not on this organization's care team");
        }
        const actor = patientActor(device);
        if (g.replaces) {
          const replaced = yield* getGrant(device.organizationId, g.replaces, { lock: true });
          if (!replaced || replaced.grant.body.patientRef !== device.subject) return yield* notFound("Replaced grant");
          if (replaced.status === "active") {
            yield* endGrant(device.organizationId, g.replaces, "replaced", at);
            yield* appendAudit(device.organizationId, {
              type: "grant-replaced",
              at,
              actor,
              subject: device.subject,
              details: { grantId: g.replaces, replacedBy: g.id },
            });
          }
        }
        if (g.sourceRequestId) {
          const r = yield* getRequest(device.organizationId, g.sourceRequestId, { lock: true });
          if (!r || r.request.body.patientRef !== device.subject) return yield* notFound("Request");
          if (r.status !== "pending") return yield* conflict(`Request is already ${r.status}`);
          // An approval may narrow a request, never widen it (§5 "partially approve").
          const req = r.request.body;
          const widened =
            Date.parse(g.expiresAt) - Date.parse(g.issuedAt) > req.requestedDurationDays * DAY_MS ||
            (req.categories.length > 0 && g.categories.some((cat) => !req.categories.includes(cat))) ||
            g.includeSensitive.some((l) => !req.sensitivityScopes.includes(l)) ||
            (g.grantee.clinicianId !== undefined && g.grantee.clinicianId !== req.requester.clinicianId);
          if (widened) return yield* invalid("A grant answering a request cannot go beyond what was requested");
          yield* setRequestStatus(device.organizationId, g.sourceRequestId, "granted", at);
        }
        yield* insertGrant(grant, at, {
          signerKey: link.patientKey,
          signerKeyId: link.patientKeyId,
          linkGeneration: link.linkGeneration,
        });
        yield* appendAudit(device.organizationId, {
          type: "grant-applied",
          at,
          actor,
          subject: device.subject,
          details: {
            grantId: g.id,
            categories: g.categories,
            includeSensitive: g.includeSensitive,
            expiresAt: g.expiresAt,
            replaces: g.replaces ?? null,
          },
        });
        yield* reconcileHoldings(device.organizationId, device.subject, at, actor, {
          grantId: g.id,
          reason: g.replaces ? "grant-replaced" : "grant-applied",
        });
        yield* ack(device, "grant", g.id, at);
        return { appliedAt: at };
      }),
    );
  });

/**
 * Applies a revocation. It counts once this transaction commits: only then is
 * the acknowledgement sent (ADR-0002 §3), together with the seal and delete
 * outcome (ADR-0003 §7).
 */
export const revokeGrant = (
  device: DevicePrincipal,
  revocation: Signed<Revocation>,
): Effect.Effect<
  { appliedAt: string } & Pick<HoldingChanges, "sealed" | "deleted">,
  Forbidden | Invalid | NotFound | Unauthorized | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    yield* checkPatientSigned(crypto, device, revocation);
    return yield* orgTransaction(
      device.organizationId,
      Effect.gen(function* () {
        yield* assertCurrentDeviceLink(device);
        const at = yield* nowIso;
        // An overdue grant is recorded as expired, not revoked; what that expiry sealed or deleted is
        // still reported to the app.
        const expiry = yield* expireDue(device.organizationId, device.subject, at);
        const stored = yield* getGrant(device.organizationId, revocation.body.grantId, { lock: true });
        if (!stored || stored.grant.body.patientRef !== device.subject) return yield* notFound("Grant");
        if (stored.status !== "active") {
          return { appliedAt: stored.endedAt ?? at, sealed: expiry.sealed, deleted: expiry.deleted };
        }
        yield* endGrant(device.organizationId, stored.grant.body.id, "revoked", at, revocation);
        const actor = patientActor(device);
        yield* appendAudit(device.organizationId, {
          type: "grant-revoked",
          at,
          actor,
          subject: device.subject,
          details: { grantId: stored.grant.body.id },
        });
        const changes = yield* reconcileHoldings(device.organizationId, device.subject, at, actor, {
          grantId: stored.grant.body.id,
          reason: "grant-revoked",
        });
        yield* ack(device, "revocation", stored.grant.body.id, at);
        // Everything this request sealed or deleted, including overdue expiries it processed first.
        return {
          appliedAt: at,
          sealed: [...expiry.sealed, ...changes.sealed],
          deleted: [...expiry.deleted, ...changes.deleted],
        };
      }),
    );
  });

/** Ends one grant at expiry and seals or deletes what it covered. Runs under the organization lock. */
const expireGrant = (
  organizationId: OrganizationId,
  id: string,
  at: string,
): Effect.Effect<HoldingChanges | null, SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    const g = yield* getGrant(organizationId, id, { lock: true });
    if (g?.status !== "active" || Date.parse(g.grant.body.expiresAt) > Date.parse(at)) return null;
    const subject = g.grant.body.patientRef;
    const actor = { kind: "system" as const, id: "expiry" };
    yield* endGrant(organizationId, id, "expired", at);
    yield* appendAudit(organizationId, {
      type: "grant-expired",
      at,
      actor,
      subject,
      details: { grantId: id },
    });
    return yield* reconcileHoldings(organizationId, subject, at, actor, { grantId: id, reason: "grant-expired" });
  });

/** Processes every overdue expiry for one patient, inside the caller's organization transaction. */
export const expireDue = (
  organizationId: OrganizationId,
  subject: Subject,
  at: string,
): Effect.Effect<HoldingChanges, SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    const all: HoldingChanges = { sealed: [], deleted: [], unsealed: [] };
    for (const g of yield* listGrants(organizationId, subject)) {
      if (g.status === "active" && Date.parse(g.grant.body.expiresAt) <= Date.parse(at)) {
        const changes = yield* expireGrant(organizationId, g.grant.body.id, at);
        if (changes) {
          all.sealed.push(...changes.sealed);
          all.deleted.push(...changes.deleted);
          all.unsealed.push(...changes.unsealed);
        }
      }
    }
    return all;
  });

/**
 * Ends every grant whose expiry has passed and seals or deletes what it
 * covered, at expiry time rather than on the next read (ADR-0003 §7).
 *
 * Lists hosted organizations through the narrow SECURITY DEFINER lookup function,
 * then inspects and expires each organization's due grants inside its own RLS-scoped
 * read/transaction (ADR-0008 §8).
 */
export const sweepExpiredGrants: Effect.Effect<string[], SqlError, SqlClient.SqlClient | Crypto> = Effect.gen(
  function* () {
    const orgs = (yield* listOrganizations).filter((o) => o.hosted);
    const expired: string[] = [];
    for (const org of orgs) {
      const now = yield* nowIso;
      const dueIds = yield* orgRead(org.id, dueForExpiryForOrg(org.id, now)).pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`listing due grants at ${org.id} failed`, cause).pipe(Effect.as([] as string[])),
        ),
      );
      for (const id of dueIds) {
        const done = yield* orgTransaction(
          org.id,
          Effect.flatMap(nowIso, (at) => expireGrant(org.id, id, at)),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logError(`expiry of grant ${id} at ${org.id} failed`, cause).pipe(Effect.as(null)),
          ),
        );
        if (done) expired.push(id);
      }
    }
    return expired;
  },
);
