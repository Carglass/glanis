import {
  AES_256_GCM,
  base64urlDecode,
  base64urlEncode,
  type CryptoShape,
  type KeyId,
  ML_DSA_87,
  type OrganizationId,
  type PublicKey,
  type SigningSeed,
  utf8Encode,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import {
  type ExportedSeed,
  KeyVaultError,
  type KeyVaultShape,
  RETIRED_KEY_TYPES,
  type RecoveryMaterial,
  type VaultKeyInfo,
  type VaultKeyStatus,
} from "./services";

/** A seed sealed with AES-256-GCM under the vault key, with `organizationId ‖ keyId` as AAD. */
export interface SealedVaultKey {
  readonly organizationId: string;
  readonly keyId: string;
  readonly publicKey: string;
  readonly status: VaultKeyStatus;
  readonly nonce: Uint8Array;
  readonly sealed: Uint8Array;
  readonly createdAt: string;
}

export interface SealedRecovery {
  readonly publicKey: Uint8Array;
  readonly salt: Uint8Array;
  readonly nonce: Uint8Array;
  readonly sealedPsk: Uint8Array;
  readonly createdAt: string;
}

/** Where sealed vault entries are kept: the SQLCipher database on a device, memory in tests. */
export interface VaultStore {
  listKeys(): Promise<SealedVaultKey[]>;
  /** Writes `keys` and removes `remove`, atomically. */
  putKeys(
    keys: readonly SealedVaultKey[],
    remove?: readonly { organizationId: string; keyId: string }[],
  ): Promise<void>;
  getRecovery(): Promise<SealedRecovery | null>;
  putRecovery(recovery: SealedRecovery | null): Promise<void>;
}

export function memoryVaultStore(): VaultStore & {
  readonly entries: Map<string, SealedVaultKey>;
  getRecoverySync(): SealedRecovery | null;
  replaceAll(entries: Map<string, SealedVaultKey>, recovery: SealedRecovery | null): void;
} {
  const entries = new Map<string, SealedVaultKey>();
  let recovery: SealedRecovery | null = null;
  return {
    entries,
    getRecoverySync: () => recovery,
    replaceAll: (nextEntries, nextRecovery) => {
      entries.clear();
      for (const [k, v] of nextEntries) entries.set(k, v);
      recovery = nextRecovery;
    },
    listKeys: async () => [...entries.values()],
    putKeys: async (keys, remove = []) => {
      for (const k of remove) entries.delete(`${k.organizationId}\u0000${k.keyId}`);
      for (const k of keys) entries.set(`${k.organizationId}\u0000${k.keyId}`, k);
    },
    getRecovery: async () => recovery,
    putRecovery: async (r) => {
      recovery = r;
    },
  };
}

const RECOVERY_PSK_AAD = utf8Encode("glanis/vault/v1/recovery-psk");

const fail = (reason: KeyVaultError["reason"], message: string) => new KeyVaultError({ reason, message });

/**
 * The `KeyVault` over a `VaultStore` and the vault key derived from the device master key
 * (ADR-0010 §2). Seeds are decrypted only for the operation that needs them; zeroization in
 * JavaScript is best effort.
 */
export function makeKeyVault(
  store: VaultStore,
  vaultKey: Uint8Array,
  crypto: CryptoShape,
  now: () => Date = () => new Date(),
): KeyVaultShape & { readonly wipe: () => void } {
  if (vaultKey.length !== AES_256_GCM.keyLength) throw new Error("The vault key is 32 bytes");
  const key = new Uint8Array(vaultKey);
  let disposed = false;
  let keyMutationQueue: Promise<void> = Promise.resolve();
  const assertActive = (): void => {
    if (disposed) throw fail("storage", "The key vault has been wiped");
  };
  const checkActive = (): Effect.Effect<void, KeyVaultError> =>
    Effect.suspend(() => (disposed ? Effect.fail(fail("storage", "The key vault has been wiped")) : Effect.void));
  const withKeyLock = <A>(effect: Effect.Effect<A, KeyVaultError>): Effect.Effect<A, KeyVaultError> =>
    Effect.suspend(() => {
      const wait = keyMutationQueue;
      let release!: () => void;
      keyMutationQueue = new Promise<void>((resolve) => {
        release = resolve;
      });
      return Effect.tryPromise({
        try: () => wait,
        catch: (e) => fail("storage", `vault lock: ${e instanceof Error ? e.message : e}`),
      }).pipe(
        Effect.flatMap(() => Effect.uninterruptible(effect)),
        Effect.ensuring(Effect.sync(() => void wait.then(release))),
      );
    });
  const aad = (organizationId: string, keyId: string) => utf8Encode(organizationId + keyId);
  const io = <A>(what: string, f: () => Promise<A>) =>
    Effect.tryPromise({ try: f, catch: (e) => fail("storage", `${what}: ${e instanceof Error ? e.message : e}`) });

  const seal = (organizationId: string, seed: Uint8Array, status: VaultKeyStatus): SealedVaultKey => {
    assertActive();
    const publicKey = crypto.publicKeyFromSeed(seed);
    const keyId = crypto.keyIdOf(publicKey);
    const nonce = crypto.randomBytes(AES_256_GCM.nonceLength);
    return {
      organizationId,
      keyId,
      publicKey,
      status,
      nonce,
      sealed: crypto.aeadEncrypt(key, nonce, seed, aad(organizationId, keyId)),
      createdAt: now().toISOString(),
    };
  };
  const open = (k: SealedVaultKey): Uint8Array => {
    assertActive();
    try {
      const seed = crypto.aeadDecrypt(key, k.nonce, k.sealed, aad(k.organizationId, k.keyId));
      if (seed.length !== ML_DSA_87.seedLength) throw new Error("wrong seed length");
      return seed;
    } catch {
      throw fail("corrupt", `Vault key ${k.keyId} of ${k.organizationId} does not open under this vault key`);
    }
  };
  const info = (k: SealedVaultKey): VaultKeyInfo => ({
    organizationId: k.organizationId as OrganizationId,
    keyId: k.keyId as KeyId,
    publicKey: k.publicKey as PublicKey,
    status: k.status,
    createdAt: k.createdAt,
  });
  const find = (organizationId: string, keyId: string) =>
    io("vault read", () => store.listKeys()).pipe(
      Effect.flatMap((all) => {
        const k = all.find((x) => x.organizationId === organizationId && x.keyId === keyId);
        return k ? Effect.succeed(k) : Effect.fail(fail("unknown-key", `No vault key ${keyId} for ${organizationId}`));
      }),
    );

  return {
    generate: (organizationId, status) =>
      withKeyLock(
        Effect.gen(function* () {
          yield* checkActive();
          const others =
            status === "active"
              ? (yield* io("vault read", () => store.listKeys()))
                  .filter((k) => k.organizationId === organizationId && k.status !== "retired")
                  .map((k) => ({ ...k, status: "retired" as const }))
              : [];
          yield* checkActive();
          const seed = crypto.randomBytes(ML_DSA_87.seedLength);
          let sealed: SealedVaultKey;
          try {
            sealed = seal(organizationId, seed, status);
          } finally {
            seed.fill(0);
          }
          yield* io("vault write", () => store.putKeys([...others, sealed]));
          return info(sealed);
        }),
      ),
    bind: (from, keyId, to) =>
      withKeyLock(
        Effect.gen(function* () {
          yield* checkActive();
          const all = yield* io("vault read", () => store.listKeys());
          yield* checkActive();
          const source = all.find((x) => x.organizationId === from && x.keyId === keyId);
          if (!source) return yield* fail("unknown-key", `No vault key ${keyId} for ${from}`);
          const seed = yield* Effect.try({ try: () => open(source), catch: (e) => e as KeyVaultError });
          let sealed: SealedVaultKey;
          try {
            sealed = { ...seal(to, seed, "active"), createdAt: source.createdAt };
          } finally {
            seed.fill(0);
          }
          const others = all
            .filter((k) => k.organizationId === to && k.status !== "retired")
            .map((k) => ({ ...k, status: "retired" as const }));
          yield* io("vault write", () => store.putKeys([...others, sealed], [{ organizationId: from, keyId }]));
          return info(sealed);
        }),
      ),
    activate: (organizationId, keyId) =>
      withKeyLock(
        Effect.gen(function* () {
          yield* checkActive();
          const all = yield* io("vault read", () => store.listKeys());
          yield* checkActive();
          const target = all.find((x) => x.organizationId === organizationId && x.keyId === keyId);
          if (!target) return yield* fail("unknown-key", `No vault key ${keyId} for ${organizationId}`);
          const changed = all
            .filter((k) => k.organizationId === organizationId && k.keyId !== keyId && k.status !== "retired")
            .map((k) => ({ ...k, status: "retired" as const }));
          yield* io("vault write", () => store.putKeys([...changed, { ...target, status: "active" }]));
        }),
      ),
    sign: (organizationId, keyId, body) =>
      Effect.gen(function* () {
        yield* checkActive();
        const k = yield* find(organizationId, keyId);
        yield* checkActive();
        if (k.status === "retired" && !RETIRED_KEY_TYPES.includes(body.type)) {
          return yield* fail("not-allowed", `A retired key never signs a ${body.type} (ADR-0010 §4)`);
        }
        const seed = yield* Effect.try({ try: () => open(k), catch: (e) => e as KeyVaultError });
        try {
          return crypto.sign(body, base64urlEncode(seed) as SigningSeed);
        } finally {
          seed.fill(0);
        }
      }),
    keys: checkActive().pipe(
      Effect.flatMap(() => io("vault read", () => store.listKeys())),
      Effect.tap(() => checkActive()),
      Effect.map((all) => all.map(info)),
    ),
    setRecovery: (material) =>
      Effect.gen(function* () {
        yield* checkActive();
        if (material === null) {
          yield* io("vault write", () => store.putRecovery(null));
          return;
        }
        const nonce = crypto.randomBytes(AES_256_GCM.nonceLength);
        const sealed: SealedRecovery = {
          publicKey: material.publicKey.slice(),
          salt: material.salt.slice(),
          nonce,
          sealedPsk: crypto.aeadEncrypt(key, nonce, material.psk, RECOVERY_PSK_AAD),
          createdAt: material.createdAt,
        };
        yield* io("vault write", () => store.putRecovery(sealed));
      }),
    recovery: Effect.gen(function* () {
      yield* checkActive();
      const r = yield* io("vault read", () => store.getRecovery());
      yield* checkActive();
      if (!r) return null;
      const psk = yield* Effect.try({
        try: () => crypto.aeadDecrypt(key, r.nonce, r.sealedPsk, RECOVERY_PSK_AAD),
        catch: () => fail("corrupt", "The recovery material does not open under this vault key"),
      });
      return { publicKey: r.publicKey, salt: r.salt, psk, createdAt: r.createdAt } satisfies RecoveryMaterial;
    }),
    exportSeeds: Effect.gen(function* () {
      yield* checkActive();
      const all = yield* io("vault read", () => store.listKeys());
      yield* checkActive();
      return yield* Effect.try({
        try: () =>
          all
            .filter((k) => k.status !== "pending")
            .map((k): ExportedSeed => {
              const seed = open(k);
              try {
                return {
                  organizationId: k.organizationId as OrganizationId,
                  keyId: k.keyId as KeyId,
                  status: k.status,
                  seed: base64urlEncode(seed) as SigningSeed,
                };
              } finally {
                seed.fill(0);
              }
            }),
        catch: (e) => e as KeyVaultError,
      });
    }),
    importSeed: (exported) =>
      withKeyLock(
        Effect.gen(function* () {
          yield* checkActive();
          const seed = yield* Effect.try({
            try: () => base64urlDecode(exported.seed),
            catch: () => fail("corrupt", "A restored seed is not base64url"),
          });
          if (seed.length !== ML_DSA_87.seedLength) return yield* fail("corrupt", "A restored seed is not 32 bytes");
          let sealed: SealedVaultKey;
          try {
            sealed = seal(exported.organizationId, seed, "retired");
          } finally {
            seed.fill(0);
          }
          if (sealed.keyId !== exported.keyId)
            return yield* fail("corrupt", "A restored seed does not match its key ID");
          yield* io("vault write", () => store.putKeys([sealed]));
          return info(sealed);
        }),
      ),
    wipe: () => {
      disposed = true;
      key.fill(0);
    },
  };
}
