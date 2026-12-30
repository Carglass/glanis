import type { ClinicalSummary, Encounter, RoomingInput } from "@glanis/api-contract";
import { formatVitals, vitalsView } from "@glanis/api-contract";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { RecordDetails } from "../clinical/RecordDetails";
import { useUnits } from "../clinical/settings";
import { usePatientEncounters } from "./client";
import { useEncounterText } from "./messages";
import { addedAllergy } from "./model";
import { ChartNote, SharedAllergies } from "./shared";

/**
 * What the physician needs before and during the visit, from rooming and the chart. An empty list is
 * never left to speak for itself: "not reviewed" and "not recorded" are said, so nobody takes them for "none".
 */
export function OverviewPanel({
  encounter,
  rooming,
  summary,
  failed,
  onRetry,
}: {
  encounter: Encounter;
  rooming: RoomingInput;
  summary: ClinicalSummary | undefined;
  /** The chart could not be read. */
  failed: boolean;
  onRetry: () => void;
}) {
  const { et, dateTime } = useEncounterText();
  const units = useUnits();
  const visits = usePatientEncounters(encounter.subject);
  // Before this visit: one left open may be read after a later visit was signed.
  const last = visits.data?.find(
    (v) => v.status === "signed" && !v.misfiled && Date.parse(v.arrivedAt) < Date.parse(encounter.arrivedAt),
  );
  const vitals = Object.keys(rooming.vitals).length > 0 ? formatVitals(vitalsView(rooming.vitals), units) : null;
  const chartNote = <ChartNote failed={failed} onRetry={onRetry} />;
  const { state, items, added } = rooming.allergyReview;
  // A review counts only for the version it was made on: a record amended since is not reviewed.
  const allergies = [
    ...(summary?.allergies ?? []).map((a) => ({
      key: a.recordId as string,
      title: a.title,
      content: a,
      review: items.find((i) => i.recordId === a.recordId && i.versionId === a.versionId)?.status,
    })),
    ...added.map((a, i) => ({
      key: `added-${i}`,
      title: a.title,
      content: addedAllergy(a),
      review: "added" as const,
    })),
  ];
  const unreviewed = allergies.some((a) => !a.review);
  return (
    <div className="enc-overview">
      <Card title={et("overview.reason")}>
        {rooming.chiefComplaint.trim() ? (
          <p>{rooming.chiefComplaint}</p>
        ) : (
          <p className="badge warn">{et("overview.notRecorded")}</p>
        )}
      </Card>
      <Card title={et("overview.vitals")}>
        {vitals ? <p>{vitals}</p> : <p className="badge warn">{et("overview.notRecorded")}</p>}
      </Card>
      <Card title={et("overview.allergies")}>
        {(failed || !summary) && chartNote}
        {state === "no-known-allergies" ? (
          <p className={unreviewed ? "notice" : undefined}>
            {et(unreviewed ? "overview.nkaOutdated" : "overview.nkaRecorded")}
          </p>
        ) : (
          summary &&
          !failed &&
          allergies.length === 0 &&
          (summary.noKnownAllergies ? (
            <p>{et("overview.nka")}</p>
          ) : (
            <p className="badge warn">{et("overview.allergiesUnknown")}</p>
          ))
        )}
        {allergies.length > 0 && (
          <ul className="summary-list">
            {allergies.map(({ key, title, content, review }) => (
              <li key={key}>
                <strong>{title}</strong>{" "}
                {state !== "not-reviewed" && (
                  <span className={review === "confirmed" ? "badge ok" : "badge warn"}>
                    {et(review ? `overview.allergy.${review}` : "overview.notReviewed")}
                  </span>
                )}
                <RecordDetails category="allergies" content={content} />
              </li>
            ))}
          </ul>
        )}
        {(state === "not-reviewed" || (state === "reviewed" && summary && allergies.length === 0)) && (
          <p>
            <span className="badge warn">{et("overview.notReviewed")}</span>
          </p>
        )}
        <SharedAllergies summary={summary} />
      </Card>
      <Card title={et("overview.medications")}>
        {failed && summary && chartNote}
        {!summary ? (
          chartNote
        ) : summary.medications.length === 0 ? (
          !failed && <p className="muted">{et("overview.none")}</p>
        ) : (
          <ul className="summary-list">
            {summary.medications.map((m) => {
              const line = rooming.medicationReconciliation.find(
                (i) => i.recordId === m.recordId && i.versionId === m.versionId,
              );
              return (
                <li key={m.recordId}>
                  <strong>{m.title}</strong>{" "}
                  <span className={line?.status === "taking" ? "badge ok" : "badge warn"}>
                    {line ? et(`med.${line.status}`) : et("overview.notReviewed")}
                  </span>
                  {line?.note && <p className="small-text">{line.note}</p>}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      <Card title={et("overview.problems")}>
        {failed && summary && chartNote}
        {!summary ? (
          chartNote
        ) : summary.problems.length === 0 ? (
          !failed && <p className="muted">{et("overview.none")}</p>
        ) : (
          <ul className="summary-list">
            {summary.problems.map((p) => (
              <li key={p.recordId}>
                <strong>{p.title}</strong>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title={et("overview.lastVisit")}>
        {visits.isError && <ChartNote failed onRetry={() => void visits.refetch()} />}
        {last ? (
          <p>
            <Link to="/encounters/$encounterId" params={{ encounterId: last.id }}>
              {last.visitType ?? et("enc.noVisitType")}
            </Link>
            <br />
            <span className="muted">
              {dateTime(last.arrivedAt)}
              {last.clinician && ` · ${last.clinician.displayName}`}
            </span>
          </p>
        ) : (
          !visits.isError && (
            <p className="muted">{visits.isPending ? et("overview.loading") : et("overview.firstVisit")}</p>
          )
        )}
      </Card>
    </div>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}
