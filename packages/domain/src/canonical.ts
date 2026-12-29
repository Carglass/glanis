import * as Data from "effect/Data";
import { EncodingError, utf8Decode, utf8Encode } from "./encoding";

/**
 * Canonical JSON for every hash and signature in Glanis: strict RFC 8785 (JCS)
 * over I-JSON (RFC 7493), encoded as UTF-8.
 *
 * Serialization:
 * - object members are sorted by the UTF-16 code units of their names, recursively;
 * - strings and numbers are serialized as ECMAScript `JSON.stringify` does, which is what JCS specifies;
 * - properties whose value is `undefined` are omitted, as if absent.
 *
 * Rejected, never repaired:
 * - strings or member names that are not well-formed UTF-16 (lone surrogates);
 * - Unicode noncharacters (U+FDD0–U+FDEF and U+xxFFFE/U+xxFFFF), as I-JSON requires;
 * - U+0000 (a Glanis rule: PostgreSQL `jsonb` cannot store it);
 * - non-finite numbers, and integers outside ±(2^53 − 1) (a Glanis rule);
 * - `undefined` inside an array, and any value that is not JSON (bigint, functions, symbols, class instances).
 */
export class CanonicalizationError extends Data.TaggedError("CanonicalizationError")<{
  /** Stable, language-neutral code, used by the conformance vectors. */
  readonly reason: CanonicalizationFailure;
  readonly path: string;
  readonly message: string;
}> {
  constructor(reason: CanonicalizationFailure, path: string, message: string) {
    super({ reason, path, message: `${message} at ${path}` });
  }
}

export type CanonicalizationFailure =
  | "lone-surrogate"
  | "noncharacter"
  | "nul"
  | "non-finite-number"
  | "unsafe-integer"
  | "duplicate-key"
  | "invalid-utf8"
  | "invalid-json"
  | "too-deep"
  | "unsupported-value";

export const MAX_JSON_DEPTH = 128;

/** Checks a string against the I-JSON and Glanis rules. */
export function checkString(value: string, path: string): void {
  for (let i = 0; i < value.length; i++) {
    let cp = value.charCodeAt(i);
    // Code units 0x0001..0xD7FF are never NUL, surrogates, or Unicode noncharacters.
    if (cp > 0 && cp < 0xd800) continue;
    if (cp >= 0xd800 && cp <= 0xdfff) {
      const next = value.charCodeAt(i + 1);
      if (cp > 0xdbff || !(next >= 0xdc00 && next <= 0xdfff)) {
        throw new CanonicalizationError("lone-surrogate", path, "lone surrogate");
      }
      cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
      i++;
    }
    if (cp === 0) throw new CanonicalizationError("nul", path, "U+0000 is not allowed");
    if ((cp >= 0xfdd0 && cp <= 0xfdef) || (cp & 0xfffe) === 0xfffe) {
      throw new CanonicalizationError("noncharacter", path, "Unicode noncharacter");
    }
  }
}

function checkNumber(value: number, path: string): void {
  if (!Number.isFinite(value)) throw new CanonicalizationError("non-finite-number", path, "non-finite number");
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new CanonicalizationError("unsafe-integer", path, "integer outside ±(2^53 − 1)");
  }
}

export function canonicalize(value: unknown): string {
  return serialize(value, "$");
}

/** The JCS serialization of `value`, as the UTF-8 bytes that are hashed and signed. */
export function canonicalBytes(value: unknown): Uint8Array {
  return utf8Encode(canonicalize(value));
}

function serialize(value: unknown, path: string): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      checkString(value, path);
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      checkNumber(value, path);
      // ECMAScript Number serialization, as RFC 8785 §3.2.2.3 specifies; -0 becomes 0.
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        let out = "[";
        for (let i = 0; i < value.length; i++) {
          const item: unknown = value[i];
          if (item === undefined) {
            throw new CanonicalizationError("unsupported-value", `${path}[${i}]`, "undefined array item");
          }
          out += `${i === 0 ? "" : ","}${serialize(item, `${path}[${i}]`)}`;
        }
        return `${out}]`;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new CanonicalizationError("unsupported-value", path, "unsupported object type");
      }
      const record = value as Record<string, unknown>;
      // Default sort compares UTF-16 code units, which is the order RFC 8785 §3.2.3 requires.
      const keys = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort();
      let out = "{";
      for (const [i, key] of keys.entries()) {
        const at = `${path}.${key}`;
        checkString(key, at);
        out += `${i === 0 ? "" : ","}${JSON.stringify(key)}:${serialize(record[key], at)}`;
      }
      return `${out}}`;
    }
    default:
      throw new CanonicalizationError("unsupported-value", path, `unsupported ${typeof value}`);
  }
}

/**
 * Strict I-JSON parser for inbound signed objects. Unlike `JSON.parse`, it
 * rejects duplicate member names (which `JSON.parse` silently resolves to the
 * last one), invalid UTF-8 when given bytes, and everything `canonicalize`
 * rejects, so whatever it returns can be canonicalized.
 */
