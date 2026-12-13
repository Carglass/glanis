-- Glanis provider node schema.
-- Every table holding patient or clinic data is keyed by organization_id first and protected by
-- FORCE ROW LEVEL SECURITY. Signed/hashed records store exact canonical BYTEA bytes as the sole
-- source of truth (no duplicate jsonb projections).

-- ── Shared trigger functions ────────────────────────────────────────────

CREATE FUNCTION glanis_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$;

CREATE FUNCTION glanis_patients_normalize() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.display_name_norm := lower(trim(regexp_replace(NEW.display_name, '[[:space:]]+', ' ', 'g')));
  NEW.phone_digits := regexp_replace(NEW.phone, '[^0-9]', '', 'g');
  NEW.mrn_norm := lower(NEW.mrn);
  NEW.email_norm := lower(NEW.email);
  RETURN NEW;
END;
$$;

CREATE FUNCTION glanis_appointment_types_normalize() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.name_norm := lower(NEW.name);
  RETURN NEW;
END;
$$;

-- ── Organizations & signing-key directory (zero private keys in PostgreSQL) ──

CREATE TABLE organizations (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  public_key  text NOT NULL,
  hosted      boolean NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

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
CREATE INDEX organization_keys_org ON organization_keys (organization_id, valid_from);

CREATE TABLE organization_key_rotations (
  organization_id text NOT NULL REFERENCES organizations(id),
  old_key_id      text NOT NULL REFERENCES organization_keys(key_id),
  new_key_id      text NOT NULL REFERENCES organization_keys(key_id),
  signed_bytes    bytea NOT NULL,
  signatures      jsonb NOT NULL,
  rotated_at      timestamptz NOT NULL,
  PRIMARY KEY (organization_id, new_key_id)
);
CREATE INDEX organization_key_rotations_org_time ON organization_key_rotations (organization_id, rotated_at);
CREATE TRIGGER organization_key_rotations_append_only BEFORE UPDATE OR DELETE ON organization_key_rotations
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER organization_key_rotations_no_truncate BEFORE TRUNCATE ON organization_key_rotations
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

-- ── Clinicians & BFF sessions ───────────────────────────────────────────

CREATE TABLE clinicians (
  id              text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organizations(id),
  display_name    text NOT NULL,
  role            text NOT NULL,
  token_hash      text NOT NULL UNIQUE,
  dev_token       text,
  active          boolean NOT NULL DEFAULT true,
  oidc_issuer     text,
  oidc_subject    text,
  CONSTRAINT clinicians_oidc_identity_pair CHECK ((oidc_issuer IS NULL) = (oidc_subject IS NULL))
);
CREATE INDEX clinicians_org ON clinicians (organization_id, display_name, id);
CREATE UNIQUE INDEX clinicians_oidc_identity ON clinicians (oidc_issuer, oidc_subject) WHERE oidc_issuer IS NOT NULL;

CREATE TABLE clinician_sessions (
  id              text PRIMARY KEY,
  token_hash      text NOT NULL UNIQUE,
  organization_id text NOT NULL REFERENCES organizations(id),
  clinician_id    text NOT NULL REFERENCES clinicians(id),
  method          text NOT NULL CHECK (method IN ('oidc', 'dev')),
  created_at      timestamptz NOT NULL,
  last_seen_at    timestamptz NOT NULL,
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX clinician_sessions_expiry ON clinician_sessions (organization_id, expires_at);
CREATE INDEX clinician_sessions_revoked ON clinician_sessions (organization_id, revoked_at) WHERE revoked_at IS NOT NULL;
CREATE INDEX clinician_sessions_active_clinician ON clinician_sessions (organization_id, clinician_id) WHERE revoked_at IS NULL;

-- Pre-authentication OIDC login state (not tenant-scoped; consumed once via DELETE ... RETURNING).
CREATE TABLE oidc_login_states (
  ref_hash              text PRIMARY KEY,
  state                 text NOT NULL,
  nonce                 text NOT NULL,
  code_verifier         text NOT NULL,
  previous_session_hash text,
  created_at            timestamptz NOT NULL,
  expires_at            timestamptz NOT NULL
);
CREATE INDEX oidc_login_states_expiry ON oidc_login_states (expires_at);

-- ── Patients, linking & key rotation ────────────────────────────────────

CREATE TABLE patients (
  organization_id   text NOT NULL REFERENCES organizations(id),
  subject           text NOT NULL,
  display_name      text NOT NULL,
  birth_date        date NOT NULL,
  mrn               text NOT NULL DEFAULT gen_random_uuid()::text,
  phone             text NOT NULL DEFAULT '',
  email             text NOT NULL DEFAULT '',
  revision          integer NOT NULL DEFAULT 1,
  display_name_norm text NOT NULL DEFAULT '',
  phone_digits      text NOT NULL DEFAULT '',
  mrn_norm          text NOT NULL DEFAULT '',
  email_norm        text NOT NULL DEFAULT '',
  created_at        timestamptz NOT NULL,
  PRIMARY KEY (organization_id, subject)
);
CREATE TRIGGER patients_normalize BEFORE INSERT OR UPDATE ON patients
  FOR EACH ROW EXECUTE FUNCTION glanis_patients_normalize();
-- Plain normalized columns use leakproof `text = text`, so PostgreSQL pushes them into Index Cond even under FORCE RLS.
CREATE UNIQUE INDEX patients_local_mrn ON patients (organization_id, mrn_norm);
CREATE INDEX patients_org_name ON patients (organization_id, display_name);
CREATE INDEX patients_match_name_dob ON patients (organization_id, display_name_norm, birth_date);
CREATE INDEX patients_match_email ON patients (organization_id, email_norm) WHERE email_norm <> '';
CREATE INDEX patients_match_phone ON patients (organization_id, phone_digits) WHERE phone_digits <> '';

CREATE TABLE link_codes (
  code_hash       text PRIMARY KEY,
  organization_id text NOT NULL,
  subject         text NOT NULL,
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz,
  purpose         text NOT NULL DEFAULT 'link' CHECK (purpose IN ('link', 'relink')),
  link_generation integer,
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject),
  CONSTRAINT link_codes_generation_matches_purpose CHECK ((purpose = 'relink') = (link_generation IS NOT NULL))
);

CREATE TABLE patient_links (
  organization_id             text NOT NULL,
  subject                     text NOT NULL,
  patient_key                 text NOT NULL,
  patient_key_id              text NOT NULL UNIQUE,
  link_generation             integer NOT NULL DEFAULT 1,
  link_statement_signed_bytes bytea NOT NULL,
  link_statement_signatures   jsonb NOT NULL,
  device_token_hash           text NOT NULL UNIQUE,
  recovery_token_hashes       text[] NOT NULL DEFAULT '{}',
  device_revoked_at           timestamptz,
  linked_at                   timestamptz NOT NULL,
  PRIMARY KEY (organization_id, subject),
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject)
);
-- Partial GIN index excludes ordinary unrevoked links with empty recovery arrays.
CREATE INDEX patient_links_recovery_tokens ON patient_links USING gin (recovery_token_hashes)
  WHERE device_revoked_at IS NULL AND cardinality(recovery_token_hashes) > 0;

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

