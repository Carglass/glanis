import * as Data from "effect/Data";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { FailureKind } from "../api/failure";
import { DocAutosaver, type Snapshot } from "./doc-autosaver";

interface Doc {
  readonly text: string;
}

class Fail extends Data.TaggedError("Fail")<{ readonly kind: FailureKind }> {}

function setup(initial: Snapshot<Doc> = { revision: 1, doc: { text: "" }, closed: false }) {
  const calls: { doc: Doc; expected: number }[] = [];
  const pending: { resolve: (s: Snapshot<Doc>) => void; reject: (e: unknown) => void }[] = [];
  let server: Snapshot<Doc> = initial;
  const refetch = vi.fn(async () => server);
  const saver = new DocAutosaver<Doc>({
    save: (doc, expected) =>
      new Promise((resolve, reject) => {
        calls.push({ doc, expected });
        pending.push({ resolve, reject });
      }),
    refetch,
    classify: (e) => (e instanceof Fail ? e.kind : "offline"),
    describe: (e) => (e as Error).message,
    debounceMs: 500,
  });
  saver.load(initial);
  const settle = async (outcome: Snapshot<Doc> | Error) => {
    const next = pending.shift();
    if (!next) throw new Error("no save in flight");
    if (outcome instanceof Error) next.reject(outcome);
    else next.resolve(outcome);
    await vi.advanceTimersByTimeAsync(0);
  };
  const setServer = (s: Snapshot<Doc>) => {
    server = s;
  };
  return { saver, calls, settle, refetch, setServer };
}

const snap = (revision: number, text: string, closed = false): Snapshot<Doc> => ({
  revision,
  doc: { text },
  closed,
});

