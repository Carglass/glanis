import type { Subject } from "@glanis/domain";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useSyncExternalStore } from "react";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { usePatient } from "./queries";

/** The open charts. Each tab keeps its own draft; closing one never drops unsaved edits. */
export function TabStrip() {
  const { t } = useI18n();
  const { workspace } = useSignedIn();
  useSyncExternalStore(workspace.subscribe, workspace.snapshot);
  const tabs = workspace.openTabs();
  const params = useParams({ strict: false });
  const navigate = useNavigate();
  const close = (subject: Subject) => {
    const next = workspace.closeTab(subject);
    if (subject !== params.subject) return;
    if (next) void navigate({ to: "/patients/$subject", params: { subject: next }, search: workspace.tabView(next) });
    else void navigate({ to: "/" });
  };
  return (
    <nav className="tabstrip" aria-label={t("shell.openCharts")}>
      <ul>
        {tabs.map((subject) => (
          <ChartTab
            key={subject}
            subject={subject}
            active={subject === params.subject}
            unsaved={workspace.hasUnsavedDraft(subject)}
            onClose={() => close(subject)}
          />
        ))}
      </ul>
    </nav>
  );
}

function ChartTab(props: { subject: Subject; active: boolean; unsaved: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const { workspace } = useSignedIn();
  const patient = usePatient(props.subject);
  const name = patient?.displayName ?? t("patients.placeholder", { id: props.subject.slice(0, 8) });
  return (
    <li className={props.active ? "tab active" : "tab"}>
      <Link
        to="/patients/$subject"
        params={{ subject: props.subject }}
        search={workspace.tabView(props.subject)}
        aria-current={props.active ? "page" : undefined}
      >
        {name}
        {props.unsaved && (
          <span className="dot" role="img" aria-label={t("shell.unsavedTab")} title={t("shell.unsavedTab")} />
        )}
      </Link>
      <button type="button" className="tab-close" aria-label={t("shell.closeTab", { name })} onClick={props.onClose}>
        ×
      </button>
    </li>
  );
}
