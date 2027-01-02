import type { HeldReport, LabOrderTracking } from "@glanis/api-contract";
import type { Subject } from "@glanis/domain";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { call, classify } from "../api/runtime";
import { currentRecords } from "../chart/summary";
import { RecordDetails } from "../clinical/RecordDetails";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { patientMatcher } from "./patientSearch";
import { CURRENT_PATIENTS_STALE_MS, resultsKey, useChart, usePatients, useRefreshChart } from "./queries";

/** Reports that are on no chart, because their origin, patient or order is uncertain. A physician resolves each. */
export function HeldReports(props: {
  reports: readonly HeldReport[];
  orders: readonly LabOrderTracking[];
  overdue: (r: HeldReport) => boolean;
}) {
  const { session } = useSignedIn();
  const { t, dateTime } = useI18n();
  const [opened, setOpened] = useState<string | null>(null);
  return (
    <section className="card stack" aria-labelledby="held-heading">
      <h2 id="held-heading">{t("results.held")}</h2>
      <ul className="summary-list">
        {props.reports.map((r) => (
          <li key={r.id} className={r.dueAt ? "flagged" : undefined}>
            <strong>
              {r.authorOrganization}, {r.reportId}
            </strong>{" "}
            {r.dueAt && (
              <span className="badge urgent">
                {t(props.overdue(r) ? "review.overdue" : "review.dueBy", { time: dateTime(r.dueAt) })}
              </span>
            )}{" "}
            <span className="muted small-text">
              {r.owner ? t("review.for", { name: r.owner.displayName }) : t("review.forAnyone")}
            </span>
            <p className="muted small-text">
              {t("results.received", { time: dateTime(r.receivedAt) })} ·{" "}
              {r.reasons.map((reason) => t(`results.hold.${reason}`)).join(" · ")}
            </p>
            {session.clinician.role === "physician" && (
              <button
                type="button"
                className="small"
                aria-expanded={opened === r.id}
                onClick={() => setOpened(opened === r.id ? null : r.id)}
              >
                {t(opened === r.id ? "results.close" : "results.open")}
              </button>
            )}
            {opened === r.id && <Resolve held={r} orders={props.orders} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Resolve({ held, orders }: { held: HeldReport; orders: readonly LabOrderTracking[] }) {
  const { t, date } = useI18n();
  const qc = useQueryClient();
  // Reading a held report is audited, so it is read once each time it is opened.
  const detail = useQuery({
    queryKey: ["held-report", held.id],
    queryFn: () => call((api) => api.reports.heldReport({ params: { id: held.id } })),
    refetchOnWindowFocus: false,
    gcTime: 0,
  });
  const patients = usePatients(CURRENT_PATIENTS_STALE_MS);
  const [search, setSearch] = useState("");
  const [subject, setSubject] = useState<Subject | null>(null);
  const [note, setNote] = useState("");
  const reject = useMutation({
    mutationFn: () =>
      call((api) => api.reports.rejectHeld({ params: { id: held.id }, payload: { note: note.trim() } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: resultsKey }),
  });
  if (detail.error) return <p role="alert">{classify(detail.error).message}</p>;
  if (!detail.data) return <p className="muted">{t("chart.loading")}</p>;
  const { report } = detail.data;
  const found = search.trim() ? (patients.data?.patients ?? []).filter(patientMatcher(search)).slice(0, 10) : [];
  const chosen = patients.data?.patients.find((p) => p.subject === subject);
  return (
    <div className="stack">
      <p>
        {t("results.reportedFor", {
          name: report.patient.displayName,
          born: date(report.patient.birthDate),
          mrn: report.patient.mrn,
        })}{" "}
        {report.orderId && t("results.reportedOrder", { id: report.orderId })}
      </p>
      <div>
        <strong>{report.result.title}</strong>
        <RecordDetails category="results" content={report.result} />
        {report.result.text && <p>{report.result.text}</p>}
      </div>
      <label>
        {t("results.decision")}
        <textarea value={note} rows={2} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
      </label>
      <label>
        {t("results.findPatient")}
        <input type="search" value={search} autoComplete="off" onChange={(e) => setSearch(e.target.value)} />
      </label>
      {(found.length > 0 || chosen) && (
        <label>
          {t("results.patient")}
          <select value={subject ?? ""} onChange={(e) => setSubject((e.target.value || null) as Subject | null)}>
            <option value="">{t("results.choose")}</option>
            {[...new Set([...(chosen ? [chosen] : []), ...found])].map((p) => (
              <option key={p.subject} value={p.subject}>
                {p.displayName} · {date(p.birthDate)} · MRN {p.mrn}
              </option>
            ))}
          </select>
        </label>
      )}
      {subject && <Attach key={subject} held={held} subject={subject} orders={orders} note={note.trim()} />}
      <div className="row-actions">
        <button type="button" disabled={!note.trim() || reject.isPending} onClick={() => reject.mutate()}>
          {t("results.reject")}
        </button>
        {reject.error && <span role="alert">{classify(reject.error).message}</span>}
      </div>
    </div>
  );
}

/** The orders of the chosen patient. The clinic refuses an order that is not theirs. */
function Attach(props: { held: HeldReport; subject: Subject; orders: readonly LabOrderTracking[]; note: string }) {
  const { held, subject, note } = props;
  const { t, date } = useI18n();
  const chart = useChart(subject);
  const refresh = useRefreshChart(subject);
  const [orderId, setOrderId] = useState("");
  const attach = useMutation({
    mutationFn: () =>
      call((api) => api.reports.attachHeld({ params: { id: held.id }, payload: { subject, orderId, note } })),
    onSuccess: refresh,
  });
  if (chart.error) return <p role="alert">{classify(chart.error).message}</p>;
  if (!chart.data) return <p className="muted">{t("chart.loading")}</p>;
  const options = new Map<string, string>();
  for (const { content } of currentRecords(chart.data.records, chart.data.recordStatuses))
    if (content.order?.id) options.set(content.order.id, content.title);
  // An order of a visit that is not signed yet is not on the chart.
  for (const o of props.orders)
    if (o.patient?.subject === subject && !options.has(o.id))
      options.set(o.id, t("results.orderExpected", { name: o.owner.displayName, date: date(o.expectedBy) }));
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        attach.mutate();
      }}
    >
      {options.size === 0 ? (
        <p>{t("results.noOrders")}</p>
      ) : (
        <label>
          {t("results.order")}
          <select value={orderId} required onChange={(e) => setOrderId(e.target.value)}>
            <option value="">{t("results.choose")}</option>
            {[...options].map(([id, label]) => (
              <option key={id} value={id}>
                {id === held.orderId ? `${label} · ${t("results.orderNamed")}` : label}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="row-actions">
        <button type="submit" className="primary" disabled={!orderId || !note || attach.isPending}>
          {t("results.attach")}
        </button>
        {attach.error && <span role="alert">{classify(attach.error).message}</span>}
      </div>
    </form>
  );
}
