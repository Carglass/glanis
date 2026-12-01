-- Verified labels and restrictions about received records (ADR-0003 §6), kept apart from the copies
-- they protect: deleting a copy must never erase the reason it was withheld. Immutable.
-- Written to also upgrade development databases created while this table briefly lived in 0001
-- with a narrower key.
CREATE TABLE IF NOT EXISTS received_attachments (
  organization_id text NOT NULL,
  subject         text NOT NULL,
  record_id       text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('label-assertion', 'patient-restriction')),
  object          jsonb NOT NULL,
  body_hash       text NOT NULL,
  received_at     timestamptz NOT NULL
);
DROP INDEX IF EXISTS received_attachments_subject;
ALTER TABLE received_attachments DROP CONSTRAINT IF EXISTS received_attachments_pkey;
ALTER TABLE received_attachments ADD PRIMARY KEY (organization_id, subject, body_hash);
DROP TRIGGER IF EXISTS received_attachments_append_only ON received_attachments;
CREATE TRIGGER received_attachments_append_only BEFORE UPDATE OR DELETE ON received_attachments
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
DROP TRIGGER IF EXISTS received_attachments_no_truncate ON received_attachments;
CREATE TRIGGER received_attachments_no_truncate BEFORE TRUNCATE ON received_attachments
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();
