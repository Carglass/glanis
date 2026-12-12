-- Scheduling & check-in: provider schedule templates, appointment types, appointments and their
-- append-only status history. An Encounter exists only from check-in (see encounters).

CREATE TABLE scheduling_settings (
  organization_id                  text PRIMARY KEY REFERENCES organizations(id),
  time_zone                        text NOT NULL,
  self_check_in_requires_code      boolean NOT NULL,
  self_check_in_opens_minutes      integer NOT NULL CHECK (self_check_in_opens_minutes BETWEEN 0 AND 1440),
  self_check_in_closes_minutes     integer NOT NULL CHECK (self_check_in_closes_minutes BETWEEN 0 AND 1440),
  patient_cancel_cutoff_hours      integer NOT NULL CHECK (patient_cancel_cutoff_hours BETWEEN 0 AND 168),
  patient_booking_horizon_days     integer NOT NULL CHECK (patient_booking_horizon_days BETWEEN 1 AND 365),
  updated_at                       timestamptz NOT NULL
);

-- One weekly recurring block of a provider's bookable time, in the clinic's time zone.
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
CREATE INDEX schedule_templates_clinician ON schedule_templates (organization_id, clinician_id);

CREATE TABLE appointment_types (
  organization_id   text NOT NULL REFERENCES organizations(id),
  id                text NOT NULL,
  name              text NOT NULL,
  duration_minutes  integer NOT NULL CHECK (duration_minutes BETWEEN 5 AND 480),
  patient_bookable  boolean NOT NULL,
  active            boolean NOT NULL,
  -- An encounter note template id; no foreign key, templates belong to encounters.
  note_template_id  text,
  created_at        timestamptz NOT NULL,
  PRIMARY KEY (organization_id, id)
);
CREATE UNIQUE INDEX appointment_types_name ON appointment_types (organization_id, lower(name));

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
  -- The encounter opened at check-in; no foreign key, encounters belong to their own module.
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
CREATE INDEX appointments_patient ON appointments (organization_id, subject, start_at);
-- Backstop against double booking; the service also refuses overlaps under the organization lock.
CREATE UNIQUE INDEX appointments_provider_start ON appointments (organization_id, clinician_id, start_at)
  WHERE status IN ('scheduled', 'checked_in') AND NOT walk_in;

-- Every status change, including reschedules, is recorded here and never changed.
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

-- The front desk's code for Patient App self-check-in, one per clinic day.
CREATE TABLE check_in_codes (
  organization_id text NOT NULL REFERENCES organizations(id),
  day             date NOT NULL,
  code            text NOT NULL,
  PRIMARY KEY (organization_id, day)
);

ALTER TABLE scheduling_settings       ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduling_settings       FORCE  ROW LEVEL SECURITY;
ALTER TABLE schedule_templates        ENABLE ROW LEVEL SECURITY;
ALTER TABLE schedule_templates        FORCE  ROW LEVEL SECURITY;
ALTER TABLE appointment_types         ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointment_types         FORCE  ROW LEVEL SECURITY;
ALTER TABLE appointments              ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments              FORCE  ROW LEVEL SECURITY;
ALTER TABLE appointment_status_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointment_status_events FORCE  ROW LEVEL SECURITY;
ALTER TABLE check_in_codes            ENABLE ROW LEVEL SECURITY;
ALTER TABLE check_in_codes            FORCE  ROW LEVEL SECURITY;

CREATE POLICY scheduling_settings_tenant ON scheduling_settings
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY schedule_templates_tenant ON schedule_templates
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY appointment_types_tenant ON appointment_types
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY appointments_tenant ON appointments
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY appointment_status_events_tenant ON appointment_status_events
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

CREATE POLICY check_in_codes_tenant ON check_in_codes
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
