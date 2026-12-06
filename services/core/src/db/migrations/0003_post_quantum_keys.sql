-- ML-DSA-87 keys (ADR-0009 §2) are 2592 bytes, 3456 base64url characters: larger than a
-- PostgreSQL B-tree index entry can hold, so uniqueness of patient keys moves to their
-- 64-character key ID (ADR-0009 §3). Foundation's Ed25519 data is not migrated (ADR-0009 §8):
-- the node refuses to start on a database that still holds pre-ML-DSA-87 organization keys.
ALTER TABLE patient_links DROP CONSTRAINT IF EXISTS patient_links_patient_key_key;
ALTER TABLE patient_links ADD COLUMN patient_key_id text;
ALTER TABLE patient_links ADD CONSTRAINT patient_links_patient_key_id_key UNIQUE (patient_key_id);
