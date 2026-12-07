/**
 * Backup, recovery and key-chain vectors (ADR-0010 §1, §3). Pure ECMAScript, like the main runner:
 * the same checks run under Vitest on Node and on the Hermes VM.
 */
import { BACKUP_FORMAT, BackupError, type ContainerFormat, ContainerWriter, openContainerSync } from "../src/backup";
import { canonicalBytes, parseJson } from "../src/canonical";
import type { CryptoShape, Signed } from "../src/crypto";
import { bytesToHex, concatBytes, hexToBytes, utf8Decode, utf8Encode } from "../src/encoding";
import { followOrgKeyChain, OrgKeyChainError, type OrgKeyRotation } from "../src/identity";
import type { OrganizationId, PublicKey } from "../src/primitives";
import {
  ARGON2ID_V1,
  type Argon2idParams,
  deriveDeviceKeys,
  formatRecoveryCode,
  parseRecoveryCode,
  recoveryKeysFromMaster,
} from "../src/recovery";
import { backupPattern } from "./pattern";

export interface BackupVectors {
  recoveryCodes: {
    valid: { name: string; secret: string; code: string }[];
    lenient: { name: string; input: string; secret: string }[];
    invalid: { name: string; input: string }[];
  };
  argon2id: {
    name: string;
    password: string;
    salt: string;
    t: number;
    m: number;
    p: number;
    length: number;
    output: string;
  }[];
  recoveryKeys: { name: string; master: string; kemSeed: string; psk: string; publicKey: string }[];
  deviceKeys: { name: string; dmk: string; sqlcipher: string; keyVault: string }[];
  containers: {
    kemSeed: string;
    psk: string;
    salt: string;
    createdAt: string;
    encapsulation: { ciphertext: string; sharedSecret: string };
    valid: { name: string; format: string; length: number; file?: string; fileSha384: string }[];
    invalid: { name: string; base: string; mutation: ContainerMutation; error: string }[];
  };
  orgKeyChains: {
    organizationId: string;
    publicKeys: string[];
    cases: {
      name: string;
      pinned: number;
      rotations: unknown[];
      revoked: string[];
      expected: (number | string)[][] | string;
    }[];
  };
}

export interface ContainerMutation {
  chunks?: number[];
  truncate?: number;
  append?: string;
  flip?: number;
  header?: Record<string, unknown>;
  headerText?: "space";
  openAs?: string;
  psk?: string;
}

type Check = (set: string, name: string, fn: () => true | string) => void;
export type Argon2idSync = (password: Uint8Array, salt: Uint8Array, params: Argon2idParams) => Uint8Array;

const eq = (actual: string, expected: string) => actual === expected || `expected ${expected}, got ${actual}`;

/** Splits a container into its prefix (magic, header length, header) and framed chunks. */
function frames(file: Uint8Array): { prefix: Uint8Array; chunks: Uint8Array[] } {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let offset = 12 + view.getUint32(8);
  const prefix = file.subarray(0, offset);
  const chunks: Uint8Array[] = [];
  while (offset < file.length) {
    const len = view.getUint32(offset);
    chunks.push(file.subarray(offset, offset + 4 + len));
    offset += 4 + len;
  }
  return { prefix, chunks };
}

function mutate(file: Uint8Array, m: ContainerMutation): Uint8Array {
  let out = file;
  if (m.header || m.headerText) {
    const { prefix, chunks } = frames(out);
    const header = { ...(parseJson(prefix.subarray(12)) as Record<string, unknown>), ...(m.header ?? {}) };
    let bytes = canonicalBytes(header);
    if (m.headerText === "space") bytes = utf8Encode(utf8Decode(bytes).replace("{", "{ "));
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, bytes.length);
    out = concatBytes(prefix.subarray(0, 8), length, bytes, ...chunks);
  }
  if (m.chunks) {
    const { prefix, chunks } = frames(out);
    out = concatBytes(prefix, ...m.chunks.map((i) => chunks[i] as Uint8Array));
  }
  if (m.truncate !== undefined) out = out.subarray(0, m.truncate < 0 ? out.length + m.truncate : m.truncate);
  if (m.append) out = concatBytes(out, hexToBytes(m.append));
  if (m.flip !== undefined) {
    out = out.slice();
    const i = m.flip < 0 ? out.length + m.flip : m.flip;
    out[i] = (out[i] ?? 0) ^ 1;
  }
  return out;
}

