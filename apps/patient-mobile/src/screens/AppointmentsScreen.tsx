import type {
  PatientAppointment,
  PatientSchedulingOverview,
  Slot,
  SlotsEmptyReason,
  SlotsResult,
} from "@glanis/api-contract";
import {
  canChange,
  checkInAvailability,
  dateLabelIn,
  type PatientScheduling,
  slotsByDay,
  sortAppointments,
  timeIn,
} from "@glanis/patient-core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Text, TextInput, View } from "react-native";
import { Badge, Button, Card, Chip, Muted, s } from "../ui";
import { useWallet } from "../WalletContext";

import { Approval } from "./RequestsScreen";

const STATUS: Record<PatientAppointment["status"], { label: string; tone: "ok" | "warn" | "off" | "danger" }> = {
  scheduled: { label: "Booked", tone: "ok" },
  checked_in: { label: "Checked in", tone: "ok" },
  cancelled: { label: "Cancelled", tone: "off" },
  no_show: { label: "Missed", tone: "warn" },
};

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Why the chosen dates offer no times, in the patient's words. */
const EMPTY_TEXT: Record<SlotsEmptyReason, string> = {
  no_providers: "No clinician can be booked online right now. Call the clinic to book.",
  no_schedule: "No bookable hours are set up for online booking yet. Call the clinic to book.",
  no_hours: "No bookable hours in these dates fit this visit type.",
  past: "These dates have already passed.",
  fully_booked: "Every time in these dates is taken.",
  beyond_horizon: "These dates are too far ahead to book in the app.",
};

type FormMode =
  | { kind: "book" }
  | { kind: "reschedule"; appointment: PatientAppointment }
  | { kind: "check-in"; appointment: PatientAppointment };
type Mode = { kind: "list" } | FormMode;

/** Visits at the patient's linked clinics: book, reschedule, cancel and check in on arrival. */
export function AppointmentsScreen() {
  const { wallet } = useWallet();
  const clinics = wallet.connections().filter((c) => c.status === "active");
  const [orgId, setOrgId] = useState<string | null>(null);
  const clinic = clinics.find((c) => c.organizationId === orgId) ?? clinics[0];

  if (!clinic) {
    return (
      <Card>
        <Text style={s.title}>No linked clinic</Text>
        <Muted>Link this app to your clinic in Settings to book visits and check in from your phone.</Muted>
      </Card>
    );
  }
  return (
    <View style={{ gap: 12 }}>
      {clinics.length > 1 && (
        <View style={s.chips}>
          {clinics.map((c) => (
            <Chip
              key={c.organizationId}
              label={c.organizationName}
              on={c.organizationId === clinic.organizationId}
              onPress={() => setOrgId(c.organizationId)}
            />
          ))}
        </View>
      )}
      <ClinicVisits
        key={clinic.organizationId}
        organizationId={clinic.organizationId}
        organizationName={clinic.organizationName}
      />
    </View>
  );
}

