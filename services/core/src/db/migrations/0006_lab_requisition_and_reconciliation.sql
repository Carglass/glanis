-- A printed requisition can reach any laboratory, so cancelling an order after one was issued raises its own flag.
-- A reconciliation closes a flag without removing it: a misfiled order keeps withholding its patient.
ALTER TABLE lab_orders
  ADD COLUMN requisition_issued_at  timestamptz,
  ADD COLUMN reconciled_by          text REFERENCES clinicians(id),
  ADD COLUMN reconciled_at          timestamptz,
  ADD COLUMN reconciliation_outcome text
    CHECK (reconciliation_outcome IN ('not-received', 'will-not-run', 'will-run', 'already-run')),
  ADD COLUMN reconciliation_note    text,
  DROP CONSTRAINT lab_orders_flag_check,
  ADD CONSTRAINT lab_orders_flag_check
    CHECK (flag IN ('visit-cancelled', 'entered-in-error', 'retracted-wrong-patient', 'requisition-issued')),
  ADD CONSTRAINT lab_orders_requisition_check CHECK (requisition_issued_at IS NULL OR authorized_at IS NOT NULL),
  ADD CONSTRAINT lab_orders_reconciliation_check CHECK (
    CASE WHEN reconciled_at IS NULL
      THEN reconciled_by IS NULL AND reconciliation_outcome IS NULL AND reconciliation_note IS NULL
      ELSE reconciled_by IS NOT NULL AND reconciliation_outcome IS NOT NULL AND flag IS NOT NULL
    END);
