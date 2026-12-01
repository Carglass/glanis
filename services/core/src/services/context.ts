import type { Clock } from "../clock";
import type { Database } from "../db/database";

export interface NodeDeps {
  db: Database;
  clock: Clock;
  nodeId: string;
}

/** The authenticated caller of a clinician route. */
export interface ClinicianPrincipal {
  kind: "clinician";
  clinicianId: string;
  organizationId: string;
  displayName: string;
  role: string;
}

/** The authenticated caller of a device route: one linked (organization, subject). */
export interface DevicePrincipal {
  kind: "device";
  organizationId: string;
  subject: string;
  patientKey: string;
}

export const nowIso = (deps: NodeDeps) => deps.clock.now().toISOString();
