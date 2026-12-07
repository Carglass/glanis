import { Subject } from "@glanis/domain";
import { getRouteApi } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useEffect } from "react";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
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
  const { workspace } = useSignedIn();
  useEffect(() => {
    workspace.openTab(subject);
    // Switching patient (or closing the chart) wipes the opened received content at once.
    return () => workspace.forgetOpened(subject);
  }, [workspace, subject]);
  return <PatientChart subject={subject} />;
}
