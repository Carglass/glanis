import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useDeferredValue, useState } from "react";
import { call, classify } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { patientsKey, usePatients } from "./queries";

export function PatientSidebar() {
  const { t, date } = useI18n();
  const { session } = useSignedIn();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const patients = usePatients();
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query.trim().toLowerCase());
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [birthDate, setBirthDate] = useState("");
  const register = useMutation({
    mutationFn: () => call((api) => api.clinician.registerPatient({ payload: { displayName: name, birthDate } })),
    onSuccess: (p) => {
      void qc.invalidateQueries({ queryKey: patientsKey });
      setAdding(false);
      setName("");
      setBirthDate("");
      void navigate({ to: "/patients/$subject", params: { subject: p.subject } });
    },
  });
  const list = patients.data?.patients ?? [];
  const shown = deferredQuery ? list.filter((p) => p.displayName.toLowerCase().includes(deferredQuery)) : list;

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
      <div className="sidebar-head">
        <h2>{t("patients.heading")}</h2>
        <button type="button" className="small" onClick={() => setAdding((a) => !a)} aria-expanded={adding}>
          {adding ? t("patients.cancel") : t("patients.register")}
        </button>
      </div>
      {adding && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            register.mutate();
          }}
        >
          <label>
            {t("patients.fullName")}
            <input value={name} onChange={(e) => setName(e.target.value)} required autoComplete="off" />
          </label>
          <label>
            {t("patients.birthDate")}
            <input type="date" value={birthDate} onChange={(e) => setBirthDate(e.target.value)} required />
          </label>
          <button className="primary" type="submit" disabled={register.isPending}>
            {t("patients.registerSubmit")}
          </button>
          {register.error && <p className="error">{classify(register.error).message}</p>}
        </form>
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
                  {date(p.birthDate)} · {p.linked ? t("patients.linked") : t("patients.notLinked")}
                </small>
              </Link>
            </li>
          ))}
          {patients.isSuccess && list.length === 0 && <li className="muted">{t("patients.none")}</li>}
          {list.length > 0 && shown.length === 0 && <li className="muted">{t("patients.noMatch")}</li>}
        </ul>
      </nav>
    </aside>
  );
}
