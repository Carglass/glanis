import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@glanis/api-contract";
import {
  type AuditEvent,
  auditEventPreimage,
  bytesEqual,
  ClinicianId,
  Crypto,
  type CryptoShape,
  canonicalBytes,
  type DeliveryBundle,
  OrganizationId,
  signingInput,
  type Typed,
  type VersionId,
  verifyOrgKeyRotation,
} from "@glanis/domain";
import { bindingKey } from "@glanis/patient-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { afterEach, describe, expect, it } from "vitest";
import { coreCrypto } from "../crypto/node";
import { OrgSignerMemoryLive } from "../crypto/org-signer-memory";
import { OrgSignerSealedFileLive } from "../crypto/org-signer-sealed-file";
import { makeSqlLayer } from "../db/database";
import { createNode } from "../node";
import { listGrants } from "../repos/consent";
import { listOrganizationKeyRotations, listOrganizationKeys } from "../repos/organizations";
import { revokeDeviceToken } from "../repos/patients";
import { listAttachments, listReceived } from "../repos/received";
import { orgRead, orgTransaction, setOrgContext } from "../services/context";
import { ingestDelivery } from "../services/delivery";
import { revokeOrganizationKey, rotateOrganizationKey, verifyStoredIntegrity } from "../services/org-keys";
import { authenticateSession, createSession, DEFAULT_SESSION_POLICY } from "../services/sessions";
import {
  createRoleSchema,
  ensureTestRoles,
  ManualEffectClock,
  openMemoryWallet,
  roleUrl,
  runAdminPostgresSql,
  startTestNode,
  type TestNode,
} from "./testing";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

function errorDetail(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur; i++) {
    if (typeof cur === "object") {
      if ("message" in cur && typeof cur.message === "string") parts.push(cur.message);
      if ("reason" in cur && cur.reason) cur = cur.reason;
      else if ("cause" in cur && cur.cause) cur = cur.cause;
      else break;
    } else break;
  }
  return parts.join(" | ");
}

/** Runs DDL as the schema owner: the admin connection on PostgreSQL, the node itself on PGlite. */
async function runAsSchemaOwner(t: TestNode, statements: readonly string[]) {
  const base = process.env.TEST_DATABASE_URL;
  if (t.schema && base) return runAdminPostgresSql(base, statements);
  await t.node.runEffect(
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      Effect.forEach(statements, (stmt) => sql.unsafe(stmt).unprepared, { discard: true }),
    ),
  );
}

/** A deferred constraint trigger that fails every rotation at COMMIT, after custody has switched. */
async function installFailingRotationCommit(t: TestNode) {
  const q = t.schema ? `${t.schema}.` : "";
  await runAsSchemaOwner(t, [
    `CREATE FUNCTION ${q}glanis_test_fail_commit() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN RAISE EXCEPTION 'simulated commit failure'; END $$`,
    `CREATE CONSTRAINT TRIGGER glanis_test_fail_rotation AFTER INSERT ON ${q}organization_key_rotations
     DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${q}glanis_test_fail_commit()`,
  ]);
}

/** Registers a patient at Harbor and signs off one record for them. */
async function signOffNewRecord(t: TestNode) {
  const okafor = t.clinician("dev-okafor");
  const p = await okafor.clinician.registerPatient({
    payload: { displayName: "Ada Hart", confirmDistinct: true, birthDate: "1990-01-02" },
  });
  const d = await okafor.clinician.createDraft({
    params: { subject: p.subject },
    payload: {
      clientDraftId: globalThis.crypto.randomUUID(),
      category: "allergies",
      labels: [],
      content: { title: "Latex allergy" },
    },
  });
  return okafor.clinician.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } });
}

async function setupSharedFlow(t: TestNode) {
  const harbor = t.clinician("dev-okafor");
  const northside = t.clinician("dev-brandt");
  const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch: t.fetch });
  const a = await harbor.clinician.registerPatient({
    payload: { displayName: "Elena Vance", birthDate: "1982-09-14" },
  });
  await wallet.link(t.url, (await harbor.clinician.issueLinkCode({ params: { subject: a.subject } })).code);
  const d1 = await harbor.clinician.createDraft({
    params: { subject: a.subject },
    payload: {
      clientDraftId: globalThis.crypto.randomUUID(),
      category: "allergies",
      labels: [],
      content: { title: "Sulfa allergy" },
    },
  });
  const v1 = await harbor.clinician.signOffDraft({
    params: { draftId: d1.id },
    payload: { expectedRevision: d1.revision },
  });
  const b = await northside.clinician.registerPatient({
    payload: { displayName: "Elena Vance", birthDate: "1982-09-14" },
  });
  await wallet.link(t.url, (await northside.clinician.issueLinkCode({ params: { subject: b.subject } })).code);
  const req = await northside.clinician.createAccessRequest({
    params: { subject: b.subject },
    payload: {
      categories: ["allergies"],
      sensitivityScopes: [],
      purpose: { code: "continuity-of-care", text: "Consult" },
      requestedDurationDays: 30,
    },
  });
  await wallet.sync();
  const grantId = await wallet.approve(req.id, {
    categories: ["allergies"],
    includeSensitive: [],
    durationDays: 30,
  });
  return { harbor, northside, wallet, a, b, v1, req, grantId };
}

