import { formatVitals, type NoteTemplate, signOffBlockers, vitalsView } from "@glanis/api-contract";
import {
  type CategoryId,
  type ClinicianLabel,
  codeSystemName,
  describeDosage,
  type MedicationDetails,
  medicationStatus,
  NKA_CODE,
  RecordContent,
  type UnitSystem,
  type VisitOrder,
} from "@glanis/domain";
import * as Schema from "effect/Schema";
import type { EncounterRow } from "../../repos/encounters";
import type { LabOrderRow } from "../../repos/lab-orders";
import { labOrderLabels } from "../lab-orders";
import { isActiveStatus, isNka, type RecordState, vitalsComponents } from "./chart";
import { newRecord, type Publication } from "./publication";
import { inspectSources } from "./sources";

/** What sign-off needs beyond the encounter: the clinic's unit system and who signs. */
export interface SignOffContext {
  readonly units: UnitSystem;
  /** The signing clinician's name: the default performer of a procedure done in the visit. */
  readonly signer: string;
  /** The visit's laboratory orders. Sign-off refers to each placed one. */
  readonly labOrders: readonly LabOrderRow[];
}

const renderNote = (
  row: EncounterRow,
  state: RecordState,
  units: UnitSystem,
  orders: readonly VisitOrder[],
): string => {
  const d = row.documentation;
  const r = row.rooming;
  const parts: string[] = [];
  if (r.chiefComplaint.trim()) parts.push(`Chief complaint: ${r.chiefComplaint.trim()}`);
  const vitals = formatVitals(vitalsView(r.vitals), units);
  if (vitals) parts.push(`Vitals: ${vitals}`);
  for (const s of d.sections) if (s.text.trim()) parts.push(`## ${s.title}\n${s.text.trim()}`);
  if (d.diagnoses.length > 0) {
    parts.push(
      `## Diagnoses\n${d.diagnoses
        .map((x) => `- ${x.title} (${codeSystemName(x.code.system)} ${x.code.code})${x.primary ? " [primary]" : ""}`)
        .join("\n")}`,
    );
  }
  const medRec = r.medicationReconciliation.filter((m) => m.status !== "taking");
  if (medRec.length > 0) {
    parts.push(
      `## Medication reconciliation\n${medRec.map((m) => `- ${state.active.get(m.recordId)?.content.title ?? ""}: ${m.status}${m.note ? ` — ${m.note}` : ""}`).join("\n")}`,
    );
  }
  const starts = d.medicationChanges.flatMap((m) => (m.action === "start" ? [m] : []));
  if (starts.length > 0) {
    parts.push(
      `## Medications started\n${starts
        .map((m) => {
          const dosage = describeDosage({
            medication: { status: "active", source: "prescribed", dosage: dosageOf(m) },
          });
          return `- ${m.title}${dosage ? ` · ${dosage}` : ""}`;
        })
        .join("\n")}`,
    );
  }
  for (const o of orders) parts.push(`${o.kind}: ${o.title} — ${o.instructions}`);
  if (d.carePlan.trim()) parts.push(`## Care plan\n${d.carePlan.trim()}`);
  return parts.join("\n\n");
};

type Start = Extract<EncounterRow["documentation"]["medicationChanges"][number], { action: "start" }>;

const dosageOf = (m: Start) => ({
  ...(m.dose ? { dose: m.dose } : {}),
  ...(m.route ? { route: m.route } : {}),
  ...(m.frequency ? { frequency: m.frequency } : {}),
  ...(m.asNeeded ? { asNeeded: true } : {}),
  ...(m.instructions ? { text: m.instructions } : {}),
});

const withoutReason = ({ statusReason: _, ...rest }: MedicationDetails) => rest;

/**
 * Everything sign-off would publish, or what blocks it. Chart changes must name current,
 * non-retracted records of the right category for this patient.
 *
 * Each published record carries the visit-wide sensitivity labels plus its own item labels; the
 * visit note carries every label of the visit, since it mentions every output.
 */
