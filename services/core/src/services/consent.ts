import {
  type AccessRequest,
  type CategoryId,
  type ClinicianLabel,
  type CryptoShape,
  type DiscoveryManifest,
  type Grant,
  hashCanonical,
  isSignedBy,
  newId,
  type OrganizationId,
  type Purpose,
  type RequestDecline,
  RequestId,
  type Revocation,
  type Signed,
  type Subject,
  sign,
  TAXONOMY_VERSION,
  verifyGrant,
} from "@glanis/domain";
import { DAY_MS } from "../clock";
import type { Queryable } from "../db/database";
import { conflict, forbidden, invalid, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import {
  dueForExpiry,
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
import { careTeam, getHostedOrganization } from "../repos/organizations";
import { getPatient } from "../repos/patients";
import { type ClinicianPrincipal, type DevicePrincipal, type NodeDeps, nowIso, orgTransaction } from "./context";
import { nodeEvaluationContext } from "./evaluation-context";
import { type HoldingChanges, reconcileHoldings } from "./retention";

const patientActor = (d: DevicePrincipal) => ({ kind: "patient" as const, id: d.subject });

/** Patient-signed objects must be about the caller's own link, signed with its key (K_O). */
function checkPatientSigned(
  crypto: CryptoShape,
  device: DevicePrincipal,
  signed: Signed<{ type: string; patientRef: string }>,
  organizationId?: string,
) {
  if (signed.body.patientRef !== device.subject) throw forbidden("Object is about another patient");
  if (organizationId !== undefined && organizationId !== device.organizationId) {
    throw forbidden("Object is addressed to another organization");
  }
  if (!isSignedBy(crypto, signed, device.patientKey)) throw invalid("Patient signature is invalid");
}

async function ack(tx: Queryable, d: DevicePrincipal, objectType: string, id: string, at: string) {
  await appendFeed(tx, d.organizationId, d.subject, "consent-ack", { objectType, id, appliedAt: at }, at);
}

/** The patient's discovery manifest for this organization (ADR-0003 §3). */
export async function putManifest(deps: NodeDeps, device: DevicePrincipal, manifest: Signed<DiscoveryManifest>) {
  checkPatientSigned(deps.crypto, device, manifest, manifest.body.organizationId);
  if (manifest.body.taxonomyVersion !== TAXONOMY_VERSION) throw invalid("Unknown taxonomy version");
  return orgTransaction(deps, device.organizationId, async (tx) => {
    const at = nowIso(deps);
    // Manifests apply in issue order. Re-sending the current one is a no-op; an older one is refused,
    // so the app never believes a stale manifest is in force.
    if (!(await upsertManifest(tx, manifest))) {
      const current = await getManifest(tx, device.organizationId, device.subject);
      if (current && hashCanonical(deps.crypto, current.body) === hashCanonical(deps.crypto, manifest.body))
        return { appliedAt: at };
      throw conflict("A newer discovery manifest is already applied");
    }
    await appendAudit(deps.crypto, tx, device.organizationId, {
      type: "manifest-updated",
      at,
      actor: patientActor(device),
      subject: device.subject,
      details: { categories: manifest.body.categories },
    });
    await ack(tx, device, "manifest", manifest.body.issuedAt, at);
    return { appliedAt: at };
  });
}

export async function createAccessRequest(
  deps: NodeDeps,
  c: ClinicianPrincipal,
  subject: string,
  input: {
    categories: CategoryId[];
    sensitivityScopes: ClinicianLabel[];
    purpose: Purpose;
    requestedDurationDays: number;
  },
) {
  const patient = await getPatient(deps.db, c.organizationId, subject);
  if (!patient) throw notFound("Patient");
  // A care relationship (link) is a prerequisite for discovery and requests (ADR-0003 §2).
  if (!patient.linked) throw conflict("The patient has not linked their app to this organization yet");
  return orgTransaction(deps, c.organizationId, async (tx) => {
    const at = nowIso(deps);
    // Named categories must come from the patient's current manifest; an empty list is an open request (§4).
    if (input.categories.length > 0) {
      const manifest = await getManifest(tx, c.organizationId, subject);
      const offered = new Set(manifest?.body.categories ?? []);
      const unknown = input.categories.filter((cat) => !offered.has(cat));
      if (unknown.length)
        throw invalid("Categories are not in the patient's discovery manifest", { categories: unknown });
    }
    const org = await getHostedOrganization(tx, c.organizationId);
    const request: Signed<AccessRequest> = sign(
      deps.crypto,
      {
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
      },
      org.seed,
    );
    await insertRequest(tx, request);
    await appendFeed(tx, org.id, subject, "access-request", request, at);
    await appendAudit(deps.crypto, tx, org.id, {
      type: "request-created",
      at,
      actor: { kind: "clinician", id: c.clinicianId },
      subject: patient.subject,
      details: { requestId: request.body.id, categories: request.body.categories },
    });
    const r = request.body;
    return {
      id: r.id,
      categories: r.categories,
      sensitivityScopes: r.sensitivityScopes,
      purpose: r.purpose,
      requestedDurationDays: r.requestedDurationDays,
      status: "pending" as const,
      createdAt: r.createdAt,
      requester: r.requester.displayName,
    };
  });
}

export async function declineRequest(deps: NodeDeps, device: DevicePrincipal, decline: Signed<RequestDecline>) {
  checkPatientSigned(deps.crypto, device, decline, decline.body.organizationId);
  const appliedAt = await orgTransaction(deps, device.organizationId, async (tx): Promise<string> => {
    const at = nowIso(deps);
    const r = await getRequest(tx, device.organizationId, decline.body.requestId, { lock: true });
    if (!r || r.request.body.patientRef !== device.subject) throw notFound("Request");
    // Replaying a decline is idempotent; a request decided otherwise is a conflict.
    if (r.status === "declined") return r.decidedAt ?? at;
    if (r.status !== "pending") throw conflict(`Request is already ${r.status}`);
    await setRequestStatus(tx, device.organizationId, r.request.body.id, "declined", at);
    await appendAudit(deps.crypto, tx, device.organizationId, {
      type: "request-declined",
      at,
      actor: patientActor(device),
      subject: device.subject,
      details: { requestId: r.request.body.id },
    });
    await ack(tx, device, "decline", r.request.body.id, at);
    return at;
  });
  return { appliedAt };
}

/**
 * Applies a patient-signed grant (ADR-0003 §5). A replacement ends the grant it
 * replaces and re-evaluates what was delivered under it in the same transaction (§7).
 * Idempotent: re-submitting the same grant returns the original application time.
 */
export async function applyGrant(deps: NodeDeps, device: DevicePrincipal, grant: Signed<Grant>) {
  const g = grant.body;
  checkPatientSigned(deps.crypto, device, grant, g.grantee.organizationId);
  if (g.taxonomyVersion !== TAXONOMY_VERSION) throw invalid("Unknown taxonomy version");
  if (Date.parse(g.expiresAt) <= Date.parse(g.issuedAt)) throw invalid("Grant must expire after it is issued");

  return orgTransaction(deps, device.organizationId, async (tx) => {
    // Checked under the organization lock that feed reads also take: once a signed feed checkpoint
    // is dated at or after a grant's expiry without its acknowledgement, the grant can never apply.
    const at = nowIso(deps);
    // A replay of a grant already applied is idempotent, even if it arrives after expiry.
    const existing = await getGrant(tx, device.organizationId, g.id);
    if (existing) {
      if (hashCanonical(deps.crypto, existing.grant.body) === hashCanonical(deps.crypto, g))
        return { appliedAt: existing.appliedAt };
      throw conflict("A different grant with this id exists");
    }
    if (Date.parse(g.expiresAt) <= Date.parse(at)) throw invalid("Grant has already expired");
    // Grants that expired before now are processed first, so a new grant can't rescue copies
    // that expiry should already have deleted (ADR-0003 §7).
    await expireDue(deps.crypto, tx, device.organizationId, device.subject, at);
    const { ctx } = await nodeEvaluationContext(deps.crypto, tx, device.organizationId, device.subject, at, []);
    const problems = verifyGrant(grant, ctx);
    if (problems.length) throw invalid("Grant signature does not verify", problems);
    if (g.grantee.clinicianId && !(await careTeam(tx, device.organizationId)).includes(g.grantee.clinicianId)) {
      throw invalid("The named clinician is not on this organization's care team");
    }
    const actor = patientActor(device);
    if (g.replaces) {
      const replaced = await getGrant(tx, device.organizationId, g.replaces, { lock: true });
      if (!replaced || replaced.grant.body.patientRef !== device.subject) throw notFound("Replaced grant");
      if (replaced.status === "active") {
        await endGrant(tx, device.organizationId, g.replaces, "replaced", at);
        await appendAudit(deps.crypto, tx, device.organizationId, {
          type: "grant-replaced",
          at,
          actor,
          subject: device.subject,
          details: { grantId: g.replaces, replacedBy: g.id },
        });
      }
    }
    if (g.sourceRequestId) {
      const r = await getRequest(tx, device.organizationId, g.sourceRequestId, { lock: true });
      if (!r || r.request.body.patientRef !== device.subject) throw notFound("Request");
      if (r.status !== "pending") throw conflict(`Request is already ${r.status}`);
      // An approval may narrow a request, never widen it (§5 "partially approve").
      const req = r.request.body;
      const widened =
        Date.parse(g.expiresAt) - Date.parse(g.issuedAt) > req.requestedDurationDays * DAY_MS ||
        (req.categories.length > 0 && g.categories.some((cat) => !req.categories.includes(cat))) ||
        g.includeSensitive.some((l) => !req.sensitivityScopes.includes(l)) ||
        (g.grantee.clinicianId !== undefined && g.grantee.clinicianId !== req.requester.clinicianId);
      if (widened) throw invalid("A grant answering a request cannot go beyond what was requested");
      await setRequestStatus(tx, device.organizationId, g.sourceRequestId, "granted", at);
    }
    await insertGrant(tx, grant, at);
    await appendAudit(deps.crypto, tx, device.organizationId, {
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
    await reconcileHoldings(deps.crypto, tx, device.organizationId, device.subject, at, actor, {
      grantId: g.id,
      reason: g.replaces ? "grant-replaced" : "grant-applied",
    });
    await ack(tx, device, "grant", g.id, at);
    return { appliedAt: at };
  });
}

/**
 * Applies a revocation. It counts once this transaction commits: only then is
 * the acknowledgement sent (ADR-0002 §3), together with the seal and delete
 * outcome (ADR-0003 §7).
 */
export async function revokeGrant(
  deps: NodeDeps,
  device: DevicePrincipal,
  revocation: Signed<Revocation>,
): Promise<{ appliedAt: string } & Pick<HoldingChanges, "sealed" | "deleted">> {
  checkPatientSigned(deps.crypto, device, revocation);
  return orgTransaction(deps, device.organizationId, async (tx) => {
    const at = nowIso(deps);
    // An overdue grant is recorded as expired, not revoked; what that expiry sealed or deleted is
    // still reported to the app.
    const expiry = await expireDue(deps.crypto, tx, device.organizationId, device.subject, at);
    const stored = await getGrant(tx, device.organizationId, revocation.body.grantId, { lock: true });
    if (!stored || stored.grant.body.patientRef !== device.subject) throw notFound("Grant");
    if (stored.status !== "active") {
      return { appliedAt: stored.endedAt ?? at, sealed: expiry.sealed, deleted: expiry.deleted };
    }
    await endGrant(tx, device.organizationId, stored.grant.body.id, "revoked", at, revocation);
    const actor = patientActor(device);
    await appendAudit(deps.crypto, tx, device.organizationId, {
      type: "grant-revoked",
      at,
      actor,
      subject: device.subject,
      details: { grantId: stored.grant.body.id },
    });
    const changes = await reconcileHoldings(deps.crypto, tx, device.organizationId, device.subject, at, actor, {
      grantId: stored.grant.body.id,
      reason: "grant-revoked",
    });
    await ack(tx, device, "revocation", stored.grant.body.id, at);
    // Everything this request sealed or deleted, including overdue expiries it processed first.
    return {
      appliedAt: at,
      sealed: [...expiry.sealed, ...changes.sealed],
      deleted: [...expiry.deleted, ...changes.deleted],
    };
  });
}

/** Ends one grant at expiry and seals or deletes what it covered. Runs under the organization lock. */
async function expireGrant(
  crypto: CryptoShape,
  tx: Queryable,
  organizationId: OrganizationId,
  id: string,
  at: string,
): Promise<HoldingChanges | null> {
  const g = await getGrant(tx, organizationId, id, { lock: true });
  if (g?.status !== "active" || Date.parse(g.grant.body.expiresAt) > Date.parse(at)) return null;
  const subject = g.grant.body.patientRef;
  const actor = { kind: "system" as const, id: "expiry" };
  await endGrant(tx, organizationId, id, "expired", at);
  await appendAudit(crypto, tx, organizationId, {
    type: "grant-expired",
    at,
    actor,
    subject,
    details: { grantId: id },
  });
  return reconcileHoldings(crypto, tx, organizationId, subject, at, actor, { grantId: id, reason: "grant-expired" });
}

/** Processes every overdue expiry for one patient, inside the caller's organization transaction. */
export async function expireDue(
  crypto: CryptoShape,
  tx: Queryable,
  organizationId: OrganizationId,
  subject: Subject,
  at: string,
): Promise<HoldingChanges> {
  const all: HoldingChanges = { sealed: [], deleted: [], unsealed: [] };
  for (const g of await listGrants(tx, organizationId, subject)) {
    if (g.status === "active" && Date.parse(g.grant.body.expiresAt) <= Date.parse(at)) {
      const changes = await expireGrant(crypto, tx, organizationId, g.grant.body.id, at);
      if (changes) {
        all.sealed.push(...changes.sealed);
        all.deleted.push(...changes.deleted);
        all.unsealed.push(...changes.unsealed);
      }
    }
  }
  return all;
}

/**
 * Ends every grant whose expiry has passed and seals or deletes what it
 * covered, at expiry time rather than on the next read (ADR-0003 §7).
 * Each grant is processed in its own transaction; one failing grant never
 * holds back the others.
 */
export async function sweepExpiredGrants(deps: NodeDeps): Promise<string[]> {
  const due = await dueForExpiry(deps.db, nowIso(deps));
  const expired: string[] = [];
  for (const { organizationId, id } of due) {
    try {
      const done = await orgTransaction(deps, organizationId, (tx) =>
        expireGrant(deps.crypto, tx, organizationId, id, nowIso(deps)),
      );
      if (done) expired.push(id);
    } catch (error) {
      console.error(`expiry of grant ${id} at ${organizationId} failed`, error);
    }
  }
  return expired;
}
