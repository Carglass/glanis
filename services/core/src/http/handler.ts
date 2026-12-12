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

export type HandlerError = DomainError | SqlError | OrgSignerError;

type DomainError = Forbidden | NotFound | Conflict | Invalid;

const isDomainError = (e: unknown): e is DomainError =>
  e instanceof Forbidden || e instanceof NotFound || e instanceof Conflict || e instanceof Invalid;

/**
 * Keeps expected HTTP contract errors in the typed failure channel and turns
 * infrastructure errors (`SqlError`, `OrgSignerError`) into defects (answered 500).
 */
export const toHandler = <A, E extends HandlerError, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, DomainError, R> => Effect.catch(effect, (e) => (isDomainError(e) ? Effect.fail(e) : Effect.die(e)));

/**
 * Same as `toHandler`, also allowing `Unauthorized` (e.g. a device credential revoked
 * concurrently between auth middleware and Phase 2 commit).
 */
const toDeviceHandler = <A, E extends HandlerError | Unauthorized, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, DomainError | Unauthorized, R> =>
  Effect.catch(effect, (e) => (isDomainError(e) || e instanceof Unauthorized ? Effect.fail(e) : Effect.die(e)));

export const asClinician = <A, E extends HandlerError, R>(f: (p: ClinicianPrincipal) => Effect.Effect<A, E, R>) =>
  toHandler(Effect.flatMap(CurrentClinician, f));

export const asDevice = <A, E extends HandlerError | Unauthorized, R>(
  f: (d: DevicePrincipal) => Effect.Effect<A, E, R>,
) => toDeviceHandler(Effect.flatMap(CurrentDevice, f));