CREATE FUNCTION glanis_freeze_patient_links_signed() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE TRIGGER patient_links_freeze_signed BEFORE UPDATE ON patient_links
  FOR EACH ROW EXECUTE FUNCTION glanis_freeze_patient_links_signed();

-- ── Clinical drafts & immutable signed record versions ──────────────────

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
CREATE INDEX drafts_subject ON drafts (organization_id, subject, updated_at DESC);

CREATE TABLE record_versions (
  organization_id         text NOT NULL,
  version_id              text NOT NULL,
  record_id               text NOT NULL,
  subject                 text NOT NULL,
  category                text NOT NULL,
  header_signed_bytes     bytea NOT NULL,
  header_signatures       jsonb NOT NULL,
  content_canonical_bytes bytea NOT NULL,
  signed_off_at           timestamptz NOT NULL,
  PRIMARY KEY (organization_id, version_id),
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject)
);
CREATE INDEX record_versions_subject ON record_versions (organization_id, subject, signed_off_at DESC);
CREATE INDEX record_versions_record ON record_versions (organization_id, record_id, signed_off_at, version_id);
CREATE TRIGGER record_versions_append_only BEFORE UPDATE OR DELETE ON record_versions
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER record_versions_no_truncate BEFORE TRUNCATE ON record_versions
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

-- ── Hash-chained audit log & per-patient change feed ────────────────────

CREATE TABLE audit_heads (
  organization_id text PRIMARY KEY REFERENCES organizations(id),
  seq             bigint NOT NULL,
  head            text NOT NULL
);

