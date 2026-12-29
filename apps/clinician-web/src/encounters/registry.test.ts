import type { Encounter } from "@glanis/api-contract";
import { RecordId, Subject, VersionId } from "@glanis/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { DocAutosaver, type Snapshot } from "./doc-autosaver";
import { EMPTY_DOCUMENTATION } from "./model";
import { type DocFor, type DocKind, EncounterDocs, snapshotOf } from "./registry";

const encounter = (revision: number, over: Partial<Encounter> = {}): Encounter => ({
  id: "e1",
  subject: Subject.make("s1"),
  patient: { subject: Subject.make("s1"), displayName: "Ada", birthDate: "1980-01-01", mrn: "M-1" },
  source: "front-desk",
  appointmentId: null,
  visitType: "follow-up",
  status: "in_progress",
  revision,
  clinician: null,
  rooming: {
    chiefComplaint: "Cough",
    vitals: { heightCm: 170, weightKg: 70, bmi: 24.2 },
    medicationReconciliation: [],
    allergyReview: { state: "not-reviewed", items: [], added: [] },
  },
  documentation: EMPTY_DOCUMENTATION,
  arrivedAt: "2026-12-11T08:00:00Z",
  roomedAt: null,
  startedAt: null,
  signedAt: null,
  signedBy: null,
  cancelledAt: null,
  cancelledBy: null,
  cancelReason: null,
  publishedVersionIds: [],
  addenda: [],
  updatedAt: "2026-12-11T08:00:00Z",
  ...over,
});

function setup() {
  const saves: { kind: DocKind; expected: number }[] = [];
  let revision = 1;
  const docs = new EncounterDocs(
    <K extends DocKind>(_id: string, kind: K) =>
      new DocAutosaver<DocFor<K>>({
        save: async (doc, expected) => {
          saves.push({ kind, expected });
          revision++;
          return { revision, doc, closed: false } as Snapshot<DocFor<K>>;
        },
        refetch: async () => snapshotOf(encounter(revision), kind),
        classify: () => "offline",
        describe: String,
        debounceMs: 100,
      }),
  );
  docs.bind("dr-a");
  const rooming = docs.get("e1", "rooming");
  const documentation = docs.get("e1", "documentation");
  docs.observe(encounter(1));
  return { docs, rooming, documentation, saves };
}

