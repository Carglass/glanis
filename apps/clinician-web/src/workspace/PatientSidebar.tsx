import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useDeferredValue, useState } from "react";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { usePatients } from "./queries";
import { Registration } from "./Registration";

export function PatientSidebar() {
  const { t, date } = useI18n();
  const { session } = useSignedIn();

  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const patients = usePatients();
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query.trim().toLowerCase());
  const [adding, setAdding] = useState(false);
  const list = patients.data?.patients ?? [];
  const shown = deferredQuery
    ? list.filter(
        (p) =>
          [p.displayName, p.birthDate, p.email, p.phone, p.mrn].some((value) =>
            value.toLowerCase().includes(deferredQuery),
          ) ||
          (/^[+() .0-9-]+$/.test(deferredQuery) &&
            /\d/.test(deferredQuery) &&
            p.phone.replace(/\D/g, "").includes(deferredQuery.replace(/\D/g, ""))),
      )
    : list;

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
        <Link to="/schedule">{session.clinician.role === "admin" ? "Scheduling" : "Calendar"}</Link>
        {session.clinician.role !== "receptionist" && <Link to="/clinic/tracker">Unsigned encounters</Link>}
        {session.clinician.role === "admin" && <Link to="/practice">Practice</Link>}
      </nav>
      {session.clinician.role !== "admin" && (
        <>
          <div className="sidebar-head">
            <h2>{t("patients.heading")}</h2>
            {session.clinician.role !== "nurse" && (
              <button type="button" className="small" onClick={() => setAdding((a) => !a)} aria-expanded={adding}>
                {adding ? t("patients.cancel") : t("patients.register")}
              </button>
            )}
          </div>
          {adding && (
            <Registration
              onSaved={(p) => {
                setAdding(false);
                setQuery("");
                void navigate({ to: "/patients/$subject", params: { subject: p.subject } });
              }}
            />
          )}
          <input
            type="search"
            placeholder={t("patients.search")}
            aria-label={t("patients.search")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
          />
          <nav aria-label={t("patients.heading")}>
            <ul className="patient-list">
              {shown.map((p) => (
                <li key={p.subject}>
                  <Link
                    to="/patients/$subject"
                    params={{ subject: p.subject }}
                    className={p.subject === params.subject ? "active" : ""}
                    aria-current={p.subject === params.subject ? "page" : undefined}
                  >
                    <span>{p.displayName}</span>
                    <small>
                      {date(p.birthDate)} · MRN {p.mrn} · {p.linked ? t("patients.linked") : t("patients.notLinked")}
                    </small>
                  </Link>
                </li>
              ))}
              {patients.isSuccess && list.length === 0 && <li className="muted">{t("patients.none")}</li>}
              {list.length > 0 && shown.length === 0 && <li className="muted">{t("patients.noMatch")}</li>}
            </ul>
          </nav>
        </>
      )}
    </aside>
  );
}
