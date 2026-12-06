-- Phase 4: device-loss authority transfer, re-link codes and remote kill (ADR-0010 §4).

-- 1. Re-link codes share the link-code table, with a purpose that keeps the two kinds apart: a link
--    code never re-links and a re-link code never links. A re-link code is bound to the link
--    generation it was issued for.
ALTER TABLE link_codes
  ADD COLUMN purpose text NOT NULL DEFAULT 'link' CHECK (purpose IN ('link', 'relink')),
  ADD COLUMN link_generation integer,
  ADD CONSTRAINT link_codes_generation_matches_purpose CHECK ((purpose = 'relink') = (link_generation IS NOT NULL));

-- 1b. Recovery device token hashes for idempotent re-link retries (ADR-0010 §4): retries append
--     hashed credentials without overwriting `device_token_hash`, so delayed responses from earlier
--     in-flight attempts stay valid across processes until revoked or rotated to the next generation.
ALTER TABLE patient_links
  ADD COLUMN recovery_token_hashes text[] NOT NULL DEFAULT '{}';

-- 2. Every patient key an organization has retired, with the link statement that bound it and the
--    rotation that retired it. Append-only: retired keys stay on record, and are never reused.
CREATE TABLE patient_key_history (
  organization_id             text NOT NULL,
  subject                     text NOT NULL,
  link_generation             integer NOT NULL,
  patient_key                 text NOT NULL,
  patient_key_id              text NOT NULL,
  link_statement_signed_bytes bytea NOT NULL,
  link_statement_signatures   jsonb NOT NULL,
  linked_at                   timestamptz NOT NULL,
  retired_at                  timestamptz NOT NULL,
  rotation_signed_bytes       bytea NOT NULL,
  rotation_signatures         jsonb NOT NULL,
  PRIMARY KEY (organization_id, subject, link_generation),
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject)
);
CREATE UNIQUE INDEX patient_key_history_key ON patient_key_history (patient_key_id);
CREATE TRIGGER patient_key_history_append_only BEFORE UPDATE OR DELETE ON patient_key_history
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER patient_key_history_no_truncate BEFORE TRUNCATE ON patient_key_history
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

ALTER TABLE patient_key_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE patient_key_history FORCE  ROW LEVEL SECURITY;
CREATE POLICY patient_key_history_tenant ON patient_key_history
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
-- The cross-organization key-reuse check reads key IDs only, through its SECURITY DEFINER function.
GRANT SELECT ON patient_key_history TO glanis_lookup;
CREATE POLICY patient_key_history_lookup ON patient_key_history FOR SELECT TO glanis_lookup USING (true);

-- 3. A link's binding (key, statement, generation) changes only by a re-link: the generation goes up
--    by exactly one, and the binding it replaces is already on record in patient_key_history. Any
--    other change to these columns is refused.
CREATE OR REPLACE FUNCTION glanis_freeze_patient_links_signed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.link_generation = OLD.link_generation + 1 THEN
    IF NOT EXISTS (
      SELECT 1 FROM patient_key_history h
       WHERE h.organization_id = OLD.organization_id AND h.subject = OLD.subject
         AND h.link_generation = OLD.link_generation AND h.patient_key_id = OLD.patient_key_id
         AND h.link_statement_signed_bytes = OLD.link_statement_signed_bytes
         AND h.link_statement_signatures = OLD.link_statement_signatures
    ) THEN
      RAISE EXCEPTION 'a re-link must record the binding it retires' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.link_generation IS DISTINCT FROM OLD.link_generation
     OR NEW.link_statement_signed_bytes IS DISTINCT FROM OLD.link_statement_signed_bytes
     OR NEW.link_statement_signatures IS DISTINCT FROM OLD.link_statement_signatures
     OR NEW.patient_key IS DISTINCT FROM OLD.patient_key
     OR NEW.patient_key_id IS DISTINCT FROM OLD.patient_key_id THEN
    RAISE EXCEPTION 'signed columns on patient_links are immutable once set, except by a re-link' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- 4. Patient keys are never reused across links, including keys a rotation retired (ADR-0002 §6).
--    The function belongs to glanis_lookup (migration 0005), so it is replaced under that role; its
--    owner, grants and pinned search_path stay as 0005 set them.
--    CREATE OR REPLACE needs CREATE on the schema, granted for the statement only, as 0005 does.
DO $do$
BEGIN
  EXECUTE format('GRANT CREATE ON SCHEMA %I TO glanis_lookup', current_schema());
  SET LOCAL ROLE glanis_lookup;
  EXECUTE format(
    $f$CREATE OR REPLACE FUNCTION %I.glanis_patient_key_in_use(p_key_id text)
       RETURNS boolean
       LANGUAGE sql SECURITY DEFINER STABLE
       SET search_path = pg_catalog, %I, pg_temp
       AS $b$
         SELECT EXISTS (SELECT 1 FROM patient_links WHERE patient_key_id = p_key_id)
             OR EXISTS (SELECT 1 FROM patient_key_history WHERE patient_key_id = p_key_id)
       $b$ $f$,
    current_schema(), current_schema());
  EXECUTE format(
    $f$CREATE OR REPLACE FUNCTION %I.glanis_lookup_device(p_token_hash text)
       RETURNS TABLE(organization_id text, subject text, patient_key text, patient_key_id text, link_generation integer)
       LANGUAGE sql SECURITY DEFINER STABLE
       SET search_path = pg_catalog, %I, pg_temp
       AS $b$
         SELECT organization_id, subject, patient_key, patient_key_id, link_generation
           FROM patient_links
          WHERE (device_token_hash = p_token_hash OR p_token_hash = ANY(recovery_token_hashes))
            AND device_revoked_at IS NULL
       $b$ $f$,
    current_schema(), current_schema());
  RESET ROLE;
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM glanis_lookup', current_schema());
END $do$;
