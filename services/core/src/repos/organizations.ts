import {
  ClinicianId,
  KeyId,
  OrganizationId,
  type OrgKeyRotation,
  OrgKeyStatus,
  PublicKey,
  SIGNATURE_ALGORITHM,
  type Signed,
  signingInput,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { CustodyTier, type OrgKeyInfo } from "../crypto/org-signer";
import { setOrgContext } from "../services/context";
import { initAuditHead } from "./audit";
import { DbSignatures, DbTimestamp, fromSignedBytes, iso, isoOrNull, json, rowsOf } from "./rows";

export interface Organization {
  readonly id: OrganizationId;
  readonly name: string;
  /** Active ML-DSA-87 public key. */
  readonly publicKey: PublicKey;
  readonly hosted: boolean;
}

export interface Clinician {
  readonly id: ClinicianId;
  readonly organizationId: OrganizationId;
  readonly displayName: string;
  readonly role: string;
}

/**
 * Inserts a newly hosted organization and its initial public key metadata (NO private key
 * material is ever stored in PostgreSQL). Must run inside a transaction.
 */
export const createHostedOrganization = (org: {
  readonly id: OrganizationId;
  readonly name: string;
  readonly key: OrgKeyInfo;
}): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* setOrgContext(org.id);
    yield* sql`INSERT INTO organizations (id, name, public_key, hosted) VALUES (${org.id}, ${org.name}, ${org.key.publicKey}, true)`;
    yield* insertOrganizationKey(org.key);
    yield* initAuditHead(org.id);
  });

export const insertOrganizationKey = (key: OrgKeyInfo): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO organization_keys
        (key_id, organization_id, alg, public_key, status, valid_from, retired_at, revoked_at, custody_tier, backend_handle)
      VALUES
        (${key.keyId}, ${key.organizationId}, ${key.alg}, ${key.publicKey}, ${key.status},
         ${key.validFrom}::timestamptz, ${key.retiredAt}::timestamptz, ${key.revokedAt}::timestamptz,
         ${key.custodyTier}, ${key.backendHandle})
    `;
  });

export const updateOrganizationPublicKey = (
  organizationId: OrganizationId,
  publicKey: PublicKey,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`UPDATE organizations SET public_key = ${publicKey} WHERE id = ${organizationId}`),
  );

export const retireOrganizationKey = (
  organizationId: OrganizationId,
  keyId: KeyId,
  retiredAt: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE organization_keys
         SET status = 'retired', retired_at = ${retiredAt}::timestamptz
       WHERE organization_id = ${organizationId} AND key_id = ${keyId}
    `),
  );

