import { ApiError } from "@glanis/api-contract";

/** What the UI does with a failure: each kind maps to one UI state. */
export type FailureKind =
  /** 401: the session ended (idle, expiry, revoked elsewhere). The workspace locks. */
  | "unauthenticated"
  /** 403: refused for this clinician. */
  | "forbidden"
  /** 404: nothing the clinician may see. */
  | "not-found"
  /** 409: the state changed meanwhile; refresh and retry. */
  | "conflict"
  /** 400/413/415/422: the request itself is wrong; retrying will not help. */
  | "invalid"
  /** The node, or a gateway before it, could not answer: transient, keep the edit and retry. */
  | "offline";

export interface Failure {
  readonly kind: FailureKind;
  readonly code: string;
  readonly message: string;
}

export function classify(error: unknown): Failure {
  if (!(error instanceof ApiError)) {
    return { kind: "offline", code: "unexpected", message: errorText(error) };
  }
  const base = { code: error.code, message: error.message };
  switch (error.status) {
    case 401:
      return { ...base, kind: "unauthenticated" };
    case 403:
      return { ...base, kind: "forbidden" };
    case 404:
      return { ...base, kind: "not-found" };
    case 409:
      return { ...base, kind: "conflict" };
    default:
      return error.status >= 500 ? { ...base, kind: "offline" } : { ...base, kind: "invalid" };
  }
}

export const isTransient = (error: unknown): boolean => classify(error).kind === "offline";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
