import { type CryptoShape, makeCryptoNoble } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { type BlobStore, makeAttachmentStore, memoryBlobStore } from "./attachments";
import type { WalletRow, WalletTable } from "./rows";
import {
  AttachmentStore,
  type AttachmentStoreShape,
  KeyVault,
  type KeyVaultShape,
  WalletRepo,
  type WalletRepoShape,
  WalletStorageError,
} from "./services";
import { makeKeyVault, memoryVaultStore, type VaultStore } from "./vault";

/** An in-memory `WalletRepo` that counts commits and row writes, so tests can prove idle syncs write nothing. */
export interface MemoryWalletRepo extends WalletRepoShape {
  readonly stats: { commits: number; writes: number };
  /** Rows as stored (JSON text), by table and key. */
  readonly tables: Map<WalletTable, Map<string, string>>;
  close(): void;
}

export function makeMemoryWalletRepo(): MemoryWalletRepo {
  const tables = new Map<WalletTable, Map<string, string>>();
  const stats = { commits: 0, writes: 0 };
  let closed = false;
  const closedError = () => new WalletStorageError({ reason: "closed", message: "The wallet is locked" });
  return {
    stats,
    tables,
    close: () => {
      closed = true;
    },
    load: Effect.suspend(() => {
      if (closed) return Effect.fail(closedError());
      const rows: WalletRow[] = [];
      for (const [table, rowsOfTable] of tables) {
        for (const [key, json] of rowsOfTable) rows.push({ table, key, value: JSON.parse(json) });
      }
      return Effect.succeed(rows);
    }),
    commit: (changes) =>
      Effect.suspend(() => {
        if (changes.length === 0) return Effect.void;
        if (closed) return Effect.fail(closedError());
        // Serialized first, so a value that cannot be stored fails the whole commit and changes nothing.
        const serialized = changes.map((c) => ({ ...c, json: c.value === null ? null : JSON.stringify(c.value) }));
        stats.commits++;
        for (const c of serialized) {
          stats.writes++;
          let t = tables.get(c.table);
          if (!t) {
            t = new Map();
            tables.set(c.table, t);
          }
          if (c.json === null) t.delete(c.key);
          else t.set(c.key, c.json);
        }
        return Effect.void;
      }),
  };
}

/** Everything one in-memory wallet keeps, exposed for tests (and for the web development build). */
export interface MemoryWalletBackend {
  readonly repo: MemoryWalletRepo;
  readonly vault: KeyVaultShape;
  readonly vaultStore: VaultStore;
  readonly attachments: AttachmentStoreShape;
  readonly blobs: BlobStore;
}

export function makeMemoryWalletBackend(
  options: { crypto?: CryptoShape; vaultKey?: Uint8Array; now?: () => Date } = {},
): MemoryWalletBackend {
  const crypto = options.crypto ?? makeCryptoNoble();
  const vaultStore = memoryVaultStore();
  const blobs = memoryBlobStore();
  return {
    repo: makeMemoryWalletRepo(),
    vault: makeKeyVault(vaultStore, options.vaultKey ?? crypto.randomBytes(32), crypto, options.now),
    vaultStore,
    attachments: makeAttachmentStore(blobs, crypto),
    blobs,
  };
}

export const MemoryWalletRepo: Layer.Layer<WalletRepo> = Layer.sync(WalletRepo, makeMemoryWalletRepo);
export const MemoryKeyVault: Layer.Layer<KeyVault> = Layer.sync(KeyVault, () =>
  makeKeyVault(memoryVaultStore(), makeCryptoNoble().randomBytes(32), makeCryptoNoble()),
);
export const MemoryAttachmentStore: Layer.Layer<AttachmentStore> = Layer.sync(AttachmentStore, () =>
  makeAttachmentStore(memoryBlobStore(), makeCryptoNoble()),
);
/** The three wallet services in memory: fast tests with no native modules. */
export const MemoryWalletLayer = Layer.mergeAll(MemoryWalletRepo, MemoryKeyVault, MemoryAttachmentStore);
