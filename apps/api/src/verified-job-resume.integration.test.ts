import { expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Database } from '@saturn/database';
import { activeFixture, sha, uid } from './stage3-chat-a.fixture.js';
import { CatalogUploadDatabaseCoordinator } from '../../../packages/file-core/src/catalog-upload-database.js';
import { CatalogUploadTransferExecutor } from '../../../packages/file-core/src/catalog-upload-transfer.js';
import { DurableBackendExecutor } from '../../../packages/storage/src/durable-backend-executor.js';
import { BackendPayloadStore } from '../../../packages/storage/src/backend-payload-store.js';
import { resumeUnstartedCatalogUpload } from '../../../packages/recovery/src/unstarted-upload-resume.js';
import { fixtureValue } from './test-values.fixture.js';

it.skipIf(!process.env.STAGE3_CHAT_A_FIXTURE).each(['resume', 'accepted', 'tail'])('verified job member, %s', async mode => {
  const f = await activeFixture('verified-job-resume', 'windows', 133);
  const operator = new Database(f.url, { maintenanceBarrier: true, max: 2 });
  const migration = (direction: 'up' | 'down') => readFile(new URL('../../../packages/database/migrations/0133_verified_job_resume.' + direction + '.sql', import.meta.url), 'utf8');
  try {
    for (const direction of ['down','up'] as const) await f.admin.transaction(async sql => sql.unsafe(await migration(direction)));
    const db = new CatalogUploadDatabaseCoordinator(f.writer, f.issuer, '1073741824', true, true);
    const executor = new CatalogUploadTransferExecutor(db, f.executor, 1073741824, f.admission);
    const bytes = randomBytes(39493), inputs = Array.from({ length: 5 }, (_,n) => f.uploadInput('verified-' + String(n) + '.bin', bytes));
    const manifest = { ...f.wireBinding, schema:'saturn.small-file-batch.v1', batch_id:uid(), rules_version:'pipeline-v1',
      items:inputs.map(({intent:i}) => ({operation_id:i.idempotencyKey, source_generation:'1', source_identity:i.idempotencyKey,
        parent_id:i.parentId, name:i.name, size_bytes:i.sizeBytes, sha256:i.sha256, expected:{kind:'absent'}})) };
    const wire = Buffer.from(JSON.stringify({manifest, inputs}));
    await db.prepareExecutionJob(wire, f.wireBinding, f.proof);
    const job = await db.prepareExecutionJob(wire, f.wireBinding, f.proof, true);
    const siblings = await Promise.all(job.members.slice(0,4).map(async p => (await executor.materializeJob(p, f.proof, bytes)).completion));
    expect(siblings.every(p => p.status.result?.status === 'PUBLISHED')).toBe(true);
    const member = fixtureValue(job.members[4]);
    if (mode === 'tail') {
      const metadata = vi.spyOn(f.executor, 'exists').mockRejectedValue(new Error('admission_full'));
      const rename = vi.spyOn(f.executor, 'renameGroupOnce');
      try {
        const pending = await executor.materializeJob(member, f.proof, bytes);
        const done = await pending.completion;
        expect(done.status.result?.status).toBe('PUBLISHED');
        expect(metadata).not.toHaveBeenCalled();
        expect(rename).toHaveBeenCalledExactlyOnceWith(done.claimToken, [{operationId:done.status.session.operationId,
          source:member.execution.tempPath,destination:member.execution.targetPath}]);
      } finally { metadata.mockRestore(); rename.mockRestore(); }
      return;
    }
    const transfer = db.takeExecutionJobTransfer(member, f.proof);
    const receipt = await f.executor.writeVerifiedOnce(transfer.token, member.execution.tempPath, bytes);
    expect(receipt.sha256).toBe(sha(bytes));
    const original = await db.verifyAndClaim(member, f.proof, 'application/octet-stream', uid(), transfer);
    if (!original.claimToken) throw Error('original_claim_required');
    if (mode === 'accepted') {
      await f.raw.copy(original.execution.tempPath,original.execution.targetPath);
      await expect(f.executor.renameGroupOnce(original.claimToken,[{operationId:original.status.session.operationId,
        source:original.execution.tempPath,destination:original.execution.targetPath}])).rejects.toThrow('backend_preimage_mismatch');
      await f.raw.delete(original.execution.targetPath);
    }
    await db.markUnknown(original);
    await f.executor.close();
    const reviewed = {rootId:f.rootId,operationId:original.status.session.uploadId,backendIdentity:f.backendIdentity,generation:f.generation,
      nodeId:original.execution.nodeId,versionId:original.execution.versionId,claimToken:original.claimToken,sha256:sha(bytes),sizeBytes:String(bytes.length)};
    const fence = {assertFenced:async () => ({evidenceSha256:sha('isolated fixture closed')})};
    const resume = () => resumeUnstartedCatalogUpload(operator, f.raw, fence, reviewed);
    await expect(resumeUnstartedCatalogUpload(operator,f.raw,fence,{...reviewed,claimToken:uid()})).rejects.toThrow('reviewed_original_changed');
    await expect(f.runtime.withSql(sql => sql`SELECT catalog_upload_resume_unstarted_v1('{}'::jsonb)`)).rejects.toMatchObject({code:'42501'});
    if (mode === 'accepted') {
      await expect(resume()).rejects.toThrow('reviewed_original_changed');
      expect(await f.raw.exists(original.execution.tempPath)).toBe(true);
      return;
    }
    await f.raw.copy(original.execution.tempPath,original.execution.targetPath);
    await expect(resume()).rejects.toThrow('physical_recovery_proof_invalid');
    await f.raw.delete(original.execution.targetPath);
    const result = await resume();
    expect(result).toMatchObject({status:'ORIGINAL_CLAIM_RESUMABLE',claimToken:reviewed.claimToken,operationId:reviewed.operationId});
    const owner = new DurableBackendExecutor(f.raw,f.command,f.backendIdentity,f.generation,268435456,undefined,
      {payloads:new BackendPayloadStore(f.directory + '/payloads', f.backendIdentity, f.generation),workers:4});
    try {
      await owner.start();
      const resumed = await db.prepare(fixtureValue(inputs[4]),f.proof,reviewed.operationId);
      expect(resumed.claimToken).toBe(reviewed.claimToken);
      expect(resumed.status.session.phase).toBe('physical_pending');
      expect(await owner.exists(resumed.execution.targetPath)).toBe(false);
      await owner.rename(resumed.execution.tempPath,resumed.execution.targetPath);
      const published = await db.commit(resumed,f.proof,'application/octet-stream');
      expect(published.status.result).toMatchObject({status:'PUBLISHED',operationId:reviewed.operationId,
        publicationReceipt:{resourceId:reviewed.nodeId,versionId:reviewed.versionId}});
    } finally { await owner.close(); }
    expect(await f.admin.withSql(sql => sql`SELECT id FROM file_versions`)).toHaveLength(5);
    expect(await f.raw.exists(original.execution.tempPath)).toBe(false);
    const parts:Buffer[]=[];
    for await (const part of await f.raw.openRead(original.execution.targetPath)) parts.push(Buffer.from(part as Uint8Array));
    expect(Buffer.concat(parts)).toEqual(bytes);
    await expect(f.admin.transaction(async sql => sql.unsafe(await migration('down')))).rejects.toThrow('recovery_evidence_requires_retention');
  } finally { await operator.close(); await f.close(); }
},60000);
