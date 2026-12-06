import * as nodeCrypto from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  base64urlDecode,
  base64urlEncode,
  Crypto,
  type CryptoShape,
  canonicalBytes,
  concatBytes,
  type KeyId,
  type OrganizationId,
  type OrgKeyRotation,
  type PublicKey,
  SIGNATURE_ALGORITHM,
  type Signature,
  type Signed,
  signingInput,
  type Typed,
  utf8Encode,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  type OrgKeyInfo,
  OrgSigner,
  OrgSignerError,
  type OrgSignerShape,
  type StagedOrgKeyRotation,
} from "./org-signer";

const KEYFILE_FORMAT = "glanis-org-keyfile/v1" as const;
const KEK_ENVELOPE_FORMAT = "glanis-kek-envelope/v1" as const;
const KEYFILE_AAD_PREFIX = "glanis/org-keyfile/v1";

/** RFC 9106 second recommended Argon2id parameters (ADR-0010 §3). */
export const DEFAULT_ARGON2ID_PARAMS = { t: 3, m: 65536, p: 4 } as const;

export interface Argon2idParams {
  readonly t: number;
  readonly m: number;
  readonly p: number;
}

/**
 * Operator recovery envelope wrapping the 32-byte KEK under an offline 256-bit
 * recovery secret `R_op` (ADR-0010 §1 & §3).
 */
export interface KekRecoveryEnvelope {
  readonly format: typeof KEK_ENVELOPE_FORMAT;
  readonly kdf: { readonly alg: "argon2id"; readonly salt: string };
  readonly kem: { readonly alg: "ML-KEM-1024"; readonly ciphertext: string };
  readonly createdAt: string;
  /** Single-chunk AES-256-GCM ciphertext ‖ tag over the 32-byte KEK. */
  readonly sealedKek: string;
}

interface SealedKeyRecord {
  readonly keyId: KeyId;
  readonly organizationId: OrganizationId;
  readonly alg: typeof SIGNATURE_ALGORITHM;
  readonly publicKey: PublicKey;
  readonly status: "active" | "retired" | "revoked" | "staged";
  readonly validFrom: string;
  readonly retiredAt: string | null;
  readonly revokedAt: string | null;
  /** 12-byte AES-256-GCM nonce, base64url. */
  readonly nonce: string;
  /** AES-256-GCM(KEK, nonce, seed32, aad), base64url. */
  readonly sealedSeed: string;
}

interface SealedKeyfileDocument {
  readonly format: typeof KEYFILE_FORMAT;
  readonly kekProtection:
    | { readonly mode: "argon2id"; readonly salt: string; readonly params: Argon2idParams }
    | { readonly mode: "external-kek" };
  readonly recoveryEnvelope?: KekRecoveryEnvelope;
  readonly keys: SealedKeyRecord[];
}

export type KekSource =
  | { readonly mode: "passphrase"; readonly passphrase: string; readonly argon2id?: Argon2idParams }
  | { readonly mode: "raw-kek"; readonly kek: Uint8Array };

export interface OrgSignerSealedFileOptions {
  /** Path to the sealed keyfile, kept outside PostgreSQL's data directory (ADR-0010 §1). */
  readonly path: string;
  /** Either an operator passphrase (Argon2id) or a pre-unsealed 32-byte KEK (e.g. TPM 2.0 / systemd-creds). */
  readonly kekSource: KekSource;
  /** Optional 32-byte offline operator recovery secret `R_op` to attach a `glanis-kek-envelope/v1` recovery envelope. */
  readonly operatorRecoverySecret?: Uint8Array;
}

