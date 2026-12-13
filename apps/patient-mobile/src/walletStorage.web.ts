import {
  type Argon2idShape,
  base64urlDecode,
  base64urlEncode,
  DEVICE_MASTER_KEY_LENGTH,
  deriveDeviceKeys,
  makeArgon2idNoble,
  makeCryptoNoble,
} from "@glanis/domain";
import {
  commitPreparedRecovery,
  confirmedRecoveryMeta,
  exportBackupToBytes,
  makeMemoryWalletBackend,
  noteCommittedRecoveryCode,
  openDmkEnvelope,
  PatientWallet,
  type PreparedRecovery,
  prepareRecoveryCode,
  restoreBackup,
  type SealedRecovery,
  type SealedVaultKey,
  sealDmkEnvelope,
  type VaultKeyStatus,
  type WalletTable,
} from "@glanis/patient-core";
import * as Effect from "effect/Effect";
import {
  type BackupByteSource,
  DmkInvalidatedError,
  type OpenedWalletSession,
  type PendingRecovery,
  type WalletCustody,
} from "./walletCustody";

const STORAGE_KEY = "glanis.wallet.dev.v3";

const crypto = makeCryptoNoble();

/**
 * Yields to the browser before running Argon2id and slices work into ~10ms ticks so the
 * pending UI state paints immediately and interactions stay below the 50ms long-task threshold.
 */
const yieldForPaint = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const argon2idWebBase = makeArgon2idNoble({ asyncTick: 10 });

const argon2idWeb: Argon2idShape = {
  name: "noble-web",
  derive: async (password, salt, params) => {
    await yieldForPaint();
    return argon2idWebBase.derive(password, salt, params);
  },
};

interface PersistedDevWallet {
  dmk: string;
  envelope: string | null;
  tables: Record<string, Record<string, string>>;
  vaultKeys: {
    organizationId: string;
    keyId: string;
    publicKey: string;
    status: VaultKeyStatus;
    nonce: string;
    sealed: string;
    createdAt: string;
  }[];
  vaultRecovery: {
    publicKey: string;
    salt: string;
    nonce: string;
    sealedPsk: string;
    createdAt: string;
  } | null;
  blobs: Record<string, string>;
}

function readStoredDevWallet(): PersistedDevWallet | null {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedDevWallet>;
    if (typeof parsed.dmk !== "string") return null;
    return {
      dmk: parsed.dmk,
      envelope: typeof parsed.envelope === "string" ? parsed.envelope : null,
      tables: parsed.tables ?? {},
      vaultKeys: parsed.vaultKeys ?? [],
      vaultRecovery: parsed.vaultRecovery ?? null,
      blobs: parsed.blobs ?? {},
    };
  } catch {
    return null;
  }
}

function writeStoredDevWallet(doc: PersistedDevWallet): void {
  if (!globalThis.localStorage) return;
  globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(doc));
}

function loadOrCreateDevDmk(): Uint8Array {
  const existing = readStoredDevWallet();
  if (existing) {
    let bytes: Uint8Array;
    try {
      bytes = base64urlDecode(existing.dmk);
    } catch {
      throw new DmkInvalidatedError("Stored device master key is invalid. Use your recovery code to unlock.");
    }
    if (bytes.length !== DEVICE_MASTER_KEY_LENGTH) {
      throw new DmkInvalidatedError("Stored device master key is invalid. Use your recovery code to unlock.");
    }
    return bytes;
  }
  const fresh = crypto.randomBytes(DEVICE_MASTER_KEY_LENGTH);
  writeStoredDevWallet({
    dmk: base64urlEncode(fresh),
    envelope: null,
    tables: {},
    vaultKeys: [],
    vaultRecovery: null,
    blobs: {},
  });
  return fresh;
}

function serializeBackend(
  backend: ReturnType<typeof makeMemoryWalletBackend>,
  dmk: Uint8Array,
  envelope: string | null,
): PersistedDevWallet {
  const tables: Record<string, Record<string, string>> = {};
  for (const [table, rows] of backend.repo.tables) {
    tables[table] = Object.fromEntries(rows);
  }
  const vaultKeys = [...backend.vaultStore.entries.values()].map((k) => ({
    organizationId: k.organizationId,
    keyId: k.keyId,
    publicKey: k.publicKey,
    status: k.status,
    nonce: base64urlEncode(k.nonce),
    sealed: base64urlEncode(k.sealed),
    createdAt: k.createdAt,
  }));
  const r = backend.vaultStore.getRecoverySync();
  const vaultRecovery = r
    ? {
        publicKey: base64urlEncode(r.publicKey),
        salt: base64urlEncode(r.salt),
        nonce: base64urlEncode(r.nonce),
        sealedPsk: base64urlEncode(r.sealedPsk),
        createdAt: r.createdAt,
      }
    : null;
  const blobs: Record<string, string> = {};
  for (const [name, bytes] of backend.blobs.files) blobs[name] = base64urlEncode(bytes);
  return { dmk: base64urlEncode(dmk), envelope, tables, vaultKeys, vaultRecovery, blobs };
}

