import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useDeferredValue, useId, useMemo, useState, useSyncExternalStore } from "react";
import { useI18n } from "../i18n/context";
import { createRetryableLazy, LazyChunk } from "../LazyBoundary";
import { preloadRoute } from "../routes";
import { useSignedIn } from "../session/session";
import { PATIENTS_SHOWN, patientMatcher } from "./patientSearch";
import { usePatients } from "./queries";

const registrationChunk = createRetryableLazy(() =>
  import("./Registration").then((m) => ({ default: m.Registration })),
);

export function PatientSidebar() {
  const { t, date } = useI18n();
  const { session, workspace } = useSignedIn();
  useSyncExternalStore(workspace.subscribe, workspace.snapshot);

  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const patients = usePatients();
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query.trim().toLowerCase());
  const [adding, setAdding] = useState(false);
  const list = patients.data?.patients ?? [];
  const shown = useMemo(
    () => (deferredQuery ? list.filter(patientMatcher(deferredQuery)) : list),
    [list, deferredQuery],
  );
  const listed = shown.slice(0, PATIENTS_SHOWN);
  // The open patient keeps its marked row when the cut would drop it.
  const cutOpen = shown.slice(PATIENTS_SHOWN).find((p) => p.subject === params.subject);
  if (cutOpen) listed.push(cutOpen);
  const cut = listed.length < shown.length;
  const cutId = useId();
  const clinic = session.clinician.organization.name;
  const preloadSchedule = session.clinician.role === "admin" ? preloadRoute.schedulingAdmin : preloadRoute.deskCalendar;

  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark" aria-hidden />
        {t("app.brand")}
      </div>
      <div className="me">
        <strong>{session.clinician.displayName}</strong>
        <span>
          {session.clinician.role} · {session.clinician.organization.name}
        </span>
      </div>
      <nav className="clinic-links" aria-label="Clinic day">
        <Link to="/schedule" onPointerEnter={preloadSchedule} onFocus={preloadSchedule}>
          {session.clinician.role === "admin" ? "Scheduling" : "Calendar"}
        </Link>
        {session.clinician.role !== "receptionist" && (
          <Link to="/clinic/tracker" onPointerEnter={preloadRoute.tracker} onFocus={preloadRoute.tracker}>
            Unsigned encounters
          </Link>
        )}
        {session.clinician.role === "admin" && (
          <Link to="/practice" onPointerEnter={preloadRoute.practice} onFocus={preloadRoute.practice}>
            Practice
          </Link>
        )}
      </nav>
      {session.clinician.role !== "admin" && (
        <>
          <div className="sidebar-head">
            <div>
              <h2>{t("patients.heading")}</h2>
              <small className="muted">{t("patients.scope", { clinic })}</small>
            </div>
            {session.clinician.role !== "nurse" && (
              <button
                type="button"
                className="small"
                onPointerEnter={registrationChunk.preload}
                onFocus={registrationChunk.preload}
                onClick={() => setAdding((a) => !a)}
                aria-expanded={adding}
              >
                {adding ? t("patients.cancel") : t("patients.register")}
              </button>
            )}
          </div>
          {adding && (
            <LazyChunk
              chunk={registrationChunk}
              props={{
                onSaved: (p) => {
                  setAdding(false);
                  setQuery("");
                  void navigate({ to: "/patients/$subject", params: { subject: p.subject } });
                },
              }}
              loading={null}
            />
          )}
          <input
            type="search"
            placeholder={t("patients.search")}
            aria-label={t("patients.search")}
            aria-describedby={cut ? cutId : undefined}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
          />
          <nav aria-label={t("patients.heading")}>
            <ul className="patient-list">
              {listed.map((p) => (
                <li key={p.subject}>
                  <Link
                    to="/patients/$subject"
                    params={{ subject: p.subject }}
                    search={workspace.tabView(p.subject)}
                    className={p.subject === params.subject ? "active" : ""}
                    aria-current={p.subject === params.subject ? "page" : undefined}
                    onPointerEnter={preloadRoute.chart}
                    onFocus={preloadRoute.chart}
                  >
                    <span>{p.displayName}</span>
                    <small>
                      {date(p.birthDate)} · MRN {p.mrn} · {p.linked ? t("patients.linked") : t("patients.notLinked")}
                    </small>
                  </Link>
                </li>
              ))}
              {patients.isSuccess && list.length === 0 && <li className="muted">{t("patients.none", { clinic })}</li>}
              {list.length > 0 && shown.length === 0 && (
                <li className="muted">
                  {t("patients.noMatch", { clinic })} {t("patients.elsewhere")}
                </li>
              )}
            </ul>
            {cut && (
              <p id={cutId} className="muted small-text">
                {t("patients.cut", { shown: listed.length, total: shown.length })}
              </p>
            )}
          </nav>
        </>
      )}
    </aside>
  );
}