function deriveArgon2id(secret: Uint8Array, salt: Uint8Array, length: number, params: Argon2idParams): Uint8Array {
  const buf = nodeCrypto.argon2Sync("argon2id", {
    message: Buffer.from(secret),
    nonce: Buffer.from(salt),
    passes: params.t,
    memory: params.m,
    parallelism: params.p,
    tagLength: length,
  });
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

function uint64be(n: number): Uint8Array {
  const b = new Uint8Array(8);
  const view = new DataView(b.buffer);
  view.setBigUint64(0, BigInt(n), false);
  return b;
}

function keyRecordAad(organizationId: string, keyId: string): Uint8Array {
  return utf8Encode(`${KEYFILE_AAD_PREFIX}\0${organizationId}\0${keyId}`);
}

/**
 * Wraps the 32-byte keyfile KEK under an offline 256-bit operator recovery secret `R_op`
 * using the ADR-0010 §3 construction with `format: "glanis-kek-envelope/v1"` (ADR-0010 §1).
 */
export function sealKekForRecovery(
  crypto: CryptoShape,
  kek: Uint8Array,
  recoverySecret: Uint8Array,
  options: { readonly createdAt: string; readonly argon2id?: Argon2idParams },
): KekRecoveryEnvelope {
  if (kek.length !== 32) {
    throw new OrgSignerError({ reason: "unseal-failed", message: "KEK must be 32 bytes" });
  }
  if (recoverySecret.length !== 32) {
    throw new OrgSignerError({ reason: "unseal-failed", message: "Operator recovery secret R_op must be 32 bytes" });
  }
  const params = options.argon2id ?? DEFAULT_ARGON2ID_PARAMS;
  const salt = crypto.randomBytes(16);
  const master = deriveArgon2id(recoverySecret, salt, 64, params);
  const kemSeed = crypto.hkdf(master, new Uint8Array(0), utf8Encode("glanis/recovery/v1/kem"), 64);
  const psk = crypto.hkdf(master, new Uint8Array(0), utf8Encode("glanis/recovery/v1/psk"), 32);
  const { publicKey: rpk } = crypto.generateKemKeyPair(kemSeed);
  const { ciphertext, sharedSecret } = crypto.encapsulate(rpk);

  const header = {
    format: KEK_ENVELOPE_FORMAT,
    kdf: { alg: "argon2id" as const, salt: base64urlEncode(salt) },
    kem: { alg: "ML-KEM-1024" as const, ciphertext: base64urlEncode(ciphertext) },
    createdAt: options.createdAt,
  };
  const headerHash = crypto.hash(canonicalBytes(header));
  const wrapKey = crypto.hkdf(concatBytes(sharedSecret, psk), headerHash, utf8Encode(KEK_ENVELOPE_FORMAT), 32);
  const nonce = concatBytes(new Uint8Array(4), uint64be(0));
  const aad = concatBytes(headerHash, uint64be(0), new Uint8Array([0x01]));
  const sealedKek = crypto.aeadEncrypt(wrapKey, nonce, kek, aad);

  return {
    ...header,
    sealedKek: base64urlEncode(sealedKek),
  };
}

/**
 * Recovers the 32-byte KEK from a `glanis-kek-envelope/v1` envelope on replacement hardware
 * using the offline operator recovery secret `R_op` (ADR-0010 §1 & §3).
 */
export function recoverKekFromEnvelope(
  crypto: CryptoShape,
  envelope: KekRecoveryEnvelope,
  recoverySecret: Uint8Array,
  options: { readonly argon2id?: Argon2idParams } = {},
): Uint8Array {
  if (envelope.format !== KEK_ENVELOPE_FORMAT) {
    throw new OrgSignerError({
      reason: "unseal-failed",
      message: `Unsupported KEK envelope format: ${envelope.format}`,
    });
  }
  const params = options.argon2id ?? DEFAULT_ARGON2ID_PARAMS;
  const salt = base64urlDecode(envelope.kdf.salt);
  const ciphertext = base64urlDecode(envelope.kem.ciphertext);
  const sealedKek = base64urlDecode(envelope.sealedKek);
  const master = deriveArgon2id(recoverySecret, salt, 64, params);
  const kemSeed = crypto.hkdf(master, new Uint8Array(0), utf8Encode("glanis/recovery/v1/kem"), 64);
  const psk = crypto.hkdf(master, new Uint8Array(0), utf8Encode("glanis/recovery/v1/psk"), 32);
  const sharedSecret = crypto.decapsulate(kemSeed, ciphertext);

  const header = {
    format: envelope.format,
    kdf: envelope.kdf,
    kem: envelope.kem,
    createdAt: envelope.createdAt,
  };
  const headerHash = crypto.hash(canonicalBytes(header));
  const wrapKey = crypto.hkdf(concatBytes(sharedSecret, psk), headerHash, utf8Encode(KEK_ENVELOPE_FORMAT), 32);
  const nonce = concatBytes(new Uint8Array(4), uint64be(0));
  const aad = concatBytes(headerHash, uint64be(0), new Uint8Array([0x01]));
  try {
    return crypto.aeadDecrypt(wrapKey, nonce, sealedKek, aad);
  } catch (cause) {
    throw new OrgSignerError({
      reason: "unseal-failed",
      message: "Failed to recover KEK from operator recovery envelope (wrong recovery secret or tampered envelope)",
      cause,
    });
  }
}

/**
 * Replacement-host recovery (ADR-0010 §1). Opens the keyfile's recovery envelope with `R_op`, checks that
 * the recovered KEK unseals every key that is not revoked, hands the KEK to `persistKek` (for sealing to the
 * new host), and only then rewrites the keyfile for external-KEK protection, so the node starts with
 * `GLANIS_KEK_FILE`. Passphrase-protected keyfiles recover the same way: the envelope wraps the derived KEK.
 */
export function recoverKeyfileOnReplacementHost(
  crypto: CryptoShape,
  keyfilePath: string,
  recoverySecret: Uint8Array,
  persistKek: (kek: Uint8Array) => void,
): void {
  openKeyfileRecovery(crypto, keyfilePath, recoverySecret, (doc, kek) => {
    persistKek(kek);
    writeKeyfileAtomic(keyfilePath, { ...doc, kekProtection: { mode: "external-kek" } });
  });
}

/**
 * Checks a keyfile backup without changing it: `R_op` must open its recovery envelope and the recovered
 * KEK must unseal every key that is not revoked. Run it on each backup before relying on it.
 */
export function checkKeyfileRecovery(crypto: CryptoShape, keyfilePath: string, recoverySecret: Uint8Array): void {
  openKeyfileRecovery(crypto, keyfilePath, recoverySecret, () => undefined);
}

function openKeyfileRecovery(
  crypto: CryptoShape,
  keyfilePath: string,
  recoverySecret: Uint8Array,
  then: (doc: SealedKeyfileDocument, kek: Uint8Array) => void,
): void {
  const doc = JSON.parse(readFileSync(keyfilePath, "utf8")) as SealedKeyfileDocument;
  if (!doc || doc.format !== KEYFILE_FORMAT || !Array.isArray(doc.keys)) {
    throw new OrgSignerError({ reason: "keyfile-corrupt", message: `Invalid sealed keyfile format at ${keyfilePath}` });
  }
  if (!doc.recoveryEnvelope) {
    throw new OrgSignerError({
      reason: "unseal-failed",
      message: `${keyfilePath} has no recovery envelope (it was created without GLANIS_RECOVERY_SECRET_FILE)`,
    });
  }
  const kek = recoverKekFromEnvelope(crypto, doc.recoveryEnvelope, recoverySecret);
  try {
    for (const rec of doc.keys) if (rec.status !== "revoked") unsealSeed(crypto, kek, rec).fill(0);
    then(doc, kek);
  } finally {
    kek.fill(0);
  }
}

/** Writes the sealed keyfile atomically with mode 0600 (temp file + fsync + rename). */
function writeKeyfileAtomic(filePath: string, doc: SealedKeyfileDocument, onReplaced?: () => void): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const payload = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, "utf8");
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    for (let offset = 0; offset < payload.byteLength; ) {
      const written = writeSync(fd, payload, offset, payload.byteLength - offset);
      if (written <= 0)
        throw new Error(`No progress writing sealed keyfile (${offset} of ${payload.byteLength} bytes)`);
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
  } catch (cause) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore unlink error during cleanup
    }
    throw new OrgSignerError({ reason: "io-error", message: `Failed to write sealed keyfile ${filePath}`, cause });
  }
  // The file at `filePath` is now the new one: the caller's state follows it before the directory sync, so
  // a failed sync (reported below) never leaves the running signer behind the file, e.g. a revocation.
  onReplaced?.();
  syncDirectoryOf(filePath);
}

