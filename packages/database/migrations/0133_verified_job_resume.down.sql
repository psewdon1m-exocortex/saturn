SELECT pg_advisory_xact_lock(1397967206);
DO $rollback$ DECLARE body text; BEGIN
 IF EXISTS(SELECT 1 FROM catalog_upload_recovery_plans p JOIN operation_journal j ON j.id=p.operation_id
   JOIN sync_backend_tasks t ON t.id=(p.physical_proof->>'writeTaskId')::uuid
   WHERE p.state='APPLIED' AND (j.upload_execution_job IS NOT NULL OR t.payload->>'schema'='saturn.backend-write-verified-once.v1'))
 THEN RAISE EXCEPTION 'recovery_evidence_requires_retention'; END IF;
 SELECT definition INTO STRICT body FROM sync_extension_function_backup WHERE revision=133;
 EXECUTE body;
END $rollback$;
DELETE FROM sync_extension_function_backup WHERE revision=133;
