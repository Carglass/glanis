import { type Forbidden, OPEN_ENCOUNTER_STATUSES, type StaffRole } from "@glanis/api-contract";
import type { AuditActor, Crypto } from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { OrgSigner } from "../../crypto/org-signer";
import { conflict, forbidden } from "../../errors";
import type { EncounterRow } from "../../repos/encounters";
import type { ClinicianPrincipal, NodeIdentity } from "../context";

export type Services = SqlClient.SqlClient | Crypto;
export type SigningServices = Services | OrgSigner | NodeIdentity;

export const CLINICAL: readonly StaffRole[] = ["nurse", "physician"];
export const PHYSICIAN: readonly StaffRole[] = ["physician"];
export const TRACKER: readonly StaffRole[] = ["nurse", "physician", "admin"];

export const requireRole = (c: ClinicianPrincipal, allowed: readonly StaffRole[]): Effect.Effect<void, Forbidden> =>
  (allowed as readonly string[]).includes(c.role)
    ? Effect.void
    : Effect.fail(forbidden(`The ${c.role} role may not do this`, { allowedRoles: allowed }));

export const actorOf = (c: ClinicianPrincipal): AuditActor => ({ kind: "clinician", id: c.clinicianId });

export const stale = () => conflict("This encounter changed. Reload it and apply your change again.");

export const isOpen = (row: EncounterRow) => OPEN_ENCOUNTER_STATUSES.includes(row.status);