/** Makes a rename in `filePath`'s directory durable. */
function syncDirectoryOf(filePath: string): void {
  let dirFd: number | undefined;
  try {
    dirFd = openSync(dirname(filePath), "r");
    fsyncSync(dirFd);
  } catch (cause) {
    throw new OrgSignerError({ reason: "io-error", message: `Failed to sync the directory of ${filePath}`, cause });
  } finally {
    if (dirFd !== undefined) closeSync(dirFd);
  }
}

function toKeyInfo(r: SealedKeyRecord): OrgKeyInfo {
  return {
    keyId: r.keyId,
    organizationId: r.organizationId,
    alg: r.alg,
    publicKey: r.publicKey,
    status: r.status === "staged" ? "retired" : r.status,
    validFrom: r.validFrom,
    retiredAt: r.retiredAt,
    revokedAt: r.revokedAt,
    custodyTier: "sealed-file",
    backendHandle: `sealed-file:${r.keyId}`,
  };
}

/**
 * Small-clinic production `OrgSigner` tier (ADR-0010 §1).
 *
 * Stores 32-byte ML-DSA-87 seeds AES-256-GCM-sealed under a 32-byte KEK derived via
 * Argon2id (from an operator passphrase) or supplied directly (from TPM 2.0 / `systemd-creds`).
 * Private seeds are decrypted only for the duration of a single signing call and zeroed afterwards.
 */
