import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { PostgresFileRepository } from '../../../packages/file-core/src/postgres-file.repository.js';
import { databaseFixture, uid } from './stage3-chat-a.fixture.js';

it.skipIf(!process.env.STAGE3_CHAT_A_FIXTURE)('cleanup index skips healthy journals and retains pending, locked and recovery decisions after rollback', async () => {
  const f = await databaseFixture('cleanup-index', 134);
  const migration = (direction: 'up' | 'down') => readFile(new URL(
    '../../../packages/database/migrations/0134_operation_journal_cleanup_index.' + direction + '.sql', import.meta.url), 'utf8');
  try {
    const repo = new PostgresFileRepository(f.db);
    const pending = uid(), locked = uid(), interrupted = uid(), reconciled = uid(), done = uid();
    await f.db.transaction(async sql => {
      const parent = (await sql<{id:string}[]>`SELECT id FROM resources WHERE storage_path='# sync windows'`)[0];
      if (!parent) throw Error('No fixture parent');
      for (const [id, code] of [[pending, 'cleanup_pending'], [locked, 'cleanup_pending'],
        [interrupted, 'verification_interrupted'], [reconciled, 'reconciliation_required'], [done, null]] as const) {
        await sql`INSERT INTO upload_sessions(id,idempotency_key,parent_id,filename,temp_path,target_path,expected_size,received_size,status,expires_at)
          VALUES(${id},${id},${parent.id},${id},${'_system/temp/' + id},${'sync/' + id},1,1,'abandoned',now()+interval '1 hour')`;
        await sql`INSERT INTO operation_journal(id,operation_type,state,idempotency_key,upload_id,error_code)
          VALUES(${id},'upload','abandoned',${id},${id},${code})`;
      }
      await sql`INSERT INTO operation_locks(lock_key,operation_id,expires_at) VALUES(${'upload:' + locked},${locked},now()+interval '1 hour')`;
      await sql`INSERT INTO operation_journal(id,operation_type,state,idempotency_key)
        SELECT gen_random_uuid(),'upload','active','index-control-'||n FROM generate_series(1,4096) n`;
      await sql`ANALYZE operation_journal`;
    });
    const check = async (indexed:boolean) => {
      expect((await repo.listAbandonedUploadsForCleanup(20)).map(u => u.id)).toEqual([pending]);
      expect(await repo.hasUploadRecoveryJournal(interrupted)).toBe(true);
      expect(await repo.hasUploadRecoveryJournal(reconciled)).toBe(true);
      expect(await repo.hasUploadRecoveryJournal(done)).toBe(false);
      const plan = await f.db.withSql(sql => sql`EXPLAIN (FORMAT JSON) SELECT upload_id FROM operation_journal WHERE error_code='cleanup_pending'`);
      expect(JSON.stringify(plan).includes('operation_journal_error_upload_idx')).toBe(indexed);
    };
    await check(true);
    for (const direction of ['down', 'up'] as const) {
      await f.db.transaction(async sql => sql.unsafe(await migration(direction)));
      await check(direction === 'up');
    }
  } finally { await f.close(); }
}, 60000);
