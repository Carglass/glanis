import type { EncounterStatus } from "@glanis/api-contract";
import { OPEN_ENCOUNTER_STATUSES } from "@glanis/api-contract";
import { useEffect, useState } from "react";
import { classify } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { useTracker } from "./client";
import { useEncounterText } from "./messages";
import { ageBand, formatAge, liveAgeSeconds } from "./model";
import { StatusBadge, useEncounterEnv } from "./shared";

/**
 * The unsigned-encounter tracker: every open encounter, oldest first, so charts close promptly.
 * Rows carry no clinical content (admins see it too). Opening one is up to the host (`onOpen`), so
 * the route lives with the workspace shell.
 */
export function UnsignedTracker({ onOpen }: { onOpen: (encounterId: string) => void }) {
  const { et, timeOrDate } = useEncounterText();
  const { t, date } = useI18n();
  const { caps, me } = useEncounterEnv();
  const tracker = useTracker(caps.viewTracker);
  const [status, setStatus] = useState<EncounterStatus | "all">("all");
  // All open encounters by default: walk-ins may have no clinician assigned yet.
  const [mine, setMine] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const rows = (tracker.data ?? []).filter(
    (r) => (status === "all" || r.status === status) && (!mine || r.clinician?.clinicianId === me.id),
  );

  if (!caps.viewTracker) return <div className="empty">{et("error.forbidden")}</div>;
  const fetchedAt = tracker.dataUpdatedAt || now;
  const overdue = rows.filter((r) => ageBand(liveAgeSeconds(r, fetchedAt, now)) !== "today").length;

  return (
    <section className="card enc-tracker">
      <div className="card-head">
        <div>
          <h2>{et("tracker.heading")}</h2>
          <p className="muted small-text">{et("tracker.hint")}</p>
        </div>
        <button type="button" className="small" onClick={() => void tracker.refetch()} disabled={tracker.isFetching}>
          {et("tracker.refresh")}
        </button>
      </div>
      <div className="enc-filters">
        <select
          aria-label={et("tracker.col.status")}
          value={status}
          onChange={(e) => setStatus(e.target.value as EncounterStatus | "all")}
        >
          <option value="all">{et("tracker.all")}</option>
          {OPEN_ENCOUNTER_STATUSES.map((s) => (
            <option key={s} value={s}>
              {et(`status.${s}`)}
            </option>
          ))}
        </select>
        {caps.sign && (
          <label className={mine ? "chip on" : "chip"}>
            <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />
            {et("tracker.mine")}
          </label>
        )}
        <span className="muted">
          {et("tracker.count", { count: rows.length })}
          {overdue > 0 && (
            <>
              {" · "}
              <span className="enc-overdue">{et("tracker.overdue", { count: overdue })}</span>
            </>
          )}
        </span>
      </div>
      {tracker.isPending ? (
        <p className="muted">{et("tracker.loading")}</p>
      ) : tracker.error ? (
        <p className="error">{classify(tracker.error).message}</p>
      ) : rows.length === 0 ? (
        <p className="muted enc-empty">{et("tracker.none")}</p>
      ) : (
        <div className="table-scroll">
          <table className="enc-table">
            <thead>
              <tr>
                <th>{et("tracker.col.patient")}</th>
                <th>{et("tracker.col.status")}</th>
                <th>{et("tracker.col.clinician")}</th>
                <th>{et("tracker.col.visit")}</th>
                <th>{et("tracker.col.arrived")}</th>
                <th>{et("tracker.col.age")}</th>
                {caps.viewEncounter && <th aria-label={et("tracker.open")} />}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const age = liveAgeSeconds(r, fetchedAt, now);
                return (
                  <tr key={r.id} className={`age-${ageBand(age)}`}>
                    <td>
                      <strong>{r.patientName}</strong>
                      {r.birthDate && (
                        <div className="muted">
                          {t("banner.born", { date: date(r.birthDate) })} · MRN {r.mrn}
                        </div>
                      )}
                    </td>
                    <td>
                      <StatusBadge status={r.status} />
                    </td>
                    <td>{r.clinician?.displayName ?? <span className="muted">{et("tracker.unassigned")}</span>}</td>
                    <td>{r.visitType ?? "—"}</td>
                    <td>
                      <time dateTime={r.arrivedAt}>{timeOrDate(r.arrivedAt)}</time>
                    </td>
                    <td className="enc-age">{formatAge(age)}</td>
                    {caps.viewEncounter && (
                      <td>
                        <button type="button" className="small" onClick={() => onOpen(r.id)}>
                          {et("tracker.open")}
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
