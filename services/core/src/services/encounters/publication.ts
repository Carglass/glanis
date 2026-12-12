import {
  type CategoryId,
  type ClinicianLabel,
  Crypto,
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
import { appendAudit } from "../../repos/audit";
import { appendFeed } from "../../repos/feed";
import { getHostedOrganization } from "../../repos/organizations";
import { insertVersion } from "../../repos/records";
import { type ClinicianPrincipal, NodeIdentity } from "../context";
import { signAsOrganization } from "../org-keys";
import { actorOf } from "./context";

export interface Publication {
  readonly recordId: RecordId;
  readonly previous: RecordVersion | null;
  readonly category: CategoryId;
  readonly labels: readonly ClinicianLabel[];
  readonly content: RecordContent;
  readonly correctionReason?: string;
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
    yield* insertVersion(version, p.correctionReason);
    yield* appendFeed(org.id, subject, "record-version", version, at, {
      signedBytes: signingInput(headerBody),
      signatures: header.signatures,
    });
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
