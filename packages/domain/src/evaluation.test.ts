import { describe, expect, it } from 'vitest';
import {
  CATEGORY_DEFINITIONS,
  CATEGORY_IDS,
  GENESIS_AUDIT_HASH,
  SENSITIVITY_LABELS,
  TAXONOMY_VERSION,
  canRead,
  computeDiscoveryCategories,
  computeWithheldWarnings,
  createAuditEvent,
  evaluateCanRead,
  evaluateGrantCovers,
  grantCovers,
  keyPairFromSeed,
  signAuditCheckpoint,
  signClinicianLabelAssertion,
  signDeliveryBinding,
  signEnteredInErrorAssertion,
  signGrant,
  signLinkStatement,
  signPatientRestriction,
  signRecordVersion,
  signRetractedWrongPatientAssertion,
  signRevocation,
  signSupersessionAssertion,
  verifyAuditChain,
  verifyAuditCheckpoint,
  verifyCheckpointAgainstLog,
  type Clinician,
  type Grant,
  type GrantEvaluationContext,
  type Organization,
  type RecordVersion,
} from './index.js';

function createFixture() {
  const orgAKey = keyPairFromSeed('org-a-key', 'key-org-a-1');
  const orgBKey = keyPairFromSeed('org-b-key', 'key-org-b-1');
  const patientKeyA = keyPairFromSeed('patient-key-at-org-a', 'pat-a-1');
  const patientKeyB = keyPairFromSeed('patient-key-at-org-b', 'pat-b-1');
  const attackerKey = keyPairFromSeed('attacker-key', 'atk-1');

  const clinicianA: Clinician = {
    id: 'clin-a-1',
    organizationId: 'org-a',
    name: 'Dr. Alice Chen',
    role: 'physician',
  };
  const clinicianB1: Clinician = {
    id: 'clin-b-1',
    organizationId: 'org-b',
    name: 'Dr. Bob Patel',
    role: 'physician',
  };
  const clinicianB2: Clinician = {
    id: 'clin-b-2',
    organizationId: 'org-b',
    name: 'Nurse Clara Rossi',
    role: 'nurse',
  };
  const outsiderClinician: Clinician = {
    id: 'clin-c-1',
    organizationId: 'org-c',
    name: 'Dr. Eve Outsider',
    role: 'physician',
  };

  const orgA: Organization = {
    id: 'org-a',
    nodeId: 'node-1',
    name: 'Harbor Clinic (Org A)',
    signingKeyId: orgAKey.keyId,
    publicKeyHex: orgAKey.publicKeyHex,
    careTeam: [clinicianA],
  };

  const orgB: Organization = {
    id: 'org-b',
    nodeId: 'node-1',
    name: 'City Hospital (Org B)',
    signingKeyId: orgBKey.keyId,
    publicKeyHex: orgBKey.publicKeyHex,
    careTeam: [clinicianB1, clinicianB2],
  };

  const subjectA = 'subj_orgA_patient01';
  const subjectB = 'subj_orgB_patient01';

  const linkA = signLinkStatement(
    {
      organizationId: orgA.id,
      subject: subjectA,
      patientPublicKeyHex: patientKeyA.publicKeyHex,
      issuedAt: '2026-11-30T10:00:00.000Z',
      signingKeyId: orgAKey.keyId,
    },
    orgAKey.privateKeyHex,
  );

  const linkB = signLinkStatement(
    {
      organizationId: orgB.id,
      subject: subjectB,
      patientPublicKeyHex: patientKeyB.publicKeyHex,
      issuedAt: '2026-11-30T10:05:00.000Z',
      signingKeyId: orgBKey.keyId,
    },
    orgBKey.privateKeyHex,
  );

  const deliveryBinding = signDeliveryBinding(
    {
      sourceOrganizationId: orgA.id,
      sourceSubject: subjectA,
      sourcePatientPublicKeyHex: patientKeyA.publicKeyHex,
      targetOrganizationId: orgB.id,
      targetSubject: subjectB,
      targetPatientPublicKeyHex: patientKeyB.publicKeyHex,
      issuedAt: '2026-11-30T10:15:00.000Z',
    },
    patientKeyA.privateKeyHex,
    patientKeyB.privateKeyHex,
  );

  const orgKeys = {
    [orgA.id]: { signingKeyId: orgAKey.keyId, publicKeyHex: orgAKey.publicKeyHex },
    [orgB.id]: { signingKeyId: orgBKey.keyId, publicKeyHex: orgBKey.publicKeyHex },
  };

  const makeRecord = (overrides?: Partial<Parameters<typeof signRecordVersion>[0]>): RecordVersion =>
    signRecordVersion(
      {
        recordId: 'rec-allergy-1',
        versionId: 'ver-allergy-1-v1',
        previousVersionId: null,
        originatingNodeId: 'node-1',
        originatingOrganizationId: orgA.id,
        subject: subjectA,
        author: {
          clinicianId: clinicianA.id,
          name: clinicianA.name,
          role: clinicianA.role,
        },
        authoredAt: '2026-11-30T10:01:00.000Z',
        signedOffAt: '2026-11-30T10:02:00.000Z',
        category: 'allergies',
        sensitivityLabels: [],
        content: {
          title: 'Penicillin allergy',
          summary: 'Anaphylaxis after amoxicillin (2022)',
          data: { substance: 'Penicillin', severity: 'severe' },
        },
        signingKeyId: orgAKey.keyId,
        ...overrides,
      },
      orgAKey.privateKeyHex,
    );

  const makeGrant = (overrides?: Partial<Parameters<typeof signGrant>[0]>): Grant =>
    signGrant(
      {
        id: 'grant-1',
        patientRef: subjectB,
        grantee: { organizationId: orgB.id },
        categories: ['allergies', 'medications'],
        taxonomyVersion: TAXONOMY_VERSION,
        includeSensitive: [],
        purpose: { code: 'treatment', text: 'Pre-operative assessment' },
        issuedAt: '2026-11-30T10:10:00.000Z',
        expiresAt: '2026-12-30T10:10:00.000Z',
        ...overrides,
      },
      patientKeyB.privateKeyHex,
    );

  const baseContext: GrantEvaluationContext = {
    organizationPublicKeys: orgKeys,
    granteeLinkStatement: linkB,
    sourceLinkStatement: linkA,
    deliveryBinding,
  };

  return {
    orgAKey,
    orgBKey,
    patientKeyA,
    patientKeyB,
    attackerKey,
    clinicianA,
    clinicianB1,
    clinicianB2,
    outsiderClinician,
    orgA,
    orgB,
    subjectA,
    subjectB,
    linkA,
    linkB,
    deliveryBinding,
    orgKeys,
    makeRecord,
    makeGrant,
    baseContext,
    now: '2026-11-30T12:00:00.000Z',
  };
}

