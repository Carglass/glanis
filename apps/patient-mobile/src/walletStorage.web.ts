import {
  type Argon2idShape,
  argon2idNoble,
  base64urlDecode,
  base64urlEncode,
  DEVICE_MASTER_KEY_LENGTH,
  deriveDeviceKeys,
  makeCryptoNoble,
} from "@glanis/domain";
import {
  commitPreparedRecovery,
  exportBackupToBytes,
  makeMemoryWalletBackend,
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
import type { BackupByteSource, OpenedWalletSession, PendingRecovery, WalletCustody } from "./walletCustody";

const STORAGE_KEY = "glanis.wallet.dev.v2";
const DMK_KEY = "glanis.wallet.dev.dmk.v2";
const ENVELOPE_KEY = "glanis.wallet.dev.envelope.v2";

const crypto = makeCryptoNoble();

interface PersistedDevWallet {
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

function loadOrCreateDevDmk(): Uint8Array {
  try {
    const raw = globalThis.localStorage?.getItem(DMK_KEY);
    if (raw) {
      const bytes = base64urlDecode(raw);
      if (bytes.length === DEVICE_MASTER_KEY_LENGTH) return bytes;
    }
  } catch {
    // Ignore storage errors in dev web mode.
  }
  const fresh = crypto.randomBytes(DEVICE_MASTER_KEY_LENGTH);
  try {
    globalThis.localStorage?.setItem(DMK_KEY, base64urlEncode(fresh));
  } catch {}
  return fresh;
}

function hydrateBackend(dmk: Uint8Array) {
  const keys = deriveDeviceKeys(crypto, dmk);
  const backend = makeMemoryWalletBackend({ crypto, vaultKey: keys.keyVault });
  keys.sqlcipher.fill(0);
  keys.keyVault.fill(0);

  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as PersistedDevWallet;
      for (const [table, rows] of Object.entries(parsed.tables ?? {})) {
        backend.repo.tables.set(table as WalletTable, new Map(Object.entries(rows)));
      }
      const vaultEntries = new Map<string, SealedVaultKey>();
      for (const k of parsed.vaultKeys ?? []) {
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
      const rec: SealedRecovery | null = parsed.vaultRecovery
        ? {
            publicKey: base64urlDecode(parsed.vaultRecovery.publicKey),
            salt: base64urlDecode(parsed.vaultRecovery.salt),
            nonce: base64urlDecode(parsed.vaultRecovery.nonce),
            sealedPsk: base64urlDecode(parsed.vaultRecovery.sealedPsk),
            createdAt: parsed.vaultRecovery.createdAt,
          }
        : null;
      backend.vaultStore.replaceAll(vaultEntries, rec);
      for (const [name, b64] of Object.entries(parsed.blobs ?? {})) {
        backend.blobs.files.set(name, base64urlDecode(b64));
      }
    }
  } catch {
    // Corrupt dev storage starts clean.
  }

  const persist = () => {
    try {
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
      const doc: PersistedDevWallet = { tables, vaultKeys, vaultRecovery, blobs };
      globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(doc));
    } catch {}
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
  const { backend, repo, persist } = hydrateBackend(dmk);
  const wallet = await PatientWallet.open({ repo, vault: backend.vault, attachments: backend.attachments }, { crypto });

  const pendingRecoveries = new Set<PreparedRecovery>();
  let locked = false;
  const lock = async () => {
    if (locked) return;
    locked = true;
    for (const p of pendingRecoveries) p.wipe();
    pendingRecoveries.clear();
    dmk.fill(0);
    await wallet.close();
    backend.repo.close();
  };

  return {
    wallet,
    encrypted: false,
    hasRecoveryCode: async () => (await Effect.runPromise(backend.vault.recovery)) !== null,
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
          const hadPrevious = (await Effect.runPromise(backend.vault.recovery)) !== null;
          await commitPreparedRecovery(backend.vault, prepared);
          if (hadPrevious) await wallet.updateMeta({ recoveryCodeChangedAt: prepared.createdAt });
          persist();
          try {
            globalThis.localStorage?.setItem(ENVELOPE_KEY, base64urlEncode(prepared.envelope));
          } catch {}
        },
      };
    },
    exportBackupFile: async () => {
      const { bytes, summary } = await exportBackupToBytes(wallet, { crypto });
      persist();
      const stamp = summary.createdAt.replace(/[:.]/g, "-");
      const fileName = `glanis-backup-${stamp}.glnsbk`;
      return { uri: `blob:${fileName}`, fileName, bytes, createdAt: summary.createdAt };
    },
    restoreFromBackup: async (source: BackupByteSource, recoveryCode: string) => {
      const nextDmk = dmk.slice();
      try {
        await restoreBackup(source, recoveryCode, backend.stagingTarget, { crypto, argon2 });
        persist();
        const rec = await Effect.runPromise(backend.vault.recovery);
        if (rec) {
          try {
            globalThis.localStorage?.setItem(ENVELOPE_KEY, base64urlEncode(sealDmkEnvelope(crypto, nextDmk, rec)));
          } catch {}
        }
        await lock();
        return await openDevSession(nextDmk, argon2);
      } finally {
        nextDmk.fill(0);
      }
    },
    lock,
  };
}

/**
 * Development-only storage for the web build (ADR-0008 §6, ADR-0010 §2): browsers have no
 * hardware-backed keystore or SQLCipher, so the wallet is NOT encrypted at rest here.
 */
export function createWalletCustody(options: { readonly argon2?: Argon2idShape } = {}): WalletCustody {
  const argon2 = options.argon2 ?? argon2idNoble;
  return {
    encrypted: false,
    status: async () => ({
      hasWallet: Boolean(globalThis.localStorage?.getItem(STORAGE_KEY)),
      hasDmkEnvelope: Boolean(globalThis.localStorage?.getItem(ENVELOPE_KEY)),
    }),
    unlock: async () => {
      const dmk = loadOrCreateDevDmk();
      try {
        return await openDevSession(dmk, argon2);
      } finally {
        dmk.fill(0);
      }
    },
    unlockWithRecoveryCode: async (recoveryCode) => {
      const raw = globalThis.localStorage?.getItem(ENVELOPE_KEY);
      if (!raw) throw new Error("No local recovery envelope found in this browser.");
      const { dmk } = await openDmkEnvelope(base64urlDecode(raw), recoveryCode, { crypto, argon2 });
      try {
        globalThis.localStorage?.setItem(DMK_KEY, base64urlEncode(dmk));
        return await openDevSession(dmk, argon2);
      } finally {
        dmk.fill(0);
      }
    },
    restoreWhileLocked: async (source, recoveryCode) => {
      const freshDmk = crypto.randomBytes(DEVICE_MASTER_KEY_LENGTH);
      const { backend, persist } = hydrateBackend(freshDmk);
      try {
        await restoreBackup(source, recoveryCode, backend.stagingTarget, { crypto, argon2 });
        persist();
        globalThis.localStorage?.setItem(DMK_KEY, base64urlEncode(freshDmk));
        const rec = await Effect.runPromise(backend.vault.recovery);
        if (rec) {
          globalThis.localStorage?.setItem(ENVELOPE_KEY, base64urlEncode(sealDmkEnvelope(crypto, freshDmk, rec)));
        }
        return await openDevSession(freshDmk, argon2);
      } finally {
        freshDmk.fill(0);
      }
    },
  };
}