CREATE TABLE audit_events (
  organization_id text NOT NULL,
  seq             bigint NOT NULL,
  subject         text,
  hash            text NOT NULL,
  preimage_bytes  bytea NOT NULL,
  hash_bytes      bytea NOT NULL CHECK (octet_length(hash_bytes) = 48),
  PRIMARY KEY (organization_id, seq)
);
CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

CREATE TABLE feed_heads (
  organization_id text NOT NULL,
  subject         text NOT NULL,
  seq             bigint NOT NULL,
  PRIMARY KEY (organization_id, subject)
);

-- Signed record versions and audit events are referenced by primary key rather than duplicated;
-- access requests and status assertions carry their signed bytes directly; consent-acks carry jsonb.
CREATE TABLE feed_entries (
  organization_id text NOT NULL,
  subject         text NOT NULL,
  seq             bigint NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('record-version', 'audit-event', 'access-request', 'status-assertion', 'consent-ack')),
  payload         jsonb,
  signed_bytes    bytea,
  signatures      jsonb,
  version_id      text,
  audit_seq       bigint,
  created_at      timestamptz NOT NULL,
  PRIMARY KEY (organization_id, subject, seq),
  FOREIGN KEY (organization_id, version_id) REFERENCES record_versions(organization_id, version_id),
  FOREIGN KEY (organization_id, audit_seq) REFERENCES audit_events(organization_id, seq),
  CHECK ((kind = 'record-version') = (version_id IS NOT NULL)),
  CHECK ((kind = 'audit-event') = (audit_seq IS NOT NULL)),
  CHECK ((kind IN ('access-request', 'status-assertion')) = (signed_bytes IS NOT NULL AND signatures IS NOT NULL)),
  CHECK ((kind = 'consent-ack') = (payload IS NOT NULL))
);
CREATE TRIGGER feed_entries_append_only BEFORE UPDATE OR DELETE ON feed_entries
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER feed_entries_no_truncate BEFORE TRUNCATE ON feed_entries
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

-- ── Consent, manifests, grants, received copies & disclosures ───────────

CREATE TABLE discovery_manifests (
  organization_id       text NOT NULL,
  subject               text NOT NULL,
  manifest_signed_bytes bytea NOT NULL,
  manifest_signatures   jsonb NOT NULL,
  issued_at             timestamptz NOT NULL,
  PRIMARY KEY (organization_id, subject)
);

CREATE TABLE access_requests (
  organization_id      text NOT NULL,
  id                   text NOT NULL,
  subject              text NOT NULL,
  request_signed_bytes bytea NOT NULL,
  request_signatures   jsonb NOT NULL,
  status               text NOT NULL CHECK (status IN ('pending', 'declined', 'granted')),
  created_at           timestamptz NOT NULL,
  decided_at           timestamptz,
  PRIMARY KEY (organization_id, id)
);
CREATE INDEX access_requests_subject ON access_requests (organization_id, subject, created_at DESC);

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

CREATE TABLE grants (
  organization_id          text NOT NULL,
  id                       text NOT NULL,
  subject                  text NOT NULL,
  grant_signed_bytes       bytea NOT NULL,
  grant_signatures         jsonb NOT NULL,
  status                   text NOT NULL CHECK (status IN ('active', 'revoked', 'expired', 'replaced')),
  expires_at               timestamptz NOT NULL,
  applied_at               timestamptz NOT NULL,
  ended_at                 timestamptz,
  revocation_signed_bytes  bytea,
  revocation_signatures    jsonb,
  accepted_signer_key      text NOT NULL,
  accepted_signer_key_id   text NOT NULL,
  accepted_link_generation integer NOT NULL DEFAULT 1,
  PRIMARY KEY (organization_id, id)
);
CREATE INDEX grants_active_expiry ON grants (organization_id, expires_at) WHERE status = 'active';
CREATE INDEX grants_active_subject_expiry ON grants (organization_id, subject, expires_at) WHERE status = 'active';
CREATE INDEX grants_subject ON grants (organization_id, subject, applied_at DESC);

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

CREATE TABLE received_versions (
  organization_id          text NOT NULL,
  version_id               text NOT NULL,
  record_id                text NOT NULL,
  subject                  text NOT NULL,
  source_org_id            text NOT NULL,
  category                 text NOT NULL,
  header_signed_bytes      bytea NOT NULL,
  header_signatures        jsonb NOT NULL,
  content_canonical_bytes  bytea NOT NULL,
  source_link_signed_bytes bytea NOT NULL,
  source_link_signatures   jsonb NOT NULL,
  binding_signed_bytes     bytea NOT NULL,
  binding_signatures       jsonb NOT NULL,
  accepted_link_generation integer NOT NULL DEFAULT 1,
  state                    text NOT NULL CHECK (state IN ('active', 'sealed')),
  first_accessed_at        timestamptz,
  received_at              timestamptz NOT NULL,
  PRIMARY KEY (organization_id, version_id)
);
CREATE INDEX received_versions_subject ON received_versions (organization_id, subject, received_at DESC);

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

