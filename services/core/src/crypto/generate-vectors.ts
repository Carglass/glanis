/**
 * Generates the golden conformance vectors (ADR-0009 §7) into
 * `packages/domain/conformance/vectors/`. Run with `pnpm --filter @glanis/core vectors`.
 *
 * Every value is produced with `node:crypto` (OpenSSL) and cross-checked with
 * `@noble/*` before anything is written; values with a published answer (RFC
 * 8785, FIPS 180-4, the GCM specification) are also checked against it.
 * Signatures are hedged, so regenerating changes signature bytes: the
 * signature vectors are verify-only.
 */
import * as nodeCrypto from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  type AuditEvent,
  type AuditEventInput,
  appendAuditEvent,
  auditEventPreimage,
  base64urlDecode,
  base64urlEncode,
  CanonicalizationError,
  type CryptoShape,
  canonicalBytes,
  canRead,
  type DeliveryBundle,
  EncodingError,
  type EvaluationContext,
  type EvaluationMode,
  evaluateGrant,
  type Grant,
  makeCryptoNoble,
  OrganizationId,
  parseJson,
  type Signed,
  Subject,
  sign,
  signingInput,
  type Typed,
  utf8Encode,
} from "@glanis/domain";
import { DR_A, DR_B, NOW, ORG_A, ORG_B, RECORD_1, SUBJECT_B, VERSION_1, world } from "@glanis/domain/conformance/world";
import { makeCryptoNode } from "./node";

const OUT = fileURLToPath(new URL("../../../../packages/domain/conformance/vectors/", import.meta.url));
const node = makeCryptoNode();
const noble = makeCryptoNoble();
const hex = (b: Uint8Array | Buffer) => Buffer.from(b).toString("hex");
const b64u = (b: Uint8Array | Buffer) => Buffer.from(b).toString("base64url");
const assert = (cond: unknown, what: string) => {
  if (!cond) throw new Error(`vector generation check failed: ${what}`);
};
const write = (file: string, data: unknown) => writeFileSync(`${OUT}${file}`, `${JSON.stringify(data, null, 2)}\n`);
const label = (s: string) => hex(utf8Encode(s));

// ── JCS (RFC 8785) ──────────────────────────────────────────────────────

const jcsValid: [string, string | Uint8Array, string][] = [
  ["empty object", "{}", "{}"],
  ["empty array with whitespace", " [ ] ", "[]"],
  ["literals", "[null,true,false]", "[null,true,false]"],
  [
    "RFC 8785 §3.2.2 numbers (without 1E30, an unsafe integer here)",
    "[333333333.33333329,4.50,2e-3,0.000000000000000000000000001]",
    "[333333333.3333333,4.5,0.002,1e-27]",
  ],
  [
    "RFC 8785 §3.2.2 strings",
    '{"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/"}',
    '{"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
  ],
  [
    "RFC 8785 §3.2.3 member sorting by UTF-16 code units",
    '{"\\u20ac":"Euro Sign","\\r":"Carriage Return","\\ufb33":"Hebrew Letter Dalet With Dagesh","1":"One","\\ud83d\\ude00":"Emoji: Grinning Face","\\u0080":"Control","\\u00f6":"Latin Small Letter O With Diaeresis"}',
    '{"\\r":"Carriage Return","1":"One","' +
      String.fromCharCode(0x80) +
      '":"Control","ö":"Latin Small Letter O With Diaeresis","€":"Euro Sign","' +
      String.fromCodePoint(0x1f600) +
      '":"Emoji: Grinning Face","' +
      String.fromCharCode(0xfb33) +
      '":"Hebrew Letter Dalet With Dagesh"}',
  ],
  ["nested objects are sorted recursively", '{"b":1,"a":{"d":[1,"x"],"c":null}}', '{"a":{"c":null,"d":[1,"x"]},"b":1}'],
  ["FHIR-style decimal quantity", '{"value":1.10,"unit":"mg"}', '{"unit":"mg","value":1.1}'],
  [
    "decimals and exponents",
    "[0.1,1e-7,-1.5e10,123456789.123,5e-324,4503599627370495.5,1e-6]",
    "[0.1,1e-7,-15000000000,123456789.123,5e-324,4503599627370495.5,0.000001]",
  ],
  ["negative zero serializes as 0", "[-0,-0.0]", "[0,0]"],
  ["largest safe integers", "[9007199254740991,-9007199254740991]", "[9007199254740991,-9007199254740991]"],
  ["control characters are escaped", '["\\u0001\\b\\t\\n\\f\\r\\u001f"]', '["\\u0001\\b\\t\\n\\f\\r\\u001f"]'],
  ["non-BMP character as a surrogate pair escape", '["\\ud83d\\ude00"]', `["${String.fromCodePoint(0x1f600)}"]`],
  [
    "raw UTF-8 input",
    new Uint8Array([0x5b, 0x22, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80, 0x22, 0x5d]),
    '["é€😀"]',
  ],
  ["a member named __proto__ is an ordinary member", '{"__proto__":1,"a":2}', '{"__proto__":1,"a":2}'],
];