export function makeOrgSignerSealedFile(
  crypto: CryptoShape,
  options: OrgSignerSealedFileOptions,
): Effect.Effect<
  OrgSignerShape & { readonly recoveryEnvelope: () => KekRecoveryEnvelope | undefined },
  OrgSignerError
> {
  return Effect.try({
    try: () => {
      let doc: SealedKeyfileDocument;
      let kek: Uint8Array;

      if (existsSync(options.path)) {
        const raw = readFileSync(options.path, "utf8");
        const parsed = JSON.parse(raw) as SealedKeyfileDocument;
        if (!parsed || parsed.format !== KEYFILE_FORMAT || !Array.isArray(parsed.keys)) {
          throw new OrgSignerError({
            reason: "keyfile-corrupt",
            message: `Invalid sealed keyfile format at ${options.path}`,
          });
        }
        doc = parsed;
        if (doc.kekProtection.mode === "argon2id") {
          if (options.kekSource.mode !== "passphrase") {
            throw new OrgSignerError({
              reason: "unseal-failed",
              message: "Keyfile uses Argon2id passphrase protection, but a raw KEK was provided",
            });
          }
          kek = deriveArgon2id(
            utf8Encode(options.kekSource.passphrase),
            base64urlDecode(doc.kekProtection.salt),
            32,
            doc.kekProtection.params,
          );
        } else {
          if (options.kekSource.mode !== "raw-kek" || options.kekSource.kek.length !== 32) {
            throw new OrgSignerError({
              reason: "unseal-failed",
              message: "Keyfile uses external KEK protection; a 32-byte KEK is required",
            });
          }
          kek = options.kekSource.kek.slice();
        }
        // Validate every non-revoked active key unseals cleanly on startup so wrong passphrases fail fast.
        for (const rec of doc.keys) {
          if (rec.status === "active" || rec.status === "staged") {
            const seed = unsealSeed(crypto, kek, rec);
            seed.fill(0);
          }
        }
      } else {
        let kekProtection: SealedKeyfileDocument["kekProtection"];
        if (options.kekSource.mode === "passphrase") {
          const params = options.kekSource.argon2id ?? DEFAULT_ARGON2ID_PARAMS;
          const salt = crypto.randomBytes(16);
          kek = deriveArgon2id(utf8Encode(options.kekSource.passphrase), salt, 32, params);
          kekProtection = { mode: "argon2id", salt: base64urlEncode(salt), params };
        } else {
          if (options.kekSource.kek.length !== 32) {
            throw new OrgSignerError({ reason: "unseal-failed", message: "Raw KEK must be 32 bytes" });
          }
          kek = options.kekSource.kek.slice();
          kekProtection = { mode: "external-kek" };
        }
        const recoveryEnvelope = options.operatorRecoverySecret
          ? // The envelope records no KDF parameters: it always uses the fixed v1 parameters, whatever
            // protects the keyfile itself, so recovery needs only the envelope and R_op.
            sealKekForRecovery(crypto, kek, options.operatorRecoverySecret, { createdAt: new Date().toISOString() })
          : undefined;
        doc = { format: KEYFILE_FORMAT, kekProtection, ...(recoveryEnvelope ? { recoveryEnvelope } : {}), keys: [] };
        writeKeyfileAtomic(options.path, doc);
      }

      // The keyfile on disk changes first: a write that fails before the rename leaves the in-memory state
      // untouched; once the rename lands, memory follows the file even if the directory sync then fails.
      // A rename whose directory sync failed is not yet durable: every later operation, including an
      // idempotent retry that would otherwise return early, first completes that sync or fails.
      let pendingDirectorySync = false;
      const commitDoc = (next: SealedKeyfileDocument) => {
        writeKeyfileAtomic(options.path, next, () => {
          doc = next;
          pendingDirectorySync = true;
        });
        pendingDirectorySync = false;
      };

      const sealNewKey = (
        organizationId: OrganizationId,
        validFrom: string,
        status: "active" | "staged",
      ): { record: SealedKeyRecord; rawSeed: Uint8Array } => {
        const rawSeed = crypto.randomBytes(32);
        const publicKey = crypto.publicKeyFromSeed(rawSeed);
        const keyId = crypto.keyIdOf(publicKey);
        const nonce = crypto.randomBytes(12);
        const sealedSeed = crypto.aeadEncrypt(kek, nonce, rawSeed, keyRecordAad(organizationId, keyId));
        return {
          rawSeed,
          record: {
            keyId,
            organizationId,
            alg: SIGNATURE_ALGORITHM,
            publicKey,
            status,
            validFrom,
            retiredAt: null,
            revokedAt: null,
            nonce: base64urlEncode(nonce),
            sealedSeed: base64urlEncode(sealedSeed),
          },
        };
      };

      const signWithRecord = (rec: SealedKeyRecord, message: Uint8Array): Signature => {
        const seed = unsealSeed(crypto, kek, rec);
        try {
          return {
            alg: SIGNATURE_ALGORITHM,
            keyId: rec.keyId,
            sig: base64urlEncode(crypto.signMessage(seed, message)) as Signature["sig"],
          };
        } finally {
          seed.fill(0);
        }
      };

      const findActive = (organizationId: OrganizationId): SealedKeyRecord => {
        const orgKeys = doc.keys.filter((k) => k.organizationId === organizationId && k.status !== "staged");
        if (orgKeys.length === 0) {
          throw new OrgSignerError({
            reason: "unknown-organization",
            message: `No signing keys for organization ${organizationId}`,
          });
        }
        const active = orgKeys.find((k) => k.status === "active");
        if (!active) {
          throw new OrgSignerError({
            reason: "no-active-key",
            message: `Organization ${organizationId} has no active signing key`,
          });
        }
        return active;
      };

      const runSync = <A>(fn: () => A): Effect.Effect<A, OrgSignerError> =>
        Effect.try({
          try: () => {
            if (pendingDirectorySync) {
              syncDirectoryOf(options.path);
              pendingDirectorySync = false;
            }
            return fn();
          },
          catch: (e) =>
            e instanceof OrgSignerError ? e : new OrgSignerError({ reason: "io-error", message: String(e), cause: e }),
        });

      const signer: OrgSignerShape & { readonly recoveryEnvelope: () => KekRecoveryEnvelope | undefined } = {
        tier: "sealed-file",
        recoveryEnvelope: () => doc.recoveryEnvelope,

        createKey: (organizationId, validFrom) =>
          runSync(() => {
            const existing = doc.keys.find((k) => k.organizationId === organizationId && k.status === "active");
            if (existing) return toKeyInfo(existing);
            const { record, rawSeed } = sealNewKey(organizationId, validFrom, "active");
            rawSeed.fill(0);
            commitDoc({ ...doc, keys: [...doc.keys, record] });
            return toKeyInfo(record);
          }),

        signMessage: (organizationId, message) =>
          runSync(() => {
            const active = findActive(organizationId);
            return signWithRecord(active, message);
          }),

        sign: <T extends Typed>(organizationId: OrganizationId, body: T) =>
          runSync((): Signed<T> => {
            const active = findActive(organizationId);
            return { body, signatures: [signWithRecord(active, signingInput(body))] };
          }),

        keys: (organizationId) =>
          runSync(() =>
            doc.keys.filter((k) => k.organizationId === organizationId && k.status !== "staged").map(toKeyInfo),
          ),

        rotate: (organizationId, expectedActiveKeyId, validFrom) =>
          runSync((): StagedOrgKeyRotation => {
            const active = findActive(organizationId);
            if (active.keyId !== expectedActiveKeyId) {
              throw new OrgSignerError({
                reason: "active-key-mismatch",
                message: `Expected active key ${expectedActiveKeyId}, found ${active.keyId}`,
              });
            }
            const { record: successor, rawSeed } = sealNewKey(organizationId, validFrom, "staged");
            let statement: Signed<OrgKeyRotation>;
            try {
              const body: OrgKeyRotation = {
                type: "org-key-rotation",
                organizationId,
                newKeyId: successor.keyId,
                newPublicKey: successor.publicKey,
                validFrom,
              };
              const msg = signingInput(body);
              const oldSig = signWithRecord(active, msg);
              const newSig: Signature = {
                alg: SIGNATURE_ALGORITHM,
                keyId: successor.keyId,
                sig: base64urlEncode(crypto.signMessage(rawSeed, msg)) as Signature["sig"],
              };
              statement = { body, signatures: [oldSig, newSig] };
            } finally {
              rawSeed.fill(0);
            }
            commitDoc({ ...doc, keys: [...doc.keys, successor] });

            const newKeyInfo: OrgKeyInfo = { ...toKeyInfo(successor), status: "active" };
            return {
              statement,
              newKey: newKeyInfo,
              oldKeyId: active.keyId,
              commit: () =>
                runSync(() => {
                  // A stale callback (after abort, or a second commit) never changes custody.
                  if (!doc.keys.some((k) => k.keyId === successor.keyId && k.status === "staged")) {
                    throw new OrgSignerError({
                      reason: "key-not-found",
                      message: `Rotation to ${successor.keyId} is no longer staged`,
                    });
                  }
                  const current = findActive(organizationId);
                  if (current.keyId !== expectedActiveKeyId) {
                    commitDoc({ ...doc, keys: doc.keys.filter((k) => k.keyId !== successor.keyId) });
                    throw new OrgSignerError({
                      reason: "active-key-mismatch",
                      message: `Active key changed before rotation commit (${current.keyId})`,
                    });
                  }
                  commitDoc({
                    ...doc,
                    keys: doc.keys.map((k) => {
                      if (k.keyId === current.keyId) return { ...k, status: "retired", retiredAt: validFrom };
                      if (k.keyId === successor.keyId) return { ...k, status: "active" };
                      return k;
                    }),
                  });
                }),
              abort: () =>
                runSync(() => {
                  if (!doc.keys.some((k) => k.keyId === successor.keyId && k.status === "staged")) return;
                  commitDoc({ ...doc, keys: doc.keys.filter((k) => k.keyId !== successor.keyId) });
                }),
            };
          }),

        activate: (organizationId, keyId, at) =>
          runSync(() => {
            const target = doc.keys.find((k) => k.organizationId === organizationId && k.keyId === keyId);
            if (!target || target.status === "revoked") {
              throw new OrgSignerError({
                reason: "key-not-found",
                message: `No unrevoked key ${keyId} held for organization ${organizationId}`,
              });
            }
            commitDoc({
              ...doc,
              keys: doc.keys.map((k) => {
                if (k.organizationId !== organizationId) return k;
                if (k.keyId === keyId) return { ...k, status: "active", retiredAt: null };
                if (k.status === "active") return { ...k, status: "retired", retiredAt: at };
                return k;
              }),
            });
            return toKeyInfo(doc.keys.find((k) => k.keyId === keyId) as SealedKeyRecord);
          }),

        revoke: (organizationId, keyId, revokedAt) =>
          runSync(() => {
            const idx = doc.keys.findIndex(
              (k) => k.organizationId === organizationId && k.keyId === keyId && k.status !== "staged",
            );
            if (idx === -1) {
              throw new OrgSignerError({
                reason: "key-not-found",
                message: `Key ${keyId} not found for organization ${organizationId}`,
              });
            }
            const target = doc.keys[idx] as SealedKeyRecord;
            if (target.status === "revoked") return toKeyInfo(target);
            const updated: SealedKeyRecord = { ...target, status: "revoked", revokedAt };
            commitDoc({ ...doc, keys: doc.keys.map((k, i) => (i === idx ? updated : k)) });
            return toKeyInfo(updated);
          }),
      };

      return signer;
    },
    catch: (e) =>
      e instanceof OrgSignerError
        ? e
        : new OrgSignerError({
            reason: "unseal-failed",
            message: `Failed to initialize sealed keyfile: ${String(e)}`,
            cause: e,
          }),
  });
}

