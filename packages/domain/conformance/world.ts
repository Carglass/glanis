import type { DeliveryBundle, EvaluationContext, Grant } from "../src/consent";
import { type CryptoShape, type SigningKeyPair, sign } from "../src/crypto";
import { utf8Encode } from "../src/encoding";
import type { DeliveryBinding, LinkStatement } from "../src/identity";
import {
  ClinicianId,
  GrantId,
  NodeId,
  OrganizationId,
  RecordId,
  type RestrictionId,
  Subject,
  VersionId,
} from "../src/primitives";
import { contentHash, type RecordContent, type RecordVersion, type RecordVersionHeader } from "../src/records";
import { TAXONOMY_VERSION } from "../src/taxonomy";

/**
 * The fixed scenario behind the evaluation tests and vectors: organization A
 * authored a record about its subject; the patient grants organization B
 * access, using K_A (their key at A) and K_B (their key at B).
 */
export const NOW = "2026-06-01T12:00:00.000Z";
export const ORG_A = OrganizationId.make("org-a");
export const ORG_B = OrganizationId.make("org-b");
export const SUBJECT_A = Subject.make("subj-a");
export const SUBJECT_B = Subject.make("subj-b");
export const RECORD_1 = RecordId.make("rec-1");
export const VERSION_1 = VersionId.make("ver-1");
export const GRANT_1 = GrantId.make("grant-1");
export const DR_A = ClinicianId.make("dr-a");
export const DR_B = ClinicianId.make("dr-b");

/** A deterministic 32-byte seed for a named fixture key. Test keys only. */
export function fixtureSeed(crypto: CryptoShape, name: string): Uint8Array {
  return crypto.hash(utf8Encode(`glanis/conformance/seed/${name}`)).slice(0, 32);
}

export function world(crypto: CryptoShape) {
  const key = (name: string): SigningKeyPair => crypto.generateSigningKeyPair(fixtureSeed(crypto, name));
  const orgA = key("org-a");
  const orgB = key("org-b");
  const kA = key("patient-at-org-a");
  const kB = key("patient-at-org-b");

  const link = (organizationId: OrganizationId, subject: Subject, patientKey: SigningKeyPair, org: SigningKeyPair) =>
    sign<LinkStatement>(
      crypto,
      { type: "link-statement", organizationId, subject, patientKey: patientKey.publicKey, issuedAt: NOW },
      org.seed,
    );
  const sourceLink = link(ORG_A, SUBJECT_A, kA, orgA);
  const granteeLink = link(ORG_B, SUBJECT_B, kB, orgB);
  const binding = sign<DeliveryBinding>(
    crypto,
    {
      type: "delivery-binding",
      source: { organizationId: ORG_A, subject: SUBJECT_A, patientKey: kA.publicKey },
      target: { organizationId: ORG_B, subject: SUBJECT_B, patientKey: kB.publicKey },
      issuedAt: NOW,
    },
    kA.seed,
    kB.seed,
  );

  function version(
    over: Partial<RecordVersionHeader> = {},
    content: RecordContent = { title: "Penicillin allergy" },
    signer: SigningKeyPair = orgA,
  ): RecordVersion {
    const body: RecordVersionHeader = {
      type: "record-version",
      recordId: RECORD_1,
      versionId: VERSION_1,
      previousVersionId: null,
      organizationId: ORG_A,
      nodeId: NodeId.make("node-1"),
      subject: SUBJECT_A,
      author: { clinicianId: DR_A, role: "physician" },
      authoredAt: NOW,
      signedOffAt: NOW,
      category: "allergies",
      labels: [],
      taxonomyVersion: TAXONOMY_VERSION,
      contentHash: contentHash(crypto, content),
      ...over,
    };
    return { header: sign(crypto, body, signer.seed), content };
  }

  function bundle(v: RecordVersion = version(), extra: Partial<DeliveryBundle> = {}): DeliveryBundle {
    return { version: v, sourceLink, binding, labelAssertions: [], restrictions: [], ...extra };
  }

  function grant(over: Partial<Grant> = {}, signer: SigningKeyPair = kB) {
    const body: Grant = {
      type: "grant",
      id: GRANT_1,
      patientRef: SUBJECT_B,
      grantee: { organizationId: ORG_B },
      categories: ["allergies"],
      taxonomyVersion: TAXONOMY_VERSION,
      includeSensitive: [],
      purpose: { code: "continuity-of-care", text: "Follow-up" },
      issuedAt: NOW,
      expiresAt: "2026-07-01T00:00:00.000Z",
      ...over,
    };
    return sign(crypto, body, signer.seed);
  }

  function ctx(over: Partial<EvaluationContext> = {}): EvaluationContext {
    return {
      crypto,
      now: NOW,
      organizationKeys: { [ORG_A]: orgA.publicKey, [ORG_B]: orgB.publicKey },
      granteeLink,
      revocations: [],
      replacements: [],
      labelAssertions: [],
      restrictions: [],
      restrictionLifts: [],
      supersessions: [],
      statusAssertions: [],
      retractedRecordIds: new Set(),
      knownVersions: [],
      ...over,
    };
  }

  const restrictionId = "r-1" as RestrictionId;

  return {
    crypto,
    orgA,
    orgB,
    kA,
    kB,
    sourceLink,
    granteeLink,
    binding,
    version,
    bundle,
    grant,
    ctx,
    restrictionId,
  };
}

export type World = ReturnType<typeof world>;
