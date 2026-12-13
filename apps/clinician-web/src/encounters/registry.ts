import { withoutWrongPatientItems } from "@glanis/api-contract";
import type { DocAutosaver, Snapshot } from "./doc-autosaver";
import { isOpen, roomingInput, type VitalKey } from "./model";
import type { DocumentationInput, Encounter, RoomingInput } from "./wire";

export type DocKind = "rooming" | "documentation";
export type DocFor<K extends DocKind> = K extends "rooming" ? RoomingInput : DocumentationInput;
export type EncounterDocFactory = <K extends DocKind>(encounterId: string, kind: K) => DocAutosaver<DocFor<K>>;

/** One part of an encounter, as an autosaver snapshot. */
export function snapshotOf<K extends DocKind>(encounter: Encounter, kind: K): Snapshot<DocFor<K>> {
  const doc = (kind === "rooming" ? roomingInput(encounter.rooming) : encounter.documentation) as DocFor<K>;
  return { revision: encounter.revision, doc, closed: !isOpen(encounter.status) };
}

/**
 * The signed-in user's encounter work in progress, in memory only. It outlives the views (navigating
 * away keeps unsaved work saving in the background) and follows the session exactly as
 * `WorkspaceStore` does for note drafts. The session calls it at the same points:
 *
 * - `bind(userId)` on every sign-in: a different user wipes everything first.
 * - `cancelSignOffs()` then `flushAll()` when a lock or sign-out begins.
 * - `lock()` once the lock screen is up: saved parts go, unsaved ones stay, paused.
 * - `resume()` when the same user unlocks: paused parts save at once.
 * - `wipe()` on sign-out.
 *
 * Every encounter the node returns (read or mutation) goes through `observe`, which keeps each open
 * part's revision current so saving one part never trips a needless conflict on the other.
 */
export class EncounterDocs {
  private user: string | null = null;
  private readonly docs = new Map<string, { saver: DocAutosaver<unknown>; unsubscribe: () => void }>();
  private readonly listeners = new Set<() => void>();
  private readonly observers = new Set<(encounter: Encounter) => void>();
  private version = 0;
  private readonly incomplete = new Map<string, Partial<Record<VitalKey, string>>>();
  incompleteVitals(id: string) {
    return this.incomplete.get(id) ?? {};
  }
  keepIncompleteVitals(id: string, values: Partial<Record<VitalKey, string>>) {
    if (Object.keys(values).length) this.incomplete.set(id, values);
    else this.incomplete.delete(id);
    this.changed();
  }

  constructor(private readonly make: EncounterDocFactory) {}

  snapshot = (): number => this.version;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get userId(): string | null {
    return this.user;
  }

  bind(userId: string): void {
    if (this.user !== userId) this.wipe();
    this.user = userId;
  }

  /** The part's autosaver, created on first use. Cheap; safe to call during render. */
  get<K extends DocKind>(encounterId: string, kind: K): DocAutosaver<DocFor<K>> {
    const key = `${encounterId}/${kind}`;
    const existing = this.docs.get(key);
    if (existing) return existing.saver as DocAutosaver<DocFor<K>>;
    const saver = this.make(encounterId, kind);
    const unsubscribe = saver.subscribe(() => this.changed());
    // No change notification: a new part holds nothing unsaved, and this may run during render.
    this.docs.set(key, { saver: saver as DocAutosaver<unknown>, unsubscribe });
    return saver;
  }

  /** Feeds a node response to the open parts of that encounter, then to `onObserve` listeners. */
  observe(encounter: Encounter): void {
    // Neither redacted placeholder represents the clinician's edits.
    if (encounter.requiresNoteReset) this.blockDocumentation(encounter);
    else {
      for (const kind of ["rooming", "documentation"] as const) {
        const entry = this.docs.get(`${encounter.id}/${kind}`);
        if (entry) (entry.saver as DocAutosaver<DocFor<typeof kind>>).hydrate(snapshotOf(encounter, kind));
      }
    }
    for (const observer of [...this.observers]) observer(encounter);
  }