function unsealSeed(crypto: CryptoShape, kek: Uint8Array, rec: SealedKeyRecord): Uint8Array {
  try {
    const seed = crypto.aeadDecrypt(
      kek,
      base64urlDecode(rec.nonce),
      base64urlDecode(rec.sealedSeed),
      keyRecordAad(rec.organizationId, rec.keyId),
    );
    const derivedPublic = crypto.publicKeyFromSeed(seed);
    if (derivedPublic !== rec.publicKey || crypto.keyIdOf(derivedPublic) !== rec.keyId) {
      seed.fill(0);
      throw new OrgSignerError({
        reason: "keyfile-corrupt",
        message: `Unsealed seed for ${rec.keyId} does not match stored public key`,
      });
    }
    return seed;
  } catch (e) {
    if (e instanceof OrgSignerError) throw e;
    throw new OrgSignerError({
      reason: "unseal-failed",
      message: `Failed to unseal key ${rec.keyId} (wrong passphrase/KEK or corrupted keyfile)`,
      cause: e,
    });
  }
}

export const OrgSignerSealedFileLive = (
  options: OrgSignerSealedFileOptions,
): Layer.Layer<OrgSigner, OrgSignerError, Crypto> =>
  Layer.effect(
    OrgSigner,
    Effect.flatMap(Crypto, (crypto) => makeOrgSignerSealedFile(crypto, options)),
  );
