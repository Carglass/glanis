-- Phase 3: PostgreSQL Row-Level Security backstop (ADR-0008 §8).
--
-- Every tenant table keyed by organization_id (plus organizations / organization_keys /
-- organization_key_rotations) has ENABLE and FORCE ROW LEVEL SECURITY.
-- Org-scoped transactions and reads set `SET LOCAL glanis.organization_id = '<orgId>'`.
-- Pre-organization lookups (clinician/device auth, link code lookup, key-reuse check, public directory,
-- and cross-org public key directory locks) go through narrow SECURITY DEFINER functions owned by
-- the dedicated NOLOGIN role `glanis_lookup`.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'glanis_lookup') THEN
    CREATE ROLE glanis_lookup NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN
  NULL;
END $$;

-- Allow glanis_lookup to resolve tables in the current schema (supports public and per-test schemas).
DO $$
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO glanis_lookup', current_schema());
END $$;

-- 1. Enable & force RLS on all tenant tables and directory tables.
ALTER TABLE organizations              ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations              FORCE  ROW LEVEL SECURITY;
ALTER TABLE organization_keys          ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_keys          FORCE  ROW LEVEL SECURITY;
ALTER TABLE organization_key_rotations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_key_rotations FORCE  ROW LEVEL SECURITY;

ALTER TABLE clinicians           ENABLE ROW LEVEL SECURITY;
ALTER TABLE clinicians           FORCE  ROW LEVEL SECURITY;
ALTER TABLE patients             ENABLE ROW LEVEL SECURITY;
ALTER TABLE patients             FORCE  ROW LEVEL SECURITY;
ALTER TABLE link_codes           ENABLE ROW LEVEL SECURITY;
ALTER TABLE link_codes           FORCE  ROW LEVEL SECURITY;
ALTER TABLE patient_links        ENABLE ROW LEVEL SECURITY;
ALTER TABLE patient_links        FORCE  ROW LEVEL SECURITY;
ALTER TABLE drafts               ENABLE ROW LEVEL SECURITY;
ALTER TABLE drafts               FORCE  ROW LEVEL SECURITY;
ALTER TABLE record_versions      ENABLE ROW LEVEL SECURITY;
ALTER TABLE record_versions      FORCE  ROW LEVEL SECURITY;
ALTER TABLE audit_heads          ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_heads          FORCE  ROW LEVEL SECURITY;
ALTER TABLE audit_events         ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events         FORCE  ROW LEVEL SECURITY;
ALTER TABLE feed_heads           ENABLE ROW LEVEL SECURITY;
ALTER TABLE feed_heads           FORCE  ROW LEVEL SECURITY;
ALTER TABLE feed_entries         ENABLE ROW LEVEL SECURITY;
ALTER TABLE feed_entries         FORCE  ROW LEVEL SECURITY;
ALTER TABLE discovery_manifests  ENABLE ROW LEVEL SECURITY;
ALTER TABLE discovery_manifests  FORCE  ROW LEVEL SECURITY;
ALTER TABLE access_requests      ENABLE ROW LEVEL SECURITY;
ALTER TABLE access_requests      FORCE  ROW LEVEL SECURITY;
ALTER TABLE grants               ENABLE ROW LEVEL SECURITY;
ALTER TABLE grants               FORCE  ROW LEVEL SECURITY;
ALTER TABLE received_versions    ENABLE ROW LEVEL SECURITY;
ALTER TABLE received_versions    FORCE  ROW LEVEL SECURITY;
ALTER TABLE disclosures          ENABLE ROW LEVEL SECURITY;
ALTER TABLE disclosures          FORCE  ROW LEVEL SECURITY;
ALTER TABLE received_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE received_attachments FORCE  ROW LEVEL SECURITY;

