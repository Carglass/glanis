import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  GlanisApiClient,
  type AccessRequestsResponse,
  type AuthoredRecordsResponse,
  type ManifestResponse,
  type NodeInfoResponse,
  type ReadReceivedRecordResponse,
  type ReceivedRecordsResponse,
} from '@glanis/api-contract';
import {
  CATEGORY_DEFINITIONS,
  CATEGORY_IDS,
  PURPOSE_CODES,
  SENSITIVITY_LABELS,
  SENSITIVITY_LABEL_DEFINITIONS,
  automaticClinicianLabels,
  type AccessRequestPurposeCode,
  type CategoryId,
  type ClinicalStatus,
  type SensitivityLabel,
} from '@glanis/domain';

const api = new GlanisApiClient('');

type Tab = 'authoring' | 'discovery' | 'received';

export function App() {
  const [nodeInfo, setNodeInfo] = useState<NodeInfoResponse | null>(null);
  const [orgId, setOrgId] = useState<string>('org-a');
  const [clinicianId, setClinicianId] = useState<string>('clin-a-alice');
  const [subject, setSubject] = useState<string>('subj_orgA_maya');
  const [tab, setTab] = useState<Tab>('authoring');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [authored, setAuthored] = useState<AuthoredRecordsResponse | null>(null);
  const [manifestData, setManifestData] = useState<ManifestResponse | null>(null);
  const [requestsData, setRequestsData] = useState<AccessRequestsResponse | null>(null);
  const [receivedData, setReceivedData] = useState<ReceivedRecordsResponse | null>(null);
  const [openedRecords, setOpenedRecords] = useState<Record<string, ReadReceivedRecordResponse>>({});

  // Draft form state
  const [category, setCategory] = useState<CategoryId>('allergies');
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [clinicalStatus, setClinicalStatus] = useState<ClinicalStatus>('active');
  const [selectedLabels, setSelectedLabels] = useState<SensitivityLabel[]>([]);

  // Request form state
  const [reqKind, setReqKind] = useState<'targeted' | 'open'>('targeted');
  const [reqCategories, setReqCategories] = useState<CategoryId[]>([]);
  const [reqSensitive, setReqSensitive] = useState<SensitivityLabel[]>([]);
  const [reqPurposeCode, setReqPurposeCode] = useState<AccessRequestPurposeCode>('treatment');
  const [reqPurposeText, setReqPurposeText] = useState('Pre-consultation clinical review');
  const [reqDurationDays, setReqDurationDays] = useState(30);

  const currentOrg = useMemo(
    () => nodeInfo?.organizations.find((o) => o.id === orgId) ?? null,
    [nodeInfo, orgId],
  );

  const orgPatients = useMemo(
    () => nodeInfo?.patients.filter((p) => p.organizationId === orgId) ?? [],
    [nodeInfo, orgId],
  );

  const loadNodeInfo = useCallback(async () => {
    try {
      const info = await api.getNodeInfo();
      setNodeInfo(info);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to reach Glanis Core backend');
    }
  }, []);

  const refreshAll = useCallback(async () => {
    if (!orgId || !subject || !clinicianId) return;
    try {
      setError(null);
      const [info, authRes, manRes, reqRes, recRes] = await Promise.all([
        api.getNodeInfo(),
        api.getAuthoredRecords(orgId, subject),
        api.getManifest(orgId, subject, clinicianId),
        api.getAccessRequests(orgId, subject),
        api.getReceivedRecords(orgId, subject, clinicianId),
      ]);
      setNodeInfo(info);
      setAuthored(authRes);
      setManifestData(manRes);
      setRequestsData(reqRes);
      setReceivedData(recRes);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to refresh data');
    }
  }, [orgId, subject, clinicianId]);

  useEffect(() => {
    void loadNodeInfo();
  }, [loadNodeInfo]);

  useEffect(() => {
    void refreshAll();
    const timer = setInterval(() => {
      void refreshAll();
    }, 3000);
    return () => clearInterval(timer);
  }, [refreshAll]);

  // Switch clinician and subject cleanly when changing org
  const handleOrgChange = (nextOrgId: string) => {
    setOrgId(nextOrgId);
    setOpenedRecords({});
    setReqCategories([]);
    const nextOrg = nodeInfo?.organizations.find((o) => o.id === nextOrgId);
    if (nextOrg?.careTeam[0]) {
      setClinicianId(nextOrg.careTeam[0].id);
    }
    const nextPat = nodeInfo?.patients.find((p) => p.organizationId === nextOrgId);
    if (nextPat) {
      setSubject(nextPat.subject);
    }
  };

  const toggleDraftLabel = (label: SensitivityLabel) => {
    setSelectedLabels((prev) =>
      prev.includes(label) ? prev.filter((l) => l !== label) : [...prev, label],
    );
  };

  const handleCreateDraft = async (signImmediately: boolean) => {
    if (!title.trim() || !summary.trim()) {
      setError('Title and clinical summary are required.');
      return;
    }
    try {
      setError(null);
      const autoLabels = automaticClinicianLabels(category);
      const draft = await api.createDraft(orgId, subject, {
        clinicianId,
        category,
        sensitivityLabels: Array.from(new Set([...selectedLabels, ...autoLabels])),
        content: {
          title: title.trim(),
          summary: summary.trim(),
          clinicalStatus: category === 'conditions' ? clinicalStatus : undefined,
        },
      });
      if (signImmediately) {
        await api.signOffDraft(orgId, draft.draftId, { clinicianId });
        setNotice(`Signed off "${title.trim()}" and published to patient change feed.`);
      } else {
        setNotice(`Saved draft "${title.trim()}". Sign off when ready to publish.`);
      }
      setTitle('');
      setSummary('');
      setSelectedLabels([]);
      await refreshAll();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save record');
    }
  };

  const handleSignOffDraft = async (draftId: string) => {
    try {
      setError(null);
      await api.signOffDraft(orgId, draftId, { clinicianId });
      setNotice('Draft signed off and appended to patient change feed.');
      await refreshAll();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to sign off draft');
    }
  };

  const handleSendRequest = async () => {
    if (reqKind === 'targeted' && reqCategories.length === 0) {
      setError('Select at least one category for a targeted request, or switch to Open request.');
      return;
    }
    try {
      setError(null);
      await api.createAccessRequest(orgId, subject, {
        clinicianId,
        kind: reqKind,
        categories: reqKind === 'targeted' ? reqCategories : [],
        requestedSensitive: reqSensitive,
        purpose: { code: reqPurposeCode, text: reqPurposeText.trim() || 'Clinical care' },
        requestedDurationDays: Number(reqDurationDays) || 30,
      });
      setNotice('Access request sent to patient change feed.');
      setReqCategories([]);
      setReqSensitive([]);
      await refreshAll();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to send access request');
    }
  };

  const handleOpenReceivedRecord = async (versionId: string) => {
    try {
      setError(null);
      const res = await api.readReceivedRecord(orgId, subject, versionId, clinicianId);
      setOpenedRecords((prev) => ({ ...prev, [versionId]: res }));
      setNotice(`Record opened & logged to audit trail under grant ${res.coveringGrantId}.`);
      await refreshAll();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Access denied');
    }
  };

  const autoLabelsForCurrentCategory = automaticClinicianLabels(category);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <h1>Glanis Clinician Workspace</h1>
          <span>Foundation Prototype · Organization-Scoped Consent Boundary</span>
        </div>
        <div className="context-selectors">
          <label className="inline-label">
            Organization
            <select value={orgId} onChange={(e) => handleOrgChange(e.target.value)}>
              {nodeInfo?.organizations.map((org) => (
                <option key={org.id} value={org.id}>
                  {org.name}
                </option>
              ))}
            </select>
          </label>
          <label className="inline-label">
            Clinician
            <select value={clinicianId} onChange={(e) => setClinicianId(e.target.value)}>
              {currentOrg?.careTeam.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.role})
                </option>
              ))}
            </select>
          </label>
          <label className="inline-label">
            Patient (Org Subject)
            <select value={subject} onChange={(e) => setSubject(e.target.value)}>
              {orgPatients.map((p) => (
                <option key={p.subject} value={p.subject}>
                  {p.displayName} [{p.subject}] {p.linked ? '· Linked' : '· Unlinked'}
                </option>
              ))}
            </select>
          </label>
          <button className="btn btn-sm" onClick={() => void refreshAll()}>
            Refresh
          </button>
        </div>
      </header>

      {error && <div className="banner banner-error">{error}</div>}
      {notice && <div className="banner banner-success">{notice}</div>}

      <nav className="tabs">
        <button
          className={`tab-btn ${tab === 'authoring' ? 'active' : ''}`}
          onClick={() => setTab('authoring')}
        >
          1. Capture &amp; Sign Off ({authored?.versions.length ?? 0})
        </button>
        <button
          className={`tab-btn ${tab === 'discovery' ? 'active' : ''}`}
          onClick={() => setTab('discovery')}
        >
          2. Discovery &amp; Requests ({manifestData?.manifest?.categories.length ?? 0} categories)
        </button>
        <button
          className={`tab-btn ${tab === 'received' ? 'active' : ''}`}
          onClick={() => setTab('received')}
        >
          3. Shared Records ({receivedData?.records.length ?? 0})
        </button>
      </nav>

      {tab === 'authoring' && (
        <div className="grid-2">
          <section className="card">
            <h2>Capture Clinical Record (Org: {currentOrg?.name})</h2>
            <div className="form-stack">
              <label className="form-field">
                Category (ADR-0004 IPS-aligned)
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value as CategoryId)}
                >
                  {CATEGORY_IDS.map((id) => (
                    <option key={id} value={id}>
                      {CATEGORY_DEFINITIONS[id].defaultLabel} ({id})
                      {!CATEGORY_DEFINITIONS[id].discoverableByDefault
                        ? ' — hidden from discovery by default'
                        : ''}
                    </option>
                  ))}
                </select>
              </label>

              {category === 'conditions' && (
                <label className="form-field">
                  Clinical Status
                  <select
                    value={clinicalStatus}
                    onChange={(e) => setClinicalStatus(e.target.value as ClinicalStatus)}
                  >
                    <option value="active">active</option>
                    <option value="resolved">resolved</option>
                    <option value="inactive">inactive</option>
                  </select>
                </label>
              )}

              <label className="form-field">
                Title
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g., Penicillin allergy / Metformin 500mg"
                />
              </label>

              <label className="form-field">
                Clinical Summary
                <textarea
                  rows={3}
                  value={summary}
                  onChange={(e) => setSummary(e.target.value)}
                  placeholder="Structured clinical details..."
                />
              </label>

              <div className="form-field">
                <span>Sensitivity Labels (optional; requires explicit patient opt-in to share)</span>
                <div className="chip-row">
                  {SENSITIVITY_LABELS.map((lbl) => {
                    const forced = autoLabelsForCurrentCategory.includes(lbl);
                    const selected = forced || selectedLabels.includes(lbl);
                    return (
                      <button
                        type="button"
                        key={lbl}
                        className={`chip ${selected ? 'selected' : ''}`}
                        onClick={() => !forced && toggleDraftLabel(lbl)}
                      >
                        {SENSITIVITY_LABEL_DEFINITIONS[lbl].defaultLabel}
                        {forced ? ' (auto)' : ''}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="chip-row">
                <button className="btn" onClick={() => void handleCreateDraft(false)}>
                  Save Draft
                </button>
                <button className="btn btn-primary" onClick={() => void handleCreateDraft(true)}>
                  Capture &amp; Sign Off
                </button>
              </div>
            </div>
          </section>

          <section className="card">
            <h2>Drafts &amp; Signed Records Authored Here</h2>

            {authored && authored.drafts.length > 0 && (
              <>
                <h3>Mutable Drafts (not yet in patient feed)</h3>
                {authored.drafts.map((d) => (
                  <div className="record-item" key={d.draftId}>
                    <div className="record-header">
                      <div>
                        <strong>{d.content.title}</strong>{' '}
                        <span className="badge badge-warning">Draft</span>{' '}
                        <span className="badge badge-neutral">{d.category}</span>
                      </div>
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={() => void handleSignOffDraft(d.draftId)}
                      >
                        Sign Off
                      </button>
                    </div>
                    <div>{d.content.summary}</div>
                    <div className="muted">Author: {d.author.name}</div>
                  </div>
                ))}
              </>
            )}

            <h3>Signed &amp; Immutable Versions</h3>
            {authored && authored.versions.length === 0 && (
              <p className="muted">No signed records authored by {currentOrg?.name} yet.</p>
            )}
            {authored?.versions.map((v) => (
              <div className="record-item" key={v.versionId}>
                <div className="record-header">
                  <div>
                    <strong>{v.content.title}</strong>{' '}
                    <span className="badge badge-info">{v.category}</span>
                    {v.sensitivityLabels.map((l) => (
                      <span key={l} className="badge badge-warning" style={{ marginLeft: 4 }}>
                        {l}
                      </span>
                    ))}
                  </div>
                  <span className="badge badge-success">Signed</span>
                </div>
                <div>{v.content.summary}</div>
                <div className="muted mono">
                  ver: {v.versionId} · hash: {v.contentHash.slice(0, 12)}… · subject: {v.subject}
                </div>
              </div>
            ))}
          </section>
        </div>
      )}

      {tab === 'discovery' && (
        <div className="grid-2">
          <section className="card">
            <h2>Patient Discovery Manifest</h2>
            {!manifestData?.linked ? (
              <div className="banner banner-warning">
                Patient is not linked to {currentOrg?.name} yet. Per ADR-0003 §2, discovery and
                access requests require a patient-initiated link first.
              </div>
            ) : !manifestData.manifest || manifestData.manifest.categories.length === 0 ? (
              <div className="banner banner-info">
                Patient is linked, but no external record categories are listed in their discovery
                manifest. (Categories hidden by default or excluded by the patient simply do not
                appear.)
              </div>
            ) : (
              <>
                <p className="muted">
                  Categories held by the patient at other organizations (no content, counts, or
                  dates — ADR-0003 §3):
                </p>
                <div className="chip-row" style={{ marginBottom: 12 }}>
                  {manifestData.manifest.categories.map((cat) => {
                    const selected = reqCategories.includes(cat);
                    return (
                      <button
                        type="button"
                        key={cat}
                        className={`chip ${selected ? 'selected' : ''}`}
                        onClick={() => {
                          setReqKind('targeted');
                          setReqCategories((prev) =>
                            prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat],
                          );
                        }}
                      >
                        {CATEGORY_DEFINITIONS[cat].defaultLabel} ({cat})
                      </button>
                    );
                  })}
                </div>
                <div className="muted mono">
                  Updated: {new Date(manifestData.manifest.updatedAt).toLocaleString()} · taxonomy v
                  {manifestData.manifest.taxonomyVersion}
                </div>
              </>
            )}

            <hr style={{ border: 'none', borderTop: '1px solid var(--border)', margin: '16px 0' }} />

            <h3>Request Access (ADR-0003 §4)</h3>
            <div className="form-stack">
              <div className="chip-row">
                <button
                  type="button"
                  className={`chip ${reqKind === 'targeted' ? 'selected' : ''}`}
                  onClick={() => setReqKind('targeted')}
                >
                  Targeted Categories
                </button>
                <button
                  type="button"
                  className={`chip ${reqKind === 'open' ? 'selected' : ''}`}
                  onClick={() => setReqKind('open')}
                >
                  Open Request (patient chooses)
                </button>
              </div>

              {reqKind === 'targeted' && (
                <div className="form-field">
                  <span>Selected categories (click manifest chips above or pick below):</span>
                  <div className="chip-row">
                    {CATEGORY_IDS.map((cat) => (
                      <button
                        type="button"
                        key={cat}
                        className={`chip ${reqCategories.includes(cat) ? 'selected' : ''}`}
                        onClick={() =>
                          setReqCategories((prev) =>
                            prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat],
                          )
                        }
                      >
                        {CATEGORY_DEFINITIONS[cat].defaultLabel}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="form-field">
                <span>
                  Optional Sensitivity Scopes (requested without knowing if such records exist):
                </span>
                <div className="chip-row">
                  {SENSITIVITY_LABELS.map((lbl) => (
                    <button
                      type="button"
                      key={lbl}
                      className={`chip ${reqSensitive.includes(lbl) ? 'selected' : ''}`}
                      onClick={() =>
                        setReqSensitive((prev) =>
                          prev.includes(lbl) ? prev.filter((l) => l !== lbl) : [...prev, lbl],
                        )
                      }
                    >
                      {SENSITIVITY_LABEL_DEFINITIONS[lbl].defaultLabel}
                    </button>
                  ))}
                </div>
              </div>

              <label className="form-field">
                Coded Reason
                <select
                  value={reqPurposeCode}
                  onChange={(e) => setReqPurposeCode(e.target.value as AccessRequestPurposeCode)}
                >
                  {PURPOSE_CODES.map((code) => (
                    <option key={code} value={code}>
                      {code}
                    </option>
                  ))}
                </select>
              </label>

              <label className="form-field">
                Clinical Purpose
                <input
                  value={reqPurposeText}
                  onChange={(e) => setReqPurposeText(e.target.value)}
                />
              </label>

              <label className="form-field">
                Requested Duration (days)
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={reqDurationDays}
                  onChange={(e) => setReqDurationDays(Number(e.target.value))}
                />
              </label>

              <button
                className="btn btn-primary"
                disabled={!manifestData?.linked}
                onClick={() => void handleSendRequest()}
              >
                Send Access Request to Patient
              </button>
            </div>
          </section>

          <section className="card">
            <h2>Sent Access Requests</h2>
            {requestsData?.requests.length === 0 && (
              <p className="muted">No access requests sent for this patient yet.</p>
            )}
            {requestsData?.requests.map((r) => (
              <div className="record-item" key={r.id}>
                <div className="record-header">
                  <strong>
                    {r.kind === 'open'
                      ? 'Open request'
                      : r.categories.map((c) => CATEGORY_DEFINITIONS[c].defaultLabel).join(', ')}
                  </strong>
                  <span
                    className={`badge ${
                      r.status === 'approved'
                        ? 'badge-success'
                        : r.status === 'declined'
                          ? 'badge-danger'
                          : r.status === 'partially-approved'
                            ? 'badge-info'
                            : 'badge-warning'
                    }`}
                  >
                    {r.status}
                  </span>
                </div>
                <div>
                  Purpose: {r.purpose.text} ({r.purpose.code}) · {r.requestedDurationDays}d
                </div>
                {r.requestedSensitive.length > 0 && (
                  <div className="muted">
                    Requested sensitive scopes: {r.requestedSensitive.join(', ')}
                  </div>
                )}
                <div className="muted">
                  By {r.clinicianName} · {new Date(r.createdAt).toLocaleString()}
                </div>
              </div>
            ))}
          </section>
        </div>
      )}

      {tab === 'received' && receivedData && (
        <section className="card">
          <h2>Received Records from Other Organizations</h2>

          {/* ADR-0003 §6: Distinct status indicator for "grant active" vs "records delivered" */}
          <div
            className={`banner ${
              receivedData.deliveryState === 'records-delivered'
                ? 'banner-success'
                : receivedData.deliveryState === 'grant-active-awaiting-delivery'
                  ? 'banner-info'
                  : 'banner-warning'
            }`}
          >
            <strong>
              {receivedData.deliveryState === 'records-delivered'
                ? 'State: Grant Active · Records Delivered'
                : receivedData.deliveryState === 'grant-active-awaiting-delivery'
                  ? 'State: Grant Active · Awaiting Patient Device Delivery'
                  : 'State: No Active Grant'}
            </strong>
            <div className="muted" style={{ color: 'inherit' }}>
              Last synced:{' '}
              {receivedData.lastSyncedAt
                ? new Date(receivedData.lastSyncedAt).toLocaleString()
                : 'Never'}
            </div>
          </div>

          {/* ADR-0003 §5: Permanent completeness disclaimer */}
          <div className="banner banner-info">{receivedData.completenessDisclaimer}</div>

          {receivedData.activeGrants.length > 0 && (
            <div style={{ marginBottom: 14 }}>
              <h3>Active Grants ({receivedData.activeGrants.length})</h3>
              {receivedData.activeGrants.map((g) => (
                <div className="record-item" key={g.id}>
                  <div className="record-header">
                    <div>
                      <strong>Categories:</strong> {g.categories.join(', ')}
                      {g.includeSensitive.length > 0 && (
                        <span> · Sensitive opt-in: {g.includeSensitive.join(', ')}</span>
                      )}
                    </div>
                    <span className="badge badge-success">Grant Active</span>
                  </div>
                  <div className="muted">
                    Audience:{' '}
                    {g.grantee.clinicianId
                      ? `Clinician ${g.grantee.clinicianId} only`
                      : 'Entire organization care team'}{' '}
                    · Expires: {new Date(g.expiresAt).toLocaleString()}
                  </div>
                </div>
              ))}
            </div>
          )}

          <h3>Delivered Records ({receivedData.records.length})</h3>
          {receivedData.records.length === 0 && (
            <p className="muted">
              No externally shared records are currently readable. (Any records whose grant was
              revoked or expired are hidden or deleted per ADR-0003 §7.)
            </p>
          )}
          {receivedData.records.map((rec) => {
            const opened = openedRecords[rec.versionId];
            const content = opened?.record.content ?? rec.content;
            return (
              <div className="record-item" key={rec.versionId}>
                <div className="record-header">
                  <div>
                    <span className="badge badge-info">{rec.category}</span>{' '}
                    <span className="badge badge-success">Delivered</span>{' '}
                    {rec.derivedStatus === 'amended' && (
                      <span className="badge badge-warning">Superseded (History)</span>
                    )}
                    {rec.accessed && (
                      <span className="badge badge-neutral" style={{ marginLeft: 4 }}>
                        Accessed (Audited)
                      </span>
                    )}
                  </div>
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={() => void handleOpenReceivedRecord(rec.versionId)}
                  >
                    {content ? 'Re-read (Log Access)' : 'View Clinical Content'}
                  </button>
                </div>

                {content ? (
                  <div style={{ marginTop: 8 }}>
                    <strong>{content.title}</strong>
                    <div>{content.summary}</div>
                    {content.clinicalStatus && (
                      <div className="muted">Status: {content.clinicalStatus}</div>
                    )}
                  </div>
                ) : (
                  <div className="muted" style={{ marginTop: 6 }}>
                    Click &ldquo;View Clinical Content&rdquo; to open this record (audited and
                    visible to the patient; accessed records are sealed on revocation per ADR-0003
                    §7).
                  </div>
                )}

                <div className="muted" style={{ marginTop: 6 }}>
                  Origin: {rec.originatingOrganizationName} · Author: {rec.authorName} (
                  {rec.authorRole}) · Signed off: {new Date(rec.signedOffAt).toLocaleString()} ·
                  Delivered: {new Date(rec.deliveredAt).toLocaleString()}
                </div>
              </div>
            );
          })}

          {receivedData.withdrawnMarkers.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <h3>Withdrawn Records (Entered in Error)</h3>
              {receivedData.withdrawnMarkers.map((w) => (
                <div className="record-item" key={w.versionId}>
                  <span className="badge badge-danger">Withdrawn (entered-in-error)</span>{' '}
                  <span className="mono">{w.versionId}</span> · Content removed on{' '}
                  {new Date(w.withdrawnAt).toLocaleString()}
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