describe("Phase 3 hardening: exact canonical signed bytes & immutability triggers", () => {
  let t: TestNode | undefined;
  afterEach(async () => {
    await t?.close();
    t = undefined;
  });

  it("stores exact canonical BYTEA bytes matching jsonb projections and freezes signed columns on mutable tables", async () => {
    t = await startTestNode();
    const { northside, wallet, a, b, v1, grantId } = await setupSharedFlow(t);
    await northside.clinician.openReceived({ params: { versionId: v1.header.body.versionId } });
    await wallet.revoke(grantId);

    // 1. Verify stored integrity strictly from exact BYTEA columns on both orgs.
    const harborReport = await t.node.runEffect(verifyStoredIntegrity(OrganizationId.make("org-harbor"), a.subject));
    expect(harborReport).toEqual({
      auditChainBreakIndex: -1,
      invalidRecordVersions: [],
      invalidLinkStatement: false,
      invalidKeyHistory: [],
      invalidGrants: [],
      invalidRevocations: [],
      invalidReceivedVersions: [],
      invalidAttachments: 0,
    });
    const northsideReport = await t.node.runEffect(
      verifyStoredIntegrity(OrganizationId.make("org-northside"), b.subject),
    );
    expect(northsideReport).toEqual({
      auditChainBreakIndex: -1,
      invalidRecordVersions: [],
      invalidLinkStatement: false,
      invalidKeyHistory: [],
      invalidGrants: [],
      invalidRevocations: [],
      invalidReceivedVersions: [],
      invalidAttachments: 0,
    });

    // 2. Every jsonb projection canonicalizes byte-for-byte to the stored BYTEA written with it.
    //    Read with direct SQL: the repositories rebuild objects from the bytes and never return the projection.
    interface ProjectionRow {
      projection: unknown;
      bytes: Uint8Array;
    }
    const projections: { org: string; kind: "signed" | "canonical" | "audit"; select: string }[] = [
      {
        org: "org-harbor",
        kind: "signed",
        select: "SELECT header AS projection, header_signed_bytes AS bytes FROM record_versions",
      },
      {
        org: "org-harbor",
        kind: "canonical",
        select: "SELECT content AS projection, content_canonical_bytes AS bytes FROM record_versions",
      },
      {
        org: "org-northside",
        kind: "audit",
        select: "SELECT event AS projection, preimage_bytes AS bytes FROM audit_events",
      },
      {
        org: "org-northside",
        kind: "signed",
        select: "SELECT link_statement AS projection, link_statement_signed_bytes AS bytes FROM patient_links",
      },
      {
        org: "org-northside",
        kind: "signed",
        select: "SELECT request AS projection, request_signed_bytes AS bytes FROM access_requests",
      },
      {
        org: "org-northside",
        kind: "signed",
        select: "SELECT manifest AS projection, manifest_signed_bytes AS bytes FROM discovery_manifests",
      },
      {
        org: "org-northside",
        kind: "signed",
        select: "SELECT grant_object AS projection, grant_signed_bytes AS bytes FROM grants",
      },
      {
        org: "org-northside",
        kind: "signed",
        select:
          "SELECT revocation AS projection, revocation_signed_bytes AS bytes FROM grants WHERE revocation IS NOT NULL",
      },
      {
        org: "org-northside",
        kind: "signed",
        select: "SELECT bundle->'version'->'header' AS projection, header_signed_bytes AS bytes FROM received_versions",
      },
      {
        org: "org-northside",
        kind: "canonical",
        select:
          "SELECT bundle->'version'->'content' AS projection, content_canonical_bytes AS bytes FROM received_versions",
      },
      {
        org: "org-northside",
        kind: "signed",
        select: "SELECT bundle->'sourceLink' AS projection, source_link_signed_bytes AS bytes FROM received_versions",
      },
      {
        org: "org-northside",
        kind: "signed",
        select: "SELECT bundle->'binding' AS projection, binding_signed_bytes AS bytes FROM received_versions",
      },
      {
        org: "org-northside",
        kind: "signed",
        select: "SELECT object AS projection, signed_bytes AS bytes FROM received_attachments",
      },
      {
        org: "org-northside",
        kind: "signed",
        select: "SELECT payload AS projection, signed_bytes AS bytes FROM feed_entries WHERE kind = 'access-request'",
      },
      {
        org: "org-harbor",
        kind: "signed",
        select:
          "SELECT payload->'header' AS projection, signed_bytes AS bytes FROM feed_entries WHERE kind = 'record-version'",
      },
      {
        org: "org-harbor",
        kind: "audit",
        select: "SELECT payload AS projection, preimage_bytes AS bytes FROM feed_entries WHERE kind = 'audit-event'",
      },
    ];
    for (const { org, kind, select } of projections) {
      const rows = await t.node.runEffect(
        orgRead(
          org,
          Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<ProjectionRow>(select).unprepared),
        ),
      );
      if (!select.includes("received_attachments")) expect(rows.length, select).toBeGreaterThan(0);
      for (const row of rows) {
        const projection = row.projection as { body: Typed } & Record<string, unknown>;
        const expected =
          kind === "signed"
            ? signingInput(projection.body)
            : kind === "canonical"
              ? canonicalBytes(projection)
              : (() => {
                  const { hash: _hash, ...unhashed } = row.projection as AuditEvent;
                  return auditEventPreimage(unhashed);
                })();
        expect(bytesEqual(new Uint8Array(row.bytes), expected), select).toBe(true);
      }
    }

    // A projection that diverges from its bytes changes nothing the node evaluates or returns.
    await t.node.runEffect(
      orgTransaction(
        "org-northside",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            UPDATE grants SET grant_object = jsonb_set(grant_object, '{body,categories}', '["mental-health"]')`,
        ),
      ),
    );
    const grants = await t.node.runEffect(orgRead("org-northside", listGrants("org-northside", b.subject)));
    const g0 = must(grants[0], "grant");
    expect(g0.grant.body.categories).toEqual(["allergies"]);
    expect(bytesEqual(g0.grantSignedBytes, signingInput(g0.grant.body))).toBe(true);
    const received = await t.node.runEffect(orgRead("org-northside", listReceived("org-northside", b.subject)));
    const r0 = must(received[0], "received version");
    expect(bytesEqual(r0.headerSignedBytes, signingInput(r0.bundle.version.header.body))).toBe(true);
    expect(bytesEqual(r0.contentCanonicalBytes, canonicalBytes(r0.bundle.version.content))).toBe(true);

    // 3. Column-level immutability triggers on mutable tables refuse modifying signed bytes once set.
    const tamperChecks = [
      "UPDATE patient_links SET link_statement_signed_bytes = decode('00', 'hex')",
      "UPDATE access_requests SET request_signed_bytes = decode('00', 'hex')",
      "UPDATE grants SET grant_signed_bytes = decode('00', 'hex')",
      "UPDATE grants SET revocation_signed_bytes = decode('00', 'hex')",
      "UPDATE received_versions SET header_signed_bytes = decode('00', 'hex')",
      "UPDATE received_versions SET binding_signed_bytes = decode('00', 'hex')",
    ];
    for (const stmt of tamperChecks) {
      const err = await t.node
        .runEffect(
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            sql.withTransaction(
              Effect.gen(function* () {
                yield* setOrgContext("org-northside");
                yield* sql.unsafe(stmt).unprepared;
              }),
            ),
          ),
        )
        .catch((e) => e);
      expect(errorDetail(err)).toMatch(/immutable once set/);
    }
  });
});

describe("Phase 3 hardening: OrgSigner custody, rotation, retirement vs revocation, zero DB secrets", () => {
  let t: TestNode | undefined;
  afterEach(async () => {
    await t?.close();
    t = undefined;
  });

  it("follows the database's committed key after a rotation that stopped before its database commit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "glanis-rotation-"));
    const kek = new Uint8Array(32).fill(7);
    const open = () =>
      createNode({
        nodeId: "node-rotation-restart",
        databaseUrl: `pglite://${join(dir, "db")}`,
        clock: new ManualEffectClock("2026-06-01T09:00:00.000Z"),
        seed: true,
        orgSignerLayer: OrgSignerSealedFileLive({
          path: join(dir, "org-keys.sealed.json"),
          kekSource: { mode: "raw-kek", kek },
        }),
      });
    const harbor = OrganizationId.make("org-harbor");
    try {
      const first = await open();
      const before = must(
        (await first.runEffect(first.orgSigner.keys(harbor))).find((k) => k.status === "active"),
        "active key",
      );
      // The process stops after custody switched to the successor, before the database commit.
      const staged = await first.runEffect(first.orgSigner.rotate(harbor, before.keyId, "2026-06-01T09:00:00.000Z"));
      await first.runEffect(staged.commit());
      await first.close();

      const second = await open();
      try {
        const active = (await second.runEffect(second.orgSigner.keys(harbor))).find((k) => k.status === "active");
        expect(active?.keyId).toBe(before.keyId);
        const fetchFn: typeof globalThis.fetch = (input, init) => second.fetch(new Request(input, init));
        const client = createClient({ baseUrl: "http://node.test", token: "dev-okafor", fetch: fetchFn });
        const p = await client.clinician.registerPatient({
          payload: { displayName: "Restart", birthDate: "1980-01-01" },
        });
        const d = await client.clinician.createDraft({
          params: { subject: p.subject },
          payload: {
            clientDraftId: globalThis.crypto.randomUUID(),
            category: "allergies",
            labels: [],
            content: { title: "After restart" },
          },
        });
        const v = await client.clinician.signOffDraft({
          params: { draftId: d.id },
          payload: { expectedRevision: d.revision },
        });
        expect(v.header.signatures[0]?.keyId).toBe(before.keyId);
        // Revoking Harbor's active key without a successor leaves Harbor unable to sign.
        await second.runEffect(revokeOrganizationKey(harbor, before.keyId));
      } finally {
        await second.close();
      }

      // The next start still serves every other organization.
      const third = await open();
      try {
        const fetchFn: typeof globalThis.fetch = (input, init) => third.fetch(new Request(input, init));
        const brandt = createClient({ baseUrl: "http://node.test", token: "dev-brandt", fetch: fetchFn });
        const p = await brandt.clinician.registerPatient({
          payload: { displayName: "Other", birthDate: "1980-01-01" },
        });
        const d = await brandt.clinician.createDraft({
          params: { subject: p.subject },
          payload: {
            clientDraftId: globalThis.crypto.randomUUID(),
            category: "allergies",
            labels: [],
            content: { title: "Northside" },
          },
        });
        const v = await brandt.clinician.signOffDraft({
          params: { draftId: d.id },
          payload: { expectedRevision: d.revision },
        });
        expect(v.header.body.organizationId).toBe("org-northside");
      } finally {
        await third.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("follows the database's committed key after a rotation whose COMMIT fails, and lets the rotation retry", async () => {
    t = await startTestNode();
    const node = t.node;
    const harbor = OrganizationId.make("org-harbor");
    await installFailingRotationCommit(t);
    const before = must(
      (await node.runEffect(node.orgSigner.keys(harbor))).find((k) => k.status === "active"),
      "active key",
    );
    const failed = await node.runEffect(rotateOrganizationKey(harbor, before.keyId)).catch((e: unknown) => e);
    expect(errorDetail(failed)).toMatch(/simulated commit failure/);

    // The database never committed the rotation: its directory still names the previous key as active.
    const directory = await node.runEffect(orgRead("org-harbor", listOrganizationKeys));
    expect(directory.filter((k) => k.organizationId === harbor).map((k) => [k.keyId, k.status])).toEqual([
      [before.keyId, "active"],
    ]);
    // Custody may or may not have switched (an ambiguous COMMIT keeps the successor), but the next
    // signature follows the database's committed active key.
    const v = await signOffNewRecord(t);
    expect(v.header.signatures.map((sig) => sig.keyId)).toEqual([before.keyId]);
    const custody = await node.runEffect(node.orgSigner.keys(harbor));
    expect(custody.find((k) => k.status === "active")?.keyId).toBe(before.keyId);

    // A retry right after another failed COMMIT starts from the committed key, not the leftover successor.
    const failedAgain = await node.runEffect(rotateOrganizationKey(harbor)).catch((e: unknown) => e);
    expect(errorDetail(failedAgain)).toMatch(/simulated commit failure/);
    await runAsSchemaOwner(t, [
      `DROP TRIGGER glanis_test_fail_rotation ON ${t.schema ? `${t.schema}.` : ""}organization_key_rotations`,
    ]);
    const rotated = await node.runEffect(rotateOrganizationKey(harbor, before.keyId));
    expect(rotated.oldKeyId).toBe(before.keyId);
    const after = await signOffNewRecord(t);
    expect(after.header.signatures.map((sig) => sig.keyId)).toEqual([rotated.newKey.keyId]);
  });

  it("refuses to sign when the database names no active key, whatever custody holds", async () => {
    t = await startTestNode();
    const node = t.node;
    const harbor = OrganizationId.make("org-harbor");
    await installFailingRotationCommit(t);
    const before = must(
      (await node.runEffect(node.orgSigner.keys(harbor))).find((k) => k.status === "active"),
      "active key",
    );
    // The rolled-back rotation leaves its successor active in custody; revoking the committed key
    // then leaves the database with no active key.
    const failed = await node.runEffect(rotateOrganizationKey(harbor, before.keyId)).catch((e: unknown) => e);
    expect(errorDetail(failed)).toMatch(/simulated commit failure/);
    await node.runEffect(revokeOrganizationKey(harbor, before.keyId));
    const custody = await node.runEffect(node.orgSigner.keys(harbor));
    const successor = must(
      custody.find((k) => k.status === "active"),
      "successor active in custody",
    );
    expect(successor.keyId).not.toBe(before.keyId);
    const okafor = t.clinician("dev-okafor");
    const p = await okafor.clinician.registerPatient({ payload: { displayName: "Ada Hart", birthDate: "1990-01-02" } });
    const d = await okafor.clinician.createDraft({
      params: { subject: p.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "allergies",
        labels: [],
        content: { title: "Latex allergy" },
      },
    });
    const refused = await okafor.clinician
      .signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } })
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(Error);
    const versions = await node.runEffect(
      orgRead(
        "org-harbor",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ n: number }>`SELECT count(*)::int AS n FROM record_versions`,
        ),
      ),
    );
    expect(versions[0]?.n).toBe(0);
  });

  it("reports stored rows whose bytes do not decode instead of aborting the integrity check", async () => {
    t = await startTestNode();
    const { b, grantId } = await setupSharedFlow(t);
    // Corrupt stored bytes behind the freeze triggers, as an operator with table ownership could.
    const q = t.schema ? `${t.schema}.` : "";
    await runAsSchemaOwner(t, [
      `ALTER TABLE ${q}grants DISABLE TRIGGER USER`,
      `ALTER TABLE ${q}received_versions DISABLE TRIGGER USER`,
      `ALTER TABLE ${q}audit_events DISABLE TRIGGER USER`,
      `UPDATE ${q}grants SET grant_signed_bytes = decode('00', 'hex'), revocation_signed_bytes = decode('00', 'hex'), revocation_signatures = 'null'::jsonb WHERE id = '${grantId}'`,
      `UPDATE ${q}received_versions SET source_link_signed_bytes = decode('00', 'hex')`,
      `UPDATE ${q}audit_events SET preimage_bytes = decode('00', 'hex') WHERE organization_id = 'org-northside' AND seq = 2`,
      `ALTER TABLE ${q}grants ENABLE TRIGGER USER`,
      `ALTER TABLE ${q}received_versions ENABLE TRIGGER USER`,
      `ALTER TABLE ${q}audit_events ENABLE TRIGGER USER`,
    ]);
    const report = await t.node.runEffect(verifyStoredIntegrity(OrganizationId.make("org-northside"), b.subject));
    expect(report.invalidGrants).toEqual([grantId]);
    expect(report.invalidRevocations).toEqual([grantId]);
    expect(report.invalidReceivedVersions).toHaveLength(1);
    expect(report.invalidLinkStatement).toBe(false);
    expect(report.auditChainBreakIndex).toBe(1);
  });

  it("stores zero private key material in PostgreSQL, rotates dual-signed, keeps retired keys valid, and rejects revoked keys", async () => {
    t = await startTestNode();
    const { harbor, northside, wallet, a, b, v1 } = await setupSharedFlow(t);
    const harborId = OrganizationId.make("org-harbor");

    // 1. PostgreSQL has NO secret_key column anywhere in the schema.
    const secretCols = await t.node.runEffect(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) =>
          sql<{ column_name: string }>`
            SELECT column_name FROM information_schema.columns
             WHERE table_schema = current_schema() AND column_name ILIKE '%secret%'
          `,
      ),
    );
    expect(secretCols).toEqual([]);

    // 2. Rotate Harbor's signing key atomically.
    const keysBefore = await t.node.runEffect(listOrganizationKeys);
    const harborKey1 = must(
      keysBefore.find((k) => k.organizationId === harborId && k.status === "active"),
      "harbor active key",
    );

    const rotated = await t.node.runEffect(rotateOrganizationKey(harborId, harborKey1.keyId));
    expect(rotated.oldKeyId).toBe(harborKey1.keyId);
    expect(rotated.newKey.keyId).not.toBe(harborKey1.keyId);
    expect(verifyOrgKeyRotation(t.node.crypto, rotated.statement, harborKey1.publicKey)).toBe(true);

    // Rotation statement persisted with exact signed bytes
    const rotations = await t.node.runEffect(orgRead(harborId, listOrganizationKeyRotations(harborId)));
    expect(rotations).toHaveLength(1);
    const rot0 = must(rotations[0], "rotation row");
    expect(bytesEqual(rot0.signedBytes, signingInput(rot0.statement.body))).toBe(true);

    // Sign a new record under the rotated key
    const d2 = await harbor.clinician.createDraft({
      params: { subject: a.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "allergies",
        labels: [],
        content: { title: "Bee venom allergy" },
      },
    });
    const v2 = await harbor.clinician.signOffDraft({
      params: { draftId: d2.id },
      payload: { expectedRevision: d2.revision },
    });
    expect(v2.header.signatures[0]?.keyId).toBe(rotated.newKey.keyId);

    // Retired key (v1) AND new active key (v2) BOTH verify in stored integrity check
    const integrityAfterRotate = await t.node.runEffect(verifyStoredIntegrity(harborId, a.subject));
    expect(integrityAfterRotate.invalidRecordVersions).toEqual([]);
    expect(integrityAfterRotate.auditChainBreakIndex).toBe(-1);

    // Deliver a bundle signed by the RETIRED key (v1) under a fresh grant -> MUST SUCCEED
    const grant2 = await wallet.share(
      "org-northside",
      { categories: ["allergies"], includeSensitive: [], durationDays: 10 },
      { code: "continuity-of-care", text: "Post-rotation check" },
    );
    const northsideConn = must(
      wallet.connections().find((c) => c.organizationId === "org-northside"),
      "northside connection",
    );
    const harborConn = must(
      wallet.connections().find((c) => c.organizationId === "org-harbor"),
      "harbor connection",
    );
    const v1Record = must(
      wallet.records().find((r) => r.version.header.body.versionId === v1.header.body.versionId),
      "v1 record",
    );
    const proofV1 = {
      sourceLink: harborConn.linkStatement,
      binding: must(wallet.snapshot.bindings[bindingKey("org-harbor", "org-northside")], "binding"),
    };
    const itemV1 = { version: v1Record.version, proofIndex: 0 };
    const retiredDelivery = await t.client(northsideConn.deviceToken).device.deliver({
      payload: { grantId: grant2, proofs: [proofV1], bundles: [itemV1] },
    });
    expect(retiredDelivery.accepted).toEqual([v1.header.body.versionId]);

    // 3. Now REVOKE Harbor's old key -> deliveries signed by the revoked key MUST BE REJECTED!
    await t.node.runEffect(revokeOrganizationKey(harborId, harborKey1.keyId));
    const revokedDelivery = await t.client(northsideConn.deviceToken).device.deliver({
      payload: { grantId: grant2, proofs: [proofV1], bundles: [itemV1] },
    });
    expect(revokedDelivery.accepted).toEqual([]);
    expect(revokedDelivery.rejected[0]?.reasons).toContain("record-signature-invalid");
    expect(revokedDelivery.rejected[0]?.reasons).toContain("subject-chain-invalid");

    // Stored integrity check now flags v1 (signed by revoked key), while v2 (active key) remains valid.
    const integrityAfterRevoke = await t.node.runEffect(verifyStoredIntegrity(harborId, a.subject));
    expect(integrityAfterRevoke.invalidRecordVersions).toEqual([v1.header.body.versionId]);
    expect(integrityAfterRevoke.invalidLinkStatement).toBe(true);

    // Chart at Northside still works cleanly.
    const chart = await northside.clinician.chart({ params: { subject: b.subject } });
    expect(chart.patient.subject).toBe(b.subject);
  });
});

