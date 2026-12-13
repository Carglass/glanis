import {
  type AuditEventInput,
  type CategoryId,
  type ClinicianLabel,
  Crypto,
  canonicalBytes,
  contentHash,
  labelsAtSignOff,
  newId,
  type RecordContent,
  RecordId,
  type RecordVersion,
  type RecordVersionHeader,
  type Subject,
  signingInput,
  TAXONOMY_VERSION,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import { OrgSigner } from "../../crypto/org-signer";
import { appendAudit, appendAuditBatch } from "../../repos/audit";
import { appendFeed, appendFeedBatch, type FeedAppendInput } from "../../repos/feed";
import { getHostedOrganization } from "../../repos/organizations";
import { insertVersion, insertVersionsBatch } from "../../repos/records";
import { type ClinicianPrincipal, NodeIdentity } from "../context";
import { followCommittedKey, signAsOrganization } from "../org-keys";
import { actorOf } from "./context";

export interface Publication {
  readonly recordId: RecordId;
  readonly previous: RecordVersion | null;
  readonly category: CategoryId;
  readonly labels: readonly ClinicianLabel[];
  readonly content: RecordContent;
}

/** Signs, stores and feeds one record version. Callers hold the organization transaction. */
export const publish = (c: ClinicianPrincipal, subject: Subject, p: Publication, authoredAt: string, at: string) =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const { nodeId } = yield* NodeIdentity;
    const org = yield* getHostedOrganization(c.organizationId);
    const prevLabels = p.previous?.header.body.labels ?? [];
    const headerBody: RecordVersionHeader = {
      type: "record-version",
      recordId: p.recordId,
      versionId: VersionId.make(newId()),
      previousVersionId: p.previous?.header.body.versionId ?? null,
      organizationId: org.id,
      nodeId,
      subject,
      author: { clinicianId: c.clinicianId, role: c.role },
      authoredAt,
      signedOffAt: at,
      category: p.category,
      // A new version never drops a sensitivity label its predecessor carried.
      labels: labelsAtSignOff(p.category, [...new Set([...prevLabels, ...p.labels])]),
      taxonomyVersion: TAXONOMY_VERSION,
      contentHash: contentHash(crypto, p.content),
    };
    const header = yield* signAsOrganization(org.id, headerBody);
    const version: RecordVersion = { header, content: p.content };
    yield* insertVersion(version);
    yield* appendFeed(org.id, subject, "record-version", at, { versionId: headerBody.versionId });
    yield* appendAudit(org.id, {
      type: "record-signed-off",
      at,
      actor: actorOf(c),
      subject,
      details: {
        recordId: headerBody.recordId,
        versionId: headerBody.versionId,
        category: headerBody.category,
        previousVersionId: headerBody.previousVersionId,
      },
    });
    return version;
  });

/**
 * Signs, stores, feeds, and audits a batch of record versions in one `insertVersionsBatch`,
 * one `appendFeedBatch`, and one `appendAuditBatch`, resolving the organization and committed
 * signing key once for the whole batch.
 */
export const publishBatch = (
  c: ClinicianPrincipal,
  subject: Subject,
  pubs: readonly Publication[],
  authoredAt: string,
  at: string,
) =>
  Effect.gen(function* () {
    if (pubs.length === 0) return [] as RecordVersion[];
    if (pubs.length === 1) return [yield* publish(c, subject, pubs[0] as Publication, authoredAt, at)];
    const crypto = yield* Crypto;
    const { nodeId } = yield* NodeIdentity;
    const signer = yield* OrgSigner;
    const org = yield* getHostedOrganization(c.organizationId);
    yield* followCommittedKey(org.id);

    const versions: RecordVersion[] = [];
    const batchRows: { version: RecordVersion; headerSignedBytes: Uint8Array; contentCanonicalBytes: Uint8Array }[] =
      [];
    const feedEntries: FeedAppendInput[] = [];
    const auditInputs: AuditEventInput[] = [];

    for (const p of pubs) {
      const prevLabels = p.previous?.header.body.labels ?? [];
      const contentCanonicalBytes = canonicalBytes(p.content);
      const headerBody: RecordVersionHeader = {
        type: "record-version",
        recordId: p.recordId,
        versionId: VersionId.make(newId()),
        previousVersionId: p.previous?.header.body.versionId ?? null,
        organizationId: org.id,
        nodeId,
        subject,
        author: { clinicianId: c.clinicianId, role: c.role },
        authoredAt,
        signedOffAt: at,
        category: p.category,
        labels: labelsAtSignOff(p.category, [...new Set([...prevLabels, ...p.labels])]),
        taxonomyVersion: TAXONOMY_VERSION,
        contentHash: contentHash(crypto, p.content),
      };
      const header = yield* signer.sign(org.id, headerBody);
      const version: RecordVersion = { header, content: p.content };
      versions.push(version);
      batchRows.push({ version, headerSignedBytes: signingInput(headerBody), contentCanonicalBytes });
      feedEntries.push({ kind: "record-version", at, versionId: headerBody.versionId });
      auditInputs.push({
        type: "record-signed-off",
        at,
        actor: actorOf(c),
        subject,
        details: {
          recordId: headerBody.recordId,
          versionId: headerBody.versionId,
          category: headerBody.category,
          previousVersionId: headerBody.previousVersionId,
        },
      });
    }

    yield* insertVersionsBatch(batchRows);
    yield* appendFeedBatch(org.id, subject, feedEntries);
    yield* appendAuditBatch(org.id, auditInputs);
    return versions;
  });

export const newRecord = (
  category: CategoryId,
  labels: readonly ClinicianLabel[],
  content: RecordContent,
): Publication => ({
  recordId: RecordId.make(newId()),
  previous: null,
  category,
  labels,
  content,
});