CREATE TABLE disclosures (
  organization_id text NOT NULL,
  grant_id        text NOT NULL,
  version_id      text NOT NULL,
  disclosed_at    timestamptz NOT NULL,
  status_keys     text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (organization_id, grant_id, version_id),
  FOREIGN KEY (organization_id, grant_id) REFERENCES grants(organization_id, id)
);
CREATE INDEX disclosures_grant_stats ON disclosures (organization_id, grant_id) INCLUDE (disclosed_at);
CREATE TRIGGER disclosures_append_only BEFORE UPDATE OR DELETE ON disclosures
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER disclosures_no_truncate BEFORE TRUNCATE ON disclosures
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

CREATE TABLE received_status_notices (
  organization_id text NOT NULL,
  subject         text NOT NULL,
  status_key      text NOT NULL,
  signed_bytes    bytea NOT NULL,
  signatures      jsonb NOT NULL,
  received_at     timestamptz NOT NULL,
  PRIMARY KEY (organization_id, subject, status_key),
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject)
);
CREATE TRIGGER received_status_append_only BEFORE UPDATE OR DELETE ON received_status_notices
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER received_status_no_truncate BEFORE TRUNCATE ON received_status_notices
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

CREATE TABLE received_attachments (
  organization_id          text NOT NULL,
  subject                  text NOT NULL,
  record_id                text NOT NULL,
  kind                     text NOT NULL CHECK (kind IN ('label-assertion', 'patient-restriction')),
  body_hash                text NOT NULL,
  signed_bytes             bytea NOT NULL,
  signatures               jsonb NOT NULL,
  accepted_signer_key      text NOT NULL,
  accepted_signer_key_id   text NOT NULL,
  accepted_link_generation integer NOT NULL DEFAULT 1,
  received_at              timestamptz NOT NULL,
  PRIMARY KEY (organization_id, subject, body_hash)
);
CREATE TRIGGER received_attachments_append_only BEFORE UPDATE OR DELETE ON received_attachments
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER received_attachments_no_truncate BEFORE TRUNCATE ON received_attachments
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

-- ── Scheduling & check-in ───────────────────────────────────────────────

CREATE TABLE scheduling_settings (
  organization_id              text PRIMARY KEY REFERENCES organizations(id),
  time_zone                    text NOT NULL,
  self_check_in_requires_code  boolean NOT NULL,
  self_check_in_opens_minutes  integer NOT NULL CHECK (self_check_in_opens_minutes BETWEEN 0 AND 1440),
  self_check_in_closes_minutes integer NOT NULL CHECK (self_check_in_closes_minutes BETWEEN 0 AND 1440),
  patient_cancel_cutoff_hours  integer NOT NULL CHECK (patient_cancel_cutoff_hours BETWEEN 0 AND 168),
  patient_booking_horizon_days integer NOT NULL CHECK (patient_booking_horizon_days BETWEEN 1 AND 365),
  updated_at                   timestamptz NOT NULL
);

CREATE TABLE schedule_templates (
  organization_id text NOT NULL REFERENCES organizations(id),
  id              text NOT NULL,
  clinician_id    text NOT NULL REFERENCES clinicians(id),
  weekday         integer NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  start_minute    integer NOT NULL CHECK (start_minute BETWEEN 0 AND 1439),
  end_minute      integer NOT NULL CHECK (end_minute BETWEEN 1 AND 1440),
  slot_minutes    integer NOT NULL CHECK (slot_minutes BETWEEN 5 AND 240),
  effective_from  date NOT NULL,
  effective_to    date,
  created_at      timestamptz NOT NULL,
  PRIMARY KEY (organization_id, id),
  CHECK (end_minute > start_minute),
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);
CREATE INDEX schedule_templates_clinician ON schedule_templates (organization_id, clinician_id, weekday, start_minute);

