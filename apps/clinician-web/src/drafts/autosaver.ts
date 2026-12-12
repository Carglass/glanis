import type { Draft } from "@glanis/api-contract";
import { type CategoryId, type ClinicianLabel, newId, type RecordContent } from "@glanis/domain";

/**
 * Drafts-only resilience (ADR-0008 §5): an in-progress note is autosaved to the core's mutable
 * `drafts` table. During a transient network failure the edits stay in memory, the status says so,
 * and saving is retried with backoff (and at once when connectivity returns). Nothing is written to
 * browser storage. Sign-off is a separate server call that requires a clean, saved draft.
 *
 * One save is in flight at a time: edits made meanwhile are saved by the next round, so a draft is
 * never created twice and the server always ends up with the latest edit.
 */
export interface DraftFields {
  readonly category: CategoryId;
  readonly labels: readonly ClinicianLabel[];
  readonly title: string;
  readonly text: string;
  readonly structured?: Omit<RecordContent, "title" | "text">;
}

export type SaveStatus =
  /** Nothing to save yet. */
  | "empty"
  /** Edited, waiting for the debounce (or for a title). */
  | "dirty"
  | "saving"
  | "saved"
  /** A transient failure: kept in memory, retrying. */
  | "offline"
  /** The server refused the draft; it stays in memory until edited or retried. */
  | "error";

type SavedDraft = Pick<Draft, "id" | "revision">;
type SaveTarget = SavedDraft | { readonly clientDraftId: string };

export interface DraftState {
  readonly fields: DraftFields;
  readonly saved: SavedDraft | null;
  readonly status: SaveStatus;
  readonly savedAt: number | null;
  readonly error: string | null;
  /** When the next automatic retry runs, while offline. */
  readonly retryAt: number | null;
}

export interface AutosaverOptions {
  readonly save: (target: SaveTarget, fields: DraftFields) => Promise<SavedDraft>;
  /** Whether a failure is transient (network, gateway, 5xx), so worth retrying. */
  readonly isTransient: (error: unknown) => boolean;
  readonly describe: (error: unknown) => string;
  readonly debounceMs?: number;
  readonly now?: () => number;
}

export const EMPTY_FIELDS: DraftFields = { category: "conditions", labels: [], title: "", text: "" };

const RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000];

export class DraftAutosaver {
  private state: DraftState = {
    fields: EMPTY_FIELDS,
    saved: null,
    status: "empty",
    savedAt: null,
    error: null,
    retryAt: null,
  };
  /** Bumped on every edit; a save covers the revision it started from. */
  private revision = 0;
  private savedRevision = 0;
  // After an ambiguous network failure, replay the same write before sending newer edits.
  private uncertain: { target: SaveTarget; fields: DraftFields; revision: number } | undefined;
  private inFlight: Promise<void> | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  /** Bumped by `load` and `reset`: a save that started for another draft must not touch this one. */
  private generation = 0;
  private clientDraftId = newId();
  private disposed = false;
  /** While locked: nothing is sent, since the browser's cookie may by then belong to someone else. */
  private paused = false;
  /** Bumped by `cancelSignOff` and `pause`: a sign-off prepared before then must not go out. */
  private signOffEpoch = 0;
  private readonly listeners = new Set<() => void>();
  private readonly debounceMs: number;
  private readonly now: () => number;

  constructor(private readonly options: AutosaverOptions) {
    this.debounceMs = options.debounceMs ?? 800;
    this.now = options.now ?? Date.now;
  }

  getState = (): DraftState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Edits the server does not hold yet. */
  get hasUnsavedChanges(): boolean {
    return this.state.status !== "empty" && !this.isClean;
  }

  /** Whether the server holds exactly what the clinician sees. */
  get isClean(): boolean {
    return this.state.status === "saved" && this.revision === this.savedRevision;
  }

  update(patch: Partial<DraftFields>): void {
    this.revision++;
    this.set({ fields: { ...this.state.fields, ...patch }, status: "dirty", error: null });
    this.clearRetry();
    this.schedule(this.debounceMs);
  }

  /** Resumes a draft the server already holds. */
  load(saved: SavedDraft, fields: DraftFields): void {
    this.cancelTimers();
    this.generation++;
    this.uncertain = undefined;
    this.revision++;
    this.savedRevision = this.revision;
    this.attempts = 0;
    this.set({
      fields,
      saved: { id: saved.id, revision: saved.revision },
      status: "saved",
      savedAt: this.now(),
      error: null,
      retryAt: null,
    });
  }

