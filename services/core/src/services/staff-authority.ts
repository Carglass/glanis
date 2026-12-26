import * as Effect from "effect/Effect";
import { forbidden } from "../errors";
import { lockStaff } from "../repos/encounters";
import { batch } from "../repos/query";
import { lockSession } from "../repos/sessions";
import { type ClinicianPrincipal, nowMillis } from "./context";
import { CurrentClinicianSession } from "./sessions";

/**
 * Authentication may precede a role change or suspension while a request waits for a lock.
 * Writers call this first in their transaction. Its row locks hold off such a change until they
 * commit, with or without the organization lock.
 */
export const requireCurrentActor = (c: ClinicianPrincipal) =>
  Effect.gen(function* () {
    const session = yield* CurrentClinicianSession;
    const staff = lockStaff(c.organizationId, c.clinicianId);
    // One round trip, run in order: lock clinicians FOR SHARE before clinician_sessions to match updateStaff's
    // lock order (clinicians -> clinician_sessions) and prevent deadlocks on concurrent suspension.
    const [actor, live] = session
      ? yield* batch([staff, lockSession(c.organizationId, c.clinicianId, session.sessionId)])
      : [yield* staff, undefined];
    // Read the clock after the locks: a session may expire while the check waits for them.
    const now = yield* nowMillis;
    if (session && !(live && Date.parse(live.expiresAt) > now && Date.parse(live.lastSeenAt) > now - session.idleMs))
      return yield* forbidden("Staff session ended. Sign in again.");
    if (!actor?.active || actor.role !== c.role) return yield* forbidden("Staff authorization changed. Sign in again.");
  });
