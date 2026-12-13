import {
  type KeyId,
  type LinkStatement,
  type OrganizationId,
  type PublicKey,
  type Signed,
  type Subject,
  signingInput,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { initFeedHead } from "./feed";
import { fromSignedBytes, iso, isoOrNull, json, toUint8Array } from "./rows";

export interface Patient {
  readonly subject: Subject;
  readonly displayName: string;
  readonly birthDate: string;
  readonly mrn: string;
  readonly phone: string;
  readonly email: string;
  readonly revision: number;
  readonly linked: boolean;
  readonly linkGeneration: number | null;
  readonly deviceRevokedAt: string | null;
  readonly createdAt: string;
}

/** Lightweight link view without `link_statement` bytes/signatures (saves ~7 KB + JSON parse per call). */
export interface PatientLinkAuth {
  readonly organizationId: OrganizationId;
  readonly subject: Subject;
  readonly patientKey: PublicKey;
  readonly patientKeyId: KeyId;
  readonly linkGeneration: number;
  readonly deviceTokenHash: string;
  readonly recoveryTokenHashes: readonly string[];
  readonly deviceRevokedAt: string | null;
}

export interface PatientLink extends PatientLinkAuth {
  readonly linkStatement: Signed<LinkStatement>;
  readonly linkStatementSignedBytes: Uint8Array;
  readonly linkStatementSignatures: Signed<LinkStatement>["signatures"];
}

/** True when `tokenHash` matches the link's primary or recovery device credential hash. */
export const isValidDeviceTokenHash = (
  link: Pick<PatientLinkAuth, "deviceTokenHash" | "recoveryTokenHashes">,
  tokenHash: string,
): boolean => link.deviceTokenHash === tokenHash || link.recoveryTokenHashes.includes(tokenHash);

export interface DeviceLookup {
  readonly organizationId: OrganizationId;
  readonly subject: Subject;
  readonly patientKey: PublicKey;
  readonly patientKeyId: KeyId;
  readonly linkGeneration: number;
}

interface PatientDetails {
  readonly organizationId: string;
  readonly subject: string;
  readonly displayName: string;
  readonly birthDate: string;
  readonly mrn: string;
  readonly phone: string;
  readonly email: string;
}

/**
 * Index-backed duplicate patient check: uses SQL `lower()` on bind parameters so case-folding
 * matches the stored normalized columns identically across PostgreSQL and PGlite, and orders
 * the bounded candidate set so an MRN collision always takes priority.
 */
export const findPatientMatch = (
  { organizationId, subject, mrn, displayName, birthDate, email }: PatientDetails,
  digits: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const normName = displayName.trim().replace(/\s+/g, " ");
    const branches = [
      sql`(
        SELECT true AS "sameMrn", mrn FROM patients
         WHERE organization_id = ${organizationId} AND subject <> ${subject} AND mrn_norm = lower(${mrn})
         LIMIT 1
      )`,
      sql`(
        SELECT false AS "sameMrn", mrn FROM patients
         WHERE organization_id = ${organizationId} AND subject <> ${subject}
           AND display_name_norm = lower(${normName}) AND birth_date = ${birthDate}::date
         LIMIT 1
      )`,
    ];
    if (email !== "") {
      branches.push(
        sql`(
          SELECT false AS "sameMrn", mrn FROM patients
           WHERE organization_id = ${organizationId} AND subject <> ${subject}
             AND email_norm <> '' AND email_norm = lower(${email})
           LIMIT 1
        )`,
      );
    }
    if (digits !== "") {
      branches.push(
        sql`(
          SELECT false AS "sameMrn", mrn FROM patients
           WHERE organization_id = ${organizationId} AND subject <> ${subject}
             AND phone_digits <> '' AND phone_digits = ${digits}
           LIMIT 1
        )`,
      );
    }
    const union = branches.reduce((acc, branch) => sql`${acc} UNION ALL ${branch}`);
    const matches = yield* sql<{ sameMrn: boolean; mrn: string }>`
      SELECT "sameMrn", mrn FROM (${union}) AS m ORDER BY "sameMrn" DESC LIMIT 1
    `;
    return matches[0];
  });

