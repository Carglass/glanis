import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DraftAutosaver, type DraftFields } from "./autosaver";

class Offline extends Error {}
class Refused extends Error {}

function setup() {
  const calls: { draftId: string | null; fields: DraftFields }[] = [];
  const pending: { resolve: (v: { id: string }) => void; reject: (e: unknown) => void }[] = [];
  const save = vi.fn(
    (draftId: string | null, fields: DraftFields) =>
      new Promise<{ id: string }>((resolve, reject) => {
        calls.push({ draftId, fields });
        pending.push({ resolve, reject });
      }),
  );
  const autosaver = new DraftAutosaver({
    save,
    isTransient: (e) => e instanceof Offline,
    describe: (e) => (e as Error).message,
    debounceMs: 500,
  });
  const settle = async (outcome: { id: string } | Error) => {
    const next = pending.shift();
    if (!next) throw new Error("no save in flight");
    if (outcome instanceof Error) next.reject(outcome);
    else next.resolve(outcome);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { autosaver, save, calls, pending, settle };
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
    expect(calls[0]).toMatchObject({ draftId: null, fields: { title: "BP review" } });
    await settle({ id: "d1" });
    expect(autosaver.getState()).toMatchObject({ status: "saved", draftId: "d1" });
    expect(autosaver.isClean).toBe(true);
    autosaver.update({ text: "Stable." });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls[1]).toMatchObject({ draftId: "d1", fields: { title: "BP review", text: "Stable." } });
  });

  it("keeps one save in flight and saves edits made meanwhile afterwards", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "One" });
    await vi.advanceTimersByTimeAsync(500);
    autosaver.update({ title: "Two" });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toHaveLength(1);
    await settle({ id: "d1" });
    // The first save covered "One" only: the newer edit goes out next, to the same draft.
    expect(autosaver.getState().status).not.toBe("saved");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ draftId: "d1", fields: { title: "Two" } });
    await settle({ id: "d1" });
    expect(autosaver.isClean).toBe(true);
  });

  it("goes offline on a transient failure, keeps the edit in memory and retries with backoff", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "Note" });
    await vi.advanceTimersByTimeAsync(500);
    await settle(new Offline("node unreachable"));
    expect(autosaver.getState()).toMatchObject({ status: "offline", error: "node unreachable" });
    expect(autosaver.getState().fields.title).toBe("Note");
    expect(autosaver.hasUnsavedChanges).toBe(true);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await settle(new Offline("still down"));
    // Backoff grows: the next retry is 4 s away.
    await vi.advanceTimersByTimeAsync(3_999);
    expect(calls).toHaveLength(2);
    // Connectivity returns: retrying now does not wait for the timer.
    autosaver.retryNow();
    expect(calls).toHaveLength(3);
    await settle({ id: "d1" });
    expect(autosaver.isClean).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(3);
  });

  it("stops on a refusal until edited or retried", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "Note" });
    await vi.advanceTimersByTimeAsync(500);
    await settle(new Refused("invalid"));
    expect(autosaver.getState().status).toBe("error");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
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
    pending.shift()?.resolve({ id: "d9" });
    expect(await flushed).toBe(true);
    expect(autosaver.getState().draftId).toBe("d9");

    autosaver.update({ title: "Changed" });
    const failed = autosaver.flush();
    await vi.advanceTimersByTimeAsync(0);
    pending.shift()?.reject(new Offline("down"));
    expect(await failed).toBe(false);
  });

  it("ignores a save that finishes after switching to another draft", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "First" });
    await vi.advanceTimersByTimeAsync(500);
    autosaver.load("d2", { category: "conditions", labels: [], title: "Second", text: "" });
    await settle({ id: "d1" });
    expect(autosaver.getState()).toMatchObject({ draftId: "d2", status: "saved" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toHaveLength(1);
  });

  it("sends nothing while paused (locked), and saves the kept edit on resume", async () => {
    const { autosaver, calls, settle } = setup();
    autosaver.update({ title: "Note" });
    await vi.advanceTimersByTimeAsync(500);
    await settle(new Offline("node unreachable"));
    autosaver.pause();
    // Neither the backoff timer, the online event's retry nor a new debounce sends anything.
    await vi.advanceTimersByTimeAsync(60_000);
    autosaver.retryNow();
    expect(calls).toHaveLength(1);
    expect(autosaver.hasUnsavedChanges).toBe(true);
    autosaver.resume();
    expect(calls).toHaveLength(2);
    await settle({ id: "d1" });
    expect(autosaver.isClean).toBe(true);
  });
});
