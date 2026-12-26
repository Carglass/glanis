import type { Crypto } from "@glanis/domain";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type * as SqlClient from "effect/sql/SqlClient";
import { sweepExpiredGrants } from "./consent";
import { sweepEndedSessions, sweepLoginStates } from "./sessions";

const SESSION_SWEEP_INTERVAL = Duration.hours(1);

/**
 * Sweeps until interrupted. Expired grants and login states go every `intervalMs`. Ended sessions
 * are already unusable, so they are deleted at startup and then hourly; a failed pass is retried
 * after `intervalMs`. A failing sweep is logged and never stops the others.
 */
export const runSweeps = (intervalMs: number): Effect.Effect<void, never, SqlClient.SqlClient | Crypto> => {
  const interval = Schedule.spaced(Duration.millis(intervalMs));
  const frequent = Effect.andThen(
    sweepExpiredGrants.pipe(
      Effect.tap((expired) => (expired.length ? Effect.log(`expired grants: ${expired.join(", ")}`) : Effect.void)),
      Effect.catchCause((cause) => Effect.logError("grant expiry sweep failed", cause)),
    ),
    sweepLoginStates.pipe(Effect.catchCause((cause) => Effect.logError("login state sweep failed", cause))),
  ).pipe(Effect.repeat(interval));
  const hourly = sweepEndedSessions.pipe(
    Effect.tapCause((cause) => Effect.logError("ended session sweep failed", cause)),
    // Sandboxed, so that a defect is retried like a failure.
    Effect.sandbox,
    Effect.retry(interval),
    Effect.orDie,
    Effect.repeat(Schedule.spaced(SESSION_SWEEP_INTERVAL)),
  );
  return Effect.all([frequent, hourly], { concurrency: "unbounded", discard: true });
};
