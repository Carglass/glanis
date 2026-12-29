import type { Appointment, AppointmentStatus, EncounterStatus, Patient, Provider } from "@glanis/api-contract";
import type { ClinicianId, Subject } from "@glanis/domain";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { call } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { patientMatcher } from "../workspace/patientSearch";
import { CURRENT_PATIENTS_STALE_MS, patientsKey, usePatients } from "../workspace/queries";
import { Registration } from "../workspace/Registration";
import { confirmDiscard, useTypedGuard } from "../workspace/useTypedGuard";
import { ADMIN_HINT, blocksOn, bookingReadiness, emptySlotsMessage } from "./booking-help";
import { ErrorLine, Field } from "./form";
import {
  useAppointments,
  useCheckInCode,
  useDeskAppointmentTypes,
  useDeskProviders,
  useDeskScheduleTemplates,
  useDeskSettings,
  useHistory,
  useInvalidateAppointments,
  useSlots,
} from "./queries";
import { addDays, dateTimeLabel, dayLabel, dayOf, dayRange, minuteOf, timeLabel, weekStart } from "./time";
import "./scheduling.css";

const DESK_ROLES = ["receptionist", "physician"];
const CALENDAR_ROLES = ["receptionist", "physician", "nurse"];
const PX_PER_MINUTE = 1.2;

const STATUS_LABEL: Record<AppointmentStatus, string> = {
  scheduled: "Scheduled",
  checked_in: "Checked in",
  cancelled: "Cancelled",
  no_show: "No-show",
};

/** The desk needs to know where a checked-in patient is, not only that they came. */
const VISIT_LABEL: Record<EncounterStatus, string> = {
  arrived: "Checked in",
  roomed: "In a room",
  in_progress: "Visit started",
  signed: "Visit finished",
  cancelled: "Visit cancelled",
};
const progressOf = (a: Appointment) =>
  a.status === "checked_in" && a.visit ? VISIT_LABEL[a.visit.status] : STATUS_LABEL[a.status];

type Panel = { kind: "appointment"; id: string } | { kind: "book" } | { kind: "walk-in" } | { kind: "register" } | null;

// In the panels below, what a save does to the page is given to `mutate`, which skips it once its form
// is gone: a slow save must not replace, or stop guarding, what someone started next.

