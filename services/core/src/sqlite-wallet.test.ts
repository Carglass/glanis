import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type Argon2idShape,
  bytesEqual,
  bytesToHex,
  deriveDeviceKeys,
  type LinkStatement,
  makeCryptoNoble,
  OrganizationId,
  type Signed,
  Subject,
  sign,
  utf8Encode,
} from "@glanis/domain";
import {
  exportBackupToBytes,
  makeAttachmentStore,
  makeKeyVault,
  memoryBlobStore,
  openSqliteWalletDatabase,
  PatientWallet,
  packSignatures,
  restoreBackup,
  type SqlDriver,
  type SqlParam,
  type StagedWalletTarget,
  setupRecoveryCode,
  unpackSignatures,
} from "@glanis/patient-core";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vitest";

const crypto = makeCryptoNoble();
const fastArgon2: Argon2idShape = {
  name: "test-fast",
  derive: async (password, salt, params) => crypto.hkdf(password, salt, utf8Encode("sqlite-test-kdf"), params.length),
};

function makeNodeSqliteDriver(path: string, log: string[] = []): { driver: SqlDriver; raw: DatabaseSync } {
  const raw = new DatabaseSync(path);
  const driver: SqlDriver = {
    exec: async (sql) => {
      log.push(sql.trim());
      raw.exec(sql);
    },
    run: async (sql, params = []) => {
      log.push(sql.trim());
      raw.prepare(sql).run(...(params as (string | number | Uint8Array | null)[]));
    },
    getAll: async <T extends Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []) => {
      log.push(sql.trim());
      return raw.prepare(sql).all(...(params as (string | number | Uint8Array | null)[])) as unknown as T[];
    },
    close: async () => {
      raw.close();
    },
  };
  return { driver, raw };
}

