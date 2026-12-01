import {
  GlanisApiClient,
  type DeliveryItem,
  type NodeInfoResponse,
} from '@glanis/api-contract';
import {
  TAXONOMY_VERSION,
  computeDiscoveryCategories,
  deriveVersionStatus,
  generateKeyPair,
  grantCovers,
  signDeliveryBinding,
  signDiscoveryManifest,
  signGrant,
  signPatientRestriction,
  signRequestDecline,
  signRevocation,
  verifyAuditCheckpoint,
  verifyLinkStatement,
  verifyRecordVersion,
  type AccessRequest,
  type AuditCheckpoint,
  type AuditEvent,
  type CategoryId,
  type ClinicianLabelAssertion,
  type DiscoveryOverrides,
  type EnteredInErrorAssertion,
  type Grant,
  type KeyPair,
  type LinkStatement,
  type Organization,
  type OrganizationId,
  type OrganizationPublicKey,
  type PatientRestriction,
  type RecordId,
  type RecordVersion,
  type RetractedWrongPatientAssertion,
  type Revocation,
  type SensitivityLabel,
  type SubjectId,
  type SupersessionAssertion,
  type VersionId,
} from '@glanis/domain';

export interface OrgLinkState {
  organizationId: OrganizationId;
  subject: SubjectId;
  keyPair: KeyPair;
  linkStatement: LinkStatement;
  cursor: number;
  lastPublishedManifestCategories: CategoryId[];
}

export interface LocalGrantRecord {
  grant: Grant;
  ackStatus: 'pending' | 'acknowledged';
  appliedAt?: string;
}

export interface LocalRevocationRecord {
  revocation: Revocation;
  organizationId: OrganizationId;
  ackStatus: 'pending' | 'acknowledged';
  appliedAt?: string;
  sealedVersionIds?: VersionId[];
  deletedVersionIds?: VersionId[];
}

export interface LocalCheckpointEntry {
  checkpoint: AuditCheckpoint;
  verified: boolean;
}

export interface PatientLocalState {
  links: Record<OrganizationId, OrgLinkState>;
  records: Record<VersionId, RecordVersion>;
  clinicianLabels: ClinicianLabelAssertion[];
  supersessions: SupersessionAssertion[];
  enteredInError: EnteredInErrorAssertion[];
  retractedWrongPatient: RetractedWrongPatientAssertion[];
  retractedRecordIds: RecordId[];
  restrictions: PatientRestriction[];
  requests: Record<string, AccessRequest>;
  grants: Record<string, LocalGrantRecord>;
  revocations: Record<string, LocalRevocationRecord>;
  deliveredVersionsByOrg: Record<OrganizationId, VersionId[]>;
  discoveryOverrides: Record<OrganizationId, DiscoveryOverrides>;
  auditEvents: AuditEvent[];
  checkpoints: LocalCheckpointEntry[];
}

const STORAGE_KEY = 'glanis-patient-local-store-v1';

export function createEmptyPatientState(): PatientLocalState {
  return {
    links: {},
    records: {},
    clinicianLabels: [],
    supersessions: [],
    enteredInError: [],
    retractedWrongPatient: [],
    retractedRecordIds: [],
    restrictions: [],
    requests: {},
    grants: {},
    revocations: {},
    deliveredVersionsByOrg: {},
    discoveryOverrides: {},
    auditEvents: [],
    checkpoints: [],
  };
}

export function loadPatientState(): PatientLocalState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createEmptyPatientState();
    return { ...createEmptyPatientState(), ...(JSON.parse(raw) as Partial<PatientLocalState>) };
  } catch {
    return createEmptyPatientState();
  }
}

export function savePatientState(state: PatientLocalState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors in prototype
  }
}

export function clearPatientState(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function buildOrgPublicKeys(
  organizations: readonly Organization[],
): Record<OrganizationId, OrganizationPublicKey> {
  const map: Record<OrganizationId, OrganizationPublicKey> = {};
  for (const org of organizations) {
    map[org.id] = { signingKeyId: org.signingKeyId, publicKeyHex: org.publicKeyHex };
  }
  return map;
}

function makeId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
}

