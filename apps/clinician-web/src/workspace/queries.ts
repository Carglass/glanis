import type { Chart, Patient } from "@glanis/api-contract";
import type { Subject } from "@glanis/domain";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { call } from "../api/runtime";
import { patientEncountersKey, summaryKey } from "../encounters/client";
import { useSignedIn } from "../session/session";

export const patientsKey = ["patients"] as const;
export const chartKey = (subject: Subject) => ["chart", subject] as const;

export function usePatients() {
  const { session } = useSignedIn();
  return useQuery({
    enabled: session.clinician.role !== "admin",
    queryKey: patientsKey,
    queryFn: () => call((api) => api.clinician.listPatients()),
  });
}

/** The patient's list entry, for labels shown before (or without) opening the chart. */
export function usePatient(subject: Subject): Patient | undefined {
  return usePatients().data?.patients.find((p) => p.subject === subject);
}

export function useChart(subject: Subject) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: chartKey(subject),
    queryFn: async (): Promise<Chart> => {
      const chart = await call((api) => api.clinician.chart({ params: { subject } }));
      // Keep the patient list's link status in step with the chart just read.
      const { linked } = chart.patient;
      qc.setQueryData<{ readonly patients: readonly Patient[] }>(patientsKey, (list) => {
        const patient = list?.patients.find((p) => p.subject === subject);
        if (!list || !patient || patient.linked === linked) return list;
        return { ...list, patients: list.patients.map((p) => (p === patient ? { ...p, linked } : p)) };
      });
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
      // The chart summary reads the same record.
      qc.invalidateQueries({ queryKey: summaryKey(subject) }),
      qc.invalidateQueries({ queryKey: patientEncountersKey(subject) }),
    ]);
  };
}
