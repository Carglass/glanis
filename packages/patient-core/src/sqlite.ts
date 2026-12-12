import {
  AES_256_GCM,
  type AuditCheckpoint,
  type AuditEvent,
  base64urlDecode,
  base64urlEncode,
  bytesToHex,
  type DeliveryBinding,
  type KeyId,
  type LinkStatement,
  type OrgKeyRotation,
  type PublicKey,
  type RecordVersion,
  type Revocation,
  type Signature,
  type Signed,
  utf8Decode,
  utf8Encode,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import {
  assertWalletChangeIdentity,
  type BindingRow,
  type CheckpointRow,
  type CursorRow,
  compositeKey,
  type GrantRow,
  type HoldingRow,
  type OrgKeyRow,
  type RevocationRow,
  type WalletChange,
  type WalletRow,
} from "./rows";
import { type VaultKeyStatus, type WalletRepoShape, WalletStorageError } from "./services";
import type { Connection, StoredAttachment, StoredRecord, StoredRequest, WalletMeta } from "./state";
import type { SealedRecovery, SealedVaultKey, VaultStore } from "./vault";

/**
 * Minimal async SQLite connection interface implemented by `expo-sqlite` on devices and by
 * `node:sqlite` in tests. Every operation runs on one keyed connection; `withExclusiveTransactionAsync`
 * is never used.
 */
export type SqlParam = string | number | Uint8Array | null;

export interface SqlDriver {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: readonly SqlParam[]): Promise<void>;
  getAll<T extends Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]>;
  close(): Promise<void>;
}

const SCHEMA_VERSION = 2;

/**
 * Keys an SQLCipher database with a raw 256-bit key (`PRAGMA key = "x'<64 hex chars>'"`),
 * skipping SQLCipher's PBKDF2. MUST be called immediately after open
 * and before any schema read or migration.
 */
export async function keySqlCipherDatabase(driver: SqlDriver, sqlcipherKey: Uint8Array): Promise<void> {
  if (sqlcipherKey.length !== AES_256_GCM.keyLength) {
    throw new WalletStorageError({ reason: "corrupt", message: "The SQLCipher key must be 32 bytes" });
  }
  const hex = bytesToHex(sqlcipherKey);
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new WalletStorageError({ reason: "corrupt", message: "Invalid SQLCipher key encoding" });
  }
  await driver.exec(`PRAGMA key = "x'${hex}'"`);
}

/**
 * Verifies the database key is readable (in SQLCipher, reading `user_version` decrypts page 1 and
 * fails immediately on a wrong key) and applies the wallet schema inside a single transaction.
 */