/**
 * Pure helper to build the status state from the patient's local replica.
 */
export function buildLocalStatusState(state: PatientLocalState) {
  return {
    supersessionAssertions: state.supersessions,
    enteredInErrorAssertions: state.enteredInError,
    retractedWrongPatientAssertions: state.retractedWrongPatient,
    retractedRecordIds: state.retractedRecordIds,
    knownVersions: Object.values(state.records),
  };
}

export async function linkOrgInStore(
  api: GlanisApiClient,
  state: PatientLocalState,
  nodeInfo: NodeInfoResponse,
  orgId: OrganizationId,
  subject: SubjectId,
): Promise<PatientLocalState> {
  const org = nodeInfo.organizations.find((o) => o.id === orgId);
  if (!org) throw new Error(`Unknown organization ${orgId}`);

  // ADR-0002 §6: Create a fresh patient key specific to this organization (never reused).
  const keyPair = generateKeyPair(`pat_${orgId}_${Date.now()}`);
  const { linkStatement } = await api.linkPatient(orgId, {
    subject,
    patientPublicKeyHex: keyPair.publicKeyHex,
  });

  if (!verifyLinkStatement(linkStatement, org.publicKeyHex, org.signingKeyId)) {
    throw new Error(`Invalid link statement signature from ${org.name}`);
  }

  const next: PatientLocalState = {
    ...state,
    links: {
      ...state.links,
      [orgId]: {
        organizationId: orgId,
        subject,
        keyPair,
        linkStatement,
        cursor: 0,
        lastPublishedManifestCategories: [],
      },
    },
  };

  return syncAllLinkedOrgs(api, next, nodeInfo);
}