export function parseJson(input: string | Uint8Array): unknown {
  let text: string;
  if (typeof input === "string") {
    text = input;
  } else {
    try {
      text = utf8Decode(input);
    } catch (e) {
      if (e instanceof EncodingError) throw new CanonicalizationError("invalid-utf8", "$", e.message);
      throw e;
    }
  }
  return new Parser(text).parseDocument();
}

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

class Parser {
  private i = 0;
  constructor(private readonly s: string) {}

  parseDocument(): unknown {
    this.ws();
    const value = this.value("$", 0);
    this.ws();
    if (this.i !== this.s.length) this.fail("$", "unexpected trailing characters");
    return value;
  }

  private fail(path: string, message: string): never {
    throw new CanonicalizationError("invalid-json", path, `${message} (offset ${this.i})`);
  }

  private ws() {
    while (true) {
      const c = this.s.charCodeAt(this.i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) this.i++;
      else return;
    }
  }

  private literal(word: string, value: unknown, path: string): unknown {
    if (this.s.startsWith(word, this.i)) {
      this.i += word.length;
      return value;
    }
    return this.fail(path, "invalid literal");
  }

  private value(path: string, depth: number): unknown {
    if (depth > MAX_JSON_DEPTH) throw new CanonicalizationError("too-deep", path, "nesting too deep");
    const c = this.s[this.i];
    switch (c) {
      case "{":
        return this.object(path, depth);
      case "[":
        return this.array(path, depth);
      case '"':
        return this.string(path);
      case "t":
        return this.literal("true", true, path);
      case "f":
        return this.literal("false", false, path);
      case "n":
        return this.literal("null", null, path);
      default:
        return this.number(path);
    }
  }

  private object(path: string, depth: number): Record<string, unknown> {
    this.i++;
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    this.ws();
    if (this.s[this.i] === "}") {
      this.i++;
      return out;
    }
    while (true) {
      this.ws();
      if (this.s[this.i] !== '"') this.fail(path, "expected a member name");
      const key = this.string(path);
      const at = `${path}.${key}`;
      if (seen.has(key)) throw new CanonicalizationError("duplicate-key", at, "duplicate member name");
      seen.add(key);
      this.ws();
      if (this.s[this.i] !== ":") this.fail(at, "expected ':'");
      this.i++;
      this.ws();
      // defineProperty, not assignment: a member named "__proto__" must stay an ordinary member.
      Object.defineProperty(out, key, {
        value: this.value(at, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
      this.ws();
      const c = this.s[this.i++];
      if (c === "}") return out;
      if (c !== ",") this.fail(path, "expected ',' or '}'");
    }
  }

  private array(path: string, depth: number): unknown[] {
    this.i++;
    const out: unknown[] = [];
    this.ws();
    if (this.s[this.i] === "]") {
      this.i++;
      return out;
    }
    while (true) {
      this.ws();
      out.push(this.value(`${path}[${out.length}]`, depth + 1));
      this.ws();
      const c = this.s[this.i++];
      if (c === "]") return out;
      if (c !== ",") this.fail(path, "expected ',' or ']'");
    }
  }

  private string(path: string): string {
    const s = this.s;
    const len = s.length;
    let i = this.i + 1;
    let start = i;
    let out = "";
    let hasEscapes = false;
    let needsCheck = false;
    while (true) {
      if (i >= len) {
        this.i = i;
        this.fail(path, "unterminated string");
      }
      const c = s.charCodeAt(i);
      if (c === 0x22) {
        const result = hasEscapes ? out + s.slice(start, i) : s.slice(start, i);
        this.i = i + 1;
        if (needsCheck) checkString(result, path);
        return result;
      }
      if (c >= 0x20 && c < 0xd800 && c !== 0x5c) {
        i++;
        continue;
      }
      if (c < 0x20) {
        this.i = i;
        this.fail(path, "unescaped control character");
      }
      if (c !== 0x5c) {
        // c >= 0xd800: surrogates or high BMP characters (checked by checkString).
        needsCheck = true;
        i++;
        continue;
      }
      hasEscapes = true;
      out += s.slice(start, i);
      const e = s[i + 1];
      i += 2;
      switch (e) {
        case '"':
          out += '"';
          break;
        case "\\":
          out += "\\";
          break;
        case "/":
          out += "/";
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "u": {
          const hex = s.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            this.i = i;
            this.fail(path, "invalid \\u escape");
          }
          const unit = Number.parseInt(hex, 16);
          if (unit === 0 || unit >= 0xd800) needsCheck = true;
          out += String.fromCharCode(unit);
          i += 4;
          break;
        }
        default:
          this.i = i;
          this.fail(path, "invalid escape");
      }
      start = i;
    }
  }

  private number(path: string): number {
    // Sticky: matches the whole token at the cursor, however it is spelled; the value checks follow.
    NUMBER.lastIndex = this.i;
    const m = NUMBER.exec(this.s);
    if (!m) return this.fail(path, "unexpected character");
    this.i += m[0].length;
    const value = Number(m[0]);
    checkNumber(value, path);
    return value;
  }
}
