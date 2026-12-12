import { Conflict, CurrentClinician, Forbidden, GlanisApi, Invalid, NotFound } from "@glanis/api-contract";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSignerError } from "../crypto/org-signer";
import type { ClinicianPrincipal } from "../services/context";
import * as encounters from "../services/encounters";

type DomainError = Forbidden | NotFound | Conflict | Invalid;

const isDomainError = (e: unknown): e is DomainError =>
  e instanceof Forbidden || e instanceof NotFound || e instanceof Conflict || e instanceof Invalid;

/** Contract errors stay typed; infrastructure failures (`SqlError`, `OrgSignerError`) are defects (500). */
const run = <A, E extends DomainError | SqlError | OrgSignerError, R>(
  f: (p: ClinicianPrincipal) => Effect.Effect<A, E, R>,
): Effect.Effect<A, DomainError, R | CurrentClinician> =>
  Effect.flatMap(CurrentClinician, (p) =>
    Effect.catch(f(p), (e) => (isDomainError(e) ? Effect.fail(e) : Effect.die(e))),
  );

/** Handlers of the `encounters` group. Role checks live in the service. */
export const encounterHandlers = HttpApiBuilder.group(GlanisApi, "encounters", (h) =>
  h.handleAll({
    tracker: () => run((p) => encounters.tracker(p)),
    listForPatient: ({ params }) => run((p) => encounters.listForPatient(p, params.subject)),
    get: ({ params }) => run((p) => encounters.getEncounterView(p, params.encounterId)),
    saveRooming: ({ params, payload }) => run((p) => encounters.saveRooming(p, params.encounterId, payload)),
    completeRooming: ({ params, payload }) =>
      run((p) => encounters.completeRooming(p, params.encounterId, payload.expectedRevision)),
    saveDocumentation: ({ params, payload }) =>
      run((p) => encounters.saveDocumentation(p, params.encounterId, payload)),
    resetDocumentation: ({ params, payload }) =>
      run((p) => encounters.resetDocumentation(p, params.encounterId, payload.expectedRevision)),
    validate: ({ params }) => run((p) => encounters.validateEncounter(p, params.encounterId)),
    sign: ({ params, payload }) =>
      run((p) => encounters.signEncounter(p, params.encounterId, payload.expectedRevision, payload.reviewedVersions)),
    cancel: ({ params, payload }) => run((p) => encounters.cancelEncounter(p, params.encounterId, payload)),
    addAddendum: ({ params, payload }) =>
      run((p) => encounters.addAddendum(p, params.encounterId, payload.text, payload.submissionId.toLowerCase())),
    clinicalSummary: ({ params }) => run((p) => encounters.clinicalSummary(p, params.subject)),
    listTemplates: () => run((p) => encounters.listNoteTemplates(p)),
    putTemplate: ({ params, payload }) => run((p) => encounters.putNoteTemplate(p, params.templateId, payload)),
    correctRecord: ({ params, payload }) => run((p) => encounters.correctRecord(p, params.recordId, payload)),
    retractRecord: ({ params, payload }) => run((p) => encounters.retractRecord(p, params.recordId, payload)),
  }),
);
