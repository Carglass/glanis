import {
  type CategoryId,
  type ClinicianLabel,
  canRead,
  contentHash,
  labelsAtSignOff,
  newId,
  type RecordContent,
  RecordId,
  type RecordVersion,
  sign,
  TAXONOMY_VERSION,
  VersionId,
} from "@glanis/domain";
import { forbidden, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { getManifest, listGrants, listRequests } from "../repos/consent";
import { appendFeed } from "../repos/feed";
import { careTeam, getHostedOrganization, getOrganization, listOrganizations } from "../repos/organizations";
import { getPatient } from "../repos/patients";
import { disclosureStats, getReceived, insertDisclosure, listReceived, markAccessed } from "../repos/received";
import {
  type Draft,
  deleteDraft,
  getDraft,
  insertDraft,
  insertVersion,
  listDrafts,
  listVersions,
  updateDraft,
} from "../repos/records";
import { type ClinicianPrincipal, type NodeDeps, nowIso, orgTransaction } from "./context";
import { nodeEvaluationContext } from "./evaluation-context";

interface DraftInput {
  category: CategoryId;
  labels: ClinicianLabel[];
  content: RecordContent;
}

const actorOf = (c: ClinicianPrincipal) => ({ kind: "clinician" as const, id: c.clinicianId });
const draftView = (d: Draft) => ({
  id: d.id,
  subject: d.subject,
  category: d.category,
  labels: d.labels,
  content: d.content,
  updatedAt: d.updatedAt,
});

export async function createDraft(deps: NodeDeps, c: ClinicianPrincipal, subject: string, input: DraftInput) {
  const patient = await getPatient(deps.db, c.organizationId, subject);
  if (!patient) throw notFound("Patient");
  const at = nowIso(deps);
  const draft: Draft = {
    id: RecordId.make(newId()),
    organizationId: c.organizationId,
    subject: patient.subject,
    authorId: c.clinicianId,
    ...input,
    createdAt: at,
    updatedAt: at,
  };
  await insertDraft(deps.db, draft);
  return draftView(draft);
}

export async function editDraft(deps: NodeDeps, c: ClinicianPrincipal, draftId: string, input: DraftInput) {
  return deps.db.transaction(async (tx) => {
    const draft = await getDraft(tx, c.organizationId, draftId, { lock: true });
    if (!draft) throw notFound("Draft");
    const updated = { ...draft, ...input, updatedAt: nowIso(deps) };
    await updateDraft(tx, updated);
    return draftView(updated);
  });
}

/**
 * Sign-off turns a draft into an immutable, signed record version, puts it in
 * the patient's feed and audits it, in one transaction (ADR-0002 §2–3).
 */
export async function signOff(deps: NodeDeps, c: ClinicianPrincipal, draftId: string): Promise<RecordVersion> {
  return orgTransaction(deps, c.organizationId, async (tx) => {
    const draft = await getDraft(tx, c.organizationId, draftId, { lock: true });
    if (!draft) throw notFound("Draft");
    const org = await getHostedOrganization(tx, c.organizationId);
    const at = nowIso(deps);
    const version: RecordVersion = {
      header: sign(
        deps.crypto,
        {
          type: "record-version",
          recordId: RecordId.make(newId()),
          versionId: VersionId.make(newId()),
          previousVersionId: null,
          organizationId: org.id,
          nodeId: deps.nodeId,
          subject: draft.subject,
          author: { clinicianId: c.clinicianId, role: c.role },
          authoredAt: draft.createdAt,
          signedOffAt: at,
          category: draft.category,
          labels: labelsAtSignOff(draft.category, draft.labels),
          taxonomyVersion: TAXONOMY_VERSION,
          contentHash: contentHash(deps.crypto, draft.content),
        },
        org.seed,
      ),
      content: draft.content,
    };
    await insertVersion(tx, version);
    await deleteDraft(tx, c.organizationId, draftId);
    await appendFeed(tx, org.id, draft.subject, "record-version", version, at);
    const h = version.header.body;
    await appendAudit(deps.crypto, tx, org.id, {
      type: "record-signed-off",
      at,
      actor: actorOf(c),
      subject: draft.subject,
      details: { recordId: h.recordId, versionId: h.versionId, category: h.category },
    });
    return version;
  });
}

/**
 * The clinician's view of one patient. Viewing the organization's own records
 * is an institutional read and is audited (ADR-0003 §1). Received records are
 * listed as metadata only (§7), and only those the clinician `canRead`.
 */
export async function chart(deps: NodeDeps, c: ClinicianPrincipal, subject: string) {
  const org = c.organizationId;
  return orgTransaction(deps, org, async (q) => {
    // Read the clock once the organization lock is held, right before access is evaluated.
    const at = nowIso(deps);
    const patient = await getPatient(q, org, subject);
    if (!patient) throw notFound("Patient");
    // Sequential: `q` is a transaction client, which runs one query at a time.
    const records = await listVersions(q, org, subject);
    const drafts = await listDrafts(q, org, subject);
    const held = await listReceived(q, org, subject);
    const received = held.filter((r) => r.state === "active");
    const manifest = await getManifest(q, org, subject);
    const requests = await listRequests(q, org, subject);
    const stats = await disclosureStats(q, org, subject);
    const orgs = await listOrganizations(q);
    const team = await careTeam(q, org);
    let grants = await listGrants(q, org, subject);
    let readable = received;
    if (received.length > 0) {
      const evaluation = await nodeEvaluationContext(
        deps.crypto,
        q,
        org,
        subject,
        at,
        held.map((r) => r.bundle),
      );
      grants = evaluation.grants;
      const reader = { organizationId: org, clinicianId: c.clinicianId };
      const active = grants.filter((g) => g.status === "active");
      readable = received.filter((r) => active.some((g) => canRead(reader, team, g.grant, r.bundle, evaluation.ctx)));
    }
    await appendAudit(deps.crypto, q, org, {
      type: "chart-viewed",
      at,
      actor: actorOf(c),
      subject: patient.subject,
      details: { versionIds: records.map((r) => r.header.body.versionId) },
    });
    const orgName = new Map(orgs.map((o) => [o.id, o.name]));
    return {
      patient,
      records,
      drafts: drafts.map(draftView),
      received: readable.map((r) => ({
        versionId: r.versionId,
        recordId: r.recordId,
        category: r.bundle.version.header.body.category,
        sourceOrganization: { id: r.sourceOrgId, name: orgName.get(r.sourceOrgId) ?? r.sourceOrgId },
        signedOffAt: r.bundle.version.header.body.signedOffAt,
        receivedAt: r.receivedAt,
      })),
      // A grant narrowed to one clinician is invisible to the rest of the care team, including its
      // categories and delivery statistics.
      grants: grants
        .filter((g) => (g.grant.body.grantee.clinicianId ?? c.clinicianId) === c.clinicianId)
        .map((g) => ({
          id: g.grant.body.id,
          categories: g.grant.body.categories,
          includeSensitive: g.grant.body.includeSensitive,
          clinicianId: g.grant.body.grantee.clinicianId ?? null,
          status: g.status,
          issuedAt: g.grant.body.issuedAt,
          expiresAt: g.grant.body.expiresAt,
          deliveredCount: stats.get(g.grant.body.id)?.count ?? 0,
          lastDeliveryAt: stats.get(g.grant.body.id)?.last ?? null,
        })),
      manifest: manifest ? { categories: manifest.body.categories, issuedAt: manifest.body.issuedAt } : null,
      requests: requests.map((r) => ({
        id: r.request.body.id,
        categories: r.request.body.categories,
        sensitivityScopes: r.request.body.sensitivityScopes,
        purpose: r.request.body.purpose,
        requestedDurationDays: r.request.body.requestedDurationDays,
        status: r.status,
        createdAt: r.request.body.createdAt,
        requester: r.request.body.requester.displayName,
      })),
    };
  });
}

/**
 * Opening a received record's content is an access: it is checked with
 * `canRead`, audited, and recorded in the same transaction, so the seal-or-delete
 * decision later sees it (ADR-0003 §7). A refused read is audited too.
 */
export async function openReceived(deps: NodeDeps, c: ClinicianPrincipal, versionId: string) {
  const outcome = await orgTransaction(deps, c.organizationId, async (tx) => {
    const at = nowIso(deps);
    const r = await getReceived(tx, c.organizationId, versionId, { lock: true });
    // Sealed versions are hidden from every clinical view.
    if (r?.state !== "active") return { kind: "missing" as const };
    // Every held version's attachments count: a restriction is per record, whichever version carried it.
    const held = await listReceived(tx, c.organizationId, r.subject);
    const { ctx, grants } = await nodeEvaluationContext(
      deps.crypto,
      tx,
      c.organizationId,
      r.subject,
      at,
      held.map((h) => h.bundle),
    );
    const team = await careTeam(tx, c.organizationId);
    const reader = { organizationId: c.organizationId, clinicianId: c.clinicianId };
    const grant = grants.find((g) => g.status === "active" && canRead(reader, team, g.grant, r.bundle, ctx));
    if (!grant) {
      await appendAudit(deps.crypto, tx, c.organizationId, {
        type: "access-denied",
        at,
        actor: actorOf(c),
        subject: r.subject,
        details: { versionId },
      });
      return { kind: "denied" as const };
    }
    await markAccessed(tx, c.organizationId, versionId, at);
    await insertDisclosure(tx, c.organizationId, grant.grant.body.id, versionId, at);
    await appendAudit(deps.crypto, tx, c.organizationId, {
      type: "record-accessed",
      at,
      actor: actorOf(c),
      subject: r.subject,
      details: { versionId, recordId: r.recordId, category: r.category, grantId: grant.grant.body.id },
    });
    const source = await getOrganization(tx, r.sourceOrgId);
    return {
      kind: "ok" as const,
      body: {
        version: r.bundle.version,
        sourceOrganization: { id: r.sourceOrgId, name: source?.name ?? r.sourceOrgId },
        grantId: grant.grant.body.id,
      },
    };
  });
  if (outcome.kind === "missing") throw notFound("Received record");
  if (outcome.kind === "denied") throw forbidden("No active grant lets you read this record");
  return outcome.body;
}
