import type { HeldReport, UnreviewedResult } from "@glanis/api-contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { call, classify } from "../api/runtime";
import { FollowUpBadges, isPast } from "../chart/FollowUps";
import { ReviewBadges } from "../chart/ResultReviews";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { HeldReports } from "./HeldReports";
import { resultsKey } from "./queries";

type PatientRef = UnreviewedResult["patient"];

/**
 * What waits for someone. A physician's own list has what is theirs, what nobody owns and what is overdue. Nurses own
 * orders and follow-ups, and see what waits for the physicians.
 */
export function useResults() {
  const { session } = useSignedIn();
  const { role, id: me } = session.clinician;
  const physician = role === "physician";
  const clinical = physician || role === "nurse";
  const query = useQuery({
    queryKey: resultsKey,
    queryFn: async () => {
      const [{ results }, { reports }, { followUps }, { orders }, { staff }] = await Promise.all([
        call((api) => api.reports.unreviewed()),
        call((api) => api.reports.held()),
        call((api) => api.reports.followUps()),
        call((api) => api.labOrders.outstanding()),
        call((api) => api.practice.careTeam()),
      ]);
      return { results, reports, followUps, orders, staff };
    },
    enabled: clinical,
    refetchInterval: 60_000,
  });
  const { results = [], reports = [], followUps = [], orders = [], staff = [] } = query.data ?? {};
  const overdue = (r: HeldReport) => r.dueAt !== null && Date.parse(r.dueAt) <= Date.now();
  const missing = orders.flatMap(({ patient, ...o }) =>
    patient && o.status === "placed" && isPast(o.expectedBy) ? [{ ...o, patient }] : [],
  );
  const active = new Set(staff.map((s) => s.clinicianId));
  return {
    query,
    physician,
    results,
    reports,
    followUps,
    orders,
    missing,
    overdue,
    mine: {
      results: results.filter((r) => r.escalated || r.physician?.clinicianId === me),
      reports: reports.filter((r) => !r.owner || r.owner.clinicianId === me || overdue(r)),
      followUps: followUps.filter(
        (f) => !f.owner || f.owner.clinicianId === me || (f.dueOn !== null && isPast(f.dueOn)),
      ),
      // An owner who left the clinic chases nothing.
      missing: missing.filter((o) => o.owner.clinicianId === me || !active.has(o.owner.clinicianId)),
    },
  };
}

/** How many of them are for this person, beside the link to the list. */
export function ResultsCount() {
  const { t } = useI18n();
  const { query, physician, mine } = useResults();
  const reviews = physician ? mine.results.length + mine.reports.length : 0;
  const count = reviews + mine.followUps.length + mine.missing.length;
  if (query.isError)
    return (
      <span className="count" title={t("results.failed")}>
        !
      </span>
    );
  return count > 0 ? <span className="count">{count}</span> : null;
}

/** The results in-basket. It names no test: a result is read, and acknowledged, on the patient's chart. */
export function Results() {
  const { t, date } = useI18n();
  const { query, physician, mine, overdue, ...all } = useResults();
  const [everyone, setEveryone] = useState(false);
  const { results, reports, followUps, missing } = physician && !everyone ? mine : all;
  return (
    <div className="stack-lg">
      <section className="card stack" aria-labelledby="results-heading">
        <div className="card-head">
          <h1 id="results-heading">{t("results.heading")}</h1>
          <button type="button" className="small" disabled={query.isFetching} onClick={() => void query.refetch()}>
            {t("banner.refresh")}
          </button>
        </div>
        {physician && (
          <div>
            <label className={everyone ? "chip on" : "chip"}>
              <input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} />
              {t("results.everyone")}
            </label>
          </div>
        )}
        {query.error && (
          <p className="error" role="alert">
            {t("results.failed")} {classify(query.error).message}
          </p>
        )}
        {query.data && results.length === 0 && <p className="muted">{t("results.none")}</p>}
        <ul className="summary-list">
          {results.map((r) => (
            <PatientRow key={r.id} patient={r.patient} since={r.openedAt} flagged={r.dueAt !== null}>
              <ReviewBadges review={r} />
            </PatientRow>
          ))}
        </ul>
      </section>
      {followUps.length > 0 && (
        <section className="card stack" aria-labelledby="follow-up-heading">
          <h2 id="follow-up-heading">{t("results.followUps")}</h2>
          <ul className="summary-list">
            {followUps.map((f) => (
              <PatientRow key={f.id} patient={f.patient} since={f.openedAt} flagged={f.kind === "outdated-note"}>
                <FollowUpBadges followUp={f} />
              </PatientRow>
            ))}
          </ul>
        </section>
      )}
      {reports.length > 0 && <HeldReports reports={reports} orders={all.orders} overdue={overdue} />}
      {missing.length > 0 && (
        <section className="card stack" aria-labelledby="missing-heading">
          <h2 id="missing-heading">{t("results.missing")}</h2>
          <ul className="summary-list">
            {missing.map((o) => (
              <PatientRow key={o.id} patient={o.patient} since={o.placedAt}>
                <span className="badge urgent">{t("results.expected", { date: date(o.expectedBy) })}</span>{" "}
                <span className="muted small-text">{t("review.for", { name: o.owner.displayName })}</span>
              </PatientRow>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function PatientRow(props: {
  patient: PatientRef;
  since: string | null;
  flagged?: boolean;
  /** What waits for them, and for whom. */
  children: ReactNode;
}) {
  const { t, date, dateTime } = useI18n();
  const { patient } = props;
  return (
    <li className={props.flagged ? "flagged" : undefined}>
      <Link to="/patients/$subject" params={{ subject: patient.subject }}>
        <strong>{patient.displayName}</strong>
      </Link>{" "}
      {props.children}
      <p className="muted small-text">
        {t("banner.born", { date: date(patient.birthDate) })} · MRN {patient.mrn}
        {props.since && ` · ${t("results.since", { time: dateTime(props.since) })}`}
      </p>
    </li>
  );
}
