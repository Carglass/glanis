import type { Patient } from "@glanis/api-contract";
import { decodeIntakeCard } from "@glanis/domain";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { call, classify } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { ErrorLine } from "../scheduling/form";
import { chartKey, patientsKey } from "./queries";

interface Fields {
  displayName: string;
  birthDate: string;
  mrn: string;
  phone: string;
  email: string;
}

export function Registration({
  patient,
  initialName = "",
  onSaved,
}: {
  patient?: Patient;
  /** A new registration's name, prefilled. */
  initialName?: string;
  onSaved: (p: Patient) => void;
}) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const [fields, setFields] = useState<Fields>(() => ({
    displayName: patient?.displayName ?? initialName,
    birthDate: patient?.birthDate ?? "",
    mrn: patient?.mrn ?? "",
    phone: patient?.phone ?? "",
    email: patient?.email ?? "",
  }));
  const [card, setCard] = useState("");
  const [cardState, setCardState] = useState<"filled" | "invalid" | null>(null);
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
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: patientsKey });
      if (patient) void qc.invalidateQueries({ queryKey: chartKey(patient.subject) });
    },
  });
  // Given to `mutate`, so it is skipped once this form is gone: a slow save must not move someone
  // away from what they started next.
  const submit = (confirmDistinct: boolean) => save.mutate(confirmDistinct, { onSuccess: (p) => onSaved(p) });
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
        submit(false);
      }}
    >
      <fieldset className="bare stack" disabled={save.isPending || reload.isPending}>
        {!patient && (
          <label>
            {t("intake.label")}
            <input
              value={card}
              autoComplete="off"
              placeholder={t("intake.placeholder")}
              onChange={(e) => {
                const text = e.target.value;
                setCard(text);
                if (!text.trim()) return setCardState(null);
                const c = decodeIntakeCard(text);
                if (!c) return setCardState("invalid");
                save.reset();
                setFields({ ...fields, ...c, phone: c.phone ?? "", email: c.email ?? "" });
                setCardState("filled");
              }}
            />
            <small className={cardState === "invalid" ? "error" : "muted"}>
              {cardState === "filled"
                ? t("intake.filled")
                : cardState === "invalid"
                  ? t("intake.invalid")
                  : t("intake.hint")}
            </small>
          </label>
        )}
        {input("displayName", t("patients.fullName"), "text", true)}
        {input("birthDate", t("patients.birthDate"), "date", true)}
        {input("mrn", patient ? "MRN" : "MRN (optional)", "text", Boolean(patient))}
        {input("phone", "Phone", "tel")}
        {input("email", "Email", "email")}
        <button className="primary" type="submit">
          {patient ? "Save details" : t("patients.registerSubmit")}
        </button>
        <ErrorLine error={save.error} />
        {patient && save.error && classify(save.error).kind === "conflict" && (
          <button type="button" onClick={() => reload.mutate()}>
            Discard edits and reload registration
          </button>
        )}
        <ErrorLine error={reload.error} />
        {save.error && classify(save.error).code === "possible_duplicate" && (
          <button type="button" onClick={() => submit(true)}>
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
