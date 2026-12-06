/**
 * Runs the golden conformance vectors (ADR-0009 §7) against one `Crypto`
 * implementation. Pure ECMAScript: the same runner executes under Vitest on
 * Node (both layers) and on the Hermes VM.
 */
import {
  type AuditEvent,
  type AuditEventInput,
  appendAuditEvent,
  auditEventPreimage,
  findChainBreak,
  GENESIS_HASH,
} from "../src/audit";
import { CanonicalizationError, canonicalBytes, parseJson } from "../src/canonical";
import type { DeliveryBundle, EvaluationContext, EvaluationMode, Grant } from "../src/consent";
import { type CryptoShape, isSignedBy, type Signed, signingInput, type Typed } from "../src/crypto";
import { base64urlDecode, base64urlEncode, bytesToHex, EncodingError, hexToBytes } from "../src/encoding";
import { canRead, evaluateGrant } from "../src/evaluation";
import type { LinkStatement } from "../src/identity";
import type { ClinicianId, OrganizationId, PublicKey, RecordId } from "../src/primitives";
import type { RecordVersion } from "../src/records";
import { argon2idNobleSync } from "../src/recovery";
import { type Argon2idSync, runBackupVectors } from "./backup-runner";
import { type ConformanceVectors, vectors as defaultVectors } from "./vectors";

export interface CaseResult {
  set: string;
  name: string;
  ok: boolean;
  detail?: string;
}

export interface ConformanceReport {
  backend: string;
  passed: number;
  failed: CaseResult[];
  results: CaseResult[];
}

type Obj = Record<string, unknown>;

export interface ConformanceOptions {
  /** The Argon2id implementation under test (default: `@noble/hashes`). */
  argon2id?: Argon2idSync;
}

