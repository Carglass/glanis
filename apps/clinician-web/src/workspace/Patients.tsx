import { Link, useNavigate } from "@tanstack/react-router";
import { useDeferredValue, useId, useMemo, useState } from "react";
import { classify } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { createRetryableLazy, LazyChunk } from "../LazyBoundary";
import { preloadRoute } from "../routes";
import { useSignedIn } from "../session/session";
import { PATIENTS_SHOWN, patientMatcher } from "./patientSearch";
import { usePatients } from "./queries";
import { useTypedGuard } from "./useTypedGuard";

const registrationChunk = createRetryableLazy(() =>
  import("./Registration").then((m) => ({ default: m.Registration })),
);

/** Everyone registered at this clinic, to find someone who is not on today's list. */
export function Patients() {
  const { t, date } = useI18n();
  const { session, workspace } = useSignedIn();
  const navigate = useNavigate();
  const patients = usePatients();
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [adding, setAdding] = useState(false);
  const { typed, mayLeave } = useTypedGuard();
  const list = patients.data?.patients ?? [];
  const shown = useMemo(
    () => (patients.data?.patients ?? []).filter(patientMatcher(deferredQuery)),
    [patients.data, deferredQuery],
  );
  const cut = shown.length > PATIENTS_SHOWN;
  const cutId = useId();
  const { role, organization } = session.clinician;
  const clinic = organization.name;
  // Physicians register someone while booking or checking them in; nurses do not register.
  const registers = role === "receptionist";
  if (role === "admin") return <p>{t("patients.notAdmin")}</p>;

  return (
    <div className="patients-page stack">
      <div className="card-head">
        <div>
          <h1>{t("patients.heading")}</h1>
          <small className="muted">{t("patients.scope", { clinic })}</small>
        </div>
        {registers && (
          <button
            type="button"
            onPointerEnter={registrationChunk.preload}
            onFocus={registrationChunk.preload}
            onClick={() => {
              if (!mayLeave()) return;
              typed.current = false;
              setAdding(!adding);
            }}
            aria-expanded={adding}
          >
            {adding ? t("patients.cancel") : t("patients.register")}
          </button>
        )}
      </div>
      {adding && (
        <section
          className="card"
          onInput={() => {
            typed.current = true;
          }}
        >
          <LazyChunk
            chunk={registrationChunk}
            props={{
              onSaved: (p) => {
                typed.current = false;
                void navigate({ to: "/patients/$subject", params: { subject: p.subject } });
              },
            }}
            loading={null}
          />
        </section>
      )}
      <input
        type="search"
        placeholder={t("patients.searchHint")}
        aria-label={t("patients.search")}
        aria-describedby={cut ? cutId : undefined}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        autoComplete="off"
      />
      {patients.error && (
        <p className="error" role="alert">
          {classify(patients.error).message}
        </p>
      )}
      <nav aria-label={t("patients.heading")}>
        <ul className="patient-list">
          {shown.slice(0, PATIENTS_SHOWN).map((p) => (
            <li key={p.subject}>
              <Link
                to="/patients/$subject"
                params={{ subject: p.subject }}
                search={workspace.tabView(p.subject)}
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
              {t("patients.noMatch", { clinic })} {registers && t("patients.elsewhere")}
              {role === "physician" && t("patients.registerFromSchedule")}
            </li>
          )}
        </ul>
        {cut && (
          <p id={cutId} className="muted small-text">
            {t("patients.cut", { shown: PATIENTS_SHOWN, total: shown.length })}
          </p>
        )}
      </nav>
    </div>
  );
}