const jcsInvalid: [string, string | Uint8Array, string][] = [
  ["lone high surrogate in a value", '["\\ud800"]', "lone-surrogate"],
  ["lone low surrogate in a value", '["a\\udc00b"]', "lone-surrogate"],
  ["reversed surrogate pair", '["\\ude00\\ud83d"]', "lone-surrogate"],
  ["lone surrogate in a member name", '{"\\ud800":1}', "lone-surrogate"],
  ["noncharacter U+FFFE", '["\\ufffe"]', "noncharacter"],
  ["noncharacter U+FDD0", '["\\ufdd0"]', "noncharacter"],
  ["noncharacter U+1FFFF", '["\\ud83f\\udfff"]', "noncharacter"],
  ["noncharacter U+10FFFF in a member name", '{"\\udbff\\udfff":1}', "noncharacter"],
  ["raw UTF-8 noncharacter U+FFFF", new Uint8Array([0x5b, 0x22, 0xef, 0xbf, 0xbf, 0x22, 0x5d]), "noncharacter"],
  ["U+0000 in a value", '["a\\u0000"]', "nul"],
  ["U+0000 in a member name", '{"\\u0000":1}', "nul"],
  ["integer above 2^53 - 1", "[9007199254740992]", "unsafe-integer"],
  ["integer below -(2^53 - 1)", "[-9007199254740992]", "unsafe-integer"],
  ["1E30 (an integer-valued double)", "[1E30]", "unsafe-integer"],
  ["largest double (every double at or above 2^53 is an integer)", "[1.7976931348623157e308]", "unsafe-integer"],
  ["number overflowing to Infinity", "[1e400]", "non-finite-number"],
  ["duplicate member name", '{"a":1,"a":2}', "duplicate-key"],
  ["duplicate member name, nested", '{"x":{"b":1,"b":1}}', "duplicate-key"],
  ["duplicate member name after unescaping", '{"a":1,"\\u0061":2}', "duplicate-key"],
  ["overlong UTF-8 encoding", new Uint8Array([0x5b, 0x22, 0xc0, 0xaf, 0x22, 0x5d]), "invalid-utf8"],
  ["UTF-8-encoded surrogate", new Uint8Array([0x5b, 0x22, 0xed, 0xa0, 0x80, 0x22, 0x5d]), "invalid-utf8"],
  ["truncated UTF-8 sequence", new Uint8Array([0x5b, 0x22, 0xe2, 0x82, 0x22, 0x5d]), "invalid-utf8"],
  ["lone UTF-8 continuation byte", new Uint8Array([0x5b, 0x22, 0x80, 0x22, 0x5d]), "invalid-utf8"],
  ["byte 0xFF", new Uint8Array([0x5b, 0x22, 0xff, 0x22, 0x5d]), "invalid-utf8"],
  ["code point above U+10FFFF", new Uint8Array([0x5b, 0x22, 0xf4, 0x90, 0x80, 0x80, 0x22, 0x5d]), "invalid-utf8"],
  ["byte order mark", new Uint8Array([0xef, 0xbb, 0xbf, 0x5b, 0x5d]), "invalid-json"],
  ["trailing comma", "[1,]", "invalid-json"],
  ["leading zero", "[01]", "invalid-json"],
  ["NaN literal", "[NaN]", "invalid-json"],
  ["unescaped control character", '["a\tb"]', "invalid-json"],
  ["trailing data", "{} {}", "invalid-json"],
];

const bytesOf = (input: string | Uint8Array) => (typeof input === "string" ? Buffer.from(input, "utf8") : input);
const failureOf = (fn: () => unknown) => {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof CanonicalizationError || e instanceof EncodingError ? e.reason : String(e);
  }
};

const jcs = {
  valid: jcsValid.map(([name, input, canonical]) => {
    const raw = bytesOf(input);
    const got = canonicalBytes(parseJson(raw));
    assert(Buffer.from(got).equals(Buffer.from(canonical, "utf8")), `jcs ${name}: ${Buffer.from(got).toString()}`);
    return { name, input: hex(raw), canonical: hex(got) };
  }),
  invalid: jcsInvalid.map(([name, input, error]) => {
    const raw = bytesOf(input);
    const got = failureOf(() => canonicalBytes(parseJson(raw)));
    assert(got === error, `jcs ${name}: expected ${error}, got ${got}`);
    return { name, input: hex(raw), error };
  }),
};
write("jcs.json", jcs);

// ── base64url (RFC 4648 §5, strict) ─────────────────────────────────────

