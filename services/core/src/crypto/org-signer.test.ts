import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base64urlDecode, base64urlEncode, isSignedBy, OrganizationId, verifyOrgKeyRotation } from "@glanis/domain";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vitest";
import { splitSqlStatements } from "../db/migrate";
import { coreCrypto } from "./node";
import { OrgSignerError } from "./org-signer";
import { type ExternalSignerBackend, makeExternalOrgSigner, verifyExternalSignerOnboarding } from "./org-signer-kms";
import { makeOrgSignerMemory } from "./org-signer-memory";
import {
  checkKeyfileRecovery,
  makeOrgSignerSealedFile,
  recoverKekFromEnvelope,
  recoverKeyfileOnReplacementHost,
  sealKekForRecovery,
} from "./org-signer-sealed-file";

const TEST_ARGON2 = { t: 2, m: 16384, p: 2 } as const;
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "glanis-org-signer-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeMockKmsBackend(corruptSignature = false): ExternalSignerBackend {
  const keys = new Map<string, { seed: Uint8Array; pub: Uint8Array; disabled: boolean }>();
  let n = 0;
  return {
    tier: "kms",
    createKey: (orgId) =>
      Effect.sync(() => {
        const pair = coreCrypto.generateSigningKeyPair();
        const handle = `arn:aws:kms:eu-west-1:000000000000:key/${orgId}-${++n}`;
        const seed = base64urlDecode(pair.seed);
        const pub = base64urlDecode(pair.publicKey);
        keys.set(handle, { seed, pub, disabled: false });
        return { handle, publicKey: pub };
      }),
    signRaw: (handle, message) =>
      Effect.gen(function* () {
        const entry = keys.get(handle);
        if (!entry || entry.disabled) {
          return yield* new OrgSignerError({ reason: "backend-error", message: `Key ${handle} unavailable` });
        }
        const sig = coreCrypto.signMessage(entry.seed, message);
        if (corruptSignature) sig[0] = (sig[0] ?? 0) ^ 0xff;
        return sig;
      }),
    getPublicKey: (handle) =>
      Effect.gen(function* () {
        const entry = keys.get(handle);
        if (!entry) return yield* new OrgSignerError({ reason: "key-not-found", message: `No key ${handle}` });
        return entry.pub;
      }),
    disableKey: (handle) =>
      Effect.sync(() => {
        const entry = keys.get(handle);
        if (entry) entry.disabled = true;
      }),
  };
}

describe("OrgSignerMemory (ADR-0010 §1)", () => {
  it("refuses to start when allowInMemory is false", async () => {
    const exit = await Effect.runPromiseExit(makeOrgSignerMemory(coreCrypto, { allowInMemory: false }));
    expect(exit._tag).toBe("Failure");
  });

  it("creates keys, signs, rotates dual-signed, and revokes without exposing seeds", async () => {
    const signer = await Effect.runPromise(makeOrgSignerMemory(coreCrypto, { allowInMemory: true }));
    const orgId = OrganizationId.make("org-mem");
    const k1 = await Effect.runPromise(signer.createKey(orgId, "2026-06-01T00:00:00.000Z"));
    expect(k1.status).toBe("active");
    expect(k1.custodyTier).toBe("memory");
    expect("seed" in k1).toBe(false);

    const signed1 = await Effect.runPromise(signer.sign(orgId, { type: "test-doc", value: "v1" }));
    expect(isSignedBy(coreCrypto, signed1, k1.publicKey)).toBe(true);

    // Dual-signed rotation
    const staged = await Effect.runPromise(signer.rotate(orgId, k1.keyId, "2026-06-02T00:00:00.000Z"));
    expect(verifyOrgKeyRotation(coreCrypto, staged.statement, k1.publicKey)).toBe(true);
    await Effect.runPromise(staged.commit());

    const keysAfterRotate = await Effect.runPromise(signer.keys(orgId));
    expect(keysAfterRotate.find((k) => k.keyId === k1.keyId)?.status).toBe("retired");
    expect(keysAfterRotate.find((k) => k.keyId === staged.newKey.keyId)?.status).toBe("active");

    const signed2 = await Effect.runPromise(signer.sign(orgId, { type: "test-doc", value: "v2" }));
    expect(isSignedBy(coreCrypto, signed2, staged.newKey.publicKey)).toBe(true);
    expect(isSignedBy(coreCrypto, signed2, k1.publicKey)).toBe(false);

    // Revoking active key blocks further signing
    await Effect.runPromise(signer.revoke(orgId, staged.newKey.keyId, "2026-06-03T00:00:00.000Z"));
    const signExit = await Effect.runPromiseExit(signer.sign(orgId, { type: "test-doc", value: "v3" }));
    expect(signExit._tag).toBe("Failure");
  });
});

