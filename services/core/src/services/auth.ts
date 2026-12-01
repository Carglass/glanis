import type { Queryable } from "../db/database";
import { unauthorized } from "../errors";
import { clinicianByTokenHash } from "../repos/organizations";
import { linkByDeviceTokenHash } from "../repos/patients";
import { hashSecret } from "../tokens";
import type { ClinicianPrincipal, DevicePrincipal } from "./context";

export async function authenticateClinician(q: Queryable, token: string | undefined): Promise<ClinicianPrincipal> {
  if (!token) throw unauthorized();
  const c = await clinicianByTokenHash(q, hashSecret(token));
  if (!c) throw unauthorized("Unknown or inactive clinician token");
  return {
    kind: "clinician",
    clinicianId: c.id,
    organizationId: c.organizationId,
    displayName: c.displayName,
    role: c.role,
  };
}

export async function authenticateDevice(q: Queryable, token: string | undefined): Promise<DevicePrincipal> {
  if (!token) throw unauthorized();
  const link = await linkByDeviceTokenHash(q, hashSecret(token));
  if (!link) throw unauthorized("Unknown device token");
  return { kind: "device", organizationId: link.organizationId, subject: link.subject, patientKey: link.patientKey };
}