CREATE TABLE appointment_types (
  organization_id  text NOT NULL REFERENCES organizations(id),
  id               text NOT NULL,
  name             text NOT NULL,
  name_norm        text NOT NULL DEFAULT '',
  duration_minutes integer NOT NULL CHECK (duration_minutes BETWEEN 5 AND 480),
  patient_bookable boolean NOT NULL,
  active           boolean NOT NULL,
  note_template_id text,
  created_at       timestamptz NOT NULL,
  PRIMARY KEY (organization_id, id)
);
CREATE TRIGGER appointment_types_normalize BEFORE INSERT OR UPDATE ON appointment_types
  FOR EACH ROW EXECUTE FUNCTION glanis_appointment_types_normalize();
CREATE UNIQUE INDEX appointment_types_name ON appointment_types (organization_id, name_norm);

CREATE TABLE appointments (
  organization_id     text NOT NULL,
  id                  text NOT NULL,
  subject             text NOT NULL,
  clinician_id        text NOT NULL REFERENCES clinicians(id),
  appointment_type_id text NOT NULL,
  start_at            timestamptz NOT NULL,
  end_at              timestamptz NOT NULL,
  status              text NOT NULL CHECK (status IN ('scheduled', 'checked_in', 'cancelled', 'no_show')),
  walk_in             boolean NOT NULL,
  booked_by           text NOT NULL CHECK (booked_by IN ('staff', 'patient')),
  reason_for_visit    text,
  encounter_id        text,
  checked_in_at       timestamptz,
  check_in_source     text CHECK (check_in_source IN ('front-desk', 'patient-app')),
  cancel_reason       text,
  revision            integer NOT NULL DEFAULT 1,
  created_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject),
  FOREIGN KEY (organization_id, appointment_type_id) REFERENCES appointment_types(organization_id, id),
  CHECK (end_at > start_at),
  CHECK ((status = 'checked_in') = (checked_in_at IS NOT NULL)),
  CHECK ((status = 'checked_in') = (encounter_id IS NOT NULL))
);
CREATE INDEX appointments_calendar ON appointments (organization_id, start_at);
CREATE INDEX appointments_provider ON appointments (organization_id, clinician_id, start_at);
CREATE INDEX appointments_patient_end ON appointments (organization_id, subject, end_at);
CREATE INDEX appointments_active_provider_window ON appointments (organization_id, clinician_id, start_at, end_at)
  WHERE status IN ('scheduled', 'checked_in');
CREATE INDEX appointments_active_org_window ON appointments (organization_id, start_at, end_at)
  WHERE status IN ('scheduled', 'checked_in');
CREATE UNIQUE INDEX appointments_provider_start ON appointments (organization_id, clinician_id, start_at)
  WHERE status IN ('scheduled', 'checked_in') AND NOT walk_in;

CREATE TABLE appointment_status_events (
  organization_id       text NOT NULL,
  seq                   bigint GENERATED ALWAYS AS IDENTITY,
  appointment_id        text NOT NULL,
  action                text NOT NULL
    CHECK (action IN ('booked', 'walked_in', 'rescheduled', 'cancelled', 'no_show', 'checked_in')),
  from_status           text,
  to_status             text NOT NULL,
  actor_kind            text NOT NULL CHECK (actor_kind IN ('staff', 'patient')),
  actor_clinician_id    text REFERENCES clinicians(id),
  actor_display_name    text NOT NULL,
  reason                text,
  start_at              timestamptz NOT NULL,
  clinician_id          text NOT NULL,
  previous_start_at     timestamptz,
  previous_clinician_id text,
  at                    timestamptz NOT NULL,
  PRIMARY KEY (organization_id, seq),
  FOREIGN KEY (organization_id, appointment_id) REFERENCES appointments(organization_id, id),
  CHECK ((actor_kind = 'staff') = (actor_clinician_id IS NOT NULL))
);
CREATE INDEX appointment_status_events_appointment ON appointment_status_events (organization_id, appointment_id, seq);
CREATE TRIGGER appointment_status_events_append_only
  BEFORE UPDATE OR DELETE ON appointment_status_events
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();

CREATE TABLE check_in_codes (
  organization_id text NOT NULL REFERENCES organizations(id),
  day             date NOT NULL,
  code            text NOT NULL,
  PRIMARY KEY (organization_id, day)
);

-- ── Encounters, addenda, status assertions & note templates ─────────────

