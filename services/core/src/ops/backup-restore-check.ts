/**
 * PostgreSQL backup and restore check (docs/deployment.md §5).
 *
 * Populates a Glanis database on a PostgreSQL cluster with the production role layout, backs it up
 * with `scripts/db/backup.sh` (as a BYPASSRLS backup role), restores the archive into a fresh
 * database with `scripts/db/restore.sh`, and verifies the restored database:
 *
 * - a node boots on it as the isolated application role, with the same organization keyfile (the
 *   start-up custody check), and migrations have nothing left to apply;
 * - every table's rows, every chart and the stored signatures and audit chains match the source;
 * - row-level security is enabled and forced on every organization-keyed table, the application role
 *   reads nothing without an organization context and only its own organization's rows with one,
 *   and the SECURITY DEFINER lookups belong to glanis_lookup with a pinned search_path;
 * - no column anywhere in the database can hold key material;
 * - sign-in state is not in the backup: a web session created before it does not resolve after the
 *   restore, and the restored session tables are empty.
 *
 * Usage: `pnpm db:backup-restore-check` with `ADMIN_DATABASE_URL` (a superuser URL; any database on
 * the cluster) and, when the host's PostgreSQL client is older than the server, `GLANIS_PG_CLIENT_IMAGE`.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@glanis/api-contract";
import { ClinicianId, OrganizationId, type VersionId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { OrgSignerSealedFileLive } from "../crypto/org-signer-sealed-file";
import { makeSqlLayer } from "../db/database";
import { migrate } from "../db/migrate";
import { createNode, type GlanisNode } from "../node";
import { rowsOf } from "../repos/rows";
import { orgReadSnapshot, setOrgContext } from "../services/context";
import { verifyStoredIntegrity } from "../services/org-keys";
import { authenticateSession, createSession, DEFAULT_SESSION_POLICY } from "../services/sessions";
import { openMemoryWallet, runAdminPostgresSql } from "../test/testing";

const REPO = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../..");
const ADMIN = process.env.ADMIN_DATABASE_URL ?? "postgres://postgres:glanis@localhost:5432/postgres";
const PASSWORD = "glanis_backup_check";
const SOURCE_DB = "glanis_backup_source";
const RESTORED_DB = "glanis_backup_restored";
const ORGS = ["org-harbor", "org-northside"] as const;

const urlFor = (database: string, role?: string) => {
  const u = new URL(ADMIN);
  u.pathname = `/${database}`;
  if (role) {
    u.username = role;
    u.password = PASSWORD;
  }
  return u.toString();
};

const step = (message: string) => console.log(`\n▶ ${message}`);
const check = (ok: boolean, message: string) => {
  if (!ok) throw new Error(`FAILED: ${message}`);
  console.log(`  ✓ ${message}`);
};

const sqlAs = <A, E>(url: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(makeSqlLayer(url))));
const rows = <T extends object>(url: string, query: string) =>
  sqlAs(
    url,
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<T>(query).unprepared),
  );

/** The cluster roles of docs/deployment.md §3, plus the backup role of §5. */
async function provisionRoles() {
  await runAdminPostgresSql(ADMIN, [
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'glanis_lookup') THEN CREATE ROLE glanis_lookup NOLOGIN; END IF;
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'glanis_owner') THEN
         CREATE ROLE glanis_owner LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${PASSWORD}';
       END IF;
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'glanis_app') THEN
         CREATE ROLE glanis_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${PASSWORD}';
       END IF;
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'glanis_backup') THEN
         CREATE ROLE glanis_backup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${PASSWORD}';
       END IF;
       IF NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = 'glanis_lookup'::regrole AND member = 'glanis_owner'::regrole) THEN
         GRANT glanis_lookup TO glanis_owner WITH INHERIT FALSE, SET TRUE;
       END IF;
     END $$`,
    "GRANT pg_read_all_data TO glanis_backup",
  ]);
}

async function freshDatabase(name: string) {
  await runAdminPostgresSql(ADMIN, [
    `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`,
    `CREATE DATABASE ${name} OWNER glanis_owner`,
  ]);
}

/** The per-database grants of docs/deployment.md §3. A restore brings them back from the archive. */
async function grantRuntime(name: string) {
  await runAdminPostgresSql(urlFor(name), [
    "REVOKE CREATE ON SCHEMA public FROM PUBLIC",
    "GRANT USAGE ON SCHEMA public TO glanis_app",
    "ALTER DEFAULT PRIVILEGES FOR ROLE glanis_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO glanis_app",
    "ALTER DEFAULT PRIVILEGES FOR ROLE glanis_owner IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO glanis_app",
  ]);
}

const TENANT_TABLES = [
  "organizations",
  "organization_keys",
  "organization_key_rotations",
  "clinicians",
  "patients",
  "link_codes",
  "patient_links",
  "patient_key_history",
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
  "appointments",
  "schedule_templates",
  "scheduling_settings",
  "appointment_types",
  "appointment_status_events",
  "check_in_codes",
  "encounters",
  "encounter_addenda",
  "note_templates",
  "record_status_assertions",
  "clinical_settings",
  "report_sources",
  "external_reports",
  "report_decisions",
  "result_reviews",
  "result_holds",
  "follow_ups",
  "contact_attempts",
  "lab_orders",
];

/** Row counts and content digests of every tenant table, per organization, read under RLS. */
const fingerprint = (node: GlanisNode) =>
  node.runEffect(
    Effect.gen(function* () {
      const out: Record<string, string> = {};
      for (const org of ORGS) {
        yield* orgReadSnapshot(
          org,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            for (const table of TENANT_TABLES) {
              const [r] = yield* sql.unsafe<{ n: number; digest: string | null }>(
                `SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS digest FROM ${table} t`,
              ).unprepared;
              out[`${org}.${table}`] = `${r?.n}:${r?.digest ?? "-"}`;
            }
          }),
        );
      }
      return out;
    }),
  );

async function main() {
  const work = mkdtempSync(join(tmpdir(), "glanis-backup-"));
  const keyfile = join(work, "org-keys.sealed.json");
  const kek = new Uint8Array(32).fill(7);
  const signer = () => OrgSignerSealedFileLive({ path: keyfile, kekSource: { mode: "raw-kek", kek } });
  const dump = join(work, "glanis.dump");
  try {
    step("Provisioning roles and a source database (docs/deployment.md §3)");
    await provisionRoles();
    await freshDatabase(SOURCE_DB);
    await grantRuntime(SOURCE_DB);

    step("Populating the source through a node served as glanis_app");
    const source = await createNode({
      nodeId: "node-backup-check",
      databaseUrl: urlFor(SOURCE_DB, "glanis_app"),
      migrationDatabaseUrl: urlFor(SOURCE_DB, "glanis_owner"),
      requireIsolatedRuntimeRole: true,
      orgSignerLayer: signer(),
      seed: true,
    });
    const base = "https://node.backup.test";
    const fetch: typeof globalThis.fetch = (input, init) => source.fetch(new Request(input, init));
    const harbor = createClient({ baseUrl: base, token: "dev-okafor", fetch });
    const northside = createClient({ baseUrl: base, token: "dev-brandt", fetch });
    const wallet = await openMemoryWallet({ fetch });
    const a = await harbor.clinician.registerPatient({
      payload: { displayName: "Backup Patient", birthDate: "1970-03-04" },
    });
    await wallet.link(base, (await harbor.clinician.issueLinkCode({ params: { subject: a.subject } })).code);
    const versions: VersionId[] = [];
    for (const [category, title] of [
      ["allergies", "Penicillin allergy"],
      ["allergies", "Latex allergy"],
      ["medications", "Lisinopril 10 mg"],
      ["conditions", "Hypertension"],
    ] as const) {
      const d = await harbor.clinician.createDraft({
        params: { subject: a.subject },
        payload: { clientDraftId: globalThis.crypto.randomUUID(), category, labels: [], content: { title } },
      });
      versions.push(
        (await harbor.clinician.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } }))
          .header.body.versionId,
      );
    }
    await harbor.clinician.createDraft({
      params: { subject: a.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "conditions",
        labels: [],
        content: { title: "Unsigned draft", text: "in progress" },
      },
    });
    const b = await northside.clinician.registerPatient({
      payload: { displayName: "Backup Patient", birthDate: "1970-03-04" },
    });
    const admin = createClient({ baseUrl: base, token: "dev-admin", fetch });
    const type = await admin.scheduling.createAppointmentType({
      payload: { name: "Walk-in", active: true, patientBookable: false, durationMinutes: 15, noteTemplateId: null },
    });
    const visit = await northside.scheduling.walkIn({
      payload: {
        submissionId: crypto.randomUUID(),
        subject: b.subject,
        clinicianId: (await northside.clinician.me()).id,
        appointmentTypeId: type.id,
        reasonForVisit: "Restore test",
      },
    });
    await wallet.link(base, (await northside.clinician.issueLinkCode({ params: { subject: b.subject } })).code);
    const request = await northside.clinician.createAccessRequest({
      params: { subject: b.subject },
      payload: {
        categories: ["allergies"],
        sensitivityScopes: [],
        purpose: { code: "continuity-of-care", text: "Backup check" },
        requestedDurationDays: 30,
      },
    });
    await wallet.sync();
    await wallet.approve(request.id, { categories: ["allergies"], includeSensitive: [], durationDays: 30 });
    await wallet.sync();
    const opened = await northside.clinician.openReceived({ params: { versionId: versions[0] as VersionId } });
    check(
      opened.version.content.title === "Penicillin allergy",
      "the source serves a delivered record across organizations",
    );
    const withdrawn = wallet.records().find((r) => r.version.header.body.versionId === versions[1])?.version
      .header.body;
    if (!withdrawn) throw new Error("Missing second allergy");
    await harbor.encounters.retractRecord({
      params: { recordId: withdrawn.recordId },
      payload: { status: "entered-in-error", versionId: withdrawn.versionId, reason: "Backup check" },
    });
    await wallet.sync();
    const session = await source.runEffect(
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
    // Chart views are audited: read them before the fingerprint, so it covers their audit events.
    const sourceCharts = {
      harbor: await harbor.clinician.chart({ params: { subject: a.subject } }),
      northside: await northside.clinician.chart({ params: { subject: b.subject } }),
    };
    check(
      sourceCharts.northside.received.length === 1 && sourceCharts.northside.received[0]?.versionId === versions[0],
      "the receiving clinic applied the signed withdrawal",
    );
    const sourcePrint = await fingerprint(source);
    const populated = Object.entries(sourcePrint).filter(([, v]) => !v.startsWith("0:"));
    check(populated.length >= 20, `the source holds data in ${populated.length} organization tables`);
    await source.close();

    step("Backing up as glanis_backup (BYPASSRLS, read-only) with scripts/db/backup.sh");
    console.log(
      execFileSync(join(REPO, "scripts/db/backup.sh"), [urlFor(SOURCE_DB, "glanis_backup"), dump], {
        encoding: "utf8",
      }).trim(),
    );

    step("Restoring into a fresh database with scripts/db/restore.sh");
    await freshDatabase(RESTORED_DB);
    console.log(
      execFileSync(join(REPO, "scripts/db/restore.sh"), [dump, urlFor(RESTORED_DB)], { encoding: "utf8" }).trim(),
    );
    const restoredOwner = urlFor(RESTORED_DB, "glanis_owner");
    const restoredApp = urlFor(RESTORED_DB, "glanis_app");

    step("Verifying the restored database");
    const pending = await sqlAs(restoredOwner, migrate);
    check(pending.length === 0, "every migration is recorded: none left to apply");

    const restored = await createNode({
      nodeId: "node-backup-check",
      databaseUrl: restoredApp,
      skipMigrations: true,
      requireIsolatedRuntimeRole: true,
      orgSignerLayer: signer(),
    });
    try {
      check(true, "a node boots on the restore as the isolated glanis_app role with the same keyfile (custody check)");
      const restoredPrint = await fingerprint(restored);
      const compared = Object.keys(sourcePrint).filter((k) => !k.endsWith(".clinician_sessions"));
      const mismatched = compared.filter((k) => sourcePrint[k] !== restoredPrint[k]);
      check(
        mismatched.length === 0,
        `all ${compared.length} organization tables match the source row for row${mismatched.length ? ` (differs: ${mismatched.join(", ")})` : ""}`,
      );
      const sessionsBefore = ORGS.map((org) => sourcePrint[`${org}.clinician_sessions`] ?? "");
      const sessionsAfter = ORGS.map((org) => restoredPrint[`${org}.clinician_sessions`] ?? "");
      check(
        sessionsBefore.some((s) => !s.startsWith("0:")) && sessionsAfter.every((s) => s.startsWith("0:")),
        "web sessions are left out of the backup: the restored clinician_sessions table is empty",
      );
      for (const org of ORGS) {
        const report = await restored.runEffect(
          verifyStoredIntegrity(OrganizationId.make(org), org === "org-harbor" ? a.subject : b.subject),
        );
        const clean =
          report.auditChainBreakIndex === -1 &&
          report.invalidRecordVersions.length === 0 &&
          report.invalidGrants.length === 0 &&
          report.invalidRevocations.length === 0 &&
          report.invalidReceivedVersions.length === 0 &&
          report.invalidKeyHistory.length === 0 &&
          report.invalidAttachments === 0 &&
          !report.invalidLinkStatement;
        check(clean, `${org}: audit chain unbroken and every stored signature verifies`);
      }
      const rfetch: typeof globalThis.fetch = (input, init) => restored.fetch(new Request(input, init));
      const harborAfter = createClient({ baseUrl: base, token: "dev-okafor", fetch: rfetch });
      const northsideAfter = createClient({ baseUrl: base, token: "dev-brandt", fetch: rfetch });
      const chartA = await harborAfter.clinician.chart({ params: { subject: a.subject } });
      const chartB = await northsideAfter.clinician.chart({ params: { subject: b.subject } });
      check(
        JSON.stringify(chartA.records) === JSON.stringify(sourceCharts.harbor.records) &&
          JSON.stringify(chartA.drafts) === JSON.stringify(sourceCharts.harbor.drafts) &&
          JSON.stringify(chartB.grants) === JSON.stringify(sourceCharts.northside.grants) &&
          JSON.stringify(chartB.received) === JSON.stringify(sourceCharts.northside.received),
        "both charts (records, drafts, grants, received records) read back identically",
      );
      const restoredVisit = await northsideAfter.encounters.get({ params: { encounterId: visit.encounterId } });
      check(
        restoredVisit.appointmentId === visit.appointment.id && restoredVisit.rooming.chiefComplaint === "Restore test",
        "checked-in appointment and rooming draft restored together",
      );
      const reopened = await northsideAfter.clinician.openReceived({ params: { versionId: versions[0] as VersionId } });
      check(reopened.version.content.title === "Penicillin allergy", "a delivered record opens after the restore");
      const resumed = await restored.runEffect(
        Effect.result(authenticateSession(session.token, DEFAULT_SESSION_POLICY)),
      );
      check(resumed._tag === "Failure", "a web session from before the backup does not resolve after the restore");
    } finally {
      await restored.close();
    }

    // Row-level security, as the application role.
    for (const table of TENANT_TABLES) {
      const [r] = await rows<{ n: number }>(restoredApp, `SELECT count(*)::int AS n FROM ${table}`);
      if (r?.n !== 0)
        throw new Error(`FAILED: ${table} leaks ${r?.n} rows to glanis_app without an organization context`);
    }
    check(
      true,
      `glanis_app reads 0 rows from all ${TENANT_TABLES.length} tenant tables without an organization context`,
    );
    const crossTenant = await sqlAs(
      restoredApp,
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql.withTransaction(
          Effect.gen(function* () {
            yield* setOrgContext("org-northside");
            const own = rowsOf({ n: Schema.Int })(yield* sql`SELECT count(*)::int AS n FROM patients`);
            const harborRows = rowsOf({ n: Schema.Int })(
              yield* sql`SELECT count(*)::int AS n FROM record_versions WHERE organization_id = 'org-harbor'`,
            );
            return { own: own[0]?.n, harbor: harborRows[0]?.n };
          }),
        ),
      ),
    );
    check(
      crossTenant.own === 1 && crossTenant.harbor === 0,
      "with org-northside's context, glanis_app sees its own patient and none of org-harbor's records",
    );
    const unforced = await rows<{ table: string }>(
      restoredOwner,
      `SELECT c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND (EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped)
               OR c.relname = 'organizations')
          AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`,
    );
    check(unforced.length === 0, "row-level security is enabled and forced on every organization-keyed table");
    const definers = await rows<{
      name: string;
      owner: string;
      config: string[] | null;
      public_exec: boolean;
      app_exec: boolean;
    }>(
      restoredOwner,
      `SELECT p.proname AS name, p.proowner::regrole::text AS owner, p.proconfig AS config,
              EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_exec,
              has_function_privilege('glanis_app', p.oid, 'EXECUTE') AS app_exec
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prosecdef`,
    );
    const badDefiners = definers.filter(
      (f) =>
        f.owner !== "glanis_lookup" ||
        f.public_exec ||
        !f.app_exec ||
        JSON.stringify(f.config) !== JSON.stringify(["search_path=pg_catalog, public, pg_temp"]),
    );
    check(
      definers.length >= 12 && badDefiners.length === 0,
      `all ${definers.length} SECURITY DEFINER lookups belong to glanis_lookup, pin search_path and are not PUBLIC`,
    );
    const owned = await rows<{ n: number }>(
      restoredOwner,
      `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public' AND tableowner <> 'glanis_owner'`,
    );
    check(owned[0]?.n === 0, "every table is owned by glanis_owner, none by the application role");

    const keyColumns = await rows<{ column: string }>(
      urlFor(RESTORED_DB),
      `SELECT table_schema || '.' || table_name || '.' || column_name AS column FROM information_schema.columns
        WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
          AND column_name ~* '(secret_key|private_key|signing_key|secret_seed|signing_seed|private_seed|key_seed)'`,
    );
    check(keyColumns.length === 0, "no column in the restored database can hold key material");

    console.log("\nBACKUP/RESTORE CHECK OK");
  } finally {
    rmSync(work, { recursive: true, force: true });
    if (process.env.GLANIS_KEEP_BACKUP_DATABASES !== "1") {
      await runAdminPostgresSql(ADMIN, [
        `DROP DATABASE IF EXISTS ${SOURCE_DB} WITH (FORCE)`,
        `DROP DATABASE IF EXISTS ${RESTORED_DB} WITH (FORCE)`,
      ]).catch(() => undefined);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
