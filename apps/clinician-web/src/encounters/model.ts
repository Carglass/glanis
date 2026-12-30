import type {
  ActiveRecord,
  AllergyReview,
  ClinicalSummary,
  Diagnosis,
  DocumentationInput,
  EncounterStatus,
  MedicationChange,
  MedicationReconciliationItem,
  MedicationReconciliationStatus,
  NewAllergy,
  NoteTemplate,
  RoomingInput,
  RoomingView,
  TrackerRow,
  Vitals,
} from "@glanis/api-contract";
import {
  formatVitals,
  MAX_NOTE_SECTIONS,
  OPEN_ENCOUNTER_STATUSES,
  VITAL_BOUNDS,
  vitalsView,
} from "@glanis/api-contract";
import type { Coding, RecordContent } from "@glanis/domain";
import {
  type ClinicianLabel,
  FREQUENCIES,
  fromDisplay,
  ROUTES,
  roundForDisplay,
  toDisplay,
  type UnitSystem,
  unitSymbol,
} from "@glanis/domain";
import { parseDecimal } from "../clinical/decimal";

/**
 * The pure rules the encounter UI applies: what each role may do in each status, vitals and BMI,
 * rooming completeness, template sections, pre-sign validation and the tracker's ordering. The node
 * has the final say on every one of them (403/409/422); the UI checks early so nobody learns what is
 * missing only after pressing a button. Billing and claim states are deliberately absent.
 */

export const isOpen = (status: EncounterStatus): boolean => OPEN_ENCOUNTER_STATUSES.includes(status);

/** What this user may do with encounters, per the contract's role table. A 403 still wins. */
export interface EncounterCapabilities {
  /** The unsigned-encounter tracker (rows carry no clinical content). */
  readonly viewTracker: boolean;
  /** Open an encounter (clinical content). */
  readonly viewEncounter: boolean;
  readonly room: boolean;
  readonly document: boolean;
  readonly sign: boolean;
  readonly addendum: boolean;
  /** Statuses in which this role may cancel an encounter. */
  readonly cancelIn: readonly EncounterStatus[];
}

export function capabilitiesFor(role: string): EncounterCapabilities {
  const none: EncounterCapabilities = {
    viewTracker: false,
    viewEncounter: false,
    room: false,
    document: false,
    sign: false,
    addendum: false,
    cancelIn: [],
  };
  switch (role) {
    case "admin":
      return { ...none, viewTracker: true };
    case "nurse":
      return { ...none, viewTracker: true, viewEncounter: true, room: true, cancelIn: ["arrived", "roomed"] };
    case "physician":
      return {
        viewTracker: true,
        viewEncounter: true,
        room: true,
        document: true,
        sign: true,
        addendum: true,
        cancelIn: OPEN_ENCOUNTER_STATUSES,
      };
    default:
      return none;
  }
}

export type EncounterAction = "completeRooming" | "startVisit" | "sign" | "cancel" | "addendum";

/** The lifecycle actions this user can take on an encounter in its current status. */
export function availableActions(status: EncounterStatus, caps: EncounterCapabilities): readonly EncounterAction[] {
  const actions: EncounterAction[] = [];
  if (status === "arrived" && caps.room) actions.push("completeRooming");
  // Rooming must be complete before documentation.
  if (status === "roomed" && caps.document) actions.push("startVisit");
  if (status === "in_progress" && caps.sign) actions.push("sign");
  if (caps.cancelIn.includes(status)) actions.push("cancel");
  if (status === "signed" && caps.addendum) actions.push("addendum");
  return actions;
}

export const roomingEditable = (status: EncounterStatus, caps: EncounterCapabilities): boolean =>
  caps.room && (status === "arrived" || status === "roomed" || (status === "in_progress" && caps.document));

export const documentationEditable = (status: EncounterStatus, caps: EncounterCapabilities): boolean =>
  caps.document && status === "in_progress";

export type VitalKey = keyof Vitals;

export const VITAL_KEYS = Object.keys(VITAL_BOUNDS) as VitalKey[];

/** The node refuses a diastolic pressure at or above the systolic. */
export const bpInverted = ({ systolicMmHg: sys, diastolicMmHg: dia }: Vitals): boolean =>
  sys !== undefined && dia !== undefined && dia >= sys;

