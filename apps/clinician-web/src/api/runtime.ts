import { ApiError, type GlanisClient, makeClient, toApiError } from "@glanis/api-contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";

export { classify, isTransient } from "./failure";

/**
 * The one bridge between React and the node: a `ManagedRuntime` holding the generated
 * `HttpApiClient`. The client sends the browser's `HttpOnly` session cookie
 * (`credentials: "include"`) and never holds a token. By default it talks to the
 * page's own origin, which Vite proxies to the node in development, so the session cookie stays
 * first-party and `SameSite=Strict`.
 */
class Api extends Context.Service<Api, GlanisClient>()("glanis/clinician-web/Api") {}

export const nodeBaseUrl: string = import.meta.env.VITE_GLANIS_NODE_URL || window.location.origin;

let boundSession: string | null = null;

/**
 * Binds every later request to this cookie session (`x-glanis-session`): if another tab swaps the
 * browser's cookie for another session, the node answers 401 instead of acting under it, and a
 * logout for this session no longer ends the new one.
 */
export function bindSession(sessionId: string | null): void {
  boundSession = sessionId;
}

const ApiLive = Layer.effect(
  Api,
  makeClient({ baseUrl: nodeBaseUrl, credentials: "include", sessionBinding: () => boundSession }),
);

const runtime = ManagedRuntime.make(ApiLive);

const unauthenticatedListeners = new Set<() => void>();

/** Called whenever a request answers 401, so the session can lock the workspace. */
export function onUnauthenticated(listener: () => void): () => void {
  unauthenticatedListeners.add(listener);
  return () => unauthenticatedListeners.delete(listener);
}

async function run<A, E>(request: (api: GlanisClient) => Effect.Effect<A, E>, notify: boolean): Promise<A> {
  const exit = await runtime.runPromiseExit(
    Effect.gen(function* () {
      const api = yield* Api;
      return yield* request(api);
    }),
  );
  if (Exit.isSuccess(exit)) return exit.value;
  const error = toApiError(exit.cause);
  if (notify && error instanceof ApiError && error.status === 401) {
    for (const listener of [...unauthenticatedListeners]) listener();
  }
  throw error;
}

/**
 * Runs one client call on the runtime. Resolves with the decoded success or rejects with an
 * `ApiError` (see `classify`). A 401 also notifies `onUnauthenticated` listeners.
 */
export const call = <A, E>(request: (api: GlanisClient) => Effect.Effect<A, E>): Promise<A> => run(request, true);

/** How long a read may take before it counts as failed, below the 30 seconds between refreshes. */
const READ_TIMEOUT_MS = 20_000;

/** Like `call`, for what staff rely on being current: a read that never answers fails, and can be retried. */
export async function read<A, E>(request: (api: GlanisClient) => Effect.Effect<A, E>): Promise<A> {
  const answer = await call((api) => Effect.timeoutOption(request(api), READ_TIMEOUT_MS));
  if (Option.isNone(answer)) throw new ApiError(503, "unreachable", "The node did not answer in time.");
  return answer.value;
}

/** Like `call`, but a 401 is an expected answer (the session probe), so it does not notify. */
export const probe = <A, E>(request: (api: GlanisClient) => Effect.Effect<A, E>): Promise<A> => run(request, false);

/** How long a lock or sign-out waits on the node's logout before treating it as unreachable (and owed). */
const LOGOUT_TIMEOUT_MS = 5_000;

/**
 * Ends one session: a logout bound to `sessionId` (when known), on a client of its own so the
 * page's current binding is untouched. A newer session in the cookie is left alone by the node.
 */
export async function logoutSession(sessionId: string | null): Promise<void> {
  const exit = await Effect.runPromiseExit(
    Effect.flatMap(
      makeClient({ baseUrl: nodeBaseUrl, credentials: "include", sessionBinding: () => sessionId }),
      (api) => api.auth.logout(),
    ).pipe(Effect.timeoutOption(LOGOUT_TIMEOUT_MS)),
  );
  if (Exit.isFailure(exit)) throw toApiError(exit.cause);
  if (Option.isNone(exit.value)) throw new ApiError(503, "unreachable", "The node did not answer the logout in time.");
}