CREATE TABLE encounters (
  organization_id       text NOT NULL,
  id                    text NOT NULL,
  subject               text NOT NULL,
  appointment_id        text,
  clinician_id          text REFERENCES clinicians(id),
  visit_type            text,
  source                text NOT NULL CHECK (source IN ('front-desk', 'patient-app')),
  status                text NOT NULL CHECK (status IN ('arrived', 'roomed', 'in_progress', 'signed', 'cancelled')),
  revision              integer NOT NULL CHECK (revision >= 1),
  rooming               jsonb NOT NULL,
  documentation         jsonb NOT NULL,
  arrived_at            timestamptz NOT NULL,
  roomed_at             timestamptz,
  started_at            timestamptz,
  signed_at             timestamptz,
  signed_by             text REFERENCES clinicians(id),
  signed_by_role        text,
  cancelled_at          timestamptz,
  cancelled_by          text,
  cancel_reason         text,
  published_version_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at            timestamptz NOT NULL,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject),
  CHECK ((status = 'signed') = (signed_at IS NOT NULL AND signed_by IS NOT NULL AND signed_by_role IS NOT NULL)),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL AND cancel_reason IS NOT NULL))
);
CREATE UNIQUE INDEX encounters_appointment ON encounters (organization_id, appointment_id)
  WHERE appointment_id IS NOT NULL;
CREATE INDEX encounters_open ON encounters (organization_id, arrived_at)
  WHERE status IN ('arrived', 'roomed', 'in_progress');
CREATE INDEX encounters_subject ON encounters (organization_id, subject, arrived_at DESC);

CREATE FUNCTION glanis_encounter_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'encounters are never deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('signed', 'cancelled') THEN
    RAISE EXCEPTION 'encounter % is % and can no longer change', OLD.id, OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.organization_id <> OLD.organization_id OR NEW.id <> OLD.id OR NEW.subject <> OLD.subject
     OR NEW.appointment_id IS DISTINCT FROM OLD.appointment_id THEN
    RAISE EXCEPTION 'an encounter''s identity is fixed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER encounters_guard BEFORE UPDATE OR DELETE ON encounters
  FOR EACH ROW EXECUTE FUNCTION glanis_encounter_guard();
CREATE TRIGGER encounters_no_truncate BEFORE TRUNCATE ON encounters
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

CREATE TABLE encounter_addenda (
  organization_id text NOT NULL,
  id              text NOT NULL,
  encounter_id    text NOT NULL,
  subject         text NOT NULL,
  author_id       text NOT NULL REFERENCES clinicians(id),
  author_role     text NOT NULL,
  text            text NOT NULL,
  record_id       text NOT NULL,
  version_id      text NOT NULL,
  created_at      timestamptz NOT NULL,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, encounter_id) REFERENCES encounters(organization_id, id),
  FOREIGN KEY (organization_id, version_id) REFERENCES record_versions(organization_id, version_id)
);
CREATE INDEX encounter_addenda_encounter ON encounter_addenda (organization_id, encounter_id, created_at);
CREATE TRIGGER encounter_addenda_append_only BEFORE UPDATE OR DELETE ON encounter_addenda
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER encounter_addenda_no_truncate BEFORE TRUNCATE ON encounter_addenda
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

CREATE TABLE record_status_assertions (
  organization_id text NOT NULL,
  id              text NOT NULL,
  record_id       text NOT NULL,
  version_id      text,
  subject         text NOT NULL,
  status          text NOT NULL CHECK (status IN ('entered-in-error', 'retracted-wrong-patient')),
  signed_bytes    bytea NOT NULL,
  signatures      jsonb NOT NULL,
  reason          text NOT NULL,
  actor_id        text NOT NULL REFERENCES clinicians(id),
  issued_at       timestamptz NOT NULL,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject),
  CHECK ((status = 'entered-in-error') = (version_id IS NOT NULL))
);
CREATE UNIQUE INDEX record_status_wrong_patient ON record_status_assertions (organization_id, record_id)
  WHERE status = 'retracted-wrong-patient';
CREATE UNIQUE INDEX record_status_entered_in_error ON record_status_assertions (organization_id, version_id)
  WHERE status = 'entered-in-error';
CREATE INDEX record_status_subject ON record_status_assertions (organization_id, subject, issued_at, id);
CREATE INDEX record_status_record ON record_status_assertions (organization_id, record_id, issued_at, id);
CREATE TRIGGER record_status_assertions_append_only BEFORE UPDATE OR DELETE ON record_status_assertions
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER record_status_assertions_no_truncate BEFORE TRUNCATE ON record_status_assertions
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

