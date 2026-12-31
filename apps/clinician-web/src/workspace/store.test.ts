import { Digest, type ClinicianId, type RecordContent, type Subject } from "@glanis/domain";
import { describe, expect, it } from "vite-plus/test";
import { DraftAutosaver } from "../drafts/autosaver";
import { EncounterDocs } from "../encounters/registry";
import { OPENED_TTL_MS, WorkspaceStore } from "./store";

const maya = "subject-maya" as Subject;
const jonas = "subject-jonas" as Subject;
const content = { title: "Penicillin allergy" } as RecordContent;

const store = () =>
  new WorkspaceStore(
    () =>
      new DraftAutosaver({
        save: async () => ({ id: "d1", revision: Digest.make("A".repeat(64)) }),
        isTransient: () => false,
        describe: () => "failed",
      }),
    new EncounterDocs(() => {
      throw new Error("no encounter is open");
    }),
  );

it("remembers chart views independently until close or sign-out", () => {
  const w = store();
  w.openTab(maya, { section: "sharing" });
  w.openTab(jonas, { section: "notes" });
  w.openTab(maya, { section: "record", cat: "allergies", sort: "oldest" });
  expect(w.openTabs()).toEqual([maya, jonas]);
  expect(w.tabView(maya)).toEqual({ section: "record", cat: "allergies", sort: "oldest" });
  expect(w.tabView(jonas)).toEqual({ section: "notes" });
  w.closeTab(maya);
  expect(w.tabView(maya)).toEqual({});
  w.wipe();
  expect(w.tabView(jonas)).toEqual({});
});

describe("WorkspaceStore.openGuard", () => {
  it("lets a response store content while nothing was forgotten meanwhile", () => {
    const w = store();
    const current = w.openGuard(maya);
    expect(current()).toBe(true);
    w.forgetOpened(jonas);
    expect(current()).toBe(true);
  });

  it("drops a late response after its patient's content was forgotten, a lock or a sign-out", () => {
    const w = store();
    const switched = w.openGuard(maya);
    w.forgetOpened(maya);
    expect(switched()).toBe(false);
    // A new open after the switch is allowed again.
    expect(w.openGuard(maya)()).toBe(true);

    const locked = w.openGuard(maya);
    w.lock();
    expect(locked()).toBe(false);

    const signedOut = w.openGuard(jonas);
    w.wipe();
    expect(signedOut()).toBe(false);

    const cleared = w.openGuard(jonas);
    w.opened.set(
      `${jonas}/v1`,
      { content, author: { clinicianId: "clin-brandt" as ClinicianId, role: "physician" } },
      OPENED_TTL_MS,
    );
    w.clearOpened();
    expect(cleared()).toBe(false);
    expect(w.opened.size).toBe(0);
  });
});

describe("WorkspaceStore.cancelSignOffs", () => {
  it("stops a sign-off waiting on a save while the final flush still saves the draft", async () => {
    const w = store();
    const draft = w.draft(maya);
    draft.update({ title: "Reviewed" });
    const preparing = draft.prepareSignOff();
    w.cancelSignOffs();
    expect(await w.flushAll()).toBe(true);
    expect(await preparing).toBeNull();
    expect(draft.isClean).toBe(true);
  });
});
