import * as OpenApi from "effect/http-api/OpenApi";
import { AUDITED_READS, CONTRACT_VERSION, FEED_AFTER_MAX, GlanisApi, SESSION_BINDING_HEADER } from "./api";

/**
 * Builds the OpenAPI 3.1.0 document for the Glanis v1 HTTP API.
 * Kept out of the package entrypoint (`src/index.ts`) so Metro never bundles `effect/http-api/OpenApi`.
 */
export function buildOpenApiSpec() {
  const documented = GlanisApi.annotateMerge(
    OpenApi.annotations({
      title: "Glanis Provider Node API",
      version: CONTRACT_VERSION,
      description: "Glanis v1 Provider Node HTTP API.",
      license: { name: "Apache-2.0" },
    }),
  );
  const spec = OpenApi.fromApi(documented);
  // Effect emits URL-param codecs using the encoded string regex (FiniteFromString), losing the
  // integer and bounds checks on `after`. Replace with the exact integer range enforced at runtime.
  const feedGet = spec.paths["/v1/feed"]?.get;
  if (feedGet?.parameters) {
    for (const param of feedGet.parameters) {
      if (param.name === "after" && param.in === "query") {
        param.schema = { type: "integer", minimum: 0, maximum: FEED_AFTER_MAX };
        param.description = "Canonical decimal integer: `0`, or digits starting with 1-9 with no leading zeros.";
      }
    }
  }
  // Required for cookie callers only. Bearer callers have no session to bind.
  for (const path of AUDITED_READS.values()) {
    const parameters = spec.paths[path]?.get?.parameters;
    if (!parameters) throw new Error(`AUDITED_READS names an unknown path: ${path}`);
    parameters.push({
      in: "header",
      name: SESSION_BINDING_HEADER,
      required: false,
      schema: { type: "string" },
      description: "Required with a session cookie. Send the sessionId from GET /v1/auth/session.",
    });
  }
  return spec;
}

export function renderOpenApiSpec(): string {
  return `${JSON.stringify(buildOpenApiSpec(), null, 2)}\n`;
}
