import { randomUUID } from "node:crypto";
import { BUILTIN_SOAP_TEMPLATE_ID } from "@glanis/api-contract";
import {
  type Grant,
  GrantId,
  type KeyId,
  OrganizationId,
  type PublicKey,
  type Signed,
  TAXONOMY_VERSION,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dueForExpiryForPatient, getGrant, insertGrant } from "../repos/consent";
import { type ClinicianPrincipal, orgRead, orgTransaction } from "../services/context";
import { checkInCode } from "../services/scheduling";
import { openMemoryWallet, runAdminPostgresSql, startTestNode, type TestNode } from "./testing";

let t: TestNode;
beforeEach(async () => {
  t = await startTestNode();
});
afterEach(() => t.close());

const harbor = () => t.clinician("dev-okafor");
const northside = () => t.clinician("dev-brandt");
const northsideAdmin = () => t.clinician("dev-admin");

function flattenPlanText(plan: unknown): string {
  return JSON.stringify(plan);
}

/** Runs `EXPLAIN (FORMAT JSON)` inside a read-only org transaction with `enable_seqscan = off` to verify indexability. */
async function explainInOrg(orgId: string, query: string, params: readonly unknown[] = []): Promise<string> {
  return t.node.runEffect(
    orgRead(
      orgId,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe("SET LOCAL enable_seqscan = off").unprepared;
        const rows = yield* sql.unsafe<{ "QUERY PLAN": unknown }>(`EXPLAIN (FORMAT JSON) ${query}`, params);
        return flattenPlanText(rows[0]?.["QUERY PLAN"]);
      }),
    ),
  );
}

