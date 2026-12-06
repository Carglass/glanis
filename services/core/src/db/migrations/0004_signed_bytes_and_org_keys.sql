-- Phase 3: Exact canonical signed bytes storage (ADR-0009 §8), delivery acceptance tracking (ADR-0009 §9),
-- and tiered organization signing-key metadata without private key material in PostgreSQL (ADR-0010 §1).

-- 1. Remove private key custody from PostgreSQL (ADR-0010 §1).
-- Organization signing keys live strictly in OrgSigner (memory/dev, sealed keyfile, or KMS/HSM).
ALTER TABLE organizations DROP CONSTRAINT IF EXISTS organizations_check;
ALTER TABLE organizations DROP COLUMN IF EXISTS secret_key;

-- 2. Public organization key directory and dual-signed key rotation statements (ADR-0010 §1).
CREATE TABLE organization_keys (
  key_id          text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organizations(id),
  alg             text NOT NULL DEFAULT 'ML-DSA-87',
  public_key      text NOT NULL,
  status          text NOT NULL CHECK (status IN ('active', 'retired', 'revoked')),
  valid_from      timestamptz NOT NULL,
  retired_at      timestamptz,
  revoked_at      timestamptz,
  custody_tier    text NOT NULL CHECK (custody_tier IN ('memory', 'sealed-file', 'kms', 'pkcs11', 'external')),
  backend_handle  text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX organization_keys_one_active ON organization_keys (organization_id) WHERE status = 'active';
CREATE INDEX organization_keys_org ON organization_keys (organization_id);

CREATE TABLE organization_key_rotations (
  organization_id text NOT NULL REFERENCES organizations(id),
  old_key_id      text NOT NULL REFERENCES organization_keys(key_id),
  new_key_id      text NOT NULL REFERENCES organization_keys(key_id),
  statement       jsonb NOT NULL,
  signed_bytes    bytea NOT NULL,
  signatures      jsonb NOT NULL,
  rotated_at      timestamptz NOT NULL,
  PRIMARY KEY (organization_id, new_key_id)
);
CREATE TRIGGER organization_key_rotations_append_only BEFORE UPDATE OR DELETE ON organization_key_rotations
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER organization_key_rotations_no_truncate BEFORE TRUNCATE ON organization_key_rotations
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

-- 3. Append-only tables: exact signed bytes, canonical content bytes, and audit hash preimages (ADR-0009 §8).
ALTER TABLE record_versions
  ADD COLUMN header_signed_bytes bytea NOT NULL,
  ADD COLUMN header_signatures jsonb NOT NULL,
  ADD COLUMN content_canonical_bytes bytea NOT NULL;

ALTER TABLE audit_events
  ADD COLUMN preimage_bytes bytea NOT NULL,
  ADD COLUMN hash_bytes bytea NOT NULL CHECK (octet_length(hash_bytes) = 48);

ALTER TABLE feed_entries
  ADD COLUMN signed_bytes bytea,
  ADD COLUMN signatures jsonb,
  ADD COLUMN preimage_bytes bytea;

ALTER TABLE received_attachments
  ADD COLUMN signed_bytes bytea NOT NULL,
  ADD COLUMN signatures jsonb NOT NULL,
  ADD COLUMN accepted_signer_key text NOT NULL,
  ADD COLUMN accepted_signer_key_id text NOT NULL,
  ADD COLUMN accepted_link_generation integer NOT NULL DEFAULT 1;

-- 4. Mutable tables: exact signed bytes, acceptance metadata, and column-level immutability triggers (ADR-0009 §8–9).
ALTER TABLE patient_links
  ADD COLUMN link_generation integer NOT NULL DEFAULT 1,
  ADD COLUMN device_revoked_at timestamptz,
  ADD COLUMN link_statement_signed_bytes bytea NOT NULL,
  ADD COLUMN link_statement_signatures jsonb NOT NULL;

CREATE FUNCTION glanis_freeze_patient_links_signed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.link_statement_signed_bytes IS DISTINCT FROM OLD.link_statement_signed_bytes
     OR NEW.link_statement_signatures IS DISTINCT FROM OLD.link_statement_signatures THEN
    RAISE EXCEPTION 'signed columns on patient_links are immutable once set' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER patient_links_freeze_signed BEFORE UPDATE ON patient_links
  FOR EACH ROW EXECUTE FUNCTION glanis_freeze_patient_links_signed();

ALTER TABLE discovery_manifests
  ADD COLUMN manifest_signed_bytes bytea NOT NULL,
  ADD COLUMN manifest_signatures jsonb NOT NULL;

ALTER TABLE access_requests
  ADD COLUMN request_signed_bytes bytea NOT NULL,
  ADD COLUMN request_signatures jsonb NOT NULL;

CREATE FUNCTION glanis_freeze_access_requests_signed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.request_signed_bytes IS DISTINCT FROM OLD.request_signed_bytes
     OR NEW.request_signatures IS DISTINCT FROM OLD.request_signatures THEN
    RAISE EXCEPTION 'signed columns on access_requests are immutable once set' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER access_requests_freeze_signed BEFORE UPDATE ON access_requests
  FOR EACH ROW EXECUTE FUNCTION glanis_freeze_access_requests_signed();

ALTER TABLE grants
  ADD COLUMN grant_signed_bytes bytea NOT NULL,
  ADD COLUMN grant_signatures jsonb NOT NULL,
  ADD COLUMN revocation_signed_bytes bytea,
  ADD COLUMN revocation_signatures jsonb,
  ADD COLUMN accepted_signer_key text NOT NULL,
  ADD COLUMN accepted_signer_key_id text NOT NULL,
  ADD COLUMN accepted_link_generation integer NOT NULL DEFAULT 1;

CREATE FUNCTION glanis_freeze_grants_signed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.grant_signed_bytes IS DISTINCT FROM OLD.grant_signed_bytes
     OR NEW.grant_signatures IS DISTINCT FROM OLD.grant_signatures
     OR NEW.accepted_signer_key IS DISTINCT FROM OLD.accepted_signer_key
     OR NEW.accepted_signer_key_id IS DISTINCT FROM OLD.accepted_signer_key_id
     OR NEW.accepted_link_generation IS DISTINCT FROM OLD.accepted_link_generation THEN
    RAISE EXCEPTION 'signed grant columns on grants are immutable once set' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.revocation_signed_bytes IS NOT NULL AND (
     NEW.revocation_signed_bytes IS DISTINCT FROM OLD.revocation_signed_bytes
     OR NEW.revocation_signatures IS DISTINCT FROM OLD.revocation_signatures
  ) THEN
    RAISE EXCEPTION 'signed revocation columns on grants are immutable once set' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER grants_freeze_signed BEFORE UPDATE ON grants
  FOR EACH ROW EXECUTE FUNCTION glanis_freeze_grants_signed();

ALTER TABLE received_versions
  ADD COLUMN header_signed_bytes bytea NOT NULL,
  ADD COLUMN header_signatures jsonb NOT NULL,
  ADD COLUMN content_canonical_bytes bytea NOT NULL,
  ADD COLUMN source_link_signed_bytes bytea NOT NULL,
  ADD COLUMN source_link_signatures jsonb NOT NULL,
  ADD COLUMN binding_signed_bytes bytea NOT NULL,
  ADD COLUMN binding_signatures jsonb NOT NULL,
  ADD COLUMN accepted_link_generation integer NOT NULL DEFAULT 1;

CREATE FUNCTION glanis_freeze_received_versions_signed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.header_signed_bytes IS DISTINCT FROM OLD.header_signed_bytes
     OR NEW.header_signatures IS DISTINCT FROM OLD.header_signatures
     OR NEW.content_canonical_bytes IS DISTINCT FROM OLD.content_canonical_bytes
     OR NEW.source_link_signed_bytes IS DISTINCT FROM OLD.source_link_signed_bytes
     OR NEW.source_link_signatures IS DISTINCT FROM OLD.source_link_signatures
     OR NEW.binding_signed_bytes IS DISTINCT FROM OLD.binding_signed_bytes
     OR NEW.binding_signatures IS DISTINCT FROM OLD.binding_signatures
     OR NEW.accepted_link_generation IS DISTINCT FROM OLD.accepted_link_generation THEN
    RAISE EXCEPTION 'signed columns on received_versions are immutable once set' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER received_versions_freeze_signed BEFORE UPDATE ON received_versions
  FOR EACH ROW EXECUTE FUNCTION glanis_freeze_received_versions_signed();
