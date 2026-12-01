import type { KeyPair } from "@glanis/domain";
import type { Queryable } from "../db/database";
import { initAuditHead } from "./audit";

export interface Organization {
  id: string;
  name: string;
  publicKey: string;
  hosted: boolean;
}

export interface HostedOrganization extends Organization {
  secretKey: string;
}

export interface Clinician {
  id: string;
  organizationId: string;
  displayName: string;
  role: string;
}

export async function createHostedOrganization(
  tx: Queryable,
  org: { id: string; name: string; keys: KeyPair },
): Promise<void> {
  await tx.query("INSERT INTO organizations (id, name, public_key, hosted, secret_key) VALUES ($1, $2, $3, true, $4)", [
    org.id,
    org.name,
    org.keys.publicKey,
    org.keys.secretKey,
  ]);
  await initAuditHead(tx, org.id);
}

/** Adds an organization hosted elsewhere to the key directory (ADR-0007 §5). */
export async function addKnownOrganization(tx: Queryable, org: { id: string; name: string; publicKey: string }) {
  await tx.query("INSERT INTO organizations (id, name, public_key, hosted) VALUES ($1, $2, $3, false)", [
    org.id,
    org.name,
    org.publicKey,
  ]);
}

const orgCols = 'id, name, public_key AS "publicKey", hosted';

export async function listOrganizations(q: Queryable): Promise<Organization[]> {
  return q.query<Organization>(`SELECT ${orgCols} FROM organizations ORDER BY name`);
}

export async function getOrganization(q: Queryable, id: string): Promise<Organization | undefined> {
  return (await q.query<Organization>(`SELECT ${orgCols} FROM organizations WHERE id = $1`, [id]))[0];
}

export async function getHostedOrganization(q: Queryable, id: string): Promise<HostedOrganization> {
  const [row] = await q.query<HostedOrganization>(
    `SELECT ${orgCols}, secret_key AS "secretKey" FROM organizations WHERE id = $1 AND hosted`,
    [id],
  );
  if (!row) throw new Error(`organization ${id} is not hosted on this node`);
  return row;
}

export async function organizationKeys(q: Queryable): Promise<Record<string, string>> {
  const rows = await q.query<{ id: string; public_key: string }>("SELECT id, public_key FROM organizations");
  return Object.fromEntries(rows.map((r) => [r.id, r.public_key]));
}

export async function createClinician(
  tx: Queryable,
  c: Clinician & { tokenHash: string; devToken?: string },
): Promise<void> {
  await tx.query(
    "INSERT INTO clinicians (id, organization_id, display_name, role, token_hash, dev_token) VALUES ($1, $2, $3, $4, $5, $6)",
    [c.id, c.organizationId, c.displayName, c.role, c.tokenHash, c.devToken ?? null],
  );
}

const clinicianCols = 'id, organization_id AS "organizationId", display_name AS "displayName", role';

export async function clinicianByTokenHash(q: Queryable, tokenHash: string): Promise<Clinician | undefined> {
  return (
    await q.query<Clinician>(`SELECT ${clinicianCols} FROM clinicians WHERE token_hash = $1 AND active`, [tokenHash])
  )[0];
}

export async function getClinician(q: Queryable, id: string): Promise<Clinician | undefined> {
  return (await q.query<Clinician>(`SELECT ${clinicianCols} FROM clinicians WHERE id = $1`, [id]))[0];
}

/** The organization's care team: its active clinician accounts (ADR-0003 §1). */
export async function careTeam(q: Queryable, organizationId: string): Promise<string[]> {
  const rows = await q.query<{ id: string }>("SELECT id FROM clinicians WHERE organization_id = $1 AND active", [
    organizationId,
  ]);
  return rows.map((r) => r.id);
}

export async function devClinicians(q: Queryable) {
  return q.query<{ token: string; displayName: string; organizationName: string }>(
    `SELECT c.dev_token AS token, c.display_name AS "displayName", o.name AS "organizationName"
       FROM clinicians c JOIN organizations o ON o.id = c.organization_id
      WHERE c.dev_token IS NOT NULL ORDER BY o.name, c.display_name`,
  );
}
