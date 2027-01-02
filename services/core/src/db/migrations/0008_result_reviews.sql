-- Review of outside results (docs/roadmap.md, step 1). Each clinic decides how long a critical result may wait.
ALTER TABLE clinical_settings
  ADD COLUMN critical_review_minutes integer NOT NULL DEFAULT 60 CHECK (critical_review_minutes BETWEEN 5 AND 1440);

-- One row each time a filed report needs a physician's review: when it arrives, when a later version replaces it and
-- when the laboratory withdraws it. A record's last row is the one that counts, so reviewing what an earlier row asked
-- about never closes a later one.
CREATE TABLE result_reviews (
  seq             bigint      GENERATED ALWAYS AS IDENTITY,
  organization_id text        NOT NULL,
  id              text        NOT NULL,
  record_id       text        NOT NULL,
  version_id      text        NOT NULL,
  subject         text        NOT NULL,
  order_id        text        NOT NULL,
  reason          text        NOT NULL CHECK (reason IN ('reported', 'corrected', 'cancelled')),
  opened_at       timestamptz NOT NULL,
  -- Set only for critical work: from then on it is for every physician of the clinic.
  due_at          timestamptz,
  reviewed_by     text        REFERENCES clinicians(id),
  reviewed_at     timestamptz,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, version_id) REFERENCES record_versions(organization_id, version_id),
  FOREIGN KEY (organization_id, order_id) REFERENCES lab_orders(organization_id, id),
  CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL))
);
CREATE INDEX result_reviews_record ON result_reviews (organization_id, record_id, seq);
CREATE INDEX result_reviews_subject ON result_reviews (organization_id, subject);
CREATE INDEX result_reviews_order ON result_reviews (organization_id, order_id);
CREATE INDEX result_reviews_open ON result_reviews (organization_id, opened_at) WHERE reviewed_by IS NULL;

-- Tenant isolation, as for every organization-keyed table in 0001_init.
ALTER TABLE result_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE result_reviews FORCE  ROW LEVEL SECURITY;
CREATE POLICY result_reviews_tenant ON result_reviews
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
