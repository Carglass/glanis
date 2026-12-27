import type { ClinicalSummary, Encounter, RoomingInput } from "@glanis/api-contract";
import { formatVitals, vitalsView } from "@glanis/api-contract";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { RecordDetails } from "../clinical/RecordDetails";
import { useUnits } from "../clinical/settings";
import { usePatientEncounters } from "./client";
import { useEncounterText } from "./messages";

/**
 * What the physician needs before and during the visit, from rooming and the chart. An empty list is
 * never left to speak for itself: "not reviewed" and "not recorded" are said, so nobody takes them for "none".
 */
export function OverviewPanel({
  encounter,
  rooming,
  summary,
  failed,
}: {
  encounter: Encounter;
  rooming: RoomingInput;
  summary: ClinicalSummary | undefined;
  /** The chart could not be read. */
  failed: boolean;
}) {
  const { et, dateTime } = useEncounterText();
  const units = useUnits();
  const visits = usePatientEncounters(encounter.subject);
  const last = visits.data?.find((v) => v.id !== encounter.id && v.status === "signed" && !v.misfiled);
  const vitals = Object.keys(rooming.vitals).length > 0 ? formatVitals(vitalsView(rooming.vitals), units) : null;
  const chartNote = failed ? (
    <p className="error">{et("overview.failed")}</p>
  ) : (
    <p className="muted">{et("overview.loading")}</p>
  );
  const allergies = summary && [
    ...summary.allergies.map((a) => ({ key: a.recordId as string, record: a })),
    ...rooming.allergyReview.added.map((a, i) => ({ key: `added-${i}`, record: a })),
  ];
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
        {!allergies ? (
          chartNote
        ) : allergies.length > 0 ? (
          <ul className="summary-list">
            {allergies.map(({ key, record }) => (
              <li key={key}>
                <strong>{record.title}</strong>
                <RecordDetails category="allergies" content={record} />
              </li>
            ))}
          </ul>
        ) : rooming.allergyReview.state === "no-known-allergies" || summary?.noKnownAllergies ? (
          <p>{et("overview.nka")}</p>
        ) : (
          <p className="badge warn">{et("overview.allergiesUnknown")}</p>
        )}
        {rooming.allergyReview.state === "not-reviewed" && (
          <p>
            <span className="badge warn">{et("overview.notReviewed")}</span>
          </p>
        )}
        {summary?.sharedAllergies && (
          <p className="small-text">
            {et("overview.sharedAllergies")}{" "}
            <Link to="/patients/$subject" params={{ subject: encounter.subject }} search={{ section: "sharing" }}>
              {et("overview.openShared")}
            </Link>
          </p>
        )}
      </Card>
      <Card title={et("overview.medications")}>
        {!summary ? (
          chartNote
        ) : summary.medications.length === 0 ? (
          <p className="muted">{et("overview.none")}</p>
        ) : (
          <ul className="summary-list">
            {summary.medications.map((m) => {
              const line = rooming.medicationReconciliation.find((i) => i.recordId === m.recordId);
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
        {!summary ? (
          chartNote
        ) : summary.problems.length === 0 ? (
          <p className="muted">{et("overview.none")}</p>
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
        ) : visits.isError ? (
          <p className="error">{et("overview.failed")}</p>
        ) : (
          <p className="muted">{visits.isPending ? et("overview.loading") : et("overview.firstVisit")}</p>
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