const base64url = {
  valid: [
    ["empty", ""],
    ["f", "66"],
    ["fo", "666f"],
    ["foo", "666f6f"],
    ["foob", "666f6f62"],
    ["all URL-safe alphabet characters", "fbff"],
    ["high bytes", "fffefdfcfb"],
  ].map(([name, bytes]) => {
    const text = b64u(Buffer.from(bytes as string, "hex"));
    assert(base64urlEncode(Buffer.from(bytes as string, "hex")) === text, `base64url ${name}`);
    return { name: name as string, bytes: bytes as string, text };
  }),
  invalid: [
    ["padding", "Zg==", "base64url-padding"],
    ["standard base64 '+'", "-+8", "base64url-character"],
    ["standard base64 '/'", "_/8", "base64url-character"],
    ["whitespace", "Zm 9", "base64url-character"],
    ["non-zero trailing bits (one byte)", "Zh", "base64url-trailing-bits"],
    ["non-zero trailing bits (two bytes)", "Zm9", "base64url-trailing-bits"],
    ["impossible length", "Zm9vY", "base64url-length"],
  ].map(([name, text, error]) => {
    assert(failureOf(() => base64urlDecode(text as string)) === error, `base64url ${name}`);
    return { name: name as string, text: text as string, error: error as string };
  }),
};
write("base64url.json", base64url);

// ── SHA-384 and HKDF-SHA-384 ────────────────────────────────────────────

const knownSha384: Record<string, string> = {
  "": "38b060a751ac96384cd9327eb1b1e36a21fdb71114be07434c0cc7bf63f6e1da274edebfe76f65fbd51ad2f14898b95b",
  "616263": "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7",
};
const sha384 = [
  ["empty (FIPS 180-4)", ""],
  ["abc (FIPS 180-4)", "616263"],
  ["canonical JSON", hex(canonicalBytes({ type: "x", n: 1, s: "é" }))],
  ["1000 bytes", hex(Uint8Array.from({ length: 1000 }, (_, i) => i % 251))],
].map(([name, input]) => {
  const digest = hex(
    nodeCrypto
      .createHash("sha384")
      .update(Buffer.from(input as string, "hex"))
      .digest(),
  );
  assert(hex(noble.hash(Buffer.from(input as string, "hex"))) === digest, `sha384 ${name} noble`);
  const known = knownSha384[input as string];
  assert(known === undefined || known === digest, `sha384 ${name} known answer`);
  return { name: name as string, input: input as string, digest };
});
write("sha-384.json", sha384);

const hkdf = [
  {
    name: "salted, with info",
    ikm: "0b".repeat(22),
    salt: "000102030405060708090a0b0c",
    info: "f0f1f2f3f4f5f6f7f8f9",
    length: 42,
  },
  { name: "empty salt and info", ikm: "0b".repeat(22), salt: "", info: "", length: 48 },
  {
    name: "device SQLCipher key label (ADR-0010 §2)",
    ikm: "11".repeat(32),
    salt: "",
    info: label("glanis/device/v1/sqlcipher"),
    length: 32,
  },
  {
    name: "device key-vault key label (ADR-0010 §2)",
    ikm: "11".repeat(32),
    salt: "",
    info: label("glanis/device/v1/keyvault"),
    length: 32,
  },
].map((c) => {
  const okm = hex(
    Buffer.from(
      nodeCrypto.hkdfSync(
        "sha384",
        Buffer.from(c.ikm, "hex"),
        Buffer.from(c.salt, "hex"),
        Buffer.from(c.info, "hex"),
        c.length,
      ),
    ),
  );
  assert(
    hex(noble.hkdf(Buffer.from(c.ikm, "hex"), Buffer.from(c.salt, "hex"), Buffer.from(c.info, "hex"), c.length)) ===
      okm,
    `hkdf ${c.name}`,
  );
  return { ...c, okm };
});
write("hkdf-sha-384.json", hkdf);

// ── ML-DSA-87 keys and key IDs ──────────────────────────────────────────

const dsaSeeds = [
  ["seed of zeros", "00".repeat(32)],
  ["seed 0x01..0x20", Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("hex")],
  ["seed of 0xff", "ff".repeat(32)],
];
const dsaKeys = dsaSeeds.map(([name, seed]) => {
  const key = nodeCrypto.createPrivateKey({
    key: Buffer.from(seed as string, "hex"),
    format: "raw-seed",
    asymmetricKeyType: "ml-dsa-87",
  });
  const publicKey = b64u(nodeCrypto.createPublicKey(key).export({ format: "raw-public" }) as Buffer);
  assert(noble.publicKeyFromSeed(Buffer.from(seed as string, "hex")) === publicKey, `ml-dsa keygen ${name}`);
  return { name: name as string, seed: seed as string, publicKey, key };
});
const keyIdPreimage = (pk: string) =>
  Buffer.concat([
    Buffer.from("glanis/keyid/v1"),
    Buffer.from([0]),
    Buffer.from("ML-DSA-87"),
    Buffer.from([0]),
    Buffer.from(pk, "base64url"),
  ]);