  /** Starts a new, empty draft. The caller flushes the current one first. */
  reset(): void {
    this.clientDraftId = newId();
    this.cancelTimers();
    this.generation++;
    this.uncertain = undefined;
    this.revision++;
    this.savedRevision = this.revision;
    this.attempts = 0;
    this.set({ fields: EMPTY_FIELDS, saved: null, status: "empty", savedAt: null, error: null, retryAt: null });
  }

  /** Keep local work when a retry conflicts with a changed or already signed draft. */
  saveCopy(): void {
    const fields = this.state.fields;
    this.reset();
    this.update(fields);
  }

  /** A delayed save can finish after lock, unlock or a switch to another draft. Never
   * let the old sign-off action approve a different note or cross a session boundary. */
  async prepareSignOff(): Promise<SavedDraft | null> {
    if (this.paused || this.disposed) return null;
    const epoch = this.signOffEpoch;
    const reviewed = this.revision;
    if (!(await this.flush()) || epoch !== this.signOffEpoch || reviewed !== this.revision || this.disposed)
      return null;
    return this.isClean ? this.state.saved : null;
  }

  /** Saves now. Resolves `true` when nothing is left unsaved (the server holds the latest edit, or there is none). */
  async flush(): Promise<boolean> {
    this.cancelTimers();
    for (let i = 0; i < 3; i++) {
      if (this.inFlight) await this.inFlight;
      if (this.isClean || this.state.status === "empty") return true;
      if (!this.state.fields.title.trim()) return false;
      await this.saveRound();
      if (this.state.status === "offline" || this.state.status === "error") return false;
    }
    return this.isClean;
  }

  /** Retries at once (the manual "Retry now", or the browser coming back online). */
  retryNow(): void {
    if (this.state.status !== "offline" && this.state.status !== "error") return;
    this.clearRetry();
    void this.saveRound();
  }

  /**
   * The session is ending (lock or sign-out begins): a sign-off still waiting on a save returns
   * `null` instead of going out. Saving itself carries on, so the final flush can still complete.
   */
  cancelSignOff(): void {
    this.signOffEpoch++;
  }

  /** Stops saving (the workspace locked). Edits stay in memory; `resume` saves them. */
  pause(): void {
    this.signOffEpoch++;
    this.paused = true;
    this.cancelTimers();
  }

  /** Saves again (the same clinician unlocked): at once if anything is waiting. */
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.hasUnsavedChanges) {
      this.clearRetry();
      void this.saveRound();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimers();
    this.listeners.clear();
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
    if (this.disposed || this.paused || (this.revision === this.savedRevision && this.state.status === "saved"))
      return Promise.resolve();
    if (!this.state.fields.title.trim()) {
      // The server requires a title; keep the edit in memory until there is one.
      return Promise.resolve();
    }
    const generation = this.generation;
    const attempt = this.uncertain ?? {
      revision: this.revision,
      fields: this.state.fields,
      target: this.state.saved ?? { clientDraftId: this.clientDraftId },
    };
    const { revision, fields, target } = attempt;
    this.set({ status: "saving" });
    this.inFlight = this.options
      .save(target, fields)
      .then(
        (saved) => {
          if (generation !== this.generation || this.disposed) return;
          this.uncertain = undefined;
          this.attempts = 0;
          this.savedRevision = Math.max(this.savedRevision, revision);
          const clean = this.revision === revision;
          this.set({
            saved: { id: saved.id, revision: saved.revision },
            status: clean ? "saved" : "dirty",
            savedAt: this.now(),
            error: null,
            retryAt: null,
          });
          // Edits made while saving go out in the next round.
          if (!clean) this.schedule(0);
        },
        (error: unknown) => {
          if (generation !== this.generation || this.disposed) return;
          if (this.options.isTransient(error)) {
            this.uncertain = attempt;
            const delay = RETRY_DELAYS_MS[Math.min(this.attempts, RETRY_DELAYS_MS.length - 1)] ?? 30_000;
            this.attempts++;
            this.set({ status: "offline", error: this.options.describe(error), retryAt: this.now() + delay });
            this.clearRetry();
            this.retry = setTimeout(() => {
              this.retry = undefined;
              void this.saveRound();
            }, delay);
          } else {
            this.uncertain = undefined;
            this.set({ status: "error", error: this.options.describe(error), retryAt: null });
          }
        },
      )
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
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

  private set(patch: Partial<DraftState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}
