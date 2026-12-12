import type { Patient } from "@glanis/api-contract";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { call, classify } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { chartKey, patientsKey } from "./queries";

export function Registration({ patient, onSaved }: { patient?: Patient; onSaved: (p: Patient) => void }) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const [fields, setFields] = useState(() => ({
    displayName: patient?.displayName ?? "",
    birthDate: patient?.birthDate ?? "",
    mrn: patient?.mrn ?? "",
    phone: patient?.phone ?? "",
    email: patient?.email ?? "",
  }));
  const [base, setBase] = useState(patient);
  const reload = useMutation({
    mutationFn: () => call((api) => api.clinician.listPatients()),
    onSuccess: (list) => {
      qc.setQueryData(patientsKey, list);
      const latest = list.patients.find((p) => p.subject === patient?.subject);
      if (!latest) return;
      setBase(latest);
      const { displayName, birthDate, mrn, phone, email } = latest;
      setFields({ displayName, birthDate, mrn, phone, email });
      save.reset();
    },
  });
  const save = useMutation({
    mutationFn: (confirmDistinct: boolean) => {
      const { mrn, ...rest } = fields;
      const payload = mrn ? { ...rest, mrn } : rest;
      return base
        ? call((api) =>
            api.clinician.editPatient({
              params: { subject: base.subject },
              payload: { ...payload, expectedRevision: base.revision },
            }),
          )
        : call((api) => api.clinician.registerPatient({ payload: { ...payload, confirmDistinct } }));
    },
    onSuccess: (p) => {
      void qc.invalidateQueries({ queryKey: patientsKey });
      if (patient) void qc.invalidateQueries({ queryKey: chartKey(patient.subject) });
      onSaved(p);
    },
  });
  const input = (key: keyof typeof fields, label: string, type = "text", required = false) => (
    <label>
      {label}
      <input
        type={type}
        value={fields[key]}
        required={required}
        autoComplete="off"
        onChange={(e) => {
          save.reset();
          setFields({ ...fields, [key]: e.target.value });
        }}
      />
    </label>
  );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(false);
      }}
    >
      <fieldset className="bare stack" disabled={save.isPending || reload.isPending}>
        {input("displayName", t("patients.fullName"), "text", true)}
        {input("birthDate", t("patients.birthDate"), "date", true)}
        {input("mrn", patient ? "MRN" : "MRN (optional)", "text", Boolean(patient))}
        {input("phone", "Phone", "tel")}
        {input("email", "Email", "email")}
        <button className="primary" type="submit">
          {patient ? "Save details" : t("patients.registerSubmit")}
        </button>
        {save.error && (
          <p role="alert" className="error">
            {classify(save.error).message}
          </p>
        )}
        {patient && save.error && classify(save.error).kind === "conflict" && (
          <button type="button" onClick={() => reload.mutate()}>
            Discard edits and reload registration
          </button>
        )}
        {reload.error && <p role="alert">{classify(reload.error).message}</p>}
        {save.error && classify(save.error).code === "possible_duplicate" && (
          <button type="button" onClick={() => save.mutate(true)}>
            Confirm separate patient
          </button>
        )}
      </fieldset>
    </form>
  );
}

export function PatientDetails({ patient }: { patient: Patient }) {
  const [editing, setEditing] = useState<Patient | null>(null);
  return (
    <section className="card">
      <div className="card-head">
        <h2>Registration</h2>
        <button type="button" className="small" onClick={() => setEditing(editing ? null : patient)}>
          {editing ? "Cancel" : "Edit details"}
        </button>
      </div>
      {editing ? (
        <Registration patient={editing} onSaved={() => setEditing(null)} />
      ) : (
        <p>
          MRN {patient.mrn} · {patient.phone || "No phone"} · {patient.email || "No email"}
        </p>
      )}
    </section>
  );
}
