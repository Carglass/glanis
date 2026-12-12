import { formatVitals, type NoteTemplate, signOffBlockers, vitalsView } from "@glanis/api-contract";
import type { CategoryId } from "@glanis/domain";
import type { EncounterRow } from "../../repos/encounters";
import { isActiveStatus, isNka, NKA_CODE, type RecordState, vitalsComponents } from "./chart";
import { newRecord, type Publication } from "./publication";
import { inspectSources } from "./sources";

const renderNote = (row: EncounterRow, state: RecordState): string => {
  const d = row.documentation;
  const r = row.rooming;
  const parts: string[] = [];
  if (r.chiefComplaint.trim()) parts.push(`Chief complaint: ${r.chiefComplaint.trim()}`);
  const vitals = formatVitals(vitalsView(r.vitals));
  if (vitals) parts.push(`Vitals: ${vitals}`);
  for (const s of d.sections) if (s.text.trim()) parts.push(`## ${s.title}\n${s.text.trim()}`);
  if (d.diagnoses.length > 0) {
    parts.push(
      `## Diagnoses\n${d.diagnoses
        .map(
          (x) =>
            `- ${x.title} (${x.code.system === "http://hl7.org/fhir/sid/icd-10" ? "ICD-10 " : ""}${x.code.code})${x.primary ? " [primary]" : ""}`,
        )
        .join("\n")}`,
    );
  }
  const medRec = r.medicationReconciliation.filter((m) => m.status !== "taking");
  if (medRec.length > 0) {
    parts.push(
      `## Medication reconciliation\n${medRec.map((m) => `- ${state.active.get(m.recordId)?.content.title ?? ""}: ${m.status}${m.note ? ` — ${m.note}` : ""}`).join("\n")}`,
    );
  }
  for (const o of d.orders ?? []) parts.push(`${o.kind}: ${o.title} — ${o.instructions}`);
  if (d.carePlan.trim()) parts.push(`## Care plan\n${d.carePlan.trim()}`);
  return parts.join("\n\n");
};

/**
 * Everything sign-off would publish, or what blocks it. Chart changes must name current,
 * non-retracted records of the right category for this patient.
 */
export const planSignOff = (row: EncounterRow, template: NoteTemplate | null, state: RecordState) => {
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
  const note = renderNote(row, state);
  if (note.length > 50_000) missing.push("note-too-long");
  pubs.push(
    newRecord("encounters", [...labels, ...sources.labels, ...(d.sourceLabels ?? []), ...medicationLabels], {
      title: row.visitType ? `Visit note — ${row.visitType}` : "Visit note",
      text: note || "(empty)",
      ...base,
    }),
  );

  const components = vitalsComponents(r.vitals);
  if (components.length > 0) {
    pubs.push(
      newRecord("vitals", labels, {
        title: "Vital signs",
        text: formatVitals(vitalsView(r.vitals)),
        components,
        encounterId: row.id,
        effectiveAt: row.roomedAt ?? row.arrivedAt,
      }),
    );
  }

  for (const dx of d.diagnoses.filter((x) => x.addToProblemList)) {
    pubs.push(newRecord("conditions", labels, { title: dx.title, code: dx.code, clinicalStatus: "active", ...base }));
  }
  for (const u of d.problemUpdates) {
    const v = head(u.recordId, "conditions", "problem");
    if (!v || v.content.clinicalStatus === u.clinicalStatus) continue;
    pubs.push({
      recordId: v.header.body.recordId,
      previous: v,
      category: "conditions",
      labels,
      content: {
        ...v.content,
        clinicalStatus: u.clinicalStatus,
        ...(u.note ? { text: u.note } : {}),
        encounterId: row.id,
      },
    });
  }

  // Medications: rooming reconciliation "stopped" and documented stops end the medication; starts add one.
  const stops = new Map<string, string | undefined>();
  for (const m of r.medicationReconciliation) {
    if (m.status === "stopped")
      stops.set(m.recordId, m.note ? `Patient reports stopped: ${m.note}` : "Patient reports stopped");
    else head(m.recordId, "medications", "medication");
  }
  for (const m of d.medicationChanges) {
    if (m.action === "stop") stops.set(m.recordId, m.reason ? `Stopped: ${m.reason}` : "Stopped");
    else {
      pubs.push(
        newRecord("medications", labels, {
          title: m.title,
          ...(m.code ? { code: m.code } : {}),
          ...(m.instructions ? { text: m.instructions } : {}),
          clinicalStatus: "active",
          ...base,
        }),
      );
    }
  }
  for (const [recordId, text] of stops) {
    const v = head(recordId, "medications", "medication");
    if (!v || v.content.clinicalStatus === "inactive") continue;
    pubs.push({
      recordId: v.header.body.recordId,
      previous: v,
      category: "medications",
      labels,
      content: { ...v.content, clinicalStatus: "inactive", ...(text ? { stopReason: text } : {}), encounterId: row.id },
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
      const text = [a.reaction && `Reaction: ${a.reaction}`, a.severity && `Severity: ${a.severity}`]
        .filter(Boolean)
        .join(". ");
      pubs.push(
        newRecord("allergies", labels, {
          title: a.title,
          ...(a.code ? { code: a.code } : {}),
          ...(text ? { text } : {}),
          clinicalStatus: "active",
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

  for (const order of d.orders ?? []) {
    if (!order.title.trim() || !order.instructions.trim()) missing.push("order");
    const prescription = order.kind === "prescription";
    pubs.push(
      newRecord(prescription ? "medications" : "care-plan", labels, {
        ...base,
        order,
        title: order.title,
        text: `${order.kind}: ${order.instructions}`,
        ...(prescription ? { clinicalStatus: "active" as const } : {}),
      }),
    );
  }
  for (const p of d.procedures) {
    pubs.push(
      newRecord("procedures", labels, {
        title: p.title,
        ...(p.code ? { code: p.code } : {}),
        encounterId: row.id,
        effectiveAt: p.performedAt ?? effectiveAt,
      }),
    );
  }
  if (d.carePlan.trim()) {
    // Source provenance is kept per visit, so a care plan is labelled as if it holds cited text.
    pubs.push(
      newRecord("care-plan", [...labels, ...sources.labels, ...(d.sourceLabels ?? [])], {
        title: "Care plan",
        text: d.carePlan.trim(),
        ...base,
      }),
    );
  }
  if (new Set(pubs.map((p) => p.recordId)).size !== pubs.length) missing.push("duplicate-record-update");
  return { missing: [...new Set(missing)], pubs };
};