const keyId = dsaKeys.map((k) => {
  const id = b64u(nodeCrypto.createHash("sha384").update(keyIdPreimage(k.publicKey)).digest());
  assert(noble.keyIdOf(k.publicKey as never) === id && node.keyIdOf(k.publicKey as never) === id, `keyId ${k.name}`);
  return { name: `key ID of the ${k.name} key`, alg: "ML-DSA-87", publicKey: k.publicKey, keyId: id };
});
write("key-id.json", keyId);

const [k0, k1] = dsaKeys as [(typeof dsaKeys)[number], (typeof dsaKeys)[number]];
const sampleBody = { type: "record-version", title: "Penicillin allergy", n: 1, unicode: "é😀" };
const message = Buffer.from(signingInput(sampleBody));
assert(
  message.equals(
    Buffer.concat([
      Buffer.from("glanis/v2/record-version\n"),
      Buffer.from(JSON.stringify({ n: 1, title: "Penicillin allergy", type: "record-version", unicode: "é😀" })),
    ]),
  ),
  "signing input",
);
const hedged = nodeCrypto.sign(null, message, k0.key);
const flipped = Buffer.from(hedged);
flipped[100] = (flipped[100] as number) ^ 0x01;
const withContext = nodeCrypto.sign(null, message, { key: k0.key, context: Buffer.from("glanis") } as never);
const verifyCases = [
  {
    name: "valid signature over a Glanis signing input",
    publicKey: k0.publicKey,
    message: hex(message),
    sig: b64u(hedged),
    valid: true,
  },
  {
    name: "flipped bit in the signature",
    publicKey: k0.publicKey,
    message: hex(message),
    sig: b64u(flipped),
    valid: false,
  },
  {
    name: "flipped bit in the message",
    publicKey: k0.publicKey,
    message: hex(Buffer.concat([message.subarray(0, -1), Buffer.from([(message.at(-1) as number) ^ 1])])),
    sig: b64u(hedged),
    valid: false,
  },
  {
    name: "signature truncated by one byte",
    publicKey: k0.publicKey,
    message: hex(message),
    sig: b64u(hedged.subarray(0, -1)),
    valid: false,
  },
  {
    name: "signature with one extra byte",
    publicKey: k0.publicKey,
    message: hex(message),
    sig: b64u(Buffer.concat([hedged, Buffer.from([0])])),
    valid: false,
  },
  {
    name: "public key truncated by one byte",
    publicKey: b64u(Buffer.from(k0.publicKey, "base64url").subarray(0, -1)),
    message: hex(message),
    sig: b64u(hedged),
    valid: false,
  },
  { name: "another key", publicKey: k1.publicKey, message: hex(message), sig: b64u(hedged), valid: false },
  {
    name: "signature made with a non-empty FIPS 204 context",
    publicKey: k0.publicKey,
    message: hex(message),
    sig: b64u(withContext),
    valid: false,
  },
];
for (const c of verifyCases) {
  const nob = noble.verifyMessage(base64urlDecode(c.publicKey), Buffer.from(c.message, "hex"), base64urlDecode(c.sig));
  assert(nob === c.valid, `ml-dsa verify ${c.name} (noble)`);
}

// Signed objects: the full rules of ADR-0009 §3.
const seed0 = base64urlEncode(Buffer.from(k0.seed, "hex")) as never;
const obj = { type: "grant", id: "g-1", note: "conformance" };
const good = sign(node, obj, seed0);
const sigOf = (s: Signed<Typed>) => s.signatures[0] as Signed<Typed>["signatures"][number];
const decoy = sign(node, { ...obj, id: "g-decoy" }, seed0);
const signedCases = [
  { name: "valid", signed: good, valid: true },
  { name: "unknown algorithm", signed: { ...good, signatures: [{ ...sigOf(good), alg: "ML-DSA-65" }] }, valid: false },
  {
    name: "key ID of another key",
    signed: { ...good, signatures: [{ ...sigOf(good), keyId: keyId[1]?.keyId }] },
    valid: false,
  },
  {
    name: "valid signature behind a decoy with the same key ID",
    signed: { ...good, signatures: [sigOf(decoy), sigOf(good)] },
    valid: true,
  },
  { name: "body changed after signing", signed: { ...good, body: { ...obj, note: "changed" } }, valid: false },
  { name: "replayed as another object type", signed: { ...good, body: { ...obj, type: "revocation" } }, valid: false },
].map((c) => {
  assert(isSignedByBoth(c.signed as Signed<Typed>, k0.publicKey) === c.valid, `signed ${c.name}`);
  return { name: c.name, publicKey: k0.publicKey, signed: c.signed, valid: c.valid };
});
function isSignedByBoth(s: Signed<Typed>, pk: string): boolean {
  const verifyAll = (crypto: CryptoShape) =>
    s.signatures.some((sig) => sig.keyId === crypto.keyIdOf(pk as never) && crypto.verify(s.body, sig, pk as never));
  const a = verifyAll(node);
  assert(a === verifyAll(noble), "node and noble disagree");
  return a;
}

