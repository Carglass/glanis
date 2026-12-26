import { type ActiveRecord, type Chart, formatVitals } from "@glanis/api-contract";
import type { Subject } from "@glanis/domain";
import { getRouteApi, Link } from "@tanstack/react-router";
import { type ReactNode, useMemo } from "react";
import { classify } from "../api/runtime";
import { RecordDetails } from "../clinical/RecordDetails";
import { useUnits } from "../clinical/settings";
import { useClinicalSummary, usePatientEncounters } from "../encounters/client";
import { StatusBadge } from "../encounters/shared";
import { useI18n } from "../i18n/context";
import { HeldResult } from "./ReleaseResult";
import { ReceivedContent } from "./SharedSection";
import { receivedByCategory, uncoveredCategories } from "./summary";

const route = getRouteApi("/patients/$subject");

const RECENT_VISITS = 5;

/**
 * The chart's first screen: allergies, active problems and medications, latest vitals, recent
 * results (abnormal first) and visits from this clinic's record, then the history the patient shared
 * from other organizations, with where each fact came from and when it arrived.
 */
export function SummarySection({ subject, chart }: { subject: Subject; chart: Chart }) {
  const summary = useClinicalSummary(subject);
  const visits = usePatientEncounters(subject);
  const units = useUnits();
  const { t, dateTime } = useI18n();
  const s = summary.data;
  const results = useMemo(
    () => (s ? [...s.recentResults].sort((a, b) => Number(b.abnormal ?? false) - Number(a.abnormal ?? false)) : []),
    [s],
  );
  return (
    <div className="stack-lg">
      {summary.error && <p role="alert">{classify(summary.error).message}</p>}
      <div className="summary-grid">
        <SummaryCard title={t("summary.allergies")} pending={summary.isPending} failed={summary.isLoadingError}>
          {s && s.allergies.length > 0 ? (
            <Entries records={s.allergies} />
          ) : s?.noKnownAllergies ? (
            <p>
              <span className="badge ok">{t("summary.nka")}</span>
            </p>
          ) : (
            <p className="badge warn">{t("summary.allergiesUnknown")}</p>
          )}
          {/* This clinic's statement covers its own record only; shared allergies are listed below. */}
          {s && s.allergies.length === 0 && chart.received.some((r) => r.category === "allergies") && (
            <p className="small-text">{t("summary.sharedAllergies")}</p>
          )}
        </SummaryCard>
        <SummaryCard title={t("summary.problems")} pending={summary.isPending} failed={summary.isLoadingError}>
          {s && s.problems.length > 0 ? <Entries records={s.problems} /> : <p className="muted">{t("summary.none")}</p>}
        </SummaryCard>
        <SummaryCard title={t("summary.medications")} pending={summary.isPending} failed={summary.isLoadingError}>
          {s && s.medications.length > 0 ? (
            <Entries records={s.medications} />
          ) : (
            <p className="muted">{t("summary.none")}</p>
          )}
        </SummaryCard>
        <SummaryCard title={t("summary.vitals")} pending={summary.isPending} failed={summary.isLoadingError}>
          {s?.latestVitals ? (
            <p>
              {formatVitals(s.latestVitals.vitals, units)}
              <br />
              <time className="muted small-text" dateTime={s.latestVitals.recordedAt}>
                {dateTime(s.latestVitals.recordedAt)}
              </time>
            </p>
          ) : (
            <p className="muted">{t("summary.noVitals")}</p>
          )}
        </SummaryCard>
        <SummaryCard title={t("summary.results")} pending={summary.isPending} failed={summary.isLoadingError}>
          {results.length > 0 ? (
            <Entries records={results} subject={subject} />
          ) : (
            <p className="muted">{t("summary.noResults")}</p>
          )}
        </SummaryCard>
        <SummaryCard title={t("summary.visits")} pending={visits.isPending}>
          {visits.data && visits.data.length > 0 ? (
            <ul className="summary-list">
              {visits.data.slice(0, RECENT_VISITS).map((v) => (
                <li key={v.id}>
                  <strong>{v.visitType ?? "Visit"}</strong> <StatusBadge status={v.status} />
                  <br />
                  <span className="muted small-text">
                    {dateTime(v.arrivedAt)} · {v.clinician?.displayName ?? "Unassigned"}
                  </span>{" "}
                  {!v.misfiled && (
                    <Link to="/encounters/$encounterId" params={{ encounterId: v.id }} className="small-text">
                      {t("summary.openVisit")}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{visits.error ? classify(visits.error).message : t("summary.noVisits")}</p>
          )}
        </SummaryCard>
      </div>
      <SharedHistory subject={subject} chart={chart} />
    </div>
  );
}

/** A card whose facts never loaded says so: an empty card is a clinical statement ("None recorded."). */
function SummaryCard({
  title,
  pending,
  failed = false,
  children,
}: {
  title: string;
  pending: boolean;
  failed?: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <section className="card summary-card" aria-label={title}>
      <h2>{title}</h2>
      {pending ? (
        <p className="muted">{t("chart.loading")}</p>
      ) : failed ? (
        <p className="error">{t("summary.failed")}</p>
      ) : (
        children
      )}
    </section>
  );
}

function Entries({ records, subject }: { records: readonly ActiveRecord[]; subject?: Subject }) {
  return (
    <ul className="summary-list">
      {records.map((r) => (
        <li key={r.recordId} className={r.abnormal ? "flagged" : undefined}>
          <strong>{r.title}</strong>
          {r.abnormal && <span className="badge warn">Abnormal</span>}
          <RecordDetails category={r.category} content={r} />
          {subject && r.releaseAt && (
            <HeldResult subject={subject} recordId={r.recordId} versionId={r.versionId} releaseAt={r.releaseAt} />
          )}
        </li>
      ))}
    </ul>
  );
}

/** Patient-shared history: metadata only until a record is explicitly opened. */
function SharedHistory({ subject, chart }: { subject: Subject; chart: Chart }) {
  const { t, category, dateTime } = useI18n();
  const navigate = route.useNavigate();
  const groups = receivedByCategory(chart.received);
  const uncovered = chart.patient.linked ? uncoveredCategories(chart, Date.now()) : [];
  return (
    <section className="card stack" aria-labelledby="shared-history">
      <h2 id="shared-history">{t("summary.shared")}</h2>
      <p className="notice">{t("received.notice")}</p>
      {uncovered.length > 0 && (
        <div className="request-prompt">
          <p>{t("summary.available", { categories: uncovered.map(category).join(", ") })}</p>
          <button
            type="button"
            className="small"
            onClick={() => void navigate({ search: (prev) => ({ ...prev, section: "access" }), replace: true })}
          >
            {t("summary.requestAccess")}
          </button>
        </div>
      )}
      {groups.length === 0 ? (
        <p className="muted">{t("received.none")}</p>
      ) : (
        groups.map(([cat, rows]) => (
          <div key={cat} className="shared-group">
            <h3>{category(cat)}</h3>
            <ul className="summary-list">
              {rows.map((r) => (
                <li key={r.versionId}>
                  <span className="muted small-text">
                    {t("summary.provenance", {
                      source: r.sourceOrganization.name,
                      signed: dateTime(r.signedOffAt),
                      synced: dateTime(r.receivedAt),
                    })}
                  </span>
                  <ReceivedContent subject={subject} versionId={r.versionId} category={cat} />
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
    </section>
  );
}