describe("EncounterDocs", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("ignores a blocked response older than the conflicting documentation", () => {
    const { docs, documentation } = setup();
    documentation.update((d) => ({ ...d, carePlan: "Local edit" }));
    docs.observe(encounter(3, { documentation: { ...EMPTY_DOCUMENTATION, carePlan: "New note" } }));
    expect(documentation.getState().theirs?.revision).toBe(3);
    docs.observe(encounter(2, { requiresNoteReset: true }));
    expect(docs.get("e1", "documentation")).toBe(documentation);
    expect(documentation.getState().doc?.carePlan).toBe("Local edit");
  });

  it("stops blocked documentation without replacing rooming or losing incomplete vitals", async () => {
    const { docs, rooming, documentation, saves } = setup();
    docs.keepIncompleteVitals("e1", { heightCm: "12." });
    rooming.update((d) => ({ ...d, chiefComplaint: "Headache" }));
    documentation.update((d) => ({ ...d, carePlan: "Blocked" }));
    docs.observe(encounter(1, { requiresNoteReset: true }));
    await vi.advanceTimersByTimeAsync(100);
    expect(saves).toEqual([{ kind: "rooming", expected: 1 }]);
    expect(docs.get("e1", "rooming")).toBe(rooming);
    expect(docs.incompleteVitals("e1")).toEqual({ heightCm: "12." });
    expect(docs.get("e1", "documentation").getState().doc).toBeNull();
  });

  it("removes withdrawn rooming references without discarding local edits", () => {
    const { docs, rooming } = setup();
    const recordId = RecordId.make("med");
    rooming.update((d) => ({
      ...d,
      chiefComplaint: "Headache",
      medicationReconciliation: [
        { recordId, versionId: VersionId.make("v1"), title: "Wrong patient", status: "taking" },
      ],
    }));
    docs.observe(encounter(2, { requiresNoteReset: true, withdrawnRecordIds: [recordId] }));
    docs.observe(encounter(3));
    expect(rooming.getState().doc).toMatchObject({ chiefComplaint: "Headache", medicationReconciliation: [] });
  });

  it("drops the server-computed BMI from the editable rooming part", () => {
    const { rooming } = setup();
    expect(rooming.getState().doc?.vitals).toEqual({ heightCm: 170, weightKg: 70 });
  });

  it("keeps the other part's revision current through observe", async () => {
    const { docs, rooming, documentation } = setup();
    rooming.update((d) => ({ ...d, chiefComplaint: "Cough, fever" }));
    await vi.advanceTimersByTimeAsync(100);
    const after = encounter(2, {
      rooming: { ...encounter(1).rooming, chiefComplaint: "Cough, fever" },
    });
    docs.observe(after);
    expect(documentation.getState().revision).toBe(2);
    expect(documentation.getState().status).toBe("saved");
  });

  it("lock pauses unsaved parts and drops saved ones; resume saves at once", async () => {
    const { docs, rooming, saves } = setup();
    rooming.update((d) => ({ ...d, chiefComplaint: "Headache" }));
    docs.lock();
    expect(docs.unsavedEncounters()).toEqual(["e1"]);
    // The saved documentation part was dropped: a fresh one is created on next use.
    expect(docs.get("e1", "documentation").getState().status).toBe("idle");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(saves).toHaveLength(0);
    docs.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toEqual([{ kind: "rooming", expected: 1 }]);
    expect(docs.unsavedEncounters()).toEqual([]);
  });

  it("binding another user wipes everything, the same user keeps it", () => {
    const { docs, rooming } = setup();
    rooming.update((d) => ({ ...d, chiefComplaint: "Back pain" }));
    docs.bind("dr-a");
    expect(docs.hasUnsaved("e1")).toBe(true);
    docs.bind("nurse-b");
    expect(docs.hasUnsaved("e1")).toBe(false);
    expect(docs.get("e1", "rooming")).not.toBe(rooming);
  });

  it("release keeps unsaved parts saving in the background", () => {
    const { docs, rooming, documentation } = setup();
    rooming.update((d) => ({ ...d, chiefComplaint: "Rash" }));
    docs.release("e1");
    expect(docs.get("e1", "rooming")).toBe(rooming);
    expect(docs.get("e1", "documentation")).not.toBe(documentation);
  });

  it("flushAll resolves true once everything is saved", async () => {
    const { docs, rooming } = setup();
    rooming.update((d) => ({ ...d, chiefComplaint: "Fatigue" }));
    await expect(docs.flushAll()).resolves.toBe(true);
  });

  it("lists encounters whose unsaved edits were closed under them as unresolved", () => {
    const { docs, documentation } = setup();
    documentation.update((d) => ({ ...d, carePlan: "late" }));
    expect(docs.unresolvedEncounters()).toEqual([]);
    docs.observe(encounter(5, { status: "signed" }));
    expect(docs.unresolvedEncounters()).toEqual(["e1"]);
    expect(docs.unsavedEncounters(true)).toEqual([]);
  });
});

it("keeps incomplete vitals across navigation and same-user unlock without sending them", async () => {
  const { docs, saves } = setup();
  docs.keepIncompleteVitals("e1", { heightCm: "12." });
  docs.release("e1");
  expect(docs.unsavedEncounters()).toEqual(["e1"]);
  expect(await docs.flushAll()).toBe(false);
  expect(saves).toEqual([]);
  docs.lock();
  docs.bind("dr-a");
  docs.resume();
  expect(docs.incompleteVitals("e1")).toEqual({ heightCm: "12." });
  docs.bind("dr-b");
  expect(docs.incompleteVitals("e1")).toEqual({});
  expect(docs.hasUnsaved("e1")).toBe(false);
});
