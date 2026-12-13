import { expandSmartText, vitalsView } from "@glanis/api-contract";
import type { ClinicianLabel, UnitSystem, VersionId } from "@glanis/domain";
import { applyTemplate } from "./model";
import type { ClinicalSummary, DocumentationInput, NoteTemplate, Phrase, RoomingInput } from "./wire";

/**
 * Smart text: live patient data and clinic phrases inserted into a note section. A clinician types a
 * token (`.vitals`, or a template phrase such as `.normalexam`) and presses Tab, or picks it from the
 * section's insert menu. The inserted text is a snapshot; later chart changes never rewrite it.
 *
 * Expansion is the contract's `expandSmartText` (the same rule the node applies), plus `.results`.
 */
export const BUILTIN_TOKENS = [".cc", ".vitals", ".problems", ".meds", ".allergies", ".results"] as const;

export interface SmartSource {
  /** This visit's rooming (its vitals win over the chart's latest). */
  readonly rooming: RoomingInput;
  readonly summary: ClinicalSummary | undefined;
  /** The clinic's unit system for measurements; metric when absent. */
  readonly units?: UnitSystem;
  readonly inherit?: (labels: readonly ClinicianLabel[], versions: readonly VersionId[]) => void;
}

/** Results still held for review stay out: the note reaches the patient at once. */
function results(summary: ClinicalSummary): string {
  const released = summary.recentResults.filter((r) => !r.releaseAt);
  if (released.length === 0) return "No recent results.";
  return released
    .map(
      (r) =>
        `- ${[r.title, r.text, r.effectiveAt ? `(${r.effectiveAt.slice(0, 10)})` : "", r.abnormal ? "(abnormal)" : ""]
          .filter(Boolean)
          .join(" ")}`,
    )
    .join("\n");
}

/** The text a token expands to, or `null` when it is not a known token (or the chart is not loaded). */
export function expansionFor(token: string, phrases: readonly Phrase[], src: SmartSource): string | null {
  if (!/^\.[a-z][a-z0-9-]*$/.test(token)) return null;
  const phrase = phrases.find((p) => p.trigger === token);
  if (!src.summary) return phrase?.text ?? null;

  const rooming = { ...src.rooming, vitals: vitalsView(src.rooming.vitals) };
  const expanded = expandSmartText(token, {
    summary: src.summary,
    rooming,
    phrases,
    ...(src.units ? { units: src.units } : {}),
    ...(src.inherit ? { inherit: src.inherit } : {}),
  });
  if (token === ".results") return results(src.summary);
  return expanded === token ? null : expanded;
}

/** Expands every known token in a block of text (template default text). Unknown tokens stay as typed. */
export function expandAll(text: string, phrases: readonly Phrase[], src: SmartSource): string {
  return text.replace(/(^|[^A-Za-z0-9])(\.[a-z][a-z0-9-]*)/g, (whole, lead: string, token: string) => {
    const expanded = expansionFor(token, phrases, src);
    return expanded === null ? whole : lead + expanded;
  });
}

export interface Expanded {
  readonly text: string;
  readonly caret: number;
}

/**
 * Expands the token ending at `caret`. `null` when the word before the caret is not a token, so Tab
 * keeps its usual meaning (moving focus) and keyboard users are never trapped.
 */
export function expandAt(text: string, caret: number, phrases: readonly Phrase[], src: SmartSource): Expanded | null {
  const match = /(^|\s)(\.[a-z][a-z0-9-]*)$/.exec(text.slice(0, caret));
  const token = match?.[2];
  if (!token) return null;
  const expansion = expansionFor(token, phrases, src);
  if (expansion === null) return null;
  const start = caret - token.length;
  return { text: text.slice(0, start) + expansion + text.slice(caret), caret: start + expansion.length };
}

/** Inserts text at the caret (the insert menu), on a line of its own when the caret is mid-line. */
export function insertAt(text: string, caret: number, insertion: string): Expanded {
  const at = Math.max(0, Math.min(caret, text.length));
  const chunk = (at > 0 && text[at - 1] !== "\n" ? "\n" : "") + insertion;
  // Text left on the line after the caret moves to its own line too.
  const after = at < text.length && text[at] !== "\n" ? "\n" : "";
  return { text: text.slice(0, at) + chunk + after + text.slice(at), caret: at + chunk.length };
}

export function smartTemplate(doc: DocumentationInput, template: NoteTemplate, src: SmartSource): DocumentationInput {
  const labels = new Set(doc.sourceLabels);
  const versions = new Set(doc.sourceVersionIds);
  const next = applyTemplate(doc, template, (text) =>
    expandAll(text, template.phrases, {
      ...src,
      inherit: (added, ids) => {
        for (const label of added) labels.add(label);
        for (const id of ids) versions.add(id);
      },
    }),
  );
  return { ...next, sourceVersionIds: [...versions], sourceLabels: [...labels] };
}
