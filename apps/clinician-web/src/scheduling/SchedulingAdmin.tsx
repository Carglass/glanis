import type {
  AppointmentType,
  AppointmentTypeInput,
  ScheduleTemplate,
  ScheduleTemplateInput,
  SchedulingSettings,
} from "@glanis/api-contract";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { call, classify } from "../api/runtime";
import { useSignedIn } from "../session/session";
import { bookingReadiness } from "./booking-help";
import {
  useAppointmentTypes,
  useInvalidateScheduling,
  useProviders,
  useScheduleTemplates,
  useSchedulingSettings,
} from "./queries";
import { dayOf, WEEKDAYS } from "./time";
import "./scheduling.css";

/** Practice admin: scheduling settings, provider schedule templates and appointment types. */
export function SchedulingAdmin() {
  const { session } = useSignedIn();
  if (session.clinician.role !== "admin") return <p>Administrator access required.</p>;
  return (
    <div className="stack-lg sched-admin">
      <h1>Scheduling setup</h1>
      <ReadinessCard />
      <SettingsCard />
      <TypesCard />
      <TemplatesCard />
    </div>
  );
}

/** What the front desk and the Patient App still need before they can book. */
function ReadinessCard() {
  const providers = useProviders();
  const types = useAppointmentTypes();
  const templates = useScheduleTemplates();
  if (!providers.data || !types.data || !templates.data) return null;
  const active = types.data.filter((t) => t.active);
  const withoutHours = providers.data.filter((p) => !templates.data.some((t) => t.clinicianId === p.id));
  const items: { done: boolean; text: string; optional?: boolean }[] = [
    {
      done: providers.data.length > 0,
      text:
        providers.data.length > 0
          ? `Physicians: ${providers.data.map((p) => p.displayName).join(", ")}`
          : "Add staff with the physician role (Practice)",
    },
    {
      done: active.length > 0,
      text: active.length > 0 ? `Active appointment types: ${active.length}` : "Add an active appointment type",
    },
    {
      // Booking needs hours for one physician (as the front desk's gate does); the rest is guidance.
      done: providers.data.length > withoutHours.length,
      text:
        providers.data.length === 0
          ? "Add bookable hours once a physician exists"
          : providers.data.length > withoutHours.length
            ? "Bookable hours are set up"
            : `Add bookable hours for ${withoutHours.map((p) => p.displayName).join(", ")}`,
    },
    ...(withoutHours.length > 0 && providers.data.length > withoutHours.length
      ? [
          {
            done: false,
            optional: true,
            text: `No bookable hours yet for ${withoutHours.map((p) => p.displayName).join(", ")}`,
          },
        ]
      : []),
    {
      done: active.some((t) => t.patientBookable),
      optional: true,
      text: active.some((t) => t.patientBookable)
        ? "Linked patients can book in the Patient App"
        : "Optional: offer a type for booking in the Patient App",
    },
  ];
  const ready = bookingReadiness({
    types: types.data,
    providers: providers.data,
    templates: templates.data,
  }).canBook;
  return (
    <section className="card stack" aria-label="Booking readiness">
      <h2>{ready ? "Ready for booking" : "Before the front desk can book"}</h2>
      <ul className="sched-checklist">
        {items.map((i) => (
          <li key={i.text} className={i.done ? "done" : i.optional ? "optional" : "todo"}>
            <span aria-hidden>{i.done ? "✓" : i.optional ? "○" : "✗"}</span> {i.text}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is passed in as `children`.
    <label className="sched-field">
      <span>{label}</span>
      {children}
    </label>
  );
}

function ErrorLine({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p role="alert" className="error">
      {classify(error).message}
    </p>
  );
}

const zones = (): string[] => {
  try {
    return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return [];
  }
};

function SettingsCard() {
  const settings = useSchedulingSettings();
  return (
    <section className="card stack">
      <h2>Clinic settings</h2>
      <ErrorLine error={settings.error} />
      {settings.data && <SettingsForm initial={settings.data} />}
    </section>
  );
}

function SettingsForm({ initial }: { initial: SchedulingSettings }) {
  const invalidate = useInvalidateScheduling();
  const [s, setS] = useState(initial);
  const save = useMutation({
    mutationFn: () => call((api) => api.scheduling.updateSettings({ payload: s })),
    onSuccess: () => void invalidate(),
  });
  const num = (key: keyof SchedulingSettings, label: string, min: number, max: number) => (
    <Field label={label}>
      <input
        type="number"
        min={min}
        max={max}
        value={s[key] as number}
        onChange={(e) => setS({ ...s, [key]: Number(e.target.value) })}
      />
    </Field>
  );
  return (
    <form
      className="sched-form"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <Field label="Time zone">
        <input list="sched-zones" value={s.timeZone} onChange={(e) => setS({ ...s, timeZone: e.target.value })} />
        <datalist id="sched-zones">
          {zones().map((z) => (
            <option key={z} value={z} />
          ))}
        </datalist>
      </Field>
      {num("selfCheckInOpensMinutesBefore", "App check-in opens (min before)", 0, 1440)}
      {num("selfCheckInClosesMinutesAfter", "App check-in closes (min after)", 0, 1440)}
      {num("patientCancelCutoffHours", "App cancel/reschedule cutoff (hours)", 0, 168)}
      {num("patientBookingHorizonDays", "App booking horizon (days)", 1, 365)}
      <label className="sched-check">
        <input
          type="checkbox"
          checked={s.selfCheckInRequiresCode}
          onChange={(e) => setS({ ...s, selfCheckInRequiresCode: e.target.checked })}
        />{" "}
        App check-in requires the front-desk code
      </label>
      <div>
        <button type="submit" className="primary" disabled={save.isPending}>
          Save settings
        </button>
        {save.isSuccess && <span className="muted"> Saved.</span>}
      </div>
      <ErrorLine error={save.error} />
    </form>
  );
}

const EMPTY_TYPE: AppointmentTypeInput = {
  name: "",
  durationMinutes: 15,
  patientBookable: true,
  active: true,
  noteTemplateId: null,
};

function useNoteTemplates() {
  return useQuery({
    queryKey: ["note-templates"],
    queryFn: () => call((api) => api.encounters.listTemplates()).then((r) => r.templates),
  });
}

function TypesCard() {
  const types = useAppointmentTypes();
  const [adding, setAdding] = useState(false);
  return (
    <section className="card stack">
      <div className="card-head">
        <h2>Appointment types</h2>
        <button type="button" className="small" onClick={() => setAdding(!adding)}>
          {adding ? "Close" : "Add type"}
        </button>
      </div>
      <p className="muted">
        The note template opens the visit note when a patient of this type is checked in. Patient-bookable types are
        offered in the Patient App.
      </p>
      <ErrorLine error={types.error} />
      {adding && <TypeForm initial={EMPTY_TYPE} onDone={() => setAdding(false)} />}
      {types.data?.map((t) => (
        <TypeRow key={JSON.stringify(t)} type={t} />
      ))}
      {types.data?.length === 0 && !adding && <p className="muted">No appointment types yet.</p>}
    </section>
  );
}

function TypeRow({ type }: { type: AppointmentType }) {
  const [editing, setEditing] = useState(false);
  const templates = useNoteTemplates();
  const template = templates.data?.find((t) => t.id === type.noteTemplateId);
  if (editing) return <TypeForm initial={type} id={type.id} onDone={() => setEditing(false)} />;
  return (
    <div className="sched-row">
      <strong>{type.name}</strong>
      <span>{type.durationMinutes} min</span>
      <span>{type.patientBookable ? "Patient-bookable" : "Desk only"}</span>
      <span>{type.active ? "Active" : "Inactive"}</span>
      <span className="muted">Note: {type.noteTemplateId ? (template?.name ?? type.noteTemplateId) : "default"}</span>
      <button type="button" className="small" onClick={() => setEditing(true)}>
        Edit
      </button>
    </div>
  );
}

function TypeForm({ initial, id, onDone }: { initial: AppointmentTypeInput; id?: string; onDone: () => void }) {
  const invalidate = useInvalidateScheduling();
  const templates = useNoteTemplates();
  const [t, setT] = useState<AppointmentTypeInput>({
    name: initial.name,
    durationMinutes: initial.durationMinutes,
    patientBookable: initial.patientBookable,
    active: initial.active,
    noteTemplateId: initial.noteTemplateId,
  });
  const save = useMutation({
    mutationFn: () =>
      call((api) =>
        id
          ? api.scheduling.updateAppointmentType({ params: { id }, payload: t })
          : api.scheduling.createAppointmentType({ payload: t }),
      ),
    onSuccess: () => {
      void invalidate();
      onDone();
    },
  });
  return (
    <form
      className="sched-form"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <Field label="Name">
        <input required maxLength={100} value={t.name} onChange={(e) => setT({ ...t, name: e.target.value })} />
      </Field>
      <Field label="Duration (min)">
        <input
          type="number"
          min={5}
          max={480}
          step={5}
          value={t.durationMinutes}
          onChange={(e) => setT({ ...t, durationMinutes: Number(e.target.value) })}
        />
      </Field>
      <Field label="Note template">
        <select value={t.noteTemplateId ?? ""} onChange={(e) => setT({ ...t, noteTemplateId: e.target.value || null })}>
          <option value="">Default for the visit type</option>
          {templates.data?.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name}
            </option>
          ))}
        </select>
      </Field>
      <label className="sched-check">
        <input
          type="checkbox"
          checked={t.patientBookable}
          onChange={(e) => setT({ ...t, patientBookable: e.target.checked })}
        />{" "}
        Patients may book it in the app
      </label>
      <label className="sched-check">
        <input type="checkbox" checked={t.active} onChange={(e) => setT({ ...t, active: e.target.checked })} /> Active
      </label>
      <div className="row-actions">
        <button type="submit" className="primary" disabled={save.isPending}>
          {id ? "Save" : "Add"}
        </button>
        <button type="button" onClick={onDone}>
          Cancel
        </button>
      </div>
      <ErrorLine error={save.error} />
      <ErrorLine error={templates.error} />
    </form>
  );
}

