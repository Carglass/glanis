import { describe, expect, it } from "vite-plus/test";
import committed from "../openapi.json";
import { buildOpenApiSpec } from "./openapi";

describe("OpenAPI 3.1 contract artifact", () => {
  it("matches packages/api-contract/openapi.json in exact sync", () => {
    const spec = buildOpenApiSpec();
    const afterParam = spec.paths["/v1/feed"]?.get?.parameters?.find((p) => p.name === "after");
    expect(afterParam).toMatchObject({
      name: "after",
      in: "query",
      required: false,
      description: "Canonical decimal integer: `0`, or digits starting with 1-9 with no leading zeros.",
      schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    });
    // Round-trip through JSON so `undefined` keys match the serialized artifact.
    expect(JSON.parse(JSON.stringify(spec))).toEqual(committed);
  });
});