export const updatePatient = ({ organizationId, subject, mrn, displayName, birthDate, email, phone }: PatientDetails) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE patients SET display_name=${displayName},birth_date=${birthDate}::date,mrn=${mrn},phone=${phone},email=${email},revision=revision+1
 WHERE organization_id=${organizationId} AND subject=${subject}`;
  });

export const insertPatient = (
  p: PatientDetails & { readonly createdAt: string },
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO patients (organization_id, subject, display_name, birth_date, mrn, phone, email, created_at)
      VALUES (${p.organizationId}, ${p.subject}, ${p.displayName}, ${p.birthDate}::date, ${p.mrn}, ${p.phone}, ${p.email}, ${p.createdAt}::timestamptz)
    `;
    yield* initFeedHead(p.organizationId, p.subject);
  });

interface PatientRow {
  subject: Subject;
  displayName: string;
  birthDate: string;
  mrn: string;
  phone: string;
  email: string;
  revision: number;
  linked: boolean;
  linkGeneration: number | null;
  deviceRevokedAt: Date | string | null;
  createdAt: Date | string;
}

const toPatient = (r: PatientRow): Patient => ({
  subject: r.subject,
  displayName: r.displayName,
  birthDate: r.birthDate,
  mrn: r.mrn,
  phone: r.phone,
  email: r.email,
  revision: r.revision,
  linked: r.linked,
  linkGeneration: r.linkGeneration === null ? null : Number(r.linkGeneration),
  deviceRevokedAt: isoOrNull(r.deviceRevokedAt),
  createdAt: iso(r.createdAt),
});

export const listPatients = (organizationId: string): Effect.Effect<Patient[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<PatientRow>`
      SELECT p.subject, p.mrn, p.phone, p.email, p.revision, p.display_name AS "displayName", p.birth_date::text AS "birthDate",
             (l.subject IS NOT NULL) AS linked, l.link_generation AS "linkGeneration",
             l.device_revoked_at AS "deviceRevokedAt", p.created_at AS "createdAt"
        FROM patients p
        LEFT JOIN patient_links l ON l.organization_id = p.organization_id AND l.subject = p.subject
       WHERE p.organization_id = ${organizationId}
       ORDER BY p.display_name
    `;
    return rows.map(toPatient);
  });

export const getPatient = (
  organizationId: string,
  subject: string,
): Effect.Effect<Patient | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<PatientRow>`
      SELECT p.subject, p.mrn, p.phone, p.email, p.revision, p.display_name AS "displayName", p.birth_date::text AS "birthDate",
             (l.subject IS NOT NULL) AS linked, l.link_generation AS "linkGeneration",
             l.device_revoked_at AS "deviceRevokedAt", p.created_at AS "createdAt"
        FROM patients p
        LEFT JOIN patient_links l ON l.organization_id = p.organization_id AND l.subject = p.subject
       WHERE p.organization_id = ${organizationId} AND p.subject = ${subject}
    `;
    return rows[0] ? toPatient(rows[0]) : undefined;
  });

/** A link code links a new patient; a re-link code transfers an existing link to a new key. */
export type LinkCodePurpose = "link" | "relink";

export const insertLinkCode = (c: {
  readonly codeHash: string;
  readonly organizationId: string;
  readonly subject: string;
  readonly expiresAt: string;
  readonly purpose: LinkCodePurpose;
  /** Re-link codes only: the link generation the code was issued for. */
  readonly linkGeneration: number | null;
}): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO link_codes (code_hash, organization_id, subject, expires_at, purpose, link_generation)
      VALUES (${c.codeHash}, ${c.organizationId}, ${c.subject}, ${c.expiresAt}::timestamptz,
              ${c.purpose}, ${c.linkGeneration})
    `),
  );

/** Pre-organization link code lookup via SECURITY DEFINER (returns only org + subject). */
export const lookupLinkCodeOrg = (
  codeHash: string,
): Effect.Effect<{ organizationId: OrganizationId; subject: Subject } | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ organization_id: OrganizationId; subject: Subject }>`
      SELECT organization_id, subject FROM glanis_lookup_link_code(${codeHash})
    `;
    const r = rows[0];
    return r ? { organizationId: r.organization_id, subject: r.subject } : undefined;
  });

export interface LinkCodeRow {
  organization_id: OrganizationId;
  subject: Subject;
  expires_at: Date | string;
  used_at: Date | string | null;
  purpose: LinkCodePurpose;
  link_generation: number | null;
}

/** Returns a link code inside its organization's RLS transaction, locked `FOR UPDATE` unless `lock` is false. */
export const lockLinkCode = (
  organizationId: string,
  codeHash: string,
  lock = true,
): Effect.Effect<LinkCodeRow | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<LinkCodeRow>(
      `SELECT organization_id, subject, expires_at, used_at, purpose, link_generation
         FROM link_codes
        WHERE organization_id = $1 AND code_hash = $2${lock ? " FOR UPDATE" : ""}`,
      [organizationId, codeHash],
    );
    const r = rows[0];
    return r ? { ...r, link_generation: r.link_generation === null ? null : Number(r.link_generation) } : undefined;
  });

export const markLinkCodeUsed = (
  organizationId: string,
  codeHash: string,
  at: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE link_codes SET used_at = ${at}::timestamptz
       WHERE organization_id = ${organizationId} AND code_hash = ${codeHash}
    `),
  );

