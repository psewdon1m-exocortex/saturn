import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { v7 as uuidv7 } from "uuid";
import type { AuditSink } from "@saturn/audit";
import type { StorageAdapter } from "@saturn/storage";
import { ensureStorageDirectory, joinStoragePath, normalizeStorageName, SATURN_BUSINESS_ROOT_DIRECTORIES, SATURN_LAYOUT_V2_ROOT_DIRECTORIES, SATURN_SYSTEM_DIRECTORIES } from "@saturn/storage";
import type { CopiedResourceRecord, FileRepository, UploadLimits } from "./repository.js";
import { detectContentType } from "./content-type.js";
import { FolderArchiveLimitError } from "./folder-archive-limit.js";
import { VERSION_RETENTION } from "./retention.js";
import { validSyncMetadataIds, validSyncMetadataPaths, type ScopedSyncMetadata, type ScopedSyncMetadataRequest, type ScopedSyncPathMetadata, type ScopedSyncPathMetadataRequest } from "./sync-metadata.js";
import { uploadIntentHash, uploadPublicationIntentSchema, type UploadPublicationAuthorization } from "./upload-publication.js";
import type { CatalogFolderLifecycle } from "./catalog-folder-commit.js";
import type { CatalogMutationGuard } from "./catalog-guard-admission.js";
import type { PostgresBrowserNamespaceCoordinator } from "./browser-upload-namespace-context.js";
import type { CatalogFolderAuthority } from "./catalog-folder-authority.js";
import type { SyncRootBinding } from "../../contracts/src/sync-protocol.js";
import type {CatalogUploadPrepareInput} from "./catalog-upload-intent.js";
import {CatalogUploadError,type CatalogUploadDatabaseCoordinator,type PreparedCatalogUpload} from "./catalog-upload-database.js";
import {CatalogUploadTransferExecutor, type CatalogStorageVerify} from "./catalog-upload-transfer.js";
import type {CatalogFolderV2DatabaseCoordinator} from "./catalog-folder-v2-database.js";
import {CatalogFolderV2TransferExecutor} from "./catalog-folder-v2-transfer.js";
import type {CatalogRootAdmission} from "./catalog-root-admission.js";
import type {CatalogFolderRequestV2,CatalogFolderOutcomeV2} from "./catalog-folder-v2-intent.js";
import { CatalogFolderError,validateCatalogFolderRequest,type CatalogFolderRequest,type CatalogFolderOutcome } from "./catalog-folder-intent.js";
import {
  DROP_POINT_RESOURCE_ID,
  BACKUPS_RESOURCE_ID,
  LABORATORY_RESOURCE_ID,
  MASTERMIND_RESOURCE_ID,
  OUTDOOR_CONNECTIONS_RESOURCE_ID,
  REFERENCES_RESOURCE_ID,
  ROOT_RESOURCE_ID,
  SYNC_RESOURCE_ID,
  VOLT_RESOURCE_ID,
  type CompleteUploadResult,
  type CopyResourceInput,
  type CreateUploadInput,
  type FileOperation,
  type FileVersion,
  type MoveResourceInput,
  type Resource,
  type ResourceMutationInput,
  type SecurityClassification,
  type UploadSession,
} from "./models.js";

export interface FileServiceOptions {
  readonly uploadMaxBytes?: number;
  readonly uploadChunkMaxBytes?: number;
  readonly uploadIncompleteTtlMs?: number;
  readonly trashRetentionMs?: number;
  readonly auditSink?: AuditSink;
  /** Explicit inactive coordinator composition identity; not a backend fence. */
  readonly catalogBackendIdentity?: string;
  /** Explicit inactive A1 fixture composition only; no public route selects it. */
  readonly catalogFolderCoordinator?: CatalogFolderLifecycle;
  /** Inactive guarded fixture composition. Unsupported paths reject before any storage effect. */
  readonly catalogMutationGuard?: CatalogMutationGuard;
  /** Inactive explicit CJ04 fixed writer composition; never selected by a legacy route. */
  readonly catalogUploadCoordinator?:CatalogUploadDatabaseCoordinator;
  /** Explicit inactive modern topology-bound folder composition; legacy routes never select it. */
  readonly catalogFolderV2Coordinator?:CatalogFolderV2DatabaseCoordinator;
  /** Shared only by a trusted runtime's guarded writers; unchanged SQL remains authoritative. */
  readonly catalogRootAdmission?:CatalogRootAdmission;
  readonly catalogVerify?: CatalogStorageVerify;
  /** Trusted runtime only, after SQL0110 and the matching backend/context hooks
   * are qualified. Covers legacy folder creation and retains unknown outcomes. */
  readonly browserNamespaceCoordinator?: PostgresBrowserNamespaceCoordinator;
}

export class UploadPreconditionError extends Error {
  constructor() { super("Upload precondition failed"); this.name = "UploadPreconditionError"; }
}

const CANONICAL_ROOT_RESOURCE_IDS = [
  DROP_POINT_RESOURCE_ID,
  LABORATORY_RESOURCE_ID,
  BACKUPS_RESOURCE_ID,
  MASTERMIND_RESOURCE_ID,
  SYNC_RESOURCE_ID,
  VOLT_RESOURCE_ID,
  REFERENCES_RESOURCE_ID,
  OUTDOOR_CONNECTIONS_RESOURCE_ID,
] as const;
const CANONICAL_ROOT_RESOURCE_ID_SET = new Set<string>(CANONICAL_ROOT_RESOURCE_IDS);
const CANONICAL_DEFAULT_NAME_BY_ID = new Map<string, string>([
  [DROP_POINT_RESOURCE_ID, "# drop point"],
  [LABORATORY_RESOURCE_ID, "# laboratory"],
  [BACKUPS_RESOURCE_ID, "# sync inner services"],
  [MASTERMIND_RESOURCE_ID, "# mastermind"],
  [SYNC_RESOURCE_ID, "# sync windows"],
  [VOLT_RESOURCE_ID, "# volt"],
  [REFERENCES_RESOURCE_ID, "# references"],
  [OUTDOOR_CONNECTIONS_RESOURCE_ID, "# sync outdoor connections"],
]);
const RESERVED_ROOT_NAMES = new Set([...SATURN_BUSINESS_ROOT_DIRECTORIES, ...SATURN_LAYOUT_V2_ROOT_DIRECTORIES, "_system"].map((name) => name.toLocaleLowerCase()));
const MUTATION_LOCK_MS = 60 * 60 * 1_000;
const UPLOAD_LOCK_MS = 6 * 60 * 60 * 1_000;
const PURGE_DELETE_CONCURRENCY = 8;

class ReconciliationRequiredError extends Error {
  readonly original: unknown;

  constructor(original: unknown) {
    super("Operation rollback failed and reconciliation is required");
    this.original = original;
  }
}

function validateIdempotencyKey(key: string): string {
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) throw new Error("Idempotency key is invalid");
  return key;
}

async function hashStream(stream: Readable): Promise<{ readonly sha256: string; readonly bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    hash.update(buffer);
    bytes += buffer.length;
  }
  return { sha256: hash.digest("hex"), bytes };
}

