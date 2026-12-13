-- Structured clinical record (docs/intent/structured-clinical-record.md): how a clinic codes and
-- measures. One row per organization; a clinic without a row uses the defaults in the API contract.
CREATE TABLE clinical_settings (
  organization_id    text PRIMARY KEY REFERENCES organizations(id),
  terminology_region text NOT NULL CHECK (terminology_region IN ('us', 'eu')),
  unit_system        text NOT NULL CHECK (unit_system IN ('metric', 'us-customary')),
  updated_by         text NOT NULL REFERENCES clinicians(id),
  updated_at         timestamptz NOT NULL
);

-- Tenant isolation, as for every organization-keyed table in 0001_init.
ALTER TABLE clinical_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE clinical_settings FORCE  ROW LEVEL SECURITY;

CREATE POLICY clinical_settings_tenant ON clinical_settings
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
