import { Link, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useI18n } from "../i18n/context";
import type { MessageKey } from "../i18n/messages";
import { preloadRoute } from "../routes";
import { useSignedIn } from "../session/session";
import { ResultsCount } from "./Results";
import { Today } from "./Today";
import { byStage } from "./today";
import { useToday } from "./useToday";

type Item = readonly [
  to:
    | "/"
    | "/results"
    | "/schedule"
    | "/patients"
    | "/practice"
    | "/practice/templates"
    | "/practice/clinical"
    | "/clinic/tracker",
  label: MessageKey,
  preload?: () => void,
];

const SCHEDULE: Item = ["/schedule", "nav.schedule", preloadRoute.deskCalendar];
const PATIENTS: Item = ["/patients", "nav.patients"];
const RESULTS: Item = ["/results", "nav.results"];
const NAV: Record<string, readonly Item[]> = {
  physician: [["/", "nav.myDay"], RESULTS, SCHEDULE, PATIENTS],
  nurse: [["/", "nav.today"], RESULTS, SCHEDULE, PATIENTS],
  receptionist: [SCHEDULE, PATIENTS],
  admin: [
    ["/practice", "nav.staff", preloadRoute.practice],
    ["/schedule", "nav.scheduling", preloadRoute.schedulingAdmin],
    ["/practice/templates", "nav.templates", preloadRoute.practice],
    ["/practice/clinical", "nav.clinical", preloadRoute.practice],
    ["/clinic/tracker", "nav.unsigned", preloadRoute.tracker],
  ],
};

/** The few places this role works in, and its patients for today. Everyone else is behind search. */
export function Sidebar({ onSignOut }: { onSignOut: () => void }) {
  const { t } = useI18n();
  const { session } = useSignedIn();
  const { role, displayName, organization } = session.clinician;
  // Only on narrow screens, where the list would push the page down; a wide one always shows it.
  const [open, setOpen] = useState(false);
  const location = useRouterState({ select: (s) => s.location.href });
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- going somewhere closes the list
  useEffect(() => setOpen(false), [location]);
  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark" aria-hidden />
        {t("app.brand")}
      </div>
      <nav className="clinic-links" aria-label="Clinic day">
        {(NAV[role] ?? []).map(([to, label, preload]) => (
          <Link
            key={to}
            to={to}
            activeOptions={{ exact: true, includeSearch: false }}
            onPointerEnter={preload}
            onFocus={preload}
          >
            {t(label)} {to === "/results" && <ResultsCount />}
          </Link>
        ))}
      </nav>
      {role !== "admin" && (
        <>
          <TodayStatus open={open} onToggle={() => setOpen(!open)} />
          <div className={open ? "today-wrap open" : "today-wrap"}>
            <Today />
          </div>
        </>
      )}
      <div className="me">
        <div>
          <strong>{displayName}</strong>
          <span>
            {role} · {organization.name}
          </span>
        </div>
        <button type="button" className="small" onClick={onSignOut}>
          {t("shell.signOut")}
        </button>
      </div>
    </aside>
  );
}

/**
 * What must be known while the list is closed on a narrow screen: how many patients wait for this
 * person, and that the list (and the home page with it) stopped updating.
 */
function TodayStatus({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { t, time } = useI18n();
  const { session } = useSignedIn();
  const { role, id: me } = session.clinician;
  const today = useToday();
  const { appointments = [] } = today;
  const count =
    role === "physician"
      ? byStage(appointments.filter((a) => a.clinicianId === me)).ready.length
      : byStage(appointments).waiting.length;
  return (
    <>
      <button type="button" className="today-toggle" aria-expanded={open} onClick={onToggle}>
        {t("today.heading")} {role !== "receptionist" && count > 0 && <span className="count">{count}</span>}
      </button>
      {role !== "receptionist" && (
        <p className="sr-only" role="status">
          {t(role === "nurse" ? "today.announceWaiting" : "today.announceReady", { count })}
        </p>
      )}
      {(today.failed || today.leftOpenFailed) && (
        <div className="notice today-failed" role="alert">
          {!today.failed
            ? t("today.leftOpenFailed")
            : today.appointments
              ? t("today.stale", { time: time(today.updatedAt) })
              : t("today.failed")}{" "}
          <button type="button" className="small" onClick={today.retry}>
            {t("today.retry")}
          </button>
        </div>
      )}
    </>
  );
}
