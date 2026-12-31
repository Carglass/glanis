-- Laboratory orders (docs/roadmap.md, step 1). The order's status, its delivery, the delivery of its cancellation
-- and the flag that asks for a decision are separate columns: none of them implies another.
CREATE TABLE lab_orders (
  organization_id       text        NOT NULL,
  -- Also the order's number at the laboratory, so a repeated send is recognisably the same order.
  id                    text        NOT NULL,
  encounter_id          text        NOT NULL,
  subject               text        NOT NULL,
  title                 text        NOT NULL,
  code                  jsonb       NOT NULL,
  instructions          text        NOT NULL,
  diagnoses             jsonb       NOT NULL,
  labels                jsonb       NOT NULL,
  owner_id              text        NOT NULL REFERENCES clinicians(id),
  expected_by           date        NOT NULL,
  status                text        NOT NULL CHECK (status IN ('draft', 'placed', 'resulted', 'reviewed', 'cancelled')),
  drafted_by            text        NOT NULL REFERENCES clinicians(id),
  drafted_at            timestamptz NOT NULL,
  authorized_by         text        REFERENCES clinicians(id),
  authorized_at         timestamptz,
  -- Fixed by the first attempt, so that every repeat says the same.
  message               jsonb,
  cancelled_by          text        REFERENCES clinicians(id),
  cancelled_at          timestamptz,
  cancel_reason         text,
  destination           text,
  delivery_status       text        CHECK (delivery_status IN ('sent', 'acknowledged', 'failed')),
  delivery_attempts     integer     NOT NULL DEFAULT 0,
  delivery_at           timestamptz,
  delivery_error        text,
  cancellation_status   text        CHECK (cancellation_status IN ('pending', 'acknowledged')),
  cancellation_attempts integer     NOT NULL DEFAULT 0,
  cancellation_at       timestamptz,
  cancellation_error    text,
  flag                  text        CHECK (flag IN ('visit-cancelled', 'entered-in-error', 'retracted-wrong-patient')),
  flagged_at            timestamptz,
  -- The signed record that refers to this order, from the visit's sign-off.
  version_id            text,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, encounter_id) REFERENCES encounters(organization_id, id),
  FOREIGN KEY (organization_id, version_id) REFERENCES record_versions(organization_id, version_id),
  CHECK (status IN ('draft', 'cancelled') OR (authorized_by IS NOT NULL AND authorized_at IS NOT NULL)),
  CHECK ((status = 'cancelled') = (cancelled_by IS NOT NULL AND cancelled_at IS NOT NULL AND cancel_reason IS NOT NULL)),
  CHECK (delivery_status IS NULL OR (authorized_at IS NOT NULL AND destination IS NOT NULL AND message IS NOT NULL)),
  CHECK (cancellation_status IS NULL OR (status = 'cancelled' AND delivery_status IS NOT NULL)),
  CHECK ((flag IS NULL) = (flagged_at IS NULL))
);
CREATE INDEX lab_orders_encounter ON lab_orders (organization_id, encounter_id);
CREATE INDEX lab_orders_open ON lab_orders (organization_id, expected_by)
  WHERE status = 'placed' OR flag IS NOT NULL OR cancellation_status = 'pending';

-- Tenant isolation, as for every organization-keyed table in 0001_init.
ALTER TABLE lab_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_orders FORCE  ROW LEVEL SECURITY;
CREATE POLICY lab_orders_tenant ON lab_orders
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