/** Parses a vitals input: empty clears it, otherwise a decimal number (comma accepted). */
export function parseVital(raw: string): number | undefined | "invalid" {
  const s = raw.trim().replace(",", ".");
  if (s === "") return undefined;
  if (!/^\d+(\.\d+)?$/.test(s)) return "invalid";
  return Number(s);
}

/** The canonical (metric UCUM) unit of each vital that converts between unit systems. */
const VITAL_UNITS: Readonly<Partial<Record<VitalKey, string>>> = {
  temperatureC: "Cel",
  heightCm: "cm",
  weightKg: "kg",
};

/**
 * A typed vital in the clinic's units, converted to the stored metric value at full precision.
 * Partial numbers and out-of-bounds prefixes cannot be encoded by the rooming API.
 */
export function vitalInput(key: VitalKey, raw: string, units: UnitSystem = "metric") {
  const parsed = parseVital(raw);
  if (typeof parsed !== "number") return parsed;
  const unit = VITAL_UNITS[key];
  const value = unit ? fromDisplay(parsed, unit, units) : parsed;
  const [min, max] = VITAL_BOUNDS[key];
  return value < min || value > max ? ("range" as const) : value;
}

/** A stored vital as the input shows it: metric as stored, converted values to one decimal. */
export function vitalShown(key: VitalKey, value: number, units: UnitSystem): string {
  const unit = VITAL_UNITS[key];
  return unit && units !== "metric" ? roundForDisplay(toDisplay(value, unit, units).value) : String(value);
}

/** A vital's bounds and unit symbol in the clinic's units, for labels and range messages. */
export function vitalScale(key: VitalKey, units: UnitSystem): { min: string; max: string; unit: string | null } {
  const unit = VITAL_UNITS[key];
  const [min, max] = VITAL_BOUNDS[key];
  if (!unit) return { min: String(min), max: String(max), unit: null };
  const lo = toDisplay(min, unit, units);
  return {
    min: roundForDisplay(lo.value),
    max: roundForDisplay(toDisplay(max, unit, units).value),
    unit: unitSymbol(lo.unit),
  };
}

// The wire schema accepts an absent note, but rejects an explicit undefined.
export function reconciliationItem(
  { recordId, versionId, title }: Pick<ActiveRecord, "recordId" | "versionId" | "title">,
  status: MedicationReconciliationStatus,
  note?: string,
): MedicationReconciliationItem {
  return { recordId, versionId, title, status, ...(note ? { note } : {}) };
}

export function isStopping(doc: DocumentationInput, med: Pick<ActiveRecord, "recordId" | "versionId">) {
  return doc.medicationChanges.some(
    (c) => c.action === "stop" && c.recordId === med.recordId && c.versionId === med.versionId,
  );
}
export function toggleStop(
  doc: DocumentationInput,
  med: Pick<ActiveRecord, "recordId" | "versionId">,
): DocumentationInput {
  const changes = doc.medicationChanges.filter((c) => c.action !== "stop" || c.recordId !== med.recordId);
  if (!isStopping(doc, med)) changes.push({ action: "stop", recordId: med.recordId, versionId: med.versionId });
  return { ...doc, medicationChanges: changes };
}

export type MedicationStart = Extract<MedicationChange, { action: "start" }>;

/** A medication start being composed: the picked (or uncoded) medication and its dosage fields. */
export interface StartDraft {
  readonly title: string;
  readonly code?: Coding;
  readonly dose: string;
  readonly unit: string;
  readonly route: string;
  readonly frequency: string;
  readonly asNeeded: boolean;
  readonly instructions: string;
}

const pickCoding = (list: readonly Coding[], code: string) => list.find((c) => c.code === code);

