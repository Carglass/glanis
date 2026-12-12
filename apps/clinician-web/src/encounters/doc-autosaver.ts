import type { FailureKind } from "../api/failure";
import { sameJson } from "./model";

/**
 * Autosave for one part of an encounter (rooming or documentation), resilient to the network and to
 * the session changing under it. The same guarantees as the note `DraftAutosaver`:
 *
 * - Nothing is written to browser storage: unsaved edits live in this object only, and the node's
 *   copy is the durable one.
 * - One save is in flight at a time. Edits made meanwhile go out in the next round.
 * - Every save carries `expectedRevision`. After an ambiguous network failure the very same write is
 *   replayed before newer edits; the node acknowledges identical content at a stale revision, so a
 *   save that did land is not mistaken for a conflict.
 * - A transient failure keeps the edits and retries with backoff (and at once on `retryNow`).
 * - A 401 (the session ended, or the cookie now belongs to someone else) holds the edits: nothing is
 *   sent until `resume`, which the session calls only when the same user unlocks.
 * - `pause` (lock) stops sending. `prepareSign` refuses across a pause, a `cancelSignOff`, or an edit
 *   made while it was flushing, so a sign-off never approves something other than what was reviewed.
 *
 * Both parts share the encounter's single revision. A 409 is resolved by refetching: when this
 * part's server copy is still the one the edits started from (someone saved the *other* part), the
 * edits are re-sent at the new revision automatically; when it changed, the user chooses theirs or
 * mine; when the encounter was signed or cancelled meanwhile, the edits can no longer be saved.
 */
export type DocSaveStatus =
  /** Nothing loaded yet. */
  | "idle"
  | "saved"
  /** Edited, waiting for the debounce. */
  | "dirty"
  | "saving"
  /** Transient failure: kept in memory, retrying. */
  | "offline"
  /** The session ended: kept in memory until the same user unlocks. */
  | "held"
  /** Someone else changed this part: choose theirs or mine. */
  | "conflict"
  /** The encounter was signed or cancelled meanwhile: these edits cannot be saved. */
  | "closed"
  /** Refused (forbidden, invalid): kept in memory until edited or retried. */
  | "error";

export interface Snapshot<T> {
  /** The encounter's revision. */
  readonly revision: number;
  /** This part, as the node holds it at that revision. */
  readonly doc: T;
  /** Signed or cancelled: no part can change any more. */
  readonly closed: boolean;
}

export interface DocState<T> {
  readonly doc: T | null;
  /** The encounter revision this part was last verified at. */
  readonly revision: number | null;
  readonly status: DocSaveStatus;
  readonly savedAt: number | null;
  readonly error: string | null;
  readonly retryAt: number | null;
  /** The node's copy, while in `conflict`. */
  readonly theirs: Snapshot<T> | null;
}

export interface DocAutosaverOptions<T> {
  readonly save: (doc: T, expectedRevision: number) => Promise<Snapshot<T>>;
  /** Reads the encounter again (after a 409). */
  readonly refetch: () => Promise<Snapshot<T>>;
  readonly classify: (error: unknown) => FailureKind;
  readonly describe: (error: unknown) => string;
  readonly debounceMs?: number;
  readonly now?: () => number;
}

const RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000];
/** Automatic re-sends after 409s caused by the other part, before asking the user. */
const MAX_REBASES = 3;

interface Attempt<T> {
  readonly local: number;
  readonly doc: T;
  readonly expected: number;
}

export class DocAutosaver<T> {
  private state: DocState<T> = {
    doc: null,
    revision: null,
    status: "idle",
    savedAt: null,
    error: null,
    retryAt: null,
    theirs: null,
  };
  /** The node's copy of this part the local edits started from. */
  private base: T | null = null;
  /** Bumped on every local edit; a save covers the edit it started from. */
  private local = 0;
  private savedLocal = 0;
  private uncertain: Attempt<T> | undefined;
  private inFlight: Promise<void> | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private rebases = 0;
  private generation = 0;
  private paused = false;
  private disposed = false;
  private signEpoch = 0;
  private readonly listeners = new Set<() => void>();
  private readonly debounceMs: number;
  private readonly now: () => number;

  constructor(private readonly options: DocAutosaverOptions<T>) {
    this.debounceMs = options.debounceMs ?? 1_000;
    this.now = options.now ?? Date.now;
  }

  getState = (): DocState<T> => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Edits the node does not hold yet. */
  get hasUnsavedChanges(): boolean {
    return this.state.doc !== null && this.local !== this.savedLocal;
  }

  /** Changes whenever the local copy changes (an edit, or the node's copy loaded over it). */
  get changeMark(): number {
    return this.local;
  }

  /** The node holds exactly what is on screen. */
  get isClean(): boolean {
    return this.state.doc !== null && !this.hasUnsavedChanges && this.state.status === "saved";
  }

