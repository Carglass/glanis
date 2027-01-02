-- Laboratory results reach the patient at once (docs/intent/structured-clinical-record.md). Only a physician's
-- decision about one patient, order or result holds them, so the clinic-wide setting now covers imaging reports only.
ALTER TABLE clinical_settings RENAME COLUMN result_release TO imaging_release;
ALTER TABLE clinical_settings RENAME COLUMN result_hold_days TO imaging_hold_days;

-- Signed versions the patient does not have yet. Without `release_at`, a row waits until its holds are lifted.
ALTER TABLE result_holds RENAME TO unreleased_versions;
ALTER INDEX result_holds_due RENAME TO unreleased_versions_due;
ALTER POLICY result_holds_tenant ON unreleased_versions RENAME TO unreleased_versions_tenant;
ALTER TABLE unreleased_versions
  ALTER COLUMN release_at DROP NOT NULL,
  -- The order a result is for, and the report an interpretation is about: a hold on either covers the version.
  ADD COLUMN order_id          text,
  ADD COLUMN interprets_record text;

-- Results the old setting holds have no reason of their own, so they are due now: the patient's next sync releases
-- and audits them. Imaging reports keep their date. The owner of these tables is bound by their policies while they
-- are forced, and would see no rows.
ALTER TABLE unreleased_versions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE record_versions     NO FORCE ROW LEVEL SECURITY;
UPDATE unreleased_versions u
   SET release_at = v.signed_off_at
  FROM record_versions v
 WHERE v.organization_id = u.organization_id AND v.version_id = u.version_id AND v.category = 'results';
ALTER TABLE unreleased_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE record_versions     FORCE ROW LEVEL SECURITY;

-- A physician's decision to keep results from one patient: those of one order, one result, or every new one.
CREATE TABLE result_holds (
  organization_id text        NOT NULL,
  seq             bigint      GENERATED ALWAYS AS IDENTITY,
  id              text        NOT NULL,
  subject         text        NOT NULL,
  order_id        text,
  record_id       text,
  reason          text        NOT NULL CHECK (reason ~ '\S'),
  set_by          text        NOT NULL REFERENCES clinicians(id),
  set_at          timestamptz NOT NULL,
  lifted_by       text        REFERENCES clinicians(id),
  lifted_at       timestamptz,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject),
  FOREIGN KEY (organization_id, order_id) REFERENCES lab_orders(organization_id, id),
  CHECK (order_id IS NULL OR record_id IS NULL),
  CHECK ((lifted_by IS NULL) = (lifted_at IS NULL))
);
CREATE UNIQUE INDEX result_holds_in_force
  ON result_holds (organization_id, subject, COALESCE(order_id, ''), COALESCE(record_id, '')) WHERE lifted_at IS NULL;

-- Tenant isolation, as for every organization-keyed table in 0001_init.
ALTER TABLE result_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE result_holds FORCE  ROW LEVEL SECURITY;
CREATE POLICY result_holds_tenant ON result_holds
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