describe("OrgSignerSealedFile (ADR-0010 §1)", () => {
  it("seals seeds with AES-256-GCM + Argon2id, reloads cleanly, rejects wrong passphrase, and rotates atomically", async () => {
    const dir = makeTempDir();
    const keyfilePath = join(dir, "org-keys.sealed.json");
    const orgId = OrganizationId.make("org-clinic");

    const signer = await Effect.runPromise(
      makeOrgSignerSealedFile(coreCrypto, {
        path: keyfilePath,
        kekSource: { mode: "passphrase", passphrase: "correct-horse-battery-staple", argon2id: TEST_ARGON2 },
      }),
    );

    const k1 = await Effect.runPromise(signer.createKey(orgId, "2026-06-01T09:00:00.000Z"));
    expect(k1.custodyTier).toBe("sealed-file");
    // Keyfile permissions must be owner-only (0600)
    expect(statSync(keyfilePath).mode & 0o777).toBe(0o600);

    const msg1 = await Effect.runPromise(signer.sign(orgId, { type: "note", text: "hello" }));
    expect(isSignedBy(coreCrypto, msg1, k1.publicKey)).toBe(true);

    // Wrong passphrase fails fast on startup
    const badExit = await Effect.runPromiseExit(
      makeOrgSignerSealedFile(coreCrypto, {
        path: keyfilePath,
        kekSource: { mode: "passphrase", passphrase: "wrong-passphrase", argon2id: TEST_ARGON2 },
      }),
    );
    expect(badExit._tag).toBe("Failure");

    // Aborting a staged rotation leaves k1 active and removes staged key
    const aborted = await Effect.runPromise(signer.rotate(orgId, k1.keyId, "2026-06-02T00:00:00.000Z"));
    await Effect.runPromise(aborted.abort());
    expect(
      (await Effect.runPromise(signer.keys(orgId))).filter((k) => k.status === "active").map((k) => k.keyId),
    ).toEqual([k1.keyId]);
    expect(readFileSync(keyfilePath, "utf8")).not.toContain(aborted.newKey.keyId);

    // Committed rotation persists across reload
    const staged = await Effect.runPromise(signer.rotate(orgId, k1.keyId, "2026-06-02T01:00:00.000Z"));
    expect(verifyOrgKeyRotation(coreCrypto, staged.statement, k1.publicKey)).toBe(true);
    await Effect.runPromise(staged.commit());

    const reloaded = await Effect.runPromise(
      makeOrgSignerSealedFile(coreCrypto, {
        path: keyfilePath,
        kekSource: { mode: "passphrase", passphrase: "correct-horse-battery-staple", argon2id: TEST_ARGON2 },
      }),
    );
    const reloadedKeys = await Effect.runPromise(reloaded.keys(orgId));
    expect(reloadedKeys.find((k) => k.keyId === k1.keyId)?.status).toBe("retired");
    expect(reloadedKeys.find((k) => k.keyId === staged.newKey.keyId)?.status).toBe("active");

    const msg2 = await Effect.runPromise(reloaded.sign(orgId, { type: "note", text: "after-reload" }));
    expect(isSignedBy(coreCrypto, msg2, staged.newKey.publicKey)).toBe(true);

    // Raw file does not contain plaintext seed fields
    const rawText = readFileSync(keyfilePath, "utf8");
    expect(rawText).not.toContain("secret_key");
    expect(rawText).toContain("glanis-org-keyfile/v1");
  });

  it("wraps and recovers the KEK via glanis-kek-envelope/v1 with operator recovery secret R_op (ADR-0010 §1, §3)", async () => {
    const dir = makeTempDir();
    const keyfilePath = join(dir, "tpm-keys.sealed.json");
    const orgId = OrganizationId.make("org-tpm");
    const kek = coreCrypto.randomBytes(32);
    const rOp = coreCrypto.randomBytes(32);

    const signer = await Effect.runPromise(
      makeOrgSignerSealedFile(coreCrypto, {
        path: keyfilePath,
        kekSource: { mode: "raw-kek", kek },
        operatorRecoverySecret: rOp,
      }),
    );
    const k1 = await Effect.runPromise(signer.createKey(orgId, "2026-06-01T00:00:00.000Z"));
    const envelope = signer.recoveryEnvelope();
    expect(envelope?.format).toBe("glanis-kek-envelope/v1");
    if (!envelope) throw new Error("expected recovery envelope");

    // Simulate replacement hardware: recover KEK from envelope using offline R_op
    const recoveredKek = recoverKekFromEnvelope(coreCrypto, envelope, rOp);
    expect(base64urlEncode(recoveredKek)).toBe(base64urlEncode(kek));

    // Re-open the backed-up keyfile with the recovered KEK and verify signing still works
    const restoredSigner = await Effect.runPromise(
      makeOrgSignerSealedFile(coreCrypto, {
        path: keyfilePath,
        kekSource: { mode: "raw-kek", kek: recoveredKek },
      }),
    );
    const signed = await Effect.runPromise(restoredSigner.sign(orgId, { type: "restored-check", ok: true }));
    expect(isSignedBy(coreCrypto, signed, k1.publicKey)).toBe(true);

    // Wrong recovery secret or tampered envelope fails authentication
    const wrongROp = coreCrypto.randomBytes(32);
    expect(() => recoverKekFromEnvelope(coreCrypto, envelope, wrongROp)).toThrow(/Failed to recover KEK/);
    const directEnvelope = sealKekForRecovery(coreCrypto, kek, rOp, {
      createdAt: "2026-06-01T00:00:00.000Z",
      argon2id: TEST_ARGON2,
    });
    const tampered = { ...directEnvelope, createdAt: "2026-06-02T00:00:00.000Z" };
    expect(() => recoverKekFromEnvelope(coreCrypto, tampered, rOp, { argon2id: TEST_ARGON2 })).toThrow(
      /Failed to recover KEK/,
    );
  });
});