  /** Replaces the local copy with the node's. */
  load(snapshot: Snapshot<T>): void {
    this.cancelTimers();
    this.generation++;
    this.uncertain = undefined;
    this.attempts = 0;
    this.rebases = 0;
    this.local++;
    this.savedLocal = this.local;
    this.base = snapshot.doc;
    this.set({
      doc: snapshot.doc,
      revision: snapshot.revision,
      status: snapshot.closed ? "closed" : "saved",
      savedAt: this.now(),
      error: null,
      retryAt: null,
      theirs: null,
    });
  }

  /**
   * Offers the node's copy from any read or mutation response. An older revision is ignored (a stale
   * read never replaces newer data). A newer one with this part unchanged only advances the revision;
   * a changed part replaces the local copy when nothing is unsaved, and is a conflict otherwise.
   */
  hydrate(snapshot: Snapshot<T>): "loaded" | "advanced" | "conflict" | "closed" | "ignored" {
    if (this.disposed) return "ignored";
    if (this.state.doc === null) {
      this.load(snapshot);
      return "loaded";
    }
    // The newest copy seen so far, the conflicting one included: a delayed older read never wins.
    const current = Math.max(this.state.revision ?? 0, this.state.theirs?.revision ?? 0);
    if (snapshot.revision <= current || this.inFlight) return "ignored";
    if (snapshot.closed) {
      if (!this.hasUnsavedChanges) {
        this.load(snapshot);
        return "loaded";
      }
      this.cancelTimers();
      this.uncertain = undefined;
      this.set({ status: "closed", revision: snapshot.revision, error: null, retryAt: null });
      return "closed";
    }
    if (this.base !== null && sameJson(snapshot.doc, this.base)) {
      // In a conflict, "theirs" must stay the latest copy (here, back to the base); the edits stay.
      this.set(
        this.state.status === "conflict"
          ? { revision: snapshot.revision, theirs: snapshot }
          : { revision: snapshot.revision },
      );
      return "advanced";
    }
    if (!this.hasUnsavedChanges) {
      this.load(snapshot);
      return "loaded";
    }
    this.toConflict(snapshot, null);
    return "conflict";
  }

  update(change: (doc: T) => T): void {
    const doc = this.state.doc;
    if (doc === null || this.disposed || this.state.status === "closed") return;
    const next = change(doc);
    if (next === doc) return;
    this.local++;
    // A conflict or a held session stays visible: editing does not resolve it.
    const keep = this.state.status === "conflict" || this.state.status === "held";
    this.set({ doc: next, status: keep ? this.state.status : "dirty", error: keep ? this.state.error : null });
    if (keep || this.paused) return;
    this.clearRetry();
    this.schedule(this.debounceMs);
  }

  /** Saves now. Resolves `true` when nothing is left unsaved. */
  async flush(): Promise<boolean> {
    if (this.debounce !== undefined) clearTimeout(this.debounce);
    this.debounce = undefined;
    for (let i = 0; i < 2 + MAX_REBASES; i++) {
      if (this.inFlight) await this.inFlight;
      if (!this.hasUnsavedChanges) return true;
      if (this.paused || this.disposed || this.stuck()) return false;
      this.clearRetry();
      await this.saveRound();
      if (this.state.status === "offline" || this.state.status === "error" || this.stuck()) return false;
    }
    return !this.hasUnsavedChanges;
  }

  /**
   * Everything saved, with no edit made and no lock, unlock or session end in between: returns the
   * revision verified for this part. `null` means "not now".
   */
  async prepareSign(): Promise<number | null> {
    if (this.paused || this.disposed) return null;
    const epoch = this.signEpoch;
    const reviewed = this.local;
    if (!(await this.flush())) return null;
    if (epoch !== this.signEpoch || reviewed !== this.local || this.disposed || this.paused) return null;
    return this.state.revision;
  }

  /** Retries at once (manual retry, back online). */
  retryNow(): void {
    if (this.paused || this.disposed) return;
    const s = this.state.status;
    if (s !== "offline" && s !== "error" && s !== "held") return;
    this.clearRetry();
    if (s === "held") this.set({ status: "dirty", error: null });
    void this.saveRound();
  }

  /** Conflict: keep the node's copy (local edits are dropped). */
  takeTheirs(): void {
    const theirs = this.state.theirs;
    if (this.state.status !== "conflict" || !theirs) return;
    this.load(theirs);
  }

  /** Conflict: keep the local copy and save it over the node's newer one. */
  keepMine(): void {
    const theirs = this.state.theirs;
    if (this.state.status !== "conflict" || !theirs) return;
    this.uncertain = undefined;
    this.rebases = 0;
    this.base = theirs.doc;
    this.set({ revision: theirs.revision, status: "dirty", error: null, theirs: null });
    if (!this.paused) this.schedule(0);
  }

  /** A sign-off waiting on a save must not go out any more (the session is ending). */
  cancelSignOff(): void {
    this.signEpoch++;
  }

  /** Stops sending (the workspace locked). Edits stay in memory. */
  pause(): void {
    this.signEpoch++;
    this.paused = true;
    this.cancelTimers();
  }

