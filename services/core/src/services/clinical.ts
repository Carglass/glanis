import {
  type CategoryId,
  type ClinicianLabel,
  canRead,
  contentHash,
  labelsAtSignOff,
  newId,
  type RecordContent,
  type RecordVersion,
  sign,
  TAXONOMY_VERSION,
} from "@glanis/domain";
import { forbidden, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { getManifest, listGrants, listRequests } from "../repos/consent";
import { appendFeed } from "../repos/feed";
import { careTeam, getHostedOrganization, getOrganization, listOrganizations } from "../repos/organizations";
import { getPatient } from "../repos/patients";
import { disclosureStats, getReceived, listReceived, markAccessed } from "../repos/received";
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
import { type ClinicianPrincipal, type NodeDeps, nowIso } from "./context";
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
  if (!(await getPatient(deps.db, c.organizationId, subject))) throw notFound("Patient");
  const at = nowIso(deps);
  const draft: Draft = {
    id: newId(),
    organizationId: c.organizationId,
    subject,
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
  return deps.db.transaction(async (tx) => {
    const draft = await getDraft(tx, c.organizationId, draftId, { lock: true });
    if (!draft) throw notFound("Draft");
    const org = await getHostedOrganization(tx, c.organizationId);
    const at = nowIso(deps);
    const version: RecordVersion = {
      header: sign(
        {
          type: "record-version",
          recordId: newId(),
          versionId: newId(),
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
          contentHash: contentHash(draft.content),
        },
        org.secretKey,
      ),
      content: draft.content,
    };
    await insertVersion(tx, version);
    await deleteDraft(tx, c.organizationId, draftId);
    await appendFeed(tx, org.id, draft.subject, "record-version", version, at);
    const h = version.header.body;
    await appendAudit(tx, org.id, {
      type: "record-signed-off",
      at,
      actor: actorOf(c),
      subject: draft.subject,
      details: { recordId: h.recordId, versionId: h.versionId, category: h.category },
    });
    return version;
  });
}

/** The clinician's view of one patient. Received records appear as metadata only (ADR-0003 §7). */
export async function chart(deps: NodeDeps, c: ClinicianPrincipal, subject: string) {
  const q = deps.db;
  const org = c.organizationId;
  const patient = await getPatient(q, org, subject);
  if (!patient) throw notFound("Patient");
  const [records, drafts, received, grants, manifest, requests, stats, orgs] = await Promise.all([
    listVersions(q, org, subject),
    listDrafts(q, org, subject),
    listReceived(q, org, subject),
    listGrants(q, org, subject),
    getManifest(q, org, subject),
    listRequests(q, org, subject),
    disclosureStats(q, org, subject),
    listOrganizations(q),
  ]);
  const orgName = new Map(orgs.map((o) => [o.id, o.name]));
  return {
    patient,
    records,
    drafts: drafts.map(draftView),
    received: received
      .filter((r) => r.state === "active")
      .map((r) => ({
        versionId: r.versionId,
        recordId: r.recordId,
        category: r.bundle.version.header.body.category,
        sourceOrganization: { id: r.sourceOrgId, name: orgName.get(r.sourceOrgId) ?? r.sourceOrgId },
        signedOffAt: r.bundle.version.header.body.signedOffAt,
        receivedAt: r.receivedAt,
      })),
    grants: grants.map((g) => ({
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
}

/**
 * Opening a received record's content is an access: it is checked with
 * `canRead`, audited, and recorded in the same transaction, so the seal-or-delete
 * decision later sees it (ADR-0003 §7). A refused read is audited too.
 */
export async function openReceived(deps: NodeDeps, c: ClinicianPrincipal, versionId: string) {
  const at = nowIso(deps);
  const outcome = await deps.db.transaction(async (tx) => {
    const r = await getReceived(tx, c.organizationId, versionId, { lock: true });
    // Sealed versions are hidden from every clinical view.
    if (r?.state !== "active") return { kind: "missing" as const };
    const { ctx, grants } = await nodeEvaluationContext(tx, c.organizationId, r.subject, at, [r.bundle]);
    const team = await careTeam(tx, c.organizationId);
    const reader = { organizationId: c.organizationId, clinicianId: c.clinicianId };
    const grant = grants.find((g) => g.status === "active" && canRead(reader, team, g.grant, r.bundle, ctx));
    if (!grant) {
      await appendAudit(tx, c.organizationId, {
        type: "access-denied",
        at,
        actor: actorOf(c),
        subject: r.subject,
        details: { versionId },
      });
      return { kind: "denied" as const };
    }
    await markAccessed(tx, c.organizationId, versionId, at);
    await appendAudit(tx, c.organizationId, {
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
