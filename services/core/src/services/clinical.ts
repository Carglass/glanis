import type { DraftInput, Forbidden, NotFound } from "@glanis/api-contract";
import {
  Crypto,
  canReadVerified,
  contentHash,
  labelsAtSignOff,
  newId,
  RecordId,
  type RecordVersion,
  type RecordVersionHeader,
  signingInput,
  TAXONOMY_VERSION,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSigner, OrgSignerError } from "../crypto/org-signer";
import { forbidden, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { getManifest, listGrants, listRequests } from "../repos/consent";
import { appendFeed } from "../repos/feed";
import { careTeam, getHostedOrganization, getOrganizationPublic, listOrganizations } from "../repos/organizations";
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
import { type ClinicianPrincipal, NodeIdentity, nowIso, orgTransaction, setOrgContext } from "./context";
import { nodeVerifiedEvaluationContext, toVerifiedHeldBundle } from "./evaluation-context";
import { signAsOrganization } from "./org-keys";

const actorOf = (c: ClinicianPrincipal) => ({ kind: "clinician" as const, id: c.clinicianId });
const draftView = (d: Draft) => ({
  id: d.id,
  subject: d.subject,
  category: d.category,
  labels: d.labels,
  content: d.content,
  updatedAt: d.updatedAt,
});

export const createDraft = (
  c: ClinicianPrincipal,
  subject: string,
  input: DraftInput,
): Effect.Effect<ReturnType<typeof draftView>, NotFound | SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* setOrgContext(c.organizationId);
        const patient = yield* getPatient(c.organizationId, subject);
        if (!patient) return yield* notFound("Patient");
        const at = yield* nowIso;
        const draft: Draft = {
          id: RecordId.make(newId()),
          organizationId: c.organizationId,
          subject: patient.subject,
          authorId: c.clinicianId,
          ...input,
          createdAt: at,
          updatedAt: at,
        };
        yield* insertDraft(draft);
        return draftView(draft);
      }),
    ),
  );

export const editDraft = (
  c: ClinicianPrincipal,
  draftId: string,
  input: DraftInput,
): Effect.Effect<ReturnType<typeof draftView>, NotFound | SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* setOrgContext(c.organizationId);
        const draft = yield* getDraft(c.organizationId, draftId, { lock: true });
        if (!draft) return yield* notFound("Draft");
        const at = yield* nowIso;
        const updated = { ...draft, ...input, updatedAt: at };
        yield* updateDraft(updated);
        return draftView(updated);
      }),
    ),
  );

/**
 * Sign-off turns a draft into an immutable, signed record version, puts it in
 * the patient's feed and audits it, in one transaction (ADR-0002 §2–3).
 */
export const signOff = (
  c: ClinicianPrincipal,
  draftId: string,
): Effect.Effect<
  RecordVersion,
  NotFound | SqlError | OrgSignerError,
  SqlClient.SqlClient | Crypto | OrgSigner | NodeIdentity
> =>
  orgTransaction(
    c.organizationId,
    Effect.gen(function* () {
      const crypto = yield* Crypto;
      const { nodeId } = yield* NodeIdentity;
      const draft = yield* getDraft(c.organizationId, draftId, { lock: true });
      if (!draft) return yield* notFound("Draft");
      const org = yield* getHostedOrganization(c.organizationId);
      const at = yield* nowIso;
      const headerBody: RecordVersionHeader = {
        type: "record-version",
        recordId: RecordId.make(newId()),
        versionId: VersionId.make(newId()),
        previousVersionId: null,
        organizationId: org.id,
        nodeId,
        subject: draft.subject,
        author: { clinicianId: c.clinicianId, role: c.role },
        authoredAt: draft.createdAt,
        signedOffAt: at,
        category: draft.category,
        labels: labelsAtSignOff(draft.category, draft.labels),
        taxonomyVersion: TAXONOMY_VERSION,
        contentHash: contentHash(crypto, draft.content),
      };
      const header = yield* signAsOrganization(org.id, headerBody);
      const version: RecordVersion = { header, content: draft.content };
      yield* insertVersion(version);
      yield* deleteDraft(c.organizationId, draftId);
      yield* appendFeed(org.id, draft.subject, "record-version", version, at, {
        signedBytes: signingInput(headerBody),
        signatures: header.signatures,
      });
      yield* appendAudit(org.id, {
        type: "record-signed-off",
        at,
        actor: actorOf(c),
        subject: draft.subject,
        details: { recordId: headerBody.recordId, versionId: headerBody.versionId, category: headerBody.category },
      });
      return version;
    }),
  );