export const insertLink = (l: {
  readonly organizationId: OrganizationId;
  readonly subject: Subject;
  readonly patientKey: PublicKey;
  readonly patientKeyId: KeyId;
  readonly linkStatement: Signed<LinkStatement>;
  readonly deviceTokenHash: string;
  readonly linkedAt: string;
}): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const signedBytes = signingInput(l.linkStatement.body);
    yield* sql`
      INSERT INTO patient_links
        (organization_id, subject, patient_key, patient_key_id, link_generation,
         link_statement_signed_bytes, link_statement_signatures,
         device_token_hash, linked_at)
      VALUES
        (${l.organizationId}, ${l.subject}, ${l.patientKey}, ${l.patientKeyId}, 1,
         ${signedBytes}, ${json(l.linkStatement.signatures)}::jsonb,
         ${l.deviceTokenHash}, ${l.linkedAt}::timestamptz)
    `;
  });

const toLink = (r: {
  organizationId: OrganizationId;
  subject: Subject;
  patientKey: PublicKey;
  patientKeyId: KeyId;
  linkGeneration: number;
  linkStatementSignedBytes: Uint8Array;
  linkStatementSignatures: Signed<LinkStatement>["signatures"];
  deviceTokenHash: string;
  recoveryTokenHashes: readonly string[] | null;
  deviceRevokedAt: Date | string | null;
}): PatientLink => ({
  organizationId: r.organizationId,
  subject: r.subject,
  patientKey: r.patientKey,
  patientKeyId: r.patientKeyId,
  linkGeneration: Number(r.linkGeneration),
  // Rebuilt from the stored signed bytes; the jsonb column is a query projection only.
  linkStatement: fromSignedBytes<LinkStatement>(
    r.linkStatementSignedBytes,
    r.linkStatementSignatures,
    "link-statement",
  ),
  linkStatementSignedBytes: toUint8Array(r.linkStatementSignedBytes),
  linkStatementSignatures: r.linkStatementSignatures,
  deviceTokenHash: r.deviceTokenHash,
  recoveryTokenHashes: r.recoveryTokenHashes ?? [],
  deviceRevokedAt: isoOrNull(r.deviceRevokedAt),
});

/**
 * Lightweight link lookup skipping `link_statement_signed_bytes` and `link_statement_signatures`.
 * Use for device credential re-verification, key checks, and link generation locks.
 */
export const getLinkAuth = (
  organizationId: string,
  subject: string,
  opts: { readonly lock?: "share" | "update" } = {},
): Effect.Effect<PatientLinkAuth | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const lockClause = opts.lock === "update" ? " FOR UPDATE" : opts.lock === "share" ? " FOR SHARE" : "";
    const rows = yield* sql.unsafe<{
      organizationId: OrganizationId;
      subject: Subject;
      patientKey: PublicKey;
      patientKeyId: KeyId;
      linkGeneration: number;
      deviceTokenHash: string;
      recoveryTokenHashes: readonly string[] | null;
      deviceRevokedAt: Date | string | null;
    }>(
      `SELECT organization_id AS "organizationId", subject, patient_key AS "patientKey",
              patient_key_id AS "patientKeyId", link_generation AS "linkGeneration",
              device_token_hash AS "deviceTokenHash",
              recovery_token_hashes AS "recoveryTokenHashes",
              device_revoked_at AS "deviceRevokedAt"
         FROM patient_links
        WHERE organization_id = $1 AND subject = $2${lockClause}`,
      [organizationId, subject],
    );
    const r = rows[0];
    return r
      ? {
          organizationId: r.organizationId,
          subject: r.subject,
          patientKey: r.patientKey,
          patientKeyId: r.patientKeyId,
          linkGeneration: Number(r.linkGeneration),
          deviceTokenHash: r.deviceTokenHash,
          recoveryTokenHashes: r.recoveryTokenHashes ?? [],
          deviceRevokedAt: isoOrNull(r.deviceRevokedAt),
        }
      : undefined;
  });

