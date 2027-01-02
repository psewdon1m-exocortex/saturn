-- A valid group must contain the first operation and that operation must
-- already point to this group. Seek the candidate by those two primary
-- keys before applying ALL existing member, path, claim and state checks.
-- An unbounded correlated search can trigger PostgreSQL JIT on each
-- submission, even when <=4 members make the subplan unreachable.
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
  original := pg_get_functiondef(target);
  IF encode(sha256(convert_to(replace(original,E'\r\n',E'\n'),'UTF8')),'hex') <> 'f3873b14dc25a6aba6239eaeff60a56eafb9e9983bd09154d76fb955bfc26740' THEN
    RAISE EXCEPTION 'unexpected backend command before migration 135';
  END IF;
  INSERT INTO public.sync_extension_function_backup(revision,identity,definition)
    VALUES (135,'public.sync_backend_command(text,jsonb,jsonb)',original);
  EXECUTE replace(replace(original,E'\r\n',E'\n'),$old$WHERE cardinality(cg.members)=jsonb_array_length(payload->'body'->'members') AND cardinality(cg.members)>4$old$,
    replace($new$WHERE cg.id=(
          SELECT first_item.upload_publication_group
          FROM public.operation_journal first_item
          WHERE first_item.id=CASE
            WHEN (payload->'body'->'members'->0->>'operationId') ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
            THEN (payload->'body'->'members'->0->>'operationId')::uuid
          END
        ) AND cardinality(cg.members)=jsonb_array_length(payload->'body'->'members') AND cardinality(cg.members)>4$new$,E'\r\n',E'\n'));
  IF encode(sha256(convert_to(replace(pg_get_functiondef(target),E'\r\n',E'\n'),'UTF8')),'hex') <> '72492332252b38ef7f00ece1a79e3f0ff9eb139b7f43992f3ae9ee1c8807576f' THEN
    RAISE EXCEPTION 'unexpected backend command after migration 135';
  END IF;
  PERFORM pg_catalog.set_config('search_path',previous_search_path,true);
END
$migration$;