/** The start a draft describes, or null while its dose is not one positive number. */
export function startFrom(d: StartDraft): MedicationStart | null {
  const dose = parseDecimal(d.dose);
  if (d.dose.trim() !== "" && !(dose !== undefined && dose > 0)) return null;
  const route = pickCoding(ROUTES, d.route);
  const frequency = pickCoding(FREQUENCIES, d.frequency);
  const instructions = d.instructions.trim();
  return {
    action: "start",
    title: d.title,
    ...(d.code ? { code: d.code } : {}),
    ...(dose !== undefined ? { dose: { value: dose, unit: d.unit } } : {}),
    ...(route ? { route } : {}),
    ...(frequency ? { frequency } : {}),
    ...(d.asNeeded ? { asNeeded: true } : {}),
    ...(instructions ? { instructions } : {}),
  };
}

/** The editable rooming input from the node's view (server-computed BMI dropped). */
export function roomingInput(view: RoomingView): RoomingInput {
  const { bmi: _bmi, ...vitals } = view.vitals;
  return {
    chiefComplaint: view.chiefComplaint,
    vitals,
    medicationReconciliation: view.medicationReconciliation,
    allergyReview: view.allergyReview,
  };
}

export type RoomingGap = "chiefComplaint" | "vitalsInvalid" | "vitalsMissing" | "chart" | "medications" | "allergies";

/** Gaps that block "Complete rooming": a chief complaint and no implausible vital. */
export const BLOCKING_GAPS: readonly RoomingGap[] = ["chiefComplaint", "vitalsInvalid"];

/**
 * What rooming still lacks. Missing vitals, unreconciled medications and an unreviewed allergy list
 * are warnings (a patient may decline vitals), confirmed before completing. No chart means it could
 * not be read.
 */
export function roomingGaps(
  doc: RoomingInput,
  chart:
    | { readonly medications: readonly Pick<ActiveRecord, "recordId">[]; readonly allergies: ChartAllergies }
    | undefined,
): readonly RoomingGap[] {
  const gaps: RoomingGap[] = [];
  if (!doc.chiefComplaint.trim()) gaps.push("chiefComplaint");
  if (bpInverted(doc.vitals)) gaps.push("vitalsInvalid");
  const v = doc.vitals;
  if (v.systolicMmHg === undefined || v.diastolicMmHg === undefined || v.heartRateBpm === undefined)
    gaps.push("vitalsMissing");
  const reviewed = new Set<string>(doc.medicationReconciliation.map((m) => m.recordId));
  if (!chart) gaps.push("chart");
  else if (chart.medications.some((m) => !reviewed.has(m.recordId))) gaps.push("medications");
  // Without the chart, only the review's own items can be judged; the `chart` gap covers the rest.
  if (!allergyReviewDone(doc.allergyReview, chart?.allergies ?? doc.allergyReview.items)) gaps.push("allergies");
  return gaps;
}

type ChartAllergies = readonly Pick<ActiveRecord, "recordId" | "versionId">[];

/**
 * The whole allergy list was reviewed: every allergy on the chart has an answer for its current
 * version. `state` alone does not say so: it is `reviewed` from the first answer on, and the chart can
 * change afterwards. An empty list needs No Known Allergies or a new allergy.
 */
export function allergyReviewDone(review: AllergyReview, chart: ChartAllergies): boolean {
  if (review.state === "not-reviewed" || !allergyReviewConsistent(review)) return false;
  if (review.state === "reviewed" && chart.length + review.added.length === 0) return false;
  return chart.every((a) => review.items.some((i) => i.recordId === a.recordId && i.versionId === a.versionId));
}

/** No Known Allergies excludes any confirmed or newly added allergy. */
export function allergyReviewConsistent(review: AllergyReview): boolean {
  if (review.state !== "no-known-allergies") return true;
  return review.added.length === 0 && review.items.every((i) => i.status === "resolved");
}

/**
 * Ticking No Known Allergies marks every allergy on the chart resolved (the node publishes that) and
 * drops unsaved additions; unticking returns to an ordinary review with the chart's items confirmed.
 */
export function setNoKnownAllergies(
  review: AllergyReview,
  nka: boolean,
  chartAllergies: readonly Pick<ActiveRecord, "recordId" | "versionId" | "title">[],
): AllergyReview {
  return {
    state: nka ? "no-known-allergies" : "reviewed",
    items: chartAllergies.map(({ recordId, versionId, title }) => ({
      recordId,
      versionId,
      title,
      status: nka ? "resolved" : "confirmed",
    })),
    added: nka ? [] : review.added,
  };
}

