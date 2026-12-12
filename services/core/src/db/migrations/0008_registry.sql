ALTER TABLE patients
  ADD COLUMN mrn text NOT NULL DEFAULT gen_random_uuid()::text,
  ADD COLUMN phone text NOT NULL DEFAULT '',
  ADD COLUMN email text NOT NULL DEFAULT '',
  ADD COLUMN revision integer NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX patients_local_mrn ON patients (organization_id, lower(mrn));
