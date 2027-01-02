import { GlanisApi } from "@glanis/api-contract";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { addAddendum, correctRecord, retractRecord } from "../services/encounters/amendments";
import { clinicalSummary } from "../services/encounters/chart";
import {
  cancelEncounter,
  completeRooming,
  resetDocumentation,
  saveDocumentation,
  saveRooming,
} from "../services/encounters/documentation";
import { signEncounter, validateEncounter } from "../services/encounters/signing";
import { listNoteTemplates, putNoteTemplate } from "../services/encounters/templates";
import { getEncounterView, listForPatient, tracker } from "../services/encounters/views";
import { holdResults, liftResultHold, releaseResult } from "../services/result-release";
import { asClinician } from "./handler";

/** Handlers of the `encounters` group. Role checks live in the service. */
export const encounterHandlers = HttpApiBuilder.group(GlanisApi, "encounters", (h) =>
  h.handleAll({
    tracker: () => asClinician((p) => tracker(p)),
    listForPatient: ({ params }) => asClinician((p) => listForPatient(p, params.subject)),
    get: ({ params }) => asClinician((p) => getEncounterView(p, params.encounterId)),
    saveRooming: ({ params, payload }) => asClinician((p) => saveRooming(p, params.encounterId, payload)),
    completeRooming: ({ params, payload }) =>
      asClinician((p) => completeRooming(p, params.encounterId, payload.expectedRevision)),
    saveDocumentation: ({ params, payload }) => asClinician((p) => saveDocumentation(p, params.encounterId, payload)),
    resetDocumentation: ({ params, payload }) =>
      asClinician((p) => resetDocumentation(p, params.encounterId, payload.expectedRevision, payload.planOnly)),
    validate: ({ params }) => asClinician((p) => validateEncounter(p, params.encounterId)),
    sign: ({ params, payload }) =>
      asClinician((p) => signEncounter(p, params.encounterId, payload.expectedRevision, payload.reviewedVersions)),
    cancel: ({ params, payload }) => asClinician((p) => cancelEncounter(p, params.encounterId, payload)),
    addAddendum: ({ params, payload }) =>
      asClinician((p) => addAddendum(p, params.encounterId, payload.text, payload.submissionId.toLowerCase())),
    clinicalSummary: ({ params }) => asClinician((p) => clinicalSummary(p, params.subject)),
    listTemplates: () => asClinician((p) => listNoteTemplates(p)),
    putTemplate: ({ params, payload }) => asClinician((p) => putNoteTemplate(p, params.templateId, payload)),
    correctRecord: ({ params, payload }) => asClinician((p) => correctRecord(p, params.recordId, payload)),
    retractRecord: ({ params, payload }) => asClinician((p) => retractRecord(p, params.recordId, payload)),
    releaseResult: ({ params, payload }) =>
      asClinician((p) => releaseResult(p, params.recordId, payload.expectedVersionId)),
    holdResults: ({ params, payload }) =>
      asClinician((p) => holdResults(p, params.subject, payload.target, payload.reason)),
    liftResultHold: ({ params }) => asClinician((p) => liftResultHold(p, params.id)),
  }),
);
