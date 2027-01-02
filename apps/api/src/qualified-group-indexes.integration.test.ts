import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { migrate } from '@saturn/database';
import { FileService, PostgresFileRepository } from '@saturn/file-core';
import { qualifyCatalogDatabaseRoles } from '../../../packages/database/src/catalog-role-qualification.js';
import { CatalogUploadDatabaseCoordinator } from '../../../packages/file-core/src/catalog-upload-database.js';
import { activeFixture, databaseFixture, rolesFixture, uid } from './stage3-chat-a.fixture.js';

const test = it.skipIf(!process.env.STAGE3_CHAT_A_FIXTURE);
const migration = (name: string) => readFile(new URL(
  '../../../packages/database/migrations/' + name + '.sql', import.meta.url), 'utf8');

test('upgrades the existing deployment to the latest schema without re-enrolling either role', async () => {
  const f = await databaseFixture('pinned-group-latest', 134);
  const r = await rolesFixture(f);
  try {
    const policy = { ...r.roles, approvedFunctions: r.approvedFunctions };
    const directory = fileURLToPath(new URL('../../../packages/database/migrations/', import.meta.url));
    expect(await migrate(f.url, directory)).toBeGreaterThanOrEqual(2);
    expect(await migrate(f.url, directory)).toBe(0);
    for (const connection of ['runtime', 'writer'] as const) {
      const receipt = await qualifyCatalogDatabaseRoles(r[connection], { ...policy, connection });
      expect(receipt.approvedFunctions).toEqual(expect.arrayContaining(policy.approvedFunctions));
    }
  } finally { await r.close(); await f.close(); }
}, 60000);

test('preserves the pre-upgrade runtime and writer policy through both migrations and rollback', async () => {
  const f = await databaseFixture('pinned-group-upgrade', 134);
  const r = await rolesFixture(f);
  try {
    const policy = { ...r.roles, approvedFunctions: r.approvedFunctions };
    const qualify = async () => Promise.all([
      qualifyCatalogDatabaseRoles(r.runtime, { ...policy, connection: 'runtime' }),
      qualifyCatalogDatabaseRoles(r.writer, { ...policy, connection: 'writer' })
    ]);
    const apply = async (name: string) => {
      const sqlText = await migration(name);
      await f.db.transaction(sql => sql.unsafe(sqlText));
    };
    const before = await qualify();
    for (let i = 0; i < 2; i++) {
      await apply('0135_backend_group_lookup.up');
      await expect(qualify()).rejects.toThrow('unapproved_function:public.sync_backend_command');
      await apply('0136_qualified_group_indexes.up');
      expect(await qualify()).toEqual(before);
      if (i === 0) {
        await apply('0136_qualified_group_indexes.down');
        await apply('0135_backend_group_lookup.down');
        expect(await qualify()).toEqual(before);
      }
    }
  } finally { await r.close(); await f.close(); }
}, 60000);

test('uses a size index before membership validation on large group histories', async () => {
  const f = await databaseFixture('pinned-group-planner', 136);
  try {
    await f.db.transaction(async sql => {
      const [fn] = await sql`SELECT prosrc FROM pg_proc
        WHERE oid='public.sync_backend_command(text,jsonb,jsonb)'::regprocedure`;
      const body = String(fn?.prosrc);
      const start = body.indexOf("IF jsonb_array_length(payload->'body'->'members')>4");
      const stop = body.indexOf("THEN RAISE EXCEPTION 'publication group membership invalid'", start);
      expect(start).toBeGreaterThan(0);
      expect(stop).toBeGreaterThan(start);
      // Use the installed predicate against synthetic history. No catalog rows are changed.
      const predicate = body.slice(start + 3, stop)
        .replaceAll('public.catalog_upload_publication_groups', 'pg_temp.history')
        .replaceAll('payload->', '$1->').replaceAll('identity->', '$2->');
      await sql`CREATE TEMP TABLE history (LIKE public.catalog_upload_publication_groups INCLUDING INDEXES) ON COMMIT DROP`;
      await sql`INSERT INTO history(id, root_id, members, request_hash, created_at)
        SELECT gen_random_uuid(),gen_random_uuid(),array_fill(gen_random_uuid(),
          ARRAY[CASE WHEN i%10=0 THEN 8 ELSE 4 END]),repeat('0',64),now()
        FROM generate_series(1,10000) i`;
      await sql`ANALYZE history`;
      await sql`SET LOCAL plan_cache_mode='force_generic_plan'`;
      await sql.unsafe('PREPARE group_lookup(jsonb,jsonb) AS SELECT ' + predicate);
      const result = await sql.unsafe(`EXPLAIN (FORMAT JSON, COSTS ON)
        EXECUTE group_lookup('{"body":{"members":[{},{},{},{}]}}','{}')`);
      const plan = JSON.stringify(result);
      expect(plan).toContain('Index Cond');
      expect(plan).toMatch(/Index Cond[^\n]{0,100}cardinality/);
      expect(plan).not.toContain('"JIT"');
    });
  } finally { await f.close(); }
}, 60000);

for(const count of [4,16]) test('qualified backend publishes and verifies '+String(count)+' job members exactly once',async()=>{
  const f=await activeFixture('indexed-lookup-'+String(count),'windows',136);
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
