import type { Chart } from "@glanis/api-contract";
import { type CategoryId, type ClinicianLabel, PURPOSE_CODES, type PurposeCode, type Subject } from "@glanis/domain";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { call, classify } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { useRefreshChart } from "../workspace/queries";
import { PatientDetails } from "../workspace/Registration";
import { LabelPicker } from "./NotesSection";

export function AccessSection({ subject, chart }: { subject: Subject; chart: Chart }) {
  const { session } = useSignedIn();
  if (session.clinician.role !== "physician")
    return <p>Contact the clinician for access requests or device changes.</p>;
  return (
    <div className="columns">
      <Discovery subject={subject} chart={chart} />
      <div className="stack">
        <PatientDetails patient={chart.patient} />
        <LinkStatus subject={subject} patient={chart.patient} />
      </div>
    </div>
  );
}

export function LinkStatus({ subject, patient }: { subject: Subject; patient: Chart["patient"] }) {
  const { session } = useSignedIn();
  const { t, dateTime } = useI18n();
  const refresh = useRefreshChart(subject);
  const issue = useMutation({ mutationFn: () => call((api) => api.clinician.issueLinkCode({ params: { subject } })) });
  const relink = useMutation({
    mutationFn: () => call((api) => api.clinician.issueRelinkCode({ params: { subject } })),
  });
  const revoke = useMutation({
    mutationFn: () => {
      const linkGeneration = patient.linkGeneration;
      if (linkGeneration === null) throw new Error(t("banner.notLinked"));
      return call((api) => api.clinician.revokeDevice({ params: { subject }, payload: { linkGeneration } }));
    },
    // Also on failure: a 409 means the link generation changed meanwhile.
    onSettled: () => void refresh(),
  });
  return (
    <section className="card">
      <h2>{t("link.heading")}</h2>
      {patient.linked ? (
        <div className="link-code">
          {patient.deviceRevokedAt ? (
            <span className="badge warn">{t("link.revokedAt", { time: dateTime(patient.deviceRevokedAt) })}</span>
          ) : (
            <span className="badge ok">{t("banner.linked")}</span>
          )}
          {relink.data && (
            <>
              <span className="muted">{t("link.relinkCode", { time: dateTime(relink.data.expiresAt) })}</span>
              <code className="code">{relink.data.code}</code>
            </>
          )}
          {session.clinician.role === "physician" && (
            <div className="row-actions">
              <button type="button" className="small" onClick={() => relink.mutate()} disabled={relink.isPending}>
                {relink.isPending ? t("link.issuing") : relink.data ? t("link.issueNewRelink") : t("link.issueRelink")}
              </button>
              {!patient.deviceRevokedAt && (
                <button
                  type="button"
                  className="small danger"
                  onClick={() => revoke.mutate()}
                  disabled={revoke.isPending}
                >
                  {revoke.isPending ? t("link.revoking") : t("link.revoke")}
                </button>
              )}
            </div>
          )}
          {relink.error && <p className="error">{classify(relink.error).message}</p>}
          {revoke.error && <p className="error">{classify(revoke.error).message}</p>}
        </div>
      ) : (
        <div className="link-code">
          {issue.data ? (
            <>
              <span className="muted">{t("link.code", { time: dateTime(issue.data.expiresAt) })}</span>
              <code className="code">{issue.data.code}</code>
            </>
          ) : (
            <button type="button" onClick={() => issue.mutate()} disabled={issue.isPending}>
              {t("link.issue")}
            </button>
          )}
          {issue.error && <p className="error">{classify(issue.error).message}</p>}
        </div>
      )}
    </section>
  );
}

function Discovery({ subject, chart }: { subject: Subject; chart: Chart }) {
  const { t, category, purpose, dateTime } = useI18n();
  const refresh = useRefreshChart(subject);
  const offered = chart.manifest?.categories ?? [];
  const [categories, setCategories] = useState<CategoryId[]>([]);
  const [scopes, setScopes] = useState<ClinicianLabel[]>([]);
  const [code, setCode] = useState<PurposeCode>("continuity-of-care");
  const [text, setText] = useState("");
  const [days, setDays] = useState(30);
  const request = useMutation({
    mutationFn: () =>
      call((api) =>
        api.clinician.createAccessRequest({
          params: { subject },
          payload: { categories, sensitivityScopes: scopes, purpose: { code, text }, requestedDurationDays: days },
        }),
      ),
    onSuccess: () => {
      setCategories([]);
      setScopes([]);
      setText("");
      void refresh();
    },
  });
  return (
    <section className="card">
      <h2>{t("access.heading")}</h2>
      {!chart.patient.linked ? (
        <p className="muted">{t("access.unlinked")}</p>
      ) : (
        <>
          <p className="muted">{offered.length ? t("access.offered") : t("access.nothingOffered")}</p>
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
                <legend>{t("access.categories")}</legend>
                {offered.map((c) => (
                  <label key={c} className={categories.includes(c) ? "chip on" : "chip"}>
                    <input
                      type="checkbox"
                      checked={categories.includes(c)}
                      onChange={(e) =>
                        setCategories(e.target.checked ? [...categories, c] : categories.filter((x) => x !== c))
                      }
                    />
                    {category(c)}
                  </label>
                ))}
              </fieldset>
            )}
            <LabelPicker legend={t("access.scopes")} value={scopes} onChange={setScopes} />
            <div className="row">
              <label className="grow">
                {t("access.purpose")}
                <select id="access-purpose" value={code} onChange={(e) => setCode(e.target.value as PurposeCode)}>
                  {PURPOSE_CODES.map((p) => (
                    <option key={p} value={p}>
                      {purpose(p)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t("access.days")}
                <input type="number" min={1} max={365} value={days} onChange={(e) => setDays(Number(e.target.value))} />
              </label>
            </div>
            <label>
              {t("access.reason")}
              <input
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={t("access.reasonHint")}
                required
              />
            </label>
            <button className="primary" type="submit" disabled={request.isPending}>
              {t("access.send")}
            </button>
            {request.error && <p className="error">{classify(request.error).message}</p>}
          </form>
          <div role="status">{request.isSuccess && <p className="muted small-text">{t("access.sent")}</p>}</div>
        </>
      )}
      {chart.requests.length > 0 && (
        <>
          <h3>{t("access.requests")}</h3>
          <ul className="rows">
            {chart.requests.map((r) => (
              <li key={r.id}>
                <div>
                  {r.categories.length ? r.categories.map(category).join(", ") : t("access.open")}
                  <div className="muted small-text">
                    {purpose(r.purpose.code)} · {r.requester} · {dateTime(r.createdAt)}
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