export async function syncAllLinkedOrgs(
  api: GlanisApiClient,
  state: PatientLocalState,
  nodeInfo: NodeInfoResponse,
): Promise<PatientLocalState> {
  const orgKeys = buildOrgPublicKeys(nodeInfo.organizations);
  let next: PatientLocalState = {
    ...state,
    links: { ...state.links },
    records: { ...state.records },
    clinicianLabels: [...state.clinicianLabels],
    supersessions: [...state.supersessions],
    enteredInError: [...state.enteredInError],
    retractedWrongPatient: [...state.retractedWrongPatient],
    retractedRecordIds: [...state.retractedRecordIds],
    requests: { ...state.requests },
    grants: { ...state.grants },
    revocations: { ...state.revocations },
    deliveredVersionsByOrg: { ...state.deliveredVersionsByOrg },
    auditEvents: [...state.auditEvents],
    checkpoints: [...state.checkpoints],
  };

  // 1. Pull change feeds incrementally from each linked organization
  for (const link of Object.values(next.links)) {
    const orgKey = orgKeys[link.organizationId];
    if (!orgKey) continue;
    const feed = await api.pullFeed(link.organizationId, link.subject, link.cursor);

    const cpVerified = verifyAuditCheckpoint(feed.checkpoint, orgKey.publicKeyHex);
    const cpExists = next.checkpoints.some(
      (c) =>
        c.checkpoint.organizationId === feed.checkpoint.organizationId &&
        c.checkpoint.seq === feed.checkpoint.seq,
    );
    if (!cpExists) {
      next.checkpoints.push({ checkpoint: feed.checkpoint, verified: cpVerified });
    }

    for (const item of feed.items) {
      switch (item.kind) {
        case 'record-version': {
          const v = item.version;
          const vOrgKey = orgKeys[v.originatingOrganizationId];
          if (
            vOrgKey &&
            verifyRecordVersion(v, vOrgKey.publicKeyHex, vOrgKey.signingKeyId) &&
            !next.retractedRecordIds.includes(v.recordId)
          ) {
            next.records[v.versionId] = v;
          }
          break;
        }
        case 'clinician-label': {
          if (!next.clinicianLabels.some((l) => l.id === item.assertion.id)) {
            next.clinicianLabels.push(item.assertion);
          }
          break;
        }
        case 'supersession': {
          if (!next.supersessions.some((s) => s.id === item.assertion.id)) {
            next.supersessions.push(item.assertion);
          }
          break;
        }
        case 'entered-in-error': {
          if (!next.enteredInError.some((e) => e.id === item.assertion.id)) {
            next.enteredInError.push(item.assertion);
          }
          break;
        }
        case 'retracted-wrong-patient': {
          if (!next.retractedWrongPatient.some((r) => r.id === item.assertion.id)) {
            next.retractedWrongPatient.push(item.assertion);
          }
          if (!next.retractedRecordIds.includes(item.assertion.recordId)) {
            next.retractedRecordIds.push(item.assertion.recordId);
          }
          // ADR-0002 §2: Purge all versions of retracted recordId from local store
          for (const [verId, rec] of Object.entries(next.records)) {
            if (rec.recordId === item.assertion.recordId) {
              delete next.records[verId];
            }
          }
          break;
        }
        case 'access-request': {
          next.requests[item.request.id] = item.request;
          break;
        }
        case 'consent-ack': {
          if (item.ack.kind === 'grant-applied' && next.grants[item.ack.targetId]) {
            next.grants[item.ack.targetId] = {
              ...next.grants[item.ack.targetId]!,
              ackStatus: 'acknowledged',
              appliedAt: item.ack.appliedAt,
            };
          } else if (item.ack.kind === 'revocation-applied' && next.revocations[item.ack.targetId]) {
            next.revocations[item.ack.targetId] = {
              ...next.revocations[item.ack.targetId]!,
              ackStatus: 'acknowledged',
              appliedAt: item.ack.appliedAt,
            };
          }
          break;
        }
        case 'audit-event': {
          if (!next.auditEvents.some((a) => a.id === item.event.id)) {
            next.auditEvents.push(item.event);
          }
          break;
        }
      }
    }

    // Also refresh latest access request statuses for this org
    const reqList = await api.getAccessRequests(link.organizationId, link.subject);
    for (const r of reqList.requests) {
      next.requests[r.id] = r;
    }

    next.links[link.organizationId] = {
      ...link,
      cursor: feed.nextCursor,
    };
  }

  // 2. Recompute and publish Discovery Manifests for each linked organization
  next = await publishAllManifests(api, next, nodeInfo);

  // 3. Push content-less updates to orgs holding affected versions/records (ADR-0003 §6)
  for (const link of Object.values(next.links)) {
    const heldVersionIds = new Set(next.deliveredVersionsByOrg[link.organizationId] ?? []);
    if (heldVersionIds.size === 0 && next.retractedWrongPatient.length === 0) continue;

    const supersessions = next.supersessions.filter((s) =>
      heldVersionIds.has(s.supersededVersionId),
    );
    const enteredInError = next.enteredInError.filter((e) => heldVersionIds.has(e.versionId));
    const labels = next.clinicianLabels.filter((l) => heldVersionIds.has(l.versionId));
    const restrictions = next.restrictions.filter((r) => heldVersionIds.has(r.versionId));
    const retractedWrongPatient = next.retractedWrongPatient;

    if (
      supersessions.length > 0 ||
      enteredInError.length > 0 ||
      labels.length > 0 ||
      restrictions.length > 0 ||
      retractedWrongPatient.length > 0
    ) {
      await api.pushUpdates(link.organizationId, {
        patientRef: link.subject,
        supersessions,
        enteredInError,
        labels,
        restrictions,
        retractedWrongPatient,
      });
    }
  }

  // 4. Ongoing subscription delivery: push any new matching records under active grants
  next = await deliverMatchingRecordsForActiveGrants(api, next, nodeInfo);

  return next;
}

