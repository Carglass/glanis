/**
 * Deterministic JSON serialization used for every hash and signature in Glanis
 * (ADR-0002 §2: "a content hash over a fixed canonical serialization").
 *
 * Rules:
 * - object keys are sorted by UTF-16 code unit order, recursively;
 * - properties whose value is `undefined` are omitted (as in JSON);
 * - arrays keep their order; `undefined` inside an array is rejected;
 * - only finite numbers are allowed; bigint, functions, symbols, NaN and
 *   Infinity are rejected rather than silently coerced.
 */
export function canonicalize(value: unknown): string {
  return serialize(value, "$");
}

function serialize(value: unknown, path: string): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonicalize: non-finite number at ${path}`);
      }
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value
          .map((item, i) => {
            if (item === undefined) {
              throw new TypeError(`canonicalize: undefined array item at ${path}[${i}]`);
            }
            return serialize(item, `${path}[${i}]`);
          })
          .join(",")}]`;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError(`canonicalize: unsupported object type at ${path}`);
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${serialize(record[key], `${path}.${key}`)}`).join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalize: unsupported ${typeof value} at ${path}`);
  }
}