export const revokeOrganizationKeyRow = (
  organizationId: OrganizationId,
  keyId: KeyId,
  revokedAt: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE organization_keys
         SET status = 'revoked', revoked_at = ${revokedAt}::timestamptz
       WHERE organization_id = ${organizationId} AND key_id = ${keyId}
    `),
  );

const activeOrganizationKeyIdRows = rowsOf({ key_id: KeyId });

/** The key ID the database names as an organization's active signing key (inside its `orgTransaction`). */
export const activeOrganizationKeyId = (
  organizationId: OrganizationId,
): Effect.Effect<KeyId | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = activeOrganizationKeyIdRows(
      yield* sql`
      SELECT key_id FROM organization_keys WHERE organization_id = ${organizationId} AND status = 'active'
    `,
    );
    return rows[0]?.key_id;
  });

export const lockOrganizationActiveKey = (
  organizationId: OrganizationId,
): Effect.Effect<OrgKeyInfo | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = orgKeyRows(
      yield* sql`
      SELECT key_id, organization_id, alg, public_key, status, valid_from, retired_at, revoked_at, custody_tier, backend_handle
        FROM organization_keys
       WHERE organization_id = ${organizationId} AND status = 'active'
       FOR UPDATE
    `,
    );
    const r = rows[0];
    return r ? toOrgKey(r) : undefined;
  });

export const lockOrganizationKey = (
  organizationId: OrganizationId,
  keyId: KeyId,
): Effect.Effect<OrgKeyInfo | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = orgKeyRows(
      yield* sql`
      SELECT key_id, organization_id, alg, public_key, status, valid_from, retired_at, revoked_at, custody_tier, backend_handle
        FROM organization_keys
       WHERE organization_id = ${organizationId} AND key_id = ${keyId}
       FOR UPDATE
    `,
    );
    const r = rows[0];
    return r ? toOrgKey(r) : undefined;
  });

export const insertOrganizationKeyRotation = (
  organizationId: OrganizationId,
  oldKeyId: KeyId,
  statement: Signed<OrgKeyRotation>,
  rotatedAt: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const signedBytes = signingInput(statement.body);
    yield* sql`
      INSERT INTO organization_key_rotations
        (organization_id, old_key_id, new_key_id, signed_bytes, signatures, rotated_at)
      VALUES
        (${organizationId}, ${oldKeyId}, ${statement.body.newKeyId},
         ${signedBytes}, ${json(statement.signatures)}::jsonb, ${rotatedAt}::timestamptz)
    `;
  });

const keyRotationRows = rowsOf({ signed_bytes: Schema.Uint8Array, signatures: DbSignatures });

export const listOrganizationKeyRotations = (
  organizationId: OrganizationId,
): Effect.Effect<Signed<OrgKeyRotation>[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = keyRotationRows(
      yield* sql`
      SELECT signed_bytes, signatures
        FROM organization_key_rotations
       WHERE organization_id = ${organizationId}
       ORDER BY rotated_at
    `,
    );
    return rows.map((r) => fromSignedBytes<OrgKeyRotation>(r.signed_bytes, r.signatures, "org-key-rotation"));
  });

const orgKeyRows = rowsOf({
  key_id: KeyId,
  organization_id: OrganizationId,
  alg: Schema.Literal(SIGNATURE_ALGORITHM),
  public_key: PublicKey,
  status: OrgKeyStatus,
  valid_from: DbTimestamp,
  retired_at: Schema.NullOr(DbTimestamp),
  revoked_at: Schema.NullOr(DbTimestamp),
  custody_tier: CustodyTier,
  backend_handle: Schema.NullOr(Schema.String),
});

const toOrgKey = (r: ReturnType<typeof orgKeyRows>[number]): OrgKeyInfo => ({
  keyId: r.key_id,
  organizationId: r.organization_id,
  alg: r.alg,
  publicKey: r.public_key,
  status: r.status,
  validFrom: iso(r.valid_from),
  retiredAt: isoOrNull(r.retired_at),
  revokedAt: isoOrNull(r.revoked_at),
  custodyTier: r.custody_tier,
  backendHandle: r.backend_handle,
});

const organizationRows = rowsOf({
  id: OrganizationId,
  name: Schema.String,
  public_key: PublicKey,
  hosted: Schema.Boolean,
});

/** Lists all organizations via the narrow SECURITY DEFINER directory lookup. */
export const listOrganizations: Effect.Effect<Organization[], SqlError, SqlClient.SqlClient> = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = organizationRows(
    yield* sql`
    SELECT id, name, public_key, hosted FROM glanis_list_organizations()
  `,
  );
  return rows.map((r) => ({ id: r.id, name: r.name, publicKey: r.public_key, hosted: r.hosted }));
});

const organizationNameRows = rowsOf({ id: OrganizationId, name: Schema.String });

/** Lists names for a specific set of organizations without transferring public keys. */
export const listOrganizationNames = (
  orgIds: readonly string[],
): Effect.Effect<Map<OrganizationId, string>, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (orgIds.length === 0) return new Map();
    const unique = [...new Set(orgIds)];
    const sql = yield* SqlClient.SqlClient;
    const rows = organizationNameRows(
      yield* sql`
      SELECT id, name FROM glanis_list_organization_names(${unique}::text[])
    `,
    );
    return new Map(rows.map((r) => [r.id, r.name]));
  });

/** Public lookup of one organization's summary (safe across RLS boundaries). */
export const getOrganizationPublic = (
  id: string,
): Effect.Effect<Organization | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = organizationRows(
      yield* sql`
      SELECT id, name, public_key, hosted FROM glanis_get_organization_public(${id})
    `,
    );
    const r = rows[0];
    return r ? { id: r.id, name: r.name, publicKey: r.public_key, hosted: r.hosted } : undefined;
  });

/** Returns a hosted organization's public record (inside its org context). */
export const getHostedOrganization = (id: string): Effect.Effect<Organization, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const org = yield* getOrganizationPublic(id);
    if (!org?.hosted) {
      return yield* Effect.die(new Error(`organization ${id} is not hosted on this node`));
    }
    return org;
  });

/** Lists all public organization keys via the SECURITY DEFINER directory lookup. */
export const listOrganizationKeys: Effect.Effect<OrgKeyInfo[], SqlError, SqlClient.SqlClient> = Effect.gen(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = orgKeyRows(yield* sql`SELECT * FROM glanis_list_organization_keys()`);
    return rows.map(toOrgKey);
  },
);

/** Lists public organization keys for a specific set of organizations via SECURITY DEFINER. */
export const listOrganizationKeysForOrgs = (
  orgIds: readonly string[],
): Effect.Effect<OrgKeyInfo[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (orgIds.length === 0) return [];
    const unique = [...new Set(orgIds)];
    const sql = yield* SqlClient.SqlClient;
    const rows = orgKeyRows(yield* sql`SELECT * FROM glanis_list_organization_keys_for_orgs(${unique}::text[])`);
    return rows.map(toOrgKey);
  });

const lockOrganizationKeysForShareRows = rowsOf({
  key_id: KeyId,
  organization_id: OrganizationId,
  status: OrgKeyStatus,
});

/**
 * Locks relied-on public organization keys `FOR SHARE` in deterministic `key_id` order
 * inside a delivery commit transaction.
 */
export const lockOrganizationKeysForShare = (
  keyIds: readonly KeyId[],
): Effect.Effect<ReadonlyMap<KeyId, OrgKeyStatus>, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (keyIds.length === 0) return new Map<KeyId, OrgKeyStatus>();
    const uniqueSorted = [...new Set(keyIds)].sort();
    const sql = yield* SqlClient.SqlClient;
    const rows = lockOrganizationKeysForShareRows(
      yield* sql`
      SELECT key_id, organization_id, status FROM glanis_lock_org_keys_for_share(${uniqueSorted}::text[])
    `,
    );
    return new Map(rows.map((r) => [r.key_id, r.status]));
  });

/**
 * Returns non-revoked (active + retired) public keys per organization for signature verification
 * (retired keys remain valid for verification; revoked keys are rejected).
 */
export const verifiableOrganizationKeys: Effect.Effect<
  ReadonlyMap<OrganizationId, readonly PublicKey[]>,
  SqlError,
  SqlClient.SqlClient
> = Effect.map(listOrganizationKeys, (rows) => {
  const byOrg = new Map<OrganizationId, PublicKey[]>();
  for (const r of rows) {
    if (r.status === "revoked") continue;
    const list = byOrg.get(r.organizationId) ?? [];
    list.push(r.publicKey);
    byOrg.set(r.organizationId, list);
  }
  return byOrg;
});

export const createClinician = (
  c: Clinician & { readonly tokenHash: string; readonly devToken?: string },
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO clinicians (id, organization_id, display_name, role, token_hash, dev_token)
      VALUES (${c.id}, ${c.organizationId}, ${c.displayName}, ${c.role}, ${c.tokenHash}, ${c.devToken ?? null})
    `),
  );

