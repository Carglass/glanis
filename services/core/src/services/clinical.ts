import type { ChartRecord, Conflict, DraftInput, Forbidden, Invalid, NotFound } from "@glanis/api-contract";
import {
  type ClinicianLabel,
  Crypto,
  type CryptoShape,
  canReadVerified,
  contentHash,
  contentIssues,
  type Digest,
  type GrantId,
  hashCanonical,
  isExternalAuthor,
  labelsAtSignOff,
  newId,
  type OrganizationId,
  RecordId,
  type RecordVersion,
  type RecordVersionHeader,
  TAXONOMY_VERSION,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSigner, OrgSignerError } from "../crypto/org-signer";
import { conflict, forbidden, invalid, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { getManifest, listGrants, listRequests } from "../repos/consent";
import { listStatusAssertions } from "../repos/encounters";
import { listFollowUps } from "../repos/follow-ups";
import { careTeam, getOrganizationPublic, listOrganizationNames } from "../repos/organizations";
import { getPatient } from "../repos/patients";
import { batch } from "../repos/query";
import {
  disclosureStats,
  getReceivedForOpen,
  insertDisclosuresBatch,
  listReceivedHeaders,
  markAccessed,
} from "../repos/received";
import {
  type Draft,
  deleteDraft,
  getDraft,
  insertDraft,
  insertVersion,
  listDrafts,
  listVersions,
  updateDraft,
  wasSignedOff,
} from "../repos/records";
import { listResultHolds } from "../repos/result-holds";
import { listResultReviews } from "../repos/result-reviews";
import { listUnreleased } from "../repos/unreleased-versions";
import { accessRequestView } from "./consent";
import { actorOf, type ClinicianPrincipal, NodeIdentity, nowIso, orgTransaction, orgWrite } from "./context";
import { heldUntil, recordState, sameInterpretation, stateOf, summarize } from "./encounters/chart";
import { nodeVerifiedEvaluationContext, toVerifiedHeldHeader } from "./evaluation-context";
import { followSignedNote, followUpViews } from "./follow-ups";
import { signAsOrganization } from "./org-keys";
import { readableReceived } from "./received-access";
import { feedOrHold, holdViews } from "./result-release";
import { reviewViews } from "./result-reviews";
import { requireCurrentActor } from "./staff-authority";

// Bind the full reviewed note to its patient and draft, even for edits in the same millisecond.
const revision = (crypto: CryptoShape, d: Draft) =>
  hashCanonical(crypto, {
    type: "draft-revision",
    id: d.id,
    subject: d.subject,
    category: d.category,
    labels: d.labels,
    content: d.content,
  });

const staleDraft = () => conflict("This note changed. Review the latest saved draft before signing or editing it.");

const draftView = (crypto: CryptoShape, d: Draft) => ({
  revision: revision(crypto, d),
  id: d.id,
  category: d.category,
  labels: d.labels,
  content: d.content,
  updatedAt: d.updatedAt,
});

/**
 * Draft saves write no audit event, so they skip the clinic lock. The draft row orders them against
 * sign-off, which locks that row and deletes it in the transaction that inserts the signed version.
 */
export const createDraft = (
  c: ClinicianPrincipal,
  subject: string,
  { clientDraftId, ...input }: DraftInput & { readonly clientDraftId: string },
): Effect.Effect<
  ReturnType<typeof draftView>,
  Forbidden | NotFound | Conflict | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  orgWrite(
    c.organizationId,
    Effect.gen(function* () {
      yield* requireCurrentActor(c);
      const patient = yield* getPatient(c.organizationId, subject);
      if (!patient) return yield* notFound("Patient");
      const at = yield* nowIso;
      const crypto = yield* Crypto;
      // An idempotency key is local to this author and patient. A caller cannot choose a record id.
      const draft: Draft = {
        id: RecordId.make(
          hashCanonical(crypto, {
            type: "draft-id",
            organizationId: c.organizationId,
            subject,
            authorId: c.clinicianId,
            clientDraftId,
          }),
        ),
        organizationId: c.organizationId,
        subject: patient.subject,
        authorId: c.clinicianId,
        ...input,
        createdAt: at,
        updatedAt: at,
      };
      if (!(yield* insertDraft(draft))) {
        const existing = yield* getDraft(c.organizationId, draft.id);
        // The draft is missing when a sign-off committed while this read waited for its row.
        if (!existing || revision(crypto, existing) !== revision(crypto, draft)) return yield* staleDraft();
        return draftView(crypto, existing);
      }
      // Check after claiming the primary key. A concurrent sign-off deleting that key has
      // committed its immutable version by the time INSERT can succeed. Roll back a late retry.
      if (yield* wasSignedOff(draft)) return yield* conflict("This note was already signed off.");
      return draftView(crypto, draft);
    }),
  );

/** Skips the clinic lock, as `createDraft` does. */
export const editDraft = (
  c: ClinicianPrincipal,
  draftId: string,
  { expectedRevision, ...input }: DraftInput & { readonly expectedRevision: Digest },
): Effect.Effect<
  ReturnType<typeof draftView>,
  Forbidden | NotFound | Conflict | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  orgWrite(
    c.organizationId,
    Effect.gen(function* () {
      yield* requireCurrentActor(c);
      const draft = yield* getDraft(c.organizationId, draftId);
      if (!draft) return yield* notFound("Draft");
      const crypto = yield* Crypto;
      const updated = { ...draft, ...input, updatedAt: yield* nowIso };
      const current = revision(crypto, draft);
      // A lost response to an already committed PUT is safe to acknowledge.
      if (revision(crypto, updated) === current) return draftView(crypto, draft);
      if (expectedRevision !== current) return yield* staleDraft();
      // Without the reference, the text would lose the report's labels and outlive its withdrawal.
      if (draft.content.interprets && !sameInterpretation(draft.content, updated.content))
        return yield* conflict("This note interprets an outside report. Start a new note for anything else.");
      yield* updateDraft(updated);
      return draftView(crypto, updated);
    }),
  );

/**
 * Sign-off turns a draft into an immutable, signed record version, puts it in
 * the patient's feed (or holds a result under the release policy) and audits it, in one transaction.
 */
export const signOff = (
  c: ClinicianPrincipal,
  draftId: string,
  expectedRevision: Digest,
): Effect.Effect<
  RecordVersion,
  Forbidden | NotFound | Conflict | Invalid | SqlError | OrgSignerError,
  SqlClient.SqlClient | Crypto | OrgSigner | NodeIdentity
> =>
  orgTransaction(
    c.organizationId,
    Effect.gen(function* () {
      yield* requireCurrentActor(c);
      const crypto = yield* Crypto;
      const { nodeId } = yield* NodeIdentity;
      const draft = yield* getDraft(c.organizationId, draftId);
      if (!draft) return yield* notFound("Draft");
      if (revision(crypto, draft) !== expectedRevision) return yield* staleDraft();
      const issues = contentIssues(draft.category, draft.content);
      if (issues.length > 0) return yield* invalid("This note's structured fields do not fit its category", { issues });
      if (draft.content.order?.id !== undefined)
        return yield* invalid("Only a signed visit refers to a tracked laboratory order", { issues: ["order-id"] });
      const { interprets } = draft.content;
      const reported: ClinicianLabel[] = [];
      if (interprets) {
        const { active } = yield* recordState(c.organizationId, draft.subject);
        const report = active.get(interprets.recordId)?.header.body;
        if (!report || !isExternalAuthor(report.author) || report.versionId !== interprets.versionId)
          return yield* conflict("The report this interprets is not current. Review the chart before signing.");
        // The interpretation repeats what the report says, so it is as sensitive.
        reported.push(...report.labels);
      }
      const at = yield* nowIso;
      const headerBody: RecordVersionHeader = {
        type: "record-version",
        recordId: draft.id,
        versionId: VersionId.make(newId()),
        previousVersionId: null,
        organizationId: c.organizationId,
        nodeId,
        subject: draft.subject,
        author: { clinicianId: c.clinicianId, role: c.role },
        authoredAt: draft.createdAt,
        signedOffAt: at,
        category: draft.category,
        labels: labelsAtSignOff(draft.category, [...draft.labels, ...reported]),
        taxonomyVersion: TAXONOMY_VERSION,
        contentHash: contentHash(crypto, draft.content),
      };
      const header = yield* signAsOrganization(c.organizationId, headerBody);
      const version: RecordVersion = { header, content: draft.content };
      yield* insertVersion(version);
      yield* deleteDraft(c.organizationId, draftId);
      yield* feedOrHold(
        c.organizationId,
        draft.subject,
        [{ ...headerBody, ...(interprets ? { interprets } : {}) }],
        at,
      );
      yield* appendAudit(c.organizationId, {
        type: "record-signed-off",
        at,
        actor: actorOf(c),
        subject: draft.subject,
        details: { recordId: headerBody.recordId, versionId: headerBody.versionId, category: headerBody.category },
      });
      yield* followSignedNote(c, version, at);
      return version;
    }),
  );

/** Drops the signatures, which no clinician screen reads. The stored version and the patient's feed keep them. */
export const chartRecord = ({ header, content }: RecordVersion): ChartRecord => ({
  header: { body: header.body },
  content,
});

/**
 * The clinician's view of one patient. Viewing the organization's own records
 * is an institutional read and is audited. Received records are
 * listed as metadata only, and only those the clinician `canRead`.
 */
export const chart = (c: ClinicianPrincipal, subject: string) => {
  const org = c.organizationId;
  return orgTransaction(
    org,
    Effect.gen(function* () {
      yield* requireCurrentActor(c);
      // Read the clock once the organization lock is held, right before access is evaluated.
      const at = yield* nowIso;
      const [
        patient,
        statuses,
        versions,
        drafts,
        held,
        manifest,
        requests,
        grants,
        unreleased,
        holds,
        reviews,
        followUps,
      ] = yield* batch([
        getPatient(org, subject),
        listStatusAssertions(org, subject),
        listVersions(org, subject),
        listDrafts(org, subject),
        listReceivedHeaders(org, subject),
        getManifest(org, subject),
        listRequests(org, subject),
        listGrants(org, subject),
        listUnreleased(org, { subject }),
        listResultHolds(org, subject),
        listResultReviews(org, subject),
        listFollowUps(org, subject),
      ]);
      if (!patient) return yield* notFound("Patient");
      const stats = grants.length > 0 ? yield* disclosureStats(org, subject) : new Map();
      const recordStatuses = statuses.map((r) => r.assertion.body);
      const wrongPatient = new Set(
        recordStatuses.filter((s) => s.status === "retracted-wrong-patient").map((s) => s.recordId),
      );
      const records = versions.filter((r) => !wrongPatient.has(r.header.body.recordId));
      const crypto = yield* Crypto;
      const readable = yield* readableReceived(c, subject, at, { held, grants, linked: patient.linked });
      const orgName =
        readable.length > 0 ? yield* listOrganizationNames(readable.map((r) => r.sourceOrgId)) : new Map();
      yield* appendAudit(org, {
        type: "chart-viewed",
        at,
        actor: actorOf(c),
        subject: patient.subject,
        details: { versionIds: records.map((r) => r.header.body.versionId) },
      });
      return {
        patient,
        records,
        recordStatuses,
        // An interpretation of a report about someone else goes with the report.
        drafts: drafts
          .filter(({ content: { interprets } }) => !interprets || !wrongPatient.has(interprets.recordId))
          .map((d) => draftView(crypto, d)),
        received: readable.map((r) => ({
          versionId: r.versionId,
          recordId: r.recordId,
          category: r.headerBody.category,
          sourceOrganization: { id: r.sourceOrgId, name: orgName.get(r.sourceOrgId) ?? r.sourceOrgId },
          signedOffAt: r.headerBody.signedOffAt,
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
        requests: requests.map((r) => accessRequestView(r.request.body, r.status)),
        // A version past its release time stays until the patient's next sync releases it.
        unreleased: unreleased.map((h) => ({
          recordId: RecordId.make(h.recordId),
          versionId: VersionId.make(h.versionId),
          releaseAt: h.releaseAt,
        })),
        resultHolds: yield* holdViews(
          org,
          holds.filter((h) => !h.recordId || !wrongPatient.has(h.recordId)),
        ),
        resultReviews: yield* reviewViews(
          org,
          reviews.filter((r) => !wrongPatient.has(r.recordId)),
          at,
        ),
        followUps: yield* followUpViews(org, followUps),
        // From every version and assertion: `records` leaves out wrong-patient records, the summary lists their retractions.
        summary: summarize(stateOf(versions, statuses), patient.subject, heldUntil(unreleased)),
      };
    }),
  );
};

/**
 * Opening a received record's content is an access: it is checked with
 * `canReadVerified`, audited, and recorded in the same transaction, so the seal-or-delete
 * decision later sees it. A refused read is audited too.
 */
export const openReceived = (
  c: ClinicianPrincipal,
  versionId: string,
): Effect.Effect<
  {
    version: RecordVersion;
    sourceOrganization: { id: OrganizationId; name: string };
    grantId: GrantId;
  },
  NotFound | Forbidden | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  Effect.gen(function* () {
    const outcome = yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const at = yield* nowIso;
        const r = yield* getReceivedForOpen(c.organizationId, versionId);
        // Sealed versions are hidden from every clinical view.
        if (r?.state !== "active") return { kind: "missing" as const };
        // Every held version's headers & accepted attachments count; attachments are loaded once.
        const held = yield* listReceivedHeaders(c.organizationId, r.subject);
        const { ctx, grants } = yield* nodeVerifiedEvaluationContext(c.organizationId, r.subject, at, held);
        const team = yield* careTeam(c.organizationId);
        const reader = { organizationId: c.organizationId, clinicianId: c.clinicianId };
        const verifiedBundle = toVerifiedHeldHeader(r.version.header.body);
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
        yield* insertDisclosuresBatch(
          c.organizationId,
          [{ grantId: grant.grant.body.id, header: r.version.header.body }],
          at,
        );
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
            version: r.version,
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
