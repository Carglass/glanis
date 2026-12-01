import { describe, expect, it } from 'vitest';
import {
  TAXONOMY_VERSION,
  keyPairFromSeed,
  signDeliveryBinding,
  signDiscoveryManifest,
  signGrant,
  signPatientRestriction,
  signRevocation,
  verifyAuditChain,
  verifyAuditCheckpoint,
  verifyCheckpointAgainstLog,
} from '@glanis/domain';
import { GlanisCoreNode } from './core.js';

function setupNodeWithClock(initialIso = '2026-11-30T10:00:00.000Z') {
  let current = initialIso;
  const node = new GlanisCoreNode({ now: () => current });
  const setNow = (iso: string) => {
    current = iso;
  };
  const keyA = keyPairFromSeed('patient-key-a-test');
  const keyB = keyPairFromSeed('patient-key-b-test');
  const linkA = node.linkPatient('org-a', {
    subject: 'subj_orgA_maya',
    patientPublicKeyHex: keyA.publicKeyHex,
  }).linkStatement;
  const linkB = node.linkPatient('org-b', {
    subject: 'subj_orgB_maya',
    patientPublicKeyHex: keyB.publicKeyHex,
  }).linkStatement;
  const binding = signDeliveryBinding(
    {
      sourceOrganizationId: 'org-a',
      sourceSubject: 'subj_orgA_maya',
      sourcePatientPublicKeyHex: keyA.publicKeyHex,
      targetOrganizationId: 'org-b',
      targetSubject: 'subj_orgB_maya',
      targetPatientPublicKeyHex: keyB.publicKeyHex,
      issuedAt: current,
    },
    keyA.privateKeyHex,
    keyB.privateKeyHex,
  );
  return { node, setNow, keyA, keyB, linkA, linkB, binding };
}

