import {
  CATEGORY_IDS,
  type CategoryId,
  CLINICIAN_LABELS,
  type ClinicianLabel,
  PURPOSE_CODES,
  type PurposeCode,
  type Subject,
} from "@glanis/domain";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { type Chart, errorMessage, type Output, useClient } from "./api";
import { categoryName, formatDate, formatDateTime, LABEL_NAMES, PURPOSE_NAMES } from "./labels";

const OPENED_TTL_MS = 5 * 60 * 1000;

export function PatientChart({ subject }: { subject: Subject }) {
  const client = useClient();
  const qc = useQueryClient();
  const chart = useQuery({
    queryKey: ["chart", subject],
    queryFn: async () => {
      const response = await client.clinician.chart({ params: { subject } });
      const { linked } = response.patient;
      qc.setQueryData<Output<"listPatients">>(["patients"], (list) => {
        const patient = list?.patients.find((p) => p.subject === subject);
        if (!list || !patient || patient.linked === linked) return undefined;
        return { ...list, patients: list.patients.map((p) => (p === patient ? { ...p, linked } : p)) };
      });
      return response;
    },
    // Every chart view is an audited access (ADR-0003 §1): refresh on demand, not on a timer.
    refetchOnWindowFocus: false,
  });
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["chart", subject] });
    await qc.invalidateQueries({ queryKey: ["patients"] });
  };
  if (chart.isPending) return <div className="empty">Loading…</div>;
  if (chart.error) return <div className="empty error">{errorMessage(chart.error)}</div>;
  const c = chart.data;
  return (
    <div className="chart">
      <header className="chart-head">
        <div>
          <h1>{c.patient.displayName}</h1>
          <p className="muted">Born {formatDate(c.patient.birthDate)}</p>
        </div>
        <div className="head-actions">
          <button type="button" className="small" onClick={refresh} disabled={chart.isFetching}>
            {chart.isFetching ? "Refreshing…" : "Refresh"}
          </button>
          <LinkStatus
            subject={subject}
            linked={c.patient.linked}
            linkGeneration={c.patient.linkGeneration}
            deviceRevokedAt={c.patient.deviceRevokedAt}
            onChanged={refresh}
          />
        </div>
      </header>
      <div className="columns">
        <div className="col">
          <Compose subject={subject} drafts={c.drafts} />
          <OwnRecords records={c.records} />
        </div>
        <div className="col">
          <SharedWithUs chart={c} />
          <Discovery subject={subject} chart={c} />
        </div>
      </div>
    </div>
  );
}

function LinkStatus({
  subject,
  linked,
  linkGeneration,
  deviceRevokedAt,
  onChanged,
}: {
  subject: Subject;
  linked: boolean;
  linkGeneration: number | null;
  deviceRevokedAt: string | null;
  onChanged: () => void;
}) {
  const client = useClient();
  const issue = useMutation({ mutationFn: () => client.clinician.issueLinkCode({ params: { subject } }) });
  const relink = useMutation({ mutationFn: () => client.clinician.issueRelinkCode({ params: { subject } }) });
  const revoke = useMutation({
    mutationFn: () => {
      if (linkGeneration === null) throw new Error("Patient is not linked");
      return client.clinician.revokeDevice({ params: { subject }, payload: { linkGeneration } });
    },
    onSuccess: onChanged,
    onError: () => {
      // Refresh chart if the patient's linked generation changed concurrently (409 Conflict).
      onChanged();
    },
  });
  if (linked) {
    return (
      <div className="link-code">
        {deviceRevokedAt ? (
          <span className="badge warn">Device revoked ({formatDateTime(deviceRevokedAt)})</span>
        ) : (
          <span className="badge ok">Patient app linked</span>
        )}
        {relink.data && (
          <>
            <span className="muted">Re-link code — valid until {formatDateTime(relink.data.expiresAt)}</span>
            <code className="code">{relink.data.code}</code>
          </>
        )}
        <button type="button" className="small" onClick={() => relink.mutate()} disabled={relink.isPending}>
          {relink.isPending ? "Issuing…" : relink.data ? "Issue new re-link code" : "Issue re-link code"}
        </button>
        {!deviceRevokedAt && (
          <button type="button" className="small danger" onClick={() => revoke.mutate()} disabled={revoke.isPending}>
            {revoke.isPending ? "Revoking…" : "Revoke lost device"}
          </button>
        )}
        {relink.error && <p className="error">{errorMessage(relink.error)}</p>}
        {revoke.error && <p className="error">{errorMessage(revoke.error)}</p>}
      </div>
    );
  }
  return (
    <div className="link-code">
      {issue.data ? (
        <>
          <span className="muted">Link code — valid until {formatDateTime(issue.data.expiresAt)}</span>
          <code className="code">{issue.data.code}</code>
        </>
      ) : (
        <button type="button" onClick={() => issue.mutate()} disabled={issue.isPending}>
          Issue link code
        </button>
      )}
      {issue.error && <p className="error">{errorMessage(issue.error)}</p>}
    </div>
  );
}

