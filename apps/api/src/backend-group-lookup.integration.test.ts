import {readFile} from 'node:fs/promises';
import {expect, it} from 'vitest';
import {FileService, PostgresFileRepository} from '@saturn/file-core';
import {CatalogUploadDatabaseCoordinator} from '../../../packages/file-core/src/catalog-upload-database.js';
import {activeFixture, backendFixture, databaseFixture, uid} from './stage3-chat-a.fixture.js';

const test = it.skipIf(!process.env.STAGE3_CHAT_A_FIXTURE);
const migration = (direction: 'up'|'down') => readFile(new URL(
  '../../../packages/database/migrations/0135_backend_group_lookup.'+direction+'.sql', import.meta.url), 'utf8');

test('restores the exact function and privileges and rejects a live backend', async () => {
  const f=await databaseFixture('group-lookup-rollback',134);
  try {
    const read=()=>f.db.withSql(sql=>sql`SELECT pg_get_functiondef(oid) AS definition,proowner,proacl::text,proconfig,prosecdef
      FROM pg_proc WHERE oid='sync_backend_command(text,jsonb,jsonb)'::regprocedure`);
    const before=await read(), up=await migration('up'), down=await migration('down');
    await f.db.transaction(sql=>sql.unsafe(up));
    const changed=await read();
    expect(changed[0]?.definition).toContain('first_item.upload_publication_group');
    expect(changed.map(v=>({...v,definition:null}))).toEqual(before.map(v=>({...v,definition:null})));
    await f.db.transaction(sql=>sql.unsafe(down));
    expect(await read()).toEqual(before);
    await f.db.transaction(sql=>sql.unsafe(up));
    expect(await read()).toEqual(changed);
    await f.db.withSql(sql=>sql`INSERT INTO sync_backend_executor(backend_identity,generation,writer_login,writer_owner,state)
      VALUES('live',${uid()},'postgres','postgres','RUNNING')`);
    await expect(f.db.transaction(sql=>sql.unsafe(down))).rejects.toThrow('backend must be stopped');
    expect(await read()).toEqual(changed);
  } finally { await f.close(); }
},60000);

test('rejects an unrelated or malformed first operation without creating a physical task',async()=>{
  const f=await backendFixture('group-lookup-unrelated',135), identity=f.executor.identity;
  try {
    expect(await f.command('acquire',identity,{})).toMatchObject({owned:true});
    for(const first of [uid(),'missing-id']) {
      const members=Array.from({length:16},(_,i)=>({operationId:i?uid():first,source:'staging/'+String(i),destination:'published/'+String(i)}));
      const task={id:uid(),command:'rename-group',body:{schema:'saturn.backend-rename-group.v1',members},reservedBytes:'0'};
      await expect(f.command('submit',identity,task)).rejects.toThrow('publication group membership invalid');
    }
    expect(await f.admin.withSql(sql=>sql`SELECT id FROM sync_backend_tasks`)).toHaveLength(0);
  } finally {await f.close();}
},60000);

for(const count of [4,16]) test('publishes and verifies '+String(count)+' job members exactly once',async()=>{
  const f=await activeFixture('group-lookup-'+String(count),'windows',135);
  try {
    const database=new CatalogUploadDatabaseCoordinator(f.writer,f.issuer,'1073741824',true,true);
    const files=new FileService(new PostgresFileRepository(f.runtime),f.executor,{uploadMaxBytes:1073741824,
      catalogBackendIdentity:f.backendIdentity,catalogRootAdmission:f.admission,catalogUploadCoordinator:database});
    const bytes=Buffer.alloc(8192,93),inputs=Array.from({length:count},(_,i)=>f.uploadInput('item-'+String(i)+'.bin',bytes));
    const manifest={...f.wireBinding,schema:'saturn.small-file-batch.v1',batch_id:uid(),rules_version:'pipeline-v1',
      items:inputs.map(({intent:i})=>({operation_id:i.idempotencyKey,source_generation:'1',source_identity:i.idempotencyKey,
        parent_id:i.parentId,name:i.name,size_bytes:i.sizeBytes,sha256:i.sha256,expected:{kind:'absent'}}))};
    const wire=Buffer.from(JSON.stringify({manifest,inputs}));
    await database.prepareExecutionJob(wire,f.wireBinding,f.proof);
    const job=await database.prepareExecutionJob(wire,f.wireBinding,f.proof,true);
    const results=await Promise.all(job.members.map(async p=>(await files.materializeSmallExecutionJob(p,f.proof,bytes)).completion));
    expect(results).toHaveLength(count);
    expect(results.every(p=>p.status.result?.status==='PUBLISHED')).toBe(true);
    expect(await f.admin.withSql(sql=>sql`SELECT id FROM file_versions`)).toHaveLength(count);
    const groups=await f.admin.withSql(sql=>sql`SELECT cardinality(members) AS n FROM catalog_upload_publication_groups`);
    expect(groups.reduce((sum,g)=>sum+Number(g.n),0)).toBe(count);
    if(count>4) expect(groups.some(g=>Number(g.n)>4)).toBe(true);
  } finally {await f.close();}
},60000);