write("ml-dsa-87.json", {
  keygen: dsaKeys.map(({ name, seed, publicKey }) => ({ name, seed, publicKey })),
  signingInput: [{ name: "glanis/v2 prefix, then JCS of the body", body: sampleBody, message: hex(message) }],
  verify: verifyCases,
  signed: signedCases,
});

// ── ML-KEM-1024 ─────────────────────────────────────────────────────────

const kemSeeds = [
  ["seed of zeros", "00".repeat(64)],
  ["seed 0x01..0x40", Buffer.from(Array.from({ length: 64 }, (_, i) => i + 1)).toString("hex")],
];
const kemKeys = kemSeeds.map(([name, seed]) => {
  const priv = nodeCrypto.createPrivateKey({
    key: Buffer.from(seed as string, "hex"),
    format: "raw-seed",
    asymmetricKeyType: "ml-kem-1024",
  });
  const pub = nodeCrypto.createPublicKey(priv);
  const publicKey = b64u(pub.export({ format: "raw-public" }) as Buffer);
  assert(
    b64u(noble.generateKemKeyPair(Buffer.from(seed as string, "hex")).publicKey) === publicKey,
    `ml-kem keygen ${name}`,
  );
  return { name: name as string, seed: seed as string, publicKey, pub };
});
write("ml-kem-1024.json", {
  keygen: kemKeys.map(({ name, seed, publicKey }) => ({ name, seed, publicKey })),
  decapsulate: kemKeys.map((k) => {
    const { sharedKey, ciphertext } = nodeCrypto.encapsulate(k.pub);
    assert(
      hex(noble.decapsulate(Buffer.from(k.seed, "hex"), ciphertext)) === hex(sharedKey),
      `ml-kem decaps ${k.name}`,
    );
    return {
      name: `decapsulate for the ${k.name} key`,
      seed: k.seed,
      ciphertext: b64u(ciphertext),
      sharedSecret: hex(sharedKey),
    };
  }),
});

// ── AES-256-GCM ─────────────────────────────────────────────────────────

const gcmCases = [
  {
    name: "GCM specification test case 16 (256-bit key, AAD)",
    key: "feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308",
    nonce: "cafebabefacedbaddecaf888",
    aad: "feedfacedeadbeeffeedfacedeadbeefabaddad2",
    plaintext:
      "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39",
    known:
      "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f66276fc6ece0f4e1768cddf8853bb2d551b",
  },
  {
    name: "empty plaintext, no AAD",
    key: "00".repeat(32),
    nonce: "00".repeat(12),
    aad: "",
    plaintext: "",
    known: undefined,
  },
  {
    name: "wallet-style AAD label",
    key: "42".repeat(32),
    nonce: "0102030405060708090a0b0c",
    aad: label("glanis-wallet/aes-256-gcm/v2"),
    plaintext: label('{"format":2}'),
    known: undefined,
  },
];
const sealOf = (c: { key: string; nonce: string; aad: string; plaintext: string }) => {
  const cipher = nodeCrypto.createCipheriv("aes-256-gcm", Buffer.from(c.key, "hex"), Buffer.from(c.nonce, "hex"), {
    authTagLength: 16,
  });
  cipher.setAAD(Buffer.from(c.aad, "hex"));
  return hex(Buffer.concat([cipher.update(Buffer.from(c.plaintext, "hex")), cipher.final(), cipher.getAuthTag()]));
};
const gcmValid = gcmCases.map(({ known, ...c }) => {
  const sealed = sealOf(c);
  assert(known === undefined || known === sealed, `gcm ${c.name} known answer`);
  assert(
    hex(
      noble.aeadEncrypt(
        Buffer.from(c.key, "hex"),
        Buffer.from(c.nonce, "hex"),
        Buffer.from(c.plaintext, "hex"),
        Buffer.from(c.aad, "hex"),
      ),
    ) === sealed,
    `gcm ${c.name} noble`,
  );
  return { ...c, sealed };
});
const tc = gcmValid[0] as (typeof gcmValid)[number];
const flipHex = (h: string, at: number) =>
  h.slice(0, at * 2) +
  ((Number.parseInt(h.slice(at * 2, at * 2 + 2), 16) ^ 1) | 0x100).toString(16).slice(1) +
  h.slice(at * 2 + 2);
write("aes-256-gcm.json", {
  valid: gcmValid,
  invalid: [
    {
      name: "tampered tag",
      key: tc.key,
      nonce: tc.nonce,
      aad: tc.aad,
      sealed: flipHex(tc.sealed, tc.sealed.length / 2 - 1),
    },
    { name: "tampered ciphertext", key: tc.key, nonce: tc.nonce, aad: tc.aad, sealed: flipHex(tc.sealed, 0) },
    { name: "tampered AAD", key: tc.key, nonce: tc.nonce, aad: flipHex(tc.aad, 0), sealed: tc.sealed },
    { name: "wrong nonce", key: tc.key, nonce: flipHex(tc.nonce, 0), aad: tc.aad, sealed: tc.sealed },
    {
      name: "truncated below the tag length",
      key: tc.key,
      nonce: tc.nonce,
      aad: tc.aad,
      sealed: tc.sealed.slice(0, 30),
    },
  ],
});

