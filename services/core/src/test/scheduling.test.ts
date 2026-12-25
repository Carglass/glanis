import type { Client } from "@glanis/api-contract";
import { checkInAvailability, slotsByDay } from "@glanis/patient-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listAudit } from "../repos/audit";
import { orgRead } from "../services/context";
import { freeSlots, zonedParts, zonedToInstant } from "../services/scheduling-slots";
import { openMemoryWallet, startTestNode, type TestNode } from "./testing";

const ORG = "org-northside";
const BRANDT = "clin-brandt" as never;
const PARIS = "Europe/Paris";

describe("scheduling slots (pure)", () => {
  it("expands templates in the clinic's zone across a daylight-saving change", () => {
    // 29 March 2026: Paris clocks jump from 02:00 to 03:00.
    const sunday = { weekday: 7, effectiveFrom: "2026-01-01", effectiveTo: null, clinicianId: "c" };
    const slots = freeSlots({
      templates: [{ ...sunday, startMinute: 60, endMinute: 240, slotMinutes: 30 }],
      busy: [],
      timeZone: PARIS,
      fromMs: Date.parse("2026-03-28T00:00:00Z"),
      toMs: Date.parse("2026-03-30T00:00:00Z"),
      notBeforeMs: 0,
      durationMinutes: 30,
    });
    expect(slots.map((s) => new Date(s.startMs).toISOString())).toEqual([
      "2026-03-29T00:00:00.000Z", // 01:00 CET
      "2026-03-29T00:30:00.000Z", // 01:30 CET; 02:00 and 02:30 do not exist
      "2026-03-29T01:00:00.000Z", // 03:00 CEST
      "2026-03-29T01:30:00.000Z",
    ]);
    expect(zonedToInstant("2026-03-28", 540, PARIS)).toBe(Date.parse("2026-03-28T08:00:00Z"));
    expect(zonedToInstant("2026-03-30", 540, PARIS)).toBe(Date.parse("2026-03-30T07:00:00Z"));
    expect(zonedToInstant("2026-03-29", 150, PARIS)).toBeNull();
    // An elapsed two-hour visit at 01:30 would finish at 04:30 after the jump.
    expect(
      freeSlots({
        templates: [{ ...sunday, startMinute: 90, endMinute: 240, slotMinutes: 30 }],
        busy: [],
        timeZone: PARIS,
        fromMs: Date.parse("2026-03-29T00:00:00Z"),
        toMs: Date.parse("2026-03-29T04:00:00Z"),
        notBeforeMs: 0,
        durationMinutes: 120,
      }),
    ).toEqual([]);
    // 25 October 2026: 02:30 happens twice; the first occurrence (CEST) wins.
    expect(zonedToInstant("2026-10-25", 150, PARIS)).toBe(Date.parse("2026-10-25T00:30:00Z"));
    expect(zonedParts(Date.parse("2026-06-01T22:30:00Z"), PARIS)).toEqual({
      date: "2026-06-02",
      minute: 30,
      weekday: 2,
    });
  });

  it("leaves out busy times, past times and visits that overflow the block", () => {
    const slots = freeSlots({
      templates: [
        {
          clinicianId: "c",
          weekday: 1,
          startMinute: 540,
          endMinute: 600,
          slotMinutes: 15,
          effectiveFrom: "2026-01-01",
          effectiveTo: null,
        },
      ],
      busy: [
        { clinicianId: "c", startMs: Date.parse("2026-06-01T09:15:00Z"), endMs: Date.parse("2026-06-01T09:30:00Z") },
      ],
      timeZone: "UTC",
      fromMs: Date.parse("2026-06-01T00:00:00Z"),
      toMs: Date.parse("2026-06-02T00:00:00Z"),
      notBeforeMs: Date.parse("2026-06-01T09:01:00Z"),
      durationMinutes: 30,
    });
    // 09:00 is past, 09:15 is busy, 09:30 fits (ends 10:00), 09:45 would overflow.
    expect(slots.map((s) => new Date(s.startMs).toISOString())).toEqual(["2026-06-01T09:30:00.000Z"]);
  });
});

