import { ApiError } from "@glanis/api-contract";
import { describe, expect, it } from "vite-plus/test";
import { classify, isTransient } from "./failure";

describe("classify", () => {
  it("maps contract errors to UI states", () => {
    expect(classify(new ApiError(401, "unauthorized", "x")).kind).toBe("unauthenticated");
    expect(classify(new ApiError(403, "forbidden", "x")).kind).toBe("forbidden");
    expect(classify(new ApiError(404, "not_found", "x")).kind).toBe("not-found");
    expect(classify(new ApiError(409, "conflict", "x")).kind).toBe("conflict");
    expect(classify(new ApiError(422, "invalid", "x")).kind).toBe("invalid");
  });

  it("treats gateways and unreachable nodes as transient", () => {
    expect(isTransient(new ApiError(503, "unreachable", "x"))).toBe(true);
    expect(isTransient(new ApiError(502, "invalid_response", "proxy error page"))).toBe(true);
    expect(isTransient(new ApiError(504, "gateway_timeout", "x"))).toBe(true);
    expect(isTransient(new ApiError(422, "invalid", "x"))).toBe(false);
    expect(isTransient(new ApiError(401, "unauthorized", "x"))).toBe(false);
  });
});
