import { Conflict, Forbidden, Invalid, NotFound, Unauthorized } from "@glanis/api-contract";
import type * as Schema from "effect/Schema";

/**
 * Expected failures are the contract's own errors (ADR-0008 §4): the HTTP layer sends them as they
 * are, at the status the contract declares. Anything else thrown is a defect and answers 500.
 */
const withDetails = (details: unknown) => (details === undefined ? {} : { details: details as Schema.Json });

export const unauthorized = (message = "Authentication required") =>
  new Unauthorized({ code: "unauthorized", message });
export const forbidden = (message: string, details?: unknown) =>
  new Forbidden({ code: "forbidden", message, ...withDetails(details) });
export const notFound = (what: string) => new NotFound({ code: "not_found", message: `${what} not found` });
export const invalidLinkCode = () =>
  new NotFound({ code: "invalid_link_code", message: "This link code is invalid or has expired" });
export const conflict = (message: string) => new Conflict({ code: "conflict", message });
export const invalid = (message: string, details?: unknown) =>
  new Invalid({ code: "invalid", message, ...withDetails(details) });
