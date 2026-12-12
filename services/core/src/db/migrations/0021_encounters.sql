-- Clinic day: encounters (rooming, visit documentation, sign-off), addenda, record status
-- assertions (entered-in-error / wrong-patient retractions) and note templates.
--
-- An encounter's rooming and documentation are mutable working state until it is signed or
-- cancelled; then the row is frozen (trigger below). Signing publishes immutable record_versions.

CREATE TABLE encounters (
  organization_id       text NOT NULL,
  id                    text NOT NULL,
  subject               text NOT NULL,
  -- The checked-in appointment; null for a walk-in. No foreign key: scheduling owns appointments.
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

-- Signed and cancelled encounters are final: no further change, and no encounter is ever deleted.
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

-- Append-only addenda to signed encounter notes. Each is also a signed `encounters` record version.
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

-- Signed status assertions about this organization's own records. Immutable.
-- `entered-in-error` names one version; `retracted-wrong-patient` retracts the whole record.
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
CREATE INDEX record_status_subject ON record_status_assertions (organization_id, subject);
CREATE TRIGGER record_status_assertions_append_only BEFORE UPDATE OR DELETE ON record_status_assertions
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER record_status_assertions_no_truncate BEFORE TRUNCATE ON record_status_assertions
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

-- Clinic-configured note templates, optionally bound to a visit (appointment) type.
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

-- Tenant isolation, as for every organization-keyed table (0005).
ALTER TABLE encounters               ENABLE ROW LEVEL SECURITY;
ALTER TABLE encounters               FORCE  ROW LEVEL SECURITY;
ALTER TABLE encounter_addenda        ENABLE ROW LEVEL SECURITY;
ALTER TABLE encounter_addenda        FORCE  ROW LEVEL SECURITY;
ALTER TABLE record_status_assertions ENABLE ROW LEVEL SECURITY;
ALTER TABLE record_status_assertions FORCE  ROW LEVEL SECURITY;
ALTER TABLE note_templates           ENABLE ROW LEVEL SECURITY;
ALTER TABLE note_templates           FORCE  ROW LEVEL SECURITY;

CREATE POLICY encounters_tenant ON encounters
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
CREATE POLICY encounter_addenda_tenant ON encounter_addenda
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
CREATE POLICY record_status_assertions_tenant ON record_status_assertions
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
CREATE POLICY note_templates_tenant ON note_templates
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
