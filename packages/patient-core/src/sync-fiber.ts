import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

/** Carries whatever `sync` rejected with. */
class SyncFailed extends Data.TaggedError("SyncFailed")<{ readonly cause: unknown }> {}

export interface SyncFiberOptions {
  /** Runs one sync pass. Rejecting triggers exponential backoff. */
  readonly sync: () => Promise<void>;
  readonly onStart?: () => void;
  readonly onSuccess?: () => void;
  readonly onError?: (error: unknown) => void;
  /** Steady-state interval after a successful sync. */
  readonly intervalMs?: number;
  /** Initial exponential backoff delay after the first failure. */
  readonly backoffInitialMs?: number;
  /** Maximum backoff delay. */
  readonly backoffMaxMs?: number;
}

export interface SyncFiberHandle {
  /** Wakes the fiber immediately (manual sync or foreground resume). */
  readonly wake: () => void;
  /** Interrupts and stops the fiber immediately (lock or background transition). */
  readonly stop: () => Promise<void>;
}

/**
 * Starts a long-lived Effect sync fiber with exponential backoff on failure (doubling up to
 * `backoffMaxMs`), steady-state spacing on success, immediate wake on manual trigger,
 * and immediate interruption on lock/background.
 *
 * Uses deep Effect imports only so Metro bundles stay under their size budget.
 */
export function startSyncFiber(options: SyncFiberOptions): SyncFiberHandle {
  const { intervalMs = 15_000, backoffInitialMs = 2_000, backoffMaxMs = 120_000 } = options;
  let stopped = false;
  let currentWake: Deferred.Deferred<void> | null = null;
  let wakeQueued = false;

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
    while (!stopped) {
      yield* Effect.sync(() => options.onStart?.());
      const outcome = yield* Effect.tryPromise({
        try: () => options.sync(),
        catch: (cause) => new SyncFailed({ cause }),
      }).pipe(
        Effect.match({
          onFailure: ({ cause }) => ({ ok: false as const, error: cause }),
          onSuccess: () => ({ ok: true as const }),
        }),
      );
      if (stopped) break;

      if (outcome.ok) {
        failures = 0;
        yield* Effect.sync(() => options.onSuccess?.());
        yield* waitOrWake(intervalMs);
      } else {
        yield* Effect.sync(() => options.onError?.(outcome.error));
        yield* waitOrWake(Math.min(backoffInitialMs * 2 ** failures++, backoffMaxMs));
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
      await Effect.runPromise(Fiber.interrupt(fiber));
    },
  };
}