export const hasLink = (
  organizationId: string,
  subject: string,
): Effect.Effect<boolean, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`SELECT 1 FROM patient_links WHERE organization_id = ${organizationId} AND subject = ${subject}`,
      (rows) => rows.length > 0,
    ),
  );

export const getLink = (
  organizationId: string,
  subject: string,
  opts: { readonly lock?: "share" | "update" } = {},
): Effect.Effect<PatientLink | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const lockClause = opts.lock === "update" ? " FOR UPDATE" : opts.lock === "share" ? " FOR SHARE" : "";
    const rows = yield* sql.unsafe<{
      organizationId: OrganizationId;
      subject: Subject;
      patientKey: PublicKey;
      patientKeyId: KeyId;
      linkGeneration: number;
      linkStatementSignedBytes: Uint8Array;
      linkStatementSignatures: Signed<LinkStatement>["signatures"];
      deviceTokenHash: string;
      recoveryTokenHashes: readonly string[] | null;
      deviceRevokedAt: Date | string | null;
    }>(
      `SELECT organization_id AS "organizationId", subject, patient_key AS "patientKey",
              patient_key_id AS "patientKeyId", link_generation AS "linkGeneration",
              link_statement_signed_bytes AS "linkStatementSignedBytes",
              link_statement_signatures AS "linkStatementSignatures",
              device_token_hash AS "deviceTokenHash",
              recovery_token_hashes AS "recoveryTokenHashes",
              device_revoked_at AS "deviceRevokedAt"
         FROM patient_links
        WHERE organization_id = $1 AND subject = $2${lockClause}`,
      [organizationId, subject],
    );
    return rows[0] ? toLink(rows[0]) : undefined;
  });

/**
 * Moves a link to a new patient key: keeps the retired key and its statement in
 * `patient_key_history`, then rebinds the link at the next generation with a new device credential,
 * which revokes every earlier one. Runs in the organization transaction, with the link locked.
 */
export const rotateLink = (r: {
  readonly current: PatientLink;
  readonly linkedAt: string;
  readonly retiredAt: string;
  readonly rotationSignedBytes: Uint8Array;
  readonly rotationSignatures: readonly unknown[];
  readonly patientKey: PublicKey;
  readonly patientKeyId: KeyId;
  readonly linkStatement: Signed<LinkStatement>;
  readonly deviceTokenHash: string;
}): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const c = r.current;
    yield* sql`
      INSERT INTO patient_key_history
        (organization_id, subject, link_generation, patient_key, patient_key_id,
         link_statement_signed_bytes, link_statement_signatures, linked_at, retired_at,
         rotation_signed_bytes, rotation_signatures)
      SELECT organization_id, subject, link_generation, patient_key, patient_key_id,
             link_statement_signed_bytes, link_statement_signatures, linked_at, ${r.retiredAt}::timestamptz,
             ${r.rotationSignedBytes}, ${json(r.rotationSignatures)}::jsonb
        FROM patient_links
       WHERE organization_id = ${c.organizationId} AND subject = ${c.subject}
    `;
    const signedBytes = signingInput(r.linkStatement.body);
    yield* sql`
      UPDATE patient_links
         SET patient_key = ${r.patientKey},
             patient_key_id = ${r.patientKeyId},
             link_generation = ${c.linkGeneration + 1},
             link_statement_signed_bytes = ${signedBytes},
             link_statement_signatures = ${json(r.linkStatement.signatures)}::jsonb,
             device_token_hash = ${r.deviceTokenHash},
             recovery_token_hashes = '{}',
             device_revoked_at = NULL,
             linked_at = ${r.linkedAt}::timestamptz
       WHERE organization_id = ${c.organizationId} AND subject = ${c.subject}
         AND link_generation = ${c.linkGeneration}
    `;
  });