describe("Phase 3 hardening: delivery verification outside org lock & concurrency", () => {
  let t: TestNode | undefined;
  afterEach(async () => {
    await t?.close();
    t = undefined;
  });

  it("performs ZERO ML-DSA-87 signature verifications inside orgTransaction during ingestDelivery", async () => {
    let activeWriteTx = 0;
    let writeTxEntered = 0;
    let verificationsOutsideTx = 0;
    let verificationsInsideTx = 0;

    // Wrap coreCrypto to count verify/verifyMessage calls inside vs outside write transactions.
    const spyingCrypto: CryptoShape = {
      ...coreCrypto,
      verify(body, sig, pk) {
        if (activeWriteTx > 0) verificationsInsideTx++;
        else verificationsOutsideTx++;
        return coreCrypto.verify(body, sig, pk);
      },
      verifyMessage(pk, msg, sig) {
        if (activeWriteTx > 0) verificationsInsideTx++;
        else verificationsOutsideTx++;
        return coreCrypto.verifyMessage(pk, msg, sig);
      },
    };

    t = await startTestNode("2026-06-01T09:00:00.000Z", {
      cryptoLayer: Layer.succeed(Crypto, spyingCrypto),
    });

    const { wallet, a, b, v1, grantId } = await setupSharedFlow(t);
    const harborConn = must(
      wallet.connections().find((c) => c.organizationId === "org-harbor"),
      "harbor connection",
    );
    const northsideConn = must(
      wallet.connections().find((c) => c.organizationId === "org-northside"),
      "northside connection",
    );

    // Sign a fresh second record so its signature is NOT in the LRU cache.
    const d2 = await t.clinician("dev-okafor").clinician.createDraft({
      params: { subject: a.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "allergies",
        labels: [],
        content: { title: "Shellfish allergy" },
      },
    });
    const v2 = await t
      .clinician("dev-okafor")
      .clinician.signOffDraft({ params: { draftId: d2.id }, payload: { expectedRevision: d2.revision } });
    const bundle: DeliveryBundle = {
      version: v2,
      sourceLink: harborConn.linkStatement,
      binding: must(wallet.snapshot.bindings[bindingKey("org-harbor", "org-northside")], "binding"),
      labelAssertions: [],
      restrictions: [],
    };

    verificationsOutsideTx = 0;
    verificationsInsideTx = 0;
    writeTxEntered = 0;

    // Intercept SqlClient.withTransaction (write tx) across the full Effect execution lifetime.
    const result = await t.node.runEffect(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const wrappedSql = new Proxy(sql, {
          get(target, prop, receiver) {
            if (prop === "withTransaction") {
              return <A, E, R>(eff: Effect.Effect<A, E, R>) =>
                Effect.flatMap(SqlClient.BeginTransaction, (begin) => {
                  // Only count write transactions (orgTransaction); BEGIN READ ONLY is Phase 1 snapshot.
                  if (begin === "BEGIN READ ONLY") return target.withTransaction(eff);
                  return target.withTransaction(
                    Effect.acquireUseRelease(
                      Effect.sync(() => {
                        activeWriteTx++;
                        writeTxEntered++;
                      }),
                      () => eff,
                      () =>
                        Effect.sync(() => {
                          activeWriteTx--;
                        }),
                    ),
                  );
                });
            }
            return Reflect.get(target, prop, receiver);
          },
        });

        return yield* ingestDelivery(
          {
            kind: "device",
            organizationId: OrganizationId.make("org-northside"),
            subject: b.subject,
            patientKey: northsideConn.publicKey,
          },
          grantId,
          [{ sourceLink: bundle.sourceLink, binding: bundle.binding }],
          [{ version: bundle.version, proofIndex: 0 }],
        ).pipe(Effect.provideService(SqlClient.SqlClient, wrappedSql));
      }),
    );

    expect(result.accepted).toEqual([v2.header.body.versionId]);
    expect(writeTxEntered).toBe(1);
    expect(activeWriteTx).toBe(0);
    expect(verificationsOutsideTx).toBeGreaterThan(0);
    expect(verificationsInsideTx).toBe(0);
    void v1;
  });

  it("aborts delivery if device credential is revoked and handles concurrent deliveries safely", async () => {
    t = await startTestNode();
    const { harbor, wallet, a, b, grantId } = await setupSharedFlow(t);
    const harborConn = must(
      wallet.connections().find((c) => c.organizationId === "org-harbor"),
      "harbor connection",
    );
    const northsideConn = must(
      wallet.connections().find((c) => c.organizationId === "org-northside"),
      "northside connection",
    );

    // Create 4 more allergy records and deliver them concurrently to test concurrent lock ordering.
    const bundles: DeliveryBundle[] = [];
    for (let i = 0; i < 4; i++) {
      const d = await harbor.clinician.createDraft({
        params: { subject: a.subject },
        payload: {
          clientDraftId: globalThis.crypto.randomUUID(),
          category: "allergies",
          labels: [],
          content: { title: `Allergy #${i}` },
        },
      });
      const v = await harbor.clinician.signOffDraft({
        params: { draftId: d.id },
        payload: { expectedRevision: d.revision },
      });
      bundles.push({
        version: v,
        sourceLink: harborConn.linkStatement,
        binding: must(wallet.snapshot.bindings[bindingKey("org-harbor", "org-northside")], "binding"),
        labelAssertions: [],
        restrictions: [],
      });
    }

    const device = t.client(northsideConn.deviceToken);
    const outcomes = await Promise.all(
      bundles.map((bundle) =>
        device.device.deliver({
          payload: {
            grantId,
            proofs: [{ sourceLink: bundle.sourceLink, binding: bundle.binding }],
            bundles: [{ version: bundle.version, proofIndex: 0 }],
          },
        }),
      ),
    );
    for (const [i, res] of outcomes.entries()) {
      expect(res.accepted).toEqual([must(bundles[i], "bundle").version.header.body.versionId]);
    }
    const attachments = await t.node.runEffect(orgRead("org-northside", listAttachments("org-northside", b.subject)));
    expect(attachments.restrictions).toEqual([]);

    // Revoke the device token (remote kill) -> subsequent delivery fails 401.
    await t.node.runEffect(
      orgTransaction("org-northside", revokeDeviceToken("org-northside", b.subject, t.clock.now().toISOString())),
    );
    const firstBundle = must(bundles[0], "bundle");
    await expect(
      device.device.deliver({
        payload: {
          grantId,
          proofs: [{ sourceLink: firstBundle.sourceLink, binding: firstBundle.binding }],
          bundles: [{ version: firstBundle.version, proofIndex: 0 }],
        },
      }),
    ).rejects.toMatchObject({
      status: 401,
    });
  });
});

