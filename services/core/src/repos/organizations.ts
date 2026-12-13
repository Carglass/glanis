import {
  type ClinicianId,
  isValidPublicKey,
  type KeyId,
  type OrganizationId,
  type OrgKeyRotation,
  type PublicKey,
  type SignatureAlgorithm,
  type Signed,
  signingInput,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { CustodyTier, OrgKeyInfo, OrgKeyStatus } from "../crypto/org-signer";
import { setOrgContext } from "../services/context";
import { initAuditHead } from "./audit";
import { fromSignedBytes, iso, isoOrNull, json, toUint8Array } from "./rows";

export interface Organization {
  readonly id: OrganizationId;
  readonly name: string;
  /** Active ML-DSA-87 public key. */
  readonly publicKey: PublicKey;
  readonly hosted: boolean;
}

export interface OrganizationKeyRow {
  readonly keyId: KeyId;
  readonly organizationId: OrganizationId;
  readonly alg: SignatureAlgorithm;
  readonly publicKey: PublicKey;
  readonly status: OrgKeyStatus;
  readonly validFrom: string;
  readonly retiredAt: string | null;
  readonly revokedAt: string | null;
  readonly custodyTier: CustodyTier | "external";
  readonly backendHandle: string | null;
}

export interface StoredKeyRotation {
  readonly organizationId: OrganizationId;
  readonly oldKeyId: KeyId;
  readonly newKeyId: KeyId;
  readonly statement: Signed<OrgKeyRotation>;
  readonly signedBytes: Uint8Array;
  readonly signatures: Signed<OrgKeyRotation>["signatures"];
  readonly rotatedAt: string;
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

/** Adds an organization hosted elsewhere to the key directory. */
export const addKnownOrganization = (org: {
  readonly id: OrganizationId;
  readonly name: string;
  readonly keyId: KeyId;
  readonly publicKey: PublicKey;
  readonly validFrom: string;
}): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* setOrgContext(org.id);
    yield* sql`INSERT INTO organizations (id, name, public_key, hosted) VALUES (${org.id}, ${org.name}, ${org.publicKey}, false)`;
    yield* sql`
      INSERT INTO organization_keys (key_id, organization_id, alg, public_key, status, valid_from, custody_tier)
      VALUES (${org.keyId}, ${org.id}, 'ML-DSA-87', ${org.publicKey}, 'active', ${org.validFrom}::timestamptz, 'external')
    `;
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

/** The key ID the database names as an organization's active signing key (inside its `orgTransaction`). */
export const activeOrganizationKeyId = (
  organizationId: OrganizationId,
): Effect.Effect<KeyId | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ key_id: KeyId }>`
      SELECT key_id FROM organization_keys WHERE organization_id = ${organizationId} AND status = 'active'
    `;
    return rows[0]?.key_id;
  });

export const lockOrganizationActiveKey = (
  organizationId: OrganizationId,
): Effect.Effect<OrganizationKeyRow | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      key_id: KeyId;
      organization_id: OrganizationId;
      alg: SignatureAlgorithm;
      public_key: PublicKey;
      status: OrgKeyStatus;
      valid_from: Date | string;
      retired_at: Date | string | null;
      revoked_at: Date | string | null;
      custody_tier: CustodyTier | "external";
      backend_handle: string | null;
    }>`
      SELECT key_id, organization_id, alg, public_key, status, valid_from, retired_at, revoked_at, custody_tier, backend_handle
        FROM organization_keys
       WHERE organization_id = ${organizationId} AND status = 'active'
       FOR UPDATE
    `;
    const r = rows[0];
    return r ? toOrgKeyRow(r) : undefined;
  });

export const lockOrganizationKey = (
  organizationId: OrganizationId,
  keyId: KeyId,
): Effect.Effect<OrganizationKeyRow | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      key_id: KeyId;
      organization_id: OrganizationId;
      alg: SignatureAlgorithm;
      public_key: PublicKey;
      status: OrgKeyStatus;
      valid_from: Date | string;
      retired_at: Date | string | null;
      revoked_at: Date | string | null;
      custody_tier: CustodyTier | "external";
      backend_handle: string | null;
    }>`
      SELECT key_id, organization_id, alg, public_key, status, valid_from, retired_at, revoked_at, custody_tier, backend_handle
        FROM organization_keys
       WHERE organization_id = ${organizationId} AND key_id = ${keyId}
       FOR UPDATE
    `;
    const r = rows[0];
    return r ? toOrgKeyRow(r) : undefined;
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

export const listOrganizationKeyRotations = (
  organizationId: OrganizationId,
): Effect.Effect<StoredKeyRotation[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      organization_id: OrganizationId;
      old_key_id: KeyId;
      new_key_id: KeyId;
      statement: Signed<OrgKeyRotation>;
      signed_bytes: Uint8Array;
      signatures: Signed<OrgKeyRotation>["signatures"];
      rotated_at: Date | string;
    }>`
      SELECT organization_id, old_key_id, new_key_id, signed_bytes, signatures, rotated_at
        FROM organization_key_rotations
       WHERE organization_id = ${organizationId}
       ORDER BY rotated_at
    `;
    return rows.map((r) => ({
      organizationId: r.organization_id,
      oldKeyId: r.old_key_id,
      newKeyId: r.new_key_id,
      statement: fromSignedBytes<OrgKeyRotation>(r.signed_bytes, r.signatures, "org-key-rotation"),
      signedBytes: toUint8Array(r.signed_bytes),
      signatures: r.signatures,
      rotatedAt: iso(r.rotated_at),
    }));
  });