describe('ADR-0004 taxonomy', () => {
  it('defines the 15 IPS-aligned categories and 6 sensitivity labels', () => {
    expect(CATEGORY_IDS).toHaveLength(15);
    expect(SENSITIVITY_LABELS).toHaveLength(6);
    expect(CATEGORY_DEFINITIONS.encounters.discoverableByDefault).toBe(false);
    for (const id of CATEGORY_IDS) {
      if (id !== 'encounters') {
        expect(CATEGORY_DEFINITIONS[id].discoverableByDefault).toBe(true);
      }
    }
  });

  it('automatically applies sexual-reproductive-health label to pregnancy records', () => {
    const f = createFixture();
    const preg = f.makeRecord({
      recordId: 'rec-preg-1',
      versionId: 'ver-preg-1',
      category: 'pregnancy',
      sensitivityLabels: [],
      content: { title: 'Pregnancy status', summary: '12 weeks gestation' },
    });
    expect(preg.sensitivityLabels).toEqual(['sexual-reproductive-health']);
  });
});

describe('ADR-0003 §5 grantCovers', () => {
  it('allows a valid cross-org record covered by an active grant', () => {
    const f = createFixture();
    const record = f.makeRecord();
    const grant = f.makeGrant();
    expect(grantCovers(grant, [], [], record, [], [], f.now, f.baseContext)).toBe(true);
  });

  it('rejects tampered record content or forged grant signatures', () => {
    const f = createFixture();
    const record = f.makeRecord();
    const tamperedRecord: RecordVersion = {
      ...record,
      content: { ...record.content, title: 'Tampered allergy' },
    };
    const grant = f.makeGrant();

    const res1 = evaluateGrantCovers(grant, [], [], tamperedRecord, [], [], f.now, f.baseContext);
    expect(res1.allowed).toBe(false);
    expect(res1.reasons).toContain('invalid-record-signature');

    const forgedGrant = signGrant(
      {
        id: 'grant-forged',
        patientRef: f.subjectB,
        grantee: { organizationId: f.orgB.id },
        categories: ['allergies'],
        taxonomyVersion: TAXONOMY_VERSION,
        includeSensitive: [],
        purpose: { code: 'treatment', text: 'Forged' },
        issuedAt: '2026-11-30T10:10:00.000Z',
        expiresAt: '2026-12-30T10:10:00.000Z',
      },
      f.attackerKey.privateKeyHex,
    );
    const res2 = evaluateGrantCovers(forgedGrant, [], [], record, [], [], f.now, f.baseContext);
    expect(res2.allowed).toBe(false);
    expect(res2.reasons).toContain('invalid-grant-signature');
  });

  it('rejects missing or invalid delivery binding / subject mismatch', () => {
    const f = createFixture();
    const record = f.makeRecord();
    const grant = f.makeGrant();

    const noBinding = evaluateGrantCovers(grant, [], [], record, [], [], f.now, {
      ...f.baseContext,
      deliveryBinding: undefined,
    });
    expect(noBinding.allowed).toBe(false);
    expect(noBinding.reasons).toContain('missing-delivery-binding');

    // Delivery binding signed with wrong source key
    const badBinding = signDeliveryBinding(
      {
        sourceOrganizationId: f.orgA.id,
        sourceSubject: f.subjectA,
        sourcePatientPublicKeyHex: f.patientKeyA.publicKeyHex,
        targetOrganizationId: f.orgB.id,
        targetSubject: f.subjectB,
        targetPatientPublicKeyHex: f.patientKeyB.publicKeyHex,
        issuedAt: '2026-11-30T10:15:00.000Z',
      },
      f.attackerKey.privateKeyHex,
      f.patientKeyB.privateKeyHex,
    );
    const badRes = evaluateGrantCovers(grant, [], [], record, [], [], f.now, {
      ...f.baseContext,
      deliveryBinding: badBinding,
    });
    expect(badRes.allowed).toBe(false);
    expect(badRes.reasons).toContain('invalid-delivery-binding');
  });

  it('enforces expiry strictly', () => {
    const f = createFixture();
    const record = f.makeRecord();
    const grant = f.makeGrant({ expiresAt: '2026-11-30T12:00:00.000Z' });

    // Exactly at expiresAt -> expired
    const atExpiry = evaluateGrantCovers(
      grant,
      [],
      [],
      record,
      [],
      [],
      '2026-11-30T12:00:00.000Z',
      f.baseContext,
    );
    expect(atExpiry.allowed).toBe(false);
    expect(atExpiry.reasons).toContain('grant-expired');

    // 1 second before expiresAt -> active
    expect(
      grantCovers(grant, [], [], record, [], [], '2026-11-30T11:59:59.000Z', f.baseContext),
    ).toBe(true);
  });

  it('enforces valid revocation and ignores forged revocation', () => {
    const f = createFixture();
    const record = f.makeRecord();
    const grant = f.makeGrant();

    const forgedRev = signRevocation(
      { grantId: grant.id, patientRef: f.subjectB, issuedAt: '2026-11-30T11:00:00.000Z' },
      f.attackerKey.privateKeyHex,
    );
    expect(grantCovers(grant, [forgedRev], [], record, [], [], f.now, f.baseContext)).toBe(true);

    const validRev = signRevocation(
      { grantId: grant.id, patientRef: f.subjectB, issuedAt: '2026-11-30T11:00:00.000Z' },
      f.patientKeyB.privateKeyHex,
    );
    const res = evaluateGrantCovers(grant, [validRev], [], record, [], [], f.now, f.baseContext);
    expect(res.allowed).toBe(false);
    expect(res.reasons).toContain('grant-revoked');
  });

  it('enforces grant replacement (including changing clinician audience) and ignores invalid replacements', () => {
    const f = createFixture();
    const record = f.makeRecord();
    const grant = f.makeGrant({ id: 'grant-old', categories: ['allergies', 'medications'] });

    // Replacement narrowed to one clinician and fewer categories
    const replacement = f.makeGrant({
      id: 'grant-new',
      replaces: 'grant-old',
      grantee: { organizationId: f.orgB.id, clinicianId: f.clinicianB1.id },
      categories: ['medications'],
    });

    const oldRes = evaluateGrantCovers(
      grant,
      [],
      [replacement],
      record,
      [],
      [],
      f.now,
      f.baseContext,
    );
    expect(oldRes.allowed).toBe(false);
    expect(oldRes.reasons).toContain('grant-replaced');

    // Replacement for a different patientRef must NOT end the grant
    const wrongPatientRep = f.makeGrant({
      id: 'grant-other-patient',
      patientRef: 'subj_orgB_other',
      replaces: 'grant-old',
    });
    expect(
      grantCovers(grant, [], [wrongPatientRep], record, [], [], f.now, f.baseContext),
    ).toBe(true);

    // Replacement for a different org must NOT end the grant
    const wrongOrgRep = f.makeGrant({
      id: 'grant-other-org',
      grantee: { organizationId: 'org-other' },
      replaces: 'grant-old',
    });
    expect(grantCovers(grant, [], [wrongOrgRep], record, [], [], f.now, f.baseContext)).toBe(
      true,
    );
  });

  it('enforces category matching', () => {
    const f = createFixture();
    const imagingRec = f.makeRecord({
      recordId: 'rec-img-1',
      versionId: 'ver-img-1',
      category: 'imaging',
      content: { title: 'Chest X-Ray', summary: 'Clear lungs' },
    });
    const grant = f.makeGrant({ categories: ['allergies'] });
    const res = evaluateGrantCovers(grant, [], [], imagingRec, [], [], f.now, f.baseContext);
    expect(res.allowed).toBe(false);
    expect(res.reasons).toContain('category-not-covered');
  });

  it('enforces sensitivity opt-in across embedded labels, late clinician labels, and patient restrictions', () => {
    const f = createFixture();
    const mentalMed = f.makeRecord({
      recordId: 'rec-med-mh',
      versionId: 'ver-med-mh-1',
      category: 'medications',
      sensitivityLabels: ['mental-health'],
      content: { title: 'Sertraline 50mg', summary: 'Daily SSRI' },
    });

    const ordinaryGrant = f.makeGrant({ categories: ['medications'], includeSensitive: [] });
    const resDenied = evaluateGrantCovers(
      ordinaryGrant,
      [],
      [],
      mentalMed,
      [],
      [],
      f.now,
      f.baseContext,
    );
    expect(resDenied.allowed).toBe(false);
    expect(resDenied.reasons).toContain('sensitivity-not-covered');

    const optInGrant = f.makeGrant({
      categories: ['medications'],
      includeSensitive: ['mental-health'],
    });
    expect(grantCovers(optInGrant, [], [], mentalMed, [], [], f.now, f.baseContext)).toBe(true);

    // Late clinician label assertion adds substance-use -> optInGrant no longer covers it
    const lateLabel = signClinicianLabelAssertion(
      {
        id: 'lbl-1',
        type: 'clinician-label',
        organizationId: f.orgA.id,
        subject: f.subjectA,
        recordId: mentalMed.recordId,
        versionId: mentalMed.versionId,
        addedLabels: ['substance-use'],
        issuedAt: '2026-11-30T11:30:00.000Z',
        signingKeyId: f.orgAKey.keyId,
      },
      f.orgAKey.privateKeyHex,
    );
    const resLate = evaluateGrantCovers(
      optInGrant,
      [],
      [],
      mentalMed,
      [lateLabel],
      [],
      f.now,
      f.baseContext,
    );
    expect(resLate.allowed).toBe(false);
    expect(resLate.reasons).toContain('sensitivity-not-covered');

    // Patient restriction adding genetic label (signed with K_A) blocks optInGrant
    const patLabelRest = signPatientRestriction(
      {
        id: 'pr-1',
        type: 'patient-restriction',
        recordId: mentalMed.recordId,
        versionId: mentalMed.versionId,
        addedLabels: ['genetic'],
        patientRestricted: false,
        issuedAt: '2026-11-30T11:35:00.000Z',
        signerPublicKeyHex: f.patientKeyA.publicKeyHex,
      },
      f.patientKeyA.privateKeyHex,
    );
    const resPatLbl = evaluateGrantCovers(
      optInGrant,
      [],
      [],
      mentalMed,
      [],
      [patLabelRest],
      f.now,
      f.baseContext,
    );
    expect(resPatLbl.allowed).toBe(false);
    expect(resPatLbl.reasons).toContain('sensitivity-not-covered');
  });

  it('never covers a record with patient-restricted even if all sensitivity labels are opted in', () => {
    const f = createFixture();
    const record = f.makeRecord();
    const fullOptInGrant = f.makeGrant({
      categories: ['allergies'],
      includeSensitive: [...SENSITIVITY_LABELS],
    });
    const restriction = signPatientRestriction(
      {
        id: 'pr-block',
        type: 'patient-restriction',
        recordId: record.recordId,
        versionId: record.versionId,
        addedLabels: [],
        patientRestricted: true,
        issuedAt: '2026-11-30T11:00:00.000Z',
        signerPublicKeyHex: f.patientKeyA.publicKeyHex,
      },
      f.patientKeyA.privateKeyHex,
    );

    const res = evaluateGrantCovers(
      fullOptInGrant,
      [],
      [],
      record,
      [],
      [restriction],
      f.now,
      f.baseContext,
    );
    expect(res.allowed).toBe(false);
    expect(res.patientRestricted).toBe(true);
    expect(res.reasons).toContain('patient-restricted');
  });

  it('blocks superseded versions on delivery but keeps already-held superseded versions readable in history', () => {
    const f = createFixture();
    const v1 = f.makeRecord({ versionId: 'ver-1' });
    const v2 = f.makeRecord({
      versionId: 'ver-2',
      previousVersionId: 'ver-1',
      content: { title: 'Penicillin allergy (updated)', summary: 'Confirmed severe reaction' },
    });
    const supersession = signSupersessionAssertion(
      {
        id: 'sup-1',
        type: 'supersession',
        organizationId: f.orgA.id,
        subject: f.subjectA,
        supersededVersionId: v1.versionId,
        issuedAt: '2026-11-30T11:00:00.000Z',
        signingKeyId: f.orgAKey.keyId,
      },
      f.orgAKey.privateKeyHex,
    );
    const grant = f.makeGrant();

    // Via supersession assertion: blocked for delivery
    const deliveryRes = evaluateGrantCovers(grant, [], [], v1, [], [], f.now, {
      ...f.baseContext,
      mode: 'delivery',
      statusState: { supersessionAssertions: [supersession] },
    });
    expect(deliveryRes.allowed).toBe(false);
    expect(deliveryRes.reasons).toContain('version-superseded');

    // Via known newer version: also blocked for delivery
    const deliveryViaNewVer = evaluateGrantCovers(grant, [], [], v1, [], [], f.now, {
      ...f.baseContext,
      mode: 'delivery',
      statusState: { knownVersions: [v1, v2] },
    });
    expect(deliveryViaNewVer.allowed).toBe(false);
    expect(deliveryViaNewVer.reasons).toContain('version-superseded');

    // Already-held superseded version: allowed under mode 'held' and canRead (ADR-0002 §2)
    expect(
      grantCovers(grant, [], [], v1, [], [], f.now, {
        ...f.baseContext,
        mode: 'held',
        statusState: { supersessionAssertions: [supersession] },
      }),
    ).toBe(true);
    expect(
      canRead(f.clinicianB1, f.orgB, grant, [], [], v1, [], [], f.now, {
        ...f.baseContext,
        statusState: { supersessionAssertions: [supersession] },
      }),
    ).toBe(true);
  });

  it('blocks entered-in-error and retracted-wrong-patient in both delivery and held modes', () => {
    const f = createFixture();
    const v1 = f.makeRecord({ recordId: 'rec-err', versionId: 'ver-err-1' });
    const v2 = f.makeRecord({
      recordId: 'rec-err',
      versionId: 'ver-err-2',
      previousVersionId: 'ver-err-1',
    });
    const grant = f.makeGrant();

    const eie = signEnteredInErrorAssertion(
      {
        id: 'eie-1',
        type: 'entered-in-error',
        organizationId: f.orgA.id,
        subject: f.subjectA,
        versionId: v1.versionId,
        issuedAt: '2026-11-30T11:10:00.000Z',
        signingKeyId: f.orgAKey.keyId,
      },
      f.orgAKey.privateKeyHex,
    );

    expect(
      grantCovers(grant, [], [], v1, [], [], f.now, {
        ...f.baseContext,
        mode: 'delivery',
        statusState: { enteredInErrorAssertions: [eie] },
      }),
    ).toBe(false);
    expect(
      canRead(f.clinicianB1, f.orgB, grant, [], [], v1, [], [], f.now, {
        ...f.baseContext,
        statusState: { enteredInErrorAssertions: [eie] },
      }),
    ).toBe(false);

    // retracted-wrong-patient applies to EVERY version of the recordId
    const retracted = signRetractedWrongPatientAssertion(
      {
        id: 'ret-1',
        type: 'retracted-wrong-patient',
        organizationId: f.orgA.id,
        subject: f.subjectA,
        recordId: 'rec-err',
        issuedAt: '2026-11-30T11:20:00.000Z',
        signingKeyId: f.orgAKey.keyId,
      },
      f.orgAKey.privateKeyHex,
    );

    for (const ver of [v1, v2]) {
      expect(
        grantCovers(grant, [], [], ver, [], [], f.now, {
          ...f.baseContext,
          mode: 'delivery',
          statusState: { retractedWrongPatientAssertions: [retracted] },
        }),
      ).toBe(false);
      expect(
        canRead(f.clinicianB1, f.orgB, grant, [], [], ver, [], [], f.now, {
          ...f.baseContext,
          statusState: { retractedRecordIds: ['rec-err'] },
        }),
      ).toBe(false);
    }
  });
});