export async function publishAllManifests(
  api: GlanisApiClient,
  state: PatientLocalState,
  nodeInfo: NodeInfoResponse,
): Promise<PatientLocalState> {
  const orgKeys = buildOrgPublicKeys(nodeInfo.organizations);
  const patientKeys = Object.values(state.links).map((l) => l.keyPair.publicKeyHex);
  const records = Object.values(state.records);
  const statusState = buildLocalStatusState(state);
  const nextLinks = { ...state.links };

  for (const link of Object.values(state.links)) {
    const categories = computeDiscoveryCategories(
      records,
      state.clinicianLabels,
      state.restrictions,
      link.organizationId,
      orgKeys,
      patientKeys,
      statusState,
      state.discoveryOverrides[link.organizationId],
    );

    const changed =
      categories.length !== link.lastPublishedManifestCategories.length ||
      categories.some((c, i) => c !== link.lastPublishedManifestCategories[i]);

    if (changed || link.lastPublishedManifestCategories.length === 0) {
      const manifest = signDiscoveryManifest(
        {
          organizationId: link.organizationId,
          patientRef: link.subject,
          categories,
          taxonomyVersion: TAXONOMY_VERSION,
          updatedAt: new Date().toISOString(),
        },
        link.keyPair.privateKeyHex,
      );
      await api.publishManifest(link.organizationId, link.subject, { manifest });
      nextLinks[link.organizationId] = {
        ...link,
        lastPublishedManifestCategories: categories,
      };
    }
  }

  return { ...state, links: nextLinks };
}

export async function deliverMatchingRecordsForActiveGrants(
  api: GlanisApiClient,
  state: PatientLocalState,
  nodeInfo: NodeInfoResponse,
): Promise<PatientLocalState> {
  const orgKeys = buildOrgPublicKeys(nodeInfo.organizations);
  const now = new Date().toISOString();
  const allGrants = Object.values(state.grants).map((g) => g.grant);
  const allRevocations = Object.values(state.revocations).map((r) => r.revocation);
  const statusState = buildLocalStatusState(state);
  const nextDelivered = { ...state.deliveredVersionsByOrg };

  for (const entry of Object.values(state.grants)) {
    const grant = entry.grant;
    // Never deliver if locally revoked! (ADR-0002 §3: stops sharing immediately when signed locally)
    if (state.revocations[grant.id]) continue;

    const targetLink = state.links[grant.grantee.organizationId];
    if (!targetLink) continue;

    const alreadyDelivered = new Set(nextDelivered[grant.grantee.organizationId] ?? []);
    const itemsToDeliver: DeliveryItem[] = [];

    for (const record of Object.values(state.records)) {
      if (record.originatingOrganizationId === grant.grantee.organizationId) continue;
      if (alreadyDelivered.has(record.versionId)) continue;

      const sourceLink = state.links[record.originatingOrganizationId];
      if (!sourceLink) continue;

      const deliveryBinding = signDeliveryBinding(
        {
          sourceOrganizationId: sourceLink.organizationId,
          sourceSubject: sourceLink.subject,
          sourcePatientPublicKeyHex: sourceLink.keyPair.publicKeyHex,
          targetOrganizationId: targetLink.organizationId,
          targetSubject: targetLink.subject,
          targetPatientPublicKeyHex: targetLink.keyPair.publicKeyHex,
          issuedAt: now,
        },
        sourceLink.keyPair.privateKeyHex,
        targetLink.keyPair.privateKeyHex,
      );

      const recLabels = state.clinicianLabels.filter((l) => l.versionId === record.versionId);
      const recRestrictions = state.restrictions.filter((r) => r.versionId === record.versionId);

      const allowed = grantCovers(
        grant,
        allRevocations,
        allGrants,
        record,
        recLabels,
        recRestrictions,
        now,
        {
          organizationPublicKeys: orgKeys,
          granteeLinkStatement: targetLink.linkStatement,
          sourceLinkStatement: sourceLink.linkStatement,
          deliveryBinding,
          statusState,
          mode: 'delivery',
        },
      );

      if (allowed) {
        itemsToDeliver.push({
          record,
          sourceLinkStatement: sourceLink.linkStatement,
          deliveryBinding,
          labels: recLabels,
          restrictions: recRestrictions,
        });
      }
    }

    if (itemsToDeliver.length > 0) {
      const res = await api.deliverRecords(grant.grantee.organizationId, {
        grantId: grant.id,
        items: itemsToDeliver,
      });
      const updatedSet = new Set(alreadyDelivered);
      for (const vid of res.acceptedVersionIds) updatedSet.add(vid);
      nextDelivered[grant.grantee.organizationId] = Array.from(updatedSet);
    }
  }

  return { ...state, deliveredVersionsByOrg: nextDelivered };
}

