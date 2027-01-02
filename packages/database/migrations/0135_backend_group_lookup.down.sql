SET LOCAL lock_timeout = '2s';
SELECT pg_catalog.pg_advisory_xact_lock(1397967206);
LOCK TABLE public.sync_backend_executor IN SHARE ROW EXCLUSIVE MODE;
DO $migration$
DECLARE
  target regprocedure := 'public.sync_backend_command(text,jsonb,jsonb)'::regprocedure;
  previous_search_path text := pg_catalog.current_setting('search_path');
  original text;
BEGIN
  PERFORM pg_catalog.set_config('search_path','pg_catalog, pg_temp',true);
  IF EXISTS (SELECT 1 FROM public.sync_backend_executor WHERE state <> 'STOPPED')
    OR EXISTS (SELECT 1 FROM public.sync_backend_read_slots) THEN
    RAISE EXCEPTION 'backend must be stopped before changing group lookup';
  END IF;
  IF encode(sha256(convert_to(replace(pg_get_functiondef(target),E'\r\n',E'\n'),'UTF8')),'hex') <> '72492332252b38ef7f00ece1a79e3f0ff9eb139b7f43992f3ae9ee1c8807576f' THEN
    RAISE EXCEPTION 'unexpected backend command before rollback 135';
  END IF;
  SELECT definition INTO STRICT original FROM public.sync_extension_function_backup
    WHERE revision=135 AND identity='public.sync_backend_command(text,jsonb,jsonb)';
  IF encode(sha256(convert_to(replace(original,E'\r\n',E'\n'),'UTF8')),'hex') <> 'f3873b14dc25a6aba6239eaeff60a56eafb9e9983bd09154d76fb955bfc26740' THEN
    RAISE EXCEPTION 'unexpected backend command backup for rollback 135';
  END IF;
  EXECUTE original;
  DELETE FROM public.sync_extension_function_backup
    WHERE revision=135 AND identity='public.sync_backend_command(text,jsonb,jsonb)';
  PERFORM pg_catalog.set_config('search_path',previous_search_path,true);
END
$migration$;