describe('ADR-0003 §5 canRead', () => {
  it('enforces care-team membership and optional clinician narrowing', () => {
    const f = createFixture();
    const record = f.makeRecord();

    const teamGrant = f.makeGrant({ grantee: { organizationId: f.orgB.id } });
    expect(canRead(f.clinicianB1, f.orgB, teamGrant, [], [], record, [], [], f.now, f.baseContext)).toBe(true);
    expect(canRead(f.clinicianB2, f.orgB, teamGrant, [], [], record, [], [], f.now, f.baseContext)).toBe(true);

    const outsiderRes = evaluateCanRead(
      f.outsiderClinician,
      f.orgB,
      teamGrant,
      [],
      [],
      record,
      [],
      [],
      f.now,
      f.baseContext,
    );
    expect(outsiderRes.allowed).toBe(false);
    expect(outsiderRes.reasons).toContain('reader-not-in-care-team');

    const narrowedGrant = f.makeGrant({
      grantee: { organizationId: f.orgB.id, clinicianId: f.clinicianB1.id },
    });
    expect(canRead(f.clinicianB1, f.orgB, narrowedGrant, [], [], record, [], [], f.now, f.baseContext)).toBe(true);
    const otherMemberRes = evaluateCanRead(
      f.clinicianB2,
      f.orgB,
      narrowedGrant,
      [],
      [],
      record,
      [],
      [],
      f.now,
      f.baseContext,
    );
    expect(otherMemberRes.allowed).toBe(false);
    expect(otherMemberRes.reasons).toContain('reader-not-named-clinician');
  });
});