// ── Audit chain ─────────────────────────────────────────────────────────

const auditInputs: AuditEventInput[] = [
  {
    type: "patient-registered",
    at: NOW,
    actor: { kind: "clinician", id: "dr-a" },
    subject: Subject.make("subj-a"),
    details: {},
  },
  {
    type: "record-signed-off",
    at: "2026-06-01T12:05:00.000Z",
    actor: { kind: "clinician", id: "dr-a" },
    subject: Subject.make("subj-a"),
    details: { recordId: "rec-1", versionId: "ver-1", category: "allergies" },
  },
  {
    type: "grant-applied",
    at: "2026-06-01T12:10:00.000Z",
    actor: { kind: "patient", id: "subj-a" },
    subject: Subject.make("subj-a"),
    details: { grantId: "grant-1", categories: ["allergies", "medications"], note: "é😀" },
  },
  {
    type: "feed-pulled",
    at: "2026-06-01T12:15:00.123Z",
    actor: { kind: "system", id: "node" },
    subject: null,
    details: { count: 3, ratio: 0.25 },
  },
];
const chain: AuditEvent[] = [];
const auditExpected = auditInputs.map((input) => {
  const e = appendAuditEvent(node, ORG_A, chain.at(-1) ?? null, input);
  const { hash, ...rest } = e;
  const preimage = auditEventPreimage(rest);
  assert(b64u(nodeCrypto.createHash("sha384").update(preimage).digest()) === hash, "audit hash");
  assert(appendAuditEvent(noble, ORG_A, chain.at(-1) ?? null, input).hash === hash, "audit noble");
  chain.push(e);
  return { seq: e.seq, prevHash: e.prevHash, hash, preimage: hex(preimage) };
});
write("audit-chain.json", [
  { name: "four events from GENESIS_HASH", organizationId: ORG_A, inputs: auditInputs, expected: auditExpected },
]);

// ── grantCovers and canRead ─────────────────────────────────────────────

const w = world(node);
const objects: Record<string, unknown> = {};
const put = (name: string, value: unknown) => {
  assert(!(name in objects), `duplicate object ${name}`);
  objects[name] = value;
  return name;
};
const ids = {
  grant: put("grant", w.grant()),
  version: put("version", w.version()),
  sourceLink: put("source-link", w.sourceLink),
  binding: put("binding", w.binding),
  granteeLink: put("grantee-link", w.granteeLink),
};
type BundleRef = {
  version: string;
  sourceLink: string;
  binding: string;
  labelAssertions: string[];
  restrictions: string[];
};
const bundle = (over: Partial<BundleRef> = {}): BundleRef => ({
  version: ids.version,
  sourceLink: ids.sourceLink,
  binding: ids.binding,
  labelAssertions: [],
  restrictions: [],
  ...over,
});
const context = (over: Record<string, unknown> = {}) => ({ now: NOW, granteeLink: ids.granteeLink, ...over });

const revocationBody = {
  type: "revocation" as const,
  grantId: w.grant().body.id,
  patientRef: SUBJECT_B,
  issuedAt: NOW,
};
const restrictionBody = {
  type: "patient-restriction" as const,
  id: w.restrictionId,
  organizationId: ORG_B,
  patientRef: SUBJECT_B,
  recordId: RECORD_1,
  labels: ["patient-restricted" as const],
  issuedAt: NOW,
};
put("version-tampered", { ...w.version(), content: { title: "No known allergies" } });
put("version-signed-by-org-b", w.version({}, undefined, w.orgB));
put("version-other-patient", w.version({ subject: Subject.make("someone-else") }));
put("version-own-record", w.version({ organizationId: ORG_B }, undefined, w.orgB));
put("version-mental-health", w.version({ labels: ["mental-health"] }));
put("version-2", w.version({ versionId: "ver-2" as never, previousVersionId: VERSION_1 }));
put("binding-half-signed", { ...w.binding, signatures: w.binding.signatures.slice(0, 1) });
put("grant-signed-with-k-a", w.grant({}, w.kA));
put("grant-unknown-alg", { ...w.grant(), signatures: w.grant().signatures.map((s) => ({ ...s, alg: "ML-DSA-65" })) });
put("grant-medications", w.grant({ categories: ["medications"] }));
put("grant-mental-health", w.grant({ includeSensitive: ["mental-health"] }));
put("grant-narrowed-dr-c", w.grant({ grantee: { organizationId: ORG_B, clinicianId: "dr-c" as never } }));
put("grant-narrowed-dr-b", w.grant({ grantee: { organizationId: ORG_B, clinicianId: DR_B } }));
put("grant-replacement", w.grant({ id: "grant-2" as never, replaces: w.grant().body.id }));
put("revocation-k-b", sign(node, revocationBody, w.kB.seed));
put("revocation-k-a", sign(node, revocationBody, w.kA.seed));
put(
  "label-assertion-hiv-sti",
  sign(
    node,
    {
      type: "label-assertion" as const,
      organizationId: ORG_A,
      recordId: RECORD_1,
      versionId: VERSION_1,
      labels: ["hiv-sti" as const],
      issuedAt: NOW,
    },
    w.orgA.seed,
  ),
);
put("restriction-k-b", sign(node, restrictionBody, w.kB.seed));
put("restriction-k-a", sign(node, restrictionBody, w.kA.seed));
put(
  "restriction-lift-k-b",
  sign(
    node,
    {
      type: "restriction-lift" as const,
      restrictionId: w.restrictionId,
      organizationId: ORG_B,
      patientRef: SUBJECT_B,
      issuedAt: NOW,
    },
    w.kB.seed,
  ),
);
put(
  "supersession",
  sign(
    node,
    { type: "supersession" as const, organizationId: ORG_A, recordId: RECORD_1, versionId: VERSION_1, issuedAt: NOW },
    w.orgA.seed,
  ),
);
put(
  "entered-in-error",
  sign(
    node,
    {
      type: "status" as const,
      status: "entered-in-error" as const,
      organizationId: ORG_A,
      recordId: RECORD_1,
      versionId: VERSION_1,
      issuedAt: NOW,
    },
    w.orgA.seed,
  ),
);