describe("DocAutosaver", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("debounces edits and saves them at the current revision", async () => {
    const { saver, calls, settle } = setup();
    saver.update(() => ({ text: "a" }));
    saver.update(() => ({ text: "ab" }));
    expect(saver.getState().status).toBe("dirty");
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toEqual([{ doc: { text: "ab" }, expected: 1 }]);
    await settle(snap(2, "ab"));
    expect(saver.getState()).toMatchObject({ status: "saved", revision: 2 });
  });

  it("keeps one save in flight and sends edits made meanwhile next, at the new revision", async () => {
    const { saver, calls, settle } = setup();
    saver.update(() => ({ text: "one" }));
    await vi.advanceTimersByTimeAsync(500);
    saver.update(() => ({ text: "two" }));
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toHaveLength(1);
    await settle(snap(2, "one"));
    expect(saver.hasUnsavedChanges).toBe(true);
    expect(calls[1]).toEqual({ doc: { text: "two" }, expected: 2 });
    await settle(snap(3, "two"));
    expect(saver.getState().status).toBe("saved");
  });

  it("replays the very same write after a network failure before newer edits", async () => {
    const { saver, calls, settle } = setup();
    saver.update(() => ({ text: "first" }));
    await vi.advanceTimersByTimeAsync(500);
    await settle(new Fail({ kind: "offline" }));
    expect(saver.getState().status).toBe("offline");
    saver.update(() => ({ text: "second" }));
    await vi.advanceTimersByTimeAsync(500);
    expect(calls[1]).toEqual({ doc: { text: "first" }, expected: 1 });
    await settle(snap(2, "first"));
    expect(calls[2]).toEqual({ doc: { text: "second" }, expected: 2 });
  });

  it("holds edits on a 401 and sends nothing until the same user resumes", async () => {
    const { saver, calls, settle } = setup();
    saver.update(() => ({ text: "note" }));
    await vi.advanceTimersByTimeAsync(500);
    await settle(new Fail({ kind: "unauthenticated" }));
    expect(saver.getState().status).toBe("held");
    saver.pause();
    saver.update(() => ({ text: "note more" }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
    expect(saver.getState().doc).toEqual({ text: "note more" });
    saver.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[1]).toEqual({ doc: { text: "note more" }, expected: 1 });
  });

  it("does not save while paused (locked) and saves at once on resume", async () => {
    const { saver, calls } = setup();
    saver.update(() => ({ text: "x" }));
    saver.pause();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toHaveLength(0);
    expect(await saver.flush()).toBe(false);
    saver.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
  });

  it("re-sends automatically when only the other part moved the revision", async () => {
    const { saver, calls, settle, setServer, refetch } = setup();
    saver.update(() => ({ text: "mine" }));
    await vi.advanceTimersByTimeAsync(500);
    // A nurse saved rooming meanwhile: revision 2, this part unchanged.
    setServer(snap(2, ""));
    await settle(new Fail({ kind: "conflict" }));
    expect(refetch).toHaveBeenCalledOnce();
    expect(calls[1]).toEqual({ doc: { text: "mine" }, expected: 2 });
    await settle(snap(3, "mine"));
  });

  it("asks the user when someone else changed this part, and keeps mine on request", async () => {
    const { saver, calls, settle, setServer } = setup();
    saver.update(() => ({ text: "mine" }));
    await vi.advanceTimersByTimeAsync(500);
    setServer(snap(2, "theirs"));
    await settle(new Fail({ kind: "conflict" }));
    expect(saver.getState()).toMatchObject({ status: "conflict", theirs: { revision: 2, doc: { text: "theirs" } } });
    expect(await saver.flush()).toBe(false);
    saver.keepMine();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[1]).toEqual({ doc: { text: "mine" }, expected: 2 });
  });

  it("takes theirs on request, dropping local edits", async () => {
    const { saver, settle, setServer } = setup();
    saver.update(() => ({ text: "mine" }));
    await vi.advanceTimersByTimeAsync(500);
    setServer(snap(2, "theirs"));
    await settle(new Fail({ kind: "conflict" }));
    saver.takeTheirs();
    expect(saver.getState()).toMatchObject({ status: "saved", doc: { text: "theirs" }, revision: 2 });
    expect(saver.hasUnsavedChanges).toBe(false);
  });

  it("recognises an ambiguous write that had landed when the replay meets a 409", async () => {
    const { saver, settle, setServer } = setup();
    saver.update(() => ({ text: "landed" }));
    await vi.advanceTimersByTimeAsync(500);
    await settle(new Fail({ kind: "offline" }));
    setServer(snap(2, "landed"));
    await vi.advanceTimersByTimeAsync(2_000);
    await settle(new Fail({ kind: "conflict" }));
    expect(saver.getState()).toMatchObject({ status: "saved", revision: 2 });
  });

  it("reports closed when the encounter was signed meanwhile, keeping the text for copying", async () => {
    const { saver, settle, setServer } = setup();
    saver.update(() => ({ text: "late edit" }));
    await vi.advanceTimersByTimeAsync(500);
    setServer(snap(5, "", true));
    await settle(new Fail({ kind: "conflict" }));
    expect(saver.getState()).toMatchObject({ status: "closed", doc: { text: "late edit" } });
    saver.update(() => ({ text: "ignored" }));
    expect(saver.getState().doc).toEqual({ text: "late edit" });
  });

  it("hydrate ignores stale reads, advances on unchanged parts and loads others' changes when clean", () => {
    const { saver } = setup(snap(3, "a"));
    expect(saver.hydrate(snap(2, "old"))).toBe("ignored");
    expect(saver.hydrate(snap(4, "a"))).toBe("advanced");
    expect(saver.getState().revision).toBe(4);
    expect(saver.hydrate(snap(5, "b"))).toBe("loaded");
    expect(saver.getState().doc).toEqual({ text: "b" });
    saver.update(() => ({ text: "b+" }));
    expect(saver.hydrate(snap(6, "c"))).toBe("conflict");
    expect(saver.getState().doc).toEqual({ text: "b+" });
  });

  it("keeps theirs on the newest copy in a conflict, even when the node returns to the base", () => {
    const { saver } = setup(snap(1, "a"));
    saver.update(() => ({ text: "mine" }));
    expect(saver.hydrate(snap(3, "b"))).toBe("conflict");
    // A delayed older read never replaces the newer conflicting copy.
    expect(saver.hydrate(snap(2, "older"))).toBe("ignored");
    expect(saver.getState().theirs).toMatchObject({ revision: 3, doc: { text: "b" } });
    // Someone restored the base: theirs follows, mine is kept until the user chooses.
    expect(saver.hydrate(snap(4, "a"))).toBe("advanced");
    expect(saver.getState()).toMatchObject({ status: "conflict", doc: { text: "mine" }, theirs: { revision: 4 } });
    saver.takeTheirs();
    expect(saver.getState()).toMatchObject({ status: "saved", doc: { text: "a" }, revision: 4 });
  });

  it("retries with backoff when the read after a 409 fails transiently", async () => {
    const { saver, calls, settle, refetch } = setup();
    saver.update(() => ({ text: "mine" }));
    await vi.advanceTimersByTimeAsync(500);
    refetch.mockRejectedValueOnce(new Fail({ kind: "offline" }));
    await settle(new Fail({ kind: "conflict" }));
    expect(saver.getState().status).toBe("offline");
    expect(saver.getState().retryAt).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toHaveLength(2);
  });

  it("prepareSign refuses when the session paused or an edit happened while flushing", async () => {
    const { saver, settle } = setup();
    saver.update(() => ({ text: "x" }));
    const first = saver.prepareSign();
    await vi.advanceTimersByTimeAsync(0);
    saver.update(() => ({ text: "xy" }));
    await settle(snap(2, "x"));
    await settle(snap(3, "xy"));
    expect(await first).toBeNull();

    const second = saver.prepareSign();
    saver.cancelSignOff();
    expect(await second).toBeNull();

    // Locked and unlocked while the flush was in flight: nobody reviewed what is there now.
    saver.update(() => ({ text: "xyz" }));
    const third = saver.prepareSign();
    await vi.advanceTimersByTimeAsync(0);
    saver.pause();
    saver.resume();
    await settle(snap(4, "xyz"));
    expect(await third).toBeNull();

    expect(await saver.prepareSign()).toBe(4);
  });
});
