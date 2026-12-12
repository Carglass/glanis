import {
  BUILTIN_SOAP_TEMPLATE,
  BUILTIN_SOAP_TEMPLATE_ID,
  type Conflict,
  type DocumentationView,
  type Forbidden,
  type Invalid,
  type NoteTemplate,
  type NoteTemplateInput,
} from "@glanis/api-contract";
import * as Effect from "effect/Effect";
import type { SqlError } from "effect/sql/SqlError";
import { conflict, invalid } from "../../errors";
import { appendAudit } from "../../repos/audit";
import {
  type EncounterRow,
  getTemplate,
  getTemplateForVisitType,
  listTemplates as listTemplateRows,
  upsertTemplate,
} from "../../repos/encounters";
import { type ClinicianPrincipal, nowIso, orgRead, orgTransaction } from "../context";
import { requireCurrentActor } from "../staff-authority";
import { actorOf, requireRole, type Services, TRACKER } from "./context";

export const emptyDocumentation = (template: NoteTemplate): DocumentationView => ({
  templateId: template.id,
  sections: template.sections.map((s) => ({ key: s.key, title: s.title, text: "" })),
  diagnoses: [],
  problemUpdates: [],
  medicationChanges: [],
  procedures: [],
  carePlan: "",
  labels: [],
});

export const templateById = (org: string, id: string | null) =>
  Effect.gen(function* () {
    if (id === null) return null;
    const stored = yield* getTemplate(org, id);
    if (stored) return stored;
    return id === BUILTIN_SOAP_TEMPLATE_ID ? BUILTIN_SOAP_TEMPLATE : null;
  });

export const defaultTemplate = (org: string, visitType: string | null) =>
  Effect.gen(function* () {
    const forType = visitType === null ? undefined : yield* getTemplateForVisitType(org, visitType);
    return forType ?? (yield* templateById(org, BUILTIN_SOAP_TEMPLATE_ID)) ?? BUILTIN_SOAP_TEMPLATE;
  });

export const listNoteTemplates = (c: ClinicianPrincipal) =>
  Effect.gen(function* () {
    yield* requireRole(c, TRACKER);
    const stored = yield* orgRead(c.organizationId, listTemplateRows(c.organizationId));
    const builtinOverridden = stored.some((t) => t.id === BUILTIN_SOAP_TEMPLATE_ID);
    return { templates: builtinOverridden ? stored : [BUILTIN_SOAP_TEMPLATE, ...stored] };
  });

export const putNoteTemplate = (
  c: ClinicianPrincipal,
  templateId: string,
  input: NoteTemplateInput,
): Effect.Effect<NoteTemplate, Forbidden | Conflict | Invalid | SqlError, Services> =>
  Effect.gen(function* () {
    yield* requireRole(c, ["admin"]);
    const keys = input.sections.map((s) => s.key);
    if (new Set(keys).size !== keys.length) return yield* invalid("Section keys must be unique");
    const triggers = input.phrases.map((p) => p.trigger);
    if (new Set(triggers).size !== triggers.length) return yield* invalid("Phrase triggers must be unique");
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const at = yield* nowIso;
        const ok = yield* upsertTemplate({
          organizationId: c.organizationId,
          id: templateId,
          ...input,
          updatedBy: c.clinicianId,
          updatedAt: at,
        });
        if (!ok) return yield* conflict(`Another template is already the default for "${input.visitType}"`);
        yield* appendAudit(c.organizationId, {
          type: "note-template-updated",
          at,
          actor: actorOf(c),
          subject: null,
          details: { templateId, visitType: input.visitType },
        });
        return { id: templateId, ...input, builtin: false, updatedAt: at };
      }),
    );
  });

export const resolveTemplate = (row: EncounterRow) => templateById(row.organizationId, row.documentation.templateId);