const cases: {
  name: string;
  mode: EvaluationMode;
  grant?: string;
  bundle?: BundleRef;
  context?: Record<string, unknown>;
  expect: string[];
}[] = [
  { name: "covers a matching, authentic record", mode: "delivery", expect: [] },
  {
    name: "rule 1: tampered content",
    mode: "delivery",
    bundle: bundle({ version: "version-tampered" }),
    expect: ["record-signature-invalid"],
  },
  {
    name: "rule 1: record signed with another organization's key",
    mode: "delivery",
    bundle: bundle({ version: "version-signed-by-org-b" }),
    expect: ["record-signature-invalid"],
  },
  {
    name: "rule 1: grant not signed with K_B",
    mode: "delivery",
    grant: "grant-signed-with-k-a",
    expect: ["grant-signature-invalid"],
  },
  {
    name: "rule 1: grant signature with an unknown algorithm",
    mode: "delivery",
    grant: "grant-unknown-alg",
    expect: ["grant-signature-invalid"],
  },
  {
    name: "rule 1: record about another patient",
    mode: "delivery",
    bundle: bundle({ version: "version-other-patient" }),
    expect: ["subject-chain-invalid"],
  },
  {
    name: "rule 1: binding signed by only one key",
    mode: "delivery",
    bundle: bundle({ binding: "binding-half-signed" }),
    expect: ["subject-chain-invalid"],
  },
  {
    name: "rule 1: the grantee's own record",
    mode: "delivery",
    bundle: bundle({ version: "version-own-record" }),
    expect: ["own-record", "subject-chain-invalid"],
  },
  {
    name: "rule 2: expired",
    mode: "held",
    context: context({ now: "2026-07-01T00:00:00.000Z" }),
    expect: ["grant-expired"],
  },
  {
    name: "rule 2: revoked with K_B",
    mode: "held",
    context: context({ revocations: ["revocation-k-b"] }),
    expect: ["grant-revoked"],
  },
  {
    name: "rule 2: a revocation signed with another key is ignored",
    mode: "held",
    context: context({ revocations: ["revocation-k-a"] }),
    expect: [],
  },
  {
    name: "rule 2: replaced",
    mode: "held",
    context: context({ replacements: ["grant-replacement"] }),
    expect: ["grant-replaced"],
  },
  {
    name: "rule 3: category not granted",
    mode: "delivery",
    grant: "grant-medications",
    expect: ["category-not-granted"],
  },
  {
    name: "rule 4: clinician label without opt-in",
    mode: "delivery",
    bundle: bundle({ version: "version-mental-health" }),
    expect: ["sensitivity-not-granted"],
  },
  {
    name: "rule 4: clinician label with opt-in",
    mode: "delivery",
    grant: "grant-mental-health",
    bundle: bundle({ version: "version-mental-health" }),
    expect: [],
  },
  {
    name: "rule 4: late label assertion by the author",
    mode: "held",
    context: context({ labelAssertions: ["label-assertion-hiv-sti"] }),
    expect: ["sensitivity-not-granted"],
  },
  {
    name: "rule 4: label assertion carried in the bundle",
    mode: "delivery",
    bundle: bundle({ labelAssertions: ["label-assertion-hiv-sti"] }),
    expect: ["sensitivity-not-granted"],
  },
  {
    name: "rule 4: patient restriction signed with K_B",
    mode: "held",
    context: context({ restrictions: ["restriction-k-b"] }),
    expect: ["patient-restricted"],
  },
  {
    name: "rule 4: restriction signed with another key is ignored",
    mode: "held",
    context: context({ restrictions: ["restriction-k-a"] }),
    expect: [],
  },
  {
    name: "rule 4: lifted restriction",
    mode: "held",
    context: context({ restrictions: ["restriction-k-b"], restrictionLifts: ["restriction-lift-k-b"] }),
    expect: [],
  },
  {
    name: "rule 5: superseded version is not delivered",
    mode: "delivery",
    context: context({ supersessions: ["supersession"] }),
    expect: ["version-superseded"],
  },
  {
    name: "rule 5: superseded version stays covered when held",
    mode: "held",
    context: context({ supersessions: ["supersession"] }),
    expect: [],
  },
  {
    name: "rule 5: newer signed version pointing back",
    mode: "delivery",
    context: context({ knownVersions: ["version-2"] }),
    expect: ["version-superseded"],
  },
  {
    name: "rule 5: entered in error",
    mode: "delivery",
    context: context({ statusAssertions: ["entered-in-error"] }),
    expect: ["version-entered-in-error"],
  },
  {
    name: "rule 5: retracted record",
    mode: "delivery",
    context: context({ retractedRecordIds: [RECORD_1] }),
    expect: ["record-retracted"],
  },
];

