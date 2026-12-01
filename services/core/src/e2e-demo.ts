import type { AddressInfo } from 'node:net';
import { GlanisApiClient } from '@glanis/api-contract';
import {
  TAXONOMY_VERSION,
  computeDiscoveryCategories,
  computeWithheldWarnings,
  generateKeyPair,
  grantCovers,
  signDeliveryBinding,
  signDiscoveryManifest,
  signGrant,
  signRevocation,
  verifyAuditChain,
  verifyAuditCheckpoint,
  verifyCheckpointAgainstLog,
  verifyLinkStatement,
  verifyRecordVersion,
  type AuditCheckpoint,
  type AuditEvent,
  type OrganizationPublicKey,
  type RecordVersion,
} from '@glanis/domain';
import { GlanisCoreNode } from './core.js';
import { createCoreHttpServer } from './http.js';

export interface DemoStepResult {
  step: number;
  title: string;
  summary: string;
}

export interface FoundationDemoResult {
  steps: DemoStepResult[];
  auditEventCount: number;
  auditChainValid: boolean;
  sealedVersionIds: string[];
  deletedVersionIds: string[];
  patientVisibleAuditTypes: string[];
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Foundation E2E assertion failed: ${message}`);
  }
}

/**
 * Runs the complete 7-step Foundation demonstration from ADR-0003 §9
 * over HTTP against a live GlanisCoreNode hosting Org A and Org B.
 */
export async function runFoundationDemo(
  onStep?: (result: DemoStepResult) => void,
): Promise<FoundationDemoResult> {
  const node = new GlanisCoreNode();
  const server = createCoreHttpServer(node);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const api = new GlanisApiClient(baseUrl);
  const steps: DemoStepResult[] = [];
  const recordStep = (step: number, title: string, summary: string) => {
    const entry = { step, title, summary };
    steps.push(entry);
    onStep?.(entry);
  };

  try {
    const nodeInfo = await api.getNodeInfo();
    const orgA = nodeInfo.organizations.find((o) => o.id === 'org-a')!;
    const orgB = nodeInfo.organizations.find((o) => o.id === 'org-b')!;
    const orgKeys: Record<string, OrganizationPublicKey> = {
      [orgA.id]: { signingKeyId: orgA.signingKeyId, publicKeyHex: orgA.publicKeyHex },
      [orgB.id]: { signingKeyId: orgB.signingKeyId, publicKeyHex: orgB.publicKeyHex },
    };

    // ------------------------------------------------------------------
    // STEP 1: Organization A captures and signs off records
    // ------------------------------------------------------------------
    const allergyDraft = await api.createDraft('org-a', 'subj_orgA_maya', {
      clinicianId: 'clin-a-alice',
      category: 'allergies',
      sensitivityLabels: [],
      content: {
        title: 'Penicillin allergy',
        summary: 'Severe anaphylaxis following amoxicillin (2022)',
      },
    });
    const allergy = (
      await api.signOffDraft('org-a', allergyDraft.draftId, { clinicianId: 'clin-a-alice' })
    ).version;

    const medOrdinaryDraft = await api.createDraft('org-a', 'subj_orgA_maya', {
      clinicianId: 'clin-a-alice',
      category: 'medications',
      sensitivityLabels: [],
      content: {
        title: 'Metformin 500mg',
        summary: '500mg oral twice daily with meals',
      },
    });
    const medOrdinary = (
      await api.signOffDraft('org-a', medOrdinaryDraft.draftId, { clinicianId: 'clin-a-alice' })
    ).version;

    const medSensitiveDraft = await api.createDraft('org-a', 'subj_orgA_maya', {
      clinicianId: 'clin-a-alice',
      category: 'medications',
      sensitivityLabels: ['mental-health'],
      content: {
        title: 'Sertraline 50mg',
        summary: '50mg oral once daily',
      },
    });
    const medSensitive = (
      await api.signOffDraft('org-a', medSensitiveDraft.draftId, { clinicianId: 'clin-a-alice' })
    ).version;

    const encounterDraft = await api.createDraft('org-a', 'subj_orgA_maya', {
      clinicianId: 'clin-a-alice',
      category: 'encounters',
      sensitivityLabels: [],
      content: {
        title: 'Annual wellness visit note',
        summary: 'Free-text clinical impression — hidden from discovery by default.',
      },
    });
    const encounterNote = (
      await api.signOffDraft('org-a', encounterDraft.draftId, { clinicianId: 'clin-a-alice' })
    ).version;

    assert(
      verifyRecordVersion(allergy, orgA.publicKeyHex, orgA.signingKeyId),
      'Org A allergy record signature must verify',
    );
    recordStep(
      1,
      'Organization A captures and signs off records',
      `Dr. Alice Chen signed off 4 immutable records at Harbor Clinic (allergies, 2 medications [1 mental-health], 1 encounters note).`,
    );

    // ------------------------------------------------------------------
    // STEP 2: Patient app links to Org A and syncs its change feed
    // ------------------------------------------------------------------
    const patientKeyA = generateKeyPair('pat_orgA_demo');
    const { linkStatement: linkA } = await api.linkPatient('org-a', {
      subject: 'subj_orgA_maya',
      patientPublicKeyHex: patientKeyA.publicKeyHex,
    });
    assert(
      verifyLinkStatement(linkA, orgA.publicKeyHex, orgA.signingKeyId),
      'Org A LinkStatement must verify',
    );

    const feedA = await api.pullFeed('org-a', 'subj_orgA_maya', 0);
    const localRecords: RecordVersion[] = [];
    const checkpoints: AuditCheckpoint[] = [feedA.checkpoint];
    assert(
      verifyAuditCheckpoint(feedA.checkpoint, orgA.publicKeyHex),
      'Org A audit checkpoint signature must verify',
    );

    for (const item of feedA.items) {
      if (item.kind === 'record-version') {
        assert(
          verifyRecordVersion(item.version, orgA.publicKeyHex, orgA.signingKeyId),
          'Synced record signature must verify locally',
        );
        localRecords.push(item.version);
      }
    }
    assert(localRecords.length === 4, `Expected 4 synced records, got ${localRecords.length}`);
    recordStep(
      2,
      'Patient app syncs change feed into local store',
      `Synced ${localRecords.length} verified records from Org A (cursor=${feedA.nextCursor}) and witnessed audit checkpoint seq #${feedA.checkpoint.seq}.`,
    );

    // ------------------------------------------------------------------
    // STEP 3: Organization B links to the patient and sees the manifest
    // ------------------------------------------------------------------
    // Before linking, Org B cannot see any manifest
    const unlinkedManifest = await api.getManifest('org-b', 'subj_orgB_maya', 'clin-b-bob');
    assert(unlinkedManifest.linked === false && unlinkedManifest.manifest === null, 'Unlinked org must see no manifest');

    // Patient links to Org B with a DISTINCT org-specific key K_B (never reused)
    const patientKeyB = generateKeyPair('pat_orgB_demo');
    assert(
      patientKeyA.publicKeyHex !== patientKeyB.publicKeyHex,
      'Patient keys must be unique per organization',
    );
    const { linkStatement: linkB } = await api.linkPatient('org-b', {
      subject: 'subj_orgB_maya',
      patientPublicKeyHex: patientKeyB.publicKeyHex,
    });
    assert(
      verifyLinkStatement(linkB, orgB.publicKeyHex, orgB.signingKeyId),
      'Org B LinkStatement must verify',
    );

    const discoveredCategories = computeDiscoveryCategories(
      localRecords,
      [],
      [],
      'org-b',
      orgKeys,
      [patientKeyA.publicKeyHex, patientKeyB.publicKeyHex],
    );
    // encounters must be omitted by default; allergies & medications appear
    assert(
      JSON.stringify(discoveredCategories) === JSON.stringify(['allergies', 'medications']),
      `Expected manifest ['allergies','medications'], got ${JSON.stringify(discoveredCategories)}`,
    );

    const manifest = signDiscoveryManifest(
      {
        organizationId: 'org-b',
        patientRef: 'subj_orgB_maya',
        categories: discoveredCategories,
        taxonomyVersion: TAXONOMY_VERSION,
        updatedAt: new Date().toISOString(),
      },
      patientKeyB.privateKeyHex,
    );
    await api.publishManifest('org-b', 'subj_orgB_maya', { manifest });

    const seenByB = await api.getManifest('org-b', 'subj_orgB_maya', 'clin-b-bob');
    assert(seenByB.linked === true, 'Org B should now see patient as linked');
    assert(
      JSON.stringify(seenByB.manifest?.categories) === JSON.stringify(['allergies', 'medications']),
      'Org B should see allergies and medications in manifest (and NOT encounters)',
    );
    recordStep(
      3,
      'Organization B links to the patient and sees the manifest',
      `Linked with distinct key K_B; Org B sees categories [${seenByB.manifest!.categories.join(', ')}] (encounters omitted by default, no counts/dates/content).`,
    );

    // ------------------------------------------------------------------
    // STEP 4: Organization B requests categories
    // ------------------------------------------------------------------
    const accessReq = await api.createAccessRequest('org-b', 'subj_orgB_maya', {
      clinicianId: 'clin-b-bob',
      kind: 'targeted',
      categories: ['allergies', 'medications'],
      requestedSensitive: [],
      purpose: { code: 'treatment', text: 'Pre-operative anesthesia & medication review' },
      requestedDurationDays: 30,
    });

    const feedB1 = await api.pullFeed('org-b', 'subj_orgB_maya', 0);
    checkpoints.push(feedB1.checkpoint);
    const receivedReq = feedB1.items.find(
      (i) => i.kind === 'access-request' && i.request.id === accessReq.id,
    );
    assert(receivedReq !== undefined, 'Patient feed must contain Org B access request');
    recordStep(
      4,
      'Organization B requests categories',
      `Dr. Bob Patel requested [${accessReq.categories.join(', ')}] for "${accessReq.purpose.text}" (${accessReq.requestedDurationDays}d); delivered via Org B feed.`,
    );

    // ------------------------------------------------------------------
    // STEP 5: Patient reviews withheld warnings and approves the request
    // ------------------------------------------------------------------
    const warnings = computeWithheldWarnings(
      ['allergies', 'medications'],
      [],
      localRecords,
      [],
      [],
      'org-b',
      orgKeys,
      [patientKeyA.publicKeyHex, patientKeyB.publicKeyHex],
    );
    assert(
      warnings.length === 1 &&
        warnings[0]?.category === 'medications' &&
        warnings[0]?.withheldCount === 1 &&
        warnings[0]?.safetyCritical === true,
      'Approval UI must warn about withheld sensitive medication',
    );

    const issuedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const grant = signGrant(
      {
        id: 'grant_demo_01',
        patientRef: 'subj_orgB_maya',
        grantee: { organizationId: 'org-b' },
        categories: ['allergies', 'medications'],
        taxonomyVersion: TAXONOMY_VERSION,
        includeSensitive: [], // patient does NOT opt in to mental-health
        purpose: accessReq.purpose,
        issuedAt,
        expiresAt,
        sourceRequestId: accessReq.id,
      },
      patientKeyB.privateKeyHex,
    );
    await api.applyGrant('org-b', { grant });

    // Before delivery, Org B distinguishes "grant active" from "records delivered"
    const preDelivery = await api.getReceivedRecords('org-b', 'subj_orgB_maya', 'clin-b-bob');
    assert(
      preDelivery.deliveryState === 'grant-active-awaiting-delivery',
      `Expected grant-active-awaiting-delivery, got ${preDelivery.deliveryState}`,
    );
    recordStep(
      5,
      'Patient approves the request',
      `Withheld-record safety warning shown for medications (1 mental-health record excluded); patient signed Grant ${grant.id} with K_B; Org B state = "${preDelivery.deliveryState}".`,
    );

    // ------------------------------------------------------------------
    // STEP 6: Patient app delivers matching records to B; clinician reads
    // ------------------------------------------------------------------
    const deliveryBinding = signDeliveryBinding(
      {
        sourceOrganizationId: 'org-a',
        sourceSubject: 'subj_orgA_maya',
        sourcePatientPublicKeyHex: patientKeyA.publicKeyHex,
        targetOrganizationId: 'org-b',
        targetSubject: 'subj_orgB_maya',
        targetPatientPublicKeyHex: patientKeyB.publicKeyHex,
        issuedAt: new Date().toISOString(),
      },
      patientKeyA.privateKeyHex,
      patientKeyB.privateKeyHex,
    );

    const now = new Date().toISOString();
    const matching = localRecords.filter((rec) =>
      grantCovers(grant, [], [grant], rec, [], [], now, {
        organizationPublicKeys: orgKeys,
        granteeLinkStatement: linkB,
        sourceLinkStatement: linkA,
        deliveryBinding,
        mode: 'delivery',
      }),
    );
    assert(
      matching.length === 2 &&
        matching.some((r) => r.versionId === allergy.versionId) &&
        matching.some((r) => r.versionId === medOrdinary.versionId) &&
        !matching.some((r) => r.versionId === medSensitive.versionId) &&
        !matching.some((r) => r.versionId === encounterNote.versionId),
      'Local grantCovers filter must select only Penicillin allergy & Metformin',
    );

    const deliveryRes = await api.deliverRecords('org-b', {
      grantId: grant.id,
      items: matching.map((record) => ({
        record,
        sourceLinkStatement: linkA,
        deliveryBinding,
        labels: [],
        restrictions: [],
      })),
    });
    assert(deliveryRes.acceptedVersionIds.length === 2, 'Org B must accept both covered records');
    assert(deliveryRes.rejected.length === 0, 'No valid delivered record should be rejected');

    const postDelivery = await api.getReceivedRecords('org-b', 'subj_orgB_maya', 'clin-b-bob');
    assert(
      postDelivery.deliveryState === 'records-delivered',
      `Expected records-delivered, got ${postDelivery.deliveryState}`,
    );
    assert(postDelivery.records.length === 2, 'Org B should see 2 delivered records');

    // Dr. Bob reads Penicillin allergy ONLY (leaving Metformin unread/unaccessed)
    const readAllergy = await api.readReceivedRecord(
      'org-b',
      'subj_orgB_maya',
      allergy.versionId,
      'clin-b-bob',
    );
    assert(
      readAllergy.record.content.title === 'Penicillin allergy',
      'Dr. Bob must read Penicillin allergy content',
    );
    recordStep(
      6,
      'App delivers records to B, and a clinician at B reads them',
      `Delivered 2/4 records with dual-signed DeliveryBinding (excluded Sertraline [mental-health] & Encounter note); Org B state = "${postDelivery.deliveryState}"; Dr. Bob opened Penicillin allergy (Metformin left unaccessed).`,
    );

    // ------------------------------------------------------------------
    // STEP 7: Patient revokes the grant -> accessed record sealed, unread deleted
    // ------------------------------------------------------------------
    const revocation = signRevocation(
      {
        grantId: grant.id,
        patientRef: 'subj_orgB_maya',
        issuedAt: new Date().toISOString(),
      },
      patientKeyB.privateKeyHex,
    );
    const revRes = await api.applyRevocation('org-b', { revocation });
    assert(
      revRes.sealedVersionIds.length === 1 && revRes.sealedVersionIds[0] === allergy.versionId,
      'Accessed Penicillin allergy must move to sealed state',
    );
    assert(
      revRes.deletedVersionIds.length === 1 &&
        revRes.deletedVersionIds[0] === medOrdinary.versionId,
      'Never-accessed Metformin must be deleted on revocation',
    );

    // Verify clinical view hides sealed records completely and blocks reads
    const afterRevokeView = await api.getReceivedRecords('org-b', 'subj_orgB_maya', 'clin-b-bob');
    assert(afterRevokeView.deliveryState === 'no-active-grant', 'Expected no-active-grant');
    assert(afterRevokeView.records.length === 0, 'Clinical view must hide sealed records');

    let readDenied = false;
    try {
      await api.readReceivedRecord('org-b', 'subj_orgB_maya', allergy.versionId, 'clin-b-bob');
    } catch {
      readDenied = true;
    }
    assert(readDenied, 'Reading a sealed record through clinical API must be denied');

    // Verify retention state on Org B
    const retention = await api.getRetentionState('org-b', 'subj_orgB_maya');
    assert(
      retention.held.length === 1 &&
        retention.held[0]?.versionId === allergy.versionId &&
        retention.held[0]?.state === 'sealed',
      'Retention store must hold Penicillin allergy in sealed state',
    );
    assert(
      retention.deletedVersionIds.includes(medOrdinary.versionId),
      'Retention store must record Metformin deletion',
    );

    // Patient pulls Org B feed to verify transparency events & audit checkpoints
    const feedB2 = await api.pullFeed('org-b', 'subj_orgB_maya', feedB1.nextCursor);
    checkpoints.push(feedB2.checkpoint);
    const patientAuditEvents: AuditEvent[] = feedB2.items
      .filter((i): i is Extract<typeof i, { kind: 'audit-event' }> => i.kind === 'audit-event')
      .map((i) => i.event);
    const patientVisibleAuditTypes: string[] = patientAuditEvents.map((e) => e.type);

    for (const expectedType of [
      'grant-applied',
      'record-delivered',
      'record-accessed',
      'grant-revoked',
      'record-sealed',
      'record-deleted',
    ]) {
      assert(
        patientVisibleAuditTypes.includes(expectedType),
        `Patient transparency feed missing expected audit event: ${expectedType}`,
      );
    }

    // Verify full hash-chained audit log and every witnessed checkpoint
    const auditLog = await api.getAuditLog();
    const chainCheck = verifyAuditChain(auditLog.events);
    assert(chainCheck.valid, `Audit chain invalid: ${chainCheck.reason}`);
    for (const cp of checkpoints) {
      const pub = orgKeys[cp.organizationId]!.publicKeyHex;
      assert(verifyAuditCheckpoint(cp, pub), 'Checkpoint signature invalid');
      assert(verifyCheckpointAgainstLog(cp, auditLog.events), 'Checkpoint does not match audit log');
    }

    recordStep(
      7,
      'Patient revokes the grant, and accessed records move to sealed state',
      `Revocation applied: Penicillin allergy SEALED (hidden from clinical view, read denied), unaccessed Metformin DELETED; ${patientVisibleAuditTypes.length} transparency events synced; audit chain (${auditLog.events.length} events) & ${checkpoints.length} checkpoints verified.`,
    );

    return {
      steps,
      auditEventCount: auditLog.events.length,
      auditChainValid: chainCheck.valid,
      sealedVersionIds: revRes.sealedVersionIds,
      deletedVersionIds: revRes.deletedVersionIds,
      patientVisibleAuditTypes,
    };
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}
