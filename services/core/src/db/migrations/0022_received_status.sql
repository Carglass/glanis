-- A disclosure survives deletion of the received copy. These are issuer-scoped
-- identifiers only, one for the chain and one for the exact version.
ALTER TABLE disclosures ADD COLUMN status_keys text[] NOT NULL DEFAULT '{}';

CREATE TABLE received_status_notices (
  organization_id text NOT NULL,
  subject text NOT NULL,
  status_key text NOT NULL,
  signed_bytes bytea NOT NULL,
  signatures jsonb NOT NULL,
  received_at timestamptz NOT NULL,
  PRIMARY KEY (organization_id, subject, status_key),
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject)
);
ALTER TABLE received_status_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE received_status_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY received_status_tenant ON received_status_notices
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
CREATE TRIGGER received_status_append_only BEFORE UPDATE OR DELETE ON received_status_notices
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER received_status_no_truncate BEFORE TRUNCATE ON received_status_notices
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();