describe("Replacement-host recovery (ADR-0010 §1)", () => {
  it("restores a passphrase-protected keyfile on a new host from its envelope and R_op, keeping the same keys", async () => {
    const dir = makeTempDir();
    const keyfilePath = join(dir, "org-keys.sealed.json");
    const recoverySecret = new Uint8Array(32).fill(9);
    const orgId = OrganizationId.make("org-clinic");
    const original = await Effect.runPromise(
      makeOrgSignerSealedFile(coreCrypto, {
        path: keyfilePath,
        kekSource: { mode: "passphrase", passphrase: "lost-with-the-old-host", argon2id: TEST_ARGON2 },
        operatorRecoverySecret: recoverySecret,
      }),
    );
    const k1 = await Effect.runPromise(original.createKey(orgId, "2026-06-01T09:00:00.000Z"));

    // A backup check changes nothing; a wrong R_op fails it and recovers nothing.
    const before = readFileSync(keyfilePath, "utf8");
    checkKeyfileRecovery(coreCrypto, keyfilePath, recoverySecret);
    expect(readFileSync(keyfilePath, "utf8")).toBe(before);
    expect(() => checkKeyfileRecovery(coreCrypto, keyfilePath, new Uint8Array(32).fill(1))).toThrow();
    expect(() =>
      recoverKeyfileOnReplacementHost(coreCrypto, keyfilePath, new Uint8Array(32).fill(1), () => undefined),
    ).toThrow();
    expect(readFileSync(keyfilePath, "utf8")).toBe(before);

    let kek: Uint8Array | undefined;
    recoverKeyfileOnReplacementHost(coreCrypto, keyfilePath, recoverySecret, (k) => {
      kek = k.slice();
    });
    const restored = await Effect.runPromise(
      makeOrgSignerSealedFile(coreCrypto, {
        path: keyfilePath,
        kekSource: { mode: "raw-kek", kek: kek as Uint8Array },
      }),
    );
    expect((await Effect.runPromise(restored.keys(orgId))).map((k) => [k.keyId, k.status])).toEqual([
      [k1.keyId, "active"],
    ]);
    const doc = await Effect.runPromise(restored.sign(orgId, { type: "test-doc", value: "after recovery" }));
    expect(isSignedBy(coreCrypto, doc, k1.publicKey)).toBe(true);
  });
});

