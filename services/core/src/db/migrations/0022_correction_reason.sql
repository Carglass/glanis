-- Provider-only metadata on the immutable version, outside signed content and patient feeds.
ALTER TABLE record_versions ADD COLUMN correction_reason text;
