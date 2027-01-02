import type { Chart, Patient } from "@glanis/api-contract";
import type { Subject } from "@glanis/domain";
import { type QueryObserverOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { call } from "../api/runtime";
import { patientEncountersKey, summaryKey } from "../encounters/client";
import { useSignedIn } from "../session/session";

export const patientsKey = ["patients"] as const;
/** The results in-basket. */
export const resultsKey = ["results"] as const;
export const chartKey = (subject: Subject) => ["chart", subject] as const;

/** The list is large and never compressed, so views that only show names tolerate one this old. */
const PATIENTS_STALE_MS = 60_000;
/** For choosing a patient or acting on their registration: another desk may have just changed it. */
export const CURRENT_PATIENTS_STALE_MS = 5_000;

interface PatientList {
  readonly patients: readonly Patient[];
}

export function usePatients(staleTime: QueryObserverOptions<PatientList>["staleTime"] = PATIENTS_STALE_MS) {
  const { session } = useSignedIn();
  return useQuery({
    enabled: session.clinician.role !== "admin",
    queryKey: patientsKey,
    queryFn: (): Promise<PatientList> => call((api) => api.clinician.listPatients()),
    staleTime,
  });
}

/** The active nurses and physicians of the clinic. */
export const useCareTeam = () =>
  useQuery({
    queryKey: ["care-team"],
    queryFn: () => call((api) => api.practice.careTeam()),
    staleTime: PATIENTS_STALE_MS,
  });

/** The patient's list entry, for labels shown before (or without) opening the chart. */
export function usePatient(subject: Subject): Patient | undefined {
  const find = (list: PatientList | undefined) => list?.patients.find((p) => p.subject === subject);
  // A list without this patient predates their registration: it cannot name them, however recent.
  return find(usePatients((query) => (find(query.state.data) ? PATIENTS_STALE_MS : CURRENT_PATIENTS_STALE_MS)).data);
}

export function useChart(subject: Subject) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: chartKey(subject),
    queryFn: async (): Promise<Chart> => {
      const chart = await call((api) => api.clinician.chart({ params: { subject } }));
      // Keep the patient list's link status in step with the chart just read.
      const { linked } = chart.patient;
      const list = qc.getQueryState<PatientList>(patientsKey);
      if (list?.data?.patients.some((p) => p.subject === subject && p.linked !== linked))
        qc.setQueryData<PatientList>(
          patientsKey,
          { patients: list.data.patients.map((p) => (p.subject === subject ? { ...p, linked } : p)) },
          // One entry changed: the list is as old as before, and still stale if it was invalidated.
          { updatedAt: list.isInvalidated ? 0 : list.dataUpdatedAt },
        );
      return chart;
    },
    // Every chart view is an audited access: refresh on demand, not on a timer.
    refetchOnWindowFocus: false,
  });
}

export function useRefreshChart(subject: Subject) {
  const qc = useQueryClient();
  return async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: chartKey(subject) }),
      qc.invalidateQueries({ queryKey: patientsKey }),
      qc.invalidateQueries({ queryKey: resultsKey }),
      // The visit page's summary reads the same record.
      qc.invalidateQueries({ queryKey: summaryKey(subject) }),
      qc.invalidateQueries({ queryKey: patientEncountersKey(subject) }),
    ]);
  };
}