describe('Discovery manifest and withheld-record warnings', () => {
  it('omits encounters and categories where every record is labeled/restricted, and computes withheld warnings', () => {
    const f = createFixture();
    const allergy = f.makeRecord({ recordId: 'r1', versionId: 'v1', category: 'allergies' });
    const ordinaryMed = f.makeRecord({
      recordId: 'r2',
      versionId: 'v2',
      category: 'medications',
      content: { title: 'Metformin', summary: '500mg BID' },
    });
    const sensitiveMed = f.makeRecord({
      recordId: 'r3',
      versionId: 'v3',
      category: 'medications',
      sensitivityLabels: ['mental-health'],
      content: { title: 'Sertraline', summary: '50mg daily' },
    });
    const preg = f.makeRecord({
      recordId: 'r4',
      versionId: 'v4',
      category: 'pregnancy',
      content: { title: 'Pregnancy', summary: '12w' },
    });
    const note = f.makeRecord({
      recordId: 'r5',
      versionId: 'v5',
      category: 'encounters',
      content: { title: 'Visit note', summary: 'Free text' },
    });

    const records = [allergy, ordinaryMed, sensitiveMed, preg, note];
    const discovered = computeDiscoveryCategories(
      records,
      [],
      [],
      f.orgB.id,
      f.orgKeys,
      [f.patientKeyA.publicKeyHex, f.patientKeyB.publicKeyHex],
    );
    // allergies & medications appear; pregnancy is hidden (all records auto-labeled); encounters is hidden by default
    expect(discovered).toEqual(['allergies', 'medications']);

    // For Org A (author), none of its own records appear in discovery manifest
    const discoveredForA = computeDiscoveryCategories(
      records,
      [],
      [],
      f.orgA.id,
      f.orgKeys,
      [f.patientKeyA.publicKeyHex],
    );
    expect(discoveredForA).toEqual([]);

    // Withheld warnings when granting medications without mental-health opt-in
    const warnings = computeWithheldWarnings(
      ['allergies', 'medications'],
      [],
      records,
      [],
      [],
      f.orgB.id,
      f.orgKeys,
      [f.patientKeyA.publicKeyHex, f.patientKeyB.publicKeyHex],
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      category: 'medications',
      withheldCount: 1,
      totalCount: 2,
      missingLabels: ['mental-health'],
      safetyCritical: true,
    });
  });
});

