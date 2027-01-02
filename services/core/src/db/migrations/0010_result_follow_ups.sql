-- Follow-up of reviewed results (docs/roadmap.md, step 1). One row for each thing somebody at the clinic has to do
-- about an outside result: what a physician asked for, telling a patient whose app cannot receive a signed note, and
-- a note that says something about a value the laboratory has since replaced or withdrawn.
CREATE TABLE follow_ups (
  organization_id text        NOT NULL,
  seq             bigint      GENERATED ALWAYS AS IDENTITY,
  id              text        NOT NULL,
  kind            text        NOT NULL CHECK (kind IN ('task', 'contact', 'outdated-note')),
  subject         text        NOT NULL,
  -- The record of the outside result.
  record_id       text        NOT NULL,
  -- The signed note to tell the patient about, or that is out of date.
  note_record_id  text,
  owner_id        text        NOT NULL REFERENCES clinicians(id),
  instructions    text,
  due_on          date,
  opened_by       text        REFERENCES clinicians(id),
  opened_at       timestamptz NOT NULL,
  -- Without `closed_by`, a later result or note made it unnecessary.
  closed_by       text        REFERENCES clinicians(id),
  closed_at       timestamptz,
  closing_note    text,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, subject) REFERENCES patients(organization_id, subject),
  CHECK ((kind = 'task') = (instructions IS NOT NULL)),
  CHECK ((kind = 'task') = (note_record_id IS NULL)),
  CHECK (closed_at IS NOT NULL OR (closed_by IS NULL AND closing_note IS NULL))
);
CREATE INDEX follow_ups_subject ON follow_ups (organization_id, subject);
CREATE INDEX follow_ups_open ON follow_ups (organization_id, seq) WHERE closed_at IS NULL;

-- Each time staff tried to reach the patient. The id comes from the client, so a repeated request adds one row.
CREATE TABLE contact_attempts (
  organization_id text        NOT NULL,
  seq             bigint      GENERATED ALWAYS AS IDENTITY,
  id              text        NOT NULL,
  follow_up_id    text        NOT NULL,
  method          text        NOT NULL CHECK (method IN ('phone', 'in-person', 'letter', 'other')),
  outcome         text        NOT NULL CHECK (outcome IN ('reached', 'message-left', 'no-answer')),
  note            text,
  made_by         text        NOT NULL REFERENCES clinicians(id),
  made_at         timestamptz NOT NULL,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, follow_up_id) REFERENCES follow_ups(organization_id, id)
);
CREATE INDEX contact_attempts_follow_up ON contact_attempts (organization_id, follow_up_id);

-- What the physician sent with the acknowledgement, so that a repeated request is told from a different one.
ALTER TABLE result_reviews ADD COLUMN request_hash text;

-- Tenant isolation, as for every organization-keyed table in 0001_init.
ALTER TABLE follow_ups ENABLE ROW LEVEL SECURITY;
ALTER TABLE follow_ups FORCE  ROW LEVEL SECURITY;
CREATE POLICY follow_ups_tenant ON follow_ups
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
ALTER TABLE contact_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_attempts FORCE  ROW LEVEL SECURITY;
CREATE POLICY contact_attempts_tenant ON contact_attempts
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