-- 2. Tenant isolation policies (transaction-local GUC `glanis.organization_id`).
CREATE POLICY organizations_tenant ON organizations
  FOR ALL
  USING (id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY organization_keys_tenant ON organization_keys
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY organization_key_rotations_tenant ON organization_key_rotations
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY clinicians_tenant ON clinicians
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY patients_tenant ON patients
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY link_codes_tenant ON link_codes
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY patient_links_tenant ON patient_links
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY drafts_tenant ON drafts
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY record_versions_tenant ON record_versions
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY audit_heads_tenant ON audit_heads
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY audit_events_tenant ON audit_events
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY feed_heads_tenant ON feed_heads
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY feed_entries_tenant ON feed_entries
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY discovery_manifests_tenant ON discovery_manifests
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY access_requests_tenant ON access_requests
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY grants_tenant ON grants
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY received_versions_tenant ON received_versions
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY disclosures_tenant ON disclosures
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY received_attachments_tenant ON received_attachments
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

-- 3. Narrow read-only privileges & policies for the NOLOGIN lookup role (ADR-0008 §8).
-- It can read ONLY the credential and public-directory tables needed by its SECURITY DEFINER functions.
GRANT SELECT ON clinicians, patient_links, link_codes, organizations, organization_keys TO glanis_lookup;
-- SELECT ... FOR SHARE on organization_keys requires table-level UPDATE privilege;
-- WITH CHECK (false) ensures glanis_lookup can NEVER actually modify any row.
GRANT UPDATE ON organization_keys TO glanis_lookup;

CREATE POLICY clinicians_lookup        ON clinicians        FOR SELECT TO glanis_lookup USING (true);
CREATE POLICY patient_links_lookup     ON patient_links     FOR SELECT TO glanis_lookup USING (true);
CREATE POLICY link_codes_lookup        ON link_codes        FOR SELECT TO glanis_lookup USING (true);
CREATE POLICY organizations_lookup     ON organizations     FOR SELECT TO glanis_lookup USING (true);
CREATE POLICY organization_keys_lookup ON organization_keys FOR SELECT TO glanis_lookup USING (true);
CREATE POLICY organization_keys_share  ON organization_keys FOR UPDATE TO glanis_lookup USING (true) WITH CHECK (false);

-- 4. Narrow SECURITY DEFINER lookup functions owned by glanis_lookup.
CREATE FUNCTION glanis_lookup_clinician(p_token_hash text)
RETURNS TABLE(id text, organization_id text, display_name text, role text)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT id, organization_id, display_name, role
    FROM clinicians
   WHERE token_hash = p_token_hash AND active;
$$;

CREATE FUNCTION glanis_lookup_device(p_token_hash text)
RETURNS TABLE(organization_id text, subject text, patient_key text, patient_key_id text, link_generation integer)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT organization_id, subject, patient_key, patient_key_id, link_generation
    FROM patient_links
   WHERE device_token_hash = p_token_hash AND device_revoked_at IS NULL;
$$;

CREATE FUNCTION glanis_lookup_link_code(p_code_hash text)
RETURNS TABLE(organization_id text, subject text)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT organization_id, subject
    FROM link_codes
   WHERE code_hash = p_code_hash;
$$;

CREATE FUNCTION glanis_patient_key_in_use(p_key_id text)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM patient_links WHERE patient_key_id = p_key_id);
$$;

CREATE FUNCTION glanis_list_organizations()
RETURNS TABLE(id text, name text, public_key text, hosted boolean)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT id, name, public_key, hosted
    FROM organizations
   ORDER BY name;
$$;

CREATE FUNCTION glanis_get_organization_public(p_org_id text)
RETURNS TABLE(id text, name text, public_key text, hosted boolean)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT id, name, public_key, hosted
    FROM organizations
   WHERE id = p_org_id;
$$;

CREATE FUNCTION glanis_list_organization_keys()
RETURNS TABLE(
  key_id text,
  organization_id text,
  alg text,
  public_key text,
  status text,
  valid_from timestamptz,
  retired_at timestamptz,
  revoked_at timestamptz,
  custody_tier text,
  backend_handle text
)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT key_id, organization_id, alg, public_key, status, valid_from, retired_at, revoked_at, custody_tier, backend_handle
    FROM organization_keys
   ORDER BY organization_id, valid_from;
$$;

-- Acquires FOR SHARE locks in deterministic key_id order across the public key directory (ADR-0009 §9).
CREATE FUNCTION glanis_lock_org_keys_for_share(p_key_ids text[])
RETURNS TABLE(key_id text, organization_id text, status text)
LANGUAGE sql SECURITY DEFINER VOLATILE AS $$
  SELECT key_id, organization_id, status
    FROM organization_keys
   WHERE key_id = ANY(p_key_ids)
   ORDER BY key_id
   FOR SHARE;
$$;

CREATE FUNCTION glanis_list_dev_clinicians()
RETURNS TABLE(token text, display_name text, organization_name text)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT c.dev_token AS token, c.display_name, o.name AS organization_name
    FROM clinicians c
    JOIN organizations o ON o.id = c.organization_id
   WHERE c.dev_token IS NOT NULL
   ORDER BY o.name, c.display_name;
$$;

-- Transfer ownership to glanis_lookup and pin search_path to the migration's schema + pg_catalog.
DO $$
DECLARE
  fn text;
  fns text[] := ARRAY[
    'glanis_lookup_clinician(text)',
    'glanis_lookup_device(text)',
    'glanis_lookup_link_code(text)',
    'glanis_patient_key_in_use(text)',
    'glanis_list_organizations()',
    'glanis_get_organization_public(text)',
    'glanis_list_organization_keys()',
    'glanis_lock_org_keys_for_share(text[])',
    'glanis_list_dev_clinicians()'
  ];
BEGIN
  -- PostgreSQL requires the target owner role to hold CREATE on the schema during
  -- ALTER FUNCTION ... OWNER TO when executed by a non-superuser schema owner; revoke CREATE immediately after.
  EXECUTE format('GRANT CREATE ON SCHEMA %I TO glanis_lookup', current_schema());
  FOREACH fn IN ARRAY fns LOOP
    -- Before the ownership change: once glanis_lookup owns the function, the migration owner (a
    -- non-inheriting member of glanis_lookup) can no longer alter it. pg_temp goes last so a caller's
    -- temporary objects never shadow the tables, and only roles granted EXECUTE (the runtime role, via
    -- default privileges) may call the functions.
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = pg_catalog, %I, pg_temp', current_schema(), fn, current_schema());
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %I.%s FROM PUBLIC', current_schema(), fn);
    EXECUTE format('ALTER FUNCTION %I.%s OWNER TO glanis_lookup', current_schema(), fn);
  END LOOP;
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM glanis_lookup', current_schema());
END $$;