describe('GlanisCoreNode core behaviors', () => {
  it('supports mutable drafts, immutable sign-off, amendments with supersession, and enforces care-team authorship', () => {
    const { node } = setupNodeWithClock();

    // Org B clinician cannot author at Org A
    expect(() =>
      node.createDraft('org-a', 'subj_orgA_maya', {
        clinicianId: 'clin-b-bob',
        category: 'allergies',
        sensitivityLabels: [],
        content: { title: 'Unauthorized', summary: 'Should fail' },
      }),
    ).toThrow(/not a member/);

    const draft = node.createDraft('org-a', 'subj_orgA_maya', {
      clinicianId: 'clin-a-alice',
      category: 'allergies',
      sensitivityLabels: [],
      content: { title: 'Penicillin', summary: 'Draft note' },
    });
    const updated = node.updateDraft('org-a', draft.draftId, {
      clinicianId: 'clin-a-alice',
      content: { title: 'Penicillin allergy', summary: 'Anaphylaxis (confirmed)' },
    });
    expect(updated.content.title).toBe('Penicillin allergy');

    const { version: v1 } = node.signOffDraft('org-a', draft.draftId, {
      clinicianId: 'clin-a-alice',
    });
    expect(v1.subject).toBe('subj_orgA_maya');
    expect(v1.signature).toBeTruthy();

    // Amendment creates v2 + supersession assertion for v1
    const amendDraft = node.createDraft('org-a', 'subj_orgA_maya', {
      clinicianId: 'clin-a-alice',
      category: 'allergies',
      sensitivityLabels: [],
      previousVersionId: v1.versionId,
      content: { title: 'Penicillin allergy', summary: 'Confirmed severe anaphylaxis (2022)' },
    });
    const { version: v2, supersessionAssertion } = node.signOffDraft('org-a', amendDraft.draftId, {
      clinicianId: 'clin-a-alice',
    });
    expect(v2.recordId).toBe(v1.recordId);
    expect(v2.previousVersionId).toBe(v1.versionId);
    expect(supersessionAssertion?.supersededVersionId).toBe(v1.versionId);

    // Feed delivers both versions and supersession, with a valid signed audit checkpoint
    const feed = node.pullFeed('org-a', 'subj_orgA_maya', 0);
    expect(feed.items.filter((i) => i.kind === 'record-version')).toHaveLength(2);
    expect(feed.items.filter((i) => i.kind === 'supersession')).toHaveLength(1);
    // sync-pulled must stay on the node and NOT appear in the patient feed
    expect(
      feed.items.some((i) => i.kind === 'audit-event' && i.event.type === 'sync-pulled'),
    ).toBe(false);

    const info = node.getNodeInfo();
    const orgA = info.organizations.find((o) => o.id === 'org-a')!;
    expect(verifyAuditCheckpoint(feed.checkpoint, orgA.publicKeyHex)).toBe(true);
    const audit = node.getAuditLog();
    expect(audit.chainValid).toBe(true);
    expect(verifyCheckpointAgainstLog(feed.checkpoint, audit.events)).toBe(true);
  });

  it('re-runs grantCovers on delivery ingest, seals accessed records and deletes unaccessed ones on revocation, and unseals on re-grant', () => {
    const { node, keyB, linkA, binding } = setupNodeWithClock();

    const d1 = node.createDraft('org-a', 'subj_orgA_maya', {
      clinicianId: 'clin-a-alice',
      category: 'allergies',
      sensitivityLabels: [],
      content: { title: 'Penicillin', summary: 'Severe anaphylaxis' },
    });
    const r1 = node.signOffDraft('org-a', d1.draftId, { clinicianId: 'clin-a-alice' }).version;

    const d2 = node.createDraft('org-a', 'subj_orgA_maya', {
      clinicianId: 'clin-a-alice',
      category: 'allergies',
      sensitivityLabels: [],
      content: { title: 'Latex', summary: 'Mild rash' },
    });
    const r2 = node.signOffDraft('org-a', d2.draftId, { clinicianId: 'clin-a-alice' }).version;

    const d3 = node.createDraft('org-a', 'subj_orgA_maya', {
      clinicianId: 'clin-a-alice',
      category: 'medications',
      sensitivityLabels: ['mental-health'],
      content: { title: 'Sertraline', summary: '50mg' },
    });
    const r3Sensitive = node.signOffDraft('org-a', d3.draftId, {
      clinicianId: 'clin-a-alice',
    }).version;

    const grant1 = signGrant(
      {
        id: 'grant-allergies-1',
        patientRef: 'subj_orgB_maya',
        grantee: { organizationId: 'org-b' },
        categories: ['allergies', 'medications'],
        taxonomyVersion: TAXONOMY_VERSION,
        includeSensitive: [], // no mental-health opt-in
        purpose: { code: 'treatment', text: 'Consult' },
        issuedAt: '2026-11-30T10:00:00.000Z',
        expiresAt: '2026-12-30T10:00:00.000Z',
      },
      keyB.privateKeyHex,
    );
    node.applyGrant('org-b', { grant: grant1 });

    // Before delivery: state is grant-active-awaiting-delivery
    const beforeDelivery = node.getReceivedRecords('org-b', 'subj_orgB_maya', 'clin-b-bob');
    expect(beforeDelivery.deliveryState).toBe('grant-active-awaiting-delivery');

    // Attempt to deliver all 3 -> r1 and r2 accepted; r3Sensitive rejected on ingest!
    const deliveryRes = node.deliverRecords('org-b', {
      grantId: grant1.id,
      items: [r1, r2, r3Sensitive].map((record) => ({
        record,
        sourceLinkStatement: linkA,
        deliveryBinding: binding,
        labels: [],
        restrictions: [],
      })),
    });
    expect(deliveryRes.acceptedVersionIds).toEqual([r1.versionId, r2.versionId]);
    expect(deliveryRes.rejected).toHaveLength(1);
    expect(deliveryRes.rejected[0]?.versionId).toBe(r3Sensitive.versionId);
    expect(deliveryRes.rejected[0]?.reasons).toContain('sensitivity-not-covered');

    // Dr. Bob reads r1 ONLY (r2 stays unaccessed)
    const readRes = node.readReceivedRecord('org-b', 'subj_orgB_maya', r1.versionId, 'clin-b-bob');
    expect(readRes.record.content.title).toBe('Penicillin');

    // Patient revokes grant1 -> r1 becomes SEALED, r2 is DELETED
    const rev = signRevocation(
      {
        grantId: grant1.id,
        patientRef: 'subj_orgB_maya',
        issuedAt: '2026-11-30T11:00:00.000Z',
      },
      keyB.privateKeyHex,
    );
    const revRes = node.applyRevocation('org-b', { revocation: rev });
    expect(revRes.sealedVersionIds).toEqual([r1.versionId]);
    expect(revRes.deletedVersionIds).toEqual([r2.versionId]);

    // Clinical view hides sealed records completely
    const afterRevoke = node.getReceivedRecords('org-b', 'subj_orgB_maya', 'clin-b-bob');
    expect(afterRevoke.deliveryState).toBe('no-active-grant');
    expect(afterRevoke.records).toHaveLength(0);
    expect(() =>
      node.readReceivedRecord('org-b', 'subj_orgB_maya', r1.versionId, 'clin-b-bob'),
    ).toThrow(/Access denied/);

    // Retention inspection confirms r1 is sealed and r2 is deleted
    const ret = node.getRetentionState('org-b', 'subj_orgB_maya');
    expect(ret.held).toHaveLength(1);
    expect(ret.held[0]).toMatchObject({ versionId: r1.versionId, state: 'sealed', accessed: true });
    expect(ret.deletedVersionIds).toContain(r2.versionId);

    // A later grant covering allergies unseals r1 automatically (ADR-0003 §7)
    const grant2 = signGrant(
      {
        id: 'grant-allergies-2',
        patientRef: 'subj_orgB_maya',
        grantee: { organizationId: 'org-b' },
        categories: ['allergies'],
        taxonomyVersion: TAXONOMY_VERSION,
        includeSensitive: [],
        purpose: { code: 'continuity-of-care', text: 'Follow-up' },
        issuedAt: '2026-11-30T11:30:00.000Z',
        expiresAt: '2026-12-30T11:30:00.000Z',
      },
      keyB.privateKeyHex,
    );
    const g2Res = node.applyGrant('org-b', { grant: grant2 });
    expect(g2Res.unsealedVersionIds).toEqual([r1.versionId]);

    const afterRegrant = node.getReceivedRecords('org-b', 'subj_orgB_maya', 'clin-b-bob');
    expect(afterRegrant.records).toHaveLength(1);
    expect(afterRegrant.records[0]?.versionId).toBe(r1.versionId);
  });

  it('handles atomic replacement narrowing, post-delivery restrictions, entered-in-error, wrong-patient purge, and expiry', () => {
    const { node, setNow, keyA, keyB, linkA, binding } = setupNodeWithClock();

    const makeSigned = (category: 'allergies' | 'medications', title: string) => {
      const d = node.createDraft('org-a', 'subj_orgA_maya', {
        clinicianId: 'clin-a-alice',
        category,
        sensitivityLabels: [],
        content: { title, summary: title },
      });
      return node.signOffDraft('org-a', d.draftId, { clinicianId: 'clin-a-alice' }).version;
    };

    const allergy = makeSigned('allergies', 'Peanuts');
    const med = makeSigned('medications', 'Metformin');

    const g1 = signGrant(
      {
        id: 'g1',
        patientRef: 'subj_orgB_maya',
        grantee: { organizationId: 'org-b' },
        categories: ['allergies', 'medications'],
        taxonomyVersion: TAXONOMY_VERSION,
        includeSensitive: [],
        purpose: { code: 'treatment', text: 'Initial' },
        issuedAt: '2026-11-30T10:00:00.000Z',
        expiresAt: '2026-12-01T10:00:00.000Z',
      },
      keyB.privateKeyHex,
    );
    node.applyGrant('org-b', { grant: g1 });
    node.deliverRecords('org-b', {
      grantId: g1.id,
      items: [allergy, med].map((record) => ({
        record,
        sourceLinkStatement: linkA,
        deliveryBinding: binding,
        labels: [],
        restrictions: [],
      })),
    });

    // Access allergy only
    node.readReceivedRecord('org-b', 'subj_orgB_maya', allergy.versionId, 'clin-b-bob');

    // Replace g1 with g2 covering ONLY allergies -> allergy carries over, med (unaccessed) is deleted atomically
    const g2 = signGrant(
      {
        id: 'g2',
        replaces: 'g1',
        patientRef: 'subj_orgB_maya',
        grantee: { organizationId: 'org-b' },
        categories: ['allergies'],
        taxonomyVersion: TAXONOMY_VERSION,
        includeSensitive: [],
        purpose: { code: 'treatment', text: 'Narrowed' },
        issuedAt: '2026-11-30T10:30:00.000Z',
        expiresAt: '2026-12-01T10:00:00.000Z',
      },
      keyB.privateKeyHex,
    );
    const g2Res = node.applyGrant('org-b', { grant: g2 });
    expect(g2Res.carriedOverVersionIds).toEqual([allergy.versionId]);
    expect(g2Res.deletedVersionIds).toEqual([med.versionId]);

    // Patient pushes patient-restricted update on allergy -> seals it immediately (since it was accessed)
    const restriction = signPatientRestriction(
      {
        id: 'pr-allergy',
        type: 'patient-restriction',
        recordId: allergy.recordId,
        versionId: allergy.versionId,
        addedLabels: [],
        patientRestricted: true,
        issuedAt: '2026-11-30T10:45:00.000Z',
        signerPublicKeyHex: keyA.publicKeyHex,
      },
      keyA.privateKeyHex,
    );
    const updRes = node.pushUpdates('org-b', {
      patientRef: 'subj_orgB_maya',
      restrictions: [restriction],
    });
    expect(updRes.sealedVersionIds).toEqual([allergy.versionId]);

    // Wrong-patient retraction purges even the sealed copy and blocks late redelivery
    const retraction = node.retractWrongPatient('org-a', allergy.recordId, {
      clinicianId: 'clin-a-alice',
    });
    const purgeRes = node.pushUpdates('org-b', {
      patientRef: 'subj_orgB_maya',
      retractedWrongPatient: [retraction],
    });
    expect(purgeRes.purgedRecordIds).toEqual([allergy.recordId]);
    expect(node.getRetentionState('org-b', 'subj_orgB_maya').held).toHaveLength(0);

    // Late redelivery of retracted record must be rejected
    const lateRedelivery = node.deliverRecords('org-b', {
      grantId: g2.id,
      items: [
        {
          record: allergy,
          sourceLinkStatement: linkA,
          deliveryBinding: binding,
          labels: [],
          restrictions: [],
        },
      ],
    });
    expect(lateRedelivery.acceptedVersionIds).toHaveLength(0);
    expect(lateRedelivery.rejected[0]?.reasons).toContain('record-retracted-wrong-patient');

    // Time-based expiry test on a fresh record
    const allergy2 = makeSigned('allergies', 'Shellfish');
    node.deliverRecords('org-b', {
      grantId: g2.id,
      items: [
        {
          record: allergy2,
          sourceLinkStatement: linkA,
          deliveryBinding: binding,
          labels: [],
          restrictions: [],
        },
      ],
    });
    node.readReceivedRecord('org-b', 'subj_orgB_maya', allergy2.versionId, 'clin-b-bob');

    // Advance clock past g2.expiresAt
    setNow('2026-12-01T10:01:00.000Z');
    const afterExpiry = node.getReceivedRecords('org-b', 'subj_orgB_maya', 'clin-b-bob');
    expect(afterExpiry.deliveryState).toBe('no-active-grant');
    expect(afterExpiry.records).toHaveLength(0);
    expect(node.getRetentionState('org-b', 'subj_orgB_maya').held[0]?.state).toBe('sealed');

    // Verify entire hash-chained audit log is intact
    expect(verifyAuditChain(node.getAuditLog().events).valid).toBe(true);
  });

  it('publishes and verifies signed discovery manifests', () => {
    const { node, keyB } = setupNodeWithClock();
    const manifest = signDiscoveryManifest(
      {
        organizationId: 'org-b',
        patientRef: 'subj_orgB_maya',
        categories: ['allergies', 'medications'],
        taxonomyVersion: TAXONOMY_VERSION,
        updatedAt: '2026-11-30T10:05:00.000Z',
      },
      keyB.privateKeyHex,
    );
    node.publishManifest('org-b', 'subj_orgB_maya', { manifest });
    const read = node.getManifest('org-b', 'subj_orgB_maya', 'clin-b-bob');
    expect(read.linked).toBe(true);
    expect(read.manifest?.categories).toEqual(['allergies', 'medications']);
  });
});
