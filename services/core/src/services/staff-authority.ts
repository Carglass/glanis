import * as Effect from "effect/Effect";
import { forbidden } from "../errors";
import { getStaff } from "../repos/encounters";
import { sessionStillActive } from "../repos/sessions";
import { type ClinicianPrincipal, nowMillis } from "./context";
import { CurrentClinicianSession } from "./sessions";

/**
 * Authentication may precede a role change or suspension while a request waits for a lock.
 * Writers call this first in their transaction. Its row locks hold off such a change until they
 * commit, with or without the organization lock.
 */
export const requireCurrentActor = (c: ClinicianPrincipal) =>
  Effect.gen(function* () {
    // Lock clinicians FOR SHARE before clinician_sessions to match updateStaff's lock order
    // (clinicians -> clinician_sessions) and prevent deadlocks on concurrent suspension.
    const actor = (yield* getStaff(c.organizationId, [c.clinicianId], { lock: "share" })).get(c.clinicianId);
    const session = yield* CurrentClinicianSession;
    if (
      session &&
      !(yield* sessionStillActive(c.organizationId, c.clinicianId, session.sessionId, yield* nowMillis, session.idleMs))
    )
      return yield* forbidden("Staff session ended. Sign in again.");
    if (!actor?.active || actor.role !== c.role) return yield* forbidden("Staff authorization changed. Sign in again.");
  });
