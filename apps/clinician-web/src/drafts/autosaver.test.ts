import { Digest } from "@glanis/domain";
import * as Data from "effect/Data";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { DraftAutosaver, type DraftFields } from "./autosaver";

const revision = Digest.make("A".repeat(64));
class Offline extends Data.TaggedError("Offline")<{ readonly message: string }> {}
class Refused extends Data.TaggedError("Refused")<{ readonly message: string }> {}

function setup() {
  const calls: { target: unknown; fields: DraftFields }[] = [];
  const pending: { resolve: (v: { id: string; revision: Digest }) => void; reject: (e: unknown) => void }[] = [];
  const autosaver = new DraftAutosaver({
    save: (target, fields) =>
      new Promise((resolve, reject) => {
        calls.push({ target, fields });
        pending.push({ resolve, reject });
      }),
    isTransient: (e) => e instanceof Offline,
    describe: (e) => (e as Error).message,
    debounceMs: 500,
  });
  const settle = async (outcome: { id: string; revision: Digest } | Error) => {
    const next = pending.shift();
    if (!next) throw new Error("no save in flight");
    if (outcome instanceof Error) next.reject(outcome);
    else next.resolve(outcome);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { autosaver, calls, pending, settle };
}

describe("DraftAutosaver", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("debounces edits into one create, then updates the same draft", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "B" });
    autosaver.update({ title: "BP review" });
    expect(autosaver.getState().status).toBe("dirty");
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ target: { clientDraftId: expect.any(String) }, fields: { title: "BP review" } });
    await settle({ id: "d1", revision });
    expect(autosaver.getState()).toMatchObject({ status: "saved", saved: { id: "d1", revision } });
    expect(autosaver.isClean).toBe(true);
    autosaver.update({ text: "Stable." });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls[1]).toMatchObject({ target: { id: "d1", revision }, fields: { title: "BP review", text: "Stable." } });
  });

  it("keeps one save in flight and saves edits made meanwhile afterwards", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "One" });
    await vi.advanceTimersByTimeAsync(500);
    autosaver.update({ title: "Two" });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toHaveLength(1);
    await settle({ id: "d1", revision });
    // The first save covered "One" only: the newer edit goes out next, to the same draft.
    expect(autosaver.getState().status).not.toBe("saved");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ target: { id: "d1", revision }, fields: { title: "Two" } });
    await settle({ id: "d1", revision });
    expect(autosaver.isClean).toBe(true);
  });

  it("goes offline on a transient failure, keeps the edit in memory and retries with backoff", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "Note" });
    await vi.advanceTimersByTimeAsync(500);
    await settle(new Offline({ message: "node unreachable" }));
    expect(autosaver.getState()).toMatchObject({ status: "offline", error: "node unreachable" });
    expect(autosaver.getState().fields.title).toBe("Note");
    expect(autosaver.hasUnsavedChanges).toBe(true);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await settle(new Offline({ message: "still down" }));
    // Backoff grows: the next retry is 4 s away.
    await vi.advanceTimersByTimeAsync(3_999);
    expect(calls).toHaveLength(2);
    // Connectivity returns: retrying now does not wait for the timer.
    autosaver.retryNow();
    expect(calls).toHaveLength(3);
    await settle({ id: "d1", revision });
    expect(autosaver.isClean).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(3);
  });

  it("replays the original create after a lost reply, then saves newer edits against the acknowledged revision", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "Original" });
    await vi.advanceTimersByTimeAsync(500);
    await settle(new Offline({ message: "response lost" }));
    autosaver.update({ title: "Edited offline" });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls[1]).toEqual(calls[0]);
    await settle({ id: "d1", revision });
    expect(calls[2]).toMatchObject({ target: { id: "d1", revision }, fields: { title: "Edited offline" } });
    const next = Digest.make("B".repeat(64));
    await settle({ id: "d1", revision: next });
    expect(autosaver.getState().saved?.revision).toBe(next);
    autosaver.reset();
    autosaver.update({ title: "Another draft" });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls[3]?.target).not.toEqual(calls[0]?.target);
  });

  it("stops on a refusal until edited or retried", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "Note" });
    await vi.advanceTimersByTimeAsync(500);
    await settle(new Refused({ message: "invalid" }));
    expect(autosaver.getState().status).toBe("error");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
    autosaver.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    await settle(new Refused({ message: "invalid" }));
    autosaver.update({ title: "Shorter note" });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toHaveLength(3);
  });

  it("does not save a draft without a title", async () => {
    const { autosaver, calls } = setup();
    autosaver.update({ text: "No title yet" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toHaveLength(0);
    expect(await autosaver.flush()).toBe(false);
  });

  it("flush saves at once and reports whether the server holds the latest edit", async () => {
    const { autosaver, calls, pending } = setup();
    autosaver.update({ title: "Sign me off" });
    const flushed = autosaver.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    pending.shift()?.resolve({ id: "d9", revision });
    expect(await flushed).toBe(true);
    expect(autosaver.getState().saved?.id).toBe("d9");

    autosaver.update({ title: "Changed" });
    const failed = autosaver.flush();
    await vi.advanceTimersByTimeAsync(0);
    pending.shift()?.reject(new Offline({ message: "down" }));
    expect(await failed).toBe(false);
  });

  it.each(["switch", "lock", "dispose"])("cancels delayed sign-off after %s", async (action) => {
    const { autosaver, settle } = setup();
    autosaver.update({ title: "Reviewed" });
    const preparing = autosaver.prepareSignOff();
    if (action === "switch") {
      autosaver.load({ id: "d2", revision }, { category: "conditions", labels: [], title: "Other", text: "" });
    } else if (action === "lock") {
      autosaver.pause();
      autosaver.resume();
    } else autosaver.dispose();
    await settle({ id: "d1", revision });
    expect(await preparing).toBeNull();
    if (action === "lock") expect(await autosaver.prepareSignOff()).toEqual({ id: "d1", revision });
  });

  it("cancels a pending sign-off when the session starts ending, while the save still completes", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "Reviewed" });
    const preparing = autosaver.prepareSignOff();
    const flushing = autosaver.flush();
    await vi.advanceTimersByTimeAsync(0);
    autosaver.cancelSignOff();
    await settle({ id: "d1", revision });
    expect(await preparing).toBeNull();
    expect(await flushing).toBe(true);
    expect(calls).toHaveLength(1);
    expect(autosaver.isClean).toBe(true);
  });

  it("saves local edits under a new create id after an ambiguous create conflicts", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "Original" });
    await vi.advanceTimersByTimeAsync(500);
    await settle(new Offline({ message: "lost response" }));
    autosaver.update({ title: "Keep this" });
    await vi.advanceTimersByTimeAsync(500);
    await settle(new Refused({ message: "already signed" }));
    expect(autosaver.getState()).toMatchObject({ status: "error", saved: null });
    autosaver.saveCopy();
    await vi.advanceTimersByTimeAsync(500);
    expect(calls[2]?.target).not.toEqual(calls[0]?.target);
    expect(calls[2]?.fields.title).toBe("Keep this");
  });

  it("ignores a save that finishes after switching to another draft", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "First" });
    await vi.advanceTimersByTimeAsync(500);
    autosaver.load({ id: "d2", revision }, { category: "conditions", labels: [], title: "Second", text: "" });
    await settle({ id: "d1", revision });
    expect(autosaver.getState()).toMatchObject({ saved: { id: "d2", revision }, status: "saved" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toHaveLength(1);
  });

  it("sends nothing while paused (locked), and saves the kept edit on resume", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "Note" });
    await vi.advanceTimersByTimeAsync(500);
    await settle(new Offline({ message: "node unreachable" }));
    autosaver.pause();
    // Neither the backoff timer, the online event's retry nor a new debounce sends anything.
    await vi.advanceTimersByTimeAsync(60_000);
    autosaver.retryNow();
    expect(calls).toHaveLength(1);
    expect(autosaver.hasUnsavedChanges).toBe(true);
    autosaver.resume();
    expect(calls).toHaveLength(2);
    await settle({ id: "d1", revision });
    expect(autosaver.isClean).toBe(true);
  });
});