describe("SQLCipher / SQLite wallet adapter", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const tempDb = (name = "wallet.db") => {
    const dir = mkdtempSync(join(tmpdir(), "glanis-sqlite-"));
    tempDirs.push(dir);
    return join(dir, name);
  };

  it("upgrades v1 wallet rows without marking existing records in error", async () => {
    const { driver, raw } = makeNodeSqliteDriver(tempDb());
    raw.exec(`CREATE TABLE wallet_records(version_id TEXT PRIMARY KEY,source_organization_id TEXT,header_body_json TEXT,header_sigs BLOB,content_json TEXT);
 INSERT INTO wallet_records VALUES('v1','clinic','{}',X'00','{}');
 PRAGMA user_version=1;`);
    const db = await openSqliteWalletDatabase(driver, deriveDeviceKeys(crypto, crypto.randomBytes(32)).sqlcipher);
    try {
      expect(raw.prepare("SELECT version_id,entered_in_error FROM wallet_records").all()).toEqual([
        { version_id: "v1", entered_in_error: 0 },
      ]);
    } finally {
      await db.close();
    }
  });

  it("keys SQLCipher with PRAGMA key BEFORE any schema read or migration and stores PQC keys/sigs as BLOBs", async () => {
    const dbPath = tempDb();
    const dmk = crypto.randomBytes(32);
    const keys = deriveDeviceKeys(crypto, dmk);
    const log: string[] = [];
    const { driver, raw } = makeNodeSqliteDriver(dbPath, log);

    const db = await openSqliteWalletDatabase(driver, keys.sqlcipher);
    // PRAGMA key = "x'<64 hex chars>'" MUST be the very first statement executed on open.
    expect(log[0]).toBe(`PRAGMA key = "x'${bytesToHex(keys.sqlcipher)}'"`);
    expect(log[1]).toBe("PRAGMA user_version");

    const vault = makeKeyVault(db.vaultStore, keys.keyVault, crypto);
    const blobs = memoryBlobStore();
    const attachments = makeAttachmentStore(blobs, crypto);
    const orgId = OrganizationId.make("org-harbor");
    const orgPair = crypto.generateSigningKeyPair();
    const patientKey = await Effect.runPromise(vault.generate(orgId, "active"));
    const subject = Subject.make("subj-sql-1");
    const linkStatement: Signed<LinkStatement> = sign(
      crypto,
      {
        type: "link-statement",
        organizationId: orgId,
        subject,
        patientKey: patientKey.publicKey,
        issuedAt: "2026-12-06T10:00:00.000Z",
      },
      orgPair.seed,
    );

    await Effect.runPromise(
      db.repo.commit([
        {
          table: "connections",
          key: orgId,
          value: {
            organizationId: orgId,
            organizationName: "Harbor Clinic",
            organizationKey: orgPair.publicKey,
            nodeUrl: "https://harbor.test",
            nodeId: "node-1",
            subject,
            keyId: patientKey.keyId,
            publicKey: patientKey.publicKey,
            linkGeneration: 1,
            linkStatement,
            deviceToken: "tok-sql",
            status: "active",
            lastSyncedAt: "2026-12-06T10:05:00.000Z",
            discovery: { include: [], exclude: [] },
            manifest: null,
          },
        },
      ]),
    );

    const wallet = await PatientWallet.open({ repo: db.repo, vault, attachments }, { crypto });
    const att = await wallet.addAttachment(utf8Encode("SQLite binary attachment"), "text/plain");
    const setup = await setupRecoveryCode(vault, dmk, { crypto, argon2: fastArgon2 });

    // Prove raw binary storage (`typeof(col) = 'blob'`) and exact FIPS byte sizes in SQLite!
    const vaultTypes = raw
      .prepare(
        "SELECT typeof(public_key) AS pk_t, length(public_key) AS pk_len, typeof(nonce) AS n_t, length(nonce) AS n_len, typeof(sealed_seed) AS s_t FROM vault_keys",
      )
      .all() as { pk_t: string; pk_len: number; n_t: string; n_len: number; s_t: string }[];
    expect(vaultTypes).toEqual([{ pk_t: "blob", pk_len: 2592, n_t: "blob", n_len: 12, s_t: "blob" }]);

    const recoveryTypes = raw
      .prepare(
        "SELECT typeof(public_key) AS pk_t, length(public_key) AS pk_len, typeof(salt) AS salt_t, length(salt) AS salt_len, typeof(sealed_psk) AS psk_t FROM vault_recovery",
      )
      .all() as { pk_t: string; pk_len: number; salt_t: string; salt_len: number; psk_t: string }[];
    expect(recoveryTypes).toEqual([{ pk_t: "blob", pk_len: 1568, salt_t: "blob", salt_len: 16, psk_t: "blob" }]);

    const connTypes = raw
      .prepare(
        "SELECT typeof(organization_key) AS ok_t, length(organization_key) AS ok_len, typeof(link_statement_sigs) AS sig_t FROM wallet_connections",
      )
      .all() as { ok_t: string; ok_len: number; sig_t: string }[];
    expect(connTypes).toEqual([{ ok_t: "blob", ok_len: 2592, sig_t: "blob" }]);

    const attTypes = raw
      .prepare("SELECT typeof(key_bytes) AS k_t, length(key_bytes) AS k_len FROM wallet_attachments")
      .all() as { k_t: string; k_len: number }[];
    expect(attTypes).toEqual([{ k_t: "blob", k_len: 32 }]);

    // Empty commit writes nothing (zero SQLite transactions and zero SQL statements sent).
    const beforeCommits = db.stats.commits;
    const beforeSqlCount = log.length;
    await Effect.runPromise(db.repo.commit([]));
    expect(db.stats.commits).toBe(beforeCommits);
    expect(log.length).toBe(beforeSqlCount);

    // Close DB: further access fails closed with reason: "closed".
    await db.close();
    expect(db.isClosed()).toBe(true);
    await expect(Effect.runPromise(db.repo.load)).rejects.toMatchObject({ reason: "closed" });

    // Reopen from disk: idempotent migration + lossless round-trip of all keys, signatures, attachments & recovery.
    const reopenLog: string[] = [];
    const { driver: driver2 } = makeNodeSqliteDriver(dbPath, reopenLog);
    const db2 = await openSqliteWalletDatabase(driver2, keys.sqlcipher);
    expect(reopenLog[0]).toBe(`PRAGMA key = "x'${bytesToHex(keys.sqlcipher)}'"`);
    expect(reopenLog.some((s) => s.includes("CREATE TABLE"))).toBe(false);

    const vault2 = makeKeyVault(db2.vaultStore, keys.keyVault, crypto);
    const wallet2 = await PatientWallet.open({ repo: db2.repo, vault: vault2, attachments }, { crypto });
    expect(wallet2.connections()[0]?.linkStatement).toEqual(linkStatement);
    expect(bytesEqual(await wallet2.attachment(att.id), utf8Encode("SQLite binary attachment"))).toBe(true);
    expect(await Effect.runPromise(vault2.recovery)).not.toBeNull();

    // Full backup export from SQLite DB -> staged restore into a fresh SQLite DB under a new DMK.
    const { bytes: backupBytes } = await exportBackupToBytes(wallet2, { crypto });
    await db2.close();

    const destPath = tempDb("restored.db");
    const newDmk = crypto.randomBytes(32);
    const newKeys = deriveDeviceKeys(crypto, newDmk);
    const destBlobs = memoryBlobStore();
    let promotedDb: Awaited<ReturnType<typeof openSqliteWalletDatabase>> | undefined;
    const stagingTarget: StagedWalletTarget = {
      begin: async () => {
        const stagingPath = `${destPath}.staging`;
        const { driver: sDriver } = makeNodeSqliteDriver(stagingPath);
        const sDb = await openSqliteWalletDatabase(sDriver, newKeys.sqlcipher);
        const sVault = makeKeyVault(sDb.vaultStore, newKeys.keyVault, crypto);
        const sBlobs = memoryBlobStore();
        const sAtt = makeAttachmentStore(sBlobs, crypto);
        return {
          services: { repo: sDb.repo, vault: sVault, attachments: sAtt },
          promote: async () => {
            promotedDb = sDb;
            for (const [k, v] of sBlobs.files) destBlobs.files.set(k, v);
          },
          discard: async () => {
            await sDb.close();
            rmSync(stagingPath, { force: true });
          },
        };
      },
    };
    await restoreBackup(backupBytes, setup.recoveryCode, stagingTarget, { crypto, argon2: fastArgon2 });
    expect(promotedDb).toBeDefined();
    const restoredVault = makeKeyVault(
      (promotedDb as NonNullable<typeof promotedDb>).vaultStore,
      newKeys.keyVault,
      crypto,
    );
    const restoredWallet = await PatientWallet.open(
      {
        repo: (promotedDb as NonNullable<typeof promotedDb>).repo,
        vault: restoredVault,
        attachments: makeAttachmentStore(destBlobs, crypto),
      },
      { crypto },
    );
    expect(restoredWallet.connections()[0]?.status).toBe("relink-required");
    expect(bytesEqual(await restoredWallet.attachment(att.id), utf8Encode("SQLite binary attachment"))).toBe(true);
    await (promotedDb as NonNullable<typeof promotedDb>).close();
  });

  it("rolls back the whole SQLite transaction when a statement fails mid-commit", async () => {
    const dbPath = tempDb();
    const keys = deriveDeviceKeys(crypto, crypto.randomBytes(32));
    const { driver } = makeNodeSqliteDriver(dbPath);
    const db = await openSqliteWalletDatabase(driver, keys.sqlcipher);

    await Effect.runPromise(
      db.repo.commit([
        { table: "meta", key: "wallet", value: { recoveryCodeChangedAt: null, lastBackupAt: "t0", restoredAt: null } },
      ]),
    );

    // Second change has invalid base64url key_bytes (throws inside transaction): first change MUST roll back.
    await expect(
      Effect.runPromise(
        db.repo.commit([
          {
            table: "meta",
            key: "wallet",
            value: { recoveryCodeChangedAt: null, lastBackupAt: "t1", restoredAt: null },
          },
          {
            table: "attachments",
            key: "bad",
            value: { id: "bad", key: "not-valid-base64url!!!", mediaType: "text/plain", size: 1, createdAt: "t1" },
          },
        ]),
      ),
    ).rejects.toBeDefined();

    const rows = await Effect.runPromise(db.repo.load);
    expect(rows.find((r) => r.table === "meta")?.value).toMatchObject({ lastBackupAt: "t0" });
    await db.close();
  });

  it("round-trips ML-DSA-87 signatures losslessly via packSignatures/unpackSignatures", () => {
    const pair = crypto.generateSigningKeyPair();
    const signed = sign(crypto, { type: "test-object", n: 1 }, pair.seed);
    const packed = packSignatures(signed.signatures);
    expect(unpackSignatures(packed)).toEqual(signed.signatures);
  });

  it("fails closed when requireSqlCipher is set on a plain SQLite driver without SQLCipher", async () => {
    const dbPath = tempDb("plain.db");
    const keys = deriveDeviceKeys(crypto, crypto.randomBytes(32));
    const log: string[] = [];
    const { driver } = makeNodeSqliteDriver(dbPath, log);
    await expect(openSqliteWalletDatabase(driver, keys.sqlcipher, { requireSqlCipher: true })).rejects.toMatchObject({
      reason: "corrupt",
    });
    expect(log[0]).toBe(`PRAGMA key = "x'${bytesToHex(keys.sqlcipher)}'"`);
    expect(log[1]).toBe("PRAGMA cipher_version");
    expect(log.some((s) => s.includes("CREATE TABLE"))).toBe(false);
    await driver.close();
  });
});