describe("scheduling & check-in", () => {
  let t: TestNode;
  let desk: Client;
  let admin: Client;
  let doctor: Client;
  let nurse: Client;
  let followUp: string;
  let physical: string;

  beforeAll(async () => {
    // Monday 1 June 2026, 11:00 in Paris.
    t = await startTestNode("2026-06-01T09:00:00.000Z");
    desk = t.clinician("dev-desk");
    admin = t.clinician("dev-admin");
    doctor = t.clinician("dev-brandt");
    nurse = t.clinician("dev-moreau");
    await admin.scheduling.updateSettings({
      payload: {
        timeZone: PARIS,
        selfCheckInRequiresCode: false,
        selfCheckInOpensMinutesBefore: 60,
        selfCheckInClosesMinutesAfter: 30,
        patientCancelCutoffHours: 24,
        patientBookingHorizonDays: 30,
      },
    });
    for (const weekday of [1, 2, 3, 4, 5]) {
      await admin.scheduling.createScheduleTemplate({
        payload: {
          clinicianId: BRANDT,
          weekday,
          startTime: "09:00",
          endTime: "12:00",
          slotMinutes: 15,
          effectiveFrom: "2026-01-01",
          effectiveTo: null,
        },
      });
    }
    followUp = (
      await admin.scheduling.createAppointmentType({
        payload: {
          name: "Follow-up",
          durationMinutes: 15,
          patientBookable: true,
          active: true,
          noteTemplateId: "builtin-soap",
        },
      })
    ).id;
    physical = (
      await admin.scheduling.createAppointmentType({
        payload: { name: "Physical", durationMinutes: 30, patientBookable: false, active: true, noteTemplateId: null },
      })
    ).id;
  });
  afterAll(() => t.close());

  const register = (displayName: string) =>
    desk.clinician.registerPatient({ payload: { displayName, birthDate: "1980-01-01", mrn: displayName } });

  const tuesday = { from: "2026-06-01T22:00:00.000Z", to: "2026-06-02T22:00:00.000Z" };

  it("limits configuration to admins and the calendar to the care team", async () => {
    const settings = {
      timeZone: "Mars/Olympus",
      selfCheckInRequiresCode: false,
      selfCheckInOpensMinutesBefore: 60,
      selfCheckInClosesMinutesAfter: 30,
      patientCancelCutoffHours: 24,
      patientBookingHorizonDays: 30,
    };
    await expect(desk.scheduling.updateSettings({ payload: settings })).rejects.toMatchObject({ status: 403 });
    await expect(admin.scheduling.updateSettings({ payload: settings })).rejects.toMatchObject({ status: 422 });
    await expect(admin.scheduling.listAppointments({ query: tuesday })).rejects.toMatchObject({ status: 403 });
    await expect(admin.scheduling.checkInCode()).rejects.toMatchObject({ status: 403 });
    await expect(
      doctor.scheduling.createAppointmentType({
        payload: { name: "Acute", durationMinutes: 15, patientBookable: true, active: true, noteTemplateId: null },
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      admin.scheduling.createAppointmentType({
        payload: {
          name: " follow-UP ",
          durationMinutes: 20,
          patientBookable: true,
          active: true,
          noteTemplateId: null,
        },
      }),
    ).rejects.toMatchObject({ status: 409 });
    // Overlapping blocks for one provider, and a nurse as provider, are refused.
    const block = {
      clinicianId: BRANDT,
      weekday: 1,
      startTime: "11:00",
      endTime: "13:00",
      slotMinutes: 15,
      effectiveFrom: "2026-06-01",
      effectiveTo: null,
    };
    await expect(admin.scheduling.createScheduleTemplate({ payload: block })).rejects.toMatchObject({ status: 409 });
    await expect(
      admin.scheduling.createScheduleTemplate({ payload: { ...block, clinicianId: "clin-moreau" as never } }),
    ).rejects.toMatchObject({ status: 422 });
    expect((await desk.scheduling.providers()).providers.map((p) => p.id)).toEqual(["clin-brandt"]);
    expect((await nurse.scheduling.listScheduleTemplates()).templates).toHaveLength(5);
    // Other clinics see none of it.
    expect((await t.clinician("dev-okafor").scheduling.listAppointmentTypes()).appointmentTypes).toEqual([]);
  });

  it("offers slots from the provider templates in the clinic's time zone", async () => {
    const q = (appointmentTypeId: string) => desk.scheduling.slots({ query: { ...tuesday, appointmentTypeId } });
    const short = (await q(followUp)).slots;
    expect(short).toHaveLength(12);
    expect(short[0]).toMatchObject({
      start: "2026-06-02T07:00:00.000Z",
      end: "2026-06-02T07:15:00.000Z",
      clinicianName: "Dr. Lucas Brandt",
    });
    expect(short.at(-1)?.start).toBe("2026-06-02T09:45:00.000Z");
    expect((await q(physical)).slots).toHaveLength(11);
    expect(slotsByDay(short, PARIS).map((d) => d.day)).toEqual(["2026-06-02"]);
    // Today (Monday) only the rest of the morning remains: 11:00, 11:15, 11:30, 11:45 Paris time.
    const today = await desk.scheduling.slots({
      query: { from: "2026-05-31T22:00:00.000Z", to: "2026-06-01T22:00:00.000Z", appointmentTypeId: followUp },
    });
    expect(today.slots.map((s) => s.start)).toEqual([
      "2026-06-01T09:00:00.000Z",
      "2026-06-01T09:15:00.000Z",
      "2026-06-01T09:30:00.000Z",
      "2026-06-01T09:45:00.000Z",
    ]);
    await expect(
      desk.scheduling.slots({
        query: { from: tuesday.from, to: "2026-08-01T00:00:00.000Z", appointmentTypeId: followUp },
      }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("says why a slot list is empty and where the next free slot is", async () => {
    const q = (query: { from: string; to: string; appointmentTypeId?: string; clinicianId?: never }) =>
      desk.scheduling.slots({ query: { appointmentTypeId: followUp, ...query } });
    // Saturday: Dr. Brandt works Monday to Friday.
    expect(await q({ from: "2026-06-05T22:00:00.000Z", to: "2026-06-06T22:00:00.000Z" })).toMatchObject({
      slots: [],
      empty: "no_hours",
      nextAvailable: { start: "2026-06-08T07:00:00.000Z", clinicianName: "Dr. Lucas Brandt" },
    });
    // This morning's hours before 11:00 Paris have gone; the rest of the morning is still free.
    expect(await q({ from: "2026-06-01T07:00:00.000Z", to: "2026-06-01T09:00:00.000Z" })).toMatchObject({
      slots: [],
      empty: "past",
      nextAvailable: { start: "2026-06-01T09:00:00.000Z" },
    });
    // A taken window: the next free time is right after it.
    const p = await register("Full Booking");
    const window = { from: "2026-06-10T07:00:00.000Z", to: "2026-06-10T07:30:00.000Z" };
    const taken = await desk.scheduling.book({
      payload: { subject: p.subject, clinicianId: BRANDT, appointmentTypeId: physical, start: window.from },
    });
    expect(await q({ ...window, appointmentTypeId: physical })).toMatchObject({
      slots: [],
      empty: "fully_booked",
      nextAvailable: { start: "2026-06-10T07:30:00.000Z" },
    });
    await desk.scheduling.cancel({
      params: { appointmentId: taken.id },
      payload: { expectedRevision: taken.revision, reason: "Test window" },
    });
    // A nurse cannot be booked as the provider.
    expect(await q({ ...tuesday, clinicianId: "clin-moreau" as never })).toEqual({
      slots: [],
      empty: "no_providers",
      nextAvailable: null,
    });
    // Harbor's admin can set up an appointment type, but Dr. Okafor has no bookable hours yet.
    const harborAdmin = t.clinician("dev-harbor-admin");
    const checkUp = await harborAdmin.scheduling.createAppointmentType({
      payload: {
        name: "Health check-up",
        durationMinutes: 15,
        patientBookable: true,
        active: true,
        noteTemplateId: null,
      },
    });
    expect(
      await t.clinician("dev-okafor").scheduling.slots({ query: { ...tuesday, appointmentTypeId: checkUp.id } }),
    ).toEqual({ slots: [], empty: "no_schedule", nextAvailable: null });
    const { id, ...fields } = checkUp;
    await harborAdmin.scheduling.updateAppointmentType({ params: { id }, payload: { ...fields, active: false } });
  });

  it("books, reschedules, cancels and records every status change", async () => {
    const p = await register("Ada Rossi");
    const booking = {
      subject: p.subject,
      clinicianId: BRANDT,
      appointmentTypeId: physical,
      start: "2026-06-02T07:00:00.000Z",
      reasonForVisit: "Persistent cough",
    };
    await expect(nurse.scheduling.book({ payload: booking })).rejects.toMatchObject({ status: 403 });
    await expect(admin.scheduling.book({ payload: booking })).rejects.toMatchObject({ status: 403 });
    const a = await desk.scheduling.book({ payload: booking });
    expect(a).toMatchObject({
      status: "scheduled",
      end: "2026-06-02T07:30:00.000Z",
      revision: 1,
      reasonForVisit: null,
      bookedBy: "staff",
    });
    // The 30-minute visit takes two follow-up slots; overlapping bookings are refused.
    expect((await desk.scheduling.slots({ query: { ...tuesday, appointmentTypeId: followUp } })).slots).toHaveLength(
      10,
    );
    await expect(
      desk.scheduling.book({ payload: { ...booking, appointmentTypeId: followUp, start: "2026-06-02T07:15:00.000Z" } }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      desk.scheduling.book({ payload: { ...booking, start: "2026-05-31T07:00:00.000Z" } }),
    ).rejects.toMatchObject({ status: 422 });

    // Clinical reason: physicians and nurses only.
    const list = async (c: Client) =>
      (await c.scheduling.listAppointments({ query: tuesday })).appointments.find((x) => x.id === a.id);
    expect((await list(desk))?.reasonForVisit).toBeNull();
    expect((await list(nurse))?.reasonForVisit).toBe("Persistent cough");

    const moved = await desk.scheduling.reschedule({
      params: { appointmentId: a.id },
      payload: { start: "2026-06-02T08:00:00.000Z", expectedRevision: 1 },
    });
    expect(moved).toMatchObject({ start: "2026-06-02T08:00:00.000Z", end: "2026-06-02T08:30:00.000Z", revision: 2 });
    await expect(
      desk.scheduling.reschedule({
        params: { appointmentId: a.id },
        payload: { start: "2026-06-02T09:00:00.000Z", expectedRevision: 1 },
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      desk.scheduling.markNoShow({ params: { appointmentId: a.id }, payload: { expectedRevision: 2 } }),
    ).rejects.toMatchObject({ status: 409 });
    const cancelled = await doctor.scheduling.cancel({
      params: { appointmentId: a.id },
      payload: { reason: "Patient called", expectedRevision: 2 },
    });
    expect(cancelled).toMatchObject({ status: "cancelled", cancelReason: "Patient called", revision: 3 });
    await expect(
      desk.scheduling.reschedule({
        params: { appointmentId: a.id },
        payload: { start: "2026-06-02T09:00:00.000Z", expectedRevision: 3 },
      }),
    ).rejects.toMatchObject({ status: 409 });

    const { events } = await desk.scheduling.history({ params: { appointmentId: a.id } });
    expect(events.map((e) => [e.action, e.fromStatus, e.toStatus])).toEqual([
      ["booked", null, "scheduled"],
      ["rescheduled", "scheduled", "scheduled"],
      ["cancelled", "scheduled", "cancelled"],
    ]);
    expect(events[1]).toMatchObject({ previousStart: "2026-06-02T07:00:00.000Z", start: "2026-06-02T08:00:00.000Z" });
    expect(events[2]).toMatchObject({ reason: "Patient called", actor: { kind: "staff", clinicianId: "clin-brandt" } });
    // The freed time is bookable again.
    await expect(
      desk.scheduling.book({ payload: { ...booking, start: "2026-06-02T08:00:00.000Z" } }),
    ).resolves.toHaveProperty("id");
  });

  it("checks in today's patients, opening an encounter, and marks no-shows", async () => {
    const p = await register("Bo Lindqvist");
    const q = await register("Chen Wu");
    const base = { clinicianId: BRANDT, appointmentTypeId: followUp };
    const a = await desk.scheduling.book({
      payload: { ...base, subject: p.subject, start: "2026-06-03T07:00:00.000Z" },
    });
    const b = await desk.scheduling.book({
      payload: { ...base, subject: q.subject, start: "2026-06-03T07:15:00.000Z" },
    });
    const checkIn = (id: string, revision: number) =>
      desk.scheduling.checkIn({
        params: { appointmentId: id },
        payload: { expectedRevision: revision, reasonForVisit: "Rash" },
      });
    await expect(checkIn(a.id, 1)).rejects.toMatchObject({ status: 409 }); // not today
    t.clock.set("2026-06-03T06:50:00.000Z");
    try {
      await expect(
        nurse.scheduling.checkIn({ params: { appointmentId: a.id }, payload: { expectedRevision: 1 } }),
      ).rejects.toMatchObject({ status: 403 });
      const result = await checkIn(a.id, 1);
      expect(result.encounterId).toEqual(expect.any(String));
      expect(result.appointment).toMatchObject({
        status: "checked_in",
        checkInSource: "front-desk",
        encounterId: result.encounterId,
        checkedInAt: "2026-06-03T06:50:00.000Z",
      });
      await expect(checkIn(a.id, 2)).rejects.toMatchObject({ status: 409 });
      await expect(
        desk.scheduling.cancel({ params: { appointmentId: a.id }, payload: { reason: "x", expectedRevision: 2 } }),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        desk.scheduling.markNoShow({ params: { appointmentId: b.id }, payload: { expectedRevision: 1 } }),
      ).rejects.toMatchObject({ status: 409 });
      t.clock.set("2026-06-03T07:40:00.000Z");
      expect(
        await desk.scheduling.markNoShow({ params: { appointmentId: b.id }, payload: { expectedRevision: 1 } }),
      ).toMatchObject({ status: "no_show" });
      const { events } = await desk.scheduling.history({ params: { appointmentId: a.id } });
      expect(events.map((e) => e.action)).toEqual(["booked", "checked_in"]);
    } finally {
      t.clock.set("2026-06-01T09:00:00.000Z");
    }
  });

  it("checks in walk-ins at once", async () => {
    const p = await register("Dara Okoye");
    await expect(
      admin.scheduling.walkIn({
        payload: {
          submissionId: crypto.randomUUID(),
          subject: p.subject,
          clinicianId: BRANDT,
          appointmentTypeId: followUp,
        },
      }),
    ).rejects.toMatchObject({ status: 403 });
    const retry = {
      submissionId: crypto.randomUUID(),
      subject: p.subject,
      clinicianId: BRANDT,
      appointmentTypeId: followUp,
      reasonForVisit: "Sprained ankle",
    };
    const r = await desk.scheduling.walkIn({ payload: retry });
    expect(await desk.scheduling.walkIn({ payload: retry })).toEqual(r);
    await expect(desk.scheduling.walkIn({ payload: { ...retry, reasonForVisit: "Other" } })).rejects.toMatchObject({
      status: 409,
    });
    expect(r.appointment).toMatchObject({ walkIn: true, status: "checked_in", start: "2026-06-01T09:00:00.000Z" });
    expect(r.encounterId).toEqual(expect.any(String));
    const { events } = await doctor.scheduling.history({ params: { appointmentId: r.appointment.id } });
    expect(events.map((e) => [e.action, e.toStatus])).toEqual([
      ["walked_in", "scheduled"],
      ["checked_in", "checked_in"],
    ]);
    const seen = (
      await doctor.scheduling.listAppointments({
        query: { from: "2026-06-01T00:00:00.000Z", to: "2026-06-02T00:00:00.000Z" },
      })
    ).appointments;
    expect(seen.find((x) => x.id === r.appointment.id)?.reasonForVisit).toBe("Sprained ankle");
  });

  it("refuses walk-ins and check-ins for a clinician who is no longer active", async () => {
    const walkedIn = await register("Gus Iversen");
    const booked = await register("Hana Sato");
    const visit = { clinicianId: BRANDT, appointmentTypeId: followUp };
    const a = await desk.scheduling.book({
      payload: { ...visit, subject: booked.subject, start: "2026-06-01T09:30:00.000Z" },
    });
    const setActive = (active: boolean) =>
      admin.practice.updateStaff({
        params: { id: BRANDT },
        payload: { role: "physician", active, previousRole: "physician", previousActive: !active },
      });
    const walkIn = () =>
      desk.scheduling.walkIn({
        payload: { ...visit, submissionId: "8d2f3c52-52a1-4a53-9a5e-0d8c3f1f7b11", subject: walkedIn.subject },
      });
    const checkIn = () =>
      desk.scheduling.checkIn({ params: { appointmentId: a.id }, payload: { expectedRevision: a.revision } });
    await setActive(false);
    try {
      await expect(walkIn()).rejects.toMatchObject({ status: 422 });
      await expect(checkIn()).rejects.toMatchObject({ status: 409 });
    } finally {
      await setActive(true);
    }
    // Both refusals rolled back, so the same submission and revision still work.
    expect((await walkIn()).appointment.status).toBe("checked_in");
    expect((await checkIn()).appointment.status).toBe("checked_in");
  });

  it("lets a linked patient book, reschedule, cancel and check in from the app", async () => {
    const p = await register("Eli Novak");
    const other = await register("Fay Murray");
    const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch: t.fetch });
    await wallet.link(t.url, (await desk.clinician.issueLinkCode({ params: { subject: p.subject } })).code);
    const app = wallet.scheduling(ORG);

    const overview = await app.overview();
    expect(overview).toMatchObject({
      timeZone: PARIS,
      bookingHorizonDays: 30,
      appointmentTypes: [{ id: followUp, name: "Follow-up", durationMinutes: 15 }],
    });
    expect(overview.providers.map((x) => x.id)).toEqual(["clin-brandt"]);
    await expect(
      admin.scheduling.createAppointmentType({
        payload: {
          name: "Missing",
          active: true,
          durationMinutes: 15,
          patientBookable: true,
          noteTemplateId: "not-present",
        },
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(
      await app.slots({ from: "0001-01-01T00:00:00Z", to: "0001-01-02T00:00:00Z", appointmentTypeId: followUp }),
    ).toMatchObject({ slots: [], empty: "past" });
    // Physicals are desk-only.
    await expect(app.slots({ ...tuesday, appointmentTypeId: physical })).rejects.toMatchObject({ status: 404 });
    const { slots } = await app.slots({
      from: "2026-06-04T00:00:00.000Z",
      to: "2026-06-05T00:00:00.000Z",
      appointmentTypeId: followUp,
    });
    const [firstSlot, secondSlot] = slots;
    if (!firstSlot || !secondSlot) throw new Error("Expected at least two open slots");
    await expect(
      app.book({ clinicianId: BRANDT, appointmentTypeId: followUp, start: "2026-06-04T07:05:00.000Z" }),
    ).rejects.toMatchObject({ status: 409 });
    // Beyond the booking horizon nothing is offered.
    expect(
      await app.slots({
        from: "2026-07-02T00:00:00.000Z",
        to: "2026-07-03T00:00:00.000Z",
        appointmentTypeId: followUp,
      }),
    ).toEqual({ slots: [], empty: "beyond_horizon", nextAvailable: null });

    const mine = await app.book({
      clinicianId: BRANDT,
      appointmentTypeId: followUp,
      start: firstSlot.start,
      reasonForVisit: "Blood pressure check",
    });
    expect(mine).toMatchObject({
      status: "scheduled",
      reasonForVisit: "Blood pressure check",
      checkInCodeRequired: false,
    });
    expect(checkInAvailability(mine, t.clock.now())).toBe("too-early");
    const staffView = (
      await desk.scheduling.listAppointments({
        query: { from: "2026-06-04T00:00:00.000Z", to: "2026-06-05T00:00:00.000Z" },
      })
    ).appointments;
    expect(staffView.find((x) => x.id === mine.id)).toMatchObject({ bookedBy: "patient", subject: p.subject });

    const moving = { appointmentTypeId: followUp, from: mine.start, to: mine.end };
    expect((await app.slots(moving)).slots).toEqual([]);
    expect((await app.slots({ ...moving, movingId: mine.id })).slots).toHaveLength(1);
    const moved = await app.reschedule(mine.id, { expectedRevision: mine.revision, start: secondSlot.start });
    expect(moved.start).toBe(secondSlot.start);
    await expect(app.cancel(mine.id, mine.revision)).rejects.toMatchObject({ status: 409 });
    await expect(app.reschedule(mine.id, { start: mine.start, expectedRevision: mine.revision })).rejects.toMatchObject(
      { status: 409 },
    );
    expect(await app.appointments()).toContainEqual(moved);
    const { events } = await desk.scheduling.history({ params: { appointmentId: mine.id } });
    expect(events.map((e) => [e.action, e.actor.kind, e.actor.displayName])).toEqual([
      ["booked", "patient", "Eli Novak"],
      ["rescheduled", "patient", "Eli Novak"],
    ]);

    // Someone else's appointment is invisible to the device.
    const theirs = await desk.scheduling.book({
      payload: {
        subject: other.subject,
        clinicianId: BRANDT,
        appointmentTypeId: followUp,
        start: "2026-06-05T07:00:00.000Z",
      },
    });
    await expect(app.slots({ ...moving, movingId: theirs.id })).rejects.toMatchObject({ status: 404 });
    await expect(app.cancel(theirs.id, theirs.revision)).rejects.toMatchObject({ status: 404 });
    expect((await app.appointments()).map((x) => x.id)).toEqual([mine.id]);

    // Within the cutoff the app can no longer cancel; the front desk can.
    t.clock.set("2026-06-03T12:00:00.000Z");
    try {
      await expect(app.cancel(mine.id, moved.revision)).rejects.toMatchObject({ status: 409 });
      expect((await app.appointments())[0]?.changeableUntil).toBeNull();
      // Check-in opens an hour before the start, needs the desk's code once the clinic asks for it.
      await expect(app.checkIn(mine.id, { expectedRevision: moved.revision })).rejects.toMatchObject({ status: 409 });
      t.clock.set(new Date(Date.parse(moved.start) - 30 * 60_000));
      const current = await admin.scheduling.settings();
      await admin.scheduling.updateSettings({ payload: { ...current, selfCheckInRequiresCode: true } });
      const { code, required, date } = await desk.scheduling.checkInCode();
      await expect(app.checkIn(mine.id, { expectedRevision: mine.revision, checkInCode: code })).rejects.toMatchObject({
        status: 409,
      });
      expect({ required, date, code: code.length }).toEqual({ required: true, date: "2026-06-04", code: 6 });
      expect((await desk.scheduling.checkInCode()).code).toBe(code);
      await expect(
        app.checkIn(mine.id, { expectedRevision: moved.revision, checkInCode: "nope" }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        app.checkIn(mine.id, {
          expectedRevision: moved.revision,
          checkInCode: code,
          contact: { phone: "555", email: "", expectedRevision: overview.contact.revision + 1 },
        }),
      ).rejects.toMatchObject({ status: 409 });
      const done = await app.checkIn(mine.id, {
        expectedRevision: moved.revision,
        checkInCode: code,
        reasonForVisit: "BP check and refill",
        contact: { phone: "+33 6 12 34 56 78", email: "eli@example.org", expectedRevision: overview.contact.revision },
      });
      expect(done).toMatchObject({ status: "checked_in", reasonForVisit: "BP check and refill" });
      expect(checkInAvailability(done, t.clock.now())).toBe("done");
      const row = (
        await desk.scheduling.listAppointments({
          query: { from: "2026-06-04T00:00:00.000Z", to: "2026-06-05T00:00:00.000Z" },
        })
      ).appointments.find((x) => x.id === mine.id);
      expect(row).toMatchObject({ checkInSource: "patient-app", encounterId: expect.any(String) });
      expect((await desk.clinician.listPatients()).patients.find((x) => x.subject === p.subject)).toMatchObject({
        phone: "+33 6 12 34 56 78",
        email: "eli@example.org",
      });
      const trail = await t.node.runEffect(orgRead(ORG, listAudit(ORG)));
      expect(trail.filter((e) => e.type === "patient-updated" && e.subject === p.subject)).toEqual([
        expect.objectContaining({
          actor: { kind: "patient", id: p.subject },
          details: { source: "self-check-in", fields: ["phone", "email"] },
        }),
      ]);
      await admin.scheduling.updateSettings({ payload: current });
    } finally {
      t.clock.set("2026-06-01T09:00:00.000Z");
    }
  });
});
