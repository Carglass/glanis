import { Subject } from "@glanis/domain";
import { getRouteApi } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useEffect } from "react";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { CURRENT_PATIENTS_STALE_MS, usePatients } from "../workspace/queries";
import { PatientDetails } from "../workspace/Registration";
import { LinkStatus } from "./AccessSection";
import { PatientChart } from "./PatientChart";

const route = getRouteApi("/patients/$subject");
const decodeSubject = Schema.decodeUnknownOption(Subject);

export function ChartRoute() {
  const { t } = useI18n();
  const { subject: raw } = route.useParams();
  const subject = Option.getOrUndefined(decodeSubject(raw));
  if (subject === undefined) return <div className="empty error">{t("chart.invalidSubject")}</div>;
  // Keyed by patient: nothing on screen for one patient ever carries over to the next.
  return <OpenChart key={subject} subject={subject} />;
}

function OpenChart({ subject }: { subject: Subject }) {
  const { workspace, session } = useSignedIn();
  const search = route.useSearch();
  useEffect(() => {
    workspace.openTab(subject, search);
  }, [workspace, subject, search]);
  useEffect(() => {
    // Switching patient (or closing the chart) wipes the opened received content at once.
    return () => workspace.forgetOpened(subject);
  }, [workspace, subject]);
  if (session.clinician.role === "admin") return <p>Choose a clinic view.</p>;
  if (session.clinician.role === "receptionist") return <RegistrationRoute subject={subject} />;
  return <PatientChart subject={subject} />;
}

export function RegistrationRoute({ subject }: { subject: Subject }) {
  const patients = usePatients(CURRENT_PATIENTS_STALE_MS);
  const patient = patients.data?.patients.find((p) => p.subject === subject);
  if (!patient) return <p>{patients.isPending ? "Loading…" : "Registration unavailable"}</p>;
  return (
    <div className="stack-lg">
      <header className="card-head">
        <h1>
          {patient.displayName} · {patient.birthDate}
        </h1>
        <button type="button" onClick={() => void patients.refetch()}>
          Refresh
        </button>
      </header>
      <div className="columns">
        <PatientDetails patient={patient} />
        <LinkStatus subject={subject} patient={patient} />
      </div>
    </div>
  );
}