  /** Every encounter a save returns (the view keeps its query cache current with it). */
  onObserve(observer: (encounter: Encounter) => void): () => void {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  /** The encounter view closed: clean parts go, unsaved ones keep saving unseen. */
  release(encounterId: string): void {
    for (const [key, { saver }] of [...this.docs]) {
      if (key.startsWith(`${encounterId}/`) && !saver.hasUnsavedChanges) this.drop(key);
    }
  }

  blockDocumentation({ id: encounterId, revision, withdrawnRecordIds }: Encounter): void {
    const rooming = this.docs.get(`${encounterId}/rooming`)?.saver as DocAutosaver<RoomingInput> | undefined;
    if (rooming?.hasUnsavedChanges && withdrawnRecordIds?.length) {
      const wrong = new Set<string>(withdrawnRecordIds);
      rooming.update((doc) =>
        [...doc.medicationReconciliation, ...doc.allergyReview.items].some((i) => wrong.has(i.recordId))
          ? withoutWrongPatientItems(doc, wrong)
          : doc,
      );
    }
    const key = `${encounterId}/documentation`;
    const entry = this.docs.get(key);
    if (!entry) return;
    const state = entry.saver.getState();
    if (Math.max(state.revision ?? 0, state.theirs?.revision ?? 0) > revision) return;
    this.drop(key);
    this.changed();
  }

  /** Signed or cancelled by this user: the parts can never be saved again. */
  close(encounterId: string): void {
    this.incomplete.delete(encounterId);
    for (const key of [...this.docs.keys()]) if (key.startsWith(`${encounterId}/`)) this.drop(key);
    this.changed();
  }

  hasUnsaved(encounterId: string): boolean {
    return (
      this.incomplete.has(encounterId) ||
      [...this.docs].some(([key, { saver }]) => key.startsWith(`${encounterId}/`) && saver.hasUnsavedChanges)
    );
  }

  /** Encounters with edits the node does not hold yet (lock-screen and sign-out warnings). */
  unsavedEncounters(failedOnly = false): string[] {
    const ids = new Set<string>(failedOnly ? [] : this.incomplete.keys());
    for (const [key, { saver }] of this.docs) {
      const { status } = saver.getState();
      if (failedOnly && status !== "offline" && status !== "error") continue;
      if (saver.hasUnsavedChanges) ids.add(key.slice(0, key.lastIndexOf("/")));
    }
    return [...ids];
  }

  /** Encounters whose unsaved edits wait on the clinician (a conflict, or closed meanwhile): retrying cannot help. */
  unresolvedEncounters(): string[] {
    const ids = new Set<string>();
    for (const [key, { saver }] of this.docs) {
      const { status } = saver.getState();
      if ((status === "conflict" || status === "closed") && saver.hasUnsavedChanges)
        ids.add(key.slice(0, key.lastIndexOf("/")));
    }
    return [...ids];
  }

  /** Saves every part; resolves `true` when nothing is left unsaved. Gives up after `timeoutMs`. */
  async flushAll(timeoutMs = 5_000): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flushes = Promise.all([...this.docs.values()].map((d) => d.saver.flush()));
    const timeout = new Promise<boolean[]>((resolve) => {
      timer = setTimeout(() => resolve([false]), timeoutMs);
    });
    const results = await Promise.race([flushes, timeout]);
    clearTimeout(timer);
    return !this.incomplete.size && results.every(Boolean);
  }

  cancelSignOffs(): void {
    for (const { saver } of this.docs.values()) saver.cancelSignOff();
  }

  retryAll(): void {
    for (const { saver } of this.docs.values()) saver.retryNow();
  }

  lock(): void {
    for (const [key, { saver }] of [...this.docs]) {
      if (saver.hasUnsavedChanges) saver.pause();
      else this.drop(key);
    }
    this.changed();
  }

  resume(): void {
    for (const { saver } of this.docs.values()) saver.resume();
  }

  wipe(): void {
    this.incomplete.clear();
    for (const key of [...this.docs.keys()]) this.drop(key);
    this.user = null;
    this.changed();
  }

  private drop(key: string): void {
    const entry = this.docs.get(key);
    if (!entry) return;
    entry.unsubscribe();
    entry.saver.dispose();
    this.docs.delete(key);
  }

  private changed(): void {
    this.version++;
    for (const listener of [...this.listeners]) listener();
  }
}