function LabelPicker(props: { value: ClinicianLabel[]; onChange: (v: ClinicianLabel[]) => void; legend: string }) {
  return (
    <fieldset className="chips">
      <legend>{props.legend}</legend>
      {CLINICIAN_LABELS.map((l) => (
        <label key={l} className={props.value.includes(l) ? "chip on" : "chip"}>
          <input
            type="checkbox"
            checked={props.value.includes(l)}
            onChange={(e) =>
              props.onChange(e.target.checked ? [...props.value, l] : props.value.filter((x) => x !== l))
            }
          />
          {LABEL_NAMES[l]}
        </label>
      ))}
    </fieldset>
  );
}

function Compose({ subject, drafts }: { subject: Subject; drafts: Chart["drafts"] }) {
  const client = useClient();
  const qc = useQueryClient();
  const [category, setCategory] = useState<CategoryId>("conditions");
  const [labels, setLabels] = useState<ClinicianLabel[]>([]);
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: ["chart", subject] });
  const save = useMutation({
    mutationFn: () =>
      client.clinician.createDraft({
        params: { subject },
        payload: { category, labels, content: { title, ...(text ? { text } : {}) } },
      }),
    onSuccess: () => {
      setTitle("");
      setText("");
      setLabels([]);
      refresh();
    },
  });
  const signOff = useMutation({
    mutationFn: (draftId: string) => client.clinician.signOffDraft({ params: { draftId } }),
    onSuccess: refresh,
  });
  return (
    <section className="card">
      <h2>New entry</h2>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <div className="row">
          <label className="grow">
            Category
            <select value={category} onChange={(e) => setCategory(e.target.value as CategoryId)}>
              {CATEGORY_IDS.map((c) => (
                <option key={c} value={c}>
                  {categoryName(c)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label>
          Title
          <input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={500} />
        </label>
        <label>
          Details
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} />
        </label>
        <LabelPicker legend="Sensitivity labels" value={labels} onChange={setLabels} />
        <button className="primary" type="submit" disabled={save.isPending || !title}>
          Save draft
        </button>
        {save.error && <p className="error">{errorMessage(save.error)}</p>}
      </form>
      {drafts.length > 0 && (
        <>
          <h3>Drafts</h3>
          <ul className="rows">
            {drafts.map((d) => (
              <li key={d.id}>
                <div>
                  <span className="cat">{categoryName(d.category)}</span> {d.content.title}
                </div>
                <button
                  type="button"
                  className="small primary"
                  onClick={() => signOff.mutate(d.id)}
                  disabled={signOff.isPending}
                >
                  Sign off
                </button>
              </li>
            ))}
          </ul>
          {signOff.error && <p className="error">{errorMessage(signOff.error)}</p>}
        </>
      )}
    </section>
  );
}

function OwnRecords({ records }: { records: Chart["records"] }) {
  return (
    <section className="card">
      <h2>Record</h2>
      {records.length === 0 && <p className="muted">No signed-off entries.</p>}
      <ul className="rows">
        {records.map((r) => {
          const h = r.header.body;
          return (
            <li key={h.versionId} className="record">
              <div>
                <span className="cat">{categoryName(h.category)}</span>
                <strong>{r.content.title}</strong>
                {r.content.text && <p>{r.content.text}</p>}
                <small className="muted">Signed off {formatDateTime(h.signedOffAt)}</small>
              </div>
              <div className="labels">
                {h.labels.map((l) => (
                  <span key={l} className="badge warn">
                    {LABEL_NAMES[l]}
                  </span>
                ))}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function SharedWithUs({ chart }: { chart: Chart }) {
  const active = chart.grants.filter((g) => g.status === "active");
  return (
    <section className="card">
      <h2>Shared by the patient</h2>
      <p className="notice">Shared data reflects what the patient consented to and may be incomplete.</p>
      {chart.grants.length === 0 && <p className="muted">No grants yet.</p>}
      <ul className="rows">
        {chart.grants.map((g) => (
          <li key={g.id} className="grant">
            <div>
              <span className={`badge ${g.status === "active" ? "ok" : "off"}`}>
                {g.status === "active" ? "Grant active" : `Grant ${g.status}`}
              </span>{" "}
              {g.categories.map(categoryName).join(", ")}
              {g.clinicianId && <small className="muted"> · named clinician only</small>}
              <div className="muted small-text">
                {g.status === "active" ? `Expires ${formatDateTime(g.expiresAt)}` : `Issued ${formatDate(g.issuedAt)}`}{" "}
                ·{" "}
                {g.deliveredCount > 0
                  ? `${g.deliveredCount} record${g.deliveredCount > 1 ? "s" : ""} delivered, last ${formatDateTime(g.lastDeliveryAt as string)}`
                  : "awaiting delivery from the patient's device"}
              </div>
            </div>
          </li>
        ))}
      </ul>
      {active.length > 0 && chart.received.length === 0 && <p className="muted">No records delivered yet.</p>}
      {chart.received.length > 0 && (
        <>
          <h3>Received records</h3>
          <ul className="rows">
            {chart.received.map((r) => (
              // Keyed by version: a row that leaves the list takes its opened content with it.
              <ReceivedRow key={r.versionId} record={r} />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/**
 * One received record. Its opened content lives only in this mounted row and never longer than
 * OPENED_TTL_MS: showing it again is a new, audited read, re-authorized against current grants
 * (ADR-0003 §7). A response arriving after the row unmounted has nowhere to go.
 */
function ReceivedRow({ record: r }: { record: Chart["received"][number] }) {
  const client = useClient();
  const qc = useQueryClient();
  const [content, setContent] = useState<{ title: string; text?: string } | null>(null);
  const open = useMutation({
    mutationFn: () => client.clinician.openReceived({ params: { versionId: r.versionId } }),
    onSuccess: (res) => setContent(res.version.content),
    onSettled: () => qc.invalidateQueries({ queryKey: ["chart"] }),
  });
  useEffect(() => {
    if (!content) return;
    const t = setTimeout(() => setContent(null), OPENED_TTL_MS);
    return () => clearTimeout(t);
  }, [content]);
  return (
    <li className="record">
      <div>
        <span className="cat">{categoryName(r.category)}</span>
        {content ? (
          <>
            <strong>{content.title}</strong>
            {content.text && <p>{content.text}</p>}
          </>
        ) : (
          <span className="muted">Content not opened</span>
        )}
        <small className="muted">
          From {r.sourceOrganization.name} · signed off {formatDate(r.signedOffAt)}
        </small>
        {open.error && <span className="error">{errorMessage(open.error)}</span>}
      </div>
      {!content && (
        <button type="button" className="small" onClick={() => open.mutate()} disabled={open.isPending}>
          Open
        </button>
      )}
    </li>
  );
}

function Discovery({ subject, chart }: { subject: Subject; chart: Chart }) {
  const client = useClient();
  const qc = useQueryClient();
  const offered = chart.manifest?.categories ?? [];
  const [categories, setCategories] = useState<CategoryId[]>([]);
  const [scopes, setScopes] = useState<ClinicianLabel[]>([]);
  const [code, setCode] = useState<PurposeCode>("continuity-of-care");
  const [text, setText] = useState("");
  const [days, setDays] = useState(30);
  const request = useMutation({
    mutationFn: () =>
      client.clinician.createAccessRequest({
        params: { subject },
        payload: { categories, sensitivityScopes: scopes, purpose: { code, text }, requestedDurationDays: days },
      }),
    onSuccess: () => {
      setCategories([]);
      setScopes([]);
      setText("");
      qc.invalidateQueries({ queryKey: ["chart", subject] });
    },
  });
  if (!chart.patient.linked) {
    return (
      <section className="card">
        <h2>Request access</h2>
        <p className="muted">The patient needs to link their app before you can see what they hold elsewhere.</p>
      </section>
    );
  }
  return (
    <section className="card">
      <h2>Request access</h2>
      <p className="muted">
        {offered.length
          ? "The patient holds records from other providers in:"
          : "The patient has not shared any categories for discovery. You can still send an open request."}
      </p>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          request.mutate();
        }}
        onChange={() => {
          if (request.isSuccess) request.reset();
        }}
      >
        {offered.length > 0 && (
          <fieldset className="chips">
            <legend>Categories (leave empty for an open request)</legend>
            {offered.map((c) => (
              <label key={c} className={categories.includes(c) ? "chip on" : "chip"}>
                <input
                  type="checkbox"
                  checked={categories.includes(c)}
                  onChange={(e) =>
                    setCategories(e.target.checked ? [...categories, c] : categories.filter((x) => x !== c))
                  }
                />
                {categoryName(c)}
              </label>
            ))}
          </fieldset>
        )}
        <LabelPicker legend="Sensitive scopes, if clinically relevant" value={scopes} onChange={setScopes} />
        <div className="row">
          <label className="grow">
            Purpose
            <select value={code} onChange={(e) => setCode(e.target.value as PurposeCode)}>
              {PURPOSE_CODES.map((p) => (
                <option key={p} value={p}>
                  {PURPOSE_NAMES[p]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Days
            <input type="number" min={1} max={365} value={days} onChange={(e) => setDays(Number(e.target.value))} />
          </label>
        </div>
        <label>
          Reason
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Shown to the patient" required />
        </label>
        <button className="primary" type="submit" disabled={request.isPending}>
          Send request
        </button>
        {request.error && <p className="error">{errorMessage(request.error)}</p>}
      </form>
      <div role="status">{request.isSuccess && <p className="muted small-text">Request sent to the patient</p>}</div>
      {chart.requests.length > 0 && (
        <>
          <h3>Requests</h3>
          <ul className="rows">
            {chart.requests.map((r) => (
              <li key={r.id}>
                <div>
                  {r.categories.length ? r.categories.map(categoryName).join(", ") : "Open request"}
                  <div className="muted small-text">
                    {PURPOSE_NAMES[r.purpose.code]} · {r.requester} · {formatDateTime(r.createdAt)}
                  </div>
                </div>
                <span className={`badge ${r.status === "granted" ? "ok" : r.status === "declined" ? "off" : ""}`}>
                  {r.status}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
