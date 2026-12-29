import type { Appointment, EncounterStatus, TrackerRow } from "@glanis/api-contract";
import { describe, expect, it } from "vite-plus/test";
import { ageOf, byStage, leftOpen, minutesSince, stageOf, tellApart, workingDay } from "./today";

const appointment = (id: string, over: Partial<Appointment> = {}) =>
  ({
    id,
    subject: id,
    patientName: id,
    start: "2026-06-10T10:00:00.000Z",
    status: "scheduled",
    encounterId: null,
    visit: null,
    checkedInAt: null,
    ...over,
  }) as Appointment;
const visiting = (
  id: string,
  status: EncounterStatus,
  over: Partial<Appointment> = {},
  roomedAt: string | null = null,
) =>
  appointment(id, {
    status: "checked_in",
    encounterId: `enc-${id}`,
    checkedInAt: "2026-06-10T09:50:00.000Z",
    visit: { status, roomingStarted: false, roomedAt, misfiled: false },
    ...over,
  });

describe("today's stages", () => {
  it("follows the visit, and drops patients who need nothing more", () => {
    expect(stageOf(appointment("a"))).toBe("expected");
    expect(stageOf(visiting("a", "arrived"))).toBe("waiting");
    expect(stageOf(visiting("a", "roomed"))).toBe("ready");
    expect(stageOf(visiting("a", "in_progress"))).toBe("started");
    expect(stageOf(visiting("a", "signed"))).toBe("done");
    // The appointment stays checked in when its visit is abandoned.
    expect(stageOf(visiting("a", "cancelled"))).toBeNull();
    expect(stageOf(appointment("a", { status: "no_show" }))).toBeNull();
    expect(stageOf(appointment("a", { status: "cancelled" }))).toBeNull();
  });

  it("puts whoever has waited longest in their stage first, whatever their appointment time", () => {
    const stages = byStage([
      visiting("early-slot", "arrived", { checkedInAt: "2026-06-10T09:55:00.000Z" }),
      visiting("came-first", "arrived", {
        start: "2026-06-10T11:00:00.000Z",
        checkedInAt: "2026-06-10T09:30:00.000Z",
      }),
      visiting("roomed-late", "roomed", {}, "2026-06-10T10:20:00.000Z"),
      visiting("roomed-first", "roomed", {}, "2026-06-10T10:05:00.000Z"),
    ]);
    expect(stages.waiting.map((a) => a.id)).toEqual(["came-first", "early-slot"]);
    expect(stages.ready.map((a) => a.id)).toEqual(["roomed-first", "roomed-late"]);
  });

  it("keeps patients who are here on the list across midnight", () => {
    const evening = "2026-06-09T23:30:00.000Z";
    const tomorrow = "2026-06-11T00:10:00.000Z";
    const day = { from: "2026-06-10T00:00:00.000Z", to: "2026-06-11T00:00:00.000Z" };
    const kept = (time: string, around: Appointment[]) =>
      workingDay(around, day, Date.parse(`2026-06-10T${time}Z`)).map((a) => a.id);
    const sinceEvening = visiting("since-evening", "arrived", {
      start: evening,
      checkedInAt: "2026-06-09T23:20:00.000Z",
    });
    const today = appointment("today", { start: "2026-06-10T09:00:00.000Z" });
    expect(
      kept("00:10:00", [
        visiting("morning", "signed", { start: "2026-06-09T09:00:00.000Z", checkedInAt: "2026-06-09T09:00:00.000Z" }),
        appointment("not-here", { start: evening }),
        visiting("came-after-midnight", "arrived", { start: evening, checkedInAt: "2026-06-10T00:05:00.000Z" }),
        sinceEvening,
        today,
      ]),
    ).toEqual(["came-after-midnight", "since-evening", "today"]);
    expect(
      kept("23:55:00", [
        sinceEvening,
        today,
        appointment("not-here-yet", { start: tomorrow }),
        visiting("early", "arrived", { start: tomorrow, checkedInAt: "2026-06-10T23:50:00.000Z" }),
      ]),
    ).toEqual(["today", "early"]);
  });

  it("lists as left open only visits from an earlier day", () => {
    const rows = [
      { id: "enc-a", arrivedAt: "2026-06-09T23:50:00.000Z" },
      { id: "enc-old", arrivedAt: "2026-06-09T10:00:00.000Z" },
      { id: "enc-just-in", arrivedAt: "2026-06-10T10:00:00.000Z" },
    ] as TrackerRow[];
    expect(leftOpen(rows, [visiting("a", "arrived")], "2026-06-10T00:00:00.000Z").map((r) => r.id)).toEqual([
      "enc-old",
    ]);
  });
});

it("tells apart two patients with one name, not one patient's two appointments", () => {
  const row = (subject: string, patientName: string, birthDate: string) => ({ subject, patientName, birthDate });
  const rows = [
    row("1", "Maya Day", "1990-01-01"),
    row("2", "maya day ", "1985-05-05"),
    row("3", "Noor Haddad", "1970-01-01"),
    row("3", "Noor Haddad", "1970-01-01"),
    row("4", "Ana Ruiz", "2000-02-02"),
    row("5", "Ana Ruiz", "2000-02-02"),
  ];
  expect(rows.map(tellApart(rows))).toEqual(["birthDate", "birthDate", null, null, "mrn", "mrn"]);
});

it("counts waiting minutes and whole years", () => {
  const now = Date.parse("2026-06-10T10:00:59.000Z");
  expect(minutesSince("2026-06-10T09:46:00.000Z", now)).toBe(14);
  expect(minutesSince("2026-06-10T10:01:30.000Z", now)).toBe(0);
  expect(ageOf("1990-06-10", new Date(2026, 5, 10))).toBe(36);
  expect(ageOf("1990-06-11", new Date(2026, 5, 10))).toBe(35);
});
