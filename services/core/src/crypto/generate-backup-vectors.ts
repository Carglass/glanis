/**
 * Generates `packages/domain/conformance/vectors/backup.json`: the recovery code, Argon2id, recovery
 * and device key derivations, the `glanis-backup/v1` and `glanis-dmk-envelope/v1` containers, and
 * organization key-rotation chains (ADR-0010 §1, §3). Run with `pnpm --filter @glanis/core vectors:backup`.
 *
 * Argon2id is computed with `node:crypto` (`argon2Sync`) and `@noble/hashes`, and must agree byte for byte.
 * ML-KEM encapsulation and ML-DSA signatures are randomized: regenerating changes the container and
 * signature bytes, so the file records the encapsulation it used and the runner rebuilds the containers
 * from it, checking every byte through SHA-384.
 */
import * as nodeCrypto from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ARGON2ID_V1,
  argon2idNobleSync,
  BACKUP_CHUNK_SIZE,
  BACKUP_FORMAT,
  base64urlEncode,
  DMK_ENVELOPE_FORMAT,
  deriveDeviceKeys,
  formatRecoveryCode,
  makeCryptoNoble,
  OrganizationId,
  type OrgKeyRotation,
  openContainerSync,
  recoveryKeysFromMaster,
  type Signed,
  type SigningSeed,
  sealContainer,
  sign,
} from "@glanis/domain";
import { backupPattern } from "@glanis/domain/conformance";
import { makeCryptoNode } from "./node";

const OUT = fileURLToPath(new URL("../../../../packages/domain/conformance/vectors/backup.json", import.meta.url));
const node = makeCryptoNode();
const noble = makeCryptoNoble();
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const fromHex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
const assert = (cond: unknown, what: string) => {
  if (!cond) throw new Error(`vector generation check failed: ${what}`);
};
const filled = (n: number, f: (i: number) => number) => new Uint8Array(n).map((_, i) => f(i) & 0xff);

// ── Recovery codes ──────────────────────────────────────────────────────

const codeSecrets: [string, Uint8Array][] = [
  ["all zero", new Uint8Array(32)],
  ["all ones", new Uint8Array(32).fill(0xff)],
  ["counting", filled(32, (i) => i)],
  ["mixed", fromHex("8f2c61d0a4b93e7754c0de1f9a2b6c3d4e5f60718293a4b5c6d7e8f901122334")],
];
const recoveryCodes = {
  valid: codeSecrets.map(([name, secret]) => ({ name, secret: hex(secret), code: formatRecoveryCode(secret) })),
  // Spellings people type that mean the same secret.
  lenient: [
    {
      name: "lower case, spaces, and 0/1/8 for O/I/B",
      input: formatRecoveryCode(codeSecrets[2]?.[1] as Uint8Array)
        .toLowerCase()
        .replace(/-/g, " ")
        .replace(/o/g, "0")
        .replace(/i/g, "1")
        .replace(/b/g, "8"),
      secret: hex(codeSecrets[2]?.[1] as Uint8Array),
    },
  ],
  invalid: [
    { name: "one character short", input: "A".repeat(51) },
    { name: "one character long", input: "A".repeat(53) },
    { name: "outside the alphabet", input: `${"A".repeat(51)}9` },
    { name: "padding bit set", input: `${"A".repeat(51)}B` },
  ],
};

// ── Argon2id at the v1 parameters, two implementations ──────────────────

const argonPassword = filled(32, (i) => 0xa0 + i);
const argonSalt = filled(16, (i) => 0x10 + i);
const viaNode = new Uint8Array(
  nodeCrypto.argon2Sync("argon2id", {
    message: argonPassword,
    nonce: argonSalt,
    parallelism: ARGON2ID_V1.p,
    tagLength: ARGON2ID_V1.length,
    memory: ARGON2ID_V1.m,
    passes: ARGON2ID_V1.t,
  }),
);
const viaNoble = argon2idNobleSync(argonPassword, argonSalt, ARGON2ID_V1);
assert(hex(viaNode) === hex(viaNoble), "argon2id node:crypto == noble");
const argon2id = [
  {
    name: "v1 parameters (t = 3, m = 64 MiB, p = 4, 64 bytes)",
    password: hex(argonPassword),
    salt: hex(argonSalt),
    ...ARGON2ID_V1,
    output: hex(viaNode),
  },
];

// ── Recovery and device keys ────────────────────────────────────────────