function TemplatesCard() {
  const settings = useSchedulingSettings();
  const providers = useProviders();
  const templates = useScheduleTemplates();
  const [adding, setAdding] = useState<string | null>(null);
  return (
    <section className="card stack">
      <h2>Provider schedules</h2>
      <p className="muted">
        Weekly blocks of bookable time, in the clinic's time zone. Removing a block keeps appointments already booked.
      </p>
      <ErrorLine error={providers.error ?? templates.error} />
      {providers.data?.length === 0 && (
        <p className="muted">No active physicians. Add staff with the physician role.</p>
      )}
      {providers.data?.map((p) => {
        const blocks = (templates.data ?? []).filter((t) => t.clinicianId === p.id);
        return (
          <div key={p.id} className="stack">
            <div className="card-head">
              <h3>{p.displayName}</h3>
              <button type="button" className="small" onClick={() => setAdding(adding === p.id ? null : p.id)}>
                {adding === p.id ? "Close" : "Add block"}
              </button>
            </div>
            {adding === p.id && (
              <TemplateForm
                initial={{
                  clinicianId: p.id,
                  weekday: 1,
                  startTime: "09:00",
                  endTime: "12:00",
                  slotMinutes: 15,
                  effectiveFrom: dayOf(Date.now(), settings.data?.timeZone ?? "UTC"),
                  effectiveTo: null,
                }}
                onDone={() => setAdding(null)}
              />
            )}
            {blocks.length === 0 && adding !== p.id && <p className="muted">No bookable time.</p>}
            {blocks.map((b) => (
              <TemplateRow key={JSON.stringify(b)} block={b} />
            ))}
          </div>
        );
      })}
    </section>
  );
}

