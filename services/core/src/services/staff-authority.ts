import * as Effect from "effect/Effect";
import { forbidden } from "../errors";
import { getStaff } from "../repos/encounters";
import type { ClinicianPrincipal } from "./context";

/**
 * Authentication may precede a role change or suspension while a request waits for the
 * organization lock. Writers that publish call this inside that lock.
 */
export const requireCurrentActor = (c: ClinicianPrincipal) =>
  Effect.gen(function* () {
    const actor = (yield* getStaff(c.organizationId, [c.clinicianId])).get(c.clinicianId);
    if (!actor?.active || actor.role !== c.role) return yield* forbidden("Staff authorization changed. Sign in again.");
  });