/** The front desk's day: provider columns for one day, or one provider's week. */
export function DeskCalendar({
  appointment,
  appointmentDay,
}: {
  /** The appointment to open, from today's list. */
  appointment?: string | undefined;
  /** Its day. */
  appointmentDay?: string | undefined;
}) {
  const navigate = useNavigate();
  const { session } = useSignedIn();
  const role = session.clinician.role;
  const settings = useDeskSettings();
  const providers = useDeskProviders();
  const types = useDeskAppointmentTypes();
  const templates = useDeskScheduleTemplates();
  const timeZone = settings.data?.timeZone ?? "UTC";
  const [day, setDay] = useState<string | null>(null);
  const [view, setView] = useState<"day" | "provider">("day");
  const [providerId, setProviderId] = useState<ClinicianId | "">("");
  const [panel, showPanel] = useState<Panel>(null);
  // Opening the same appointment again from today's list starts its form afresh.
  const [opened, setOpened] = useState(0);
  // A half-typed booking or registration lives only in its form: ask before anything replaces it.
  const { typed, mayLeave } = useTypedGuard();
  const setPanel = (next: Panel) => {
    typed.current = false;
    showPanel(next);
  };
  const askPanel = (next: Panel) => {
    if (next && panel?.kind === next.kind && (next.kind !== "appointment" || next.id === selected?.id)) return;
    if (mayLeave()) setPanel(next);
  };
  // Another day or view can take the open appointment, and a reason typed for it, off the page.
  const look = (change: () => void) => {
    if (panel?.kind === "appointment" && typed.current) {
      if (!mayLeave()) return;
      setPanel(null);
    }
    change();
  };
  // The blocker has already asked about unsaved entries when this changes. Then drop it from the
  // address, so choosing the same patient again opens them again.
  useEffect(() => {
    if (!appointment) return;
    typed.current = false;
    // `null` keeps following today past midnight. Which day is today depends on the clinic's time zone.
    const isToday = settings.data && appointmentDay === dayOf(Date.now(), timeZone);
    setDay(isToday ? null : (appointmentDay ?? null));
    setView("day");
    showPanel({ kind: "appointment", id: appointment });
    setOpened((n) => n + 1);
    void navigate({ to: "/schedule", search: {}, replace: true });
  }, [appointment, appointmentDay, navigate, settings.data, timeZone, typed]);
  const [showClosed, setShowClosed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const today = dayOf(now, timeZone);
  useEffect(() => {
    const tomorrow = Date.parse(dayRange(today, 1, timeZone).to);
    const timer = setTimeout(
      () => {
        // An open appointment, and a reason being typed for it, would leave the page with its day.
        if (panel?.kind === "appointment") setDay((shown) => shown ?? today);
        setNow(Date.now());
      },
      Math.max(1, tomorrow - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [today, timeZone, panel]);
  const shownDay = day ?? today;
  const provider = providerId || providers.data?.[0]?.id || "";
  const firstDay = view === "day" ? shownDay : weekStart(shownDay);
  const days = view === "day" ? 1 : 7;
  const range = settings.data ? dayRange(firstDay, days, timeZone) : null;
  const appointments = useAppointments(range, view === "provider" ? provider : undefined);
  const showAppointment = (a: Appointment) => {
    setDay(dayOf(Date.parse(a.start), timeZone));
    setProviderId(a.clinicianId);
    setPanel({ kind: "appointment", id: a.id });
  };
  const canEdit = DESK_ROLES.includes(role);
  const code = useCheckInCode(canEdit, today);
  const selected = panel?.kind === "appointment" ? appointments.data?.find((a) => a.id === panel.id) : undefined;
  // On a narrow screen the panel sits below the calendar: bring what was just opened into view, once
  // the address has settled (the router scrolls to the top after each change of it).
  const panelRef = useRef<HTMLElement>(null);
  const reveal = useRef(false);
  useEffect(() => {
    reveal.current = true;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per opening, not when the day changes under it
  }, [panel, opened]);
  const filled = panel !== null && (panel.kind !== "appointment" || selected !== undefined);
  useEffect(() => {
    if (appointment || !filled || !reveal.current) return;
    const frame = requestAnimationFrame(() => {
      reveal.current = false;
      panelRef.current?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each opening, once its content is there
  }, [panel, opened, filled, appointment]);

  if (!CALENDAR_ROLES.includes(role)) return <p>The calendar is available to the front desk and the care team.</p>;
  const error = settings.error ?? providers.error ?? appointments.error;

  const list = (appointments.data ?? []).filter(
    (a) => showClosed || a.status === "scheduled" || a.status === "checked_in",
  );
  const displayed = new Map((providers.data ?? []).map((p) => [p.id, p.displayName]));
  for (const a of list) if (!displayed.has(a.clinicianId)) displayed.set(a.clinicianId, a.clinicianName);
  const columns: { key: string; title: string; items: readonly Appointment[] }[] =
    view === "day"
      ? [...displayed].map(([key, title]) => ({
          key,
          title,
          items: list.filter((a) => a.clinicianId === key),
        }))
      : Array.from({ length: 7 }, (_, i) => {
          const d = addDays(firstDay, i);
          return {
            key: d,
            title: dayLabel(d),
            items: list.filter((a) => dayOf(Date.parse(a.start), timeZone) === d),
          };
        });
  // Bookable hours shaded per column: a provider's blocks on the day, or the week view provider's.
  const blocksFor = (key: string) =>
    view === "day" ? blocksOn(templates.data ?? [], key, shownDay) : blocksOn(templates.data ?? [], provider, key);
  const shownBlocks = columns.flatMap((c) => blocksFor(c.key));
  const minutes = list.map((a) => minuteOf(Date.parse(a.start), timeZone));
  const startHour = Math.min(
    7,
    ...minutes.map((m) => Math.floor(m / 60)),
    ...shownBlocks.map((b) => Math.floor(b.startMinute / 60)),
  );
  const endHour = Math.max(
    19,
    ...list.map((a) => Math.ceil(minuteOf(Date.parse(a.end), timeZone) / 60)),
    ...shownBlocks.map((b) => Math.ceil(b.endMinute / 60)),
  );
  const readiness =
    types.data && providers.data && templates.data
      ? bookingReadiness({ types: types.data, providers: providers.data, templates: templates.data })
      : null;
  const notReady = readiness ? `Booking is not set up: ${readiness.missing.join(", ")}. ${ADMIN_HINT}` : "";
  const counts = countByStatus(appointments.data ?? []);

  return (
    <div className="sched">
      <header className="sched-toolbar">
        <h1>Schedule</h1>
        <fieldset className="bare sched-nav" aria-label="Day">
          <button
            type="button"
            className="small"
            onClick={() => look(() => setDay(addDays(shownDay, view === "day" ? -1 : -7)))}
          >
            ←
          </button>
          <button
            type="button"
            className="small"
            onClick={() => look(() => setDay(null))}
            disabled={shownDay === today}
          >
            Today
          </button>
          <button
            type="button"
            className="small"
            onClick={() => look(() => setDay(addDays(shownDay, view === "day" ? 1 : 7)))}
          >
            →
          </button>
          <input
            type="date"
            aria-label="Go to date"
            value={shownDay}
            onChange={(e) => {
              const next = e.target.value;
              if (next) look(() => setDay(next));
            }}
          />
        </fieldset>
        <fieldset className="bare sched-nav" aria-label="View">
          <button
            type="button"
            className="small"
            aria-pressed={view === "day"}
            onClick={() => view !== "day" && look(() => setView("day"))}
          >
            Day
          </button>
          <button
            type="button"
            className="small"
            aria-pressed={view === "provider"}
            onClick={() => view !== "provider" && look(() => setView("provider"))}
          >
            Provider week
          </button>
          {view === "provider" && (
            <select
              aria-label="Provider"
              value={provider}
              onChange={(e) => {
                const next = e.target.value as ClinicianId;
                look(() => setProviderId(next));
              }}
            >
              {providers.data?.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.displayName}
                </option>
              ))}
            </select>
          )}
        </fieldset>
        <div className="grow" />
        {code.data && code.data.date === today && (
          <span className="sched-code" title={`Patient App check-in code for ${code.data.date}`}>
            Check-in code <strong>{code.data.code}</strong>
            {!code.data.required && <span className="muted"> (optional)</span>}
          </span>
        )}
        {role === "receptionist" && (
          <button type="button" onClick={() => askPanel({ kind: "register" })}>
            Register
          </button>
        )}
        {canEdit && (
          <>
            <button
              type="button"
              disabled={readiness?.canWalkIn === false}
              title={readiness?.canWalkIn === false ? notReady : undefined}
              onClick={() => askPanel({ kind: "walk-in" })}
            >
              Walk-in
            </button>
            <button
              type="button"
              className="primary"
              disabled={readiness?.canBook === false}
              title={readiness?.canBook === false ? notReady : undefined}
              onClick={() => askPanel({ kind: "book" })}
            >
              Book
            </button>
          </>
        )}
      </header>
      <div className="muted sched-summary">
        {view === "day" ? dayLabel(shownDay) : `Week of ${dayLabel(firstDay)}`} · {timeZone} · {counts.scheduled}{" "}
        scheduled · {counts.checked_in} checked in · {counts.no_show} no-show · {counts.cancelled} cancelled
        <label className="sched-toggle">
          <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} /> Show
          cancelled &amp; no-shows
        </label>
      </div>
      <ErrorLine error={error} />
      {readiness && readiness.missing.length > 0 && (
        <p role="status" className="notice sched-setup">
          {notReady}
        </p>
      )}
      <div className="sched-body">
        <div className="sched-grid" style={{ ["--cols" as string]: Math.max(columns.length, 1) }}>
          <div className="sched-corner" />
          {columns.map((c) => (
            <div key={c.key} className="sched-colhead">
              {c.title}
              {templates.data && blocksFor(c.key).length === 0 && (
                <span className="sched-colnote">No bookable hours</span>
              )}
            </div>
          ))}
          <div className="sched-hours" style={{ height: (endHour - startHour) * 60 * PX_PER_MINUTE }}>
            {Array.from({ length: endHour - startHour }, (_, i) => startHour + i).map((hour) => (
              <span key={hour} style={{ top: (hour - startHour) * 60 * PX_PER_MINUTE }}>
                {String(hour).padStart(2, "0")}:00
              </span>
            ))}
          </div>
          {columns.map((c) => (
            <div key={c.key} className="sched-col" style={{ height: (endHour - startHour) * 60 * PX_PER_MINUTE }}>
              {blocksFor(c.key).map((b) => (
                <div
                  key={b.startMinute}
                  className="sched-block"
                  aria-hidden
                  style={{
                    top: (b.startMinute - startHour * 60) * PX_PER_MINUTE,
                    height: (b.endMinute - b.startMinute) * PX_PER_MINUTE,
                  }}
                />
              ))}
              {c.items.map((a) => {
                const top = (minuteOf(Date.parse(a.start), timeZone) - startHour * 60) * PX_PER_MINUTE;
                const height = Math.max(((Date.parse(a.end) - Date.parse(a.start)) / 60_000) * PX_PER_MINUTE, 22);
                return (
                  <button
                    type="button"
                    key={a.id}
                    className={`sched-appt status-${a.status}${selected?.id === a.id ? " selected" : ""}`}
                    style={{ top, height }}
                    onClick={() => askPanel({ kind: "appointment", id: a.id })}
                    title={`${a.patientName} · ${a.appointmentTypeName} · ${progressOf(a)}`}
                  >
                    <span className="sched-appt-time">{timeLabel(a.start, timeZone)}</span>{" "}
                    <strong>{a.patientName}</strong>
                    <span className="sched-appt-meta">
                      {a.appointmentTypeName}
                      {a.walkIn ? " · walk-in" : ""}
                      {" · "}
                      {progressOf(a)}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
          {columns.length === 0 && !providers.isPending && (
            <p className="muted sched-empty">No providers yet. A practice administrator adds provider schedules.</p>
          )}
        </div>
        {panel && (
          <aside
            ref={panelRef}
            className="sched-panel card"
            aria-label="Details"
            onInput={() => {
              typed.current = true;
            }}
          >
            <button type="button" className="small sched-close" onClick={() => askPanel(null)} aria-label="Close">
              ×
            </button>
            {panel.kind === "appointment" && selected && (
              <AppointmentPanel
                key={`${selected.id}:${selected.revision}:${opened}`}
                a={selected}
                timeZone={timeZone}
                canEdit={canEdit}
                today={today}
                onMove={showAppointment}
                onDone={() => {
                  typed.current = false;
                }}
              />
            )}
            {panel.kind === "appointment" && !selected && <p className="muted">This appointment is not in view.</p>}
            {panel.kind === "book" && (
              <BookingPanel
                providers={providers.data ?? []}
                timeZone={timeZone}
                // ISO day strings compare lexically; Math.max would coerce them to NaN.
                day={shownDay < today ? today : shownDay}
                defaultProvider={view === "provider" ? provider : ""}
                onDone={showAppointment}
              />
            )}
            {panel.kind === "register" && (
              <div className="stack">
                <h2>Register patient</h2>
                <Registration
                  onSaved={(p) => {
                    typed.current = false;
                    void navigate({ to: "/patients/$subject", params: { subject: p.subject } });
                  }}
                />
              </div>
            )}
            {panel.kind === "walk-in" && <WalkInPanel providers={providers.data ?? []} onDone={showAppointment} />}
          </aside>
        )}
      </div>
    </div>
  );
}

const countByStatus = (list: readonly Appointment[]) => {
  const out: Record<AppointmentStatus, number> = { scheduled: 0, checked_in: 0, cancelled: 0, no_show: 0 };
  for (const a of list) out[a.status]++;
  return out;
};

const changeKey = (appointmentId: string) => ["change-appointment", appointmentId];

function AppointmentPanel({
  a,
  timeZone,
  canEdit,
  today,
  onMove,
  onDone,
}: {
  onMove: (a: Appointment) => void;
  /** An action was saved: nothing typed here is pending any more. */
  onDone: () => void;
  a: Appointment;
  timeZone: string;
  canEdit: boolean;
  today: string;
}) {
  const invalidate = useInvalidateAppointments();
  const { session, workspace } = useSignedIn();
  const { date, t } = useI18n();
  const clinical = session.clinician.role !== "receptionist";
  const history = useHistory(a.id);
  const [mode, setMode] = useState<"check-in" | "cancel" | "reschedule">("check-in");
  const [reason, setReason] = useState("");
  const [cancelReason, setCancelReason] = useState("");
  const done = () => {
    setMode("check-in");
    onDone();
  };
  // Every change of this appointment, the reschedule form's included.
  const busy = useIsMutating({ mutationKey: changeKey(a.id) }) > 0;
  const checkIn = useMutation({
    mutationKey: changeKey(a.id),
    mutationFn: () =>
      call((api) =>
        api.scheduling.checkIn({
          params: { appointmentId: a.id },
          payload: { expectedRevision: a.revision, ...(reason.trim() ? { reasonForVisit: reason.trim() } : {}) },
        }),
      ),
    onSuccess: () => void invalidate(),
  });
  const visit = checkIn.data?.encounterId ?? a.encounterId;
  const cancel = useMutation({
    mutationKey: changeKey(a.id),
    mutationFn: () =>
      call((api) =>
        api.scheduling.cancel({
          params: { appointmentId: a.id },
          payload: { reason: cancelReason.trim(), expectedRevision: a.revision },
        }),
      ),
    onSuccess: () => void invalidate(),
  });
  const noShow = useMutation({
    mutationKey: changeKey(a.id),
    mutationFn: () =>
      call((api) =>
        api.scheduling.markNoShow({ params: { appointmentId: a.id }, payload: { expectedRevision: a.revision } }),
      ),
    onSuccess: () => void invalidate(),
  });
  const isToday = dayOf(Date.parse(a.start), timeZone) === today;
  const started = Date.parse(a.start) <= Date.now();
  const open = a.status === "scheduled";

  return (
    <fieldset className="bare stack" disabled={busy}>
      <div>
        <h2>{a.patientName}</h2>
        <p>
          Born {date(a.birthDate)} · MRN {a.mrn}
        </p>
        <p className="muted">
          {dateTimeLabel(a.start, timeZone)}–{timeLabel(a.end, timeZone)} · {a.clinicianName}
        </p>
        <p>
          {a.appointmentTypeName}
          {a.walkIn && " · walk-in"} · booked by {a.bookedBy === "patient" ? "the patient (app)" : "staff"}
        </p>
        <p className={`sched-status status-${a.status}`}>{progressOf(a)}</p>
        {a.visit?.misfiled && <p>Visit {t("today.misfiled")}</p>}
        {a.reasonForVisit && <p>Reason for visit: {a.reasonForVisit}</p>}
        {a.cancelReason && <p className="muted">Cancelled: {a.cancelReason}</p>}
        {a.checkedInAt && (
          <p className="muted">
            Checked in {timeLabel(a.checkedInAt, timeZone)} via{" "}
            {a.checkInSource === "patient-app" ? "Patient App" : "front desk"}
          </p>
        )}
        <div className="clinic-links">
          <Link to="/patients/$subject" params={{ subject: a.subject }} search={workspace.tabView(a.subject)}>
            {clinical ? "Open chart" : "Registration & app link"}
          </Link>
          {visit && clinical && !a.visit?.misfiled && (
            <Link to="/encounters/$encounterId" params={{ encounterId: visit }}>
              Open visit
            </Link>
          )}
        </div>
      </div>

      {canEdit && open && isToday && mode === "check-in" && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            checkIn.mutate(undefined, { onSuccess: done });
          }}
        >
          <Field label="Reason for visit (optional)">
            <input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <p className="muted small-text">
            Check-in opens the visit's encounter and lets the care team room the patient.
          </p>
          <button type="submit" className="primary" disabled={checkIn.isPending}>
            Check in
          </button>
          <ErrorLine error={checkIn.error} />
        </form>
      )}
      {canEdit && open && (
        <div className="row-actions">
          {!isToday && <p className="muted small-text">Check-in is only possible on the day of the appointment.</p>}
          {isToday && mode !== "check-in" && (
            <button type="button" onClick={() => setMode("check-in")}>
              Back to check-in
            </button>
          )}
          <button type="button" onClick={() => setMode("reschedule")}>
            Reschedule
          </button>
          <button type="button" onClick={() => setMode("cancel")}>
            Cancel
          </button>
          <button
            type="button"
            disabled={!started || noShow.isPending}
            title={started ? undefined : "Available once the appointment starts"}
            onClick={() => noShow.mutate(undefined, { onSuccess: done })}
          >
            No-show
          </button>
        </div>
      )}
      <ErrorLine error={noShow.error} />

      {mode === "cancel" && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            cancel.mutate(undefined, { onSuccess: done });
          }}
        >
          <Field label="Reason">
            <input value={cancelReason} required maxLength={500} onChange={(e) => setCancelReason(e.target.value)} />
          </Field>
          <button type="submit" disabled={cancel.isPending || !cancelReason.trim()}>
            Cancel appointment
          </button>
          <ErrorLine error={cancel.error} />
        </form>
      )}
      {mode === "reschedule" && (
        <ReschedulePanel
          a={a}
          timeZone={timeZone}
          onDone={(a) => {
            done();
            onMove(a);
          }}
        />
      )}

      <details>
        <summary>Status history</summary>
        <ErrorLine error={history.error} />
        <ol className="sched-history">
          {history.data?.map((e) => (
            <li key={e.seq}>
              <strong>{e.action.replace("_", "-")}</strong> · {dateTimeLabel(e.at, timeZone)} · {e.actor.displayName}
              {e.actor.kind === "patient" && " (Patient App)"}
              {e.previousStart && (
                <span className="muted">
                  {" "}
                  — from {dateTimeLabel(e.previousStart, timeZone)} to {dateTimeLabel(e.start, timeZone)}
                </span>
              )}
              {e.reason && <span className="muted"> — {e.reason}</span>}
            </li>
          ))}
        </ol>
      </details>
    </fieldset>
  );
}

function SlotPicker({
  movingId,
  appointmentTypeId,
  clinicianId,
  day,
  timeZone,
  value,
  onChange,
  onDay,
}: {
  appointmentTypeId: string;
  movingId?: string;
  clinicianId: ClinicianId | "";
  day: string;
  timeZone: string;
  value: ChosenSlot | null;
  onChange: (v: ChosenSlot) => void;
  /** Moves the picker to another day (the next open time). */
  onDay: (day: string) => void;
}) {
  const providers = useDeskProviders();
  const slots = useSlots(
    appointmentTypeId
      ? {
          ...dayRange(day, 1, timeZone),
          appointmentTypeId,
          ...(movingId ? { movingId } : {}),
          ...(clinicianId ? { clinicianId } : {}),
        }
      : null,
  );
  if (!appointmentTypeId) return <p className="muted">Choose an appointment type to see open times.</p>;
  if (slots.isPending) return <p className="muted">Loading open times…</p>;
  if (slots.error) return <ErrorLine error={slots.error} />;
  if (!slots.data.slots.length) {
    const next = slots.data.nextAvailable;
    const providerName = clinicianId ? providers.data?.find((p) => p.id === clinicianId)?.displayName : undefined;
    return (
      <div className="sched-help" role="status">
        <p className="muted">{emptySlotsMessage(slots.data.empty, { dayLabel: dayLabel(day), providerName })}</p>
        {next && (
          <button type="button" className="small" onClick={() => onDay(dayOf(Date.parse(next.start), timeZone))}>
            Next open: {dateTimeLabel(next.start, timeZone)}
            {clinicianId ? "" : ` · ${next.clinicianName}`}
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="sched-slots" role="listbox" aria-label="Open times">
      {slots.data.slots.map((s) => {
        const chosen = value?.start === s.start && value.clinicianId === s.clinicianId;
        return (
          <button
            type="button"
            role="option"
            aria-selected={chosen}
            key={`${s.clinicianId}@${s.start}`}
            className={chosen ? "chip active" : "chip"}
            onClick={() => onChange({ start: s.start, clinicianId: s.clinicianId })}
          >
            {timeLabel(s.start, timeZone)}
            {clinicianId ? "" : ` · ${s.clinicianName}`}
          </button>
        );
      })}
    </div>
  );
}

interface ChosenSlot {
  readonly start: string;
  readonly clinicianId: ClinicianId;
}

/** Most registrations the picker lists at once; a search narrows the rest. */
const PICKER_LIMIT = 50;

export function PatientPicker({ value, onChange }: { value: Subject | ""; onChange: (s: Subject | "") => void }) {
  const { session } = useSignedIn();
  const patients = usePatients(CURRENT_PATIENTS_STALE_MS);
  const [filter, setFilter] = useState("");
  const qc = useQueryClient();
  const [registering, setRegistering] = useState(false);
  // The patient just registered here: selectable even if the clinic's list has not loaded.
  const [registered, setRegistered] = useState<Patient | null>(null);
  // Each registration attempt gets a token: a save that lands after "Back to search" is ignored.
  const attempt = useRef(0);
  const typed = useRef(false);
  const startRegistering = () => {
    attempt.current++;
    typed.current = false;
    // Nothing stays selected behind the form, so Book or walk-in cannot act on another patient.
    onChange("");
    setRegistering(true);
  };
  const stopRegistering = () => {
    if (typed.current && !confirmDiscard()) return;
    attempt.current++;
    setRegistering(false);
  };
  const clinic = session.clinician.organization.name;
  const all = patients.data?.patients ?? [];
  const matches = useMemo(
    () => (patients.data?.patients ?? []).filter(patientMatcher(filter)),
    [patients.data, filter],
  );
  const shown = matches.slice(0, PICKER_LIMIT);
  const query = filter.trim();
  if (registering) {
    // A query that reads as a name seeds the registration; an MRN, date or phone does not.
    const name = /\d|@/.test(query) ? "" : query;
    return (
      <section
        className="stack"
        aria-label="Register new patient"
        onInput={() => {
          typed.current = true;
        }}
      >
        <div className="card-head">
          <strong>Register at {clinic}</strong>
          <button type="button" className="small" onClick={stopRegistering}>
            Back to search
          </button>
        </div>
        <Registration
          initialName={name}
          onSaved={((token) => (p: Patient) => {
            if (attempt.current !== token) return;
            // Keep the new patient selectable even before (or without) the list refresh.
            qc.setQueryData<{ readonly patients: readonly Patient[] }>(patientsKey, (list) =>
              list && !list.patients.some((x) => x.subject === p.subject)
                ? { ...list, patients: [...list.patients, p] }
                : list,
            );
            setRegistered(p);
            setRegistering(false);
            setFilter("");
            onChange(p.subject);
          })(attempt.current)}
        />
      </section>
    );
  }
  const selected = all.find((p) => p.subject === value) ?? (registered?.subject === value ? registered : undefined);
  const empty = patients.isSuccess && (all.length === 0 || (query !== "" && matches.length === 0));
  return (
    <div className="stack">
      <Field label="Find patient">
        <input
          value={filter}
          placeholder="Name, date of birth, MRN, phone or email"
          onChange={(e) => setFilter(e.target.value)}
        />
      </Field>
      <Field label="Patient">
        <select required value={value} onChange={(e) => onChange(e.target.value as Subject | "")}>
          <option value="">Select…</option>
          {/* Keep a just-registered or already chosen patient selectable whatever the search. */}
          {selected && !shown.some((p) => p.subject === selected.subject) && <PatientOption p={selected} />}
          {shown.map((p) => (
            <PatientOption key={p.subject} p={p} />
          ))}
        </select>
      </Field>
      {matches.length > PICKER_LIMIT && (
        <p className="muted small-text">
          Showing {PICKER_LIMIT} of {matches.length}. Narrow the search to find someone else.
        </p>
      )}
      {empty && (
        <div className="sched-help" role="status">
          <p className="muted">
            {all.length === 0
              ? `No patients are registered at ${clinic} yet.`
              : `No one registered at ${clinic} matches “${query}”.`}{" "}
            Patients register separately at each clinic. If this person has been seen elsewhere, register them here;
            they can then link their Glanis app and choose what history to share.
          </p>
        </div>
      )}
      <button type="button" className="small" onClick={startRegistering}>
        Register new patient
      </button>
      <ErrorLine error={patients.error} />
    </div>
  );
}

function PatientOption({ p }: { p: { subject: string; displayName: string; birthDate: string; mrn: string } }) {
  return (
    <option value={p.subject}>
      {p.displayName} · {p.birthDate} · MRN {p.mrn}
    </option>
  );
}

function TypeSelect({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const types = useDeskAppointmentTypes();
  if (types.data && !types.data.some((t) => t.active)) {
    return (
      <p role="status" className="notice">
        No appointment types are set up for this clinic yet. {ADMIN_HINT}
      </p>
    );
  }
  return (
    <Field label="Appointment type">
      <select required value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Select…</option>
        {types.data
          ?.filter((t) => t.active)
          .map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} ({t.durationMinutes} min)
            </option>
          ))}
      </select>
    </Field>
  );
}

function ProviderSelect({
  providers,
  value,
  onChange,
  anyLabel,
}: {
  providers: readonly Provider[];
  value: ClinicianId | "";
  onChange: (id: ClinicianId | "") => void;
  anyLabel?: string;
}) {
  return (
    <Field label="Provider">
      <select required={!anyLabel} value={value} onChange={(e) => onChange(e.target.value as ClinicianId | "")}>
        <option value="">{anyLabel ?? "Select…"}</option>
        {providers.map((p) => (
          <option key={p.id} value={p.id}>
            {p.displayName}
          </option>
        ))}
      </select>
    </Field>
  );
}

function BookingPanel({
  providers,
  timeZone,
  day: initialDay,
  defaultProvider,
  onDone,
}: {
  providers: readonly Provider[];
  timeZone: string;
  day: string;
  defaultProvider: ClinicianId | "";
  onDone: (a: Appointment) => void;
}) {
  const invalidate = useInvalidateAppointments();
  const [subject, setSubject] = useState<Subject | "">("");
  const [typeId, setTypeId] = useState("");
  const [clinicianId, setClinicianId] = useState(defaultProvider);
  const [day, setDay] = useState(initialDay);
  const [slot, setSlot] = useState<ChosenSlot | null>(null);
  const [reason, setReason] = useState("");
  const book = useMutation({
    mutationFn: (slot: ChosenSlot) =>
      call((api) =>
        api.scheduling.book({
          payload: {
            subject: subject as Subject,
            appointmentTypeId: typeId,
            clinicianId: slot.clinicianId,
            start: slot.start,
            ...(reason.trim() ? { reasonForVisit: reason.trim() } : {}),
          },
        }),
      ),
    onSuccess: () => void invalidate(),
  });
  return (
    // The patient picker sits outside the form: it can open its own registration form. Nothing can be
    // entered while a save is pending: its result replaces this panel.
    <div className="stack">
      <h2>Book appointment</h2>
      <fieldset className="bare stack" disabled={book.isPending}>
        <PatientPicker value={subject} onChange={setSubject} />
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (slot && subject) book.mutate(slot, { onSuccess: (a) => onDone(a) });
          }}
        >
          <TypeSelect
            value={typeId}
            onChange={(id) => {
              setTypeId(id);
              setSlot(null);
            }}
          />
          <ProviderSelect
            providers={providers}
            value={clinicianId}
            anyLabel="Any provider"
            onChange={(id) => {
              setClinicianId(id);
              setSlot(null);
            }}
          />
          <Field label="Day">
            <input
              type="date"
              value={day}
              onChange={(e) => {
                if (!e.target.value) return;
                setDay(e.target.value);
                setSlot(null);
              }}
            />
          </Field>
          <SlotPicker
            appointmentTypeId={typeId}
            clinicianId={clinicianId}
            day={day}
            timeZone={timeZone}
            value={slot}
            onChange={setSlot}
            onDay={(d) => {
              setDay(d);
              setSlot(null);
            }}
          />
          <Field label="Reason for visit (optional)">
            <input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <button type="submit" className="primary" disabled={!slot || !subject || book.isPending}>
            Book
          </button>
          <ErrorLine error={book.error} />
        </form>
      </fieldset>
    </div>
  );
}

function ReschedulePanel({
  a,
  timeZone,
  onDone,
}: {
  a: Appointment;
  timeZone: string;
  onDone: (a: Appointment) => void;
}) {
  const invalidate = useInvalidateAppointments();
  const providers = useDeskProviders();
  const [day, setDay] = useState(dayOf(Date.parse(a.start), timeZone));
  const [clinicianId, setClinicianId] = useState<ClinicianId | "">(a.clinicianId);
  const [slot, setSlot] = useState<ChosenSlot | null>(null);
  const move = useMutation({
    mutationKey: changeKey(a.id),
    mutationFn: (slot: ChosenSlot) =>
      call((api) =>
        api.scheduling.reschedule({
          params: { appointmentId: a.id },
          payload: {
            start: slot.start,
            expectedRevision: a.revision,
            ...(slot.clinicianId !== a.clinicianId ? { clinicianId: slot.clinicianId } : {}),
          },
        }),
      ),
    onSuccess: () => void invalidate(),
  });
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (slot) move.mutate(slot, { onSuccess: (a) => onDone(a) });
      }}
    >
      <ProviderSelect
        providers={providers.data ?? []}
        value={clinicianId}
        onChange={(id) => {
          setClinicianId(id);
          setSlot(null);
        }}
      />
      <Field label="Day">
        <input
          type="date"
          value={day}
          onChange={(e) => {
            if (!e.target.value) return;
            setDay(e.target.value);
            setSlot(null);
          }}
        />
      </Field>
      <SlotPicker
        movingId={a.id}
        appointmentTypeId={a.appointmentTypeId}
        clinicianId={clinicianId}
        day={day}
        timeZone={timeZone}
        value={slot}
        onChange={setSlot}
        onDay={(d) => {
          setDay(d);
          setSlot(null);
        }}
      />
      <button type="submit" className="primary" disabled={!slot || move.isPending}>
        Move appointment
      </button>
      <ErrorLine error={move.error} />
    </form>
  );
}