describe("Stale rotation callbacks (ADR-0010 §1)", () => {
  it("keeps the committed successor active when abort follows commit, in every custody tier", async () => {
    const dir = makeTempDir();
    const tiers = [
      ["memory", await Effect.runPromise(makeOrgSignerMemory(coreCrypto, { allowInMemory: true }))],
      [
        "sealed-file",
        await Effect.runPromise(
          makeOrgSignerSealedFile(coreCrypto, {
            path: join(dir, "org-keys.sealed.json"),
            kekSource: { mode: "raw-kek", kek: new Uint8Array(32) },
          }),
        ),
      ],
      ["kms", makeExternalOrgSigner(makeMockKmsBackend(false), coreCrypto)],
    ] as const;
    for (const [tier, signer] of tiers) {
      const orgId = OrganizationId.make(`org-${tier}`);
      const k1 = await Effect.runPromise(signer.createKey(orgId, "2026-06-01T09:00:00.000Z"));
      const staged = await Effect.runPromise(signer.rotate(orgId, k1.keyId, "2026-06-02T09:00:00.000Z"));
      await Effect.runPromise(staged.commit());
      await Effect.runPromise(staged.abort());
      const keys = await Effect.runPromise(signer.keys(orgId));
      expect(keys.find((k) => k.status === "active")?.keyId, tier).toBe(staged.newKey.keyId);
      const doc = await Effect.runPromise(signer.sign(orgId, { type: "test-doc", tier }));
      expect(isSignedBy(coreCrypto, doc, staged.newKey.publicKey), tier).toBe(true);
    }
  });

  it("never changes sealed-file custody from a commit after abort, or a second commit", async () => {
    const dir = makeTempDir();
    const keyfilePath = join(dir, "org-keys.sealed.json");
    const signer = await Effect.runPromise(
      makeOrgSignerSealedFile(coreCrypto, {
        path: keyfilePath,
        kekSource: { mode: "raw-kek", kek: new Uint8Array(32) },
      }),
    );
    const orgId = OrganizationId.make("org-clinic");
    const k1 = await Effect.runPromise(signer.createKey(orgId, "2026-06-01T09:00:00.000Z"));
    const status = async () => (await Effect.runPromise(signer.keys(orgId))).map((k) => [k.keyId, k.status] as const);

    const aborted = await Effect.runPromise(signer.rotate(orgId, k1.keyId, "2026-06-02T09:00:00.000Z"));
    await Effect.runPromise(aborted.abort());
    expect((await Effect.runPromiseExit(aborted.commit()))._tag).toBe("Failure");
    expect(await status()).toEqual([[k1.keyId, "active"]]);

    const staged = await Effect.runPromise(signer.rotate(orgId, k1.keyId, "2026-06-03T09:00:00.000Z"));
    await Effect.runPromise(staged.commit());
    expect((await Effect.runPromiseExit(staged.commit()))._tag).toBe("Failure");
    await Effect.runPromise(staged.abort());
    expect(await status()).toEqual([
      [k1.keyId, "retired"],
      [staged.newKey.keyId, "active"],
    ]);
    const onDisk = JSON.parse(readFileSync(keyfilePath, "utf8")) as { keys: { keyId: string; status: string }[] };
    expect(onDisk.keys.map((k) => [k.keyId, k.status])).toEqual([
      [k1.keyId, "retired"],
      [staged.newKey.keyId, "active"],
    ]);
  });
});