/** An allergy added while rooming, as the record content sign-off makes of it (same defaults). */
export const addedAllergy = ({
  title,
  code,
  ...details
}: NewAllergy): Pick<RecordContent, "title" | "code" | "allergy"> => ({
  title,
  ...(code ? { code } : {}),
  allergy: { type: "allergy", category: "medication", ...details },
});

/** Marks one chart allergy confirmed or resolved; the others keep theirs, or none. */
export function reviewAllergy(
  review: AllergyReview,
  chart: Pick<ActiveRecord, "recordId" | "versionId" | "title">,
  status: "confirmed" | "resolved",
): AllergyReview {
  const items = review.items.filter((i) => i.recordId !== chart.recordId);
  return {
    state: "reviewed",
    items: [...items, { recordId: chart.recordId, versionId: chart.versionId, title: chart.title, status }],
    added: review.state === "no-known-allergies" ? [] : review.added,
  };
}

export const EMPTY_DOCUMENTATION: DocumentationInput = {
  templateId: null,
  sections: [],
  diagnoses: [],
  problemUpdates: [],
  medicationChanges: [],
  procedures: [],
  carePlan: "",
  labels: [],
};

/**
 * Lays the note out by a template: its sections in its order, existing text kept by key, and a new
 * section starting from its default text (smart-text tokens expanded by `expand`). Text under a key
 * the template lacks is kept at the end, never dropped.
 */
export function applyTemplate(
  doc: DocumentationInput,
  template: NoteTemplate,
  expand: (text: string) => string = (t) => t,
): DocumentationInput {
  const byKey = new Map(doc.sections.map((s) => [s.key, s]));
  const sections = template.sections.map((s) => ({
    key: s.key,
    title: s.title,
    text: byKey.get(s.key)?.text ?? (s.defaultText ? expand(s.defaultText) : ""),
  }));
  const keys = new Set(template.sections.map((s) => s.key));
  const extra = doc.sections.filter((s) => !keys.has(s.key) && s.text.trim());
  return { ...doc, templateId: template.id, sections: [...sections, ...extra] };
}

/** Laying `doc` out by `template` (written sections kept) stays within the note's section limit. */
export function templateFits(doc: DocumentationInput, template: NoteTemplate): boolean {
  return applyTemplate(doc, template).sections.length <= MAX_NOTE_SECTIONS;
}

export function setSectionText(doc: DocumentationInput, key: string, text: string): DocumentationInput {
  return { ...doc, sections: doc.sections.map((s) => (s.key === key ? { ...s, text } : s)) };
}

/** Adds a diagnosis (the first becomes primary); the same code twice is ignored. */
export function addDiagnosis(doc: DocumentationInput, d: Omit<Diagnosis, "primary">): DocumentationInput {
  if (doc.diagnoses.some((x) => x.code.system === d.code.system && x.code.code === d.code.code)) return doc;
  return { ...doc, diagnoses: [...doc.diagnoses, { ...d, primary: doc.diagnoses.length === 0 }] };
}

export function removeDiagnosis(doc: DocumentationInput, index: number): DocumentationInput {
  const removed = doc.diagnoses[index];
  const diagnoses = doc.diagnoses.filter((_, i) => i !== index);
  const first = diagnoses[0];
  // Removing the primary promotes the next one, so a coded note always has exactly one.
  if (removed?.primary && first) diagnoses[0] = { ...first, primary: true };
  return { ...doc, diagnoses };
}

export function makePrimary(doc: DocumentationInput, index: number): DocumentationInput {
  return { ...doc, diagnoses: doc.diagnoses.map((d, i) => ({ ...d, primary: i === index })) };
}

export interface PendingOutput {
  readonly category: "vitals" | "conditions" | "medications" | "allergies" | "procedures" | "care-plan" | "encounters";
  readonly display: string;
  /** The entry's own sensitivity labels; the visit-wide labels apply to every output on top. */
  readonly labels?: readonly ClinicianLabel[];
}

const labelsOf = (labels: readonly ClinicianLabel[] | undefined) => (labels?.length ? { labels } : {});