/**
 * The clinician's view of one patient. Viewing the organization's own records
 * is an institutional read and is audited (ADR-0003 §1). Received records are
 * listed as metadata only (§7), and only those the clinician `canRead`.
 */
export const chart = (c: ClinicianPrincipal, subject: string) => {
  const org = c.organizationId;
  return orgTransaction(
    org,
    Effect.gen(function* () {
      // Read the clock once the organization lock is held, right before access is evaluated.
      const at = yield* nowIso;
      const patient = yield* getPatient(org, subject);
      if (!patient) return yield* notFound("Patient");
      const records = yield* listVersions(org, subject);
      const drafts = yield* listDrafts(org, subject);
      const held = yield* listReceived(org, subject);
      const received = held.filter((r) => r.state === "active");
      const manifest = yield* getManifest(org, subject);
      const requests = yield* listRequests(org, subject);
      const stats = yield* disclosureStats(org, subject);
      const orgs = yield* listOrganizations;
      const team = yield* careTeam(org);
      let grants = yield* listGrants(org, subject);
      let readable = received;
      if (received.length > 0) {
        const evaluation = yield* nodeVerifiedEvaluationContext(
          org,
          subject,
          at,
          held.map((r) => r.bundle),
        );
        grants = evaluation.grants;
        const reader = { organizationId: org, clinicianId: c.clinicianId };
        const active = grants.filter((g) => g.status === "active");
        readable = received.filter((r) => {
          const verified = toVerifiedHeldBundle(r.bundle);
          return active.some((g) => canReadVerified(reader, team, g.grant, verified, evaluation.ctx));
        });
      }
      yield* appendAudit(org, {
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
    }),
  );
};

/**
 * Opening a received record's content is an access: it is checked with
 * `canReadVerified`, audited, and recorded in the same transaction, so the seal-or-delete
 * decision later sees it (ADR-0003 §7). A refused read is audited too.
 */
export const openReceived = (
  c: ClinicianPrincipal,
  versionId: string,
): Effect.Effect<
  {
    version: RecordVersion;
    sourceOrganization: { id: import("@glanis/domain").OrganizationId; name: string };
    grantId: import("@glanis/domain").GrantId;
  },
  NotFound | Forbidden | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  Effect.gen(function* () {
    const outcome = yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        const at = yield* nowIso;
        const r = yield* getReceived(c.organizationId, versionId, { lock: true });
        // Sealed versions are hidden from every clinical view.
        if (r?.state !== "active") return { kind: "missing" as const };
        // Every held version's attachments count: a restriction is per record, whichever version carried it.
        const held = yield* listReceived(c.organizationId, r.subject);
        const { ctx, grants } = yield* nodeVerifiedEvaluationContext(
          c.organizationId,
          r.subject,
          at,
          held.map((h) => h.bundle),
        );
        const team = yield* careTeam(c.organizationId);
        const reader = { organizationId: c.organizationId, clinicianId: c.clinicianId };
        const verifiedBundle = toVerifiedHeldBundle(r.bundle);
        const grant = grants.find(
          (g) => g.status === "active" && canReadVerified(reader, team, g.grant, verifiedBundle, ctx),
        );
        if (!grant) {
          yield* appendAudit(c.organizationId, {
            type: "access-denied",
            at,
            actor: actorOf(c),
            subject: r.subject,
            details: { versionId },
          });
          return { kind: "denied" as const };
        }
        yield* markAccessed(c.organizationId, versionId, at);
        yield* insertDisclosure(c.organizationId, grant.grant.body.id, versionId, at);
        yield* appendAudit(c.organizationId, {
          type: "record-accessed",
          at,
          actor: actorOf(c),
          subject: r.subject,
          details: { versionId, recordId: r.recordId, category: r.category, grantId: grant.grant.body.id },
        });
        const source = yield* getOrganizationPublic(r.sourceOrgId);
        return {
          kind: "ok" as const,
          body: {
            version: r.bundle.version,
            sourceOrganization: { id: r.sourceOrgId, name: source?.name ?? r.sourceOrgId },
            grantId: grant.grant.body.id,
          },
        };
      }),
    );
    if (outcome.kind === "missing") return yield* notFound("Received record");
    if (outcome.kind === "denied") return yield* forbidden("No active grant lets you read this record");
    return outcome.body;
  });
