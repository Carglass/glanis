import type { Appointment, TrackerRow } from "@glanis/api-contract";
import { Link, useParams } from "@tanstack/react-router";
import { type ReactNode, useMemo, useState, useSyncExternalStore } from "react";
import { formatAge } from "../encounters/model";
import { useI18n } from "../i18n/context";
import type { MessageKey } from "../i18n/messages";
import { timeLabel } from "../scheduling/time";
import { useSignedIn } from "../session/session";
import { byStage, hasSharedName, minutesSince, type Stage, sharedNames, sinceOf } from "./today";
import { useToday } from "./useToday";

interface Group {
  readonly stage: Stage;
  readonly title: MessageKey;
  readonly items: readonly Appointment[];
  /** Starts closed: finished work stays out of the way. */
  readonly closed?: boolean;
}

/** Unfinished visits listed before the rest is left to the full page. */
const LEFT_OPEN_SHOWN = 5;

/** The signed-in person's work for today, grouped by what happens next to each patient. */
export function Today() {
  const { t, time } = useI18n();
  const { session } = useSignedIn();
  const { role, id: me } = session.clinician;
  const [everyone, setEveryone] = useState(false);
  const today = useToday();
  const { now, timeZone } = today;
  const mine = role === "physician" && !everyone;
  const appointments = useMemo(
    () => (today.appointments ?? []).filter((a) => !mine || a.clinicianId === me),
    [today.appointments, mine, me],
  );
  const stages = useMemo(() => byStage(appointments), [appointments]);
  const shared = useMemo(() => sharedNames(appointments), [appointments]);
  const unfinished = today.leftOpen.filter((r) => !mine || !r.clinician || r.clinician.clinicianId === me);

  const isLate = (a: Appointment) => Date.parse(a.start) < now;
  const groups: Group[] =
    role === "receptionist"
      ? [
          { stage: "expected", title: "today.late", items: stages.expected.filter(isLate) },
          { stage: "expected", title: "today.arriving", items: stages.expected.filter((a) => !isLate(a)) },
          { stage: "waiting", title: "today.waiting", items: stages.waiting },
          { stage: "ready", title: "today.roomed", items: stages.ready },
        ]
      : role === "nurse"
        ? [
            { stage: "waiting", title: "today.toRoom", items: stages.waiting },
            { stage: "ready", title: "today.readyForDoctor", items: stages.ready },
            { stage: "started", title: "today.started", items: stages.started },
            { stage: "expected", title: "today.expected", items: stages.expected },
            { stage: "done", title: "today.done", items: stages.done, closed: true },
          ]
        : [
            { stage: "ready", title: "today.readyForYou", items: stages.ready },
            { stage: "started", title: "today.started", items: stages.started },
            { stage: "waiting", title: "today.toRoom", items: stages.waiting },
            { stage: "expected", title: "today.expected", items: stages.expected },
            { stage: "done", title: "today.done", items: stages.done, closed: true },
          ];
  const shown = groups.filter((g) => g.items.length > 0);

  const note = (a: Appointment, stage: Stage): string => {
    if (stage === "expected" && isLate(a)) return t("today.lateBy", { count: minutesSince(a.start, now) });
    if (stage === "waiting" || stage === "ready")
      return t("today.minutes", { count: minutesSince(sinceOf(a, stage), now) });
    return timeLabel(a.start, timeZone);
  };
  const detail = (a: Appointment, stage: Stage): string =>
    [
      hasSharedName(shared, a.patientName) && t("banner.born", { date: a.birthDate }),
      stage === "waiting" && a.visit?.roomingStarted && t("today.beingRoomed"),
      !mine && a.clinicianName,
      a.visit?.misfiled && t("today.misfiled"),
    ]
      .filter(Boolean)
      .join(" · ");

  return (
    <section className="today" aria-label={t("today.heading")}>
      {role === "physician" && (
        <label className="today-scope">
          <input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} />
          {t("today.everyone")}
        </label>
      )}
      {role !== "receptionist" && (
        <p className="sr-only" role="status">
          {role === "nurse"
            ? t("today.announceWaiting", { count: stages.waiting.length })
            : t("today.announceReady", { count: stages.ready.length })}
        </p>
      )}
      {today.failed && (
        <div className="notice" role="alert">
          {today.appointments ? t("today.stale", { time: time(today.updatedAt) }) : t("today.failed")}{" "}
          <button type="button" className="small" onClick={today.retry}>
            {t("today.retry")}
          </button>
        </div>
      )}
      {!today.appointments && !today.failed && <p className="muted">{t("chart.loading")}</p>}
      {today.appointments && shown.length === 0 && <p className="muted">{t("today.none")}</p>}
      {shown.map((g) => (
        <GroupList key={g.title} title={t(g.title)} count={g.items.length} closed={g.closed ?? false}>
          {g.items.map((a) => (
            <li key={a.id}>
              <Row a={a} stage={g.stage} note={note(a, g.stage)} detail={detail(a, g.stage)} />
            </li>
          ))}
        </GroupList>
      ))}
      {role === "physician" && unfinished.length > 0 && (
        <GroupList title={t("today.toFinish")} count={unfinished.length} closed={false}>
          {unfinished.slice(0, LEFT_OPEN_SHOWN).map((r) => (
            <li key={r.id}>
              <Unfinished row={r} now={now} />
            </li>
          ))}
          {unfinished.length > LEFT_OPEN_SHOWN && (
            <li>
              <Link to="/clinic/tracker">{t("today.allOpen")}</Link>
            </li>
          )}
        </GroupList>
      )}
      {role === "nurse" && unfinished.length > 0 && (
        <Link to="/clinic/tracker" className="today-more">
          {t("today.leftOpen", { count: unfinished.length })}
        </Link>
      )}
    </section>
  );
}