function hydrateBackend(dmk: Uint8Array, fromStored: PersistedDevWallet | null) {
  const keys = deriveDeviceKeys(crypto, dmk);
  const backend = makeMemoryWalletBackend({ crypto, vaultKey: keys.keyVault });
  keys.sqlcipher.fill(0);
  keys.keyVault.fill(0);
  let currentEnvelope: string | null = fromStored?.envelope ?? null;

  if (fromStored) {
    for (const [table, rows] of Object.entries(fromStored.tables)) {
      backend.repo.tables.set(table as WalletTable, new Map(Object.entries(rows)));
    }
    const vaultEntries = new Map<string, SealedVaultKey>();
    for (const k of fromStored.vaultKeys) {
      vaultEntries.set(`${k.organizationId}\u0000${k.keyId}`, {
        organizationId: k.organizationId,
        keyId: k.keyId,
        publicKey: k.publicKey,
        status: k.status,
        nonce: base64urlDecode(k.nonce),
        sealed: base64urlDecode(k.sealed),
        createdAt: k.createdAt,
      });
    }
    const rec: SealedRecovery | null = fromStored.vaultRecovery
      ? {
          publicKey: base64urlDecode(fromStored.vaultRecovery.publicKey),
          salt: base64urlDecode(fromStored.vaultRecovery.salt),
          nonce: base64urlDecode(fromStored.vaultRecovery.nonce),
          sealedPsk: base64urlDecode(fromStored.vaultRecovery.sealedPsk),
          createdAt: fromStored.vaultRecovery.createdAt,
        }
      : null;
    backend.vaultStore.replaceAll(vaultEntries, rec);
    for (const [name, b64] of Object.entries(fromStored.blobs)) {
      backend.blobs.files.set(name, base64urlDecode(b64));
    }
  }

  const persist = (envelopeOverride?: string | null) => {
    const nextEnvelope = envelopeOverride !== undefined ? envelopeOverride : currentEnvelope;
    writeStoredDevWallet(serializeBackend(backend, dmk, nextEnvelope));
    currentEnvelope = nextEnvelope;
  };

  const origCommit = backend.repo.commit;
  const repo = {
    ...backend.repo,
    commit: (changes: Parameters<typeof origCommit>[0]) =>
      origCommit(changes).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (changes.length > 0) persist();
          }),
        ),
      ),
  };

  return { backend, repo, persist };
}