CREATE TABLE note_templates (
  organization_id text NOT NULL REFERENCES organizations(id),
  id              text NOT NULL,
  name            text NOT NULL,
  visit_type      text,
  sections        jsonb NOT NULL,
  phrases         jsonb NOT NULL,
  updated_by      text NOT NULL REFERENCES clinicians(id),
  updated_at      timestamptz NOT NULL,
  PRIMARY KEY (organization_id, id)
);
CREATE UNIQUE INDEX note_templates_visit_type ON note_templates (organization_id, visit_type)
  WHERE visit_type IS NOT NULL;

-- ── Row-Level Security & narrow SECURITY DEFINER lookups ────────────────

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'glanis_lookup') THEN
    CREATE ROLE glanis_lookup NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN
  NULL;
END $$;

DO $$
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO glanis_lookup', current_schema());
END $$;

-- Enable & force RLS on organizations and every organization_id-scoped table.
ALTER TABLE organizations              ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations              FORCE  ROW LEVEL SECURITY;
CREATE POLICY organizations_tenant ON organizations
  FOR ALL
  USING (id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (id = NULLIF(current_setting('glanis.organization_id', true), ''));

DO $$
DECLARE
  tbl text;
  tenant_tables text[] := ARRAY[
    'organization_keys',
    'organization_key_rotations',
    'clinicians',
    'clinician_sessions',
    'patients',
    'link_codes',
    'patient_links',
    'patient_key_history',
    'drafts',
    'record_versions',
    'audit_heads',
    'audit_events',
    'feed_heads',
    'feed_entries',
    'discovery_manifests',
    'access_requests',
    'grants',
    'received_versions',
    'received_status_notices',
    'disclosures',
    'received_attachments',
    'scheduling_settings',
    'schedule_templates',
    'appointment_types',
    'appointments',
    'appointment_status_events',
    'check_in_codes',
    'encounters',
    'encounter_addenda',
    'record_status_assertions',
    'note_templates'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', current_schema(), tbl);
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', current_schema(), tbl);
    EXECUTE format(
      $p$CREATE POLICY %I ON %I.%I FOR ALL
           USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
           WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))$p$,
      tbl || '_tenant', current_schema(), tbl
    );
  END LOOP;
END $$;

-- Read-only lookup privileges for glanis_lookup (plus FOR SHARE lock on organization_keys).
GRANT SELECT ON clinicians, clinician_sessions, patient_links, patient_key_history, link_codes, organizations, organization_keys TO glanis_lookup;
GRANT UPDATE ON organization_keys TO glanis_lookup;

CREATE POLICY clinicians_lookup          ON clinicians          FOR SELECT TO glanis_lookup USING (true);
CREATE POLICY clinician_sessions_lookup  ON clinician_sessions  FOR SELECT TO glanis_lookup USING (true);
CREATE POLICY patient_links_lookup       ON patient_links       FOR SELECT TO glanis_lookup USING (true);
CREATE POLICY patient_key_history_lookup ON patient_key_history FOR SELECT TO glanis_lookup USING (true);
CREATE POLICY link_codes_lookup          ON link_codes          FOR SELECT TO glanis_lookup USING (true);
CREATE POLICY organizations_lookup       ON organizations       FOR SELECT TO glanis_lookup USING (true);
CREATE POLICY organization_keys_lookup   ON organization_keys   FOR SELECT TO glanis_lookup USING (true);
CREATE POLICY organization_keys_share    ON organization_keys   FOR UPDATE TO glanis_lookup USING (true) WITH CHECK (false);

CREATE FUNCTION glanis_lookup_clinician(p_token_hash text)
RETURNS TABLE(id text, organization_id text, display_name text, role text)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT id, organization_id, display_name, role
    FROM clinicians
   WHERE token_hash = p_token_hash AND active;
$$;

-- Uses the unique B-tree on device_token_hash first and only probes the tiny partial GIN index
-- on recovery_token_hashes if the primary lookup misses.
CREATE FUNCTION glanis_lookup_device(p_token_hash text)
RETURNS TABLE(organization_id text, subject text, patient_key text, patient_key_id text, link_generation integer)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT organization_id, subject, patient_key, patient_key_id, link_generation
    FROM patient_links
   WHERE device_token_hash = p_token_hash AND device_revoked_at IS NULL
  UNION ALL
  SELECT organization_id, subject, patient_key, patient_key_id, link_generation
    FROM patient_links
   WHERE recovery_token_hashes @> ARRAY[p_token_hash]
     AND cardinality(recovery_token_hashes) > 0
     AND device_token_hash <> p_token_hash
     AND device_revoked_at IS NULL
   LIMIT 1;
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
  SELECT EXISTS (SELECT 1 FROM patient_links WHERE patient_key_id = p_key_id)
      OR EXISTS (SELECT 1 FROM patient_key_history WHERE patient_key_id = p_key_id);
