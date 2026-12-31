-- Offline continuation of a single unfinished CREATE from an immutable job.
-- Keep 0125's operator, isolation, claim, binding and physical preconditions.
SELECT pg_advisory_xact_lock(1397967206);
INSERT INTO sync_extension_function_backup SELECT 133,p.oid::regprocedure::text,pg_get_functiondef(p.oid)
 FROM pg_proc p WHERE p.oid='public.catalog_upload_resume_unstarted_v1(jsonb)'::regprocedure;
DO $upgrade$
DECLARE body text; needle text;
BEGIN
 SELECT definition INTO STRICT body FROM sync_extension_function_backup WHERE revision=133;
 needle := 'OR j.upload_publication_group IS NOT NULL OR j.upload_execution_job IS NOT NULL';
 IF strpos(body,needle)=0 THEN RAISE EXCEPTION 'original resume job guard changed'; END IF;
 body := replace(body,needle,$job$OR j.upload_publication_group IS NOT NULL
   OR (j.upload_execution_job IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.sync_small_execution_jobs job
      WHERE job.id=j.upload_execution_job AND job.root_id=j.sync_root_id
        AND job.device_id=(j.upload_intent->>'deviceId')::uuid
        AND j.upload_intent->>'deviceKind'='windows_sync'
        AND cardinality(job.members) BETWEEN 1 AND 16 AND j.id=ANY(job.members)
        AND cardinality(job.members)=(SELECT count(DISTINCT m) FROM unnest(job.members) m)
        AND NOT EXISTS(SELECT 1 FROM unnest(job.members) m LEFT JOIN public.operation_journal peer ON peer.id=m
          WHERE peer.id IS NULL OR peer.upload_execution_job IS DISTINCT FROM job.id
           OR peer.sync_root_id IS DISTINCT FROM job.root_id
           OR peer.upload_intent->>'deviceId' IS DISTINCT FROM job.device_id::text
           OR (peer.id<>j.id AND (peer.upload_effect_state IS DISTINCT FROM 'published'
             OR peer.sync_result->>'status' IS DISTINCT FROM 'PUBLISHED')))
        AND u.expected_size BETWEEN 1 AND 262144
   ))$job$);
 needle := $old$OR written.payload->>'schema'<>'saturn.backend-write-once.v1'$old$;
 IF strpos(body,needle)=0 THEN RAISE EXCEPTION 'original resume payload guard changed'; END IF;
 body := replace(body,needle,'');
 needle := $old$OR written.result IS DISTINCT FROM to_jsonb(u.expected_size)
   OR EXISTS(SELECT 1 FROM public.sync_backend_tasks t WHERE t.backend_identity=g.backend_identity AND t.command='rename'
     AND t.payload=jsonb_build_object('source',e->>'tempPath','destination',e->>'targetPath'))$old$;
 IF strpos(body,needle)=0 THEN RAISE EXCEPTION 'original resume write receipt guard changed'; END IF;
 body := replace(body,needle,$receipt$OR NOT coalesce((
     (j.upload_execution_job IS NULL AND written.payload->>'schema'='saturn.backend-write-once.v1'
       AND written.result=to_jsonb(u.expected_size))
     OR (written.payload->>'schema'='saturn.backend-write-verified-once.v1'
       AND written.payload->'options'='{"offset":0,"create":true,"exclusive":true,"truncate":false}'::jsonb
       AND u.expected_size BETWEEN 1 AND 262144
       AND written.result=jsonb_build_object('schema','saturn.backend-write-verified-result.v1',
         'sizeBytes',i->>'sizeBytes','sha256',i->>'sha256','prefixBase64',written.result->>'prefixBase64')
       AND length(written.result->>'prefixBase64')<=684
       AND octet_length(decode(written.result->>'prefixBase64','base64'))=least(512,u.expected_size)
       AND replace(encode(decode(written.result->>'prefixBase64','base64'),'base64'),chr(10),'')=written.result->>'prefixBase64')
     ),false)
   OR EXISTS(SELECT 1 FROM public.sync_backend_tasks t WHERE t.backend_identity=g.backend_identity AND (
     (t.command='rename' AND (t.payload->>'source'=e->>'tempPath' OR t.payload->>'destination'=e->>'targetPath'))
     OR (t.command='rename-group' AND EXISTS(SELECT 1 FROM jsonb_array_elements(t.payload->'members') m
       WHERE m->>'operationId'=j.id::text OR m->>'source'=e->>'tempPath' OR m->>'destination'=e->>'targetPath'))))$receipt$);
 EXECUTE body;
END $upgrade$;
