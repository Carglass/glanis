import {
  Conflict,
  CurrentClinician,
  CurrentDevice,
  Forbidden,
  Invalid,
  NotFound,
  Unauthorized,
} from "@glanis/api-contract";
import * as Effect from "effect/Effect";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSignerError } from "../crypto/org-signer";
import type { ClinicianPrincipal, DevicePrincipal } from "../services/context";

export type HandlerError = Forbidden | NotFound | Conflict | Invalid | SqlError | OrgSignerError;
type ExpectedError = Forbidden | NotFound | Conflict | Invalid | Unauthorized;

const isExpected = <E>(e: E): e is Extract<E, ExpectedError> =>
  e instanceof Forbidden ||
  e instanceof NotFound ||
  e instanceof Conflict ||
  e instanceof Invalid ||
  e instanceof Unauthorized;

/**
 * Keeps expected HTTP contract errors in the typed failure channel and turns
 * infrastructure errors (`SqlError`, `OrgSignerError`) into defects (answered 500).
 */
export const toHandler = <A, E extends HandlerError | Unauthorized, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, Extract<E, ExpectedError>, R> =>
  Effect.catch(effect, (e) => (isExpected(e) ? Effect.fail(e) : Effect.die(e)));

export const asClinician = <A, E extends HandlerError, R>(f: (p: ClinicianPrincipal) => Effect.Effect<A, E, R>) =>
  toHandler(Effect.flatMap(CurrentClinician, f));

export const asDevice = <A, E extends HandlerError | Unauthorized, R>(
  f: (d: DevicePrincipal) => Effect.Effect<A, E, R>,
) => toHandler(Effect.flatMap(CurrentDevice, f));