async function openDevSession(rawDmk: Uint8Array, argon2: Argon2idShape): Promise<OpenedWalletSession> {
  const dmk = rawDmk.slice();
  const { backend, repo, persist } = hydrateBackend(dmk, readStoredDevWallet());
  const wallet = await PatientWallet.open({ repo, vault: backend.vault, attachments: backend.attachments }, { crypto });

  const pendingRecoveries = new Set<PreparedRecovery>();
  let locked = false;
  const lock = async () => {
    if (locked) return;
    locked = true;
    for (const p of pendingRecoveries) p.wipe();
    pendingRecoveries.clear();
    // Close wallet and repo BEFORE zeroing `dmk` so any in-flight save finishes with the valid DMK.
    await wallet.close();
    backend.repo.close();
    dmk.fill(0);
  };

  return {
    wallet,
    encrypted: false,
    recoveryEnvelopeNeedsRepair: false,
    recoveryActivated: await noteCommittedRecoveryCode(wallet, { crypto }).catch(() => false),
    hasRecoveryCode: async () => {
      const rec = await Effect.runPromise(backend.vault.recovery);
      rec?.psk.fill(0);
      return rec !== null;
    },
    repairRecoveryEnvelope: async () => !locked,
    prepareRecovery: async (): Promise<PendingRecovery> => {
      if (locked) throw new Error("The wallet is locked");
      const dmkSnapshot = dmk.slice();
      let prepared: PreparedRecovery;
      try {
        prepared = await prepareRecoveryCode(dmkSnapshot, { crypto, argon2 });
      } finally {
        dmkSnapshot.fill(0);
      }
      if (locked) {
        prepared.wipe();
        throw new Error("The wallet locked before recovery setup finished");
      }
      pendingRecoveries.add(prepared);
      let settled = false;
      const discard = () => {
        if (settled) return;
        settled = true;
        pendingRecoveries.delete(prepared);
        prepared.wipe();
      };
      return {
        recoveryCode: prepared.recoveryCode,
        createdAt: prepared.createdAt,
        discard,
        commit: async () => {
          if (settled || locked) throw new Error("The wallet locked before recovery setup was confirmed");
          settled = true;
          pendingRecoveries.delete(prepared);
          // Commit vault recovery and envelope together in one atomic localStorage write;
          // if localStorage fails (e.g. quota), commitPreparedRecovery rolls the vault back and throws.
          const encodedEnvelope = base64urlEncode(prepared.envelope);
          await commitPreparedRecovery(backend.vault, prepared, {
            commitEnvelope: async () => {
              persist(encodedEnvelope);
            },
          });
          await wallet.updateMeta(confirmedRecoveryMeta(prepared)).catch(() => undefined);
        },
      };
    },
    exportBackupFile: async () => {
      const { bytes, summary } = await exportBackupToBytes(wallet, { crypto });
      const stamp = summary.createdAt.replace(/[:.]/g, "-");
      const fileName = `glanis-backup-${stamp}.glnsbk`;
      return { uri: `blob:${fileName}`, fileName, bytes, createdAt: summary.createdAt };
    },
    restoreFromBackup: async (source: BackupByteSource, recoveryCode: string) => {
      const freshDmk = crypto.randomBytes(DEVICE_MASTER_KEY_LENGTH);
      const { backend: nextBackend } = hydrateBackend(freshDmk, null);
      try {
        await restoreBackup(source, recoveryCode, nextBackend.stagingTarget, { crypto, argon2 });
        const rec = await Effect.runPromise(nextBackend.vault.recovery);
        const encodedEnvelope = rec ? base64urlEncode(sealDmkEnvelope(crypto, freshDmk, rec, rec.createdAt)) : null;
        rec?.psk.fill(0);
        // Validate replacement session BEFORE committing the atomic snapshot+DMK+envelope write.
        const nextDoc = serializeBackend(nextBackend, freshDmk, encodedEnvelope);
        const testOpen = await PatientWallet.open(
          { repo: nextBackend.repo, vault: nextBackend.vault, attachments: nextBackend.attachments },
          { crypto },
        );
        await testOpen.close();
        writeStoredDevWallet(nextDoc);
        await lock();
        return await openDevSession(freshDmk, argon2);
      } finally {
        freshDmk.fill(0);
      }
    },
    lock,
  };
}

/**
 * Development-only storage for the web build: browsers have no
 * hardware-backed keystore or SQLCipher, so the wallet is NOT encrypted at rest here.
 */
export function createWalletCustody(options: { readonly argon2?: Argon2idShape } = {}): WalletCustody {
  const argon2 = options.argon2 ?? argon2idWeb;
  return {
    encrypted: false,
    status: async () => {
      const stored = readStoredDevWallet();
      return {
        hasWallet: stored !== null,
        hasDmkEnvelope: Boolean(stored?.envelope),
      };
    },
    unlock: async () => {
      const dmk = loadOrCreateDevDmk();
      try {
        return await openDevSession(dmk, argon2);
      } finally {
        dmk.fill(0);
      }
    },
    unlockWithRecoveryCode: async (recoveryCode) => {
      const stored = readStoredDevWallet();
      if (!stored?.envelope) throw new Error("No local recovery envelope found in this browser.");
      const { dmk } = await openDmkEnvelope(base64urlDecode(stored.envelope), recoveryCode, { crypto, argon2 });
      try {
        // Re-read the latest document after Argon2id so concurrent saves in another tab are not overwritten.
        const latest = readStoredDevWallet();
        if (!latest || latest.envelope !== stored.envelope) {
          throw new Error("Wallet recovery state changed while unlocking. Please try again.");
        }
        writeStoredDevWallet({ ...latest, dmk: base64urlEncode(dmk) });
        return await openDevSession(dmk, argon2);
      } finally {
        dmk.fill(0);
      }
    },
    restoreWhileLocked: async (source, recoveryCode) => {
      const freshDmk = crypto.randomBytes(DEVICE_MASTER_KEY_LENGTH);
      const { backend: nextBackend } = hydrateBackend(freshDmk, null);
      try {
        await restoreBackup(source, recoveryCode, nextBackend.stagingTarget, { crypto, argon2 });
        const rec = await Effect.runPromise(nextBackend.vault.recovery);
        const encodedEnvelope = rec ? base64urlEncode(sealDmkEnvelope(crypto, freshDmk, rec, rec.createdAt)) : null;
        rec?.psk.fill(0);
        const nextDoc = serializeBackend(nextBackend, freshDmk, encodedEnvelope);
        const testOpen = await PatientWallet.open(
          { repo: nextBackend.repo, vault: nextBackend.vault, attachments: nextBackend.attachments },
          { crypto },
        );
        await testOpen.close();
        writeStoredDevWallet(nextDoc);
        return await openDevSession(freshDmk, argon2);
      } finally {
        freshDmk.fill(0);
      }
    },
  };
}
