import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";

export interface SyncFiberOptions {
  /** Runs one sync pass. Rejecting triggers exponential backoff. */
  readonly sync: () => Promise<void>;
  /** Called right before a sync attempt begins. */
  readonly onStart?: () => void;
  /** Called after a sync attempt succeeds. */
  readonly onSuccess?: () => void;
  /** Called when a sync attempt fails. */
  readonly onError?: (error: unknown) => void;
  /** Steady-state interval after a successful sync (default 15 s). */
  readonly intervalMs?: number;
  /** Initial exponential backoff delay after the first failure (default 2 s). */
  readonly backoffInitialMs?: number;
  /** Maximum backoff delay (default 120 s). */
  readonly backoffMaxMs?: number;
}

export interface SyncFiberHandle {
  /** Wakes the fiber immediately (manual sync or foreground resume). */
  readonly wake: () => void;
  /** Interrupts and stops the fiber immediately (lock or background transition). */
  readonly stop: () => Promise<void>;
}

/**
 * Starts a long-lived Effect sync fiber with exponential backoff on failure (`Schedule.exponential`
 * capped at `backoffMaxMs`), steady-state spacing on success, immediate wake on manual trigger,
 * and immediate interruption on lock/background (ADR-0008 §6, ADR-0010 §2).
 *
 * Uses deep Effect imports only so Metro bundles stay under the 6 MiB budget.
 */
export function startSyncFiber(options: SyncFiberOptions): SyncFiberHandle {
  const intervalMs = options.intervalMs ?? 15_000;
  const backoffInitialMs = options.backoffInitialMs ?? 2_000;
  const backoffMaxMs = options.backoffMaxMs ?? 120_000;

  let stopped = false;
  let currentWake: Deferred.Deferred<void> | null = null;
  let wakeQueued = false;

  const backoffSchedule = Schedule.exponential(Duration.millis(backoffInitialMs)).pipe(
    Schedule.modifyDelay((meta) => Effect.succeed(Duration.min(meta.duration, Duration.millis(backoffMaxMs)))),
  );

  const waitOrWake = (delayMs: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (wakeQueued) {
        wakeQueued = false;
        return;
      }
      const d = yield* Deferred.make<void>();
      currentWake = d;
      yield* Effect.ensuring(
        Effect.race(Effect.sleep(Duration.millis(delayMs)), Deferred.await(d)),
        Effect.sync(() => {
          if (currentWake === d) currentWake = null;
        }),
      );
      wakeQueued = false;
    });

  const loop = Effect.gen(function* () {
    let failures = 0;
    let step = yield* Schedule.toStep(backoffSchedule);
    while (!stopped) {
      yield* Effect.sync(() => options.onStart?.());
      const outcome = yield* Effect.tryPromise({
        try: () => options.sync(),
        catch: (e) => e,
      }).pipe(
        Effect.match({
          onFailure: (error) => ({ ok: false as const, error }),
          onSuccess: () => ({ ok: true as const }),
        }),
      );
      if (stopped) break;

      if (outcome.ok) {
        if (failures > 0) {
          failures = 0;
          step = yield* Schedule.toStep(backoffSchedule);
        }
        yield* Effect.sync(() => options.onSuccess?.());
        yield* waitOrWake(intervalMs);
      } else {
        failures++;
        yield* Effect.sync(() => options.onError?.(outcome.error));
        const [, nextDelay] = yield* step(Date.now(), undefined).pipe(
          Effect.catch(() => Effect.succeed([undefined, Duration.millis(backoffMaxMs)] as const)),
        );
        const delayMs = Math.min(Duration.toMillis(nextDelay), backoffMaxMs);
        yield* waitOrWake(delayMs);
      }
    }
  });

  const fiber = Effect.runFork(loop);

  return {
    wake: () => {
      if (stopped) return;
      if (currentWake) {
        const d = currentWake;
        currentWake = null;
        Effect.runSync(Deferred.succeed(d, undefined));
      } else {
        wakeQueued = true;
      }
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      if (currentWake) {
        const d = currentWake;
        currentWake = null;
        Effect.runSync(Deferred.succeed(d, undefined));
      }
      await Effect.runPromise(Fiber.interrupt(fiber));
    },
  };
}