function TemplateRow({ block }: { block: ScheduleTemplate }) {
  const invalidate = useInvalidateScheduling();
  const [editing, setEditing] = useState(false);
  const remove = useMutation({
    mutationFn: () => call((api) => api.scheduling.deleteScheduleTemplate({ params: { id: block.id } })),
    onSuccess: () => void invalidate(),
  });
  if (editing) {
    const { id, ...input } = block;
    return <TemplateForm initial={input} id={id} onDone={() => setEditing(false)} />;
  }
  return (
    <div className="sched-row">
      <strong>{WEEKDAYS[block.weekday - 1]}</strong>
      <span>
        {block.startTime}–{block.endTime === "00:00" ? "24:00" : block.endTime}
      </span>
      <span>{block.slotMinutes}-min slots</span>
      <span className="muted">
        from {block.effectiveFrom}
        {block.effectiveTo ? ` to ${block.effectiveTo}` : ""}
      </span>
      <button type="button" className="small" onClick={() => setEditing(true)}>
        Edit
      </button>
      <button
        type="button"
        className="small"
        disabled={remove.isPending}
        onClick={() => window.confirm("Remove this block? Booked appointments stay.") && remove.mutate()}
      >
        Remove
      </button>
      <ErrorLine error={remove.error} />
    </div>
  );
}

function TemplateForm({ initial, id, onDone }: { initial: ScheduleTemplateInput; id?: string; onDone: () => void }) {
  const invalidate = useInvalidateScheduling();
  const [b, setB] = useState<ScheduleTemplateInput>(initial);
  const save = useMutation({
    mutationFn: () =>
      call((api) =>
        id
          ? api.scheduling.updateScheduleTemplate({ params: { id }, payload: b })
          : api.scheduling.createScheduleTemplate({ payload: b }),
      ),
    onSuccess: () => {
      void invalidate();
      onDone();
    },
  });
  return (
    <form
      className="sched-form"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <Field label="Day">
        <select value={b.weekday} onChange={(e) => setB({ ...b, weekday: Number(e.target.value) })}>
          {WEEKDAYS.map((d, i) => (
            <option key={d} value={i + 1}>
              {d}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Start">
        <input type="time" required value={b.startTime} onChange={(e) => setB({ ...b, startTime: e.target.value })} />
      </Field>
      <Field label="End">
        <input type="time" required value={b.endTime} onChange={(e) => setB({ ...b, endTime: e.target.value })} />
      </Field>
      <Field label="Slot (min)">
        <input
          type="number"
          min={5}
          max={240}
          step={5}
          value={b.slotMinutes}
          onChange={(e) => setB({ ...b, slotMinutes: Number(e.target.value) })}
        />
      </Field>
      <Field label="From">
        <input
          type="date"
          required
          value={b.effectiveFrom}
          onChange={(e) => setB({ ...b, effectiveFrom: e.target.value })}
        />
      </Field>
      <Field label="Until (optional)">
        <input
          type="date"
          value={b.effectiveTo ?? ""}
          onChange={(e) => setB({ ...b, effectiveTo: e.target.value || null })}
        />
      </Field>
      <div className="row-actions">
        <button type="submit" className="primary" disabled={save.isPending}>
          {id ? "Save" : "Add"}
        </button>
        <button type="button" onClick={onDone}>
          Cancel
        </button>
      </div>
      <ErrorLine error={save.error} />
    </form>
  );
}
