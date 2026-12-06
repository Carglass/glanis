import type { KeyId, LinkStatement, OrganizationId, PublicKey, Signed, Subject } from "@glanis/domain";
import type { Queryable } from "../db/database";
import { initFeedHead } from "./feed";
import { iso, json } from "./rows";

export interface Patient {
  subject: Subject;
  displayName: string;
  birthDate: string;
  linked: boolean;
  createdAt: string;
}

export interface PatientLink {
  organizationId: OrganizationId;
  subject: Subject;
  patientKey: PublicKey;
  linkStatement: Signed<LinkStatement>;
}

export async function insertPatient(
  tx: Queryable,
  p: { organizationId: string; subject: string; displayName: string; birthDate: string; createdAt: string },
) {
  await tx.query(
    "INSERT INTO patients (organization_id, subject, display_name, birth_date, created_at) VALUES ($1, $2, $3, $4, $5)",
    [p.organizationId, p.subject, p.displayName, p.birthDate, p.createdAt],
  );
  await initFeedHead(tx, p.organizationId, p.subject);
}

const patientSelect = `SELECT p.subject, p.display_name AS "displayName", p.birth_date::text AS "birthDate",
  (l.subject IS NOT NULL) AS linked, p.created_at AS "createdAt"
  FROM patients p LEFT JOIN patient_links l ON l.organization_id = p.organization_id AND l.subject = p.subject`;

const toPatient = (r: Patient): Patient => ({ ...r, createdAt: iso(r.createdAt) });

export async function listPatients(q: Queryable, organizationId: string): Promise<Patient[]> {
  const rows = await q.query<Patient>(`${patientSelect} WHERE p.organization_id = $1 ORDER BY p.display_name`, [
    organizationId,
  ]);
  return rows.map(toPatient);
}

export async function getPatient(q: Queryable, organizationId: string, subject: string): Promise<Patient | undefined> {
  const [row] = await q.query<Patient>(`${patientSelect} WHERE p.organization_id = $1 AND p.subject = $2`, [
    organizationId,
    subject,
  ]);
  return row && toPatient(row);
}

export async function insertLinkCode(
  tx: Queryable,
  c: { codeHash: string; organizationId: string; subject: string; expiresAt: string },
) {
  await tx.query("INSERT INTO link_codes (code_hash, organization_id, subject, expires_at) VALUES ($1, $2, $3, $4)", [
    c.codeHash,
    c.organizationId,
    c.subject,
    c.expiresAt,
  ]);
}

/** Locks and returns an unused link code, whether or not it has expired. */
export async function lockLinkCode(tx: Queryable, codeHash: string) {
  const [row] = await tx.query<{
    organization_id: OrganizationId;
    subject: Subject;
    expires_at: Date;
    used_at: Date | null;
  }>("SELECT organization_id, subject, expires_at, used_at FROM link_codes WHERE code_hash = $1 FOR UPDATE", [
    codeHash,
  ]);
  return row;
}

export async function markLinkCodeUsed(tx: Queryable, codeHash: string, at: string) {
  await tx.query("UPDATE link_codes SET used_at = $2 WHERE code_hash = $1", [codeHash, at]);
}

export async function insertLink(
  tx: Queryable,
  l: PatientLink & { patientKeyId: KeyId; deviceTokenHash: string; linkedAt: string },
): Promise<void> {
  await tx.query(
    `INSERT INTO patient_links
       (organization_id, subject, patient_key, patient_key_id, link_statement, device_token_hash, linked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [l.organizationId, l.subject, l.patientKey, l.patientKeyId, json(l.linkStatement), l.deviceTokenHash, l.linkedAt],
  );
}

const linkCols =
  'organization_id AS "organizationId", subject, patient_key AS "patientKey", link_statement AS "linkStatement"';

export async function getLink(q: Queryable, organizationId: string, subject: string): Promise<PatientLink | undefined> {
  return (
    await q.query<PatientLink>(`SELECT ${linkCols} FROM patient_links WHERE organization_id = $1 AND subject = $2`, [
      organizationId,
      subject,
    ])
  )[0];
}

export async function linkByDeviceTokenHash(q: Queryable, tokenHash: string): Promise<PatientLink | undefined> {
  return (
    await q.query<PatientLink>(`SELECT ${linkCols} FROM patient_links WHERE device_token_hash = $1`, [tokenHash])
  )[0];
}

/** Keys are compared by key ID: a 2592-byte ML-DSA-87 key is too large for a unique B-tree index. */
export async function patientKeyInUse(q: Queryable, patientKeyId: KeyId): Promise<boolean> {
  return (await q.query("SELECT 1 FROM patient_links WHERE patient_key_id = $1", [patientKeyId])).length > 0;
}
