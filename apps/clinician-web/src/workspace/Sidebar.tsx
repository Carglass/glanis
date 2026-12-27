import { Link, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useI18n } from "../i18n/context";
import type { MessageKey } from "../i18n/messages";
import { preloadRoute } from "../routes";
import { useSignedIn } from "../session/session";
import { Today } from "./Today";

type Item = readonly [
  to: "/" | "/schedule" | "/patients" | "/practice" | "/practice/templates" | "/practice/clinical" | "/clinic/tracker",
  label: MessageKey,
  preload?: () => void,
];

const SCHEDULE: Item = ["/schedule", "nav.schedule", preloadRoute.deskCalendar];
const PATIENTS: Item = ["/patients", "nav.patients"];
const NAV: Record<string, readonly Item[]> = {
  physician: [["/", "nav.myDay"], SCHEDULE, PATIENTS],
  nurse: [["/", "nav.today"], SCHEDULE, PATIENTS],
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: going somewhere closes the list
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
            {t(label)}
          </Link>
        ))}
      </nav>
      {role !== "admin" && (
        <>
          <button type="button" className="today-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {t("today.heading")}
          </button>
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
