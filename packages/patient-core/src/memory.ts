import { type CryptoShape, makeCryptoNoble } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { makeAttachmentStore, memoryBlobStore } from "./attachments";
import type { StagedWalletArea, StagedWalletTarget } from "./backup";
import { assertWalletChangeIdentity, type WalletRow, type WalletTable } from "./rows";
import {
  AttachmentStore,
  type AttachmentStoreShape,
  KeyVault,
  type KeyVaultShape,
  WalletRepo,
  type WalletRepoShape,
  WalletStorageError,
} from "./services";
import { makeKeyVault, memoryVaultStore } from "./vault";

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
        // Validate identities and serialize first, so an invalid change fails the whole commit and changes nothing.
        let serialized: { table: WalletTable; key: string; json: string | null }[];
        try {
          serialized = changes.map((c) => {
            assertWalletChangeIdentity(c);
            return { table: c.table, key: c.key, json: c.value === null ? null : JSON.stringify(c.value) };
          });
        } catch (e) {
          return Effect.fail(
            new WalletStorageError({
              reason: "io",
              message: `Memory commit failed: ${e instanceof Error ? e.message : e}`,
            }),
          );
        }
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
  readonly vaultStore: ReturnType<typeof memoryVaultStore>;
  readonly attachments: AttachmentStoreShape;
  readonly blobs: ReturnType<typeof memoryBlobStore>;
  readonly vaultKey: Uint8Array;
  readonly stagingTarget: StagedWalletTarget;
}

export function makeMemoryWalletBackend(
  options: { crypto?: CryptoShape | undefined; vaultKey?: Uint8Array; now?: () => Date } = {},
): MemoryWalletBackend {
  const crypto = options.crypto ?? makeCryptoNoble();
  const vaultKey = (options.vaultKey ?? crypto.randomBytes(32)).slice();
  const repo = makeMemoryWalletRepo();
  const vaultStore = memoryVaultStore();
  const blobs = memoryBlobStore();
  const vault = makeKeyVault(vaultStore, vaultKey, crypto, options.now);
  const attachments = makeAttachmentStore(blobs, crypto);
  const stagingTarget: StagedWalletTarget = {
    begin: async (): Promise<StagedWalletArea> => {
      const stagedRepo = makeMemoryWalletRepo();
      const stagedVaultStore = memoryVaultStore();
      const stagedBlobs = memoryBlobStore();
      const stagedVault = makeKeyVault(stagedVaultStore, vaultKey, crypto, options.now);
      const stagedAttachments = makeAttachmentStore(stagedBlobs, crypto);
      return {
        services: { repo: stagedRepo, vault: stagedVault, attachments: stagedAttachments },
        promote: async () => {
          repo.tables.clear();
          for (const [table, rows] of stagedRepo.tables) repo.tables.set(table, new Map(rows));
          vaultStore.replaceAll(stagedVaultStore.entries, stagedVaultStore.getRecoverySync());
          blobs.files.clear();
          for (const [name, bytes] of stagedBlobs.files) blobs.files.set(name, bytes.slice());
        },
        discard: async () => {
          stagedRepo.tables.clear();
          stagedVaultStore.replaceAll(new Map(), null);
          stagedBlobs.files.clear();
        },
      };
    },
  };
  return {
    repo,
    vault,
    vaultStore,
    attachments,
    blobs,
    vaultKey,
    stagingTarget,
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