describe('ADR-0002 §5 hash-chained audit log and checkpoints', () => {
  it('verifies a valid chain and detects tampering', () => {
    const f = createFixture();
    const e1 = createAuditEvent({
      seq: 1,
      id: 'aud-1',
      timestamp: '2026-11-30T10:00:00.000Z',
      nodeId: 'node-1',
      organizationId: f.orgA.id,
      patientRef: f.subjectA,
      actor: { kind: 'patient', id: f.subjectA },
      type: 'patient-linked',
      details: {},
      previousHash: GENESIS_AUDIT_HASH,
    });
    const e2 = createAuditEvent({
      seq: 2,
      id: 'aud-2',
      timestamp: '2026-11-30T10:01:00.000Z',
      nodeId: 'node-1',
      organizationId: f.orgA.id,
      patientRef: f.subjectA,
      actor: { kind: 'clinician', id: f.clinicianA.id },
      type: 'record-signed-off',
      details: { versionId: 'v1' },
      previousHash: e1.hash,
    });

    expect(verifyAuditChain([e1, e2])).toEqual({ valid: true });

    const checkpoint = signAuditCheckpoint(
      {
        nodeId: 'node-1',
        organizationId: f.orgA.id,
        seq: 2,
        chainHeadHash: e2.hash,
        timestamp: '2026-11-30T10:01:01.000Z',
        signingKeyId: f.orgAKey.keyId,
      },
      f.orgAKey.privateKeyHex,
    );
    expect(verifyAuditCheckpoint(checkpoint, f.orgAKey.publicKeyHex)).toBe(true);
    expect(verifyCheckpointAgainstLog(checkpoint, [e1, e2])).toBe(true);

    // Tamper with e1 details -> chain breaks and checkpoint detects rewrite
    const tampered = { ...e1, details: { rewritten: true } };
    expect(verifyAuditChain([tampered, e2]).valid).toBe(false);
  });
});