export function runConformance(
  crypto: CryptoShape,
  v: ConformanceVectors = defaultVectors,
  options: ConformanceOptions = {},
): ConformanceReport {
  const results: CaseResult[] = [];
  const check = (set: string, name: string, fn: () => true | string) => {
    try {
      const r = fn();
      results.push(r === true ? { set, name, ok: true } : { set, name, ok: false, detail: r });
    } catch (e) {
      results.push({ set, name, ok: false, detail: `threw ${e instanceof Error ? e.message : String(e)}` });
    }
  };
  const eq = (actual: string, expected: string) => actual === expected || `expected ${expected}, got ${actual}`;
  const fails = (fn: () => unknown, reason: string): true | string => {
    try {
      fn();
      return "accepted an invalid input";
    } catch (e) {
      const got = e instanceof CanonicalizationError || e instanceof EncodingError ? e.reason : String(e);
      return got === reason || `expected ${reason}, got ${got}`;
    }
  };

  // ── JCS ──
  for (const c of v.jcs.valid) {
    check("jcs", c.name, () => eq(bytesToHex(canonicalBytes(parseJson(hexToBytes(c.input)))), c.canonical));
  }
  for (const c of v.jcs.invalid) {
    check("jcs", c.name, () => fails(() => canonicalBytes(parseJson(hexToBytes(c.input))), c.error));
  }

  // ── base64url ──
  for (const c of v.base64url.valid) {
    check("base64url", c.name, () => {
      const r = eq(base64urlEncode(hexToBytes(c.bytes)), c.text);
      return r === true ? eq(bytesToHex(base64urlDecode(c.text)), c.bytes) : r;
    });
  }
  for (const c of v.base64url.invalid) check("base64url", c.name, () => fails(() => base64urlDecode(c.text), c.error));

  // ── SHA-384, HKDF-SHA-384 ──
  for (const c of v.sha384) check("sha384", c.name, () => eq(bytesToHex(crypto.hash(hexToBytes(c.input))), c.digest));
  for (const c of v.hkdf) {
    check("hkdf", c.name, () =>
      eq(bytesToHex(crypto.hkdf(hexToBytes(c.ikm), hexToBytes(c.salt), hexToBytes(c.info), c.length)), c.okm),
    );
  }

  // ── Key IDs ──
  for (const c of v.keyId) check("keyid", c.name, () => eq(crypto.keyIdOf(c.publicKey as PublicKey), c.keyId));

  // ── ML-DSA-87 ──
  for (const c of v.mlDsa87.keygen) {
    check("ml-dsa-87", c.name, () => eq(crypto.publicKeyFromSeed(hexToBytes(c.seed)), c.publicKey));
  }
  for (const c of v.mlDsa87.signingInput) {
    check("ml-dsa-87", c.name, () => eq(bytesToHex(signingInput(c.body as Typed)), c.message));
  }
  for (const c of v.mlDsa87.verify) {
    check("ml-dsa-87", c.name, () => {
      const ok = crypto.verifyMessage(base64urlDecode(c.publicKey), hexToBytes(c.message), base64urlDecode(c.sig));
      return ok === c.valid || `expected ${c.valid}, got ${ok}`;
    });
  }
  for (const c of v.mlDsa87.signed) {
    check("ml-dsa-87", c.name, () => {
      const ok = isSignedBy(crypto, c.signed as unknown as Signed<Typed>, c.publicKey as PublicKey);
      return ok === c.valid || `expected ${c.valid}, got ${ok}`;
    });
  }
  check("ml-dsa-87", "sign-then-verify round trip (hedged signing)", () => {
    const keys = crypto.generateSigningKeyPair();
    const body = { type: "conformance-round-trip", n: 1 };
    const s1 = crypto.sign(body, keys.seed);
    const s2 = crypto.sign(body, keys.seed);
    if (!crypto.verify(body, s1, keys.publicKey) || !crypto.verify(body, s2, keys.publicKey)) return "did not verify";
    const modified: Typed = { ...body, n: 2 } as Typed;
    return crypto.verify(modified, s1, keys.publicKey) ? "verified a modified body" : true;
  });

  // ── ML-KEM-1024 ──
  for (const c of v.mlKem1024.keygen) {
    check("ml-kem-1024", c.name, () =>
      eq(base64urlEncode(crypto.generateKemKeyPair(hexToBytes(c.seed)).publicKey), c.publicKey),
    );
  }
  for (const c of v.mlKem1024.decapsulate) {
    check("ml-kem-1024", c.name, () =>
      eq(bytesToHex(crypto.decapsulate(hexToBytes(c.seed), base64urlDecode(c.ciphertext))), c.sharedSecret),
    );
  }
  check("ml-kem-1024", "encapsulate-then-decapsulate round trip", () => {
    const kp = crypto.generateKemKeyPair();
    const { sharedSecret, ciphertext } = crypto.encapsulate(kp.publicKey);
    return eq(bytesToHex(crypto.decapsulate(kp.seed, ciphertext)), bytesToHex(sharedSecret));
  });

  // ── AES-256-GCM ──
  for (const c of v.aes256Gcm.valid) {
    check("aes-256-gcm", c.name, () => {
      const [key, nonce, aad] = [hexToBytes(c.key), hexToBytes(c.nonce), hexToBytes(c.aad)];
      const r = eq(bytesToHex(crypto.aeadEncrypt(key, nonce, hexToBytes(c.plaintext), aad)), c.sealed);
      return r === true ? eq(bytesToHex(crypto.aeadDecrypt(key, nonce, hexToBytes(c.sealed), aad)), c.plaintext) : r;
    });
  }
  for (const c of v.aes256Gcm.invalid) {
    check("aes-256-gcm", c.name, () => {
      try {
        crypto.aeadDecrypt(hexToBytes(c.key), hexToBytes(c.nonce), hexToBytes(c.sealed), hexToBytes(c.aad));
        return "opened a tampered ciphertext";
      } catch {
        return true;
      }
    });
  }

  // ── Audit chain ──
  check("audit", "genesis hash is 48 zero bytes", () => eq(bytesToHex(base64urlDecode(GENESIS_HASH)), "00".repeat(48)));
  for (const c of v.audit) {
    check("audit", c.name, () => {
      const events: AuditEvent[] = [];
      for (const [i, input] of c.inputs.entries()) {
        const e = appendAuditEvent(
          crypto,
          c.organizationId as OrganizationId,
          events.at(-1) ?? null,
          input as AuditEventInput,
        );
        const exp = c.expected[i];
        if (!exp) return `missing expectation ${i}`;
        const { hash: _hash, ...unhashed } = e;
        if (bytesToHex(auditEventPreimage(unhashed)) !== exp.preimage) return `preimage ${i} differs`;
        if (e.prevHash !== exp.prevHash || e.hash !== exp.hash) return `hash ${i}: expected ${exp.hash}, got ${e.hash}`;
        events.push(e);
      }
      return findChainBreak(crypto, events) === -1 || "chain does not verify";
    });
  }

  // ── grantCovers / canRead ──
  const ev = v.evaluation;
  const ref = <T>(name: string): T => {
    const o = (ev.objects as Record<string, unknown>)[name];
    if (o === undefined) throw new Error(`unknown object ${name}`);
    return o as T;
  };
  const refs = <T>(names: readonly string[] | undefined): T[] => (names ?? []).map((n) => ref<T>(n));
  const bundleOf = (b: (typeof ev.grantCases)[number]["bundle"]): DeliveryBundle => ({
    version: ref<RecordVersion>(b.version),
    sourceLink: ref<Signed<LinkStatement>>(b.sourceLink),
    binding: ref(b.binding),
    labelAssertions: refs(b.labelAssertions),
    restrictions: refs(b.restrictions),
  });
  const contextOf = (c: Obj): EvaluationContext => ({
    crypto,
    now: c.now as string,
    organizationKeys: ev.organizationKeys as Record<OrganizationId, PublicKey>,
    granteeLink: ref(c.granteeLink as string),
    revocations: refs(c.revocations as string[]),
    replacements: refs(c.replacements as string[]),
    labelAssertions: refs(c.labelAssertions as string[]),
    restrictions: refs(c.restrictions as string[]),
    restrictionLifts: refs(c.restrictionLifts as string[]),
    supersessions: refs(c.supersessions as string[]),
    statusAssertions: refs(c.statusAssertions as string[]),
    retractedRecordIds: new Set((c.retractedRecordIds as RecordId[] | undefined) ?? []),
    knownVersions: refs(c.knownVersions as string[]),
  });
  for (const c of ev.grantCases) {
    check("grant-covers", c.name, () => {
      const r = evaluateGrant(
        ref<Signed<Grant>>(c.grant),
        bundleOf(c.bundle),
        contextOf(c.context),
        c.mode as EvaluationMode,
      );
      return eq(JSON.stringify(r), JSON.stringify(c.expected));
    });
  }
  for (const c of ev.canReadCases) {
    check("can-read", c.name, () => {
      const ok = canRead(
        { organizationId: c.reader.organizationId as OrganizationId, clinicianId: c.reader.clinicianId as ClinicianId },
        c.careTeam as ClinicianId[],
        ref<Signed<Grant>>(c.grant),
        bundleOf(c.bundle),
        contextOf(c.context),
      );
      return ok === c.expected || `expected ${c.expected}, got ${ok}`;
    });
  }

  // ── Backups, recovery and organization key chains (ADR-0010) ──
  runBackupVectors(crypto, v.backup, check, options.argon2id ?? argon2idNobleSync);

  const failed = results.filter((r) => !r.ok);
  return { backend: crypto.backend, passed: results.length - failed.length, failed, results };
}