function GroupList(props: { title: string; count: number; closed: boolean; children: ReactNode }) {
  const list = <ul>{props.children}</ul>;
  if (props.closed)
    return (
      <details>
        <summary>
          {props.title} <span className="count">{props.count}</span>
        </summary>
        {list}
      </details>
    );
  return (
    <div>
      <h2>
        {props.title} <span className="count">{props.count}</span>
      </h2>
      {list}
    </div>
  );
}

/** A visit opens the visit; anyone still expected (and any desk row) opens in the calendar. */
function Row({ a, stage, note, detail }: { a: Appointment; stage: Stage; note: string; detail: string }) {
  const { session } = useSignedIn();
  const { encounterId } = useParams({ strict: false });
  const content = <RowText name={a.patientName} note={note} detail={detail} encounterId={a.encounterId} />;
  if (a.visit?.misfiled) return <div className="today-row">{content}</div>;
  if (stage === "expected" || session.clinician.role === "receptionist" || !a.encounterId)
    return (
      <Link to="/schedule" search={{ appointment: a.id }} className="today-row" activeProps={{ className: "" }}>
        {content}
      </Link>
    );
  return (
    <Link
      to="/encounters/$encounterId"
      params={{ encounterId: a.encounterId }}
      className="today-row"
      aria-current={a.encounterId === encounterId ? "page" : undefined}
    >
      {content}
    </Link>
  );
}

function Unfinished({ row, now }: { row: TrackerRow; now: number }) {
  const { encounterId } = useParams({ strict: false });
  return (
    <Link
      to="/encounters/$encounterId"
      params={{ encounterId: row.id }}
      className="today-row"
      aria-current={row.id === encounterId ? "page" : undefined}
    >
      <RowText
        name={row.patientName}
        note={formatAge(minutesSince(row.arrivedAt, now) * 60)}
        detail=""
        encounterId={row.id}
      />
    </Link>
  );
}

function RowText(props: { name: string; note: string; detail: string; encounterId: string | null }) {
  const { t } = useI18n();
  const { workspace } = useSignedIn();
  useSyncExternalStore(workspace.subscribe, workspace.snapshot);
  const unsaved = props.encounterId !== null && workspace.encounters.hasUnsaved(props.encounterId);
  return (
    <>
      <span className="today-name">
        {props.name}
        {unsaved && (
          <span className="dot" role="img" aria-label={t("shell.unsavedTab")} title={t("shell.unsavedTab")} />
        )}
      </span>
      <span className="today-note">{props.note}</span>
      {props.detail && <small>{props.detail}</small>}
    </>
  );
}
