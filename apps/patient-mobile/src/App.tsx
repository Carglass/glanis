import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { GlanisApiClient, type NodeInfoResponse } from '@glanis/api-contract';
import {
  CATEGORY_DEFINITIONS,
  CATEGORY_IDS,
  SENSITIVITY_LABELS,
  SENSITIVITY_LABEL_DEFINITIONS,
  collectEffectiveSensitivity,
  computeWithheldWarnings,
  deriveVersionStatus,
  type AccessRequest,
  type CategoryId,
  type SensitivityLabel,
} from '@glanis/domain';
import {
  approveRequestInStore,
  buildLocalStatusState,
  buildOrgPublicKeys,
  clearPatientState,
  createEmptyPatientState,
  declineRequestInStore,
  getCurrentRecordsGroupedByCategory,
  linkOrgInStore,
  loadPatientState,
  revokeGrantInStore,
  savePatientState,
  syncAllLinkedOrgs,
  togglePatientRestrictedInStore,
  type PatientLocalState,
} from './patientStore';

const api = new GlanisApiClient('');

type MobileTab = 'records' | 'requests' | 'grants' | 'activity';

export function App() {
  const [nodeInfo, setNodeInfo] = useState<NodeInfoResponse | null>(null);
  const [state, setState] = useState<PatientLocalState>(() => loadPatientState());
  const [tab, setTab] = useState<MobileTab>('records');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Active approval modal state
  const [reviewingReqId, setReviewingReqId] = useState<string | null>(null);
  const [approveCategories, setApproveCategories] = useState<CategoryId[]>([]);
  const [approveSensitive, setApproveSensitive] = useState<SensitivityLabel[]>([]);
  const [approveDurationDays, setApproveDurationDays] = useState<number>(30);
  const [narrowToClinician, setNarrowToClinician] = useState<boolean>(false);

  const updateState = useCallback((next: PatientLocalState) => {
    setState(next);
    savePatientState(next);
  }, []);

  const loadInfo = useCallback(async () => {
    try {
      const info = await api.getNodeInfo();
      setNodeInfo(info);
      return info;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to connect to Glanis Core');
      return null;
    }
  }, []);

  useEffect(() => {
    void loadInfo();
  }, [loadInfo]);

  const handleSync = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const info = (await loadInfo()) ?? nodeInfo;
      if (!info) return;
      const synced = await syncAllLinkedOrgs(api, state, info);
      updateState(synced);
      setNotice('Synced change feeds, updated discovery manifests, and checked active grants.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Sync failed');
    } finally {
      setBusy(false);
    }
  }, [loadInfo, nodeInfo, state, updateState]);

  const handleLinkOrg = async (orgId: string, subject: string) => {
    if (!nodeInfo) return;
    setBusy(true);
    setError(null);
    try {
      const next = await linkOrgInStore(api, state, nodeInfo, orgId, subject);
      updateState(next);
      setNotice(`Linked to ${orgId} with fresh org-specific key pair & synced feed.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Linking failed');
    } finally {
      setBusy(false);
    }
  };

  const openApprovalReview = (req: AccessRequest) => {
    setReviewingReqId(req.id);
    // ADR-0003 §5: `encounters` is NEVER pre-selected, even if requested or on an open request!
    setApproveCategories(req.categories.filter((c) => c !== 'encounters'));
    // Sensitivity labels require explicit opt-in, so start unchecked
    setApproveSensitive([]);
    setApproveDurationDays(req.requestedDurationDays);
    setNarrowToClinician(false);
  };

  const reviewingRequest = reviewingReqId ? state.requests[reviewingReqId] : undefined;

  const orgKeys = useMemo(
    () => buildOrgPublicKeys(nodeInfo?.organizations ?? []),
    [nodeInfo],
  );
  const patientPubKeys = useMemo(
    () => Object.values(state.links).map((l) => l.keyPair.publicKeyHex),
    [state.links],
  );

  // ADR-0003 §5: Compute withheld-record warnings live as the patient adjusts approval options
  const withheldWarnings = useMemo(() => {
    if (!reviewingRequest) return [];
    return computeWithheldWarnings(
      approveCategories,
      approveSensitive,
      Object.values(state.records),
      state.clinicianLabels,
      state.restrictions,
      reviewingRequest.organizationId,
      orgKeys,
      patientPubKeys,
      buildLocalStatusState(state),
    );
  }, [reviewingRequest, approveCategories, approveSensitive, state, orgKeys, patientPubKeys]);

  const handleConfirmApprove = async () => {
    if (!reviewingRequest || !nodeInfo) return;
    if (approveCategories.length === 0) {
      setError('Select at least one category to grant.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await approveRequestInStore(api, state, nodeInfo, reviewingRequest, {
        categories: approveCategories,
        includeSensitive: approveSensitive,
        durationDays: approveDurationDays,
        narrowToClinician,
      });
      updateState(next);
      setReviewingReqId(null);
      setNotice('Grant signed, applied, and matching records delivered.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Approval failed');
    } finally {
      setBusy(false);
    }
  };

  const handleDecline = async (req: AccessRequest) => {
    if (!nodeInfo) return;
    setBusy(true);
    setError(null);
    try {
      const next = await declineRequestInStore(api, state, nodeInfo, req);
      updateState(next);
      setReviewingReqId(null);
      setNotice('Request declined and signed decision sent.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Decline failed');
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (grantId: string) => {
    const entry = state.grants[grantId];
    if (!entry || !nodeInfo) return;
    setBusy(true);
    setError(null);
    try {
      const res = await revokeGrantInStore(api, state, nodeInfo, entry.grant);
      updateState(res.nextState);
      setNotice(
        `Grant revoked. At ${entry.grant.grantee.organizationId}: ${res.sealedVersionIds.length} accessed record(s) sealed, ${res.deletedVersionIds.length} unaccessed record(s) deleted.`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Revocation failed');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleRestricted = async (versionId: string) => {
    const rec = state.records[versionId];
    if (!rec || !nodeInfo) return;
    setBusy(true);
    setError(null);
    try {
      const next = await togglePatientRestrictedInStore(api, state, nodeInfo, rec);
      updateState(next);
      setNotice('Updated patient-restricted overlay and refreshed discovery manifests.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update restriction');
    } finally {
      setBusy(false);
    }
  };

  const handleResetDemo = () => {
    clearPatientState();
    setState(createEmptyPatientState());
    setReviewingReqId(null);
    setNotice('Cleared local patient wallet store.');
  };

  const groupedRecords = useMemo(
    () => getCurrentRecordsGroupedByCategory(state, nodeInfo?.organizations ?? []),
    [state, nodeInfo],
  );

  const pendingRequests = useMemo(
    () => Object.values(state.requests).filter((r) => r.status === 'pending'),
    [state.requests],
  );

  const orgName = (id: string) =>
    nodeInfo?.organizations.find((o) => o.id === id)?.name ?? id;

  return (
    <div className="viewport-wrap">
      <div className="phone-frame">
        <header className="phone-header">
          <div className="phone-header-row">
            <div>
              <h1>Glanis Patient Wallet</h1>
              <p>Maya Lin · Local Longitudinal Copy</p>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                className="btn btn-ghost-light"
                disabled={busy}
                onClick={() => void handleSync()}
              >
                {busy ? 'Syncing…' : 'Sync'}
              </button>
              <button className="btn btn-ghost-light" onClick={handleResetDemo}>
                Reset
              </button>
            </div>
          </div>
        </header>

        <main className="phone-content">
          {error && <div className="alert alert-danger">{error}</div>}
          {notice && <div className="alert alert-ok">{notice}</div>}

          {/* Organization Links Card */}
          <section className="card">
            <div className="row-between">
              <h2>Linked Care Organizations</h2>
              <span className="muted">Per-org keys (no global ID)</span>
            </div>
            {nodeInfo?.organizations.map((org) => {
              const link = state.links[org.id];
              const reg = nodeInfo.patients.find((p) => p.organizationId === org.id);
              return (
                <div className="item-box" key={org.id}>
                  <div className="row-between">
                    <div>
                      <strong>{org.name}</strong>
                      <div className="muted mono">
                        {link
                          ? `subj: ${link.subject} · key: ${link.keyPair.publicKeyHex.slice(0, 10)}… · cursor: ${link.cursor}`
                          : reg
                            ? `Unlinked (${reg.subject})`
                            : 'Not registered'}
                      </div>
                    </div>
                    {link ? (
                      <span className="badge badge-ok">Linked</span>
                    ) : (
                      reg && (
                        <button
                          className="btn btn-primary"
                          disabled={busy}
                          onClick={() => void handleLinkOrg(org.id, reg.subject)}
                        >
                          Link
                        </button>
                      )
                    )}
                  </div>
                  {link && (
                    <div className="muted" style={{ marginTop: 4 }}>
                      Published manifest:{' '}
                      {link.lastPublishedManifestCategories.length > 0
                        ? link.lastPublishedManifestCategories.join(', ')
                        : '(none)'}
                    </div>
                  )}
                </div>
              );
            })}
          </section>

          {/* TAB 1: MY RECORDS */}
          {tab === 'records' && (
            <section className="card">
              <h2>My Longitudinal Records ({Object.keys(state.records).length})</h2>
              {groupedRecords.length === 0 && (
                <p className="muted">
                  No records synced yet. Link Harbor Clinic (Org A) and tap Sync after a clinician
                  signs off a record.
                </p>
              )}
              {groupedRecords.map(({ category, records }) => (
                <div key={category} style={{ marginTop: 10 }}>
                  <h3>
                    {CATEGORY_DEFINITIONS[category].defaultLabel}{' '}
                    <span className="badge badge-neutral">{records.length}</span>
                  </h3>
                  {records.map((rec) => {
                    const status = deriveVersionStatus(
                      rec,
                      orgKeys[rec.originatingOrganizationId],
                      buildLocalStatusState(state),
                    );
                    const { effectiveLabels, patientRestricted } = collectEffectiveSensitivity(
                      rec,
                      state.clinicianLabels,
                      state.restrictions,
                      orgKeys[rec.originatingOrganizationId]?.publicKeyHex,
                      patientPubKeys,
                    );
                    return (
                      <div className="item-box" key={rec.versionId}>
                        <div className="row-between">
                          <strong>{rec.content.title}</strong>
                          <div>
                            {status === 'amended' && (
                              <span className="badge badge-warn">Superseded</span>
                            )}
                            {patientRestricted && (
                              <span className="badge badge-danger" style={{ marginLeft: 4 }}>
                                patient-restricted
                              </span>
                            )}
                          </div>
                        </div>
                        <div style={{ fontSize: 13, marginTop: 3 }}>{rec.content.summary}</div>
                        <div className="chip-row">
                          {effectiveLabels.map((l) => (
                            <span key={l} className="badge badge-warn">
                              {l}
                            </span>
                          ))}
                        </div>
                        <div className="row-between" style={{ marginTop: 6 }}>
                          <span className="muted">
                            {orgName(rec.originatingOrganizationId)} · {rec.author.name}
                          </span>
                          <button
                            className="btn"
                            disabled={busy}
                            onClick={() => void handleToggleRestricted(rec.versionId)}
                          >
                            {patientRestricted ? 'Unrestrict' : 'Mark Restricted'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}
            </section>
          )}

          {/* TAB 2: INCOMING REQUESTS & APPROVAL SCREEN */}
          {tab === 'requests' && (
            <>
              {reviewingRequest ? (
                <section className="card">
                  <div className="row-between">
                    <h2>Review Access Request</h2>
                    <button className="btn" onClick={() => setReviewingReqId(null)}>
                      Back
                    </button>
                  </div>

                  {/* ADR-0003 §5: Clearly show audience */}
                  <div className="alert alert-info" style={{ marginTop: 8 }}>
                    <strong>Audience:</strong>{' '}
                    {narrowToClinician
                      ? `${reviewingRequest.clinicianName} (${reviewingRequest.clinicianRole}) only at ${orgName(reviewingRequest.organizationId)}`
                      : `Entire care team at ${orgName(reviewingRequest.organizationId)}`}
                    <div style={{ marginTop: 4 }}>
                      Purpose: {reviewingRequest.purpose.text} ({reviewingRequest.purpose.code})
                    </div>
                  </div>

                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={narrowToClinician}
                      onChange={(e) => setNarrowToClinician(e.target.checked)}
                    />
                    Narrow grant to {reviewingRequest.clinicianName} only (instead of whole care
                    team)
                  </label>

                  <div className="field">
                    <strong>Categories to share (full or partial approval):</strong>
                    <span className="muted">
                      Encounter notes are never pre-selected; select explicitly if desired.
                    </span>
                    <div className="chip-row">
                      {CATEGORY_IDS.map((cat) => {
                        const selected = approveCategories.includes(cat);
                        return (
                          <button
                            type="button"
                            key={cat}
                            className={`chip ${selected ? 'selected' : ''}`}
                            onClick={() =>
                              setApproveCategories((prev) =>
                                prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat],
                              )
                            }
                          >
                            {CATEGORY_DEFINITIONS[cat].defaultLabel}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="field">
                    <strong>Sensitive record opt-in (excluded unless checked):</strong>
                    <div className="chip-row">
                      {SENSITIVITY_LABELS.map((lbl) => {
                        const requested = reviewingRequest.requestedSensitive.includes(lbl);
                        const selected = approveSensitive.includes(lbl);
                        return (
                          <button
                            type="button"
                            key={lbl}
                            className={`chip ${selected ? 'selected' : ''}`}
                            onClick={() =>
                              setApproveSensitive((prev) =>
                                prev.includes(lbl) ? prev.filter((l) => l !== lbl) : [...prev, lbl],
                              )
                            }
                          >
                            {SENSITIVITY_LABEL_DEFINITIONS[lbl].defaultLabel}
                            {requested ? ' (requested)' : ''}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <label className="field">
                    <strong>Duration (days, mandatory expiry):</strong>
                    <input
                      type="number"
                      min={1}
                      max={365}
                      value={approveDurationDays}
                      onChange={(e) => setApproveDurationDays(Number(e.target.value))}
                    />
                  </label>

                  {/* ADR-0003 §5: Withheld-record warnings */}
                  {withheldWarnings.length > 0 && (
                    <div style={{ marginTop: 10 }}>
                      {withheldWarnings.map((w) => (
                        <div
                          key={w.category}
                          className={`alert ${w.safetyCritical ? 'alert-danger' : 'alert-warn'}`}
                        >
                          <strong>
                            {w.safetyCritical
                              ? 'Clinical safety warning — withheld records in '
                              : 'Withheld records in '}
                            {CATEGORY_DEFINITIONS[w.category].defaultLabel}:
                          </strong>{' '}
                          {w.withheldCount} of {w.totalCount} record(s) will NOT be shared under this
                          grant
                          {w.missingLabels.length > 0
                            ? ` (missing sensitivity opt-in: ${w.missingLabels.join(', ')})`
                            : ''}
                          {w.hasPatientRestricted ? ' (includes patient-restricted record)' : ''}.
                          {w.safetyCritical &&
                            ' Incomplete allergy or medication lists can create serious clinical safety risks.'}
                        </div>
                      ))}
                    </div>
                  )}

                  {/* ADR-0003 §7: Informed retention disclosure */}
                  <div className="alert alert-warn" style={{ marginTop: 10 }}>
                    <strong>Retention notice (ADR-0003 §7):</strong> You can revoke this grant at
                    any time. Records that {orgName(reviewingRequest.organizationId)} never opens
                    will be deleted; records a clinician actually accesses may be kept{' '}
                    <strong>sealed</strong> (hidden from clinical views) for that clinic&rsquo;s
                    legal retention period.
                  </div>

                  <div className="row-between" style={{ marginTop: 12 }}>
                    <button
                      className="btn btn-danger"
                      disabled={busy}
                      onClick={() => void handleDecline(reviewingRequest)}
                    >
                      Decline
                    </button>
                    <button
                      className="btn btn-primary"
                      disabled={busy}
                      onClick={() => void handleConfirmApprove()}
                    >
                      Sign Grant &amp; Deliver
                    </button>
                  </div>
                </section>
              ) : (
                <section className="card">
                  <h2>Access Requests ({Object.keys(state.requests).length})</h2>
                  {Object.keys(state.requests).length === 0 && (
                    <p className="muted">
                      No incoming access requests yet. Tap Sync after Org B sends a request.
                    </p>
                  )}
                  {Object.values(state.requests)
                    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
                    .map((req) => (
                      <div className="item-box" key={req.id}>
                        <div className="row-between">
                          <strong>{orgName(req.organizationId)}</strong>
                          <span
                            className={`badge ${
                              req.status === 'pending'
                                ? 'badge-warn'
                                : req.status === 'declined'
                                  ? 'badge-danger'
                                  : 'badge-ok'
                            }`}
                          >
                            {req.status}
                          </span>
                        </div>
                        <div className="muted">
                          {req.clinicianName} ({req.clinicianRole}) · {req.requestedDurationDays}d
                        </div>
                        <div style={{ fontSize: 13, marginTop: 4 }}>
                          {req.kind === 'open'
                            ? 'Open request (you choose categories)'
                            : `Categories: ${req.categories.join(', ')}`}
                        </div>
                        <div className="muted">Purpose: {req.purpose.text}</div>
                        {req.status === 'pending' && (
                          <div style={{ marginTop: 8 }}>
                            <button
                              className="btn btn-primary"
                              onClick={() => openApprovalReview(req)}
                            >
                              Review &amp; Decide
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                </section>
              )}
            </>
          )}

          {/* TAB 3: GRANTS & REVOCATION */}
          {tab === 'grants' && (
            <section className="card">
              <h2>My Consent Grants ({Object.keys(state.grants).length})</h2>
              {Object.keys(state.grants).length === 0 && (
                <p className="muted">No grants issued yet.</p>
              )}
              {Object.values(state.grants)
                .sort((a, b) => b.grant.issuedAt.localeCompare(a.grant.issuedAt))
                .map(({ grant, ackStatus }) => {
                  const rev = state.revocations[grant.id];
                  const expired = Date.parse(grant.expiresAt) <= Date.now();
                  return (
                    <div className="item-box" key={grant.id}>
                      <div className="row-between">
                        <strong>{orgName(grant.grantee.organizationId)}</strong>
                        {rev ? (
                          <span className="badge badge-danger">
                            {rev.ackStatus === 'pending' ? 'Revocation Pending' : 'Revoked'}
                          </span>
                        ) : expired ? (
                          <span className="badge badge-neutral">Expired</span>
                        ) : (
                          <span className="badge badge-ok">
                            Active ({ackStatus})
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 13, marginTop: 4 }}>
                        Categories: {grant.categories.join(', ')}
                      </div>
                      <div className="muted">
                        Audience:{' '}
                        {grant.grantee.clinicianId
                          ? `Clinician ${grant.grantee.clinicianId}`
                          : 'Entire care team'}{' '}
                        · Expires: {new Date(grant.expiresAt).toLocaleDateString()}
                      </div>
                      {rev && rev.ackStatus === 'acknowledged' && (
                        <div className="muted" style={{ marginTop: 4 }}>
                          Sealed: {rev.sealedVersionIds?.length ?? 0} · Deleted:{' '}
                          {rev.deletedVersionIds?.length ?? 0}
                        </div>
                      )}
                      {!rev && !expired && (
                        <div style={{ marginTop: 8 }}>
                          <button
                            className="btn btn-danger"
                            disabled={busy}
                            onClick={() => void handleRevoke(grant.id)}
                          >
                            Revoke Grant
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
            </section>
          )}

          {/* TAB 4: TRANSPARENCY & AUDIT CHECKPOINTS */}
          {tab === 'activity' && (
            <>
              <section className="card">
                <h2>Transparency Log ({state.auditEvents.length})</h2>
                {state.auditEvents.length === 0 && (
                  <p className="muted">No audit events synced yet.</p>
                )}
                {[...state.auditEvents]
                  .sort((a, b) => b.seq - a.seq)
                  .map((ev) => (
                    <div className="item-box" key={ev.id}>
                      <div className="row-between">
                        <strong>{ev.type}</strong>
                        <span className="badge badge-neutral">seq #{ev.seq}</span>
                      </div>
                      <div className="muted">
                        {orgName(ev.organizationId)} · actor: {ev.actor.name ?? ev.actor.id} ·{' '}
                        {new Date(ev.timestamp).toLocaleTimeString()}
                      </div>
                      <div className="muted mono">hash: {ev.hash.slice(0, 14)}…</div>
                    </div>
                  ))}
              </section>

              <section className="card">
                <h2>Signed Audit Checkpoints ({state.checkpoints.length})</h2>
                <p className="muted">
                  Witnessed chain heads stored on-device so an auditor can detect log rewrites
                  (ADR-0002 §5).
                </p>
                {state.checkpoints.slice(-5).reverse().map((cp, idx) => (
                  <div className="item-box" key={`${cp.checkpoint.organizationId}-${cp.checkpoint.seq}-${idx}`}>
                    <div className="row-between">
                      <strong>
                        {orgName(cp.checkpoint.organizationId)} · seq #{cp.checkpoint.seq}
                      </strong>
                      <span className={`badge ${cp.verified ? 'badge-ok' : 'badge-danger'}`}>
                        {cp.verified ? 'Signature Valid' : 'Invalid Sig'}
                      </span>
                    </div>
                    <div className="muted mono">
                      head: {cp.checkpoint.chainHeadHash.slice(0, 16)}…
                    </div>
                  </div>
                ))}
              </section>
            </>
          )}
        </main>

        <nav className="phone-nav">
          <button
            className={`nav-btn ${tab === 'records' ? 'active' : ''}`}
            onClick={() => setTab('records')}
          >
            Records
          </button>
          <button
            className={`nav-btn ${tab === 'requests' ? 'active' : ''}`}
            onClick={() => setTab('requests')}
          >
            Requests{pendingRequests.length > 0 ? ` (${pendingRequests.length})` : ''}
          </button>
          <button
            className={`nav-btn ${tab === 'grants' ? 'active' : ''}`}
            onClick={() => setTab('grants')}
          >
            Grants
          </button>
          <button
            className={`nav-btn ${tab === 'activity' ? 'active' : ''}`}
            onClick={() => setTab('activity')}
          >
            Activity
          </button>
        </nav>
      </div>
    </div>
  );
}