  /** The same user unlocked: saves anything waiting at once. */
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (!this.hasUnsavedChanges) return;
    const s = this.state.status;
    if (s === "conflict" || s === "closed") return;
    if (s === "held") this.set({ status: "dirty", error: null });
    void this.saveRound();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimers();
    this.listeners.clear();
  }

  private stuck(): boolean {
    const s = this.state.status;
    return s === "conflict" || s === "closed" || s === "held";
  }

  private schedule(delay: number): void {
    if (this.debounce !== undefined) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      void this.saveRound();
    }, delay);
  }

  private saveRound(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const { doc, revision } = this.state;
    if (this.disposed || this.paused || doc === null || revision === null || !this.hasUnsavedChanges || this.stuck())
      return Promise.resolve();
    const generation = this.generation;
    const attempt: Attempt<T> = this.uncertain ?? { local: this.local, doc, expected: revision };
    this.set({ status: "saving" });
    this.inFlight = this.options
      .save(attempt.doc, attempt.expected)
      .then(
        (saved) => {
          if (generation !== this.generation || this.disposed) return;
          this.succeeded(saved, attempt);
        },
        async (error: unknown) => {
          if (generation !== this.generation || this.disposed) return;
          await this.failed(error, attempt, generation);
        },
      )
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  private succeeded(saved: Snapshot<T>, attempt: Attempt<T>): void {
    this.uncertain = undefined;
    this.attempts = 0;
    this.rebases = 0;
    this.base = saved.doc;
    this.savedLocal = Math.max(this.savedLocal, attempt.local);
    const clean = this.local === attempt.local;
    this.set({
      revision: saved.revision,
      status: clean ? "saved" : "dirty",
      savedAt: this.now(),
      error: null,
      retryAt: null,
      theirs: null,
    });
    if (!clean && !this.paused) this.schedule(0);
  }

  private async failed(error: unknown, attempt: Attempt<T>, generation: number): Promise<void> {
    const describe = this.options.describe(error);
    switch (this.options.classify(error)) {
      case "offline":
        // The write may have landed: replay it as is before anything newer.
        this.uncertain = attempt;
        this.backoff(describe);
        return;
      case "unauthenticated":
        // Refused before it was applied. The session locks; the same user's unlock resumes.
        this.uncertain = undefined;
        this.set({ status: "held", error: describe, retryAt: null });
        return;
      case "conflict":
        this.uncertain = undefined;
        await this.resolveConflict(attempt, describe, generation);
        return;
      default:
        this.uncertain = undefined;
        this.set({ status: "error", error: describe, retryAt: null });
    }
  }

  private async resolveConflict(attempt: Attempt<T>, describe: string, generation: number): Promise<void> {
    let fresh: Snapshot<T>;
    try {
      fresh = await this.options.refetch();
    } catch (error) {
      if (generation !== this.generation || this.disposed) return;
      // Could not even read: keep the edits and treat it like a transient failure (the retry's 409
      // reads again).
      const kind = this.options.classify(error);
      if (kind === "offline") this.backoff(this.options.describe(error));
      else
        this.set({
          status: kind === "unauthenticated" ? "held" : "error",
          error: this.options.describe(error),
          retryAt: null,
        });
      return;
    }
    if (generation !== this.generation || this.disposed) return;
    if (fresh.closed) {
      this.set({ status: "closed", revision: fresh.revision, error: describe, retryAt: null });
      return;
    }
    if (sameJson(fresh.doc, attempt.doc)) {
      // The write had landed after all.
      this.succeeded(fresh, attempt);
      return;
    }
    if (this.base !== null && sameJson(fresh.doc, this.base) && this.rebases < MAX_REBASES) {
      // Only the other part moved: re-send these edits at the new revision.
      this.rebases++;
      this.set({ revision: fresh.revision, status: "dirty", error: null });
      if (!this.paused) this.schedule(0);
      return;
    }
    this.toConflict(fresh, describe);
  }

  private backoff(error: string): void {
    const delay = RETRY_DELAYS_MS[Math.min(this.attempts, RETRY_DELAYS_MS.length - 1)] ?? 30_000;
    this.attempts++;
    this.set({ status: "offline", error, retryAt: this.now() + delay });
    this.clearRetry();
    if (!this.paused) {
      this.retry = setTimeout(() => {
        this.retry = undefined;
        void this.saveRound();
      }, delay);
    }
  }

  private toConflict(theirs: Snapshot<T>, error: string | null): void {
    this.cancelTimers();
    this.uncertain = undefined;
    // A refetch that raced an observed newer copy keeps the newer one.
    const newest = this.state.theirs && this.state.theirs.revision > theirs.revision ? this.state.theirs : theirs;
    this.set({ status: "conflict", theirs: newest, error, retryAt: null });
  }

  private clearRetry(): void {
    if (this.retry !== undefined) clearTimeout(this.retry);
    this.retry = undefined;
  }

  private cancelTimers(): void {
    if (this.debounce !== undefined) clearTimeout(this.debounce);
    this.debounce = undefined;
    this.clearRetry();
  }

  private set(patch: Partial<DocState<T>>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}