/** Revokes all device credentials (primary + recovery) for a link (remote kill). Requires org RLS context. */
export const revokeDeviceToken = (
  organizationId: string,
  subject: string,
  at: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE patient_links
         SET device_revoked_at = ${at}::timestamptz,
             recovery_token_hashes = '{}'
       WHERE organization_id = ${organizationId} AND subject = ${subject}
    `),
  );

/**
 * Records a hashed recovery device token on the current unrevoked link without overwriting
 * `device_token_hash`, so overlapping re-link recovery retries across processes never invalidate
 * an earlier in-flight response.
 */
export const addRecoveryDeviceToken = (
  organizationId: string,
  subject: string,
  linkGeneration: number,
  deviceTokenHash: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE patient_links
         SET recovery_token_hashes = (
           CASE
             WHEN ${deviceTokenHash} = ANY(recovery_token_hashes) THEN recovery_token_hashes
             ELSE (ARRAY[${deviceTokenHash}] || recovery_token_hashes)[1:16]
           END
         )
       WHERE organization_id = ${organizationId} AND subject = ${subject}
         AND link_generation = ${linkGeneration} AND device_revoked_at IS NULL
    `),
  );

export interface PatientKeyHistoryEntry {
  readonly linkGeneration: number;
  readonly patientKey: PublicKey;
  readonly patientKeyId: KeyId;
  readonly linkStatement: Signed<LinkStatement>;
}

/** Ordered historical link bindings for one patient inside the organization's RLS context. */
export const listPatientKeyHistory = (
  organizationId: string,
  subject: string,
): Effect.Effect<PatientKeyHistoryEntry[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      linkGeneration: number;
      patientKey: PublicKey;
      patientKeyId: KeyId;
      linkStatementSignedBytes: Uint8Array;
      linkStatementSignatures: Signed<LinkStatement>["signatures"];
    }>`
      SELECT link_generation AS "linkGeneration",
             patient_key AS "patientKey",
             patient_key_id AS "patientKeyId",
             link_statement_signed_bytes AS "linkStatementSignedBytes",
             link_statement_signatures AS "linkStatementSignatures"
        FROM patient_key_history
       WHERE organization_id = ${organizationId} AND subject = ${subject}
       ORDER BY link_generation
    `;
    return rows.map((r) => ({
      linkGeneration: Number(r.linkGeneration),
      patientKey: r.patientKey,
      patientKeyId: r.patientKeyId,
      linkStatement: fromSignedBytes<LinkStatement>(
        r.linkStatementSignedBytes,
        r.linkStatementSignatures,
        "link-statement",
      ),
    }));
  });

/**
 * Transaction-scoped advisory lock keyed by patient key ID so the cross-organization key-reuse
 * check and subsequent insert/rotation are atomic even across concurrent rotations.
 */
export const lockPatientKey = (patientKeyId: KeyId): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      SELECT pg_advisory_xact_lock(
        hashtext('glanis:pk:1:' || ${patientKeyId}),
        hashtext('glanis:pk:2:' || ${patientKeyId})
      )
    `),
  );

/** Pre-organization device credential lookup via SECURITY DEFINER. */
export const linkByDeviceTokenHash = (
  tokenHash: string,
): Effect.Effect<DeviceLookup | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      organization_id: OrganizationId;
      subject: Subject;
      patient_key: PublicKey;
      patient_key_id: KeyId;
      link_generation: number;
    }>`
      SELECT organization_id, subject, patient_key, patient_key_id, link_generation
        FROM glanis_lookup_device(${tokenHash})
    `;
    const r = rows[0];
    return r
      ? {
          organizationId: r.organization_id,
          subject: r.subject,
          patientKey: r.patient_key,
          patientKeyId: r.patient_key_id,
          linkGeneration: Number(r.link_generation),
        }
      : undefined;
  });

/** Cross-organization key-reuse check via SECURITY DEFINER. */
export const patientKeyInUse = (patientKeyId: KeyId): Effect.Effect<boolean, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ in_use: boolean }>`SELECT glanis_patient_key_in_use(${patientKeyId}) AS in_use`;
    return rows[0]?.in_use === true;
  });