export async function migrateWalletSchema(driver: SqlDriver): Promise<void> {
  const rows = await driver.getAll<{ user_version: number }>("PRAGMA user_version");
  const version = Number(rows[0]?.user_version ?? 0);
  if (version > SCHEMA_VERSION) {
    throw new WalletStorageError({
      reason: "corrupt",
      message: `Wallet database schema version ${version} is newer than supported version ${SCHEMA_VERSION}`,
    });
  }
  await driver.exec("PRAGMA journal_mode = WAL");
  await driver.exec("PRAGMA foreign_keys = ON");
  if (version >= SCHEMA_VERSION) return;

  await driver.exec("BEGIN IMMEDIATE");
  try {
    await driver.exec(`
      CREATE TABLE IF NOT EXISTS vault_keys (
        organization_id TEXT NOT NULL,
        key_id          TEXT NOT NULL,
        public_key      BLOB NOT NULL,
        status          TEXT NOT NULL CHECK (status IN ('pending', 'active', 'retired')),
        nonce           BLOB NOT NULL,
        sealed_seed     BLOB NOT NULL,
        created_at      TEXT NOT NULL,
        PRIMARY KEY (organization_id, key_id)
      );

      CREATE TABLE IF NOT EXISTS vault_recovery (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        public_key BLOB NOT NULL,
        salt       BLOB NOT NULL,
        nonce      BLOB NOT NULL,
        sealed_psk BLOB NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wallet_meta (
        key        TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wallet_connections (
        organization_id     TEXT PRIMARY KEY,
        organization_key    BLOB NOT NULL,
        patient_public_key  BLOB NOT NULL,
        link_statement_body TEXT NOT NULL,
        link_statement_sigs BLOB NOT NULL,
        meta_json           TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wallet_org_keys (
        row_key         TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        key_id          TEXT NOT NULL,
        position        INTEGER NOT NULL,
        status          TEXT NOT NULL,
        public_key      BLOB NOT NULL,
        rotation_body   TEXT,
        rotation_sigs   BLOB
      );

      CREATE TABLE IF NOT EXISTS wallet_cursors (
        organization_id TEXT PRIMARY KEY,
        cursor          INTEGER NOT NULL,
        last_news_seq   INTEGER
      );

      CREATE TABLE IF NOT EXISTS wallet_checkpoints (
        row_key         TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        seq             INTEGER NOT NULL,
        body_json       TEXT NOT NULL,
        sigs            BLOB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wallet_records (
        version_id             TEXT PRIMARY KEY,
        source_organization_id TEXT NOT NULL,
        header_body_json       TEXT NOT NULL,
        header_sigs            BLOB NOT NULL,
        content_json           TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wallet_requests (
        request_id        TEXT PRIMARY KEY,
        request_body_json TEXT NOT NULL,
        request_sigs      BLOB NOT NULL,
        decline_body_json TEXT,
        decline_sigs      BLOB,
        meta_json         TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wallet_grants (
        grant_id        TEXT PRIMARY KEY,
        grant_body_json TEXT NOT NULL,
        grant_sigs      BLOB NOT NULL,
        meta_json       TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wallet_revocations (
        grant_id             TEXT PRIMARY KEY,
        revocation_body_json TEXT NOT NULL,
        revocation_sigs      BLOB NOT NULL,
        applied_at           TEXT
      );

      CREATE TABLE IF NOT EXISTS wallet_bindings (
        binding_key       TEXT PRIMARY KEY,
        source_org        TEXT NOT NULL,
        target_org        TEXT NOT NULL,
        binding_body_json TEXT NOT NULL,
        binding_sigs      BLOB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wallet_audit_events (
        row_key         TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        seq             INTEGER NOT NULL,
        event_json      TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wallet_holdings (
        row_key         TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        version_id      TEXT NOT NULL,
        state           TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wallet_attachments (
        id         TEXT PRIMARY KEY,
        key_bytes  BLOB NOT NULL,
        media_type TEXT NOT NULL,
        size       INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      ALTER TABLE wallet_records ADD COLUMN entered_in_error INTEGER NOT NULL DEFAULT 0;
      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
    await driver.exec("COMMIT");
  } catch (e) {
    await driver.exec("ROLLBACK").catch(() => undefined);
    throw e;
  }
}

// ── Binary BLOB encoding for PQC signatures ────────────────

/**
 * Packs a list of ML-DSA-87 `Signature` objects into raw binary bytes so SQLite stores signatures
 * as `BLOB`s without base64url expansion.
 */
export function packSignatures(signatures: readonly Signature[]): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 2;
  for (const s of signatures) {
    const algBytes = utf8Encode(s.alg);
    const keyIdBytes = utf8Encode(s.keyId);
    const sigBytes = base64urlDecode(s.sig);
    const entry = new Uint8Array(1 + algBytes.length + 2 + keyIdBytes.length + 4 + sigBytes.length);
    const view = new DataView(entry.buffer);
    let off = 0;
    entry[off++] = algBytes.length;
    entry.set(algBytes, off);
    off += algBytes.length;
    view.setUint16(off, keyIdBytes.length);
    off += 2;
    entry.set(keyIdBytes, off);
    off += keyIdBytes.length;
    view.setUint32(off, sigBytes.length);
    off += 4;
    entry.set(sigBytes, off);
    parts.push(entry);
    total += entry.length;
  }
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint16(0, signatures.length);
  let offset = 2;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function unpackSignatures(blob: Uint8Array): Signature[] {
  const bytes = asBytes(blob);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(0);
  let offset = 2;
  const out: Signature[] = [];
  for (let i = 0; i < count; i++) {
    const algLen = bytes[offset++] as number;
    const alg = utf8Decode(bytes.subarray(offset, offset + algLen)) as Signature["alg"];
    offset += algLen;
    const keyIdLen = view.getUint16(offset);
    offset += 2;
    const keyId = utf8Decode(bytes.subarray(offset, offset + keyIdLen)) as KeyId;
    offset += keyIdLen;
    const sigLen = view.getUint32(offset);
    offset += 4;
    const sig = base64urlEncode(bytes.subarray(offset, offset + sigLen));
    offset += sigLen;
    out.push({ alg, keyId, sig });
  }
  return out;
}

function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new WalletStorageError({ reason: "corrupt", message: "Expected BLOB bytes from SQLite" });
}

// ── Single-connection serialized SQLite wallet database ──────────────────

export interface SqliteWalletDatabase {
  readonly repo: WalletRepoShape;
  readonly vaultStore: VaultStore;
  readonly stats: { commits: number; writes: number };
  readonly isClosed: () => boolean;
  /** Runs `PRAGMA cipher_version` for native build verification diagnostics. */
  readonly cipherVersion: () => Promise<string | null>;
  readonly close: () => Promise<void>;
}

export interface OpenSqliteWalletOptions {
  /**
   * Fail closed if `PRAGMA cipher_version` is empty (plain SQLite ignores `PRAGMA key`).
   * Native mobile builds ALWAYS set this to `true` before migrating or writing.
   */
  readonly requireSqlCipher?: boolean;
}

/**
 * Opens and keys a SQLCipher/SQLite database and exposes both `WalletRepo` and `VaultStore` over
 * one serialized connection (no second unkeyed connections).
 */
export async function openSqliteWalletDatabase(
  driver: SqlDriver,
  sqlcipherKey: Uint8Array,
  options: OpenSqliteWalletOptions = {},
): Promise<SqliteWalletDatabase> {
  await keySqlCipherDatabase(driver, sqlcipherKey);
  if (options.requireSqlCipher) {
    const rows = await driver.getAll<Record<string, unknown>>("PRAGMA cipher_version");
    const val = rows[0] ? Object.values(rows[0])[0] : null;
    if (typeof val !== "string" || val.length === 0) {
      throw new WalletStorageError({
        reason: "corrupt",
        message:
          "SQLCipher is not active in this build (PRAGMA cipher_version is empty); refusing to write unencrypted data",
      });
    }
  }
  await migrateWalletSchema(driver);

  let closed = false;
  let closePromise: Promise<void> | null = null;
  let queue: Promise<void> = Promise.resolve();
  const stats = { commits: 0, writes: 0 };

  const closedError = () => new WalletStorageError({ reason: "closed", message: "The wallet database is closed" });

  const serialize = <A>(fn: () => Promise<A>): Promise<A> => {
    const result = queue.then(async () => {
      if (closed) throw closedError();
      return fn();
    });
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const withTransaction = <A>(fn: () => Promise<A>): Promise<A> =>
    serialize(async () => {
      await driver.exec("BEGIN IMMEDIATE");
      try {
        const res = await fn();
        await driver.exec("COMMIT");
        return res;
      } catch (e) {
        await driver.exec("ROLLBACK").catch(() => undefined);
        throw e;
      }
    });

  const applyChange = async (c: WalletChange): Promise<void> => {
    if (c.value === null) {
      await deleteRow(driver, c.table, c.key);
      return;
    }
    await putRow(driver, c.table, c.key, c.value);
  };

  const repo: WalletRepoShape = {
    load: Effect.tryPromise({
      try: () => serialize(() => loadAllRows(driver)),
      catch: (e) =>
        e instanceof WalletStorageError
          ? e
          : new WalletStorageError({
              reason: "io",
              message: `SQLite load failed: ${e instanceof Error ? e.message : e}`,
            }),
    }),
    commit: (changes) =>
      changes.length === 0
        ? Effect.void
        : Effect.tryPromise({
            try: () => {
              // Snapshot each change before queuing so caller mutations while waiting behind
              // another operation cannot alter the validated values written into SQLite.
              const snapshot: WalletChange[] = changes.map((c) => {
                assertWalletChangeIdentity(c);
                return c.value === null
                  ? { table: c.table, key: c.key, value: null }
                  : { table: c.table, key: c.key, value: JSON.parse(JSON.stringify(c.value)) };
              });
              return withTransaction(async () => {
                for (const change of snapshot) {
                  assertWalletChangeIdentity(change);
                  await applyChange(change);
                }
                stats.commits++;
                stats.writes += snapshot.length;
              });
            },
            catch: (e) =>
              e instanceof WalletStorageError
                ? e
                : new WalletStorageError({
                    reason: "io",
                    message: `SQLite commit failed: ${e instanceof Error ? e.message : e}`,
                  }),
          }),
  };

  const vaultStore: VaultStore = {
    listKeys: () =>
      serialize(async () => {
        const rows = await driver.getAll<{
          organization_id: string;
          key_id: string;
          public_key: Uint8Array;
          status: VaultKeyStatus;
          nonce: Uint8Array;
          sealed_seed: Uint8Array;
          created_at: string;
        }>(
          "SELECT organization_id, key_id, public_key, status, nonce, sealed_seed, created_at FROM vault_keys ORDER BY created_at",
        );
        return rows.map(
          (r): SealedVaultKey => ({
            organizationId: r.organization_id,
            keyId: r.key_id,
            publicKey: base64urlEncode(asBytes(r.public_key)),
            status: r.status,
            nonce: asBytes(r.nonce).slice(),
            sealed: asBytes(r.sealed_seed).slice(),
            createdAt: r.created_at,
          }),
        );
      }),
    putKeys: (keys, remove = []) =>
      withTransaction(async () => {
        for (const r of remove) {
          await driver.run("DELETE FROM vault_keys WHERE organization_id = ? AND key_id = ?", [
            r.organizationId,
            r.keyId,
          ]);
        }
        for (const k of keys) {
          await driver.run(
            `INSERT INTO vault_keys (organization_id, key_id, public_key, status, nonce, sealed_seed, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (organization_id, key_id) DO UPDATE SET
               public_key = excluded.public_key,
               status = excluded.status,
               nonce = excluded.nonce,
               sealed_seed = excluded.sealed_seed,
               created_at = excluded.created_at`,
            [k.organizationId, k.keyId, base64urlDecode(k.publicKey), k.status, k.nonce, k.sealed, k.createdAt],
          );
        }
      }),
    getRecovery: () =>
      serialize(async () => {
        const rows = await driver.getAll<{
          public_key: Uint8Array;
          salt: Uint8Array;
          nonce: Uint8Array;
          sealed_psk: Uint8Array;
          created_at: string;
        }>("SELECT public_key, salt, nonce, sealed_psk, created_at FROM vault_recovery WHERE id = 1");
        const r = rows[0];
        if (!r) return null;
        return {
          publicKey: asBytes(r.public_key).slice(),
          salt: asBytes(r.salt).slice(),
          nonce: asBytes(r.nonce).slice(),
          sealedPsk: asBytes(r.sealed_psk).slice(),
          createdAt: r.created_at,
        } satisfies SealedRecovery;
      }),
    putRecovery: (recovery) =>
      withTransaction(async () => {
        if (recovery === null) {
          await driver.run("DELETE FROM vault_recovery WHERE id = 1");
          return;
        }
        await driver.run(
          `INSERT INTO vault_recovery (id, public_key, salt, nonce, sealed_psk, created_at)
           VALUES (1, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET
             public_key = excluded.public_key,
             salt = excluded.salt,
             nonce = excluded.nonce,
             sealed_psk = excluded.sealed_psk,
             created_at = excluded.created_at`,
          [recovery.publicKey, recovery.salt, recovery.nonce, recovery.sealedPsk, recovery.createdAt],
        );
      }),
  };

  return {
    repo,
    vaultStore,
    stats,
    isClosed: () => closed,
    cipherVersion: () =>
      serialize(async () => {
        const rows = await driver.getAll<Record<string, unknown>>("PRAGMA cipher_version");
        const first = rows[0];
        if (!first) return null;
        const val = Object.values(first)[0];
        return typeof val === "string" && val.length > 0 ? val : null;
      }),
    close: () => {
      if (!closePromise) {
        closed = true;
        closePromise = (async () => {
          await queue;
          await driver.close();
        })();
      }
      return closePromise;
    },
  };
}

// ── Row persistence helpers ──────────────────────────────────────────────

async function deleteRow(driver: SqlDriver, table: WalletChange["table"], key: string): Promise<void> {
  switch (table) {
    case "meta":
      await driver.run("DELETE FROM wallet_meta WHERE key = ?", [key]);
      return;
    case "connections":
      await driver.run("DELETE FROM wallet_connections WHERE organization_id = ?", [key]);
      return;
    case "orgKeys":
      await driver.run("DELETE FROM wallet_org_keys WHERE row_key = ?", [key]);
      return;
    case "cursors":
      await driver.run("DELETE FROM wallet_cursors WHERE organization_id = ?", [key]);
      return;
    case "checkpoints":
      await driver.run("DELETE FROM wallet_checkpoints WHERE row_key = ?", [key]);
      return;
    case "records":
      await driver.run("DELETE FROM wallet_records WHERE version_id = ?", [key]);
      return;
    case "requests":
      await driver.run("DELETE FROM wallet_requests WHERE request_id = ?", [key]);
      return;
    case "grants":
      await driver.run("DELETE FROM wallet_grants WHERE grant_id = ?", [key]);
      return;
    case "revocations":
      await driver.run("DELETE FROM wallet_revocations WHERE grant_id = ?", [key]);
      return;
    case "bindings":
      await driver.run("DELETE FROM wallet_bindings WHERE binding_key = ?", [key]);
      return;
    case "auditEvents":
      await driver.run("DELETE FROM wallet_audit_events WHERE row_key = ?", [key]);
      return;
    case "holdings":
      await driver.run("DELETE FROM wallet_holdings WHERE row_key = ?", [key]);
      return;
    case "attachments":
      await driver.run("DELETE FROM wallet_attachments WHERE id = ?", [key]);
      return;
  }
}

async function putRow(driver: SqlDriver, table: WalletChange["table"], key: string, value: unknown): Promise<void> {
  switch (table) {
    case "meta":
      await driver.run(
        "INSERT INTO wallet_meta (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
        [key, JSON.stringify(value)],
      );
      return;
    case "connections": {
      const c = value as Connection;
      const { organizationKey, publicKey, linkStatement, ...rest } = c;
      await driver.run(
        `INSERT INTO wallet_connections (organization_id, organization_key, patient_public_key, link_statement_body, link_statement_sigs, meta_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(organization_id) DO UPDATE SET
           organization_key = excluded.organization_key,
           patient_public_key = excluded.patient_public_key,
           link_statement_body = excluded.link_statement_body,
           link_statement_sigs = excluded.link_statement_sigs,
           meta_json = excluded.meta_json`,
        [
          key,
          base64urlDecode(organizationKey),
          base64urlDecode(publicKey),
          JSON.stringify(linkStatement.body),
          packSignatures(linkStatement.signatures),
          JSON.stringify(rest),
        ],
      );
      return;
    }
    case "orgKeys": {
      const k = value as OrgKeyRow;
      await driver.run(
        `INSERT INTO wallet_org_keys (row_key, organization_id, key_id, position, status, public_key, rotation_body, rotation_sigs)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(row_key) DO UPDATE SET
           position = excluded.position,
           status = excluded.status,
           public_key = excluded.public_key,
           rotation_body = excluded.rotation_body,
           rotation_sigs = excluded.rotation_sigs`,
        [
          key,
          k.organizationId,
          k.keyId,
          k.position,
          k.status,
          base64urlDecode(k.publicKey),
          k.rotation ? JSON.stringify(k.rotation.body) : null,
          k.rotation ? packSignatures(k.rotation.signatures) : null,
        ],
      );
      return;
    }
    case "cursors": {
      const c = value as CursorRow;
      await driver.run(
        `INSERT INTO wallet_cursors (organization_id, cursor, last_news_seq)
         VALUES (?, ?, ?)
         ON CONFLICT(organization_id) DO UPDATE SET cursor = excluded.cursor, last_news_seq = excluded.last_news_seq`,
        [c.organizationId, c.cursor, c.lastNewsSeq],
      );
      return;
    }
    case "checkpoints": {
      const c = value as CheckpointRow;
      await driver.run(
        `INSERT INTO wallet_checkpoints (row_key, organization_id, seq, body_json, sigs)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(row_key) DO UPDATE SET body_json = excluded.body_json, sigs = excluded.sigs`,
        [
          key,
          c.organizationId,
          c.checkpoint.body.seq,
          JSON.stringify(c.checkpoint.body),
          packSignatures(c.checkpoint.signatures),
        ],
      );
      return;
    }
    case "records": {
      const r = value as StoredRecord;
      await driver.run(
        `INSERT INTO wallet_records (version_id, source_organization_id, header_body_json, header_sigs, content_json,entered_in_error)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(version_id) DO UPDATE SET
           source_organization_id = excluded.source_organization_id,
           header_body_json = excluded.header_body_json,
           header_sigs = excluded.header_sigs,
           content_json = excluded.content_json,entered_in_error=excluded.entered_in_error`,
        [
          key,
          r.sourceOrganizationId,
          JSON.stringify(r.version.header.body),
          packSignatures(r.version.header.signatures),
          JSON.stringify(r.version.content),
          r.enteredInError ? 1 : 0,
        ],
      );
      return;
    }
    case "requests": {
      const r = value as StoredRequest;
      const { request, decline, ...meta } = r;
      await driver.run(
        `INSERT INTO wallet_requests (request_id, request_body_json, request_sigs, decline_body_json, decline_sigs, meta_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(request_id) DO UPDATE SET
           request_body_json = excluded.request_body_json,
           request_sigs = excluded.request_sigs,
           decline_body_json = excluded.decline_body_json,
           decline_sigs = excluded.decline_sigs,
           meta_json = excluded.meta_json`,
        [
          key,
          JSON.stringify(request.body),
          packSignatures(request.signatures),
          decline ? JSON.stringify(decline.body) : null,
          decline ? packSignatures(decline.signatures) : null,
          JSON.stringify(meta),
        ],
      );
      return;
    }
    case "grants": {
      const g = value as GrantRow;
      const { grant, ...meta } = g;
      await driver.run(
        `INSERT INTO wallet_grants (grant_id, grant_body_json, grant_sigs, meta_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(grant_id) DO UPDATE SET
           grant_body_json = excluded.grant_body_json,
           grant_sigs = excluded.grant_sigs,
           meta_json = excluded.meta_json`,
        [key, JSON.stringify(grant.body), packSignatures(grant.signatures), JSON.stringify(meta)],
      );
      return;
    }
    case "revocations": {
      const r = value as RevocationRow;
      await driver.run(
        `INSERT INTO wallet_revocations (grant_id, revocation_body_json, revocation_sigs, applied_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(grant_id) DO UPDATE SET
           revocation_body_json = excluded.revocation_body_json,
           revocation_sigs = excluded.revocation_sigs,
           applied_at = excluded.applied_at`,
        [key, JSON.stringify(r.revocation.body), packSignatures(r.revocation.signatures), r.appliedAt],
      );
      return;
    }
    case "bindings": {
      const b = value as BindingRow;
      await driver.run(
        `INSERT INTO wallet_bindings (binding_key, source_org, target_org, binding_body_json, binding_sigs)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(binding_key) DO UPDATE SET
           binding_body_json = excluded.binding_body_json,
           binding_sigs = excluded.binding_sigs`,
        [key, b.source, b.target, JSON.stringify(b.binding.body), packSignatures(b.binding.signatures)],
      );
      return;
    }
    case "auditEvents": {
      const e = value as AuditEvent;
      await driver.run(
        `INSERT INTO wallet_audit_events (row_key, organization_id, seq, event_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(row_key) DO UPDATE SET event_json = excluded.event_json`,
        [key, e.organizationId, e.seq, JSON.stringify(e)],
      );
      return;
    }
    case "holdings": {
      const h = value as HoldingRow;
      await driver.run(
        `INSERT INTO wallet_holdings (row_key, organization_id, version_id, state)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(row_key) DO UPDATE SET state = excluded.state`,
        [key, h.organizationId, h.versionId, h.state],
      );
      return;
    }
    case "attachments": {
      const a = value as StoredAttachment;
      await driver.run(
        `INSERT INTO wallet_attachments (id, key_bytes, media_type, size, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           key_bytes = excluded.key_bytes,
           media_type = excluded.media_type,
           size = excluded.size,
           created_at = excluded.created_at`,
        [a.id, base64urlDecode(a.key), a.mediaType, a.size, a.createdAt],
      );
      return;
    }
  }
}

async function loadAllRows(driver: SqlDriver): Promise<WalletRow[]> {
  const rows: WalletRow[] = [];

  for (const r of await driver.getAll<{ key: string; value_json: string }>("SELECT key, value_json FROM wallet_meta")) {
    rows.push({ table: "meta", key: r.key, value: JSON.parse(r.value_json) as WalletMeta });
  }

  for (const r of await driver.getAll<{
    organization_id: string;
    organization_key: Uint8Array;
    patient_public_key: Uint8Array;
    link_statement_body: string;
    link_statement_sigs: Uint8Array;
    meta_json: string;
  }>(
    "SELECT organization_id, organization_key, patient_public_key, link_statement_body, link_statement_sigs, meta_json FROM wallet_connections",
  )) {
    const meta = JSON.parse(r.meta_json) as Omit<Connection, "organizationKey" | "publicKey" | "linkStatement">;
    const conn: Connection = {
      ...meta,
      organizationKey: base64urlEncode(asBytes(r.organization_key)) as PublicKey,
      publicKey: base64urlEncode(asBytes(r.patient_public_key)) as PublicKey,
      linkStatement: {
        body: JSON.parse(r.link_statement_body) as LinkStatement,
        signatures: unpackSignatures(r.link_statement_sigs),
      },
    };
    rows.push({ table: "connections", key: r.organization_id, value: conn });
  }

  for (const r of await driver.getAll<{
    row_key: string;
    organization_id: string;
    key_id: string;
    position: number;
    status: OrgKeyRow["status"];
    public_key: Uint8Array;
    rotation_body: string | null;
    rotation_sigs: Uint8Array | null;
  }>(
    "SELECT row_key, organization_id, key_id, position, status, public_key, rotation_body, rotation_sigs FROM wallet_org_keys",
  )) {
    const value: OrgKeyRow = {
      organizationId: r.organization_id,
      keyId: r.key_id as KeyId,
      position: Number(r.position),
      status: r.status,
      publicKey: base64urlEncode(asBytes(r.public_key)) as PublicKey,
      rotation:
        r.rotation_body && r.rotation_sigs
          ? ({
              body: JSON.parse(r.rotation_body) as OrgKeyRotation,
              signatures: unpackSignatures(r.rotation_sigs),
            } satisfies Signed<OrgKeyRotation>)
          : null,
    };
    rows.push({ table: "orgKeys", key: r.row_key, value });
  }

  for (const r of await driver.getAll<{ organization_id: string; cursor: number; last_news_seq: number | null }>(
    "SELECT organization_id, cursor, last_news_seq FROM wallet_cursors",
  )) {
    rows.push({
      table: "cursors",
      key: r.organization_id,
      value: {
        organizationId: r.organization_id,
        cursor: Number(r.cursor),
        lastNewsSeq: r.last_news_seq === null ? null : Number(r.last_news_seq),
      } satisfies CursorRow,
    });
  }

  for (const r of await driver.getAll<{
    row_key: string;
    organization_id: string;
    body_json: string;
    sigs: Uint8Array;
  }>("SELECT row_key, organization_id, body_json, sigs FROM wallet_checkpoints")) {
    rows.push({
      table: "checkpoints",
      key: r.row_key,
      value: {
        organizationId: r.organization_id,
        checkpoint: {
          body: JSON.parse(r.body_json) as AuditCheckpoint,
          signatures: unpackSignatures(r.sigs),
        },
      } satisfies CheckpointRow,
    });
  }

  for (const r of await driver.getAll<{
    version_id: string;
    source_organization_id: string;
    header_body_json: string;
    header_sigs: Uint8Array;
    content_json: string;
    entered_in_error: number;
  }>(
    "SELECT version_id, source_organization_id, header_body_json, header_sigs, content_json,entered_in_error FROM wallet_records",
  )) {
    const version: RecordVersion = {
      header: {
        body: JSON.parse(r.header_body_json) as RecordVersion["header"]["body"],
        signatures: unpackSignatures(r.header_sigs),
      },
      content: JSON.parse(r.content_json) as RecordVersion["content"],
    };
    rows.push({
      table: "records",
      key: r.version_id,
      value: {
        version,
        ...(r.entered_in_error ? { enteredInError: true } : {}),
        sourceOrganizationId: r.source_organization_id as StoredRecord["sourceOrganizationId"],
      },
    });
  }

  for (const r of await driver.getAll<{
    request_id: string;
    request_body_json: string;
    request_sigs: Uint8Array;
    decline_body_json: string | null;
    decline_sigs: Uint8Array | null;
    meta_json: string;
  }>(
    "SELECT request_id, request_body_json, request_sigs, decline_body_json, decline_sigs, meta_json FROM wallet_requests",
  )) {
    const meta = JSON.parse(r.meta_json) as Omit<StoredRequest, "request" | "decline">;
    const value: StoredRequest = {
      ...meta,
      request: {
        body: JSON.parse(r.request_body_json) as StoredRequest["request"]["body"],
        signatures: unpackSignatures(r.request_sigs),
      },
      decline:
        r.decline_body_json && r.decline_sigs
          ? {
              body: JSON.parse(r.decline_body_json) as NonNullable<StoredRequest["decline"]>["body"],
              signatures: unpackSignatures(r.decline_sigs),
            }
          : null,
    };
    rows.push({ table: "requests", key: r.request_id, value });
  }

  for (const r of await driver.getAll<{
    grant_id: string;
    grant_body_json: string;
    grant_sigs: Uint8Array;
    meta_json: string;
  }>("SELECT grant_id, grant_body_json, grant_sigs, meta_json FROM wallet_grants")) {
    const meta = JSON.parse(r.meta_json) as Omit<GrantRow, "grant">;
    const value: GrantRow = {
      ...meta,
      grant: {
        body: JSON.parse(r.grant_body_json) as GrantRow["grant"]["body"],
        signatures: unpackSignatures(r.grant_sigs),
      },
    };
    rows.push({ table: "grants", key: r.grant_id, value });
  }

  for (const r of await driver.getAll<{
    grant_id: string;
    revocation_body_json: string;
    revocation_sigs: Uint8Array;
    applied_at: string | null;
  }>("SELECT grant_id, revocation_body_json, revocation_sigs, applied_at FROM wallet_revocations")) {
    rows.push({
      table: "revocations",
      key: r.grant_id,
      value: {
        grantId: r.grant_id,
        revocation: {
          body: JSON.parse(r.revocation_body_json) as Revocation,
          signatures: unpackSignatures(r.revocation_sigs),
        },
        appliedAt: r.applied_at,
      } satisfies RevocationRow,
    });
  }

  for (const r of await driver.getAll<{
    binding_key: string;
    source_org: string;
    target_org: string;
    binding_body_json: string;
    binding_sigs: Uint8Array;
  }>("SELECT binding_key, source_org, target_org, binding_body_json, binding_sigs FROM wallet_bindings")) {
    rows.push({
      table: "bindings",
      key: r.binding_key,
      value: {
        source: r.source_org,
        target: r.target_org,
        binding: {
          body: JSON.parse(r.binding_body_json) as DeliveryBinding,
          signatures: unpackSignatures(r.binding_sigs),
        },
      } satisfies BindingRow,
    });
  }

  for (const r of await driver.getAll<{ row_key: string; event_json: string }>(
    "SELECT row_key, event_json FROM wallet_audit_events",
  )) {
    rows.push({ table: "auditEvents", key: r.row_key, value: JSON.parse(r.event_json) as AuditEvent });
  }

  for (const r of await driver.getAll<{ organization_id: string; version_id: string; state: HoldingRow["state"] }>(
    "SELECT organization_id, version_id, state FROM wallet_holdings",
  )) {
    rows.push({
      table: "holdings",
      key: compositeKey(r.organization_id, r.version_id),
      value: { organizationId: r.organization_id, versionId: r.version_id, state: r.state } satisfies HoldingRow,
    });
  }

  for (const r of await driver.getAll<{
    id: string;
    key_bytes: Uint8Array;
    media_type: string;
    size: number;
    created_at: string;
  }>("SELECT id, key_bytes, media_type, size, created_at FROM wallet_attachments")) {
    rows.push({
      table: "attachments",
      key: r.id,
      value: {
        id: r.id,
        key: base64urlEncode(asBytes(r.key_bytes)),
        mediaType: r.media_type,
        size: Number(r.size),
        createdAt: r.created_at,
      } satisfies StoredAttachment,
    });
  }

  return rows;
}