export const planSignOff = (
  row: EncounterRow,
  template: NoteTemplate | null,
  state: RecordState,
  ctx: SignOffContext,
) => {
  const missing = signOffBlockers(row.rooming, row.documentation, template);
  const sources = inspectSources(row, state);
  if (sources.blocked) missing.push("withdrawn-source");
  if (!template) missing.push("template");
  if (row.status !== "in_progress") missing.push("documentation");
  if (!row.roomedAt) missing.push("rooming");
  const d = row.documentation;
  const r = row.rooming;
  // Visit-wide sensitivity labels follow every published output, including prescriptions.
  const labels = d.labels;
  const withItem = (item: readonly ClinicianLabel[] = []) => [...new Set([...labels, ...item])];
  const pubs: Publication[] = [];
  const head = (recordId: string, category: CategoryId, what: string) => {
    const v = state.active.get(recordId);
    if (!v || v.header.body.category !== category) {
      missing.push(`${what}:${recordId}`);
      return;
    }
    return v;
  };
  const effectiveAt = row.arrivedAt;
  const base = { encounterId: row.id, effectiveAt };

  const medicationLabels = r.medicationReconciliation.flatMap((m) =>
    m.status === "taking" ? [] : (state.active.get(m.recordId)?.header.body.labels ?? []),
  );
  const itemLabels = [
    ...d.diagnoses.flatMap((x) => x.labels ?? []),
    ...d.medicationChanges.flatMap((m) => (m.action === "start" ? (m.labels ?? []) : [])),
    ...d.procedures.flatMap((p) => p.labels ?? []),
    ...(r.allergyReview.state === "no-known-allergies" ? [] : r.allergyReview.added.flatMap((a) => a.labels ?? [])),
  ];
  // Once the visit is closed nobody can authorize a draft, so it is settled first.
  if (ctx.labOrders.some((o) => o.status === "draft")) missing.push("lab-order-draft");
  const orders = [
    ...(d.orders ?? []),
    ...ctx.labOrders
      .filter((o) => o.status !== "draft" && o.status !== "cancelled")
      .map(({ id, title, code, instructions, ...o }) => ({
        kind: "lab" as const,
        id,
        title,
        code,
        instructions,
        labels: labOrderLabels(o, d),
      })),
  ];
  const note = renderNote(row, state, ctx.units, orders);
  if (note.length > 50_000) missing.push("note-too-long");
  pubs.push(
    newRecord(
      "encounters",
      [
        ...labels,
        ...sources.labels,
        ...(d.sourceLabels ?? []),
        ...medicationLabels,
        ...itemLabels,
        ...orders.flatMap((o) => o.labels ?? []),
      ],
      {
        title: row.visitType ? `Visit note — ${row.visitType}` : "Visit note",
        text: note,
        ...base,
      },
    ),
  );

  const components = vitalsComponents(r.vitals);
  if (components.length > 0) {
    pubs.push(
      // No generated text: readers show the components in their own units, and text stays authored.
      newRecord("vitals", labels, {
        title: "Vital signs",
        components,
        encounterId: row.id,
        effectiveAt: row.roomedAt ?? row.arrivedAt,
      }),
    );
  }

  for (const dx of d.diagnoses.filter((x) => x.addToProblemList)) {
    pubs.push(
      newRecord("conditions", withItem(dx.labels), {
        title: dx.title,
        code: dx.code,
        clinicalStatus: "active",
        ...(dx.onsetAt ? { onsetAt: dx.onsetAt } : {}),
        ...base,
      }),
    );
  }
  for (const u of d.problemUpdates) {
    const v = head(u.recordId, "conditions", "problem");
    if (!v || v.content.clinicalStatus === u.clinicalStatus) continue;
    const { resolvedAt: _, ...content } = v.content;
    const resolvedAt = u.clinicalStatus === "resolved" ? (u.resolvedAt ?? effectiveAt) : undefined;
    pubs.push({
      recordId: v.header.body.recordId,
      previous: v,
      category: "conditions",
      labels,
      content: {
        ...content,
        clinicalStatus: u.clinicalStatus,
        ...(resolvedAt ? { resolvedAt } : {}),
        ...(u.note ? { text: u.note } : {}),
        encounterId: row.id,
      },
    });
  }

  // Medications. Rooming reconciliation "stopped" and documented stops end the medication; "not
  // taking as prescribed" flags it and "taking" clears that flag; starts add one.
  const stops = new Map<string, string | undefined>();
  // A patient-reported stop happened at an unknown date before this visit, so it records none.
  const reported = new Set<string>();
  const flags = new Map<string, { status: "active" | "not-taking"; note: string | undefined }>();
  for (const m of r.medicationReconciliation) {
    if (m.status === "stopped") {
      stops.set(m.recordId, m.note ? `Patient reports stopped: ${m.note}` : "Patient reports stopped");
      reported.add(m.recordId);
    } else {
      head(m.recordId, "medications", "medication");
      flags.set(m.recordId, { status: m.status === "taking" ? "active" : "not-taking", note: m.note });
    }
  }
  for (const m of d.medicationChanges) {
    if (m.action === "stop") {
      stops.set(m.recordId, m.reason ? `Stopped: ${m.reason}` : "Stopped");
      reported.delete(m.recordId);
    } else {
      const dosage = dosageOf(m);
      pubs.push(
        newRecord("medications", withItem(m.labels), {
          title: m.title,
          ...(m.code ? { code: m.code } : {}),
          ...(m.instructions ? { text: m.instructions } : {}),
          clinicalStatus: "active",
          medication: {
            status: "active",
            source: "prescribed",
            ...(ctx.signer ? { prescriber: ctx.signer } : {}),
            ...(Object.keys(dosage).length > 0 ? { dosage } : {}),
            startedAt: effectiveAt,
          },
          ...base,
        }),
      );
    }
  }
  for (const [recordId, text] of stops) {
    flags.delete(recordId);
    const v = head(recordId, "medications", "medication");
    if (!v || v.content.clinicalStatus === "inactive") continue;
    const previous = v.content.medication;
    pubs.push({
      recordId: v.header.body.recordId,
      previous: v,
      category: "medications",
      labels,
      content: {
        ...v.content,
        clinicalStatus: "inactive",
        medication: {
          ...(previous ? withoutReason(previous) : {}),
          status: "stopped",
          source: previous?.source ?? "prescribed",
          ...(reported.has(recordId) ? {} : { stoppedAt: effectiveAt }),
        },
        ...(text ? { stopReason: text } : {}),
        encounterId: row.id,
      },
    });
  }
  for (const [recordId, flag] of flags) {
    const v = state.active.get(recordId);
    if (v?.header.body.category !== "medications" || v.content.clinicalStatus === "inactive") continue;
    if (medicationStatus(v.content) === flag.status) continue;
    const kept = v.content.medication ? withoutReason(v.content.medication) : { source: "prescribed" as const };
    pubs.push({
      recordId: v.header.body.recordId,
      previous: v,
      category: "medications",
      labels,
      content: {
        ...v.content,
        medication: {
          ...kept,
          status: flag.status,
          ...(flag.status === "not-taking" && flag.note ? { statusReason: flag.note } : {}),
        },
        encounterId: row.id,
      },
    });
  }

  // Allergies.
  const review = r.allergyReview;
  const activeAllergies = [...state.active.values()].filter(
    (v) => v.header.body.category === "allergies" && isActiveStatus(v),
  );
  const resolved = new Set<string>();
  for (const item of review.items) {
    const v = head(item.recordId, "allergies", "allergy");
    if (!v || item.status !== "resolved") continue;
    resolved.add(item.recordId);
    if (v.content.clinicalStatus === "resolved") continue;
    pubs.push({
      recordId: v.header.body.recordId,
      previous: v,
      category: "allergies",
      labels,
      content: { ...v.content, clinicalStatus: "resolved", encounterId: row.id },
    });
  }
  const remainingReal = activeAllergies.filter((v) => !isNka(v) && !resolved.has(v.header.body.recordId));
  if (review.state === "no-known-allergies") {
    const resolvingNka = activeAllergies.some((v) => isNka(v) && resolved.has(v.header.body.recordId));
    if (remainingReal.length > 0 || review.added.length > 0 || resolvingNka) missing.push("allergy-review");
    else if (!activeAllergies.some(isNka)) {
      pubs.push(
        newRecord("allergies", labels, {
          title: "No known allergies",
          code: NKA_CODE,
          clinicalStatus: "active",
          ...base,
        }),
      );
    }
  } else {
    for (const a of review.added) {
      pubs.push(
        newRecord("allergies", withItem(a.labels), {
          title: a.title,
          ...(a.code ? { code: a.code } : {}),
          clinicalStatus: "active",
          allergy: {
            type: a.type ?? "allergy",
            category: a.category ?? "medication",
            ...(a.criticality ? { criticality: a.criticality } : {}),
            ...(a.reaction ? { reaction: a.reaction } : {}),
            ...(a.severity ? { severity: a.severity } : {}),
          },
          ...base,
        }),
      );
    }
    // A recorded allergy ends an earlier No Known Allergies statement.
    if (review.added.length > 0) {
      for (const v of activeAllergies.filter(isNka)) {
        pubs.push({
          recordId: v.header.body.recordId,
          previous: v,
          category: "allergies",
          labels,
          content: { ...v.content, clinicalStatus: "inactive", encounterId: row.id },
        });
      }
    }
  }

  for (const { labels: orderLabels, ...order } of orders) {
    if (!order.title.trim() || !order.instructions.trim()) missing.push("order");
    const prescription = order.kind === "prescription";
    pubs.push(
      newRecord(prescription ? "medications" : "care-plan", withItem(orderLabels), {
        ...base,
        order,
        title: order.title,
        ...(order.code ? { code: order.code } : {}),
        text: `${order.kind}: ${order.instructions}`,
        ...(prescription
          ? {
              clinicalStatus: "active" as const,
              medication: {
                status: "active" as const,
                source: "prescribed" as const,
                ...(ctx.signer ? { prescriber: ctx.signer } : {}),
                dosage: { text: order.instructions },
                startedAt: effectiveAt,
              },
            }
          : {}),
      }),
    );
  }
  for (const p of d.procedures) {
    const performer = p.performer ?? (ctx.signer || undefined);
    pubs.push(
      newRecord("procedures", withItem(p.labels), {
        title: p.title,
        ...(p.code ? { code: p.code } : {}),
        ...(performer ? { performer } : {}),
        encounterId: row.id,
        effectiveAt: p.performedAt ?? effectiveAt,
      }),
    );
  }
  if (d.carePlan.trim()) {
    // Retain the visit-wide sensitivity labels even when only the note cites a source.
    pubs.push(
      newRecord("care-plan", [...labels, ...sources.labels, ...(d.sourceLabels ?? [])], {
        title: "Care plan",
        text: d.carePlan.trim(),
        ...base,
      }),
    );
  }
  if (new Set(pubs.map((p) => p.recordId)).size !== pubs.length) missing.push("duplicate-record-update");
  // Signed content must decode for every reader of the feed; never sign what the schema rejects.
  if (pubs.some((p) => !Schema.is(RecordContent)(p.content))) missing.push("invalid-record");
  return { missing: [...new Set(missing)], pubs };
};