const masters: [string, Uint8Array][] = [
  ["from the Argon2id vector", viaNode],
  ["counting master", filled(64, (i) => i)],
];
const recoveryKeys = masters.map(([name, master]) => {
  const a = recoveryKeysFromMaster(node, master);
  const b = recoveryKeysFromMaster(noble, master);
  assert(hex(a.publicKey) === hex(b.publicKey) && hex(a.psk) === hex(b.psk), `recovery keys ${name}`);
  return { name, master: hex(master), kemSeed: hex(a.kemSeed), psk: hex(a.psk), publicKey: hex(a.publicKey) };
});
const deviceKeys = [filled(32, (i) => 255 - i), new Uint8Array(32).fill(0x42)].map((dmk, n) => {
  const k = deriveDeviceKeys(node, dmk);
  const n2 = deriveDeviceKeys(noble, dmk);
  assert(hex(k.sqlcipher) === hex(n2.sqlcipher) && hex(k.keyVault) === hex(n2.keyVault), "device keys");
  return { name: `dmk ${n}`, dmk: hex(dmk), sqlcipher: hex(k.sqlcipher), keyVault: hex(k.keyVault) };
});

// ── Containers ──────────────────────────────────────────────────────────

const keys = recoveryKeysFromMaster(node, masters[1]?.[1] as Uint8Array);
const recoverySalt = filled(16, (i) => 0x30 + i);
const createdAt = "2026-12-06T10:00:00.000Z";
const encapsulation = node.encapsulate(keys.publicKey);
assert(hex(noble.decapsulate(keys.kemSeed, encapsulation.ciphertext)) === hex(encapsulation.sharedSecret), "decaps");

const containerCases: { name: string; format: string; length: number }[] = [
  { name: "backup, empty payload (one empty final chunk)", format: BACKUP_FORMAT, length: 0 },
  { name: "backup, one partial chunk", format: BACKUP_FORMAT, length: 1000 },
  { name: "backup, exactly one full final chunk", format: BACKUP_FORMAT, length: BACKUP_CHUNK_SIZE },
  { name: "backup, three chunks", format: BACKUP_FORMAT, length: 2 * BACKUP_CHUNK_SIZE + 17 },
  { name: "DMK envelope", format: DMK_ENVELOPE_FORMAT, length: 32 },
];
const sha384 = (b: Uint8Array) => hex(new Uint8Array(nodeCrypto.createHash("sha384").update(b).digest()));
const files = new Map<string, Uint8Array>();
const containers = containerCases.map((c) => {
  const payload = backupPattern(c.length);
  const file = sealContainer(
    node,
    {
      format: c.format as typeof BACKUP_FORMAT,
      salt: recoverySalt,
      recoveryPublicKey: keys.publicKey,
      psk: keys.psk,
      createdAt,
      encapsulation,
    },
    payload,
  );
  const opened = openContainerSync(noble, c.format as typeof BACKUP_FORMAT, file, keys);
  assert(hex(opened.plaintext) === hex(payload), `container ${c.name} round trip on noble`);
  files.set(c.name, file);
  return {
    ...c,
    // Small files are committed whole; larger ones by their SHA-384.
    ...(file.length <= 8192 ? { file: hex(file) } : {}),
    fileSha384: sha384(file),
  };
});

// Mutations of the three-chunk backup and the envelope, with the failure each must produce.
const invalidContainers = [
  { name: "final chunk dropped", base: "backup, three chunks", mutation: { chunks: [0, 1] }, error: "missing-final" },
  {
    name: "chunks reordered",
    base: "backup, three chunks",
    mutation: { chunks: [1, 0, 2] },
    error: "chunk-auth-failed",
  },
  { name: "chunk repeated", base: "backup, three chunks", mutation: { chunks: [0, 0, 2] }, error: "chunk-auth-failed" },
  {
    name: "final chunk repeated",
    base: "backup, three chunks",
    mutation: { chunks: [0, 1, 2, 2] },
    error: "trailing-data",
  },
  { name: "truncated mid-chunk", base: "backup, one partial chunk", mutation: { truncate: -7 }, error: "truncated" },
  {
    name: "truncated in the header",
    base: "backup, one partial chunk",
    mutation: { truncate: 40 },
    error: "truncated",
  },
  { name: "one trailing byte", base: "backup, one partial chunk", mutation: { append: "00" }, error: "trailing-data" },
  {
    name: "flipped ciphertext bit",
    base: "backup, one partial chunk",
    mutation: { flip: -20 },
    error: "chunk-auth-failed",
  },
  { name: "bad magic", base: "backup, one partial chunk", mutation: { flip: 0 }, error: "bad-magic" },
  {
    name: "extra header member",
    base: "backup, one partial chunk",
    mutation: { header: { extra: true } },
    error: "header-invalid",
  },
  {
    name: "Argon2id parameters in the header",
    base: "backup, one partial chunk",
    mutation: { header: { kdf: { alg: "argon2id", salt: base64urlEncode(recoverySalt), t: 1 } } },
    error: "header-invalid",
  },
  {
    name: "unknown format",
    base: "backup, one partial chunk",
    mutation: { header: { format: "glanis-backup/v2" } },
    error: "unknown-format",
  },
  {
    name: "non-canonical header",
    base: "backup, one partial chunk",
    mutation: { headerText: "space" },
    error: "header-not-canonical",
  },
  {
    name: "backup opened as a DMK envelope",
    base: "backup, one partial chunk",
    mutation: { openAs: DMK_ENVELOPE_FORMAT },
    error: "wrong-format",
  },
  {
    name: "DMK envelope opened as a backup",
    base: "DMK envelope",
    mutation: { openAs: BACKUP_FORMAT },
    error: "wrong-format",
  },
  {
    name: "DMK envelope relabelled as a backup",
    base: "DMK envelope",
    mutation: { header: { format: BACKUP_FORMAT }, openAs: BACKUP_FORMAT },
    error: "chunk-auth-failed",
  },
  { name: "wrong psk", base: "DMK envelope", mutation: { psk: "00".repeat(32) }, error: "chunk-auth-failed" },
];

