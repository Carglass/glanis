import type { ClinicianId, RecordContent, Subject } from "@glanis/domain";
import type { DraftAutosaver } from "../drafts/autosaver";
import type { EncounterDocs } from "../encounters/registry";
import { ExpiringStore } from "../phi/expiring-store";
import type { ChartSearch } from "../search";

/** How long opened received content stays on screen before it must be opened (and audited) again. */
export const OPENED_TTL_MS = 5 * 60 * 1000;

export type DraftFactory = (subject: Subject) => DraftAutosaver;

/**
 * The signed-in clinician's workspace, in memory only: the open charts (tabs), one autosaving
 * draft per patient, and opened received content with its expiry. Nothing here is persisted:
 * a reload keeps only the URL, and the server holds every saved draft.
 */
export class WorkspaceStore {
  private clinician: ClinicianId | null = null;
  private readonly views = new Map<Subject, ChartSearch>();
  private tabs: readonly Subject[] = [];
  private readonly drafts = new Map<Subject, { autosaver: DraftAutosaver; unsubscribe: () => void }>();
  /** Opened received content, keyed by `subject/versionId`. */
  readonly opened = new ExpiringStore<string, RecordContent>();
  private readonly listeners = new Set<() => void>();
  private version = 0;
  /** Bumped whenever all opened content goes (lock, sign-out, another clinician), and per patient. */
  private openedEpoch = 0;
  private readonly subjectEpochs = new Map<Subject, number>();

  constructor(
    private readonly makeDraft: DraftFactory,
    readonly encounters?: EncounterDocs,
  ) {
    encounters?.subscribe(() => this.changed());
  }
  unsavedCount() {
    return this.unsavedDrafts().length + (this.encounters?.unsavedEncounters().length ?? 0);
  }

  snapshot = (): number => this.version;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get clinicianId(): ClinicianId | null {
    return this.clinician;
  }

  /** Binds the workspace to a clinician. Another clinician's tabs and drafts are wiped first. */
  bind(clinicianId: ClinicianId): void {
    if (this.clinician !== clinicianId) this.wipe();
    this.clinician = clinicianId;
    this.encounters?.bind(clinicianId);
  }

  openTabs(): readonly Subject[] {
    return this.tabs;
  }

  tabView(subject: Subject): ChartSearch {
    return this.views.get(subject) ?? {};
  }

  openTab(subject: Subject, view: ChartSearch = {}): void {
    const old = this.views.get(subject);
    if (old && old.section === view.section && old.cat === view.cat && old.sort === view.sort) return;
    this.views.set(subject, view);
    if (!old) this.tabs = [...this.tabs, subject];
    this.changed();
  }

  /**
   * Closes a chart. Its opened content goes at once; its draft stays (unseen, still retrying) if it
   * has unsaved edits, so closing a tab never loses work. Returns the tab to show next.
   */
  closeTab(subject: Subject): Subject | null {
    const index = this.tabs.indexOf(subject);
    if (index < 0) return null;
    this.views.delete(subject);
    this.tabs = this.tabs.filter((s) => s !== subject);
    this.forgetOpened(subject);
    const draft = this.drafts.get(subject);
    if (draft && !draft.autosaver.hasUnsavedChanges) this.dropDraft(subject);
    this.changed();
    return this.tabs[Math.min(index, this.tabs.length - 1)] ?? null;
  }

  draft(subject: Subject): DraftAutosaver {
    const existing = this.drafts.get(subject);
    if (existing) return existing.autosaver;
    const autosaver = this.makeDraft(subject);
    const unsubscribe = autosaver.subscribe(() => this.changed());
    this.drafts.set(subject, { autosaver, unsubscribe });
    return autosaver;
  }

  hasUnsavedDraft(subject: Subject): boolean {
    return this.drafts.get(subject)?.autosaver.hasUnsavedChanges ?? false;
  }

  unsavedDrafts(): DraftAutosaver[] {
    return [...this.drafts.values()].map((d) => d.autosaver).filter((a) => a.hasUnsavedChanges);
  }

  /** Saves every draft; resolves `true` when nothing is left unsaved. Gives up after `timeoutMs`. */
  async flushAll(timeoutMs = 5_000): Promise<boolean> {
    const flushes = Promise.all([
      this.encounters?.flushAll(timeoutMs) ?? true,
      ...[...this.drafts.values()].map((d) => d.autosaver.flush()),
    ]);
    const timeout = new Promise<boolean[]>((resolve) => setTimeout(() => resolve([false]), timeoutMs));
    const results = await Promise.race([flushes, timeout]);
    return results.every(Boolean);
  }

  /** The session is ending: no draft's pending sign-off may go out, while their saves continue. */
  cancelSignOffs(): void {
    this.encounters?.cancelSignOffs();
    for (const { autosaver } of this.drafts.values()) autosaver.cancelSignOff();
  }

  retryAll(): void {
    this.encounters?.retryAll();
    for (const { autosaver } of this.drafts.values()) autosaver.retryNow();
  }

  /** After the same clinician unlocks: drafts kept through the lock save again. */
  resume(): void {
    this.encounters?.resume();
    for (const { autosaver } of this.drafts.values()) autosaver.resume();
  }

  /**
   * Captured before opening received content: the returned check is false once that patient's
   * opened content was forgotten, or the workspace locked or signed out, since. A response that
   * arrives late must then be dropped, not stored.
   */
  openGuard(subject: Subject): () => boolean {
    const epoch = this.openedEpoch;
    const subjectEpoch = this.subjectEpochs.get(subject) ?? 0;
    return () => this.openedEpoch === epoch && (this.subjectEpochs.get(subject) ?? 0) === subjectEpoch;
  }

  /** Wipes opened content for one patient (the chart unmounted or the patient switched). */
  forgetOpened(subject: Subject): void {
    this.subjectEpochs.set(subject, (this.subjectEpochs.get(subject) ?? 0) + 1);
    this.opened.deleteWhere((key) => key.startsWith(`${subject}/`));
  }

  /** Wipes all opened content, including any still being fetched. */
  clearOpened(): void {
    this.openedEpoch++;
    this.opened.clear();
  }

  /**
   * Locking: opened content goes, and so do saved drafts (the server has them). Tabs, and drafts
   * the server does not hold yet, stay in memory, unrendered and paused (the cookie may soon be
   * another clinician's), for the same clinician's unlock.
   */
  lock(): void {
    this.encounters?.lock();
    this.clearOpened();
    for (const [subject, { autosaver }] of [...this.drafts]) {
      if (autosaver.hasUnsavedChanges) autosaver.pause();
      else this.dropDraft(subject);
    }
    this.changed();
  }

  /** Signing out (or another clinician signing in): everything goes. */
  wipe(): void {
    this.encounters?.wipe();
    this.clearOpened();
    for (const subject of [...this.drafts.keys()]) this.dropDraft(subject);
    this.views.clear();
    this.tabs = [];
    this.clinician = null;
    this.changed();
  }

  private dropDraft(subject: Subject): void {
    const draft = this.drafts.get(subject);
    if (!draft) return;
    draft.unsubscribe();
    draft.autosaver.dispose();
    this.drafts.delete(subject);
  }

  private changed(): void {
    this.version++;
    for (const listener of [...this.listeners]) listener();
  }
}
