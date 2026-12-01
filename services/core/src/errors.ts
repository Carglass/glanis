export type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 422;

/** An expected failure, mapped to an HTTP status by the HTTP layer. */
export class DomainError extends Error {
  constructor(
    readonly status: ErrorStatus,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "DomainError";
  }
}

export const unauthorized = (message = "Authentication required") => new DomainError(401, "unauthorized", message);
export const forbidden = (message: string, details?: unknown) => new DomainError(403, "forbidden", message, details);
export const notFound = (what: string) => new DomainError(404, "not_found", `${what} not found`);
export const conflict = (message: string) => new DomainError(409, "conflict", message);
export const invalid = (message: string, details?: unknown) => new DomainError(422, "invalid", message, details);