function WalkInPanel({ providers, onDone }: { providers: readonly Provider[]; onDone: (a: Appointment) => void }) {
  const invalidate = useInvalidateAppointments();
  const [subject, setSubject] = useState<Subject | "">("");
  const [typeId, setTypeId] = useState("");
  const [clinicianId, setClinicianId] = useState<ClinicianId | "">("");
  const [reason, setReason] = useState("");
  const pending = useRef<{ body: string; id: string } | null>(null);
  const walkIn = useMutation({
    mutationFn: () => {
      const body = JSON.stringify([subject, typeId, clinicianId, reason.trim()]);
      if (pending.current?.body !== body) pending.current = { body, id: crypto.randomUUID() };
      const submissionId = pending.current.id;
      return call((api) =>
        api.scheduling.walkIn({
          payload: {
            submissionId,
            subject: subject as Subject,
            appointmentTypeId: typeId,
            clinicianId: clinicianId as ClinicianId,
            ...(reason.trim() ? { reasonForVisit: reason.trim() } : {}),
          },
        }),
      );
    },
    onSuccess: () => {
      pending.current = null;
      void invalidate();
    },
  });
  return (
    <div className="stack">
      <h2>Walk-in</h2>
      <p className="muted small-text">Checks the patient in now and opens the encounter.</p>
      <fieldset className="bare stack" disabled={walkIn.isPending}>
        <PatientPicker value={subject} onChange={setSubject} />
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            walkIn.mutate(undefined, { onSuccess: (r) => onDone(r.appointment) });
          }}
        >
          <TypeSelect value={typeId} onChange={setTypeId} />
          <ProviderSelect providers={providers} value={clinicianId} onChange={setClinicianId} />
          <Field label="Reason for visit (optional)">
            <input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <button type="submit" className="primary" disabled={!subject || !typeId || !clinicianId || walkIn.isPending}>
            Check in walk-in
          </button>
          <ErrorLine error={walkIn.error} />
        </form>
      </fieldset>
    </div>
  );
}
