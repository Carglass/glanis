-- Result release policy (docs/intent/structured-clinical-record.md): a clinic releases results and
-- imaging reports to the patient immediately, or holds them briefly for clinician review.
ALTER TABLE clinical_settings
  ADD COLUMN result_release   text    NOT NULL DEFAULT 'immediate'
    CHECK (result_release IN ('immediate', 'clinician-review')),
  ADD COLUMN result_hold_days integer NOT NULL DEFAULT 3
    CHECK (result_hold_days BETWEEN 1 AND 14);

-- One row per signed version waiting for release. Its feed entry is written when a physician releases
-- it or `release_at` passes, and the row is deleted then; a retracted version's row is deleted unreleased.
CREATE TABLE result_holds (
  -- Sign-off order: a record's versions release in chain order.
  seq             bigint      GENERATED ALWAYS AS IDENTITY,
  organization_id text        NOT NULL,
  version_id      text        NOT NULL,
  record_id       text        NOT NULL,
  subject         text        NOT NULL,
  release_at      timestamptz NOT NULL,
  PRIMARY KEY (organization_id, version_id),
  FOREIGN KEY (organization_id, version_id) REFERENCES record_versions(organization_id, version_id)
);
CREATE INDEX result_holds_due ON result_holds (organization_id, subject, release_at);

-- Tenant isolation, as for every organization-keyed table in 0001_init.
ALTER TABLE result_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE result_holds FORCE  ROW LEVEL SECURITY;

CREATE POLICY result_holds_tenant ON result_holds
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
