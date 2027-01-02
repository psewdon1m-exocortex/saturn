-- A quiet root can still have many abandoned sessions. Keep the periodic
-- cleanup and recovery probes off the successful publication history.
CREATE INDEX operation_journal_error_upload_idx
  ON operation_journal (error_code, upload_id)
  WHERE error_code IS NOT NULL;
