import type { HeldReport, UnreviewedResult } from "@glanis/api-contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { call, classify } from "../api/runtime";
import { ReviewBadges } from "../chart/ResultReviews";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { resultsKey } from "./queries";

/** What waits for a physician. A physician's own list has what is theirs, what nobody owns and what is overdue. */
export function useResults() {
  const { session } = useSignedIn();
  const { role, id: me } = session.clinician;
  const physician = role === "physician";
  const query = useQuery({
    queryKey: resultsKey,
    queryFn: async () => {
      const [{ results }, { reports }] = await Promise.all([
        call((api) => api.reports.unreviewed()),
        call((api) => api.reports.held()),
      ]);
      return { results, reports };
    },
    enabled: physician || role === "nurse",
    refetchInterval: 60_000,
  });
  const { results = [], reports = [] } = query.data ?? {};
  const overdue = (r: HeldReport) => r.dueAt !== null && Date.parse(r.dueAt) <= Date.now();
  return {
    query,
    physician,
    results,
    reports,
    overdue,
    mine: {
      results: results.filter((r) => r.escalated || r.physician?.clinicianId === me),
      reports: reports.filter((r) => !r.owner || r.owner.clinicianId === me || overdue(r)),
    },
  };
}

/** How many of them are for this physician, beside the link to the list. */
export function ResultsCount() {
  const { t } = useI18n();
  const { query, physician, mine } = useResults();
  const count = mine.results.length + mine.reports.length;
  if (query.isError)
    return (
      <span className="count" title={t("results.failed")}>
        !
      </span>
    );
  return physician && count > 0 ? <span className="count">{count}</span> : null;
}

/** The results in-basket. It names no test: a result is read, and acknowledged, on the patient's chart. */
export function Results() {
  const { t, dateTime } = useI18n();
  const { query, physician, mine, overdue, ...all } = useResults();
  const [everyone, setEveryone] = useState(false);
  const { results, reports } = physician && !everyone ? mine : all;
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
            <ResultRow key={r.id} result={r} />
          ))}
        </ul>
      </section>
      {reports.length > 0 && (
        <section className="card stack" aria-labelledby="held-heading">
          <h2 id="held-heading">{t("results.held")}</h2>
          <ul className="summary-list">
            {reports.map((r) => (
              <li key={r.id} className={r.dueAt ? "flagged" : undefined}>
                <strong>
                  {r.authorOrganization}, {r.reportId}
                </strong>{" "}
                {r.dueAt && (
                  <span className="badge urgent">
                    {t(overdue(r) ? "review.overdue" : "review.dueBy", { time: dateTime(r.dueAt) })}
                  </span>
                )}{" "}
                <span className="muted small-text">
                  {r.owner ? t("review.for", { name: r.owner.displayName }) : t("review.forAnyone")}
                </span>
                <p className="muted small-text">
                  {t("results.received", { time: dateTime(r.receivedAt) })} ·{" "}
                  {r.reasons.map((reason) => t(`results.hold.${reason}`)).join(" · ")}
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function ResultRow({ result: r }: { result: UnreviewedResult }) {
  const { t, date, dateTime } = useI18n();
  return (
    <li className={r.dueAt ? "flagged" : undefined}>
      <Link to="/patients/$subject" params={{ subject: r.patient.subject }}>
        <strong>{r.patient.displayName}</strong>
      </Link>{" "}
      <ReviewBadges review={r} />
      <p className="muted small-text">
        {t("banner.born", { date: date(r.patient.birthDate) })} · MRN {r.patient.mrn} ·{" "}
        {t("results.received", { time: dateTime(r.openedAt) })}
      </p>
    </li>
  );
}