describe("database read and write performance invariants", () => {
  it("uses dedicated indexes for all hot-path lookups, feed PK joins, and patient duplicate detection", async () => {
    const p = await harbor().clinician.registerPatient({
      payload: {
        displayName: "  Ada   Lovelace ",
        birthDate: "1985-12-10",
        mrn: "MRN-42",
        email: "Ada@Example.ORG",
        phone: "+1 (555) 234-5678",
      },
    });

    // 1. Trigger-maintained normalized columns match across whitespace, case, and phone formatting,
    //    and MRN collisions take priority over name/email/phone collisions.
    const dupPhone = await harbor()
      .clinician.registerPatient({
        payload: { displayName: "Different Person", birthDate: "1999-01-01", phone: "15552345678" },
      })
      .catch((e: unknown) => e);
    expect(String(dupPhone)).toMatch(/Possible duplicate/);

    const dupName = await harbor()
      .clinician.registerPatient({
        payload: { displayName: "ada lovelace", birthDate: "1985-12-10" },
      })
      .catch((e: unknown) => e);
    expect(String(dupName)).toMatch(/Possible duplicate/);

    const dupMrn = await harbor()
      .clinician.registerPatient({
        payload: {
          displayName: "ada lovelace",
          birthDate: "1985-12-10",
          mrn: "mrn-42",
          confirmDistinct: true,
        },
      })
      .catch((e: unknown) => e);
    expect(String(dupMrn)).toMatch(/MRN already assigned/);

    // S3: SQL lower() matches Unicode casefolding (e.g. Greek ΟΣ) identically across PGlite and PostgreSQL.
    await harbor().clinician.registerPatient({
      payload: { displayName: "ΝΙΚΟΣ ΟΣ", birthDate: "1988-03-14", mrn: "MRN-GR-1" },
    });
    const dupGreek = await harbor()
      .clinician.registerPatient({
        payload: { displayName: "ΝΙΚΟΣ ΟΣ", birthDate: "1988-03-14" },
      })
      .catch((e: unknown) => e);
    expect(String(dupGreek)).toMatch(/Possible duplicate/);

    // Seed enough patients and update planner stats so selectivity distinguishes multi-column indexes from org-only scans.
    for (let i = 0; i < 20; i++) {
      await harbor().clinician.registerPatient({
        payload: {
          displayName: `Patient ${i}`,
          birthDate: `1970-01-${String((i % 28) + 1).padStart(2, "0")}`,
          mrn: `MRN-SEED-${i}`,
          email: `patient${i}@example.org`,
          phone: `555100${String(i).padStart(4, "0")}`,
        },
      });
    }
    if (t.schema && process.env.TEST_DATABASE_URL) {
      await runAdminPostgresSql(process.env.TEST_DATABASE_URL, [`ANALYZE ${t.schema}.patients`]);
    } else {
      await t.node.runEffect(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe("ANALYZE patients").unprepared));
    }
    // 2. EXPLAIN checks confirm index usage (and zero unindexed bytea joins) on hot queries.
    const feedPlan = await explainInOrg(
      "org-harbor",
      `SELECT f.seq, f.kind, rv.header_signed_bytes, ae.preimage_bytes
         FROM feed_entries f
         LEFT JOIN record_versions rv
           ON f.version_id IS NOT NULL AND rv.organization_id = f.organization_id AND rv.version_id = f.version_id
         LEFT JOIN audit_events ae
           ON f.audit_seq IS NOT NULL AND ae.organization_id = f.organization_id AND ae.seq = f.audit_seq
        WHERE f.organization_id = $1 AND f.subject = $2 AND f.seq > 0
        ORDER BY f.seq LIMIT 500`,
      ["org-harbor", p.subject],
    );
    expect(feedPlan).toContain("feed_entries_pkey");
    expect(feedPlan).toContain("record_versions_pkey");
    expect(feedPlan).toContain("audit_events_pkey");

    const patientMatchPlan = await explainInOrg(
      "org-harbor",
      `SELECT "sameMrn", mrn FROM (
         (SELECT true AS "sameMrn", mrn FROM patients WHERE organization_id = $1 AND subject <> $2 AND mrn_norm = lower($3) LIMIT 1)
         UNION ALL
         (SELECT false AS "sameMrn", mrn FROM patients WHERE organization_id = $1 AND subject <> $2 AND display_name_norm = lower($4) AND birth_date = $5::date LIMIT 1)
         UNION ALL
         (SELECT false AS "sameMrn", mrn FROM patients WHERE organization_id = $1 AND subject <> $2 AND email_norm <> '' AND email_norm = lower($6) LIMIT 1)
         UNION ALL
         (SELECT false AS "sameMrn", mrn FROM patients WHERE organization_id = $1 AND subject <> $2 AND phone_digits <> '' AND phone_digits = $7 LIMIT 1)
       ) AS m ORDER BY "sameMrn" DESC LIMIT 1`,
      ["org-harbor", "other", "MRN-42", "Ada Lovelace", "1985-12-10", "Ada@Example.ORG", "15552345678"],
    );
    expect(patientMatchPlan).toContain("patients_local_mrn");
    expect(patientMatchPlan).toContain("patients_match_name_dob");
    expect(patientMatchPlan).toContain("patients_match_email");
    expect(patientMatchPlan).toContain("patients_match_phone");
    // Confirm all four predicates are pushed into Index Cond even under FORCE ROW LEVEL SECURITY.
    expect(patientMatchPlan).toContain("mrn_norm = 'mrn-42'");
    expect(patientMatchPlan).toContain("email_norm = 'ada@example.org'");

    const recordByIdPlan = await explainInOrg(
      "org-harbor",
      "SELECT header_signed_bytes FROM record_versions WHERE organization_id = $1 AND record_id = $2 ORDER BY signed_off_at, version_id",
      ["org-harbor", "rec-1"],
    );
    expect(recordByIdPlan).toContain("record_versions_record");

    const draftsPlan = await explainInOrg(
      "org-harbor",
      "SELECT id FROM drafts WHERE organization_id = $1 AND subject = $2 ORDER BY updated_at DESC",
      ["org-harbor", p.subject],
    );
    expect(draftsPlan).toContain("drafts_subject");

    const dueGrantsPlan = await explainInOrg(
      "org-harbor",
      `SELECT id FROM grants WHERE organization_id = $1 AND subject = $2 AND status = 'active' AND expires_at <= $3::timestamptz ORDER BY expires_at`,
      ["org-harbor", p.subject, t.clock.now().toISOString()],
    );
    expect(dueGrantsPlan).toContain("grants_active_subject_expiry");

    const statusByRecordPlan = await explainInOrg(
      "org-harbor",
      "SELECT id FROM record_status_assertions WHERE organization_id = $1 AND record_id = $2 ORDER BY issued_at, id",
      ["org-harbor", "rec-1"],
    );
    expect(statusByRecordPlan).toContain("record_status_record");

    const overlapPlan = await explainInOrg(
      "org-harbor",
      `SELECT id FROM appointments WHERE organization_id = $1 AND status IN ('scheduled', 'checked_in') AND start_at < $2::timestamptz AND end_at > $3::timestamptz AND clinician_id = $4`,
      ["org-harbor", "2026-06-15T12:00:00Z", "2026-06-15T11:00:00Z", "clin-okafor"],
    );
    expect(overlapPlan).toMatch(/appointments_active_(provider|org)_window/);

    // glanis_lookup_device runs as SECURITY DEFINER under glanis_lookup (USING true, no org predicate).
    const deviceSql = `EXPLAIN (FORMAT JSON)
      SELECT organization_id, subject FROM ${t.schema ? `${t.schema}.` : ""}patient_links
       WHERE device_token_hash = 'tok-hash' AND device_revoked_at IS NULL
      UNION ALL
      SELECT organization_id, subject FROM ${t.schema ? `${t.schema}.` : ""}patient_links
       WHERE recovery_token_hashes @> ARRAY['tok-hash'::text]
         AND cardinality(recovery_token_hashes) > 0
         AND device_token_hash <> 'tok-hash'
         AND device_revoked_at IS NULL
       LIMIT 1`;
    const deviceLookupPlan =
      t.schema && process.env.TEST_DATABASE_URL
        ? await Effect.runPromise(
            Effect.flatMap(SqlClient.SqlClient, (sql) =>
              sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql.unsafe("SET LOCAL ROLE glanis_lookup").unprepared;
                  yield* sql.unsafe("SET LOCAL enable_seqscan = off").unprepared;
                  const rows = yield* sql.unsafe<{ "QUERY PLAN": unknown }>(deviceSql).unprepared;
                  return flattenPlanText(rows[0]?.["QUERY PLAN"]);
                }),
              ),
            ).pipe(Effect.provide((await import("../db/database")).makeSqlLayer(process.env.TEST_DATABASE_URL))),
          )
        : await t.node.runEffect(
            orgRead(
              "org-harbor",
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql.unsafe("SET LOCAL enable_seqscan = off").unprepared;
                const rows = yield* sql.unsafe<{ "QUERY PLAN": unknown }>(deviceSql).unprepared;
                return flattenPlanText(rows[0]?.["QUERY PLAN"]);
              }),
            ),
          );
    expect(deviceLookupPlan).toContain("patient_links_device_token_hash_key");
    expect(deviceLookupPlan).toContain("patient_links_recovery_tokens");
  });

  it("batches multi-record delivery ingest, encounter sign-off, and avoids duplicate feed_entries storage", async () => {
    const pN = await northside().clinician.registerPatient({
      payload: { displayName: "Batch Patient", birthDate: "1980-05-05" },
    });
    const pH = await harbor().clinician.registerPatient({
      payload: { displayName: "Batch Patient", birthDate: "1980-05-05" },
    });
    const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch: t.fetch });
    await wallet.link(t.url, (await northside().clinician.issueLinkCode({ params: { subject: pN.subject } })).code);
    await wallet.link(t.url, (await harbor().clinician.issueLinkCode({ params: { subject: pH.subject } })).code);

    // Sign a multi-publication encounter (note + vitals + condition + medication + care plan) using publishBatch.
    const apptType = await northsideAdmin().scheduling.createAppointmentType({
      payload: {
        name: "Annual Visit",
        durationMinutes: 30,
        patientBookable: false,
        active: true,
        noteTemplateId: BUILTIN_SOAP_TEMPLATE_ID,
      },
    });
    const checkedIn = await northside().scheduling.walkIn({
      payload: {
        submissionId: randomUUID(),
        subject: pN.subject,
        clinicianId: (await northside().clinician.me()).id,
        appointmentTypeId: apptType.id,
        reasonForVisit: "Annual wellness exam",
      },
    });
    let enc = await northside().encounters.get({ params: { encounterId: checkedIn.encounterId } });
    enc = await northside().encounters.saveRooming({
      params: { encounterId: enc.id },
      payload: {
        expectedRevision: enc.revision,
        rooming: {
          ...enc.rooming,
          chiefComplaint: "Annual wellness exam",
          vitals: { systolicMmHg: 118, diastolicMmHg: 76, heartRateBpm: 68 },
        },
      },
    });
    enc = await northside().encounters.completeRooming({
      params: { encounterId: enc.id },
      payload: { expectedRevision: enc.revision },
    });
    enc = await northside().encounters.saveDocumentation({
      params: { encounterId: enc.id },
      payload: {
        expectedRevision: enc.revision,
        documentation: {
          ...enc.documentation,
          sections: enc.documentation.sections.map((s) => ({ ...s, text: `${s.title} complete` })),
          diagnoses: [
            {
              title: "Essential hypertension",
              primary: true,
              code: { system: "http://hl7.org/fhir/sid/icd-10-cm", code: "I10", display: "Essential hypertension" },
              addToProblemList: true,
            },
          ],
          medicationChanges: [
            {
              action: "start",
              title: "Lisinopril 10 mg",
              code: {
                system: "http://www.nlm.nih.gov/research/umls/rxnorm",
                code: "314076",
                display: "Lisinopril 10 MG",
              },
            },
          ],
          carePlan: "Low sodium diet and follow-up in 3 months",
        },
      },
    });
    const signed = await northside().encounters.sign({
      params: { encounterId: enc.id },
      payload: { expectedRevision: enc.revision, reviewedVersions: [] },
    });
    expect(signed.published.length).toBeGreaterThanOrEqual(4);

    // Feed entries for record-version and audit-event reference their source tables by PK and store NULL payload.
    const feedCheck = await t.node.runEffect(
      orgRead(
        "org-northside",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql<{
              kind: string;
              has_payload: boolean;
              has_signed: boolean;
              has_version: boolean;
              has_audit: boolean;
            }>`
              SELECT kind,
                     payload IS NOT NULL AS has_payload,
                     signed_bytes IS NOT NULL AS has_signed,
                     version_id IS NOT NULL AS has_version,
                     audit_seq IS NOT NULL AS has_audit
                FROM feed_entries
               WHERE organization_id = 'org-northside' AND subject = ${pN.subject}
            `,
        ),
      ),
    );
    const rvEntries = feedCheck.filter((r) => r.kind === "record-version");
    expect(rvEntries.length).toBe(signed.published.length);
    for (const r of rvEntries) {
      expect(r.has_payload).toBe(false);
      expect(r.has_signed).toBe(false);
      expect(r.has_version).toBe(true);
    }
    const auditEntries = feedCheck.filter((r) => r.kind === "audit-event");
    expect(auditEntries.length).toBeGreaterThan(0);
    for (const r of auditEntries) {
      expect(r.has_payload).toBe(false);
      expect(r.has_audit).toBe(true);
    }

    // Sync all published versions to wallet and share them in one batch to Harbor.
    await wallet.sync();
    expect(wallet.records().length).toBe(signed.published.length);
    const grantId = await wallet.share(
      "org-harbor",
      {
        categories: ["encounters", "vitals", "conditions", "medications", "care-plan"],
        includeSensitive: [],
        durationDays: 14,
      },
      { code: "continuity-of-care", text: "Batch transfer" },
    );
    const harborChart = await harbor().clinician.chart({ params: { subject: pH.subject } });
    expect(harborChart.received.length).toBe(signed.published.length);

    // Revoking the grant reconciles (deletes unaccessed copies) in a single batched pass.
    await wallet.revoke(grantId);
    const afterRevoke = await harbor().clinician.chart({ params: { subject: pH.subject } });
    expect(afterRevoke.received).toHaveLength(0);
    await wallet.close();
  });

  it("does not contend on audit_heads for non-audited scheduling writes", async () => {
    const p = await northside().clinician.registerPatient({
      payload: { displayName: "Schedule Patient", birthDate: "1992-04-12" },
    });
    const apptType = await northsideAdmin().scheduling.createAppointmentType({
      payload: {
        name: "Follow-up",
        durationMinutes: 20,
        patientBookable: true,
        active: true,
        noteTemplateId: null,
      },
    });
    const clinicianId = (await northside().clinician.me()).id;
    const start = new Date(t.clock.now().getTime() + 2 * 60 * 60 * 1000).toISOString();

    const auditSeqBefore = await t.node.runEffect(
      orgRead(
        OrganizationId.make("org-northside"),
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ seq: number | bigint }>`SELECT seq FROM audit_heads WHERE organization_id = 'org-northside'`,
        ),
      ),
    );
    const booked = await northside().scheduling.book({
      payload: { subject: p.subject, clinicianId, appointmentTypeId: apptType.id, start },
    });
    const code = await northside().scheduling.checkInCode();
    expect(code.code).toMatch(/^\d{6}$/);
    const cancelled = await northside().scheduling.cancel({
      params: { appointmentId: booked.id },
      payload: { expectedRevision: booked.revision, reason: "Patient rescheduled" },
    });
    expect(cancelled.status).toBe("cancelled");

    const auditSeqAfter = await t.node.runEffect(
      orgRead(
        OrganizationId.make("org-northside"),
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ seq: number | bigint }>`SELECT seq FROM audit_heads WHERE organization_id = 'org-northside'`,
        ),
      ),
    );
    expect(Number(auditSeqAfter[0]?.seq)).toBe(Number(auditSeqBefore[0]?.seq));

    // S1, S4, S6 on real PostgreSQL: concurrent check-in codes return the same code, concurrent duplicate
    // appointment type creation returns 409 (not 500), and booking waits on concurrent actor suspension.
    if (t.node.driver === "postgres") {
      // S1: Concurrent first requests for a day's check-in code return the identical persisted code.
      const tomorrow = new Date(t.clock.now().getTime() + 24 * 60 * 60 * 1000);
      t.clock.set(tomorrow);
      const codes = await Promise.all([
        northside().scheduling.checkInCode(),
        northside().scheduling.checkInCode(),
        northside().scheduling.checkInCode(),
      ]);
      expect(new Set(codes.map((c) => c.code)).size).toBe(1);

      // S6: Concurrent appointment type creation with the same name produces one 200 and one 409 Conflict (never 500).
      const typeResults = await Promise.allSettled([
        northsideAdmin().scheduling.createAppointmentType({
          payload: {
            name: "Race Type",
            durationMinutes: 15,
            patientBookable: true,
            active: true,
            noteTemplateId: null,
          },
        }),
        northsideAdmin().scheduling.createAppointmentType({
          payload: {
            name: "race type",
            durationMinutes: 15,
            patientBookable: true,
            active: true,
            noteTemplateId: null,
          },
        }),
      ]);
      const fulfilled = typeResults.filter((r) => r.status === "fulfilled");
      const rejected = typeResults.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason?.status).toBe(409);

      // Concurrent scheduling write succeeds WHILE another transaction holds audit_heads FOR UPDATE.
      let releaseAuditLock!: () => void;
      const holdPromise = new Promise<void>((resolve) => {
        releaseAuditLock = resolve;
      });
      let lockAcquired!: () => void;
      const lockReady = new Promise<void>((resolve) => {
        lockAcquired = resolve;
      });
      const holder = t.node.runEffect(
        orgTransaction(
          OrganizationId.make("org-northside"),
          Effect.promise(async () => {
            lockAcquired();
            await holdPromise;
          }),
        ),
      );
      await lockReady;
      try {
        const start2 = new Date(t.clock.now().getTime() + 4 * 60 * 60 * 1000).toISOString();
        const concurrentBook = await northside().scheduling.book({
          payload: { subject: p.subject, clinicianId, appointmentTypeId: apptType.id, start: start2 },
        });
        expect(concurrentBook.status).toBe("scheduled");
      } finally {
        releaseAuditLock();
        await holder;
      }

      // S4: A booking starting while an in-flight suspension holds clinicians FOR UPDATE blocks on FOR SHARE
      // and fails with 403 once the suspension commits (never committing after suspension).
      const desk = t.clinician("dev-desk");
      const deskId = (await desk.clinician.me()).id;
      let releaseSuspend!: () => void;
      const suspendGate = new Promise<void>((resolve) => {
        releaseSuspend = resolve;
      });
      let suspendLocked!: () => void;
      const suspendReady = new Promise<void>((resolve) => {
        suspendLocked = resolve;
      });
      const suspendTx = t.node.runEffect(
        orgTransaction(
          OrganizationId.make("org-northside"),
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`SELECT 1 FROM clinicians WHERE organization_id = 'org-northside' AND id = ${deskId} FOR UPDATE`;
            yield* sql`UPDATE clinicians SET active = false WHERE organization_id = 'org-northside' AND id = ${deskId}`;
            suspendLocked();
            yield* Effect.promise(() => suspendGate);
          }),
        ),
      );
      await suspendReady;
      const start3 = new Date(t.clock.now().getTime() + 6 * 60 * 60 * 1000).toISOString();
      let pendingBook: Promise<unknown>;
      try {
        pendingBook = desk.scheduling
          .book({
            payload: { subject: p.subject, clinicianId, appointmentTypeId: apptType.id, start: start3 },
          })
          .catch((e: unknown) => e);
        // Deterministically wait until PostgreSQL reports the booking blocked on clinicians FOR SHARE.
        const deadline = Date.now() + 3_000;
        let blocked = false;
        while (!blocked && Date.now() < deadline) {
          blocked = await t.node.runEffect(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const rows = yield* sql`
                SELECT 1 FROM pg_stat_activity
                 WHERE wait_event_type = 'Lock' AND query LIKE '%FROM clinicians%FOR SHARE%'
              `;
              return rows.length > 0;
            }),
          );
          if (!blocked) await new Promise((r) => setTimeout(r, 10));
        }
        expect(blocked).toBe(true);
      } finally {
        releaseSuspend();
        await suspendTx;
      }
      const bookResult = (await pendingBook) as { status?: number };
      expect(bookResult?.status).toBe(403);
    }
  });

  it("rechecks actor authority on existing check-in codes and aligns grant expiry precision with Date.parse", async () => {
    // 1. Existing daily check-in code must still reject a principal suspended after admission.
    const deskMe = await t.clinician("dev-desk").clinician.me();
    const firstCode = await northside().scheduling.checkInCode();
    expect(firstCode.code).toMatch(/^\d{6}$/);

    const stalePrincipal: ClinicianPrincipal = {
      kind: "clinician",
      clinicianId: deskMe.id,
      organizationId: OrganizationId.make("org-northside"),
      displayName: deskMe.displayName,
      role: deskMe.role,
    };
    const activeRead = await t.node.runEffect(checkInCode(stalePrincipal));
    expect(activeRead.code).toBe(firstCode.code);

    await northsideAdmin().practice.updateStaff({
      params: { id: deskMe.id },
      payload: { role: "receptionist", previousRole: "receptionist", active: false, previousActive: true },
    });
    await expect(t.node.runEffect(checkInCode(stalePrincipal))).rejects.toThrow(/Staff authorization changed/);

    // 2. Indexed expires_at matches Date.parse millisecond precision while keeping signed bytes intact.
    const p = await harbor().clinician.registerPatient({
      payload: { displayName: "Expiry Precision", birthDate: "1990-01-01" },
    });
    const orgId = OrganizationId.make("org-harbor");
    const subMsExpiry = "2026-12-13T12:00:00.0001Z";
    const nextMsExpiry = "2026-12-13T12:00:00.001Z";
    const makeGrant = (id: string, expiresAt: string): Signed<Grant> => ({
      body: {
        type: "grant",
        id: GrantId.make(id),
        patientRef: p.subject,
        grantee: { organizationId: orgId },
        categories: ["conditions"],
        includeSensitive: [],
        taxonomyVersion: TAXONOMY_VERSION,
        purpose: { code: "continuity-of-care", text: "care" },
        issuedAt: "2026-12-13T11:00:00.000Z",
        expiresAt,
      },
      signatures: [],
    });
    const accepted = { signerKey: "pk-test" as PublicKey, signerKeyId: "kid-test" as KeyId, linkGeneration: 1 };
    await t.node.runEffect(
      orgTransaction(
        orgId,
        Effect.gen(function* () {
          yield* insertGrant(makeGrant("grant-sub-ms", subMsExpiry), "2026-12-13T11:00:00.000Z", accepted);
          yield* insertGrant(makeGrant("grant-next-ms", nextMsExpiry), "2026-12-13T11:00:00.000Z", accepted);
        }),
      ),
    );
    const due = await t.node.runEffect(
      orgRead(orgId, dueForExpiryForPatient(orgId, p.subject, "2026-12-13T12:00:00.000Z")),
    );
    expect(due).toEqual([GrantId.make("grant-sub-ms")]);
    const stored = await t.node.runEffect(orgRead(orgId, getGrant(orgId, "grant-sub-ms")));
    expect(stored?.grant.body.expiresAt).toBe(subMsExpiry);
  });
});