/** What signing will publish into the patient's longitudinal record, previewed before signing. */
export function pendingOutputs(
  rooming: RoomingInput,
  doc: DocumentationInput,
  summary: ClinicalSummary | undefined,
  units: UnitSystem = "metric",
): readonly PendingOutput[] {
  const title = (ref: { recordId: string; versionId: string }, list: ClinicalSummary["problems"] | undefined) => {
    const current = list?.find((r) => r.recordId === ref.recordId && r.versionId === ref.versionId);
    return current ? [current.title, current.text].filter(Boolean).join(" — ") : ref.recordId;
  };
  const a = rooming.allergyReview;
  // The note cites every item, so it carries the union of their labels.
  const itemLabels = [
    ...new Set([
      ...doc.diagnoses.flatMap((d) => d.labels ?? []),
      ...doc.medicationChanges.flatMap((m) => (m.action === "start" ? (m.labels ?? []) : [])),
      ...doc.procedures.flatMap((p) => p.labels ?? []),
      ...(doc.orders ?? []).flatMap((o) => o.labels ?? []),
      ...(a.state === "no-known-allergies" ? [] : a.added.flatMap((i) => i.labels ?? [])),
    ]),
  ];
  const out: PendingOutput[] = [{ category: "encounters", display: "Visit note", ...labelsOf(itemLabels) }];
  const v = formatVitals(vitalsView(rooming.vitals), units);
  if (v) out.push({ category: "vitals", display: v });
  for (const d of doc.diagnoses)
    if (d.addToProblemList)
      out.push({ category: "conditions", display: `New problem: ${d.title}`, ...labelsOf(d.labels) });
  for (const p of doc.problemUpdates)
    out.push({ category: "conditions", display: `${title(p, summary?.problems)} → ${p.clinicalStatus}` });
  for (const m of rooming.medicationReconciliation)
    if (m.status === "stopped")
      out.push({ category: "medications", display: `Stopped: ${title(m, summary?.medications)}` });
  for (const m of doc.medicationChanges) {
    out.push(
      m.action === "start"
        ? { category: "medications", display: `Start: ${m.title}`, ...labelsOf(m.labels) }
        : { category: "medications", display: `Stop: ${title(m, summary?.medications)}` },
    );
  }
  if (a.state === "no-known-allergies") out.push({ category: "allergies", display: "No Known Allergies" });
  for (const i of a.items)
    if (i.status === "resolved")
      out.push({ category: "allergies", display: `Resolved: ${title(i, summary?.allergies)}` });
  if (a.state !== "no-known-allergies")
    for (const i of a.added)
      out.push({ category: "allergies", display: `New allergy: ${i.title}`, ...labelsOf(i.labels) });
  for (const order of doc.orders ?? [])
    out.push({
      category: order.kind === "prescription" ? "medications" : "care-plan",
      display: `${order.kind}: ${order.title} — ${order.instructions}`,
      ...labelsOf(order.labels),
    });
  for (const p of doc.procedures) out.push({ category: "procedures", display: p.title, ...labelsOf(p.labels) });
  if (doc.carePlan.trim()) out.push({ category: "care-plan", display: "Care plan" });
  return out;
}

const DAY_S = 24 * 60 * 60;
export type AgeBand = "today" | "overdue" | "stale";

/** Under a day: today. Up to three days: overdue. Older: stale. */
export function ageBand(seconds: number): AgeBand {
  if (seconds < DAY_S) return "today";
  if (seconds < 3 * DAY_S) return "overdue";
  return "stale";
}

/** The row's age now: the node's `ageSeconds` at fetch time plus the time since. */
export function liveAgeSeconds(row: TrackerRow, fetchedAt: number, now: number): number {
  return row.ageSeconds + Math.max(0, Math.floor((now - fetchedAt) / 1000));
}

/** `1h 05m`, `3d 2h`, `12m`. */
export function formatAge(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** Structural equality of plain JSON values (autosave conflict detection). */
export function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

/** Reasons offered when closing an encounter without signing (the node stores the text given). */
export const CANCEL_REASONS = [
  "left_without_being_seen",
  "patient_request",
  "duplicate",
  "entered_in_error",
  "other",
] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];