const resolve = (name: string) => objects[name] as never;
const toBundle = (b: BundleRef): DeliveryBundle => ({
  version: resolve(b.version),
  sourceLink: resolve(b.sourceLink),
  binding: resolve(b.binding),
  labelAssertions: b.labelAssertions.map(resolve),
  restrictions: b.restrictions.map(resolve),
});
const organizationKeys = { [ORG_A]: w.orgA.publicKey, [ORG_B]: w.orgB.publicKey };
const toContext = (crypto: CryptoShape, c: Record<string, unknown>): EvaluationContext => {
  const list = (k: string) => ((c[k] as string[] | undefined) ?? []).map(resolve);
  return {
    crypto,
    now: c.now as string,
    organizationKeys,
    granteeLink: resolve(c.granteeLink as string),
    revocations: list("revocations"),
    replacements: list("replacements"),
    labelAssertions: list("labelAssertions"),
    restrictions: list("restrictions"),
    restrictionLifts: list("restrictionLifts"),
    supersessions: list("supersessions"),
    statusAssertions: list("statusAssertions"),
    retractedRecordIds: new Set((c.retractedRecordIds as never[] | undefined) ?? []),
    knownVersions: list("knownVersions"),
  };
};

const grantCases = cases.map((c) => {
  const g = c.grant ?? ids.grant;
  const b = c.bundle ?? bundle();
  const cx = c.context ?? context();
  const run = (crypto: CryptoShape) =>
    evaluateGrant(resolve(g) as Signed<Grant>, toBundle(b), toContext(crypto, cx), c.mode);
  const expected = run(node);
  assert(JSON.stringify(expected) === JSON.stringify(run(noble)), `evaluation ${c.name}: node and noble disagree`);
  // Pinned to the hand-written expectation, not only to backend agreement: both run the same evaluator.
  assert(
    JSON.stringify(expected.reasons) === JSON.stringify(c.expect) && expected.covered === (c.expect.length === 0),
    `evaluation ${c.name}: ${JSON.stringify(expected)}`,
  );
  return { name: c.name, mode: c.mode, grant: g, bundle: b, context: cx, expected };
});

const reader = { organizationId: ORG_B, clinicianId: DR_B };
const canReadCases = [
  { name: "a care-team member of the grantee", reader, careTeam: [DR_B], grant: ids.grant, expected: true },
  { name: "not in the care team", reader, careTeam: ["dr-other"], grant: ids.grant, expected: false },
  {
    name: "another organization",
    reader: { ...reader, organizationId: ORG_A },
    careTeam: [DR_B],
    grant: ids.grant,
    expected: false,
  },
  {
    name: "grant narrowed to another clinician",
    reader,
    careTeam: [DR_B, "dr-c"],
    grant: "grant-narrowed-dr-c",
    expected: false,
  },
  { name: "grant narrowed to the reader", reader, careTeam: [DR_B], grant: "grant-narrowed-dr-b", expected: true },
  {
    name: "the author's clinician cannot read through the grant",
    reader: { organizationId: ORG_A, clinicianId: DR_A },
    careTeam: [DR_A],
    grant: ids.grant,
    expected: false,
  },
].map((c) => {
  for (const crypto of [node, noble]) {
    const ok = canRead(
      c.reader as never,
      c.careTeam as never,
      resolve(c.grant),
      toBundle(bundle()),
      toContext(crypto, context()),
    );
    assert(ok === c.expected, `canRead ${c.name} (${crypto.backend})`);
  }
  return { ...c, bundle: bundle(), context: context() };
});

write("evaluation.json", { organizationKeys, objects, grantCases, canReadCases });

assert(OrganizationId.make(ORG_A) === ORG_A, "sanity");
console.log(`conformance vectors written to ${OUT}`);