export async function approveRequestInStore(
  api: GlanisApiClient,
  state: PatientLocalState,
  nodeInfo: NodeInfoResponse,
  request: AccessRequest,
  options: {
    categories: CategoryId[];
    includeSensitive: SensitivityLabel[];
    durationDays: number;
    narrowToClinician: boolean;
  },
): Promise<PatientLocalState> {
  const link = state.links[request.organizationId];
  if (!link) throw new Error(`Not linked to ${request.organizationId}`);

  const issuedAt = new Date().toISOString();
  const expiresAt = new Date(
    Date.now() + Math.max(1, options.durationDays) * 24 * 60 * 60 * 1000,
  ).toISOString();

  const grant = signGrant(
    {
      id: makeId('grant'),
      patientRef: link.subject,
      grantee: {
        organizationId: request.organizationId,
        clinicianId: options.narrowToClinician ? request.clinicianId : undefined,
      },
      categories: options.categories,
      taxonomyVersion: TAXONOMY_VERSION,
      includeSensitive: options.includeSensitive,
      purpose: request.purpose,
      issuedAt,
      expiresAt,
      sourceRequestId: request.id,
    },
    link.keyPair.privateKeyHex,
  );

  // Store locally immediately (pending until acked)
  let next: PatientLocalState = {
    ...state,
    grants: {
      ...state.grants,
      [grant.id]: { grant, ackStatus: 'pending' },
    },
  };

  const applyRes = await api.applyGrant(request.organizationId, { grant });
  next = {
    ...next,
    grants: {
      ...next.grants,
      [grant.id]: { grant, ackStatus: 'acknowledged', appliedAt: applyRes.appliedAt },
    },
  };

  // Deliver matching records right away and pull feed for audit/acks
  next = await deliverMatchingRecordsForActiveGrants(api, next, nodeInfo);
  return syncAllLinkedOrgs(api, next, nodeInfo);
}

export async function declineRequestInStore(
  api: GlanisApiClient,
  state: PatientLocalState,
  nodeInfo: NodeInfoResponse,
  request: AccessRequest,
): Promise<PatientLocalState> {
  const link = state.links[request.organizationId];
  if (!link) throw new Error(`Not linked to ${request.organizationId}`);

  const decline = signRequestDecline(
    {
      requestId: request.id,
      organizationId: request.organizationId,
      patientRef: link.subject,
      issuedAt: new Date().toISOString(),
    },
    link.keyPair.privateKeyHex,
  );
  await api.declineAccessRequest(request.organizationId, link.subject, request.id, { decline });
  return syncAllLinkedOrgs(api, state, nodeInfo);
}