describe("External KMS / PKCS#11 Signer seam (ADR-0010 §1)", () => {
  it("passes onboarding check for conformant pure ML-DSA-87 empty-context backend and signs/rotates", async () => {
    const backend = makeMockKmsBackend(false);
    const probe = await Effect.runPromise(verifyExternalSignerOnboarding(backend, coreCrypto));
    expect(probe.handle).toContain("arn:aws:kms:");

    const signer = makeExternalOrgSigner(backend, coreCrypto);
    const orgId = OrganizationId.make("org-hospital");
    const k1 = await Effect.runPromise(signer.createKey(orgId, "2026-06-01T00:00:00.000Z"));
    expect(k1.custodyTier).toBe("kms");
    expect(k1.backendHandle).toContain("arn:aws:kms:");

    const doc = await Effect.runPromise(signer.sign(orgId, { type: "hospital-doc", v: 1 }));
    expect(isSignedBy(coreCrypto, doc, k1.publicKey)).toBe(true);

    const staged = await Effect.runPromise(signer.rotate(orgId, k1.keyId, "2026-06-02T00:00:00.000Z"));
    expect(verifyOrgKeyRotation(coreCrypto, staged.statement, k1.publicKey)).toBe(true);
    await Effect.runPromise(staged.commit());

    await Effect.runPromise(signer.revoke(orgId, staged.newKey.keyId, "2026-06-03T00:00:00.000Z"));
    const exit = await Effect.runPromiseExit(signer.sign(orgId, { type: "hospital-doc", v: 2 }));
    expect(exit._tag).toBe("Failure");
  });

  it("refuses a signature that does not verify under the key's stored public key, and releases a successor it could not stage", async () => {
    const backend = makeMockKmsBackend(false);
    const disabled: string[] = [];
    // A backend whose signatures do not match the stored public key, as a handle bound to another key would.
    const signer = makeExternalOrgSigner(
      {
        ...backend,
        signRaw: (handle, message) =>
          Effect.map(backend.signRaw(handle, message), (sig) => {
            sig[0] = (sig[0] ?? 0) ^ 0xff;
            return sig;
          }),
        disableKey: (handle) => Effect.sync(() => void disabled.push(handle)),
      },
      coreCrypto,
    );
    const orgId = OrganizationId.make("org-hospital");
    const k1 = await Effect.runPromise(signer.createKey(orgId, "2026-06-01T00:00:00.000Z"));
    const signed = await Effect.runPromiseExit(signer.sign(orgId, { type: "hospital-doc", v: 1 }));
    expect(signed._tag).toBe("Failure");

    const rotated = await Effect.runPromiseExit(signer.rotate(orgId, k1.keyId, "2026-06-02T00:00:00.000Z"));
    expect(rotated._tag).toBe("Failure");
    expect(disabled).toHaveLength(1);
    expect(disabled[0]).not.toBe(k1.backendHandle);
    expect((await Effect.runPromise(signer.keys(orgId))).map((k) => k.keyId)).toEqual([k1.keyId]);
  });

  it("rejects a non-conformant KMS/HSM backend during onboarding", async () => {
    const badBackend = makeMockKmsBackend(true);
    const exit = await Effect.runPromiseExit(verifyExternalSignerOnboarding(badBackend, coreCrypto));
    expect(exit._tag).toBe("Failure");
  });
});

describe("Migration statement splitting", () => {
  it("keeps a semicolon inside an E'…' escape string with an escaped quote", () => {
    expect(splitSqlStatements("SELECT E'it\\'s; ok';\nSELECT 'plain''s; too';")).toEqual([
      "SELECT E'it\\'s; ok'",
      "SELECT 'plain''s; too'",
    ]);
  });

  it("keeps a statement after a nested block comment that contains a line-comment marker", () => {
    expect(
      splitSqlStatements("/* outer /* inner */ -- note */ CREATE TABLE example (id integer);\n/* a /* b */ c */;"),
    ).toEqual(["/* outer /* inner */ -- note */ CREATE TABLE example (id integer)"]);
  });

  it("keeps a statement whose comments contain the other comment syntax, and drops comment-only slices", () => {
    expect(
      splitSqlStatements(
        "/* -- note */ CREATE TABLE example (id integer)\n/* trailing */;\n-- only /* a comment */\n;",
      ),
    ).toEqual(["/* -- note */ CREATE TABLE example (id integer)\n/* trailing */"]);
  });
});