async function collectBounded(stream: Readable, maximumBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.from(chunk as Uint8Array);
    bytes += buffer.length;
    if (bytes > maximumBytes) throw new Error("MIME probe exceeded its bound");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export class FileService {
  readonly #repository: FileRepository;
  readonly #storage: StorageAdapter;
  readonly #uploadMaxBytes: number;
  readonly #uploadBufferMaxBytes: number;
  readonly #uploadChunkMaxBytes: number;
  readonly #uploadIncompleteTtlMs: number;
  readonly #trashRetentionMs: number;
  readonly #audit: AuditSink | undefined;
  readonly #activePurges = new Map<string, Promise<Resource>>();
  readonly #catalogBackendIdentity: string | undefined;
  readonly #catalogFolders: CatalogFolderLifecycle | undefined;
  readonly #catalogMutationGuard: CatalogMutationGuard | undefined;
  readonly #catalogUploads:CatalogUploadDatabaseCoordinator|undefined;
  readonly #catalogUploadTransfer:CatalogUploadTransferExecutor|undefined;
  readonly #catalogFolderV2Transfer:CatalogFolderV2TransferExecutor|undefined;
  readonly #catalogRootAdmission:CatalogRootAdmission|undefined;
  readonly #browserNamespace:PostgresBrowserNamespaceCoordinator|undefined;
  #activeCatalogFolders=0;

  constructor(repository: FileRepository, storage: StorageAdapter, options: FileServiceOptions = {}) {
    this.#repository = repository;
    this.#storage = storage;
    this.#catalogFolders=options.catalogFolderCoordinator;
    this.#catalogMutationGuard=options.catalogMutationGuard;
    this.#catalogUploads=options.catalogUploadCoordinator;
    this.#catalogRootAdmission=options.catalogRootAdmission;
    this.#browserNamespace=options.browserNamespaceCoordinator;
    this.#uploadMaxBytes = options.uploadMaxBytes ?? 20 * 1024 * 1024 * 1024;
    this.#uploadBufferMaxBytes = 110 * 1024 * 1024 * 1024;
    this.#uploadChunkMaxBytes = options.uploadChunkMaxBytes ?? 8 * 1024 * 1024;
    this.#uploadIncompleteTtlMs = options.uploadIncompleteTtlMs ?? 24 * 60 * 60 * 1_000;
    this.#trashRetentionMs = options.trashRetentionMs ?? 30 * 24 * 60 * 60 * 1_000;
    this.#audit = options.auditSink;
    this.#catalogBackendIdentity = options.catalogBackendIdentity;
    this.#catalogUploadTransfer=this.#catalogUploads?new CatalogUploadTransferExecutor(this.#catalogUploads,storage,this.#uploadMaxBytes,this.#catalogRootAdmission,options.catalogVerify):undefined;
    this.#catalogFolderV2Transfer=options.catalogFolderV2Coordinator?new CatalogFolderV2TransferExecutor(options.catalogFolderV2Coordinator,repository,storage,this.#catalogRootAdmission):undefined;
  }

  async prepareCatalogUpload(input:CatalogUploadPrepareInput,proof:CatalogFolderAuthority,originalUploadId?:string):Promise<PreparedCatalogUpload>{
    if(!this.#catalogUploads||input.backendIdentity!==this.#catalogBackendIdentity)throw new CatalogUploadError("binding_invalid");
    const coordinator=this.#catalogUploads;
    if(this.#catalogRootAdmission&&await coordinator.supportsPublicationGroups())return this.#catalogRootAdmission.runSqlBatch(input.intent.rootId,()=>coordinator.prepare(input,proof,originalUploadId));
    return this.#catalogRootAdmission?this.#catalogRootAdmission.run(input.intent.rootId,()=>coordinator.prepare(input,proof,originalUploadId)):coordinator.prepare(input,proof,originalUploadId);
  }
  async inspectCatalogUpload(prepared:PreparedCatalogUpload,proof:CatalogFolderAuthority):Promise<PreparedCatalogUpload>{
    if(!this.#catalogUploads)throw new CatalogUploadError("binding_invalid");return this.#catalogUploads.status(prepared,proof);
  }
  /** Called only after the small-batch parser has sealed a complete part. */
  async prepareSmallCatalogUpload(input:CatalogUploadPrepareInput,proof:CatalogFolderAuthority,originalUploadId?:string):Promise<PreparedCatalogUpload>{
    if(!this.#catalogUploads||input.backendIdentity!==this.#catalogBackendIdentity)throw new CatalogUploadError('binding_invalid');
    if(!await this.supportsReplayableCatalogTransfers())return this.prepareCatalogUpload(input,proof,originalUploadId);
    const coordinator=this.#catalogUploads,action=()=>coordinator.prepareSmall(input,proof,originalUploadId);
    if(this.#catalogRootAdmission&&await coordinator.supportsPublicationGroups())return this.#catalogRootAdmission.runSqlBatch(input.intent.rootId,action);
    return this.#catalogRootAdmission?this.#catalogRootAdmission.run(input.intent.rootId,action):action();
  }
  async appendCatalogUpload(prepared:PreparedCatalogUpload,proof:CatalogFolderAuthority,offset:string,bytes:Buffer):Promise<PreparedCatalogUpload>{
    if(!this.#catalogUploadTransfer)throw new CatalogUploadError("binding_invalid");return this.#catalogUploadTransfer.append(prepared,proof,offset,bytes);
  }
  supportsReplayableCatalogTransfers():Promise<boolean>{return this.#catalogUploadTransfer?.supportsReplayableChunks()??Promise.resolve(false);}
  async completeSmallCatalogUpload(prepared:PreparedCatalogUpload,proof:CatalogFolderAuthority,bytes:Buffer):Promise<PreparedCatalogUpload>{
    if(!this.#catalogUploadTransfer)throw new CatalogUploadError('binding_invalid');return this.#catalogUploadTransfer.completeSmall(prepared,proof,bytes);
  }
  /** A sealed execution-job member only; callers must join completion before
   * releasing the request lease. Ordinary upload handles cannot use this API. */
  async materializeSmallExecutionJob(prepared:PreparedCatalogUpload,proof:CatalogFolderAuthority,bytes:Buffer):Promise<{readonly completion:Promise<PreparedCatalogUpload>}>{
    if(!this.#catalogUploadTransfer)throw new CatalogUploadError('binding_invalid');return this.#catalogUploadTransfer.materializeJob(prepared,proof,bytes);
  }
  async prepareSmallExecutionJob(bytes:Uint8Array,binding:SyncRootBinding,proof:CatalogFolderAuthority,command:'prepare'|'status'|'data'|'execute'){
    const coordinator=this.#catalogUploads;
    if(!coordinator||!this.#catalogRootAdmission||!this.#catalogBackendIdentity)throw new CatalogUploadError('binding_invalid');
    return this.#catalogRootAdmission.run(binding.root_id,()=>coordinator.prepareExecutionJob(bytes,binding,proof,command==='data'||command==='execute',command==='status',this.#catalogBackendIdentity,command==='execute'));
  }
  async completeCatalogUpload(prepared:PreparedCatalogUpload,proof:CatalogFolderAuthority):Promise<PreparedCatalogUpload>{
    if(!this.#catalogUploadTransfer)throw new CatalogUploadError("binding_invalid");return this.#catalogUploadTransfer.complete(prepared,proof);
  }
  /** Before-publication cancellation keeps the original accepted identity. */
  async cancelCatalogUpload(prepared:PreparedCatalogUpload,proof:CatalogFolderAuthority):Promise<PreparedCatalogUpload>{
    if(!this.#catalogUploads)throw new CatalogUploadError("binding_invalid");
    const coordinator=this.#catalogUploads,action=()=>coordinator.cancel(prepared,proof);
    return this.#catalogRootAdmission?this.#catalogRootAdmission.run(prepared.input.intent.rootId,action):action();
  }

  /** Historical execution outcome, not a current namespace descriptor or client baseline. */
  async ensureCatalogFolderV2(request:CatalogFolderRequestV2,proof:CatalogFolderAuthority,signal?:AbortSignal):Promise<CatalogFolderOutcomeV2>{
    if(!this.#catalogFolderV2Transfer||!this.#catalogBackendIdentity)throw new CatalogFolderError("binding_invalid");
    return this.#catalogFolderV2Transfer.ensure(request,proof,this.#catalogBackendIdentity,signal);
  }

  async initializeStorage(): Promise<void> {
    for (const directory of SATURN_SYSTEM_DIRECTORIES) {
      await ensureStorageDirectory(this.#storage, directory);
    }
    for (const id of CANONICAL_ROOT_RESOURCE_IDS) {
      const resource = await this.getResource(id);
      const expectedName = CANONICAL_DEFAULT_NAME_BY_ID.get(id);
      if (resource.type !== "folder" || resource.parentId !== ROOT_RESOURCE_ID || resource.status !== "active"
        || expectedName === undefined || resource.name !== expectedName || resource.storagePath !== expectedName) {
        throw new Error(`Canonical Saturn root is invalid: ${id}`);
      }
      await ensureStorageDirectory(this.#storage, resource.storagePath);
      if ((await this.#storage.stat(resource.storagePath)).type !== "directory") throw new Error(`Canonical Saturn root is not a directory: ${id}`);
    }
  }

  async getResource(id: string): Promise<Resource> {
    const resource = await this.#repository.getResource(id);
    if (resource === undefined) throw new Error("Resource not found");
    return resource;
  }

  get supportsSyncMetadataBatch(): boolean { return this.#repository.readScopedSyncMetadata !== undefined; }
  get supportsSyncMetadataResolve(): boolean { return this.#repository.readScopedSyncPathMetadata !== undefined; }

  async readScopedSyncPathMetadata(request: ScopedSyncPathMetadataRequest): Promise<ScopedSyncPathMetadata> {
    if (!validSyncMetadataPaths(request.paths) || !validSyncMetadataIds([request.rootId, request.rootParentId]))
      throw new Error("Sync metadata paths are invalid");
    if (this.#repository.readScopedSyncPathMetadata === undefined) throw new Error("Sync metadata path resolution is not supported");
    return this.#repository.readScopedSyncPathMetadata(request);
  }

  async readScopedSyncMetadata(request: ScopedSyncMetadataRequest): Promise<ScopedSyncMetadata> {
    if (!validSyncMetadataIds(request.nodeIds) || !validSyncMetadataIds([request.rootId, request.rootParentId])) {
      throw new Error("Sync metadata IDs are invalid");
    }
    if (this.#repository.readScopedSyncMetadata === undefined) throw new Error("Sync metadata batch is not supported");
    return this.#repository.readScopedSyncMetadata(request);
  }

  async getUploadLimits(): Promise<UploadLimits> {
    const configured = await this.#repository.getUploadLimits();
    const limits = configured ?? { bufferMaxBytes: this.#uploadBufferMaxBytes, maximumFileBytes: this.#uploadMaxBytes, maximumItems: 10_000 };
    if (!Number.isSafeInteger(limits.bufferMaxBytes) || limits.bufferMaxBytes < 1
      || !Number.isSafeInteger(limits.maximumFileBytes) || limits.maximumFileBytes < 1
      || limits.maximumFileBytes * 10 > limits.bufferMaxBytes * 9
      || !Number.isSafeInteger(limits.maximumItems) || limits.maximumItems < 1 || limits.maximumItems > 10_000) {
      throw new Error("Upload limits are invalid");
    }
    return limits;
  }

  async listChildren(parentId = ROOT_RESOURCE_ID, offset = 0, limit = 100): Promise<readonly Resource[]> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Folder offset is invalid");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("Folder limit is invalid");
    const parent = await this.getResource(parentId);
    if (parent.type !== "folder" || parent.status !== "active") throw new Error("Parent folder is not active");
    return this.#repository.listChildren(parentId, offset, limit);
  }

  /** Both archive passes use this same bounded parent-graph traversal. */
  async readFolderDescendants(rootId: string, maximumEntries: number): Promise<readonly Resource[]> {
    if (!Number.isSafeInteger(maximumEntries) || maximumEntries < 1 || maximumEntries > 100_000) throw Error("Folder tree limit is invalid");
    const root = await this.getResource(rootId);
    if (root.type !== "folder" || root.status !== "active") throw Error("Parent folder is not active");
    const queue = [root.id], seen = new Set([root.id]), entries: Resource[] = [];
    for (let next = 0; next < queue.length;) {
      const parents = queue.slice(next, next + (this.#repository.readChildrenBatch ? 500 : 1)); next += parents.length;
      let children: readonly Resource[];
      if (this.#repository.readChildrenBatch) {
        const frame = await this.#repository.readChildrenBatch(parents, maximumEntries - entries.length + 1);
        if (frame.parents.length !== parents.length || new Set(frame.parents.map(r => r.id)).size !== parents.length
          || frame.parents.some(r => !parents.includes(r.id) || r.type !== "folder" || r.status !== "active")) throw Error("Parent folder is not active");
        children = frame.children;
      } else {
        const collected: Resource[] = [];
        const parentId = parents[0];
        if (parentId === undefined) throw Error("Folder tree parent is missing");
        for (let offset = 0;; offset += 500) {
          const page = await this.listChildren(parentId, offset, 500); collected.push(...page);
          if (entries.length + collected.length > maximumEntries) throw new FolderArchiveLimitError("item");
          if (page.length < 500) break;
        }
        children = collected;
      }
      if (entries.length + children.length > maximumEntries) throw new FolderArchiveLimitError("item");
      for (const row of children) {
        if (row.parentId === undefined || !parents.includes(row.parentId) || row.status !== "active" || seen.has(row.id)) throw Error("Folder tree changed");
        seen.add(row.id); entries.push(row); if (row.type === "folder") queue.push(row.id);
      }
    }
    return entries;
  }

  async findChildExact(parentId: string, name: string): Promise<Resource | undefined> {
    const parent = await this.getResource(parentId);
    if (parent.type !== "folder" || parent.status !== "active") throw new Error("Parent folder is not active");
    const child = await this.#repository.getChild(parentId, name);
    // The repository index folds case; legacy device paths require the exact stored name.
    return child?.parentId === parentId && child.name === name && child.status === "active" ? child : undefined;
  }

  async resolveFolderPath(segments: readonly string[], rootId = ROOT_RESOURCE_ID): Promise<readonly Resource[]> {
    if (segments.length > 128) throw new Error("Folder path exceeds 128 segments");
    const root = await this.getResource(rootId);
    if (root.type !== "folder" || root.status !== "active") throw new Error("Folder path root is not active");
    const resources: Resource[] = [root];
    let current = root;
    for (const rawSegment of segments) {
      const segment = normalizeStorageName(rawSegment);
      const child = await this.#repository.getChild(current.id, segment);
      if (child === undefined || child.type !== "folder" || child.status !== "active") throw new Error("Folder path not found");
      resources.push(child);
      current = child;
    }
    return resources;
  }

  async listTrash(offset = 0, limit = 100): Promise<readonly Resource[]> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Trash offset is invalid");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("Trash limit is invalid");
    return this.#repository.listTrash(offset, limit);
  }

  async resolveResourcePath(segments: readonly string[], rootId = ROOT_RESOURCE_ID): Promise<Resource> {
    if (segments.length > 64) throw new Error("Resource path exceeds the supported depth");
    let current = await this.getResource(rootId);
    for (const name of segments) {
      if (current.type !== "folder" || current.status !== "active" || normalizeStorageName(name) !== name)
        throw new Error("Resource path is not canonical");
      const child = await this.#repository.getChild(current.id, name);
      if (child === undefined || child.status !== "active") throw new Error("Resource path not found");
      current = child;
    }
    if (current.status !== "active") throw new Error("Resource path not active");
    return current;
  }

  async createFolder(parentId: string, rawName: string, auditActor?: { readonly type: string; readonly id: string }): Promise<Resource> {
    const namespace=this.#browserNamespace;
    if(!namespace)return this.#createFolder(parentId,rawName,auditActor);
    const name=normalizeStorageName(rawName);
    this.#assertRootNameAvailable(parentId,name);
    // Acquire before resolving the current parent. The permit remains held
    // across physical mkdir and the repository's same-transaction catalog check.
    return namespace.run({operationId:uuidv7(),kind:"create-folder",parentId,name},()=>this.#createFolder(parentId,name,auditActor));
  }

  async #createFolder(parentId: string, rawName: string, auditActor?: { readonly type: string; readonly id: string }): Promise<Resource> {
    await this.#catalogMutationGuard?.assertOutside([parentId]);
    const parent = await this.getResource(parentId);
    if (parent.type !== "folder" || parent.status !== "active") throw new Error("Parent folder is not active");
    const name = normalizeStorageName(rawName);
    this.#assertRootNameAvailable(parent.id, name);
    if (await this.#repository.getChild(parentId, name)) throw new Error("A sibling with this name already exists");
    const storagePath = joinStoragePath(parent.storagePath, name);
    await this.#storage.mkdir(storagePath);
    const resourceId=uuidv7();
    try {
      const resource = await this.#repository.createFolder({ id: resourceId, parentId, name, storagePath });
      await this.#writeAudit("folder.created", `folder:${resource.id}`, resource.id, { parentId, name }, auditActor);
      return resource;
    } catch (error) {
      // Resolve a lost catalog ACK only by the exact newly allocated ID. SQL
      // finish still joins its linked physical task and publication witness.
      if(this.#browserNamespace){
        const published=await this.#repository.getResource(resourceId).catch(()=>undefined);
        if(published?.id===resourceId&&published.type==="folder"&&published.status==="active"&&published.parentId===parentId&&published.name===name&&published.storagePath===storagePath){
          await this.#writeAudit("folder.created",`folder:${resourceId}`,resourceId,{parentId,name},auditActor);
          return published;
        }
      }else await this.#storage.delete(storagePath).catch(() => undefined);
      // An unresolved acknowledgement retains the original and its physical
      // directory; no delete is safe merely because the reply was lost.
      throw error;
    }
  }

  /** Internal A1 fixture path. The result is historical; it is not current CAS or a baseline. */
  async ensureCatalogFolder(request:CatalogFolderRequest,authority:CatalogFolderAuthority,signal?:AbortSignal):Promise<CatalogFolderOutcome> {
    validateCatalogFolderRequest(request);
    return this.#catalogRootAdmission?this.#catalogRootAdmission.run(request.rootId,()=>this.#ensureCatalogFolder(request,authority,signal),signal):this.#ensureCatalogFolder(request,authority,signal);
  }
  async #ensureCatalogFolder(request:CatalogFolderRequest,authority:CatalogFolderAuthority,signal?:AbortSignal):Promise<CatalogFolderOutcome> {
    const coordinator=this.#catalogFolders,backend=this.#catalogBackendIdentity;
    if(!coordinator||!backend)throw new CatalogFolderError("binding_invalid");
    if(signal?.aborted)throw new CatalogFolderError("cancelled");
    // Covers physical I/O and lock wait, not just the short SQL transaction.
    // Per FileService instance/process only; no API+worker/global fencing claim.
    if(this.#activeCatalogFolders>=4)throw new CatalogFolderError("admission_full");
    this.#activeCatalogFolders++;
    const lockId=uuidv7();let locked=false;
    try {
      locked=await this.#acquireLocksWithin(lockId,[`catalog-folder:${request.operationId}`,`upload-target:${request.parentId}:${request.name.toLowerCase()}`,`resource:${request.parentId}`],MUTATION_LOCK_MS,2000);
      if(!locked)throw new CatalogFolderError("admission_full");
      const prepared=await coordinator.prepare(request,authority,backend,signal);
      if(prepared.outcome)return prepared.outcome;
      this.#assertRootNameAvailable(request.parentId,request.name);
      await coordinator.beginPhysical(prepared,authority);
      try {
        if(signal?.aborted)throw new CatalogFolderError("cancelled");
        // Exclusive mkdir: no ensure/stat adoption and no delete compensation.
        await this.#storage.mkdir(prepared.storagePath);
        return await coordinator.commit(prepared,authority,signal);
      } catch(error) {
        // Query the original accepted result before considering an uncertain SQL ACK.
        const accepted=await coordinator.accepted(prepared,authority).catch(()=>undefined);
        if(accepted)return accepted;
        await coordinator.markUnknown(prepared).catch(()=>undefined);
        throw new CatalogFolderError("reconciliation_required",{cause:error});
      }
    } finally {
      try {if(locked)await this.#repository.releaseLocks(lockId);} finally {this.#activeCatalogFolders--;}
    }
  }

  /**
   * Publishes an immutable object that was committed directly by another trusted
   * storage pipeline. The bytes are never copied; only the normal Saturn catalog
   * hierarchy and initial file version are created.
   */
  async adoptExistingFile(input: {
    readonly rootId: string;
    readonly storagePath: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly mimeType: string;
    readonly auditActor?: { readonly type: string; readonly id: string };
  }): Promise<Resource> {
    await this.#catalogMutationGuard?.assertOutside([input.rootId]);
    const root = await this.getResource(input.rootId);
    if (root.type !== "folder" || root.status !== "active") throw new Error("Catalog adoption root is not active");
    const sha256 = input.sha256.toLowerCase();
    if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0 || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error("Catalog adoption metadata is invalid");
    }
    const prefix = root.storagePath === "" ? "" : `${root.storagePath}/`;
    if (!input.storagePath.startsWith(prefix) || input.storagePath === root.storagePath) {
      throw new Error("Catalog adoption path is outside its root");
    }
    const relative = input.storagePath.slice(prefix.length).split("/");
    if (relative.length < 1 || relative.some((segment) => normalizeStorageName(segment) !== segment)) {
      throw new Error("Catalog adoption path is invalid");
    }
    const filename = relative.at(-1);
    if (filename === undefined) throw new Error("Catalog adoption filename is missing");
    const attributes = await this.#storage.stat(input.storagePath);
    if (attributes.type !== "file" || attributes.size !== input.sizeBytes) {
      throw new Error("Catalog adoption object differs from the committed backup");
    }

    let parent = root;
    let currentPath = root.storagePath;
    for (const segment of relative.slice(0, -1)) {
      currentPath = joinStoragePath(currentPath, segment);
      let child = await this.#repository.getChild(parent.id, segment);
      if (child === undefined) {
        const directory = await this.#storage.stat(currentPath);
        if (directory.type !== "directory") throw new Error("Catalog adoption parent is not a directory");
        try {
          child = await this.#repository.createFolder({ id: uuidv7(), parentId: parent.id, name: segment, storagePath: currentPath });
        } catch (error) {
          child = await this.#repository.getChild(parent.id, segment);
          if (child === undefined) throw error;
        }
      }
      if (child.type !== "folder" || child.status !== "active" || child.storagePath !== currentPath) {
        throw new Error("Catalog adoption hierarchy conflicts with an existing resource");
      }
      parent = child;
    }

    const existing = await this.#repository.getResourceAtPath(input.storagePath);
    if (existing !== undefined) {
      if (existing.type !== "file" || existing.status !== "active" || existing.parentId !== parent.id
        || existing.name !== filename || existing.sizeBytes !== input.sizeBytes || existing.sha256 !== sha256) {
        throw new Error("Existing catalog resource differs from the committed backup");
      }
      return existing;
    }
    const resource = await this.#repository.adoptExistingFile({
      resourceId: uuidv7(),
      versionId: uuidv7(),
      parentId: parent.id,
      filename,
      storagePath: input.storagePath,
      sizeBytes: input.sizeBytes,
      sha256,
      mimeType: input.mimeType,
    });
    await this.#writeAudit("backup.catalog.published", `backup-catalog:${input.storagePath}`, resource.id, {
      storagePath: input.storagePath,
      sizeBytes: input.sizeBytes,
      sha256,
    }, input.auditActor);
    return resource;
  }

  async purgeAdoptedFile(input: {
    readonly rootId: string;
    readonly storagePath: string;
    readonly sha256: string;
    readonly auditActor?: { readonly type: string; readonly id: string };
  }): Promise<void> {
    await this.#catalogMutationGuard?.assertOutside([input.rootId]);
    const root = await this.getResource(input.rootId);
    const prefix = root.storagePath === "" ? "" : `${root.storagePath}/`;
    if (root.type !== "folder" || !input.storagePath.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(input.sha256)) {
      throw new Error("Catalog purge target is invalid");
    }
    const selected = await this.#repository.getResourceAtPath(input.storagePath);
    if (selected !== undefined && (selected.type !== "file" || selected.sha256 !== input.sha256)) {
      throw new Error("Catalog purge target differs from the backup artifact");
    }
    if (selected?.status === "purged") return;
    if (await this.#storage.exists(input.storagePath)) await this.#storage.delete(input.storagePath);
    const removed = await this.#repository.removeAdoptedFile(input.storagePath, input.sha256);
    if (removed !== undefined) await this.#writeAudit("backup.catalog.purged", `backup-purge:${input.storagePath}`, removed.id, {
      storagePath: input.storagePath,
      sizeBytes: removed.sizeBytes,
      sha256: input.sha256,
    }, input.auditActor);
  }

  async setSecurityClassification(resourceId: string, classification: SecurityClassification): Promise<Resource> {
    await this.#catalogMutationGuard?.assertOutside([resourceId]);
    if (!["public", "internal", "confidential", "secret"].includes(classification)) throw new Error("Security classification is invalid");
    const current = await this.getResource(resourceId);
    if (current.status !== "active") throw new Error("Resource is not active");
    if ((current.storagePath === "# volt" || current.storagePath.startsWith("# volt/")) && !["confidential", "secret"].includes(classification)) {
      throw new Error("Volt resources cannot be downgraded below confidential");
    }
    const updated = await this.#repository.setSecurityClassification(resourceId, classification);
    await this.#writeAudit("resource.classification.changed", `classification:${resourceId}:${uuidv7()}`, resourceId, {
      previous: current.securityClassification ?? "internal",
      current: classification,
    });
    return updated;
  }

  async createUpload(input: CreateUploadInput): Promise<UploadSession> {
    await this.#catalogMutationGuard?.assertOutside([input.parentId??ROOT_RESOURCE_ID,...(input.overwriteResourceId===undefined?[]:[input.overwriteResourceId])]);
    validateIdempotencyKey(input.idempotencyKey);
    const publicationIntent = input.publicationIntent === undefined ? undefined : uploadPublicationIntentSchema.parse(input.publicationIntent);
    const limits = await this.getUploadLimits();
    if (!Number.isSafeInteger(input.expectedSize) || input.expectedSize < 0) throw new Error("Upload size is invalid");
    if (input.expectedSize > limits.maximumFileBytes) throw new Error("payload_too_large");
    const expectedSha256 = input.expectedSha256?.toLowerCase();
    if (expectedSha256 !== undefined && !/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error("Expected SHA-256 is invalid");
    let parentId = input.parentId ?? ROOT_RESOURCE_ID;
    let filename = normalizeStorageName(input.filename);
    let overwrite: Resource | undefined;
    if (input.overwriteResourceId !== undefined) {
      overwrite = await this.getResource(input.overwriteResourceId);
      if (overwrite.type !== "file" || overwrite.status !== "active" || overwrite.parentId === undefined) {
        throw new Error("Overwrite target is not an active file");
      }
      if (input.parentId !== undefined && input.parentId !== overwrite.parentId) throw new Error("Overwrite parent differs from target");
      if (filename.toLocaleLowerCase() !== overwrite.name.toLocaleLowerCase()) throw new Error("Overwrite filename differs from target");
      parentId = overwrite.parentId;
      filename = overwrite.name;
    }
    const parent = await this.getResource(parentId);
    if (parent.type !== "folder" || parent.status !== "active") throw new Error("Upload parent is not active");
    if (parent.id === ROOT_RESOURCE_ID) throw new Error("Files cannot be uploaded directly into the Saturn root");
    const existing = await this.#repository.getUploadByIdempotencyKey(input.idempotencyKey);
    if (existing !== undefined) {
      if (existing.parentId !== parentId || existing.filename.toLocaleLowerCase() !== filename.toLocaleLowerCase() || existing.expectedSize !== input.expectedSize
        || existing.expectedSha256 !== expectedSha256
        || existing.expectedVersionId !== input.expectedVersionId || (existing.requireAbsent ?? false) !== (input.requireAbsent ?? false)
        || (input.overwriteResourceId !== undefined && existing.overwriteResourceId !== input.overwriteResourceId)
        || (existing.auditActorType ?? "owner_bootstrap") !== (input.auditActor?.type ?? "owner_bootstrap")
        || (existing.auditActorId ?? "owner") !== (input.auditActor?.id ?? "owner")) {
        throw new Error("Idempotency key was already used for different upload parameters");
      }
      if ((publicationIntent === undefined) !== (existing.publicationIntent === undefined)
        || (publicationIntent !== undefined && uploadIntentHash(publicationIntent) !== existing.intentHash)) {
        throw new Error("Idempotency key was already used for different upload publication intent");
      }
      return existing;
    }
    if (overwrite === undefined) {
      const sibling = await this.#repository.getChild(parentId, filename);
      if (sibling !== undefined) {
        if (sibling.type !== "file" || sibling.status !== "active") throw new Error("A folder with this name already exists");
        overwrite = sibling;
        filename = sibling.name;
      }
    }
    const id = uuidv7();
    if (publicationIntent !== undefined && (publicationIntent.idempotencyKey !== input.idempotencyKey || publicationIntent.parentId !== parentId || publicationIntent.name !== filename
      || publicationIntent.targetId !== (overwrite?.id ?? null) || publicationIntent.sizeBytes !== String(input.expectedSize)
      || publicationIntent.sha256 !== expectedSha256 || publicationIntent.requireAbsent !== (input.requireAbsent ?? false)
      || publicationIntent.expectedVersionId !== (input.expectedVersionId ?? null)
      || input.auditActor?.type !== "device_token" || publicationIntent.deviceId !== input.auditActor.id)) {
      throw new Error("Upload publication intent differs from upload parameters");
    }
    const upload = await this.#repository.createUpload({
      id,
      idempotencyKey: input.idempotencyKey,
      parentId,
      filename,
      tempPath: `_system/incoming/${id}.part`,
      targetPath: joinStoragePath(parent.storagePath, filename),
      expectedSize: input.expectedSize,
      ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
      ...(overwrite === undefined ? {} : { overwriteResourceId: overwrite.id }),
      ...(input.expectedVersionId === undefined ? {} : { expectedVersionId: input.expectedVersionId }),
      ...(input.requireAbsent === undefined ? {} : { requireAbsent: input.requireAbsent }),
      ...(input.auditActor === undefined ? {} : { auditActorType: input.auditActor.type, auditActorId: input.auditActor.id }),
      ...(publicationIntent === undefined ? {} : { publicationIntent }),
      expiresAt: new Date(Date.now() + this.#uploadIncompleteTtlMs),
    });
    await this.#writeAudit("upload.created", `upload:${input.idempotencyKey}`, undefined, {
      uploadId: upload.id,
      parentId,
      filename,
      expectedSize: input.expectedSize,
      ...(overwrite === undefined ? {} : { overwriteResourceId: overwrite.id }),
    }, input.auditActor);
    return upload;
  }

  async getUpload(id: string): Promise<UploadSession> {
    const upload = await this.#repository.getUpload(id);
    if (upload === undefined) throw new Error("Upload session not found");
    return upload;
  }

  findUploadByIdempotencyKey(key: string): Promise<UploadSession | undefined> {
    return this.#repository.getUploadByIdempotencyKey(key);
  }

  async recoverInterruptedUploads(limit = 10): Promise<{ recovered: number; pending: number }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Recovery batch limit is invalid");
    let recovered = 0, pending = 0;
    for (const item of await this.#repository.listRecoverableUploads?.(limit) ?? []) {
      try { await this.completeUpload(item.id); recovered++; }
      catch (error) {
        // A newer client retry may already have committed this path. Retain its
        // bytes and retire only the obsolete, unacknowledged one-shot DAV PUT.
        if (error instanceof UploadPreconditionError && item.auditActorType === "device_token" && item.idempotencyKey.startsWith("dav-upload-")) {
          try { await this.abandonUpload(item.id); continue; }
          catch { /* Terminal DAV attempts remain eligible for deferred cleanup. */ }
        }
        pending++;
        const current = await this.#repository.getUpload(item.id);
        if (current?.status === "committing") await this.#repository.setUploadState(item.id, "committing", { errorCode: "reconciliation_required" });
      }
    }
    return { recovered, pending };
  }

  async cleanupAbandonedUploads(limit = 100): Promise<{ readonly attempted: number }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("Cleanup batch limit is invalid");
    let attempted = 0;
    for (const upload of await this.#repository.listAbandonedUploadsForCleanup?.(limit) ?? []) {
      await this.abandonUpload(upload.id).catch(() => undefined);
      attempted++;
    }
    return { attempted };
  }

  async abandonUpload(id: string): Promise<UploadSession> {
    const lockId = uuidv7();
    if (!(await this.#repository.acquireLocks(lockId, [`upload:${id}`], new Date(Date.now() + MUTATION_LOCK_MS)))) {
      throw new Error("Upload is locked by another operation");
    }
    try {
      const upload = await this.getUpload(id);
      await this.#catalogMutationGuard?.assertOutside([upload.parentId]);
      if (["active", "committing", "verifying"].includes(upload.status) || await this.#repository.hasUploadRecoveryJournal?.(id) || await this.#repository.isBufferedDeliveryUpload?.(id)) {
        throw new Error("Committed or recovering upload cannot be abandoned");
      }
      // Cancellation is durable even while storage is unavailable. Only the
      // temporary path may be removed; the worker retries its recorded cleanup.
      const abandoned = await this.#repository.setUploadState(id, "abandoned", { errorCode: "cleanup_pending" });
      try {
        if (await this.#storage.exists(upload.tempPath)) await this.#storage.delete(upload.tempPath);
        await this.#repository.setUploadState(id, "abandoned");
      } catch { /* Keep cleanup_pending until storage recovers. */ }
      await this.#writeAudit("upload.abandoned", `upload-abandon:${id}`, undefined, { uploadId: id }, {
        type: upload.auditActorType ?? "owner_bootstrap",
        id: upload.auditActorId ?? "owner",
      });
      return abandoned;
    } finally {
      await this.#repository.releaseLocks(lockId);
    }
  }

  async appendUpload(id: string, offset: number, contentLength: number, source: Readable): Promise<UploadSession> {
    const lockId = uuidv7();
    let chunkStarted = false;
    if (!(await this.#repository.acquireLocks(lockId, [`upload:${id}`], new Date(Date.now() + UPLOAD_LOCK_MS)))) {
      throw new Error("Upload is locked by another operation");
    }
    try {
      const upload = await this.getUpload(id);
      await this.#catalogMutationGuard?.assertOutside([upload.parentId]);
      if (!["created", "uploading", "failed_retryable"].includes(upload.status)) throw new Error("Upload does not accept chunks in its current state");
      if (await this.#repository.hasUploadRecoveryJournal?.(id)) throw new Error("Upload requires recovery before accepting chunks");
      if (upload.expiresAt <= new Date() && !await this.#repository.isBufferedDeliveryUpload?.(id)) throw new Error("Upload session has expired");
      if (offset !== upload.receivedSize) throw new Error(`Upload offset mismatch; expected ${String(upload.receivedSize)}`);
      if (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > this.#uploadChunkMaxBytes
        || offset + contentLength > upload.expectedSize) {
        throw new Error("Upload chunk length is invalid");
      }
      await this.#repository.setUploadState(id, "uploading");
      chunkStarted = true;
      const written = await this.#storage.write(upload.tempPath, source, {
        offset,
        create: offset === 0,
        exclusive: offset === 0,
        truncate: false,
      });
      if (written !== contentLength) {
        await this.#rollbackPartialChunk(upload.tempPath, offset);
        throw new Error("Received chunk length differs from Content-Length");
      }
      return await this.#repository.updateUploadProgress(id, offset, offset + written);
    } catch (error) {
      const upload = await this.#repository.getUpload(id);
      if (chunkStarted && upload !== undefined && ["created", "uploading", "failed_retryable"].includes(upload.status) && upload.receivedSize === offset) {
        await this.#rollbackPartialChunk(upload.tempPath, offset).catch(() => undefined);
      }
      if (chunkStarted && upload !== undefined && ["created", "uploading", "failed_retryable"].includes(upload.status)) {
        await this.#repository.setUploadState(id, "failed_retryable", { errorCode: "chunk_write_failed" });
      }
      throw error;
    } finally {
      await this.#repository.releaseLocks(lockId);
    }
  }

  async completeUpload(id: string, publicationAuthorization?:UploadPublicationAuthorization): Promise<CompleteUploadResult> {
    const preliminary = await this.getUpload(id);
    if (preliminary.status === "active" && preliminary.resourceId !== undefined) {
      return { upload: preliminary, resource: await this.getResource(preliminary.resourceId),
        ...(preliminary.publicationReceipt === undefined ? {} : { publicationReceipt: preliminary.publicationReceipt }) };
    }
    const lockId = uuidv7();
    await this.#catalogMutationGuard?.assertOutside([preliminary.parentId]);
    const destinationLock = `upload-target:${preliminary.parentId}:${preliminary.filename.toLocaleLowerCase()}`;
    if (!(await this.#acquireLocksWithin(lockId, [`upload:${id}`, destinationLock], UPLOAD_LOCK_MS, 30_000))) {
      throw new Error("Upload is locked by another operation");
    }
    try {
      let upload = await this.getUpload(id);
      if (upload.status === "active" && upload.resourceId !== undefined) {
        return { upload, resource: await this.getResource(upload.resourceId),
          ...(upload.publicationReceipt === undefined ? {} : { publicationReceipt: upload.publicationReceipt }) };
      }
      const preparedCatalog = await this.#repository.prepareUploadCatalog?.(id,this.#catalogBackendIdentity,publicationAuthorization);
      const recovering = ["committing", "verifying"].includes(upload.status) || await this.#repository.hasUploadRecoveryJournal?.(id);
      if (await this.#repository.hasCommittingTarget?.(upload.parentId, upload.filename, id)) throw new Error("Destination has an interrupted upload requiring recovery");
      if (upload.status === "committing") {
        if (!(await this.#acquireLocksWithin(lockId, [`resource:${upload.parentId}`], UPLOAD_LOCK_MS, 30_000))) throw new Error("Upload is locked by another operation");
        await this.#recoverInterruptedUpload(upload, lockId);
        upload = await this.getUpload(id);
      }
      // A worker can stop after persisting `verifying` but before it commits the
      // resource. Re-running verification is idempotent and lets the Drop drain
      // recover that upload instead of leaving it permanently stuck.
      if (!["created", "uploading", "verifying", "failed_retryable"].includes(upload.status)) throw new Error("Upload cannot be completed in its current state");
      if (upload.receivedSize !== upload.expectedSize) throw new Error("Upload is incomplete");
      // An accepted complete payload in verification/reconciliation must remain
      // recoverable. Expiry only blocks starting a fresh ordinary completion.
      if (upload.expiresAt <= new Date() && !recovering && !await this.#repository.isBufferedDeliveryUpload?.(id)) {
        throw new Error("Upload session has expired");
      }
      if (upload.status !== "verifying") await this.#repository.setUploadState(id, "verifying");
      if (upload.expectedSize === 0 && !(await this.#storage.exists(upload.tempPath))) {
        await this.#storage.write(upload.tempPath, Readable.from(Buffer.alloc(0)), {
          offset: 0,
          create: true,
          exclusive: true,
          truncate: true,
        });
      }
      const attributes = await this.#storage.stat(upload.tempPath);
      if (attributes.size !== upload.expectedSize) {
        await this.#repository.setUploadState(id, "failed_final", { errorCode: "size_mismatch" });
        throw new Error("Stored upload size differs from expected size");
      }
      const digest = await hashStream(await this.#storage.openRead(upload.tempPath));
      if (digest.bytes !== upload.expectedSize || (upload.expectedSha256 !== undefined && digest.sha256 !== upload.expectedSha256)) {
        await this.#repository.setUploadState(id, "failed_final", { actualSha256: digest.sha256, errorCode: "checksum_mismatch" });
        throw new Error("Upload checksum verification failed");
      }
      const probeBytes = Math.min(upload.expectedSize, 64 * 1024);
      const probe = probeBytes === 0 ? Buffer.alloc(0) : await collectBounded(
        await this.#storage.openRead(upload.tempPath, { offset: 0, length: probeBytes }),
        64 * 1024,
      );
      const mimeType = await detectContentType(upload.filename, probe);
      // Temporary files are outside the destination tree. Verify them in
      // parallel; hold the parent only while resolving and committing paths.
      // A concurrent folder move/trash must be observed before any final rename.
      if (!(await this.#acquireLocksWithin(lockId, [`resource:${upload.parentId}`], UPLOAD_LOCK_MS, 30_000))) throw new Error("Upload is locked by another operation");
      const parent = await this.getResource(upload.parentId);
      if (parent.status !== "active" || parent.type !== "folder") throw new Error("Upload parent is not active");
      const destination = joinStoragePath(parent.storagePath, upload.filename);
      if (destination !== upload.targetPath) {
        if (this.#repository.retargetUpload === undefined) throw new Error("Upload parent moved; destination must be reconciled");
        upload = await this.#repository.retargetUpload(id, destination);
      }
      let target = upload.overwriteResourceId === undefined
        ? await this.#repository.getChild(upload.parentId, upload.filename)
        : await this.getResource(upload.overwriteResourceId);
      if (target !== undefined) {
        if (!(await this.#acquireLocksWithin(lockId, [`resource:${target.id}`], UPLOAD_LOCK_MS, 30_000))) throw new Error("Overwrite target is locked");
        target = await this.getResource(target.id);
        if (upload.requireAbsent || (upload.expectedVersionId !== undefined && (target.currentVersionId !== upload.expectedVersionId
          || target.type !== "file" || target.status !== "active" || target.parentId !== upload.parentId
          || target.name.toLocaleLowerCase() !== upload.filename.toLocaleLowerCase()))) {
          await this.#repository.setUploadState(id, "failed_final", { errorCode: "precondition_failed" });
          throw new UploadPreconditionError();
        }
        if (target.type !== "file" || target.status !== "active" || target.currentVersionId === undefined
          || target.parentId !== upload.parentId || target.name.toLocaleLowerCase() !== upload.filename.toLocaleLowerCase()) {
          await this.#repository.setUploadState(id, "failed_final", { errorCode: "overwrite_target_invalid" });
          throw new Error("Overwrite target is not an active versioned file");
        }
        if (!(await this.#storage.exists(upload.targetPath))) {
          await this.#repository.setUploadState(id, "failed_retryable", { errorCode: "overwrite_target_missing" });
          throw new Error("Overwrite target is missing from storage");
        }
        const archiveDirectory = `_system/versions/${target.id}/${target.currentVersionId}`;
        const archivePath = joinStoragePath(archiveDirectory, target.name);
        await this.#ensureDirectoryChain(archiveDirectory);
        await this.#repository.setUploadState(id, "committing", { actualSha256: digest.sha256 });
        await this.#storage.rename(upload.targetPath, archivePath);
        try {
          await this.#storage.rename(upload.tempPath, upload.targetPath);
        } catch (error) {
          try {
            // A lost rename response may mean the replacement already moved.
            // Verify both versions and return it to temp before restoring the
            // original. Failed rollback must keep the durable recovery journal.
            await this.#recoverInterruptedUpload({ ...upload, status: "committing", actualSha256: digest.sha256 }, lockId);
          } catch {
            await this.#repository.setUploadState(id, "committing", { errorCode: "reconciliation_required" });
          }
          throw error;
        }
        try {
          const completed = await this.#repository.commitOverwrite({
            uploadId: upload.id,
            ...(publicationAuthorization === undefined ? {} : {publicationAuthorization}),
            resourceId: target.id,
            versionId: uuidv7(),
            parentId: upload.parentId,
            filename: upload.filename,
            storagePath: upload.targetPath,
            sizeBytes: upload.expectedSize,
            sha256: digest.sha256,
            ...(preparedCatalog === undefined ? {} : {catalogEvidence:{...preparedCatalog,verifiedSizeBytes:String(digest.bytes),verifiedSha256:digest.sha256}}),
            mimeType,
            previousVersionId: target.currentVersionId,
            previousVersionArchivePath: archivePath,
          });
          await this.#writeAudit("file.overwritten", `upload-complete:${upload.id}`, target.id, {
            previousVersionId: target.currentVersionId,
            currentVersionId: completed.resource.currentVersionId,
            sha256: digest.sha256,
          }, { type: upload.auditActorType ?? "owner_bootstrap", id: upload.auditActorId ?? "owner" });
          return completed;
        } catch (error) {
          const recorded = await this.#repository.getUpload(id);
          if (recorded?.status === "active" && recorded.resourceId !== undefined) return { upload: recorded, resource: await this.getResource(recorded.resourceId),
            ...(recorded.publicationReceipt === undefined ? {} : { publicationReceipt: recorded.publicationReceipt }) };
          try {
            await this.#storage.rename(upload.targetPath, upload.tempPath);
            await this.#storage.rename(archivePath, upload.targetPath);
            await this.#repository.setUploadState(id, "failed_retryable", { errorCode: "overwrite_database_failed" });
          } catch {
            await this.#repository.setUploadState(id, "committing", { errorCode: "reconciliation_required" });
          }
          throw error;
        }
      }
      if (upload.expectedVersionId !== undefined) {
        await this.#repository.setUploadState(id, "failed_final", { errorCode: "precondition_failed" });
        throw new UploadPreconditionError();
      }
      if (await this.#storage.exists(upload.targetPath)) {
        await this.#repository.setUploadState(id, "failed_final", { errorCode: "target_exists" });
        throw new Error("Upload target already exists");
      }
      await this.#repository.setUploadState(id, "committing", { actualSha256: digest.sha256 });
      await this.#storage.rename(upload.tempPath, upload.targetPath);
      try {
        const completed = await this.#repository.commitUpload({
          uploadId: upload.id,
          ...(publicationAuthorization === undefined ? {} : {publicationAuthorization}),
          resourceId: uuidv7(),
          versionId: uuidv7(),
          parentId: upload.parentId,
          filename: upload.filename,
          storagePath: upload.targetPath,
          sizeBytes: upload.expectedSize,
          sha256: digest.sha256,
          ...(preparedCatalog === undefined ? {} : {catalogEvidence:{...preparedCatalog,verifiedSizeBytes:String(digest.bytes),verifiedSha256:digest.sha256}}),
          mimeType,
        });
        await this.#writeAudit("file.upload.completed", `upload-complete:${upload.id}`, completed.resource.id, {
          sizeBytes: upload.expectedSize,
          sha256: digest.sha256,
          mimeType,
        }, { type: upload.auditActorType ?? "owner_bootstrap", id: upload.auditActorId ?? "owner" });
        return completed;
      } catch (error) {
        const recorded = await this.#repository.getUpload(id);
        if (recorded?.status === "active" && recorded.resourceId !== undefined) return { upload: recorded, resource: await this.getResource(recorded.resourceId),
          ...(recorded.publicationReceipt === undefined ? {} : { publicationReceipt: recorded.publicationReceipt }) };
        try {
          await this.#storage.rename(upload.targetPath, upload.tempPath);
          await this.#repository.setUploadState(id, "failed_retryable", { actualSha256: digest.sha256, errorCode: "database_commit_failed" });
        } catch {
          await this.#repository.setUploadState(id, "committing", { actualSha256: digest.sha256, errorCode: "reconciliation_required" });
        }
        throw error;
      }
    } catch (error) {
      const current = await this.#repository.getUpload(id);
      if (current?.status === "verifying") {
        await this.#repository.setUploadState(id, "failed_retryable", { errorCode: "verification_interrupted" });
      }
      throw error;
    } finally {
      await this.#repository.releaseLocks(lockId);
    }
  }

  async openDownload(resourceId: string, offset: number | ((resource: Resource) => { readonly offset: number; readonly length?: number }) = 0, length?: number, auditActor?: { readonly type: string; readonly id: string }): Promise<{ readonly resource: Resource; readonly stream: Readable }> {
    const lockId = uuidv7();
    if (!(await this.#acquireLocksWithin(lockId, [`resource:${resourceId}`], MUTATION_LOCK_MS, 30_000))) throw new Error("Download resource is locked");
    try {
      const resource = await this.getResource(resourceId);
      if (resource.type !== "file" || resource.status !== "active") throw new Error("Resource is not an active file");
      if (await this.#repository.hasCommittingTree?.(resource.storagePath)) throw new Error("File has an interrupted upload requiring recovery");
      if (typeof offset === "function") { const selected = offset(resource); offset = selected.offset; length = selected.length; }
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > resource.sizeBytes) throw new Error("Download offset is invalid");
      if (length !== undefined && (!Number.isSafeInteger(length) || length < 1 || offset + length > resource.sizeBytes)) {
        throw new Error("Download length is invalid");
      }
      const stream = await this.#storage.openRead(resource.storagePath, { offset, ...(length === undefined ? {} : { length }) });
      try {
        await this.#writeAudit("file.download.opened", `download:${uuidv7()}`, resource.id, { offset, length: length ?? resource.sizeBytes - offset }, auditActor);
      } catch (error) { stream.destroy(); throw error; }
      return { resource, stream };
    } finally { await this.#repository.releaseLocks(lockId); }
  }

  async openVersionDownload(resourceId: string, versionId: string, offset = 0, length?: number, auditActor?: { readonly type: string; readonly id: string }): Promise<{ readonly resource: Resource; readonly version: FileVersion; readonly stream: Readable }> {
    const lockId = uuidv7();
    if (!(await this.#acquireLocksWithin(lockId, [`resource:${resourceId}`], MUTATION_LOCK_MS, 30_000))) throw new Error("Download resource is locked");
    try {
    const resource = await this.getResource(resourceId);
    if (resource.type !== "file" || resource.status !== "active") throw new Error("Resource is not an active file");
    if (await this.#repository.hasCommittingTree?.(resource.storagePath)) throw new Error("File has an interrupted upload requiring recovery");
    const version = await this.#repository.getVersion(resourceId, versionId);
    if (version === undefined || version.state !== "active") throw new Error("File version not found");
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > version.sizeBytes) throw new Error("Download offset is invalid");
    if (length !== undefined && (!Number.isSafeInteger(length) || length < 1 || offset + length > version.sizeBytes)) throw new Error("Download length is invalid");
    const stream = await this.#storage.openRead(version.storagePath, { offset, ...(length === undefined ? {} : { length }) });
    try {
    await this.#writeAudit("file.version.download.opened", `version-download:${uuidv7()}`, resource.id, {
      versionId,
      offset,
      length: length ?? version.sizeBytes - offset,
    }, auditActor);
    } catch (error) { stream.destroy(); throw error; }
    return { resource, version, stream };
    } finally { await this.#repository.releaseLocks(lockId); }
  }

  async moveResource(resourceId: string, input: MoveResourceInput): Promise<Resource> {
    await this.#catalogMutationGuard?.assertOutside([resourceId,input.parentId]);
    const source = await this.getResource(resourceId);
    const completed = await this.#completedMutation("move", input.idempotencyKey, resourceId);
    if (completed !== undefined) return completed;
    if (source.id === ROOT_RESOURCE_ID || source.status !== "active") throw new Error("Resource cannot be moved");
    await this.#assertNotManagedBackup(source);
    const targetParent = await this.getResource(input.parentId);
    if (targetParent.type !== "folder" || targetParent.status !== "active") throw new Error("Move destination is not active");
    const name = normalizeStorageName(input.name ?? source.name);
    if (CANONICAL_ROOT_RESOURCE_ID_SET.has(source.id)) throw new Error("Canonical Saturn roots are immutable");
    if (targetParent.id === ROOT_RESOURCE_ID && source.type !== "folder") throw new Error("Only folders can be placed directly in the Saturn root");
    this.#assertRootNameAvailable(targetParent.id, name, source.id);
    const newPath = joinStoragePath(targetParent.storagePath, name);
    if (source.type === "folder" && (targetParent.storagePath === source.storagePath || targetParent.storagePath.startsWith(`${source.storagePath}/`))) {
      throw new Error("A folder cannot be moved into itself");
    }
    if (newPath === source.storagePath) return source;
    const sibling = await this.#repository.getChild(targetParent.id, name);
    if (sibling !== undefined && sibling.id !== source.id) throw new Error("A sibling with this name already exists");
    const tree = await this.#repository.listTree(source.storagePath);
    const operation = await this.#beginMutation("move", input.idempotencyKey, source.id, {
      oldPath: source.storagePath,
      newPath,
      parentId: targetParent.id,
      name,
    });
    if (operation.state === "active" && operation.resourceId !== undefined) return this.getResource(operation.resourceId);
    return this.#withMutationLocks(operation, [...tree.map((item) => `resource:${item.id}`), `resource:${targetParent.id}`], async () => {
      await this.#repository.setOperationState(operation.id, "storage_committing");
      await this.#storage.rename(source.storagePath, newPath);
      try {
        const moved = await this.#repository.moveTree({
          operationId: operation.id,
          resourceId: source.id,
          parentId: targetParent.id,
          name,
          oldPath: source.storagePath,
          newPath,
        });
        await this.#writeAudit("resource.moved", `mutation:${input.idempotencyKey}`, moved.id, {
          oldPath: source.storagePath,
          newPath,
        }, input.auditActor);
        return moved;
      } catch (error) {
        await this.#rollbackRename(operation.id, newPath, source.storagePath);
        throw error;
      }
    }, targetParent, tree);
  }

  async copyResource(resourceId: string, input: CopyResourceInput): Promise<Resource> {
    await this.#catalogMutationGuard?.assertOutside([resourceId,input.parentId]);
    const source = await this.getResource(resourceId);
    const completed = await this.#completedMutation("copy", input.idempotencyKey, resourceId);
    if (completed !== undefined) return completed;
    if (source.id === ROOT_RESOURCE_ID || source.status !== "active") throw new Error("Resource cannot be copied");
    if (CANONICAL_ROOT_RESOURCE_ID_SET.has(source.id)) throw new Error("Canonical Saturn roots are immutable");
    await this.#assertNotManagedBackup(source);
    const targetParent = await this.getResource(input.parentId);
    if (targetParent.type !== "folder" || targetParent.status !== "active") throw new Error("Copy destination is not active");
    const name = normalizeStorageName(input.name ?? source.name);
    if (targetParent.id === ROOT_RESOURCE_ID && source.type !== "folder") throw new Error("Only folders can be placed directly in the Saturn root");
    this.#assertRootNameAvailable(targetParent.id, name, source.id);
    const targetPath = joinStoragePath(targetParent.storagePath, name);
    if (source.type === "folder" && (targetPath === source.storagePath || targetPath.startsWith(`${source.storagePath}/`))) {
      throw new Error("A folder cannot be copied into itself");
    }
    if (await this.#repository.getChild(targetParent.id, name)) throw new Error("A sibling with this name already exists");
    const tree = await this.#repository.listTree(source.storagePath);
    const operation = await this.#beginMutation("copy", input.idempotencyKey, source.id, {
      sourcePath: source.storagePath,
      targetPath,
      parentId: targetParent.id,
      name,
    });
    if (operation.state === "active" && operation.resourceId !== undefined) return this.getResource(operation.resourceId);
    const idBySource = new Map(tree.map((item) => [item.id, uuidv7()]));
    const rootResourceId = idBySource.get(source.id);
    if (rootResourceId === undefined) throw new Error("Copy tree has no root");
    const records: CopiedResourceRecord[] = tree.map((item) => {
      const id = idBySource.get(item.id);
      if (id === undefined) throw new Error("Copy resource ID mapping is incomplete");
      const relative = item.storagePath === source.storagePath ? "" : item.storagePath.slice(source.storagePath.length + 1);
      const storagePath = relative ? joinStoragePath(targetPath, relative) : targetPath;
      const parentId = item.id === source.id
        ? targetParent.id
        : item.parentId === undefined ? targetParent.id : idBySource.get(item.parentId);
      if (parentId === undefined) throw new Error("Copy parent ID mapping is incomplete");
      return {
        id,
        ...(item.type === "file" ? { versionId: uuidv7() } : {}),
        type: item.type,
        parentId,
        name: item.id === source.id ? name : item.name,
        storagePath,
        ...(item.mimeType === undefined ? {} : { mimeType: item.mimeType }),
        sizeBytes: item.sizeBytes,
        ...(item.sha256 === undefined ? {} : { sha256: item.sha256 }),
      };
    });
    return this.#withMutationLocks(operation, [...tree.map((item) => `resource:${item.id}`), `resource:${targetParent.id}`], async () => {
      const created: string[] = [];
      try {
        for (const [index, item] of tree.entries()) {
          const destination = records[index]?.storagePath;
          if (destination === undefined) throw new Error("Copy path mapping is incomplete");
          if (item.type === "folder") await this.#storage.mkdir(destination);
          else await this.#storage.copy(item.storagePath, destination);
          created.push(destination);
        }
        await this.#repository.setOperationState(operation.id, "storage_committed");
        const copied = await this.#repository.createCopiedTree({ operationId: operation.id, rootResourceId, resources: records });
        await this.#writeAudit("resource.copied", `mutation:${input.idempotencyKey}`, copied.id, {
          sourceResourceId: source.id,
          targetPath,
        }, input.auditActor);
        return copied;
      } catch (error) {
        await this.#cleanupPaths(created);
        await this.#repository.setOperationState(operation.id, "failed_retryable", { errorCode: "copy_failed" });
        throw error;
      }
    }, targetParent, tree);
  }

  async trashResource(resourceId: string, input: ResourceMutationInput): Promise<Resource> {
    await this.#catalogMutationGuard?.assertOutside([resourceId]);
    const source = await this.getResource(resourceId);
    const completed = await this.#completedMutation("trash", input.idempotencyKey, resourceId);
    if (completed !== undefined) return completed;
    if (source.id === ROOT_RESOURCE_ID || CANONICAL_ROOT_RESOURCE_ID_SET.has(source.id) || source.status !== "active") throw new Error("Resource cannot be trashed");
    await this.#assertNotManagedBackup(source);
    const tree = await this.#repository.listTree(source.storagePath);
    const configuredRetentionDays = await this.#repository.getTrashRetentionDays();
    const retentionMs = Number.isSafeInteger(configuredRetentionDays) && configuredRetentionDays >= 1 && configuredRetentionDays <= 365
      ? configuredRetentionDays * 24 * 60 * 60 * 1_000
      : this.#trashRetentionMs;
    const now = new Date();
    const year = String(now.getUTCFullYear());
    const month = String(now.getUTCMonth() + 1).padStart(2, "0");
    const trashDirectory = `_system/trash/${year}/${month}/${source.id}`;
    const trashPath = joinStoragePath(trashDirectory, source.name);
    const operation = await this.#beginMutation("trash", input.idempotencyKey, source.id, {
      oldPath: source.storagePath,
      trashPath,
    });
    if (operation.state === "active" && operation.resourceId !== undefined) return this.getResource(operation.resourceId);
    return this.#withMutationLocks(operation, tree.map((item) => `resource:${item.id}`), async () => {
      await this.#ensureDirectoryChain(trashDirectory);
      await this.#repository.setOperationState(operation.id, "storage_committing");
      await this.#storage.rename(source.storagePath, trashPath);
      try {
        const trashed = await this.#repository.trashTree({
          operationId: operation.id,
          resourceId: source.id,
          oldPath: source.storagePath,
          trashPath,
          purgeAfter: new Date(now.getTime() + retentionMs),
        });
        await this.#writeAudit("resource.trashed", `mutation:${input.idempotencyKey}`, trashed.id, {
          oldPath: source.storagePath,
          trashPath,
          purgeAfter: trashed.purgeAfter,
        }, input.auditActor);
        return trashed;
      } catch (error) {
        await this.#rollbackRename(operation.id, trashPath, source.storagePath);
        throw error;
      }
    }, undefined, tree);
  }

  async restoreResource(resourceId: string, input: ResourceMutationInput): Promise<Resource> {
    await this.#catalogMutationGuard?.assertOutside([resourceId]);
    const source = await this.getResource(resourceId);
    if (await this.#repository.hasPendingPurge?.(resourceId)) throw new Error("Trash purge is in progress and requires completion");
    const completed = await this.#completedMutation("restore", input.idempotencyKey, resourceId);
    if (completed !== undefined) return completed;
    if (source.status !== "trashed" || source.trashedFromParentId === undefined || source.trashedFromName === undefined) {
      throw new Error("Resource cannot be restored from trash");
    }
    const parent = await this.getResource(source.trashedFromParentId);
    if (parent.type !== "folder" || parent.status !== "active") throw new Error("Restore parent is not active");
    if (await this.#repository.getChild(parent.id, source.trashedFromName)) throw new Error("Restore target already exists");
    const restoredPath = joinStoragePath(parent.storagePath, source.trashedFromName);
    const tree = await this.#repository.listTree(source.storagePath);
    const operation = await this.#beginMutation("restore", input.idempotencyKey, source.id, {
      oldPath: source.storagePath,
      restoredPath,
      parentId: parent.id,
      name: source.trashedFromName,
    });
    if (operation.state === "active" && operation.resourceId !== undefined) return this.getResource(operation.resourceId);
    return this.#withMutationLocks(operation, [...tree.map((item) => `resource:${item.id}`), `resource:${parent.id}`], async () => {
      const current = await this.getResource(source.id);
      if (current.status !== "trashed" || current.storagePath !== source.storagePath || await this.#repository.hasPendingPurge?.(source.id)) {
        throw new Error("Trash resource changed or purge is in progress");
      }
      await this.#repository.setOperationState(operation.id, "storage_committing");
      await this.#storage.rename(source.storagePath, restoredPath);
      try {
        const restored = await this.#repository.restoreTree({
          operationId: operation.id,
          resourceId: source.id,
          oldPath: source.storagePath,
          restoredPath,
          parentId: parent.id,
          name: source.trashedFromName ?? source.name,
        });
        await this.#writeAudit("resource.restored", `mutation:${input.idempotencyKey}`, restored.id, {
          trashPath: source.storagePath,
          restoredPath,
        });
        return restored;
      } catch (error) {
        await this.#rollbackRename(operation.id, restoredPath, source.storagePath);
        throw error;
      }
    }, parent, tree);
  }

  purgeTrashResource(resourceId: string, input: ResourceMutationInput): Promise<Resource> {
    const active = this.#activePurges.get(resourceId);
    if (active !== undefined) return active;
    const execution = this.#executeTrashPurge(resourceId, input);
    const tracked = execution.finally(() => {
      if (this.#activePurges.get(resourceId) === tracked) this.#activePurges.delete(resourceId);
    });
    this.#activePurges.set(resourceId, tracked);
    return tracked;
  }

  async #executeTrashPurge(resourceId: string, input: ResourceMutationInput): Promise<Resource> {
    await this.#catalogMutationGuard?.assertOutside([resourceId]);
    const source = await this.getResource(resourceId);
    const completed = await this.#completedMutation("purge", input.idempotencyKey, resourceId);
    if (completed !== undefined) return completed;
    if (source.status !== "trashed" || source.trashedFromParentId === undefined) {
      throw new Error("Only a top-level resource in trash can be permanently deleted");
    }
    const tree = await this.#repository.listTree(source.storagePath);
    const versionStoragePaths = new Set<string>();
    for (const item of tree) {
      if (item.type !== "file") continue;
      for (let offset = 0; ; offset += 500) {
        const versions = await this.#repository.listVersions(item.id, offset, 500);
        for (const version of versions) {
          if (version.storagePath !== source.storagePath && !version.storagePath.startsWith(`${source.storagePath}/`)) {
            versionStoragePaths.add(version.storagePath);
          }
        }
        if (versions.length < 500) break;
      }
    }
    const operation = await this.#beginMutation("purge", input.idempotencyKey, source.id, {
      storagePath: source.storagePath,
      resourceType: source.type,
      resourceCount: tree.length,
      versionStorageObjectCount: versionStoragePaths.size,
    });
    if (operation.state === "active" && operation.resourceId !== undefined) return this.getResource(operation.resourceId);
    return this.#withMutationLocks(operation, tree.map((item) => `resource:${item.id}`), async () => {
      try {
        await this.#repository.setOperationState(operation.id, "storage_committing");
        if (await this.#storage.exists(source.storagePath)) {
          await this.#deleteStorageTree(source.storagePath, source.type === "folder" ? "directory" : "file");
        }
        const versionPaths = [...versionStoragePaths];
        for (let offset = 0; offset < versionPaths.length; offset += PURGE_DELETE_CONCURRENCY) {
          await this.#runDeletionBatch(versionPaths.slice(offset, offset + PURGE_DELETE_CONCURRENCY).map((storagePath) => async () => {
            if (await this.#storage.exists(storagePath)) await this.#storage.delete(storagePath);
          }));
        }
        await this.#repository.setOperationState(operation.id, "storage_committed");
        const purged = await this.#repository.purgeTrashTree({ operationId: operation.id, resourceId: source.id });
        await this.#writeAudit("resource.purged_manually", `mutation:${input.idempotencyKey}`, purged.id, {
          storagePath: source.storagePath,
          resourceType: source.type,
          resourceCount: tree.length,
          versionStorageObjectCount: versionStoragePaths.size,
          previousPurgeAfter: source.purgeAfter,
        }, input.auditActor);
        return purged;
      } catch (error) {
        await this.#repository.setOperationState(operation.id, "failed_retryable", { errorCode: "purge_commit_failed" });
        throw error;
      }
    }, undefined, tree);
  }

  async listVersions(resourceId: string, offset = 0, limit = 100) {
    const resource = await this.getResource(resourceId);
    if (resource.type !== "file") throw new Error("Versions are available only for files");
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new Error("Version page is invalid");
    }
    return this.#repository.listVersions(resourceId, offset, limit);
  }

  async limitVersions(resourceId: string, maximumCount: number): Promise<void> {
    await this.#catalogMutationGuard?.assertOutside([resourceId]);
    if (!Number.isSafeInteger(maximumCount) || maximumCount < 1 || maximumCount > 100) throw new Error("Version limit is invalid");
    if (!this.#repository.expireVersion) throw new Error("Version retention is unavailable");
    const lockId = uuidv7();
    if (!(await this.#acquireLocksWithin(lockId, [`resource:${resourceId}`], UPLOAD_LOCK_MS, 30_000))) throw new Error("Version retention is locked");
    try {
      const resource = await this.getResource(resourceId);
      if (!VERSION_RETENTION[resource.retentionClass ?? "general"].automaticPurge) return;
      let retained = 1;
      for (let offset = 0; ; offset += 500) {
        const versions = await this.#repository.listVersions(resourceId, offset, 500);
        for (const version of versions) {
          if (version.id === resource.currentVersionId) continue;
          if (version.state === "active" && retained++ < maximumCount) continue;
          const archiveDirectory = `_system/versions/${resource.id}/${version.id}`;
          if (!version.storagePath.startsWith(archiveDirectory + "/") || version.storagePath === resource.storagePath) throw new Error("Version archive path is invalid");
          // Commit expiry before deleting bytes. Concurrent pins either win the
          // version lock or observe expired state and refuse; extra pins survive.
          // Expired rows remain a durable cleanup intent if storage deletion fails.
          if (!(await this.#repository.expireVersion(resourceId, version))) continue;
          if (await this.#storage.exists(version.storagePath)) await this.#storage.delete(version.storagePath);
          await this.#storage.delete(archiveDirectory).catch(() => undefined);
        }
        if (versions.length < 500) break;
      }
    } finally { await this.#repository.releaseLocks(lockId); }
  }

  async getVersion(resourceId: string, versionId: string): Promise<FileVersion> {
    const resource = await this.getResource(resourceId);
    if (resource.type !== "file") throw new Error("Versions are available only for files");
    const version = await this.#repository.getVersion(resourceId, versionId);
    if (version === undefined) throw new Error("File version not found");
    return version;
  }

  async restoreVersion(resourceId: string, versionId: string, input: ResourceMutationInput): Promise<Resource> {
    await this.#catalogMutationGuard?.assertOutside([resourceId]);
    const resource = await this.getResource(resourceId);
    const completed = await this.#completedMutation("version_restore", input.idempotencyKey, resourceId);
    if (completed !== undefined) return completed;
    if (resource.type !== "file" || resource.status !== "active" || resource.currentVersionId === undefined) {
      throw new Error("File version cannot be restored");
    }
    const currentVersionId = resource.currentVersionId;
    if (currentVersionId === versionId) return resource;
    const selected = await this.#repository.getVersion(resourceId, versionId);
    if (selected === undefined || selected.state !== "active") throw new Error("File version not found");
    const operation = await this.#beginMutation("version_restore", input.idempotencyKey, resource.id, {
      versionId,
      currentVersionId,
      storagePath: resource.storagePath,
    });
    if (operation.state === "active" && operation.resourceId !== undefined) return this.getResource(operation.resourceId);
    return this.#withMutationLocks(operation, [`resource:${resource.id}`], async () => {
      const archiveDirectory = `_system/versions/${resource.id}/${currentVersionId}`;
      const archivePath = joinStoragePath(archiveDirectory, resource.name);
      const temporaryPath = `_system/incoming/${operation.id}.restore`;
      await this.#ensureDirectoryChain(archiveDirectory);
      try {
        await this.#storage.copy(selected.storagePath, temporaryPath);
        const digest = await hashStream(await this.#storage.openRead(temporaryPath));
        if (digest.bytes !== selected.sizeBytes || digest.sha256 !== selected.sha256) {
          throw new Error("Restored version checksum verification failed");
        }
        await this.#storage.rename(resource.storagePath, archivePath);
        try {
          await this.#storage.rename(temporaryPath, resource.storagePath);
        } catch (error) {
          await this.#storage.rename(archivePath, resource.storagePath).catch(() => undefined);
          throw error;
        }
        try {
          const restored = await this.#repository.commitVersionRestore({
            operationId: operation.id,
            resourceId: resource.id,
            previousVersionId: currentVersionId,
            previousVersionArchivePath: archivePath,
            newVersionId: uuidv7(),
            storagePath: resource.storagePath,
            sha256: selected.sha256,
            sizeBytes: selected.sizeBytes,
            mimeType: selected.mimeType,
          });
          await this.#writeAudit("file.version.restored", `mutation:${input.idempotencyKey}`, resource.id, {
            sourceVersionId: selected.id,
            currentVersionId: restored.currentVersionId,
          });
          return restored;
        } catch (error) {
          try {
            await this.#storage.rename(resource.storagePath, temporaryPath);
            await this.#storage.rename(archivePath, resource.storagePath);
            await this.#storage.delete(temporaryPath);
            await this.#repository.setOperationState(operation.id, "failed_retryable", { errorCode: "version_restore_database_failed" });
          } catch {
            await this.#repository.setOperationState(operation.id, "rollback_failed", { errorCode: "reconciliation_required" });
            throw new ReconciliationRequiredError(error);
          }
          throw error;
        }
      } catch (error) {
        if (await this.#storage.exists(temporaryPath).catch(() => false)) await this.#storage.delete(temporaryPath).catch(() => undefined);
        if (!(error instanceof ReconciliationRequiredError)) {
          await this.#repository.setOperationState(operation.id, "failed_retryable", { errorCode: "version_restore_failed" });
        }
        throw error instanceof ReconciliationRequiredError ? error.original : error;
      }
    });
  }

  #assertRootNameAvailable(parentId: string, name: string, sourceResourceId?: string): void {
    if (parentId !== ROOT_RESOURCE_ID) return;
    const normalized = name.toLocaleLowerCase();
    if (!RESERVED_ROOT_NAMES.has(normalized)) return;
    const ownDefaultName = sourceResourceId === undefined ? undefined : CANONICAL_DEFAULT_NAME_BY_ID.get(sourceResourceId);
    if (ownDefaultName?.toLocaleLowerCase() === normalized) return;
    throw new Error("The requested Saturn root name is reserved");
  }

  async #beginMutation(
    operationType: FileOperation["operationType"],
    rawIdempotencyKey: string,
    resourceId: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<FileOperation> {
    const idempotencyKey = `mutation:${validateIdempotencyKey(rawIdempotencyKey)}`;
    const existing = await this.#repository.getOperation(idempotencyKey);
    if (existing !== undefined) {
      if (existing.operationType !== operationType || existing.payload.sourceResourceId !== resourceId) {
        throw new Error("Idempotency key was already used for another operation");
      }
      if (existing.state === "failed_retryable" && Object.entries(payload).some(([key, value]) => key in existing.payload && existing.payload[key] !== value)) {
        await this.#repository.setOperationState(existing.id, "failed_final", { errorCode: "precondition_failed" });
        throw new Error("precondition_failed");
      }
      if (!["active", "failed_retryable"].includes(existing.state)) {
        throw new Error("Operation is already in progress or requires reconciliation");
      }
      return existing;
    }
    return this.#repository.createOperation({
      id: uuidv7(),
      operationType,
      idempotencyKey,
      resourceId,
      payload: { ...payload, sourceResourceId: resourceId },
    });
  }

  async #completedMutation(
    operationType: FileOperation["operationType"],
    rawIdempotencyKey: string,
    sourceResourceId: string,
  ): Promise<Resource | undefined> {
    const existing = await this.#repository.getOperation(`mutation:${validateIdempotencyKey(rawIdempotencyKey)}`);
    if (existing === undefined) return undefined;
    if (existing.operationType !== operationType || existing.payload.sourceResourceId !== sourceResourceId) {
      throw new Error("Idempotency key was already used for another operation");
    }
    if (existing.state === "failed_final" && (existing.errorCode === "precondition_failed" || existing.errorCode === "conflict")) {
      throw new Error(existing.errorCode);
    }
    return existing.state === "active" && existing.resourceId !== undefined
      ? this.getResource(existing.resourceId)
      : undefined;
  }

  async #withMutationLocks<T>(
    operation: FileOperation,
    keys: readonly string[],
    action: () => Promise<T>,
    expectedParent?: Resource,
    expectedTree?: readonly Resource[],
  ): Promise<T> {
    if (!(await this.#repository.acquireLocks(operation.id, keys, new Date(Date.now() + MUTATION_LOCK_MS)))) {
      await this.#repository.setOperationState(operation.id, "failed_retryable", { errorCode: "resource_locked" });
      throw new Error("Resource is locked by another operation");
    }
    try {
      if (operation.resourceId !== undefined) {
        const current = await this.getResource(operation.resourceId);
        const oldPath = operation.payload.oldPath ?? operation.payload.sourcePath;
        const parent = expectedParent === undefined ? undefined : await this.#repository.getResource(expectedParent.id);
        const sourceChanged = typeof oldPath === "string" && current.storagePath !== oldPath;
        const parentChanged = expectedParent !== undefined && (parent?.type !== "folder"
          || parent.status !== "active" || parent.storagePath !== expectedParent.storagePath);
        const tree = expectedTree === undefined ? undefined : await this.#repository.listTree(current.storagePath);
        const expectedById = new Map(expectedTree?.map((item) => [item.id, item]) ?? []);
        const treeChanged = tree !== undefined && (tree.length !== expectedById.size || tree.some((item) => {
          const expected = expectedById.get(item.id);
          return expected === undefined || item.type !== expected.type || item.status !== expected.status
            || item.storagePath !== expected.storagePath || item.parentId !== expected.parentId || item.name !== expected.name
            || item.currentVersionId !== expected.currentVersionId || item.sha256 !== expected.sha256 || item.sizeBytes !== expected.sizeBytes;
        }));
        if (sourceChanged || parentChanged || treeChanged) {
          await this.#repository.setOperationState(operation.id, "failed_final", { errorCode: "precondition_failed" });
          throw new Error("precondition_failed");
        }
        const destinationPath = operation.payload.newPath ?? operation.payload.targetPath ?? operation.payload.restoredPath;
        if (expectedParent !== undefined && typeof destinationPath === "string") {
          const name = destinationPath.slice(destinationPath.lastIndexOf("/") + 1);
          const sibling = await this.#repository.getChild(expectedParent.id, name);
          if (sibling !== undefined && sibling.id !== current.id) {
            await this.#repository.setOperationState(operation.id, "failed_final", { errorCode: "conflict" });
            throw new Error("conflict");
          }
        }
        if (await this.#repository.hasCommittingTree?.(current.storagePath)) throw new Error("Resource contains an interrupted upload requiring recovery");
      }
      return await action();
    } finally {
      await this.#repository.releaseLocks(operation.id);
    }
  }

  async #recoverInterruptedUpload(upload: UploadSession, lockId: string): Promise<void> {
    let target = upload.overwriteResourceId === undefined
      ? await this.#repository.getChild(upload.parentId, upload.filename)
      : await this.getResource(upload.overwriteResourceId);
    if (target !== undefined && !(await this.#acquireLocksWithin(lockId, [`resource:${target.id}`], UPLOAD_LOCK_MS, 30_000))) throw new Error("Upload recovery target is locked");
    if (target !== undefined) target = await this.getResource(target.id);
    const archive = target?.currentVersionId === undefined ? undefined : joinStoragePath(`_system/versions/${target.id}/${target.currentVersionId}`, target.name);
    const tempExists = await this.#storage.exists(upload.tempPath);
    const targetExists = await this.#storage.exists(upload.targetPath);
    const archiveExists = archive !== undefined && await this.#storage.exists(archive);
    if (archive !== undefined && archiveExists && target !== undefined) {
      const old = await hashStream(await this.#storage.openRead(archive));
      if (old.sha256 !== target.sha256 || old.bytes !== target.sizeBytes) throw new Error("Interrupted overwrite archive does not match the original version");
    }
    if (!tempExists) {
      if (!targetExists || upload.actualSha256 === undefined) throw new Error("Interrupted upload has no verifiable committed object");
      const digest = await hashStream(await this.#storage.openRead(upload.targetPath));
      if (digest.sha256 !== upload.actualSha256 || digest.bytes !== upload.expectedSize) throw new Error("Interrupted upload target changed; manual recovery is required");
      if (target !== undefined && !archiveExists) throw new Error("Interrupted overwrite original archive is missing");
      await this.#storage.rename(upload.targetPath, upload.tempPath);
    } else if (targetExists && archiveExists) {
      throw new Error("Interrupted upload has ambiguous storage state; manual recovery is required");
    }
    if (archive !== undefined && archiveExists) await this.#storage.rename(archive, upload.targetPath);
    else if (target !== undefined && !targetExists) throw new Error("Original overwrite target is missing");
    await this.#repository.setUploadState(upload.id, "failed_retryable", { errorCode: "interrupted_commit_recovered" });
  }

  async #assertNotManagedBackup(resource: Resource): Promise<void> {
    const backupRoot = await this.#repository.getResource(BACKUPS_RESOURCE_ID);
    if (backupRoot !== undefined && (resource.id === backupRoot.id || resource.storagePath.startsWith(`${backupRoot.storagePath}/`))) {
      throw new Error("Managed backup artifacts are immutable; use the backup retention policy");
    }
  }

  async #acquireLocksWithin(operationId: string, keys: readonly string[], lockTtlMs: number, waitMs: number): Promise<boolean> {
    const deadline = Date.now() + waitMs;
    const maximumAttempts = Math.ceil(waitMs / 50) + 1;
    for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
      if (await this.#repository.acquireLocks(operationId, keys, new Date(Date.now() + lockTtlMs))) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(50, remaining)));
    }
    return false;
  }

  async #rollbackPartialChunk(storagePath: string, offset: number): Promise<void> {
    if (!(await this.#storage.exists(storagePath))) return;
    if (offset === 0) await this.#storage.delete(storagePath);
    else await this.#storage.truncate(storagePath, offset);
  }

  async #rollbackRename(operationId: string, from: string, to: string): Promise<void> {
    try {
      await this.#storage.rename(from, to);
      await this.#repository.setOperationState(operationId, "failed_retryable", { errorCode: "database_commit_failed" });
    } catch {
      await this.#repository.setOperationState(operationId, "rollback_failed", { errorCode: "reconciliation_required" });
    }
  }

  async #ensureDirectoryChain(storagePath: string): Promise<void> {
    let current = "";
    for (const segment of storagePath.split("/")) {
      current = current ? `${current}/${segment}` : segment;
      await ensureStorageDirectory(this.#storage, current);
    }
  }

  async #deleteStorageTree(storagePath: string, knownType?: "file" | "directory"): Promise<void> {
    const entryType = knownType ?? (await this.#storage.stat(storagePath)).type;
    if (entryType === "file") {
      await this.#storage.delete(storagePath);
      return;
    }
    for (;;) {
      const page = await this.#storage.list(storagePath, undefined, 500);
      for (let offset = 0; offset < page.entries.length; offset += PURGE_DELETE_CONCURRENCY) {
        const children = page.entries.slice(offset, offset + PURGE_DELETE_CONCURRENCY);
        await this.#runDeletionBatch(children.map((child) => async () => this.#deleteStorageTree(child.path, child.type)));
      }
      if (page.nextCursor === undefined) break;
    }
    await this.#storage.delete(storagePath);
  }

  async #runDeletionBatch(actions: readonly (() => Promise<void>)[]): Promise<void> {
    const results = await Promise.allSettled(actions.map(async (action) => action()));
    const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed !== undefined) throw failed.reason;
  }

  async #cleanupPaths(paths: readonly string[]): Promise<void> {
    for (const storagePath of [...paths].reverse()) {
      await this.#storage.delete(storagePath).catch(() => undefined);
    }
  }

  async #writeAudit(
    action: string,
    correlationId: string,
    resourceId: string | undefined,
    details: Readonly<Record<string, unknown>>,
    actor: { readonly type: string; readonly id: string } = { type: "owner_bootstrap", id: "owner" },
  ): Promise<void> {
    if (this.#audit === undefined) return;
    try {
      await this.#audit.write({
        actorType: actor.type,
        actorId: actor.id,
        action,
        ...(resourceId === undefined ? {} : { resourceId }),
        outcome: "success",
        correlationId,
        details,
      });
    } catch {
      // File/storage correctness takes precedence. Readiness and reconciliation
      // expose a database outage; an audit outage must never invert a committed rename.
    }
  }
}
