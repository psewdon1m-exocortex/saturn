import { expect, it, vi } from 'vitest';
import { FileService, PostgresFileRepository } from '@saturn/file-core';
import { CatalogUploadDatabaseCoordinator } from '../../../packages/file-core/src/catalog-upload-database.js';
import { activeFixture, barrier, uid } from './stage3-chat-a.fixture.js';

const test = it.skipIf(!process.env.STAGE3_CHAT_A_FIXTURE);
for (const count of [4, 16, 3]) {
  const stalled = count === 3;
  test((stalled ? 'bounds a stalled tail' : 'waits for an admitted writer') + ' in a job of ' + String(count), async () => {
    const f = await activeFixture('active-job-tail-' + String(count), 'windows', 136);
    const db = new CatalogUploadDatabaseCoordinator(f.writer, f.issuer, '1073741824', true, true);
    const files = new FileService(new PostgresFileRepository(f.runtime), f.executor, {
      uploadMaxBytes: 1073741824, catalogBackendIdentity: f.backendIdentity,
      catalogRootAdmission: f.admission, catalogUploadCoordinator: db
    });
    const release = barrier(), waiting = barrier();
    let running: Promise<unknown> | undefined;
    try {
      const bytes = Buffer.alloc(8192, 17);
      const inputs = Array.from({length: count}, (_, i) => f.uploadInput('tail-' + String(i) + '.bin', bytes));
      const manifest = { ...f.wireBinding, schema: 'saturn.small-file-batch.v1', batch_id: uid(), rules_version: 'tail-v1',
        items: inputs.map(({intent: i}) => ({operation_id: i.idempotencyKey, source_generation: '1', source_identity: i.idempotencyKey,
          parent_id: i.parentId, name: i.name, size_bytes: i.sizeBytes, sha256: i.sha256, expected: { kind: 'absent' }})) };
      const wire = Buffer.from(JSON.stringify({manifest, inputs}));
      await db.prepareExecutionJob(wire, f.wireBinding, f.proof);
      const job = await db.prepareExecutionJob(wire, f.wireBinding, f.proof, true);
      const write = f.raw.write.bind(f.raw);
      let writes = 0;
      vi.spyOn(f.raw, 'write').mockImplementation(async (...args) => {
        if (++writes === count) { waiting.release(); await release.entered; }
        return write(...args);
      });
      const verified = vi.spyOn(db, 'lastVerifiedMember');
      const groups = vi.spyOn(db, 'verifyAndClaimGroup');
      const results = Promise.all(job.members.map(async p => (await files.materializeSmallExecutionJob(p, f.proof, bytes)).completion));
      running = results;
      await waiting.entered;
      await vi.waitFor(() => expect(verified).toHaveBeenCalledTimes(count - 1), {timeout: 8000});
      await new Promise(resolve => setTimeout(resolve, 420));
      expect(groups).not.toHaveBeenCalled();
      if (stalled) {
        await vi.waitFor(() => expect(groups).toHaveBeenCalledTimes(1), {timeout: 3500});
        expect(groups.mock.calls.map(call => call[0].length)).toEqual([count - 1]);
      }
      release.release();
      expect((await results).every(p => p.status.result?.status === 'PUBLISHED')).toBe(true);
      if (!stalled) expect(groups.mock.calls.map(call => call[0].length)).toEqual([count]);
      expect(await f.admin.withSql(sql => sql`SELECT id FROM file_versions`)).toHaveLength(count);
    } finally {
      release.release();
      await running?.catch(() => undefined);
      vi.restoreAllMocks();
      await f.close();
    }
  }, 60000);
}
