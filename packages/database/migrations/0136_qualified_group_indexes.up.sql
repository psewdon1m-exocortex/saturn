-- Preserve the function body pinned by existing v3 qualification receipts.
-- 135 is immutable. Keep both verified definitions for a reversible transition.
SET LOCAL lock_timeout = '2s';
SELECT pg_catalog.pg_advisory_xact_lock(1397967206);
LOCK TABLE public.sync_backend_executor IN SHARE ROW EXCLUSIVE MODE;
DO $migration$
DECLARE
  target regprocedure := 'public.sync_backend_command(text,jsonb,jsonb)'::regprocedure;
  previous_search_path text := pg_catalog.current_setting('search_path');
  current_definition text;
  saved_definition text;
  restore_hash text := 'f3873b14dc25a6aba6239eaeff60a56eafb9e9983bd09154d76fb955bfc26740';
BEGIN
  PERFORM pg_catalog.set_config('search_path','pg_catalog, pg_temp',true);
  IF EXISTS (SELECT 1 FROM public.sync_backend_executor WHERE state <> 'STOPPED')
    OR EXISTS (SELECT 1 FROM public.sync_backend_read_slots) THEN
    RAISE EXCEPTION 'backend must be stopped before changing group lookup';
  END IF;
  current_definition := pg_get_functiondef(target);
  IF encode(sha256(convert_to(replace(current_definition,E'\r\n',E'\n'),'UTF8')),'hex') <> '72492332252b38ef7f00ece1a79e3f0ff9eb139b7f43992f3ae9ee1c8807576f' THEN
    RAISE EXCEPTION 'unexpected backend command before migration 136';
  END IF;
  SELECT definition INTO STRICT saved_definition FROM public.sync_extension_function_backup
    WHERE revision=135 AND identity='public.sync_backend_command(text,jsonb,jsonb)';
  IF encode(sha256(convert_to(replace(saved_definition,E'\r\n',E'\n'),'UTF8')),'hex') <> restore_hash THEN
    RAISE EXCEPTION 'unexpected backend command backup for revision 136';
  END IF;
  INSERT INTO public.sync_extension_function_backup(revision,identity,definition)
    VALUES (136,'public.sync_backend_command(text,jsonb,jsonb)',current_definition);
  EXECUTE saved_definition;
  IF encode(sha256(convert_to(replace(pg_get_functiondef(target),E'\r\n',E'\n'),'UTF8')),'hex') <> restore_hash THEN
    RAISE EXCEPTION 'backend command restoration mismatch for revision 136';
  END IF;
  PERFORM pg_catalog.set_config('search_path',previous_search_path,true);
END
$migration$;

-- Give the planner an index condition before the correlated membership
-- checks. Even groups of four can otherwise pay the cost of compiling
-- that subplan despite never entering it.
CREATE INDEX catalog_publication_group_size_idx
  ON public.catalog_upload_publication_groups (cardinality(members))
  WHERE cardinality(members) > 4;
CREATE INDEX operation_journal_pending_publication_idx
  ON public.operation_journal (id)
  WHERE sync_result IS NULL AND upload_effect_state = 'physical_pending';