const toOrgKeyRow = (r: {
  key_id: KeyId;
  organization_id: OrganizationId;
  alg: SignatureAlgorithm;
  public_key: PublicKey;
  status: OrgKeyStatus;
  valid_from: Date | string;
  retired_at: Date | string | null;
  revoked_at: Date | string | null;
  custody_tier: CustodyTier | "external";
  backend_handle: string | null;
}): OrganizationKeyRow => ({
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

/** Lists all organizations via the narrow SECURITY DEFINER directory lookup. */
export const listOrganizations: Effect.Effect<Organization[], SqlError, SqlClient.SqlClient> = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ id: OrganizationId; name: string; public_key: PublicKey; hosted: boolean }>`
    SELECT id, name, public_key, hosted FROM glanis_list_organizations()
  `;
  return rows.map((r) => ({ id: r.id, name: r.name, publicKey: r.public_key, hosted: r.hosted }));
});

/** Lists names for a specific set of organizations without transferring public keys. */
export const listOrganizationNames = (
  orgIds: readonly string[],
): Effect.Effect<Map<OrganizationId, string>, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (orgIds.length === 0) return new Map();
    const unique = [...new Set(orgIds)];
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: OrganizationId; name: string }>`
      SELECT id, name FROM glanis_list_organization_names(${unique}::text[])
    `;
    return new Map(rows.map((r) => [r.id, r.name]));
  });

/** Public lookup of one organization's summary (safe across RLS boundaries). */
export const getOrganizationPublic = (
  id: string,
): Effect.Effect<Organization | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: OrganizationId; name: string; public_key: PublicKey; hosted: boolean }>`
      SELECT id, name, public_key, hosted FROM glanis_get_organization_public(${id})
    `;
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
export const listOrganizationKeys: Effect.Effect<OrganizationKeyRow[], SqlError, SqlClient.SqlClient> = Effect.gen(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      key_id: KeyId;
      organization_id: OrganizationId;
      alg: SignatureAlgorithm;
      public_key: PublicKey;
      status: OrgKeyStatus;
      valid_from: Date | string;
      retired_at: Date | string | null;
      revoked_at: Date | string | null;
      custody_tier: CustodyTier | "external";
      backend_handle: string | null;
    }>`SELECT * FROM glanis_list_organization_keys()`;
    return rows.map(toOrgKeyRow);
  },
);

/** Lists public organization keys for a specific set of organizations via SECURITY DEFINER. */
export const listOrganizationKeysForOrgs = (
  orgIds: readonly string[],
): Effect.Effect<OrganizationKeyRow[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (orgIds.length === 0) return [];
    const unique = [...new Set(orgIds)];
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      key_id: KeyId;
      organization_id: OrganizationId;
      alg: SignatureAlgorithm;
      public_key: PublicKey;
      status: OrgKeyStatus;
      valid_from: Date | string;
      retired_at: Date | string | null;
      revoked_at: Date | string | null;
      custody_tier: CustodyTier | "external";
      backend_handle: string | null;
    }>`SELECT * FROM glanis_list_organization_keys_for_orgs(${unique}::text[])`;
    return rows.map(toOrgKeyRow);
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
    const rows = yield* sql<{ key_id: KeyId; organization_id: OrganizationId; status: OrgKeyStatus }>`
      SELECT key_id, organization_id, status FROM glanis_lock_org_keys_for_share(${uniqueSorted}::text[])
    `;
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

/**
 * Refuses to start on a database written before ML-DSA-87: its organization
 * keys are Ed25519 and everything they signed no longer verifies. Foundation
 * data is not migrated; development nodes are reset.
 */
export const assertPostQuantumKeys: Effect.Effect<void, SqlError, SqlClient.SqlClient> = Effect.gen(function* () {
  const orgs = yield* listOrganizations;
  const stale = orgs.filter((r) => !isValidPublicKey(r.publicKey)).map((r) => r.id);
  if (stale.length > 0) {
    return yield* Effect.die(
      new Error(
        `Organizations ${stale.join(", ")} have pre-ML-DSA-87 keys: reset this development database ` +
          "(for the default dev node, delete services/core/.data) and start again.",
      ),
    );
  }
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

/** Pre-organization clinician credential lookup via SECURITY DEFINER. */
export const clinicianByTokenHash = (
  tokenHash: string,
): Effect.Effect<Clinician | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      id: ClinicianId;
      organization_id: OrganizationId;
      display_name: string;
      role: string;
    }>`SELECT id, organization_id, display_name, role FROM glanis_lookup_clinician(${tokenHash})`;
    const r = rows[0];
    return r ? { id: r.id, organizationId: r.organization_id, displayName: r.display_name, role: r.role } : undefined;
  });

/** The organization's care team: its active clinician accounts. Requires org RLS context. */
export const careTeam = (organizationId: string): Effect.Effect<ClinicianId[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: ClinicianId }>`
      SELECT id FROM clinicians WHERE organization_id = ${organizationId} AND active AND role IN ('physician', 'nurse')
    `;
    return rows.map((r) => r.id);
  });

export const devClinicians: Effect.Effect<
  { id: ClinicianId; displayName: string; role: string; organizationName: string }[],
  SqlError,
  SqlClient.SqlClient
> = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ id: ClinicianId; display_name: string; role: string; organization_name: string }>`
    SELECT id, display_name, role, organization_name FROM glanis_list_dev_clinician_accounts()
  `;
  return rows.map((r) => ({
    id: r.id,
    displayName: r.display_name,
    role: r.role,
    organizationName: r.organization_name,
  }));
});
