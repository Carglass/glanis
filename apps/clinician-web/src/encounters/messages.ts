import { useMemo } from "react";
import { useI18n } from "../i18n/context";

/**
 * The encounter UI's strings, kept beside it (the same shape as the main catalog: `{name}`
 * placeholders, plural objects selected by `{count}`). A second locale adds a catalog here.
 */
const en = {
  "status.arrived": "Arrived",
  "status.roomed": "Roomed",
  "status.in_progress": "In progress",
  "status.signed": "Signed",
  "status.cancelled": "Cancelled",

  "tracker.heading": "Unsigned encounters",
  "tracker.hint": "Open encounters, oldest first. Close charts promptly.",
  "tracker.loading": "Loading encounters…",
  "tracker.none": "No open encounters. Every chart is closed.",
  "tracker.mine": "Only mine",
  "tracker.all": "All statuses",
  "tracker.col.patient": "Patient",
  "tracker.col.status": "Status",
  "tracker.col.clinician": "Clinician",
  "tracker.col.visit": "Visit",
  "tracker.col.arrived": "Arrived",
  "tracker.col.age": "Open for",
  "tracker.unassigned": "Unassigned",
  "tracker.open": "Open",
  "tracker.count": { one: "{count} open encounter", other: "{count} open encounters" },
  "tracker.overdue": { one: "{count} older than a day", other: "{count} older than a day" },
  "tracker.refresh": "Refresh",

  "enc.loading": "Loading encounter…",
  "enc.back": "Back to tracker",
  "enc.openChart": "Open chart",
  "enc.visit": "{visit} visit",
  "enc.noVisitType": "Visit",
  "enc.arrived": "Arrived {time}",
  "enc.with": "with {name}",
  "enc.tab.rooming": "Rooming",
  "enc.tab.documentation": "Visit note",
  "enc.tab.review": "Review & sign",
  "enc.tab.note": "Signed note",
  "enc.notAllowed": "Your role cannot open encounters.",
  "enc.lifecycle": "Encounter progress",

  "action.completeRooming": "Complete rooming",
  "action.completingRooming": "Completing…",
  "action.startVisit": "Start visit",
  "action.startingVisit": "Starting…",
  "action.sign": "Sign encounter",
  "action.signing": "Signing…",
  "action.cancel": "Cancel encounter",
  "action.needsSave": "Not everything is saved yet. Wait for saving to finish, or retry, then try again.",

  "save.idle": "Loading…",
  "save.saved": "Saved {time}",
  "save.dirty": "Unsaved changes",
  "save.saving": "Saving…",
  "save.offline": "Offline. Your changes are kept here and saving retries at {time}.",
  "save.held": "Your session ended. Changes are kept here and saved once you unlock.",
  "save.conflict": "Someone else changed this while you were editing.",
  "save.closed": "This encounter was signed or cancelled meanwhile. Your last changes could not be saved.",
  "save.error": "Could not save: {error}",
  "save.retry": "Retry now",
  "save.theirs": "Use their version",
  "save.mine": "Keep mine",
  "save.copyHint": "Retained edits — copy any details needed for an addendum.",
  "save.copyDiscard": "Discard my unsaved copy",
  "save.conflictBanner": {
    one: "{count} encounter has edits that conflict or could not be saved. Open it to resolve:",
    other: "{count} encounters have edits that conflict or could not be saved. Open them to resolve:",
  },
  "save.conflictOpen": "Open encounter",

  "room.heading": "Rooming",
  "room.readOnly": "Rooming is finished. It can no longer be changed here.",
  "room.cc": "Reason for visit / chief complaint",
  "room.ccHint": "Seeds the visit note when rooming is completed.",
  "room.vitals": "Vitals",
  "vital.systolicMmHg": "Systolic (mmHg)",
  "vital.diastolicMmHg": "Diastolic (mmHg)",
  "vital.heartRateBpm": "Heart rate (bpm)",
  "vital.temperatureC": "Temperature (°C)",
  "vital.respiratoryRate": "Resp. rate (/min)",
  "vital.spo2Pct": "SpO₂ (%)",
  "vital.heightCm": "Height (cm)",
  "vital.weightKg": "Weight (kg)",
  "vital.bmi": "BMI",
  "vital.bmiNone": "needs height and weight",
  "vital.invalid": "Enter a number.",
  "vital.unparsed": "A vital sign is not a number. Correct or clear it in Rooming.",
  "vital.range": "Outside {min}–{max}. Check the value and unit.",
  "vital.bpOrder": "Diastolic must be lower than systolic.",
  "room.meds": "Medication reconciliation",
  "room.medsNone": "No active medications on the chart.",
  "med.taking": "Taking",
  "med.stopped": "Stopped",
  "med.not-taking-as-prescribed": "Not as prescribed",
  "med.note": "Note",
  "room.allergies": "Allergy review",
  "room.nka": "No Known Allergies",
  "room.nkaHint": "Recorded as an explicit statement. Allergies on the chart are marked resolved.",
  "room.allergiesNone": "No allergies on the chart.",
  "allergy.confirmed": "Confirm",
  "allergy.resolved": "Resolved",
  "allergy.add": "Add allergy",
  "allergy.substance": "Substance",
  "allergy.reaction": "Reaction",
  "allergy.severity": "Severity",
  "allergy.severity.none": "Not specified",
  "allergy.severity.mild": "Mild",
  "allergy.severity.moderate": "Moderate",
  "allergy.severity.severe": "Severe",
  "allergy.new": "New",
  "allergy.remove": "Remove",
  "allergy.reviewed": "Reviewed",
  "room.gap.chiefComplaint": "Enter the reason for visit.",
  "room.gap.vitalsInvalid": "Correct the vitals out of range.",
  "room.gap.vitalsMissing": "Blood pressure or heart rate is missing.",
  "room.gap.medications": "Some medications are not reconciled.",
  "room.gap.allergies": "Allergies are not reviewed.",
  "room.confirmGaps": "Rooming is incomplete:\n{gaps}\n\nComplete rooming anyway?",

  "doc.heading": "Visit note",
  "doc.notStarted": "The visit has not started. Starting it lays out the note and marks the patient as being seen.",
  "doc.readOnly": "Only the signing clinician edits the visit note.",
  "doc.template": "Template",
  "doc.insert": "Insert…",
  "doc.insertHint": "Type a token such as .vitals and press Tab, or pick one here.",
  "doc.templateTooMany":
    "This template with the sections already written would exceed {max} sections. Clear sections you no longer need, then switch.",
  "doc.token..cc": "Chief complaint",
  "doc.token..vitals": "Vitals",
  "doc.token..problems": "Active problems",
  "doc.token..meds": "Medications",
  "doc.token..allergies": "Allergies",
  "doc.token..results": "Recent results",
  "doc.required": "required",
  "doc.diagnoses": "Diagnoses / assessment",
  "doc.dx.system": "Code system",
  "doc.dx.code": "Code",
  "doc.dx.title": "Description",
  "doc.dx.add": "Add diagnosis",
  "doc.dx.primary": "Primary",
  "doc.dx.problemList": "Add to problem list",
  "doc.dx.remove": "Remove",
  "doc.dx.none": "No diagnosis yet. Signing needs at least one coded diagnosis.",
  "doc.problems": "Problem list",
  "doc.problems.none": "No active problems.",
  "doc.problems.keep": "No change",
  "doc.problems.active": "Active",
  "doc.problems.resolved": "Resolved",
  "doc.problems.inactive": "Inactive",
  "doc.meds": "Medication changes",
  "doc.meds.start": "Start medication",
  "doc.meds.instructions": "Instructions",
  "doc.meds.stop": "Stop",
  "doc.meds.stopped": "To stop",
  "doc.meds.undo": "Undo",
  "review.changed": "Remove changed entries in Rooming or Documentation and review their replacements before signing.",
  "doc.staleEntry": "Chart entry changed or removed",
  "doc.meds.starting": "To start",
  "doc.procedures": "Procedures",
  "doc.procedures.add": "Add procedure",
  "doc.carePlan": "Care plan",
  "doc.orders": "Orders & prescriptions",
  "doc.orders.delivery":
    "Signing publishes orders to the chart and patient app. Arrange delivery to the lab, specialist or pharmacy separately.",
  "doc.orders.kind": "Type",
  "doc.orders.kind.lab": "Lab",
  "doc.orders.kind.imaging": "Imaging",
  "doc.orders.kind.referral": "Referral",
  "doc.orders.kind.prescription": "Prescription",
  "doc.orders.title": "Order",
  "doc.orders.instructions": "Instructions",
  "doc.add": "Add",

  "review.heading": "Review & sign",
  "review.missing": "Before signing",
  "review.ready": "Everything required is documented.",
  "review.missing.chief-complaint": "Reason for visit (rooming)",
  "review.missing.diagnosis": "At least one coded diagnosis",
  "review.missing.section": "Section “{name}”",
  "review.missing.template": "A note template",
  "review.missing.rooming": "Rooming completed",
  "review.missing.documentation": "Visit started (the note saved at least once)",
  "review.missing.allergy-review": "A consistent allergy review (No Known Allergies with an active allergy)",
  "review.missing.order": "A title and instructions for every order",
  "review.missing.note-too-long": "A shorter note (over 50,000 characters)",
  "review.missing.duplicate-record-update": "One change per chart entry (the same entry is changed twice)",
  "review.missing.vitals-unparsed": "Every vital sign a number (Rooming)",
  "review.missing.stale": "{what}: the chart entry changed or was retracted. Remove and re-add it.",
  "review.publishes": "Signing publishes to the patient’s record",
  "review.lock": "Once signed, the note is locked. Later changes are made as addenda.",
  "review.signedOutputs": "Published to the record",

  "signed.heading": "Signed note",
  "signed.by": "Signed by {name} ({role}) on {time}",
  "signed.published": {
    one: "{count} entry published to the record.",
    other: "{count} entries published to the record.",
  },
  "signed.immutable": "Signed content cannot be changed. Add an addendum to supplement it.",
  "addenda.heading": "Addenda",
  "addenda.none": "No addenda.",
  "addenda.by": "{name} ({role}), {time}",
  "addenda.new": "New addendum",
  "addenda.submit": "Add addendum",
  "addenda.submitting": "Adding…",
  "addenda.hint": "Addenda are appended, attributed and timestamped. The original note stays intact.",

  "cancel.heading": "Cancel encounter",
  "cancel.reason": "Reason",
  "cancel.detail": "Details",
  "cancel.reason.left_without_being_seen": "Left without being seen",
  "cancel.reason.patient_request": "Patient request",
  "cancel.reason.duplicate": "Duplicate check-in",
  "cancel.reason.entered_in_error": "Checked in in error",
  "cancel.reason.other": "Other",
  "cancel.confirm": "Cancel encounter",
  "cancel.keep": "Keep encounter",
  "cancel.cancelled": "Cancelled by {name} on {time}: {reason}",
  "cancel.unsaved": "Unsaved changes to this encounter will be discarded.",

  "patient.heading": "Encounters",
  "patient.none": "No encounters yet.",

  "error.forbidden": "Your role cannot do this.",
  "error.conflict": "This encounter changed meanwhile. It has been reloaded; check it and try again.",
} as const satisfies Record<string, string | PluralMessage>;

interface PluralMessage {
  readonly one: string;
  readonly other: string;
}
export type EncounterMessageKey = keyof typeof en;
type Catalog = { readonly [K in EncounterMessageKey]: string | PluralMessage };

const catalogs: Record<string, Catalog> = { en };

export type EncounterT = (key: EncounterMessageKey, params?: Readonly<Record<string, string | number>>) => string;

export function makeEncounterT(locale: string): EncounterT {
  const catalog = catalogs[locale] ?? catalogs[locale.split("-")[0] ?? ""] ?? en;
  const plural = new Intl.PluralRules(locale);
  return (key, params = {}) => {
    const message = catalog[key];
    const template =
      typeof message === "string"
        ? message
        : plural.select(Number(params.count ?? 0)) === "one"
          ? message.one
          : message.other;
    return template.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m));
  };
}

/** The encounter strings plus the workspace's date and time formatting. */
export function useEncounterText() {
  const i18n = useI18n();
  const et = useMemo(() => makeEncounterT(i18n.locale), [i18n.locale]);
  return { ...i18n, et };
}