function ClinicVisits({ organizationId, organizationName }: { organizationId: string; organizationName: string }) {
  const { wallet } = useWallet();
  const api = useMemo(() => wallet.scheduling(organizationId), [wallet, organizationId]);
  const [overview, setOverview] = useState<PatientSchedulingOverview | null>(null);
  const [appointments, setAppointments] = useState<PatientAppointment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  /** A form waiting for a fresh overview, or the reason it could not be fetched. */
  const [opening, setOpening] = useState<{ form: FormMode; error: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [o, list] = await Promise.all([api.overview(), api.appointments()]);
      setOverview(o);
      setAppointments(list);
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * Forms mount only once a fresh overview is in: the poll does not refresh it, check-in submits its
   * contact revision, and a later arrival must not replace what the patient is typing.
   */
  const open = async (form: FormMode) => {
    setError(null);
    setOpening({ form, error: null });
    try {
      const fresh = await api.overview();
      setOverview(fresh);
      // Online booking may have been switched off since the list loaded; the list then says so.
      if (form.kind !== "book" || fresh.appointmentTypes.length > 0) setMode(form);
      setOpening(null);
    } catch (e) {
      setOpening({ form, error: errorText(e) });
    }
  };

  const act = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      setNotice(done);
      setMode({ kind: "list" });
      await load();
    } catch (e) {
      if (typeof e === "object" && e !== null && "status" in e && e.status === 409 && mode.kind !== "book") {
        setMode({ kind: "list" });
        setAppointments(null);
        if (!(await load())) return;
      }
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const loaded = overview !== null;
  useEffect(() => {
    if (mode.kind !== "list" || busy || opening) return;
    let live = true;
    // Only appointments change in the background; the overview is polled just until it first loads.
    const poll = async () => {
      if (!loaded) return void load();
      setError(null);
      try {
        const list = await api.appointments();
        if (live) setAppointments(list);
      } catch (e) {
        if (live) setError(errorText(e));
      }
    };
    const timer = setInterval(() => void poll(), 60_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [mode.kind, busy, opening, loaded, api, load]);

  const unreachable = (message: string, retry: () => void, back?: () => void) => (
    <Card>
      <Text style={s.title}>Could not reach {organizationName}</Text>
      <Muted>{message}</Muted>
      <View style={s.row}>
        {back && <Button label="Back" onPress={back} />}
        <Button label="Try again" onPress={retry} />
      </View>
    </Card>
  );

  if (!overview || !appointments) return error ? unreachable(error, () => void load()) : <ActivityIndicator />;
  if (opening)
    return opening.error ? (
      unreachable(
        opening.error,
        () => void open(opening.form),
        () => setOpening(null),
      )
    ) : (
      <ActivityIndicator />
    );

  const tz = overview.timeZone;
  const errorCard = error && (
    <View style={s.notice}>
      <Text style={s.noticeText}>{error}</Text>
    </View>
  );

  if (mode.kind === "book" || mode.kind === "reschedule") {
    return (
      <View style={{ gap: 12 }}>
        {errorCard}
        <Booking
          api={api}
          overview={overview}
          reschedule={mode.kind === "reschedule" ? mode.appointment : undefined}
          busy={busy}
          onCancel={() => setMode({ kind: "list" })}
          onConfirm={(slot, typeId, reason) =>
            void act(
              () =>
                mode.kind === "reschedule"
                  ? api.reschedule(mode.appointment.id, {
                      expectedRevision: mode.appointment.revision,
                      start: slot.start,
                      clinicianId: slot.clinicianId,
                    })
                  : api.book({
                      clinicianId: slot.clinicianId,
                      appointmentTypeId: typeId,
                      start: slot.start,
                      ...(reason.trim() ? { reasonForVisit: reason.trim() } : {}),
                    }),
              mode.kind === "reschedule"
                ? `Moved to ${dateLabelIn(slot.start, tz)} at ${timeIn(slot.start, tz)}.`
                : `Booked for ${dateLabelIn(slot.start, tz)} at ${timeIn(slot.start, tz)}.`,
            )
          }
        />
      </View>
    );
  }

  if (mode.kind === "check-in") {
    const pendingConsent = wallet.pendingRequests().filter((r) => r.request.body.organizationId === organizationId);
    return (
      <View style={{ gap: 12 }}>
        {errorCard}
        <CheckIn
          appointment={mode.appointment}
          overview={overview}
          pendingConsent={pendingConsent.map(({ request }) => request.body)}
          busy={busy}
          onCancel={() => {
            setMode({ kind: "list" });
            void load();
          }}
          onConfirm={(input) =>
            void act(
              () => api.checkIn(mode.appointment.id, { ...input, expectedRevision: mode.appointment.revision }),
              "You're checked in. Take a seat; the care team will call you.",
            )
          }
        />
      </View>
    );
  }

  const now = new Date();
  const sorted = sortAppointments(appointments, now);
  return (
    <View style={{ gap: 12 }}>
      {notice && (
        <Card>
          <Text style={s.body}>{notice}</Text>
        </Card>
      )}
      {errorCard}
      {overview.appointmentTypes.length > 0 ? (
        <Button kind="primary" label="Book a visit" disabled={busy} onPress={() => void open({ kind: "book" })} />
      ) : (
        <Muted>{organizationName} does not offer online booking yet. Call the clinic to book.</Muted>
      )}
      {sorted.length === 0 && (
        <Card>
          <Text style={s.title}>No upcoming visits</Text>
          <Muted>Visits you book here or at the front desk appear here.</Muted>
        </Card>
      )}
      {sorted.map((a) => {
        const availability = checkInAvailability(a, now);
        const changeable = canChange(a, now);
        // Desk-only visit types can be cancelled in the app but only moved by the clinic.
        const movable = overview.appointmentTypes.some((t) => t.id === a.appointmentTypeId);
        return (
          <Card key={a.id}>
            <View style={s.between}>
              <Text style={s.title}>
                {dateLabelIn(a.start, tz)} · {timeIn(a.start, tz)}
              </Text>
              <Badge tone={STATUS[a.status].tone}>{STATUS[a.status].label}</Badge>
            </View>
            <Muted>
              {a.appointmentTypeName} with {a.clinicianName}
            </Muted>
            {a.reasonForVisit && <Text style={s.body}>“{a.reasonForVisit}”</Text>}
            {availability === "open" && (
              <Button
                kind="primary"
                label="I'm here — check in"
                disabled={busy}
                onPress={() => void open({ kind: "check-in", appointment: a })}
              />
            )}
            {availability === "too-early" && a.checkInOpensAt && (
              <Muted>
                Check in from this app from {timeIn(a.checkInOpensAt, tz)} on {dateLabelIn(a.checkInOpensAt, tz)}.
              </Muted>
            )}
            {availability === "closed" && <Muted>Please check in at the front desk.</Muted>}
            {changeable && (
              <View style={s.row}>
                {movable && (
                  <Button
                    label="Reschedule"
                    disabled={busy}
                    onPress={() => void open({ kind: "reschedule", appointment: a })}
                  />
                )}
                <Button
                  kind="danger"
                  label="Cancel visit"
                  disabled={busy}
                  onPress={() => void act(() => api.cancel(a.id, a.revision), "Your visit was cancelled.")}
                />
              </View>
            )}
            {a.status === "scheduled" && !changeable && availability !== "open" && (
              <Muted>To change this visit now, call the clinic.</Muted>
            )}
          </Card>
        );
      })}
    </View>
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

function Booking(props: {
  api: PatientScheduling;
  overview: PatientSchedulingOverview;
  reschedule: PatientAppointment | undefined;
  busy: boolean;
  onCancel(): void;
  onConfirm(slot: Slot, appointmentTypeId: string, reason: string): void;
}) {
  const { api, overview, reschedule } = props;
  const tz = overview.timeZone;
  const [typeId, setTypeId] = useState(reschedule?.appointmentTypeId ?? overview.appointmentTypes[0]?.id ?? "");
  const [clinicianId, setClinicianId] = useState<string | null>(reschedule?.clinicianId ?? null);
  const [result, setResult] = useState<SlotsResult | null>(null);
  const slots = result?.slots ?? null;
  const [error, setError] = useState<string | null>(null);
  const [origin, setOrigin] = useState(Date.now);
  const [offset, setOffset] = useState(0);
  const [day, setDay] = useState<string | null>(null);
  const [slot, setSlot] = useState<Slot | null>(null);
  const [reason, setReason] = useState("");

  useEffect(() => {
    if (!typeId) return;
    let live = true;
    setResult(null);
    setSlot(null);
    setError(null);
    const from = new Date(origin + offset * DAY_MS);
    const days = Math.min(overview.bookingHorizonDays - offset, 28);
    api
      .slots({
        appointmentTypeId: typeId,
        from: from.toISOString(),
        ...(reschedule ? { movingId: reschedule.id } : {}),
        to: new Date(from.getTime() + days * DAY_MS).toISOString(),
        ...(clinicianId ? { clinicianId } : {}),
      })
      .then((r) => live && setResult(r))
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [api, typeId, clinicianId, overview.bookingHorizonDays, origin, offset, reschedule]);

  const days = slots ? slotsByDay(slots, tz) : [];
  const shownDay = days.find((d) => d.day === day) ?? days[0];

  return (
    <Card>
      <Text style={s.title}>{reschedule ? "Pick a new time" : "Book a visit"}</Text>
      {!reschedule && (
        <>
          <Text style={s.cat}>Visit type</Text>
          <View style={s.chips}>
            {overview.appointmentTypes.map((t) => (
              <Chip
                key={t.id}
                label={`${t.name} · ${t.durationMinutes} min`}
                on={t.id === typeId}
                onPress={() => setTypeId(t.id)}
              />
            ))}
          </View>
        </>
      )}
      <Text style={s.cat}>Clinician</Text>
      <View style={s.chips}>
        <Chip label="First available" on={clinicianId === null} onPress={() => setClinicianId(null)} />
        {overview.providers.map((p) => (
          <Chip key={p.id} label={p.displayName} on={clinicianId === p.id} onPress={() => setClinicianId(p.id)} />
        ))}
      </View>
      {error && <Muted>{error}</Muted>}
      {!slots && !error && <ActivityIndicator />}
      {overview.bookingHorizonDays > 28 && (
        <View style={s.row}>
          <Button label="Earlier dates" disabled={!offset} onPress={() => setOffset(offset - 28)} />
          <Button
            label="Later dates"
            disabled={offset + 28 >= overview.bookingHorizonDays}
            onPress={() => setOffset(offset + 28)}
          />
        </View>
      )}
      {result && days.length === 0 && (
        <>
          <Muted>{result.empty ? EMPTY_TEXT[result.empty] : "No open times in these dates."}</Muted>
          {result.nextAvailable && (
            <Button
              label={`Next open: ${dateLabelIn(result.nextAvailable.start, tz)} ${timeIn(result.nextAvailable.start, tz)}`}
              onPress={() => {
                const next = result.nextAvailable;
                if (!next) return;
                // Rebase the range on now: the server found `next` relative to its current time, and
                // a new origin always reloads, even when the window offset comes out the same.
                const now = Date.now();
                const ahead = Math.floor((Date.parse(next.start) - now) / DAY_MS);
                setOrigin(now);
                setOffset(Math.max(0, Math.floor(ahead / 28) * 28));
                setDay(slotsByDay([next], tz)[0]?.day ?? null);
              }}
            />
          )}
        </>
      )}
      {shownDay && (
        <>
          <Text style={s.cat}>Day</Text>
          <View style={s.chips}>
            {days.map((d) => (
              <Chip
                key={d.day}
                label={d.slots[0] ? dateLabelIn(d.slots[0].start, tz) : d.day}
                on={d.day === shownDay.day}
                onPress={() => {
                  setDay(d.day);
                  setSlot(null);
                }}
              />
            ))}
          </View>
          <Text style={s.cat}>Time</Text>
          <View style={s.chips}>
            {shownDay.slots.map((x) => (
              <Chip
                key={`${x.clinicianId}@${x.start}`}
                label={clinicianId ? timeIn(x.start, tz) : `${timeIn(x.start, tz)} · ${x.clinicianName}`}
                on={slot?.start === x.start && slot.clinicianId === x.clinicianId}
                onPress={() => setSlot(x)}
              />
            ))}
          </View>
        </>
      )}
      {!reschedule && (
        <TextInput
          style={s.input}
          placeholder="Reason for visit (optional)"
          value={reason}
          maxLength={500}
          onChangeText={setReason}
        />
      )}
      <View style={s.row}>
        <Button label="Back" onPress={props.onCancel} />
        <Button
          kind="primary"
          label={reschedule ? "Move visit" : "Book"}
          disabled={!slot || props.busy}
          onPress={() => slot && props.onConfirm(slot, typeId, reason)}
        />
      </View>
    </Card>
  );
}

function CheckIn(props: {
  appointment: PatientAppointment;
  overview: PatientSchedulingOverview;
  pendingConsent: readonly { id: string; purpose: { text: string } }[];
  busy: boolean;
  onCancel(): void;
  onConfirm(input: {
    checkInCode?: string;
    reasonForVisit?: string;
    contact?: { phone: string; email: string; expectedRevision: number };
  }): void;
}) {
  const { appointment: a, overview } = props;
  const [code, setCode] = useState("");
  const [reason, setReason] = useState(a.reasonForVisit ?? "");
  const [original] = useState(overview.contact);
  const [phone, setPhone] = useState(original.phone);
  const [email, setEmail] = useState(original.email);
  const [review, setReview] = useState<string | null>(null);
  if (review && props.pendingConsent.some((r) => r.id === review))
    return <Approval key={review} requestId={review} onDone={() => setReview(null)} />;
  return (
    <Card>
      <Text style={s.title}>Check in</Text>
      <Muted>
        {a.appointmentTypeName} with {a.clinicianName} at {timeIn(a.start, overview.timeZone)}
      </Muted>
      {a.checkInCodeRequired && (
        <>
          <Text style={s.cat}>Check-in code</Text>
          <Muted>Shown at the front desk.</Muted>
          <TextInput
            style={s.input}
            value={code}
            onChangeText={setCode}
            keyboardType="number-pad"
            maxLength={6}
            placeholder="6-digit code"
            accessibilityLabel="Check-in code"
          />
        </>
      )}
      <Text style={s.cat}>Reason for visit</Text>
      <TextInput
        style={s.input}
        value={reason}
        onChangeText={setReason}
        maxLength={500}
        placeholder="What brings you in today?"
        multiline
      />
      <Text style={s.cat}>Your contact details</Text>
      <Muted>Confirm or correct how the clinic can reach you.</Muted>
      <TextInput
        style={s.input}
        value={phone}
        onChangeText={setPhone}
        placeholder="Phone"
        maxLength={40}
        keyboardType="phone-pad"
      />
      <TextInput
        style={s.input}
        value={email}
        onChangeText={setEmail}
        placeholder="Email"
        maxLength={254}
        keyboardType="email-address"
        autoCapitalize="none"
      />
      {props.pendingConsent.map((r) => (
        <View key={r.id} style={s.notice}>
          <Text style={s.noticeText}>Optional records request · {r.purpose.text}</Text>
          <Button label="Review request" disabled={props.busy} onPress={() => setReview(r.id)} />
        </View>
      ))}
      <View style={s.row}>
        <Button label="Back" onPress={props.onCancel} />
        <Button
          kind="primary"
          label="Check in"
          disabled={props.busy || (a.checkInCodeRequired && code.trim().length === 0)}
          onPress={() =>
            props.onConfirm({
              ...(a.checkInCodeRequired ? { checkInCode: code.trim() } : {}),
              reasonForVisit: reason.trim(),
              ...(phone.trim() !== original.phone || email.trim() !== original.email
                ? { contact: { phone: phone.trim(), email: email.trim(), expectedRevision: original.revision } }
                : {}),
            })
          }
        />
      </View>
    </Card>
  );
}
