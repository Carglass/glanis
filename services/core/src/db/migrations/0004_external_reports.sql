-- Reports from outside the clinic (docs/roadmap.md, step 1). A verified report is filed as a record version
-- under its external author. Anything uncertain is held here and reaches neither the chart nor the patient.

-- Connections allowed to deliver reports, and the laboratories each one reports for.
CREATE TABLE report_sources (
  organization_id text        NOT NULL REFERENCES organizations(id),
  id              text        NOT NULL,
  name            text        NOT NULL,
  authors         jsonb       NOT NULL,
  token_hash      text        NOT NULL UNIQUE,
  created_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  PRIMARY KEY (organization_id, id)
);

-- Every report as received, once per content.
CREATE TABLE external_reports (
  organization_id     text        NOT NULL,
  id                  text        NOT NULL,
  source_id           text        NOT NULL,
  report_id           text        NOT NULL,
  author_organization text        NOT NULL,
  report_bytes        bytea       NOT NULL,
  report_hash         text        NOT NULL,
  received_at         timestamptz NOT NULL,
  -- The version it was filed as; NULL while held.
  version_id          text,
  hold_reasons        jsonb       NOT NULL,
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, source_id, report_hash),
  FOREIGN KEY (organization_id, source_id) REFERENCES report_sources(organization_id, id),
  FOREIGN KEY (organization_id, version_id) REFERENCES record_versions(organization_id, version_id),
  CHECK ((version_id IS NULL) = (jsonb_array_length(hold_reasons) > 0))
);
CREATE INDEX external_reports_report ON external_reports (organization_id, source_id, author_organization, report_id);
CREATE INDEX external_reports_held ON external_reports (organization_id, received_at) WHERE version_id IS NULL;

CREATE TRIGGER external_reports_append_only BEFORE UPDATE OR DELETE ON external_reports
  FOR EACH ROW EXECUTE FUNCTION glanis_reject_mutation();
CREATE TRIGGER external_reports_no_truncate BEFORE TRUNCATE ON external_reports
  FOR EACH STATEMENT EXECUTE FUNCTION glanis_reject_mutation();

-- Tenant isolation, as for every organization-keyed table in 0001_init.
ALTER TABLE report_sources   ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_sources   FORCE  ROW LEVEL SECURITY;
ALTER TABLE external_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_reports FORCE  ROW LEVEL SECURITY;

CREATE POLICY report_sources_tenant ON report_sources
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
CREATE POLICY external_reports_tenant ON external_reports
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));

-- A source presents only its token, so its organization is looked up as in 0001_init.
GRANT SELECT ON report_sources TO glanis_lookup;
CREATE POLICY report_sources_lookup ON report_sources FOR SELECT TO glanis_lookup USING (true);

CREATE FUNCTION glanis_lookup_report_source(p_token_hash text)
RETURNS TABLE(id text, organization_id text)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT id, organization_id
    FROM report_sources
   WHERE token_hash = p_token_hash AND revoked_at IS NULL;
$$;

DO $$
BEGIN
  EXECUTE format('GRANT CREATE ON SCHEMA %I TO glanis_lookup', current_schema());
  EXECUTE format('ALTER FUNCTION %I.glanis_lookup_report_source(text) SET search_path = pg_catalog, %I, pg_temp', current_schema(), current_schema());
  EXECUTE format('REVOKE EXECUTE ON FUNCTION %I.glanis_lookup_report_source(text) FROM PUBLIC', current_schema());
  EXECUTE format('ALTER FUNCTION %I.glanis_lookup_report_source(text) OWNER TO glanis_lookup', current_schema());
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM glanis_lookup', current_schema());
END $$;