// ── Organization key-rotation chains (ADR-0010 §1) ──────────────────────

const org = OrganizationId.make("org-chain");
const orgKeys = [1, 2, 3, 4].map((n) => node.generateSigningKeyPair(new Uint8Array(32).fill(n)));
const orgSeeds: SigningSeed[] = orgKeys.map((k) => k.seed);
const rotation = (from: number, to: number, signers: number[] = [from, to]): Signed<OrgKeyRotation> => {
  const next = orgKeys[to] as (typeof orgKeys)[number];
  return sign(
    node,
    {
      type: "org-key-rotation",
      organizationId: org,
      newKeyId: node.keyIdOf(next.publicKey),
      newPublicKey: next.publicKey,
      validFrom: `2026-0${to + 1}-01T00:00:00.000Z`,
    } satisfies OrgKeyRotation,
    ...signers.map((i) => orgSeeds[i] as SigningSeed),
  );
};
const keyIdOf = (i: number) => node.keyIdOf((orgKeys[i] as (typeof orgKeys)[number]).publicKey);
const r01 = rotation(0, 1);
const r12 = rotation(1, 2);
const orgKeyChains = {
  organizationId: org,
  publicKeys: orgKeys.map((k) => k.publicKey),
  cases: [
    { name: "pinned key only", pinned: 0, rotations: [], revoked: [], expected: [[0, "active"]] },
    {
      name: "two rotations, delivered out of order",
      pinned: 0,
      rotations: [r12, r01],
      revoked: [],
      expected: [
        [0, "retired"],
        [1, "retired"],
        [2, "active"],
      ],
    },
    {
      name: "rotation signed by the new key only",
      pinned: 0,
      rotations: [rotation(0, 1, [1])],
      revoked: [],
      expected: [[0, "active"]],
    },
    {
      name: "rotation signed by the old key only",
      pinned: 0,
      rotations: [rotation(0, 1, [0])],
      revoked: [],
      expected: [[0, "active"]],
    },
    {
      name: "rotation not chained to the pinned key",
      pinned: 0,
      rotations: [r12],
      revoked: [],
      expected: [[0, "active"]],
    },
    {
      name: "pinned at a later key ignores earlier rotations",
      pinned: 1,
      rotations: [r01, r12],
      revoked: [],
      expected: [
        [1, "retired"],
        [2, "active"],
      ],
    },
    {
      name: "a revoked key stops the chain",
      pinned: 0,
      rotations: [r01, r12],
      revoked: [1],
      expected: [
        [0, "retired"],
        [1, "revoked"],
      ],
    },
    { name: "a fork fails closed", pinned: 0, rotations: [r01, rotation(0, 3)], revoked: [], expected: "fork" },
  ].map((c) => ({ ...c, revoked: c.revoked.map(keyIdOf) })),
};

writeFileSync(
  OUT,
  `${JSON.stringify(
    {
      recoveryCodes,
      argon2id,
      recoveryKeys,
      deviceKeys,
      containers: {
        kemSeed: hex(keys.kemSeed),
        psk: hex(keys.psk),
        salt: hex(recoverySalt),
        createdAt,
        encapsulation: { ciphertext: hex(encapsulation.ciphertext), sharedSecret: hex(encapsulation.sharedSecret) },
        valid: containers,
        invalid: invalidContainers,
      },
      orgKeyChains,
    },
    null,
    2,
  )}\n`,
);
console.log(`wrote ${OUT}`);
