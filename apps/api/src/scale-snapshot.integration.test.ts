import {expect,it} from 'vitest';
import {activeFixture,evidence,uid} from './stage3-chat-a.fixture.js';
import {PostgresSyncSnapshotStage} from '../../../packages/sync/src/sync-snapshot-stage.js';

it('a checkpoint drains at most 128 empty parents and resumes the remainder; the count supports over one million entries',async()=>{
  const f=await activeFixture('scale-snapshot','windows',71);
  try{
    const parentTopology=f.uploadInput('seed',Buffer.alloc(0)).intent.parentTopology;
    const directories=129;
    for(let n=0;n<directories;n++)await f.files.ensureCatalogFolderV2({operationId:uid(),idempotencyKey:uid(),rootId:f.rootId,epoch:f.binding.epoch,bindingVersion:f.binding.bindingVersion,parentId:f.rootId,name:'directory-'+String(n),mode:'ensure',parentTopology},f.proof);
    const scope={wire:f.wireBinding,guard:{rootId:f.rootId,epoch:f.binding.epoch,bindingVersion:f.binding.bindingVersion,guardRevision:f.binding.guardRevision}};
    const stage=new PostgresSyncSnapshotStage(f.runtime,f.issuer,scope);
    const first=await stage.start(f.proof);let state=await stage.step(first.snapshotId,f.proof);expect(state.entries).toBe('130');
    state=await new PostgresSyncSnapshotStage(f.runtime,f.issuer,scope).step(first.snapshotId,f.proof);
    const completed=async()=>f.admin.withSql(sql=>sql<{n:number;pending:number}[]>`SELECT count(*) FILTER (WHERE complete)::int AS n,
      count(*) FILTER (WHERE NOT complete)::int AS pending FROM sync_snapshot_frontier WHERE snapshot_id=${first.snapshotId}`);
    // Root plus the first 128 directories. The 129th must survive the checkpoint.
    expect((await completed())[0]).toMatchObject({n:129,pending:1});
    state=await stage.step(first.snapshotId,f.proof);
    expect((await completed())[0]).toMatchObject({n:130,pending:0});
    let steps=3;while(state.state!=='READY'&&steps<10){state=await stage.step(first.snapshotId,f.proof);steps++;}
    expect(state.state).toBe('READY');expect(state.entries).toBe('130');expect(steps).toBe(5);
    // Boundary test of the additive schema; deliberately not reported as an
    // actual million-object transfer. Roll back the synthetic header mutation.
    const boundary=await stage.start(f.proof);
    await f.admin.transaction(async sql=>{await sql`SAVEPOINT cardinality`;await sql`UPDATE sync_snapshot_stage SET entry_count=1004282 WHERE id=${boundary.snapshotId}`;expect((await sql<{n:string}[]>`SELECT entry_count::text AS n FROM sync_snapshot_stage WHERE id=${boundary.snapshotId}`)[0]?.n).toBe('1004282');await sql`ROLLBACK TO cardinality`;});
    await evidence('scale-snapshot','result',{status:'PASS',directories,steps,perCheckpoint:128,cardinalityConstraintBoundary:1004282,millionObjectsTransferred:false});
  }finally{await f.close();}
},60000);