export const clinicianRows = rowsOf({
  id: ClinicianId,
  organization_id: OrganizationId,
  display_name: Schema.String,
  role: Schema.String,
});

export const toClinician = (r: ReturnType<typeof clinicianRows>[number]): Clinician => ({
  id: r.id,
  organizationId: r.organization_id,
  displayName: r.display_name,
  role: r.role,
});

/** Pre-organization clinician credential lookup via SECURITY DEFINER. */
export const clinicianByTokenHash = (
  tokenHash: string,
): Effect.Effect<Clinician | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = clinicianRows(
      yield* sql`
      SELECT id, organization_id, display_name, role FROM glanis_lookup_clinician(${tokenHash})`,
    );
    return rows[0] ? toClinician(rows[0]) : undefined;
  });

const careTeamRows = rowsOf({ id: ClinicianId });

/** The organization's care team: its active clinician accounts. Requires org RLS context. */
export const careTeam = (organizationId: string): Effect.Effect<ClinicianId[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = careTeamRows(
      yield* sql`
      SELECT id FROM clinicians WHERE organization_id = ${organizationId} AND active AND role IN ('physician', 'nurse')
    `,
    );
    return rows.map((r) => r.id);
  });

const devCliniciansRows = rowsOf({
  id: ClinicianId,
  display_name: Schema.String,
  role: Schema.String,
  organization_name: Schema.String,
});

export const devClinicians: Effect.Effect<
  { id: ClinicianId; displayName: string; role: string; organizationName: string }[],
  SqlError,
  SqlClient.SqlClient
> = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = devCliniciansRows(
    yield* sql`
    SELECT id, display_name, role, organization_name FROM glanis_list_dev_clinician_accounts()
  `,
  );
  return rows.map((r) => ({
    id: r.id,
    displayName: r.display_name,
    role: r.role,
    organizationName: r.organization_name,
  }));
});