export function runBackupVectors(crypto: CryptoShape, v: BackupVectors, check: Check, argon2id: Argon2idSync): void {
  // ── Recovery codes ──
  for (const c of v.recoveryCodes.valid) {
    check("recovery-code", c.name, () => {
      const r = eq(formatRecoveryCode(hexToBytes(c.secret)), c.code);
      return r === true ? eq(bytesToHex(parseRecoveryCode(c.code)), c.secret) : r;
    });
  }
  for (const c of v.recoveryCodes.lenient) {
    check("recovery-code", c.name, () => eq(bytesToHex(parseRecoveryCode(c.input)), c.secret));
  }
  for (const c of v.recoveryCodes.invalid) {
    check("recovery-code", c.name, () => {
      try {
        parseRecoveryCode(c.input);
        return "accepted an invalid code";
      } catch {
        return true;
      }
    });
  }

  // ── Argon2id and key derivations ──
  for (const c of v.argon2id) {
    check("argon2id", c.name, () => {
      if (c.name.startsWith("v1 ")) {
        const expected = `${ARGON2ID_V1.t}/${ARGON2ID_V1.m}/${ARGON2ID_V1.p}/${ARGON2ID_V1.length}`;
        const actual = `${c.t}/${c.m}/${c.p}/${c.length}`;
        if (actual !== expected) return `v1 fixture parameters ${actual} diverge from ARGON2ID_V1 ${expected}`;
      }
      return eq(
        bytesToHex(argon2id(hexToBytes(c.password), hexToBytes(c.salt), { t: c.t, m: c.m, p: c.p, length: c.length })),
        c.output,
      );
    });
  }
  for (const c of v.recoveryKeys) {
    check("recovery-keys", c.name, () => {
      const k = recoveryKeysFromMaster(crypto, hexToBytes(c.master));
      const r = eq(bytesToHex(k.kemSeed), c.kemSeed);
      if (r !== true) return r;
      const p = eq(bytesToHex(k.psk), c.psk);
      return p === true ? eq(bytesToHex(k.publicKey), c.publicKey) : p;
    });
  }
  for (const c of v.deviceKeys) {
    check("device-keys", c.name, () => {
      const k = deriveDeviceKeys(crypto, hexToBytes(c.dmk));
      const r = eq(bytesToHex(k.sqlcipher), c.sqlcipher);
      return r === true ? eq(bytesToHex(k.keyVault), c.keyVault) : r;
    });
  }

  // ── Containers: rebuilt from the recorded encapsulation, checked byte for byte, then opened ──
  const cv = v.containers;
  const keys = { kemSeed: hexToBytes(cv.kemSeed), psk: hexToBytes(cv.psk) };
  const encapsulation = {
    ciphertext: hexToBytes(cv.encapsulation.ciphertext),
    sharedSecret: hexToBytes(cv.encapsulation.sharedSecret),
  };
  check("backup", "the recorded encapsulation decapsulates under the recovery key", () =>
    eq(bytesToHex(crypto.decapsulate(keys.kemSeed, encapsulation.ciphertext)), cv.encapsulation.sharedSecret),
  );
  const built = new Map<string, Uint8Array>();
  for (const c of cv.valid) {
    check("backup", `${c.name}: written byte for byte`, () => {
      const payload = backupPattern(c.length);
      const writer = new ContainerWriter(crypto, {
        format: c.format as ContainerFormat,
        salt: hexToBytes(cv.salt),
        psk: keys.psk,
        createdAt: cv.createdAt,
        encapsulation,
      });
      const parts = [writer.start()];
      // Pushed in uneven pieces: chunk boundaries never depend on how the payload arrives.
      for (let i = 0; i < payload.length; i += 300_007) parts.push(...writer.push(payload.subarray(i, i + 300_007)));
      parts.push(writer.finish());
      const file = concatBytes(...parts);
      built.set(c.name, file);
      if (c.file !== undefined) {
        const r = eq(bytesToHex(file), c.file);
        if (r !== true) return r;
      }
      return eq(bytesToHex(crypto.hash(file)), c.fileSha384);
    });
    check("backup", `${c.name}: opened`, () => {
      const file = built.get(c.name) ?? (c.file !== undefined ? hexToBytes(c.file) : undefined);
      if (!file) return "no file to open";
      const opened = openContainerSync(crypto, c.format as ContainerFormat, file, keys);
      if (opened.plaintext.length !== c.length) return `expected ${c.length} bytes, got ${opened.plaintext.length}`;
      return eq(bytesToHex(crypto.hash(opened.plaintext)), bytesToHex(crypto.hash(backupPattern(c.length))));
    });
  }
  for (const c of cv.invalid) {
    check("backup", c.name, () => {
      const base = built.get(c.base);
      const format = cv.valid.find((x) => x.name === c.base)?.format;
      if (!base || !format) return `unknown base ${c.base}`;
      const file = mutate(base, c.mutation);
      const k = c.mutation.psk ? { ...keys, psk: hexToBytes(c.mutation.psk) } : keys;
      try {
        openContainerSync(crypto, (c.mutation.openAs ?? format) as ContainerFormat, file, k);
        return "accepted an invalid container";
      } catch (e) {
        return eq(e instanceof BackupError ? e.reason : String(e), c.error);
      }
    });
  }
  check("backup", "the backup format label is glanis-backup/v1", () => eq(BACKUP_FORMAT, "glanis-backup/v1"));

  // ── Organization key-rotation chains ──
  const ch = v.orgKeyChains;
  for (const c of ch.cases) {
    check("org-key-chain", c.name, () => {
      let chain: ReturnType<typeof followOrgKeyChain>;
      try {
        chain = followOrgKeyChain(
          crypto,
          ch.organizationId as OrganizationId,
          ch.publicKeys[c.pinned] as PublicKey,
          c.rotations as Signed<OrgKeyRotation>[],
          new Set(c.revoked),
        );
      } catch (e) {
        return eq(e instanceof OrgKeyChainError ? e.reason : String(e), String(c.expected));
      }
      if (typeof c.expected === "string") return `expected ${c.expected}, got a chain`;
      const got = chain.map((k) => [ch.publicKeys.indexOf(k.publicKey), k.status]);
      return eq(JSON.stringify(got), JSON.stringify(c.expected));
    });
  }
}
