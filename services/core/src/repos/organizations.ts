import {
  type ClinicianId,
  isValidPublicKey,
  type OrganizationId,
  type PublicKey,
  type SigningKeyPair,
  type SigningSeed,
} from "@glanis/domain";
import type { Queryable } from "../db/database";
import { initAuditHead } from "./audit";

export interface Organization {
  id: OrganizationId;
  name: string;
  /** ML-DSA-87 public key (ADR-0009 §2). */
  publicKey: PublicKey;
  hosted: boolean;
}

export interface HostedOrganization extends Organization {
  /**
   * The 32-byte ML-DSA-87 seed, base64url, still in the `secret_key` column
   * until `OrgSigner` takes custody of it (ADR-0010 §1, Phase 3).
   */
  seed: SigningSeed;
}

export interface Clinician {
  id: ClinicianId;
  organizationId: OrganizationId;
  displayName: string;
  role: string;
}

export async function createHostedOrganization(
  tx: Queryable,
  org: { id: OrganizationId; name: string; keys: SigningKeyPair },
): Promise<void> {
  await tx.query("INSERT INTO organizations (id, name, public_key, hosted, secret_key) VALUES ($1, $2, $3, true, $4)", [
    org.id,
    org.name,
    org.keys.publicKey,
    org.keys.seed,
  ]);
  await initAuditHead(tx, org.id);
}

/** Adds an organization hosted elsewhere to the key directory (ADR-0007 §5). */
export async function addKnownOrganization(
  tx: Queryable,
  org: { id: OrganizationId; name: string; publicKey: PublicKey },
) {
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
    `SELECT ${orgCols}, secret_key AS "seed" FROM organizations WHERE id = $1 AND hosted`,
    [id],
  );
  if (!row) throw new Error(`organization ${id} is not hosted on this node`);
  return row;
}

export async function organizationKeys(q: Queryable): Promise<Record<OrganizationId, PublicKey>> {
  const rows = await q.query<{ id: OrganizationId; public_key: PublicKey }>("SELECT id, public_key FROM organizations");
  return Object.fromEntries(rows.map((r) => [r.id, r.public_key]));
}

/**
 * Refuses to start on a database written before ADR-0009: its organization
 * keys are Ed25519 and everything they signed no longer verifies. Foundation
 * data is not migrated; development nodes are reset (ADR-0009 §8).
 */
export async function assertPostQuantumKeys(q: Queryable): Promise<void> {
  const rows = await q.query<{ id: string; public_key: string }>("SELECT id, public_key FROM organizations");
  const stale = rows.filter((r) => !isValidPublicKey(r.public_key)).map((r) => r.id);
  if (stale.length > 0) {
    throw new Error(
      `Organizations ${stale.join(", ")} have pre-ML-DSA-87 keys (ADR-0009 §8): reset this development database ` +
        "(for the default dev node, delete services/core/.data) and start again.",
    );
  }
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
export async function careTeam(q: Queryable, organizationId: string): Promise<ClinicianId[]> {
  const rows = await q.query<{ id: ClinicianId }>("SELECT id FROM clinicians WHERE organization_id = $1 AND active", [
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
