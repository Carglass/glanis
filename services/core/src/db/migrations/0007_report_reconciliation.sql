-- Matching reports to orders and resolving held ones (docs/roadmap.md, step 1).
ALTER TABLE external_reports
  ADD COLUMN report_status text NOT NULL DEFAULT 'final'
    CHECK (report_status IN ('partial', 'final', 'corrected', 'cancelled')),
  -- The order the report names, as the laboratory wrote it: it may not exist.
  ADD COLUMN order_id      text;
ALTER TABLE external_reports ALTER COLUMN report_status DROP DEFAULT;
CREATE INDEX external_reports_order ON external_reports (organization_id, order_id);
CREATE INDEX external_reports_version ON external_reports (organization_id, version_id);

-- What happened to a report after it was received, oldest first. The last entry counts. Retracting the record a
-- report was filed as withdraws it, and it waits for a decision again.
CREATE TABLE report_decisions (
  organization_id text        NOT NULL,
  seq             bigint      GENERATED ALWAYS AS IDENTITY,
  report_id       text        NOT NULL,
  decision        text        NOT NULL CHECK (decision IN ('attached', 'rejected', 'withdrawn')),
  order_id        text,
  version_id      text,
  decided_by      text        NOT NULL REFERENCES clinicians(id),
  decided_at      timestamptz NOT NULL,
  note            text,
  PRIMARY KEY (organization_id, report_id, seq),
  FOREIGN KEY (organization_id, report_id) REFERENCES external_reports(organization_id, id),
  FOREIGN KEY (organization_id, order_id) REFERENCES lab_orders(organization_id, id),
  FOREIGN KEY (organization_id, version_id) REFERENCES record_versions(organization_id, version_id),
  CHECK ((decision = 'attached') = (version_id IS NOT NULL AND order_id IS NOT NULL)),
  CHECK ((decision = 'withdrawn') = (note IS NULL))
);
CREATE INDEX report_decisions_order ON report_decisions (organization_id, order_id);
CREATE INDEX report_decisions_version ON report_decisions (organization_id, version_id);

CREATE TRIGGER report_decisions_append_only BEFORE UPDATE OR DELETE ON report_decisions
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER report_decisions_no_truncate BEFORE TRUNCATE ON report_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

-- Tenant isolation, as for every organization-keyed table in 0001_init.
ALTER TABLE report_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_decisions FORCE  ROW LEVEL SECURITY;
CREATE POLICY report_decisions_tenant ON report_decisions
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
