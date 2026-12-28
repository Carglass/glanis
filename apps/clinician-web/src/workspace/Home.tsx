import type { Appointment } from "@glanis/api-contract";
import { Link, Navigate } from "@tanstack/react-router";
import { useI18n } from "../i18n/context";
import type { MessageKey } from "../i18n/messages";
import { timeLabel } from "../scheduling/time";
import { useSignedIn } from "../session/session";
import { ageOf, byStage, minutesSince, type Stage, sinceOf } from "./today";
import { useToday } from "./useToday";

export function Home() {
  const { session } = useSignedIn();
  if (session.clinician.role === "admin") return <Navigate to="/practice" replace />;
  if (session.clinician.role === "receptionist") return <Navigate to="/schedule" replace />;
  return <UpNext />;
}

const LATE_MINUTES = 15;

/**
 * Who to see now, and one button to do it. The card is keyed by appointment: when the next patient
 * changes, a focused button goes away instead of quietly pointing at someone else. It names the patient without opening the visit: every
 * opening is an audited look at their chart, so it stays a decision.
 */
function UpNext() {
  const { t, time } = useI18n();
  const { session } = useSignedIn();
  const today = useToday();
  const { role, id: me } = session.clinician;
  if (!today.appointments) return <div className="empty">{today.failed ? t("today.failed") : t("today.loading")}</div>;
  const doctor = role === "physician";
  const stages = byStage(today.appointments.filter((a) => !doctor || a.clinicianId === me));
  // Whoever nobody has started on comes first. Rooming that was started may also have been interrupted.
  const toRoom = stages.waiting.find((a) => !a.visit?.roomingStarted) ?? stages.waiting[0];
  const ready = doctor ? stages.ready[0] : undefined;
  // Whoever is well past their time may not come: the next one due goes before them.
  const expected = stages.expected.find((a) => minutesSince(a.start, today.now) < LATE_MINUTES) ?? stages.expected[0];
  if (ready)
    return (
      <NextCard key={ready.id} a={ready} stage="ready" heading="home.ready" action="home.openVisit" today={today} />
    );
  if (toRoom)
    return (
      <NextCard key={toRoom.id} a={toRoom} stage="waiting" heading="home.toRoom" action="home.room" today={today} />
    );
  if (expected)
    return (
      <NextCard
        key={expected.id}
        a={expected}
        stage="expected"
        heading="home.expected"
        action={doctor ? "home.checkIn" : "home.seeSchedule"}
        today={today}
      />
    );
  return (
    <div className="empty">
      {today.failed ? t("home.emptyStale", { time: time(today.updatedAt) }) : t("home.empty")}
    </div>
  );
}

function NextCard(props: {
  a: Appointment;
  stage: Stage;
  heading: MessageKey;
  action: MessageKey;
  today: ReturnType<typeof useToday>;
}) {
  const { a, stage, today } = props;
  const { t, date } = useI18n();
  const waited = minutesSince(sinceOf(a, stage), today.now);
  const minutes = stage === "expected" ? "today.lateBy" : "home.waited";
  return (
    <section className="up-next card" aria-labelledby="up-next">
      <p className="muted">
        {t(props.heading)}
        {stage === "waiting" && a.visit?.roomingStarted && ` · ${t("today.beingRoomed")}`}
      </p>
      <h1 id="up-next">{a.patientName}</h1>
      <p>
        {t("identity.line", { date: date(a.birthDate), age: ageOf(a.birthDate), mrn: a.mrn })}
        <br />
        {a.appointmentTypeName} · {timeLabel(a.start, today.timeZone)} · {a.clinicianName}
        {(stage !== "expected" || waited > 0) && ` · ${t(minutes, { count: waited })}`}
      </p>
      {stage === "expected" || !a.encounterId ? (
        <Link to="/schedule" search={today.inCalendar(a)} className="button primary">
          {t(props.action)}
        </Link>
      ) : (
        <Link to="/encounters/$encounterId" params={{ encounterId: a.encounterId }} className="button primary">
          {t(props.action)}
        </Link>
      )}
    </section>
  );
}
