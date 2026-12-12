import type { Subject } from "@glanis/domain";
import { Link } from "@tanstack/react-router";
import { classify } from "../api/runtime";
import { usePatientEncounters } from "../encounters/client";
import { StatusBadge } from "../encounters/shared";
import { useI18n } from "../i18n/context";

export function PatientVisits({ subject }: { subject: Subject }) {
  const visits = usePatientEncounters(subject);
  const { dateTime } = useI18n();
  return (
    <section className="card stack">
      <div className="card-head">
        <h2>Visit history</h2>
        <button type="button" onClick={() => void visits.refetch()} disabled={visits.isFetching}>
          Refresh visits
        </button>
      </div>
      {visits.error && <p role="alert">{classify(visits.error).message}</p>}
      {visits.isPending && <p>Loading visits…</p>}
      {visits.data?.length === 0 && <p>No visits yet.</p>}
      <ul className="rows">
        {visits.data?.map((v) => (
          <li key={v.id}>
            <div>
              <strong>{v.visitType ?? "Visit"}</strong>
              <p className="muted">
                {dateTime(v.arrivedAt)} · {v.clinician?.displayName ?? "Unassigned"}
              </p>
            </div>
            <StatusBadge status={v.status} />
            {v.misfiled ? (
              <span className="badge warn">Retracted · wrong patient</span>
            ) : (
              <Link to="/encounters/$encounterId" params={{ encounterId: v.id }}>
                Open visit
              </Link>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
