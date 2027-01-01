import type { DocumentationInput, Encounter, RoomingInput } from "@glanis/api-contract";
import { ApiError } from "@glanis/api-contract";
import type { Subject, VersionId } from "@glanis/domain";
import { useQuery } from "@tanstack/react-query";
import { call, classify, read } from "../api/runtime";
import { DocAutosaver } from "./doc-autosaver";
import { type DocFor, type DocKind, EncounterDocs, snapshotOf } from "./registry";

/**
 * Every encounter call the UI makes, through the shared `call` (so each request carries the
 * session binding: a cookie swapped by another tab answers 401 instead of acting as someone else).
 */

export const encounterKey = (id: string) => ["encounter", id] as const;
export const trackerKey = ["encounters", "unsigned"] as const;
export const patientEncountersKey = (subject: Subject) => ["encounters", "patient", subject] as const;
export const summaryKey = (subject: Subject) => ["clinical-summary", subject] as const;
/** Shared with the template admin page, so an edit there refreshes open notes. */
export const templatesKey = ["templates"] as const;

/**
 * The session's encounter work registry, wired to the node. Every node response for an encounter
 * passes through `docs.observe`, so both parts' revisions stay current.
 */
export function createEncounterDocs(): EncounterDocs {
  const docs: EncounterDocs = new EncounterDocs(
    <K extends DocKind>(encounterId: string, kind: K) =>
      new DocAutosaver<DocFor<K>>({
        save: async (doc, expectedRevision) => {
          const params = { encounterId };
          const encounter = await call((api) =>
            kind === "rooming"
              ? api.encounters.saveRooming({ params, payload: { expectedRevision, rooming: doc as RoomingInput } })
              : api.encounters.saveDocumentation({
                  params,
                  payload: { expectedRevision, documentation: doc as DocumentationInput },
                }),
          );
          docs.observe(encounter);
          // A blocked response acknowledges the rooming write but hides the saved values.
          if (kind === "rooming" && encounter.requiresNoteReset)
            return { doc, revision: encounter.revision, closed: false };
          return snapshotOf(encounter, kind);
        },
        refetch: async () => {
          const encounter = await call((api) => api.encounters.get({ params: { encounterId } }));
          docs.observe(encounter);
          if (encounter.requiresNoteReset)
            throw new Error("Review the withdrawn source before resolving this conflict.");
          return snapshotOf(encounter, kind);
        },
        classify: (e) => classify(e).kind,
        describe: (e) => classify(e).message,
      }),
  );
  return docs;
}

export function useEncounter(id: string, enabled: boolean) {
  return useQuery({
    queryKey: encounterKey(id),
    queryFn: () => call((api) => api.encounters.get({ params: { encounterId: id } })),
    enabled,
    // Every read of clinical content is audited: refresh on demand, not on focus.
    refetchOnWindowFocus: false,
  });
}

export function useTracker(enabled: boolean) {
  return useQuery({
    queryKey: trackerKey,
    queryFn: async () => (await read((api) => api.encounters.tracker())).encounters,
    enabled,
    refetchInterval: 60_000,
  });
}

export function usePatientEncounters(subject: Subject, refetchInterval: number | false = false) {
  return useQuery({
    queryKey: patientEncountersKey(subject),
    queryFn: async () => (await read((api) => api.encounters.listForPatient({ params: { subject } }))).encounters,
    refetchInterval,
    refetchOnWindowFocus: false,
  });
}

export function useClinicalSummary(subject: Subject) {
  return useQuery({
    queryKey: summaryKey(subject),
    queryFn: () => read((api) => api.encounters.clinicalSummary({ params: { subject } })),
    refetchOnWindowFocus: false,
  });
}

export function useVisitLabOrders(encounterId: string) {
  return useQuery({
    queryKey: ["lab-orders", encounterId],
    queryFn: async () => (await call((api) => api.labOrders.listForVisit({ params: { encounterId } }))).orders,
    // Audited like the visit itself.
    refetchOnWindowFocus: false,
  });
}

export function useTemplates(enabled = true) {
  return useQuery({
    queryKey: templatesKey,
    queryFn: async () => (await call((api) => api.encounters.listTemplates())).templates,
    enabled,
    staleTime: 60_000,
  });
}

export const completeRooming = (encounterId: string, expectedRevision: number): Promise<Encounter> =>
  call((api) => api.encounters.completeRooming({ params: { encounterId }, payload: { expectedRevision } }));

export const signEncounter = (encounterId: string, expectedRevision: number, reviewedVersions: readonly VersionId[]) =>
  call((api) => api.encounters.sign({ params: { encounterId }, payload: { expectedRevision, reviewedVersions } }));

export const cancelEncounter = (encounterId: string, expectedRevision: number, reason: string): Promise<Encounter> =>
  call((api) => api.encounters.cancel({ params: { encounterId }, payload: { expectedRevision, reason } }));

export const addAddendum = (encounterId: string, text: string, submissionId: string) =>
  call((api) => api.encounters.addAddendum({ params: { encounterId }, payload: { text, submissionId } }));

/** The node's 422 pre-sign `details.missing`, when that is what the error carries. */
export function missingFrom(error: unknown): readonly string[] | null {
  if (!(error instanceof ApiError) || error.status !== 422) return null;
  const details = error.details as { readonly missing?: unknown } | undefined;
  return Array.isArray(details?.missing) ? details.missing.filter((m): m is string => typeof m === "string") : null;
}