$$;

CREATE FUNCTION glanis_list_organizations()
RETURNS TABLE(id text, name text, public_key text, hosted boolean)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT id, name, public_key, hosted
    FROM organizations
   ORDER BY name;
$$;

CREATE FUNCTION glanis_list_organization_names(p_org_ids text[])
RETURNS TABLE(id text, name text)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT id, name
    FROM organizations
   WHERE id = ANY(p_org_ids);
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

CREATE FUNCTION glanis_list_organization_keys_for_orgs(p_org_ids text[])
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
   WHERE organization_id = ANY(p_org_ids)
   ORDER BY organization_id, valid_from;
$$;

CREATE FUNCTION glanis_lock_org_keys_for_share(p_key_ids text[])
RETURNS TABLE(key_id text, organization_id text, status text)
LANGUAGE sql SECURITY DEFINER VOLATILE AS $$
  SELECT key_id, organization_id, status
    FROM organization_keys
   WHERE key_id = ANY(p_key_ids)
   ORDER BY key_id
   FOR SHARE;
$$;

CREATE FUNCTION glanis_lookup_clinician_session(p_token_hash text, p_now timestamptz)
RETURNS TABLE(
  session_id text,
  organization_id text,
  clinician_id text,
  display_name text,
  role text,
  method text,
  created_at timestamptz,
  last_seen_at timestamptz,
  expires_at timestamptz
)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT s.id, s.organization_id, c.id, c.display_name, c.role, s.method, s.created_at, s.last_seen_at, s.expires_at
    FROM clinician_sessions s
    JOIN clinicians c ON c.id = s.clinician_id AND c.organization_id = s.organization_id
   WHERE s.token_hash = p_token_hash
     AND s.revoked_at IS NULL
     AND s.expires_at > p_now
     AND c.active;
$$;

CREATE FUNCTION glanis_lookup_clinician_oidc(p_issuer text, p_subject text)
RETURNS TABLE(id text, organization_id text, display_name text, role text)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT id, organization_id, display_name, role
    FROM clinicians
   WHERE oidc_issuer = p_issuer AND oidc_subject = p_subject AND active;
$$;

CREATE FUNCTION glanis_lookup_dev_clinician(p_clinician_id text)
RETURNS TABLE(id text, organization_id text, display_name text, role text)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT id, organization_id, display_name, role
    FROM clinicians
   WHERE id = p_clinician_id AND dev_token IS NOT NULL AND active;
$$;

CREATE FUNCTION glanis_list_dev_clinician_accounts()
RETURNS TABLE(id text, display_name text, role text, organization_name text)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT c.id, c.display_name, c.role, o.name AS organization_name
    FROM clinicians c
    JOIN organizations o ON o.id = c.organization_id
   WHERE c.dev_token IS NOT NULL AND c.active
   ORDER BY o.name, c.display_name;
$$;

DO $$
DECLARE
  fn text;
  fns text[] := ARRAY[
    'glanis_lookup_clinician(text)',
    'glanis_lookup_device(text)',
    'glanis_lookup_link_code(text)',
    'glanis_patient_key_in_use(text)',
    'glanis_list_organizations()',
    'glanis_list_organization_names(text[])',
    'glanis_get_organization_public(text)',
    'glanis_list_organization_keys()',
    'glanis_list_organization_keys_for_orgs(text[])',
    'glanis_lock_org_keys_for_share(text[])',
    'glanis_lookup_clinician_session(text, timestamptz)',
    'glanis_lookup_clinician_oidc(text, text)',
    'glanis_lookup_dev_clinician(text)',
    'glanis_list_dev_clinician_accounts()'
  ];
BEGIN
  EXECUTE format('GRANT CREATE ON SCHEMA %I TO glanis_lookup', current_schema());
  FOREACH fn IN ARRAY fns LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = pg_catalog, %I, pg_temp', current_schema(), fn, current_schema());
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %I.%s FROM PUBLIC', current_schema(), fn);
    EXECUTE format('ALTER FUNCTION %I.%s OWNER TO glanis_lookup', current_schema(), fn);
  END LOOP;
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM glanis_lookup', current_schema());
END $$;