const pgDescribe = process.env.TEST_DATABASE_URL ? describe : describe.skip;

pgDescribe("Phase 3 hardening: PostgreSQL 19 Row-Level Security under non-superuser roles", () => {
  it("enforces FORCE ROW LEVEL SECURITY for both table owner and non-owner runtime app role", async () => {
    const base = must(process.env.TEST_DATABASE_URL, "TEST_DATABASE_URL");
    const suffix = Math.random().toString(36).slice(2, 10);
    const schema = `rls_${suffix}`;
    const ownerRole = `glanis_owner_${suffix}`;
    const appRole = `glanis_app_${suffix}`;
    const pw = "glanis_rls_test_pw";

    await ensureTestRoles(base);
    await runAdminPostgresSql(base, [
      `CREATE ROLE ${ownerRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${pw}'`,
      `CREATE ROLE ${appRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${pw}'`,
      // As in docs/deployment.md: the owner may hand functions to the lookup role, but never inherits its policies.
      `GRANT glanis_lookup TO ${ownerRole} WITH INHERIT FALSE, SET TRUE`,
    ]);
    await createRoleSchema(base, schema, ownerRole, appRole);

    const clock = new ManualEffectClock("2026-06-01T09:00:00.000Z");
    const node = await createNode({
      nodeId: "node-rls-test",
      // Separate migration-owner role vs non-owner runtime app role!
      migrationDatabaseUrl: roleUrl(base, ownerRole, schema, pw),
      databaseUrl: roleUrl(base, appRole, schema, pw),
      requireIsolatedRuntimeRole: true,
      clock,
      seed: true,
      orgSignerLayer: OrgSignerMemoryLive({ allowInMemory: true }),
    });

    try {
      const url = "https://node.rls.test";
      const fetchFn: typeof globalThis.fetch = (input, init) => node.fetch(new Request(input, init));
      const harbor = createClient({ baseUrl: url, token: "dev-okafor", fetch: fetchFn });
      const northside = createClient({ baseUrl: url, token: "dev-brandt", fetch: fetchFn });
      const wallet = await openMemoryWallet({ now: () => clock.now(), fetch: fetchFn });

      // Full end-to-end flow running strictly under the non-superuser, NOBYPASSRLS app role!
      const a = await harbor.clinician.registerPatient({
        payload: { displayName: "RLS Patient", birthDate: "1985-05-05" },
      });
      await wallet.link(url, (await harbor.clinician.issueLinkCode({ params: { subject: a.subject } })).code);
      const draft = await harbor.clinician.createDraft({
        params: { subject: a.subject },
        payload: {
          clientDraftId: globalThis.crypto.randomUUID(),
          category: "allergies",
          labels: [],
          content: { title: "Penicillin" },
        },
      });
      const version = await harbor.clinician.signOffDraft({
        params: { draftId: draft.id },
        payload: { expectedRevision: draft.revision },
      });

      const b = await northside.clinician.registerPatient({
        payload: { displayName: "RLS Patient", birthDate: "1985-05-05" },
      });
      await wallet.link(url, (await northside.clinician.issueLinkCode({ params: { subject: b.subject } })).code);
      const req = await northside.clinician.createAccessRequest({
        params: { subject: b.subject },
        payload: {
          categories: ["allergies"],
          sensitivityScopes: [],
          purpose: { code: "continuity-of-care", text: "RLS verify" },
          requestedDurationDays: 7,
        },
      });
      await wallet.sync();
      await wallet.approve(req.id, { categories: ["allergies"], includeSensitive: [], durationDays: 7 });
      const opened = await northside.clinician.openReceived({
        params: { versionId: version.header.body.versionId as VersionId },
      });
      expect(opened.version.content.title).toBe("Penicillin");
      // A web session, written and resolved under the app role (its lookup runs as glanis_lookup).
      const session = await node.runEffect(
        createSession(
          {
            id: ClinicianId.make("clin-okafor"),
            organizationId: OrganizationId.make("org-harbor"),
            displayName: "Dr. Amara Okafor",
            role: "physician",
          },
          "dev",
          DEFAULT_SESSION_POLICY,
        ),
      );
      const resolved = await node.runEffect(authenticateSession(session.token, DEFAULT_SESSION_POLICY));
      expect(resolved.principal.organizationId).toBe("org-harbor");

      const query = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) => node.runEffect(effect);
      const asRole = <A>(url: string, effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
        Effect.runPromise(effect.pipe(Effect.provide(makeSqlLayer(url))));

      // 0. The node really serves as a non-superuser that owns nothing and cannot bypass RLS.
      const [who] = await query(
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ user: string; super: boolean; bypass: boolean; owns: number }>`
            SELECT current_user AS user, r.rolsuper AS super, r.rolbypassrls AS bypass,
                   (SELECT count(*)::int FROM pg_tables t WHERE t.schemaname = current_schema() AND t.tableowner = current_user) AS owns
              FROM pg_roles r WHERE r.rolname = current_user`,
        ),
      );
      expect(who).toEqual({ user: appRole, super: false, bypass: false, owns: 0 });

      // 1. Every organization-keyed table has RLS enabled and forced.
      const unforced = await asRole(
        roleUrl(base, ownerRole, schema, pw),
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ table: string }>`
            SELECT c.relname AS table
              FROM pg_class c
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = current_schema() AND c.relkind = 'r'
               AND (EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organization_id')
                    OR c.relname = 'organizations')
               AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`,
        ),
      );
      expect(unforced).toEqual([]);

      // 2. Without an organization context, every tenant table reads as empty, to the app role and to
      //    the table owner alike (FORCE ROW LEVEL SECURITY; the owner's lookup membership does not inherit).
      const tenantTables = [
        "organizations",
        "organization_keys",
        "organization_key_rotations",
        "clinicians",
        "patients",
        "link_codes",
        "patient_links",
        "drafts",
        "record_versions",
        "audit_heads",
        "audit_events",
        "feed_heads",
        "feed_entries",
        "discovery_manifests",
        "access_requests",
        "grants",
        "received_versions",
        "received_status_notices",
        "disclosures",
        "received_attachments",
        "clinician_sessions",
      ];
      for (const table of tenantTables) {
        const count = (url?: string) => {
          const effect = Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`).unprepared,
          );
          return url ? asRole(url, effect) : query(effect);
        };
        expect(await count(), `${table} leaked rows to the app role without org context`).toEqual([{ n: 0 }]);
        expect(
          await count(roleUrl(base, ownerRole, schema, pw)),
          `${table} leaked rows to the owner without org context`,
        ).toEqual([{ n: 0 }]);
      }

      // 3. With org-northside's context, org-harbor's rows can be neither read, updated nor deleted.
      const crossTenant = await query(
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          sql.withTransaction(
            Effect.gen(function* () {
              yield* setOrgContext("org-northside");
              const read = yield* sql`SELECT 1 FROM record_versions WHERE organization_id = 'org-harbor'`;
              const updated = yield* sql`
                UPDATE patients SET display_name = 'Evil' WHERE organization_id = 'org-harbor' RETURNING 1`;
              const deleted = yield* sql`DELETE FROM link_codes WHERE organization_id = 'org-harbor' RETURNING 1`;
              const own = yield* sql`SELECT 1 FROM patients WHERE organization_id = 'org-northside'`;
              return { read: read.length, updated: updated.length, deleted: deleted.length, own: own.length };
            }),
          ),
        ),
      );
      expect(crossTenant).toEqual({ read: 0, updated: 0, deleted: 0, own: 1 });

      // ...and the harbor rows are untouched.
      const harborPatients = await query(
        orgRead(
          "org-harbor",
          Effect.flatMap(
            SqlClient.SqlClient,
            (sql) =>
              sql<{ display_name: string }>`SELECT display_name FROM patients WHERE organization_id = 'org-harbor'`,
          ),
        ),
      );
      expect(harborPatients.map((r) => r.display_name)).toEqual(["RLS Patient"]);

      // 4. Cross-tenant INSERT is rejected by RLS WITH CHECK (SQLSTATE 42501).
      const crossInsertErr = await query(
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          sql.withTransaction(
            Effect.gen(function* () {
              yield* setOrgContext("org-northside");
              yield* sql`
                INSERT INTO patients (organization_id, subject, display_name, birth_date, created_at)
                VALUES ('org-harbor', 'sub-evil', 'Evil', '1990-01-01'::date, '2026-06-01T09:00:00.000Z'::timestamptz)
              `;
            }),
          ),
        ),
      ).catch((e) => e);
      expect(errorDetail(crossInsertErr)).toMatch(/row-level security policy/i);

      // 5. The lookup role's policies serve only its SECURITY DEFINER functions: the app role cannot
      //    assume it, and the functions return only what a credential hash resolves.
      const setRoleErr = await query(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SET ROLE glanis_lookup`)).catch(
        (e) => e,
      );
      expect(errorDetail(setRoleErr)).toMatch(/permission denied/i);
      const unknownDevice = await query(
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT * FROM glanis_lookup_device('no-such-hash')`),
      );
      expect(unknownDevice).toEqual([]);
      const definers = await asRole(
        roleUrl(base, ownerRole, schema, pw),
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ name: string; owner: string; config: string[]; publicExec: boolean; appExec: boolean }>`
            SELECT p.proname AS name, p.proowner::regrole::text AS owner, p.proconfig AS config,
                   EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS "publicExec",
                   has_function_privilege(${appRole}, p.oid, 'EXECUTE') AS "appExec"
              FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = current_schema() AND p.prosecdef`,
        ),
      );
      expect(definers.length).toBeGreaterThan(0);
      for (const fn of definers) {
        expect(fn, fn.name).toMatchObject({ owner: "glanis_lookup", publicExec: false, appExec: true });
        expect(fn.config, fn.name).toEqual([`search_path=pg_catalog, ${schema}, pg_temp`]);
      }

      // 6. A node refuses to serve as the table owner or as a superuser: neither is held to the policies.
      for (const servingUrl of [
        roleUrl(base, ownerRole, schema, pw),
        (() => {
          // The admin credentials may sit in the authority or in the query string.
          const admin = new URL(base);
          const user = admin.username || admin.searchParams.get("user") || "postgres";
          return roleUrl(base, user, schema, admin.password || admin.searchParams.get("password") || "");
        })(),
      ]) {
        const refused = await createNode({
          nodeId: "node-rls-refused",
          databaseUrl: servingUrl,
          skipMigrations: true,
          requireIsolatedRuntimeRole: true,
          clock,
          orgSignerLayer: OrgSignerMemoryLive({ allowInMemory: true }),
        }).then(
          async (n) => {
            await n.close();
            return;
          },
          (e: unknown) => e,
        );
        expect(String(refused), `refused role ${new URL(servingUrl).username}`).toMatch(
          /not subject to row-level security/,
        );
      }
      // Even an isolated role loses the backstop when a migration or restore drops table flags.
      for (const change of ["NO FORCE", "DISABLE"]) {
        await runAdminPostgresSql(base, [`ALTER TABLE ${schema}.patients ${change} ROW LEVEL SECURITY`]);
        await expect(
          createNode({
            nodeId: "node-rls-drift",
            databaseUrl: roleUrl(base, appRole, schema, pw),
            skipMigrations: true,
            requireIsolatedRuntimeRole: true,
            clock,
            orgSignerLayer: OrgSignerMemoryLive({ allowInMemory: true }),
          }),
        ).rejects.toThrow(/patients requires ENABLE and FORCE ROW LEVEL SECURITY/);
        await runAdminPostgresSql(base, [`ALTER TABLE ${schema}.patients FORCE ROW LEVEL SECURITY`]);
      }
    } finally {
      await node.close();
      await runAdminPostgresSql(base, [
        `DROP SCHEMA IF EXISTS ${schema} CASCADE`,
        `DROP OWNED BY ${appRole}`,
        `DROP ROLE IF EXISTS ${appRole}`,
        `DROP OWNED BY ${ownerRole}`,
        `DROP ROLE IF EXISTS ${ownerRole}`,
      ]).catch(() => undefined);
    }
  });
});
