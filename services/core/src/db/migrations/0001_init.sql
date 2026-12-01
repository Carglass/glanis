-- Glanis provider node schema (ADR-0006).
-- Every table holding patient data is keyed by organization_id first.

CREATE FUNCTION glanis_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$;

-- Organizations known to this node: hosted ones carry a signing key (ADR-0007).
CREATE TABLE organizations (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  public_key    text NOT NULL,
  hosted        boolean NOT NULL,
  secret_key    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (hosted = (secret_key IS NOT NULL))
);

CREATE TABLE clinicians (
  id              text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organizations(id),
  display_name    text NOT NULL,
  role            text NOT NULL,
  token_hash      text NOT NULL UNIQUE,
  dev_token       text,
  active          boolean NOT NULL DEFAULT true
);

CREATE TABLE patients (
  organization_id text NOT NULL REFERENCES organizations(id),
  subject         text NOT NULL,
  display_name    text NOT NULL,
  birth_date      date NOT NULL,
  created_at      timestamptz NOT NULL,
  PRIMARY KEY (organization_id, subject)
);

CREATE TABLE link_codes (
  code_hash       text PRIMARY KEY,
  organization_id text NOT NULL,
  subject         text NOT NULL,
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz,
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject)
);

CREATE TABLE patient_links (
  organization_id   text NOT NULL,
  subject           text NOT NULL,
  patient_key       text NOT NULL UNIQUE,
  link_statement    jsonb NOT NULL,
  device_token_hash text NOT NULL UNIQUE,
  linked_at         timestamptz NOT NULL,
  PRIMARY KEY (organization_id, subject),
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject)
);

-- Drafts are the only mutable clinical content (ADR-0002 §2).
CREATE TABLE drafts (
  id              text PRIMARY KEY,
  organization_id text NOT NULL,
  subject         text NOT NULL,
  author_id       text NOT NULL REFERENCES clinicians(id),
  category        text NOT NULL,
  labels          jsonb NOT NULL,
  content         jsonb NOT NULL,
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL,
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject)
);

-- Signed-off versions authored here. Immutable.
CREATE TABLE record_versions (
  organization_id text NOT NULL,
  version_id      text NOT NULL,
  record_id       text NOT NULL,
  subject         text NOT NULL,
  category        text NOT NULL,
  header          jsonb NOT NULL,
  content         jsonb NOT NULL,
  signed_off_at   timestamptz NOT NULL,
  PRIMARY KEY (organization_id, version_id),
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject)
);
CREATE INDEX record_versions_subject ON record_versions (organization_id, subject);
CREATE TRIGGER record_versions_append_only BEFORE UPDATE OR DELETE ON record_versions
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();

-- Per-organization, hash-chained audit log (ADR-0002 §5). Immutable.
CREATE TABLE audit_heads (
  organization_id text PRIMARY KEY REFERENCES organizations(id),
  seq             bigint NOT NULL,
  head            text NOT NULL
);
CREATE TABLE audit_events (
  organization_id text NOT NULL,
  seq             bigint NOT NULL,
  event           jsonb NOT NULL,
  subject         text,
  hash            text NOT NULL,
  PRIMARY KEY (organization_id, seq)
);
CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();

-- Per-patient change feed (ADR-0002 §3). Immutable.
CREATE TABLE feed_heads (
  organization_id text NOT NULL,
  subject         text NOT NULL,
  seq             bigint NOT NULL,
  PRIMARY KEY (organization_id, subject)
);
CREATE TABLE feed_entries (
  organization_id text NOT NULL,
  subject         text NOT NULL,
  seq             bigint NOT NULL,
  kind            text NOT NULL,
  payload         jsonb NOT NULL,
  created_at      timestamptz NOT NULL,
  PRIMARY KEY (organization_id, subject, seq)
);
CREATE TRIGGER feed_entries_append_only BEFORE UPDATE OR DELETE ON feed_entries
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();

CREATE TABLE discovery_manifests (
  organization_id text NOT NULL,
  subject         text NOT NULL,
  manifest        jsonb NOT NULL,
  issued_at       timestamptz NOT NULL,
  PRIMARY KEY (organization_id, subject)
);

CREATE TABLE access_requests (
  organization_id text NOT NULL,
  id              text NOT NULL,
  subject         text NOT NULL,
  request         jsonb NOT NULL,
  status          text NOT NULL CHECK (status IN ('pending', 'declined', 'granted')),
  created_at      timestamptz NOT NULL,
  decided_at      timestamptz,
  PRIMARY KEY (organization_id, id)
);
CREATE INDEX access_requests_subject ON access_requests (organization_id, subject);

-- Grants where this node's organization is the grantee.
CREATE TABLE grants (
  organization_id text NOT NULL,
  id              text NOT NULL,
  subject         text NOT NULL,
  grant_object    jsonb NOT NULL,
  status          text NOT NULL CHECK (status IN ('active', 'revoked', 'expired', 'replaced')),
  expires_at      timestamptz NOT NULL,
  applied_at      timestamptz NOT NULL,
  ended_at        timestamptz,
  revocation      jsonb,
  PRIMARY KEY (organization_id, id)
);
CREATE INDEX grants_active_expiry ON grants (expires_at) WHERE status = 'active';
CREATE INDEX grants_subject ON grants (organization_id, subject);

-- Received copies of records authored elsewhere (ADR-0003 §6–7).
CREATE TABLE received_versions (
  organization_id   text NOT NULL,
  version_id        text NOT NULL,
  record_id         text NOT NULL,
  subject           text NOT NULL,
  source_org_id     text NOT NULL,
  category          text NOT NULL,
  bundle            jsonb NOT NULL,
  state             text NOT NULL CHECK (state IN ('active', 'sealed')),
  first_accessed_at timestamptz,
  received_at       timestamptz NOT NULL,
  PRIMARY KEY (organization_id, version_id)
);
CREATE INDEX received_versions_subject ON received_versions (organization_id, subject);

-- Disclosure record: exactly which versions were disclosed under each grant (ADR-0003 §7). Immutable.
CREATE TABLE disclosures (
  organization_id text NOT NULL,
  grant_id        text NOT NULL,
  version_id      text NOT NULL,
  disclosed_at    timestamptz NOT NULL,
  PRIMARY KEY (organization_id, grant_id, version_id),
  FOREIGN KEY (organization_id, grant_id) REFERENCES grants(organization_id, id)
);
CREATE TRIGGER disclosures_append_only BEFORE UPDATE OR DELETE ON disclosures
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER record_versions_no_truncate BEFORE TRUNCATE ON record_versions
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER feed_entries_no_truncate BEFORE TRUNCATE ON feed_entries
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER disclosures_no_truncate BEFORE TRUNCATE ON disclosures
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

-- Verified labels and restrictions about received records (ADR-0003 §6), kept apart from the copies
-- they protect: deleting a copy must never erase the reason it was withheld. Immutable.
CREATE TABLE received_attachments (
  organization_id text NOT NULL,
  subject         text NOT NULL,
  record_id       text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('label-assertion', 'patient-restriction')),
  object          jsonb NOT NULL,
  body_hash       text NOT NULL,
  received_at     timestamptz NOT NULL,
  PRIMARY KEY (organization_id, body_hash)
);
CREATE INDEX received_attachments_subject ON received_attachments (organization_id, subject);
CREATE TRIGGER received_attachments_append_only BEFORE UPDATE OR DELETE ON received_attachments
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER received_attachments_no_truncate BEFORE TRUNCATE ON received_attachments
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();