export async function revokeGrantInStore(
  api: GlanisApiClient,
  state: PatientLocalState,
  nodeInfo: NodeInfoResponse,
  grant: Grant,
): Promise<{
  nextState: PatientLocalState;
  sealedVersionIds: VersionId[];
  deletedVersionIds: VersionId[];
}> {
  const link = state.links[grant.grantee.organizationId];
  if (!link) throw new Error(`Not linked to ${grant.grantee.organizationId}`);

  const revocation = signRevocation(
    {
      grantId: grant.id,
      patientRef: link.subject,
      issuedAt: new Date().toISOString(),
    },
    link.keyPair.privateKeyHex,
  );

  // ADR-0002 §3: Stops sharing locally the moment revocation is signed; shows "pending" until applied.
  let next: PatientLocalState = {
    ...state,
    revocations: {
      ...state.revocations,
      [grant.id]: {
        revocation,
        organizationId: grant.grantee.organizationId,
        ackStatus: 'pending',
      },
    },
  };

  const res = await api.applyRevocation(grant.grantee.organizationId, { revocation });
  next = {
    ...next,
    revocations: {
      ...next.revocations,
      [grant.id]: {
        revocation,
        organizationId: grant.grantee.organizationId,
        ackStatus: 'acknowledged',
        appliedAt: res.appliedAt,
        sealedVersionIds: res.sealedVersionIds,
        deletedVersionIds: res.deletedVersionIds,
      },
    },
  };

  // Remove deleted versions from local tracking of what the org holds
  const heldSet = new Set(next.deliveredVersionsByOrg[grant.grantee.organizationId] ?? []);
  for (const vid of res.deletedVersionIds) heldSet.delete(vid);
  next.deliveredVersionsByOrg = {
    ...next.deliveredVersionsByOrg,
    [grant.grantee.organizationId]: Array.from(heldSet),
  };

  const synced = await syncAllLinkedOrgs(api, next, nodeInfo);
  return {
    nextState: synced,
    sealedVersionIds: res.sealedVersionIds,
    deletedVersionIds: res.deletedVersionIds,
  };
}

export async function togglePatientRestrictedInStore(
  api: GlanisApiClient,
  state: PatientLocalState,
  nodeInfo: NodeInfoResponse,
  record: RecordVersion,
): Promise<PatientLocalState> {
  const authorLink = state.links[record.originatingOrganizationId];
  if (!authorLink) throw new Error('Author organization link not found');

  const alreadyRestricted = state.restrictions.some(
    (r) => r.versionId === record.versionId && r.patientRestricted,
  );

  let nextRestrictions: PatientRestriction[];
  if (alreadyRestricted) {
    // Allow un-restricting in prototype UI (only removes local restriction; not mirrored to undo)
    nextRestrictions = state.restrictions.filter(
      (r) => !(r.versionId === record.versionId && r.patientRestricted),
    );
  } else {
    const restriction = signPatientRestriction(
      {
        id: makeId('pr'),
        type: 'patient-restriction',
        recordId: record.recordId,
        versionId: record.versionId,
        addedLabels: [],
        patientRestricted: true,
        issuedAt: new Date().toISOString(),
        signerPublicKeyHex: authorLink.keyPair.publicKeyHex,
      },
      authorLink.keyPair.privateKeyHex,
    );
    nextRestrictions = [...state.restrictions, restriction];

    // ADR-0002 §1: Mirror restriction ONLY to organizations that already hold that record!
    for (const link of Object.values(state.links)) {
      const held = state.deliveredVersionsByOrg[link.organizationId] ?? [];
      if (held.includes(record.versionId)) {
        await api.pushUpdates(link.organizationId, {
          patientRef: link.subject,
          restrictions: [restriction],
        });
      }
    }
  }

  const nextState = { ...state, restrictions: nextRestrictions };
  return publishAllManifests(api, nextState, nodeInfo);
}

export function getCurrentRecordsGroupedByCategory(
  state: PatientLocalState,
  organizations: readonly Organization[],
): { category: CategoryId; records: RecordVersion[] }[] {
  const orgKeys = buildOrgPublicKeys(organizations);
  const statusState = buildLocalStatusState(state);
  const grouped = new Map<CategoryId, RecordVersion[]>();

  for (const rec of Object.values(state.records)) {
    const status = deriveVersionStatus(rec, orgKeys[rec.originatingOrganizationId], statusState);
    if (status === 'retracted-wrong-patient' || status === 'entered-in-error') continue;
    const list = grouped.get(rec.category) ?? [];
    list.push(rec);
    grouped.set(rec.category, list);
  }

  return Array.from(grouped.entries()).map(([category, records]) => ({
    category,
    records: records.sort((a, b) => b.signedOffAt.localeCompare(a.signedOffAt)),
  }));
}
