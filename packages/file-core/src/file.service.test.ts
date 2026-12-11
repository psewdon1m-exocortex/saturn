import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { LocalStorageAdapter } from "@saturn/storage";
import { FileService } from "./file.service.js";
import { archivedVersionPurgeAfter } from "./retention.js";
import {
  BACKUPS_RESOURCE_ID,
  DROP_POINT_RESOURCE_ID,
  LABORATORY_RESOURCE_ID,
  MASTERMIND_RESOURCE_ID,
  OUTDOOR_CONNECTIONS_RESOURCE_ID,
  REFERENCES_RESOURCE_ID,
  ROOT_RESOURCE_ID,
  SYNC_RESOURCE_ID,
  VOLT_RESOURCE_ID,
  type FileOperation,
  type FileVersion,
  type Resource,
  type SecurityClassification,
  type UploadSession,
  type UploadStatus,
} from "./models.js";
import type {
  AdoptExistingFileRecord,
  CommitUploadRecord,
  CommitOverwriteRecord,
  CommitVersionRestoreRecord,
  CompleteUploadRecordResult,
  CopiedResourceRecord,
  CreateUploadRecord,
  FileRepository,
  UploadLimits,
} from "./repository.js";

class MemoryRepository implements FileRepository {
  readonly resources = new Map<string, Resource>();
  readonly uploads = new Map<string, UploadSession>();
  readonly operations = new Map<string, FileOperation>();
  readonly versions = new Map<string, FileVersion>();
  readonly locks = new Map<string, { operationId: string; expiresAt: Date }>();
  readonly pinnedVersions = new Set<string>();
  trashRetentionDays = 30;
  uploadLimits: UploadLimits | undefined;
  purgeFailuresRemaining = 0;
  purgeCalls = 0;

  constructor() {
    const now = new Date();
    this.resources.set(ROOT_RESOURCE_ID, {
      id: ROOT_RESOURCE_ID,
      type: "folder",
      name: "root",
      storagePath: "",
      sizeBytes: 0,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    for (const [id, name] of [
      [DROP_POINT_RESOURCE_ID, "# drop point"],
      [LABORATORY_RESOURCE_ID, "# laboratory"],
      [BACKUPS_RESOURCE_ID, "# sync inner services"],
      [MASTERMIND_RESOURCE_ID, "# mastermind"],
      [SYNC_RESOURCE_ID, "# sync windows"],
      [VOLT_RESOURCE_ID, "# volt"],
      [REFERENCES_RESOURCE_ID, "# references"],
      [OUTDOOR_CONNECTIONS_RESOURCE_ID, "# sync outdoor connections"],
    ] as const) {
      this.resources.set(id, {
        id,
        parentId: ROOT_RESOURCE_ID,
        type: "folder",
        name,
        storagePath: name,
        sizeBytes: 0,
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  async getResource(id: string) { return this.resources.get(id); }
  async getResourceAtPath(storagePath: string) {
    return [...this.resources.values()].find((item) => item.storagePath === storagePath);
  }
  async getChild(parentId: string, name: string) {
    return [...this.resources.values()].find((item) => item.parentId === parentId && item.name.toLowerCase() === name.toLowerCase() && item.status === "active");
  }
  async listChildren(parentId: string, offset: number, limit: number) {
    return [...this.resources.values()].filter((item) => item.parentId === parentId && item.status === "active").slice(offset, offset + limit);
  }

  async listTrash(offset: number, limit: number) {
    return [...this.resources.values()].filter((item) => item.status === "trashed" && item.trashedFromParentId !== undefined).slice(offset, offset + limit);
  }
  async getTrashRetentionDays() { return this.trashRetentionDays; }
  async getUploadLimits() { return this.uploadLimits; }
  async listTree(storagePath: string) {
    return [...this.resources.values()]
      .filter((item) => item.storagePath === storagePath || item.storagePath.startsWith(`${storagePath}/`))
      .sort((left, right) => left.storagePath.length - right.storagePath.length);
  }
  async createFolder(record: { readonly id: string; readonly parentId: string; readonly name: string; readonly storagePath: string }) {
    const now = new Date();
    const resource: Resource = { ...record, type: "folder", sizeBytes: 0, status: "active", createdAt: now, updatedAt: now };
    this.resources.set(resource.id, resource);
    this.#adjustAncestorSizes(record.parentId, 0);
    return resource;
  }
  async adoptExistingFile(record: AdoptExistingFileRecord) {
    const existing = await this.getResourceAtPath(record.storagePath);
    if (existing !== undefined) return existing;
    const now = new Date();
    const adopted: Resource = {
      id: record.resourceId,
      type: "file",
      parentId: record.parentId,
      name: record.filename,
      storagePath: record.storagePath,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
      currentVersionId: record.versionId,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    this.resources.set(adopted.id, adopted);
    this.versions.set(record.versionId, {
      id: record.versionId,
      resourceId: adopted.id,
      storagePath: record.storagePath,
      sha256: record.sha256,
      sizeBytes: record.sizeBytes,
      mimeType: record.mimeType,
      reason: "initial",
      state: "active",
      createdAt: now,
    });
    this.#adjustAncestorSizes(record.parentId, record.sizeBytes);
    return adopted;
  }
  async removeAdoptedFile(storagePath: string, expectedSha256: string) {
    const selected = await this.getResourceAtPath(storagePath);
    if (selected === undefined) return undefined;
    if (selected.sha256 !== expectedSha256) throw new Error("checksum mismatch");
    if (selected.status === "purged") return undefined;
    this.resources.set(selected.id, { ...selected, status: "purged" });
    for (const [id, version] of this.versions) if (version.resourceId === selected.id) this.versions.set(id, { ...version, state: "expired" });
    if (selected.parentId !== undefined) this.#adjustAncestorSizes(selected.parentId, -selected.sizeBytes);
    return selected;
  }
  async setSecurityClassification(id: string, classification: SecurityClassification) {
    const current = this.resources.get(id);
    if (current === undefined) throw new Error("missing");
    const updated = { ...current, securityClassification: classification, updatedAt: new Date() };
    this.resources.set(id, updated);
    return updated;
  }
  async getUpload(id: string) { return this.uploads.get(id); }
  async retargetUpload(id: string, targetPath: string) {
    const current = this.uploads.get(id);
    if (current === undefined) throw new Error("Upload missing");
    const value = { ...current, targetPath }; this.uploads.set(id, value); return value;
  }
  async getUploadByIdempotencyKey(key: string) {
    return [...this.uploads.values()].find((item) => item.idempotencyKey === key);
  }
  async createUpload(record: CreateUploadRecord) {
    const now = new Date();
    const upload: UploadSession = {
      ...record,
      receivedSize: 0,
      status: "created",
      createdAt: now,
      updatedAt: now,
    };
    this.uploads.set(upload.id, upload);
    return upload;
  }
  async updateUploadProgress(id: string, expectedOffset: number, newOffset: number) {
    const current = this.uploads.get(id);
    if (current === undefined || current.receivedSize !== expectedOffset) throw new Error("Upload offset changed concurrently");
    const upload: UploadSession = { ...current, receivedSize: newOffset, status: "uploading", updatedAt: new Date() };
    this.uploads.set(id, upload);
    return upload;
  }
  readonly cleanupPending = new Set<string>();
  async listAbandonedUploadsForCleanup(limit: number) {
    return [...this.uploads.values()].filter(upload => upload.status === 'abandoned' && this.cleanupPending.has(upload.id)).slice(0, limit);
  }
  async setUploadState(id: string, state: UploadStatus, fields: { readonly actualSha256?: string; readonly errorCode?: string } = {}) {
    const current = this.uploads.get(id);
    if (current === undefined) throw new Error("Upload missing");
    const upload: UploadSession = { ...current, status: state, ...fields, updatedAt: new Date() };
    this.uploads.set(id, upload);
    if (fields.errorCode === 'cleanup_pending') this.cleanupPending.add(id); else this.cleanupPending.delete(id);
    return upload;
  }
  async commitUpload(record: CommitUploadRecord): Promise<CompleteUploadRecordResult> {
    const now = new Date();
    const resource: Resource = {
      id: record.resourceId,
      type: "file",
      parentId: record.parentId,
      name: record.filename,
      storagePath: record.storagePath,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
      currentVersionId: record.versionId,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    const current = this.uploads.get(record.uploadId);
    if (current === undefined) throw new Error("Upload missing");
    const upload: UploadSession = {
      ...current,
      status: "active",
      resourceId: resource.id,
      actualSha256: record.sha256,
      updatedAt: now,
    };
    this.resources.set(resource.id, resource);
    this.uploads.set(upload.id, upload);
    this.#adjustAncestorSizes(record.parentId, record.sizeBytes);
    this.versions.set(record.versionId, {
      id: record.versionId,
      resourceId: resource.id,
      storagePath: record.storagePath,
      sha256: record.sha256,
      sizeBytes: record.sizeBytes,
      mimeType: record.mimeType,
      reason: "initial",
      state: "active",
      createdAt: now,
    });
    return { upload, resource };
  }
  async commitOverwrite(record: CommitOverwriteRecord): Promise<CompleteUploadRecordResult> {
    const current = this.uploads.get(record.uploadId);
    const existing = this.resources.get(record.resourceId);
    const previous = this.versions.get(record.previousVersionId);
    if (current === undefined || existing === undefined || previous === undefined) throw new Error("Overwrite fixture missing");
    const now = new Date();
    const purgeAfter = archivedVersionPurgeAfter(existing.retentionClass ?? "general", now);
    this.versions.set(previous.id, {
      ...previous,
      storagePath: record.previousVersionArchivePath,
      archivedAt: now,
      ...(purgeAfter === undefined ? {} : { purgeAfter }),
    });
    this.versions.set(record.versionId, {
      id: record.versionId,
      resourceId: record.resourceId,
      storagePath: record.storagePath,
      sha256: record.sha256,
      sizeBytes: record.sizeBytes,
      mimeType: record.mimeType,
      reason: "overwrite",
      state: "active",
      createdAt: now,
    });
    const resource: Resource = {
      ...existing,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
      mimeType: record.mimeType,
      currentVersionId: record.versionId,
      updatedAt: now,
    };
    const upload: UploadSession = { ...current, status: "active", resourceId: resource.id, actualSha256: record.sha256, updatedAt: now };
    this.resources.set(resource.id, resource);
    this.uploads.set(upload.id, upload);
    if (existing.parentId !== undefined) this.#adjustAncestorSizes(existing.parentId, record.sizeBytes - existing.sizeBytes);
    return { upload, resource };
  }
  async getVersion(resourceId: string, versionId: string) {
    const item = this.versions.get(versionId);
    return item?.resourceId === resourceId ? item : undefined;
  }
  async listVersions(resourceId: string, offset: number, limit: number) {
    return [...this.versions.values()].filter((item) => item.resourceId === resourceId).reverse().slice(offset, offset + limit);
  }
  async expireVersion(resourceId: string, selected: Pick<FileVersion, "id" | "storagePath" | "sizeBytes" | "sha256">) {
    const version = this.versions.get(selected.id), resource = this.resources.get(resourceId);
    if (version?.resourceId !== resourceId || resource?.currentVersionId === selected.id || this.pinnedVersions.has(selected.id)
      || version.storagePath !== selected.storagePath || version.sha256 !== selected.sha256 || version.sizeBytes !== selected.sizeBytes
      || resource?.retentionClass === "keepass" || resource?.retentionClass === "laboratory_immutable") return false;
    this.versions.set(selected.id, { ...version, state: "expired" });
    return true;
  }
  async getOperation(idempotencyKey: string) {
    return [...this.operations.values()].find((item) => item.idempotencyKey === idempotencyKey);
  }
  async createOperation(record: {
    readonly id: string;
    readonly operationType: FileOperation["operationType"];
    readonly idempotencyKey: string;
    readonly resourceId: string;
    readonly payload: Readonly<Record<string, unknown>>;
  }) {
    const operation: FileOperation = { ...record, state: "created" };
    this.operations.set(operation.id, operation);
    return operation;
  }
  async setOperationState(id: string, state: string, fields: { readonly resourceId?: string; readonly errorCode?: string } = {}) {
    const current = this.operations.get(id);
    if (current === undefined) throw new Error("Operation missing");
    this.operations.set(id, { ...current, state, ...fields });
  }
  async acquireLocks(operationId: string, lockKeys: readonly string[], expiresAt: Date) {
    const now = Date.now();
    for (const [key, lock] of this.locks) if (lock.expiresAt.getTime() <= now) this.locks.delete(key);
    if (lockKeys.some((key) => this.locks.has(key) && this.locks.get(key)?.operationId !== operationId)) return false;
    for (const key of lockKeys) this.locks.set(key, { operationId, expiresAt });
    return true;
  }
  async releaseLocks(operationId: string) {
    for (const [key, lock] of this.locks) if (lock.operationId === operationId) this.locks.delete(key);
  }
  async moveTree(record: {
    readonly operationId: string;
    readonly resourceId: string;
    readonly parentId: string;
    readonly name: string;
    readonly oldPath: string;
    readonly newPath: string;
  }) {
    const original = this.resources.get(record.resourceId);
    if (original === undefined || original.parentId === undefined) throw new Error("Moved resource missing");
    for (const [id, item] of this.resources) {
      if (item.storagePath === record.oldPath || item.storagePath.startsWith(`${record.oldPath}/`)) {
        const suffix = item.storagePath.slice(record.oldPath.length);
        this.resources.set(id, {
          ...item,
          storagePath: `${record.newPath}${suffix}`,
          ...(id === record.resourceId ? { parentId: record.parentId, name: record.name } : {}),
          updatedAt: new Date(),
        });
      }
    }
    if (original.parentId === record.parentId) this.#adjustAncestorSizes(record.parentId, 0);
    else {
      this.#adjustAncestorSizes(original.parentId, -original.sizeBytes);
      this.#adjustAncestorSizes(record.parentId, original.sizeBytes);
    }
    await this.setOperationState(record.operationId, "active");
    const result = this.resources.get(record.resourceId);
    if (result === undefined) throw new Error("Moved resource missing");
    return result;
  }
  async createCopiedTree(record: {
    readonly operationId: string;
    readonly rootResourceId: string;
    readonly resources: readonly CopiedResourceRecord[];
  }) {
    const now = new Date();
    for (const item of record.resources) {
      this.resources.set(item.id, {
        id: item.id,
        type: item.type,
        parentId: item.parentId,
        name: item.name,
        storagePath: item.storagePath,
        ...(item.mimeType === undefined ? {} : { mimeType: item.mimeType }),
        sizeBytes: item.sizeBytes,
        ...(item.sha256 === undefined ? {} : { sha256: item.sha256 }),
        ...(item.versionId === undefined ? {} : { currentVersionId: item.versionId }),
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
    }
    const copiedRoot = record.resources.find((item) => item.id === record.rootResourceId);
    if (copiedRoot === undefined) throw new Error("Copied root metadata missing");
    this.#adjustAncestorSizes(copiedRoot.parentId, copiedRoot.sizeBytes);
    await this.setOperationState(record.operationId, "active", { resourceId: record.rootResourceId });
    const result = this.resources.get(record.rootResourceId);
    if (result === undefined) throw new Error("Copied resource missing");
    return result;
  }
  async trashTree(record: {
    readonly operationId: string;
    readonly resourceId: string;
    readonly oldPath: string;
    readonly trashPath: string;
    readonly purgeAfter: Date;
  }) {
    const original = this.resources.get(record.resourceId);
    if (original === undefined || original.parentId === undefined) throw new Error("Trash resource missing");
    for (const [id, item] of this.resources) {
      if (item.storagePath === record.oldPath || item.storagePath.startsWith(`${record.oldPath}/`)) {
        this.resources.set(id, {
          ...item,
          storagePath: `${record.trashPath}${item.storagePath.slice(record.oldPath.length)}`,
          status: "trashed",
          ...(id === record.resourceId ? {
            trashedFromParentId: original.parentId,
            trashedFromName: original.name,
            purgeAfter: record.purgeAfter,
          } : {}),
          updatedAt: new Date(),
        });
        if (item.currentVersionId !== undefined) {
          const version = this.versions.get(item.currentVersionId);
          if (version !== undefined) this.versions.set(version.id, {
            ...version,
            storagePath: `${record.trashPath}${item.storagePath.slice(record.oldPath.length)}`,
          });
        }
      }
    }
    this.#adjustAncestorSizes(original.parentId, -original.sizeBytes);
    await this.setOperationState(record.operationId, "active");
    const result = this.resources.get(record.resourceId);
    if (result === undefined) throw new Error("Trashed resource missing");
    return result;
  }
  async restoreTree(record: {
    readonly operationId: string;
    readonly resourceId: string;
    readonly oldPath: string;
    readonly restoredPath: string;
    readonly parentId: string;
    readonly name: string;
  }) {
    const original = this.resources.get(record.resourceId);
    if (original === undefined) throw new Error("Restore fixture missing");
    for (const [id, item] of this.resources) {
      if (item.storagePath === record.oldPath || item.storagePath.startsWith(`${record.oldPath}/`)) {
        this.resources.set(id, {
          ...item,
          storagePath: `${record.restoredPath}${item.storagePath.slice(record.oldPath.length)}`,
          status: "active",
          ...(id === record.resourceId ? { parentId: record.parentId, name: record.name } : {}),
          updatedAt: new Date(),
        });
      }
    }
    const restored = this.resources.get(record.resourceId);
    if (restored === undefined) throw new Error("Restore fixture missing");
    const clean: Resource = { ...restored };
    delete (clean as { trashedFromParentId?: string }).trashedFromParentId;
    delete (clean as { trashedFromName?: string }).trashedFromName;
    delete (clean as { purgeAfter?: Date }).purgeAfter;
    this.resources.set(clean.id, clean);
    this.#adjustAncestorSizes(record.parentId, original.sizeBytes);
    await this.setOperationState(record.operationId, "active");
    return clean;
  }
  async purgeTrashTree(record: { readonly operationId: string; readonly resourceId: string }) {
    this.purgeCalls += 1;
    if (this.purgeFailuresRemaining > 0) {
      this.purgeFailuresRemaining -= 1;
      throw new Error("Simulated purge database failure");
    }
    const existing = this.resources.get(record.resourceId);
    if (existing === undefined || existing.status !== "trashed" || existing.trashedFromParentId === undefined) {
      throw new Error("Trash resource fixture missing");
    }
    const tree = [...this.resources.values()].filter((item) => item.storagePath === existing.storagePath || item.storagePath.startsWith(`${existing.storagePath}/`));
    const resourceIds = new Set(tree.map((item) => item.id));
    for (const [id, version] of this.versions) {
      if (resourceIds.has(version.resourceId)) this.versions.set(id, { ...version, state: "expired" });
    }
    for (const item of tree) {
      const purged: Resource = { ...item, status: "purged", updatedAt: new Date() };
      delete (purged as { purgeAfter?: Date }).purgeAfter;
      this.resources.set(purged.id, purged);
    }
    await this.setOperationState(record.operationId, "active", { resourceId: record.resourceId });
    const purgedRoot = this.resources.get(record.resourceId);
    if (purgedRoot === undefined) throw new Error("Purged trash resource fixture missing");
    return purgedRoot;
  }
  async commitVersionRestore(record: CommitVersionRestoreRecord) {
    const existing = this.resources.get(record.resourceId);
    const previous = this.versions.get(record.previousVersionId);
    if (existing === undefined || previous === undefined) throw new Error("Version restore fixture missing");
    const now = new Date();
    const purgeAfter = archivedVersionPurgeAfter(existing.retentionClass ?? "general", now);
    this.versions.set(previous.id, {
      ...previous,
      storagePath: record.previousVersionArchivePath,
      archivedAt: now,
      ...(purgeAfter === undefined ? {} : { purgeAfter }),
    });
    this.versions.set(record.newVersionId, {
      id: record.newVersionId,
      resourceId: record.resourceId,
      storagePath: record.storagePath,
      sha256: record.sha256,
      sizeBytes: record.sizeBytes,
      mimeType: record.mimeType,
      reason: "manual",
      state: "active",
      createdAt: now,
    });
    const restored: Resource = {
      ...existing,
      sha256: record.sha256,
      sizeBytes: record.sizeBytes,
      mimeType: record.mimeType,
      currentVersionId: record.newVersionId,
      updatedAt: now,
    };
    this.resources.set(restored.id, restored);
    if (existing.parentId !== undefined) this.#adjustAncestorSizes(existing.parentId, record.sizeBytes - existing.sizeBytes);
    await this.setOperationState(record.operationId, "active");
    return restored;
  }

  #adjustAncestorSizes(folderId: string, deltaBytes: number) {
    let current = this.resources.get(folderId);
    while (current !== undefined && current.type === "folder" && current.status === "active") {
      const updated = { ...current, sizeBytes: current.sizeBytes + deltaBytes, updatedAt: new Date() };
      this.resources.set(updated.id, updated);
      current = updated.parentId === undefined ? undefined : this.resources.get(updated.parentId);
    }
  }
}

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe("FileService upload state machine", () => {
  it.each(["overwrite", "membership"] as const)("refuses a copy after source %s changed before locking", async (change) => {
    await safetyFixture(async (service, repository) => {
      const source = await service.createFolder(SYNC_RESOURCE_ID, "source");
      const target = await service.createFolder(SYNC_RESOURCE_ID, "destination");
      const publish = async (name: string, bytes: Buffer, key: string) => {
        const upload = await service.createUpload({
          parentId: source.id, filename: name, expectedSize: bytes.length,
          expectedSha256: createHash("sha256").update(bytes).digest("hex"), idempotencyKey: key,
        });
        if (bytes.length > 0) await service.appendUpload(upload.id, 0, bytes.length, Readable.from(bytes));
        return (await service.completeUpload(upload.id)).resource;
      };
      const oldBytes = Buffer.from("old source content");
      const newBytes = Buffer.from("new source content");
      const leaf = await publish("payload.bin", oldBytes, `snapshot-${change}-original`);
      const input = { parentId: target.id, name: "copy", idempotencyKey: `snapshot-${change}` };
      let reached!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => { reached = resolve; });
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      const acquire = repository.acquireLocks.bind(repository);
      const spy = vi.spyOn(repository, "acquireLocks").mockImplementation(async (id, keys, expiresAt) => {
        if (keys.includes(`resource:${source.id}`) && keys.includes(`resource:${target.id}`)) {
          reached();
          await barrier;
        }
        return acquire(id, keys, expiresAt);
      });
      const pending = service.copyResource(source.id, input).then(() => undefined, (error: unknown) => error);
      try {
        await Promise.race([entered, pending.then(() => { throw new Error("Copy finished before its lock barrier"); })]);
        if (change === "overwrite") await publish("payload.bin", newBytes, "snapshot-overwrite-new");
        else await publish("empty.bin", Buffer.alloc(0), "snapshot-new-empty-file");
      } finally {
        release();
        spy.mockRestore();
        await pending;
      }
      expect(await pending).toMatchObject({ message: "precondition_failed" });
      await expect(service.copyResource(source.id, input)).rejects.toThrow("precondition_failed");
      expect(await repository.getChild(target.id, input.name)).toBeUndefined();
      const copied = await service.copyResource(source.id, { ...input, idempotencyKey: `${input.idempotencyKey}-fresh` });
      const copiedLeaf = await repository.getChild(copied.id, "payload.bin");
      expect(copiedLeaf).toBeDefined();
      if (copiedLeaf === undefined) throw new Error("Copied leaf is missing");
      const expectedBytes = change === "overwrite" ? newBytes : oldBytes;
      expect(await collect((await service.openDownload(copiedLeaf.id)).stream)).toEqual(expectedBytes);
      expect(copiedLeaf.sha256).toBe(createHash("sha256").update(expectedBytes).digest("hex"));
      expect(await collect((await service.openDownload(leaf.id)).stream)).toEqual(expectedBytes);
      if (change === "membership") expect(await repository.getChild(copied.id, "empty.bin")).toMatchObject({ sizeBytes: 0 });
      expect(repository.locks.size).toBe(0);
    });
  });

  it.each(["move", "copy"] as const)("preserves a competing file published while %s waits for its locks", async (operation) => {
    await safetyFixture(async (service, repository) => {
      const sourceParent = await service.createFolder(SYNC_RESOURCE_ID, "source");
      const target = await service.createFolder(SYNC_RESOURCE_ID, "destination");
      const publish = async (parentId: string, name: string, bytes: Buffer, key: string) => {
        const upload = await service.createUpload({
          parentId, filename: name, expectedSize: bytes.length,
          expectedSha256: createHash("sha256").update(bytes).digest("hex"), idempotencyKey: key,
        });
        await service.appendUpload(upload.id, 0, bytes.length, Readable.from(bytes));
        return (await service.completeUpload(upload.id)).resource;
      };
      const bytes = Buffer.from("selected source bytes");
      const protectedBytes = Buffer.from("independent competing publication");
      const source = await publish(sourceParent.id, "source.bin", bytes, `collision-${operation}-source`);
      const input = { parentId: target.id, name: "chosen.bin", idempotencyKey: `collision-${operation}` };
      const mutate = () => operation === "move"
        ? service.moveResource(source.id, input)
        : service.copyResource(source.id, input);
      let reached!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => { reached = resolve; });
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      const acquire = repository.acquireLocks.bind(repository);
      const spy = vi.spyOn(repository, "acquireLocks").mockImplementation(async (id, keys, expiresAt) => {
        if (keys.includes(`resource:${source.id}`) && keys.includes(`resource:${target.id}`)) {
          reached();
          await barrier;
        }
        return acquire(id, keys, expiresAt);
      });
      const pending = mutate().then(() => undefined, (error: unknown) => error);
      let competitor: Resource;
      try {
        await Promise.race([entered, pending.then(() => { throw new Error("Mutation finished before its lock barrier"); })]);
        competitor = await publish(target.id, input.name, protectedBytes, `collision-${operation}-competitor`);
      } finally {
        release();
        spy.mockRestore();
        await pending;
      }
      expect(await pending).toMatchObject({ message: "conflict" });
      expect(await repository.getOperation(`mutation:${input.idempotencyKey}`)).toMatchObject({ state: "failed_final", errorCode: "conflict" });
      await expect(mutate()).rejects.toThrow("conflict");
      expect(await collect((await service.openDownload(source.id)).stream)).toEqual(bytes);
      expect(await collect((await service.openDownload(competitor.id)).stream)).toEqual(protectedBytes);
      expect((await service.getResource(competitor.id)).currentVersionId).toBe(competitor.currentVersionId);
      expect(repository.locks.size).toBe(0);
    });
  });

  it.each(["move", "copy"] as const)("refuses %s when its destination moved before lock acquisition", async (operation) => {
    await safetyFixture(async (service, repository, storage) => {
      const sourceParent = await service.createFolder(SYNC_RESOURCE_ID, "source");
      const target = await service.createFolder(SYNC_RESOURCE_ID, "destination");
      const newParent = await service.createFolder(SYNC_RESOURCE_ID, "new-parent");
      const bytes = Buffer.from("original file for destination race");
      const digest = createHash("sha256").update(bytes).digest("hex");
      const upload = await service.createUpload({
        parentId: sourceParent.id,
        filename: "original.txt",
        expectedSize: bytes.length,
        expectedSha256: digest,
        idempotencyKey: `destination-race-${operation}-upload`,
      });
      await service.appendUpload(upload.id, 0, bytes.length, Readable.from(bytes));
      const source = (await service.completeUpload(upload.id)).resource;
      const input = { parentId: target.id, name: "chosen.txt", idempotencyKey: `destination-race-${operation}` };
      const mutate = () => operation === "move"
        ? service.moveResource(source.id, input)
        : service.copyResource(source.id, input);
      let reached!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => { reached = resolve; });
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      const acquire = repository.acquireLocks.bind(repository);
      const spy = vi.spyOn(repository, "acquireLocks").mockImplementation(async (id, keys, expiresAt) => {
        if (keys.includes(`resource:${source.id}`) && keys.includes(`resource:${target.id}`)) {
          reached();
          await barrier;
        }
        return acquire(id, keys, expiresAt);
      });
      const pending = mutate().then(
        (resource) => ({ resource, error: undefined }),
        (error: unknown) => ({ resource: undefined, error }),
      );
      try {
        await Promise.race([entered, pending.then(() => { throw new Error("Mutation finished before its lock barrier"); })]);
        await service.moveResource(target.id, {
          parentId: newParent.id,
          name: "relocated",
          idempotencyKey: `destination-race-${operation}-relocate`,
        });
      } finally {
        release();
        spy.mockRestore();
        await pending;
      }
      const result = await pending;
      expect(result.error).toBeInstanceOf(Error);
      expect((result.error as Error).message).toBe("precondition_failed");
      expect(result.resource).toBeUndefined();
      expect(await repository.getOperation(`mutation:${input.idempotencyKey}`)).toMatchObject({
        state: "failed_final",
        errorCode: "precondition_failed",
      });
      await expect(mutate()).rejects.toThrow("precondition_failed");
      expect((await service.getResource(source.id)).storagePath).toBe(source.storagePath);
      expect((await service.getResource(source.id)).currentVersionId).toBe(source.currentVersionId);
      expect(await collect((await service.openDownload(source.id)).stream)).toEqual(bytes);
      expect(await storage.exists(target.storagePath)).toBe(false);
      expect(await repository.getChild(target.id, input.name)).toBeUndefined();
      expect(repository.locks.size).toBe(0);
      input.idempotencyKey += "-fresh";
      const retried = await mutate();
      const parent = await service.getResource(target.id);
      expect(retried.storagePath).toBe(`${parent.storagePath}/${input.name}`);
      expect(await collect((await service.openDownload(retried.id)).stream)).toEqual(bytes);
      expect(await storage.exists(target.storagePath)).toBe(false);
      expect(repository.locks.size).toBe(0);
    });
  });

  async function safetyFixture(action: (service: FileService, repository: MemoryRepository, storage: LocalStorageAdapter) => Promise<void>) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "saturn-transfer-safety-"));
    const storage = new LocalStorageAdapter(root), repository = new MemoryRepository(), service = new FileService(repository, storage);
    try { await storage.initialize(); await service.initializeStorage(); await action(service, repository, storage); }
    finally { await storage.close(); await fs.rm(root, { recursive: true, force: true }); }
  }
  async function pending(service: FileService, filename: string, value: string, fields: Partial<Parameters<FileService['createUpload']>[0]> = {}) {
    const upload = await service.createUpload({ parentId: SYNC_RESOURCE_ID, filename, expectedSize: Buffer.byteLength(value), expectedSha256: createHash('sha256').update(value).digest('hex'), idempotencyKey: `safety-${filename}-${value}`, ...fields });
    await service.appendUpload(upload.id, 0, Buffer.byteLength(value), Readable.from([value])); return upload;
  }

  it("completes another file in the same folder while the first upload is still being hashed", async () => safetyFixture(async (service, _repository, storage) => {
    const slow = await pending(service, 'slow.txt', 'valuable-first');
    const fast = await pending(service, 'fast.txt', 'valuable-second');
    let release: () => void = () => undefined, entered: () => void = () => undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const open = storage.openRead.bind(storage);
    vi.spyOn(storage, 'openRead').mockImplementation(async (file, options) => {
      if (file === slow.tempPath && options === undefined) { entered(); await held; }
      return open(file, options);
    });
    const first = service.completeUpload(slow.id);
    let second: ReturnType<FileService['completeUpload']> | undefined;
    try {
      await started;
      second = service.completeUpload(fast.id);
      await Promise.race([second, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('Unrelated upload waited for the first file hash')), 500))]);
      expect((await service.getUpload(fast.id)).status).toBe('active');
    } finally { release(); await Promise.allSettled([first, ...(second === undefined ? [] : [second])]); }
    expect((await service.getUpload(slow.id)).status).toBe('active');
  }));

  it("rechecks the parent after verification when its folder moves during hashing", async () => safetyFixture(async (service, _repository, storage) => {
    const folder = await service.createFolder(SYNC_RESOURCE_ID, 'before-hash');
    const upload = await pending(service, 'moved-during-hash.txt', 'valuable', { parentId: folder.id });
    let release: () => void = () => undefined, entered: () => void = () => undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const open = storage.openRead.bind(storage);
    vi.spyOn(storage, 'openRead').mockImplementation(async (file, options) => {
      if (file === upload.tempPath && options === undefined) { entered(); await held; }
      return open(file, options);
    });
    const completed = service.completeUpload(upload.id);
    try {
      await started;
      await service.moveResource(folder.id, { parentId: SYNC_RESOURCE_ID, name: 'after-hash', idempotencyKey: 'safety-move-during-hash' });
    } finally { release(); await completed; }
    const result = await completed;
    expect(result.resource.storagePath).toBe('# sync windows/after-hash/moved-during-hash.txt');
    expect((await collect(await storage.openRead(result.resource.storagePath))).toString()).toBe('valuable');
    expect(await storage.exists('# sync windows/before-hash/moved-during-hash.txt')).toBe(false);
  }));

  it("records cancellation during a storage outage and removes only temporary bytes after recovery", async () => safetyFixture(async (service, repository, storage) => {
    const original = await service.completeUpload((await pending(service, 'cancel-overwrite.txt', 'original')).id);
    const upload = await pending(service, 'cancel-overwrite.txt', 'replacement', { overwriteResourceId: original.resource.id });
    vi.spyOn(storage, 'delete').mockRejectedValueOnce(new Error('Storage disconnected'));
    expect((await service.abandonUpload(upload.id)).status).toBe('abandoned');
    expect(repository.cleanupPending.has(upload.id)).toBe(true);
    await expect(service.appendUpload(upload.id, 0, 1, Readable.from('x'))).rejects.toThrow('current state');
    expect(await storage.exists(upload.tempPath)).toBe(true);
    await service.cleanupAbandonedUploads();
    expect(repository.cleanupPending.size).toBe(0);
    expect(await storage.exists(upload.tempPath)).toBe(false);
    expect((await collect(await storage.openRead(original.resource.storagePath))).toString()).toBe('original');
  }));

  it("rolls back a storage-full chunk and accepts an exact retry without publishing partial bytes", async () => safetyFixture(async (service, _repository, storage) => {
    const payload = Buffer.from("valuable-after-capacity-recovers");
    const upload = await service.createUpload({
      parentId: SYNC_RESOURCE_ID,
      filename: "storage-full.bin",
      expectedSize: payload.length,
      expectedSha256: createHash("sha256").update(payload).digest("hex"),
      idempotencyKey: "storage-full-retry",
    });
    vi.spyOn(storage, "write").mockRejectedValueOnce(Object.assign(new Error("No space left on device"), { code: "ENOSPC" }));

    await expect(service.appendUpload(upload.id, 0, payload.length, Readable.from(payload))).rejects.toMatchObject({ code: "ENOSPC" });
    expect(await service.getUpload(upload.id)).toMatchObject({ status: "failed_retryable", receivedSize: 0, errorCode: "chunk_write_failed" });
    expect(await storage.exists(upload.tempPath)).toBe(false);
    expect((await service.listChildren(SYNC_RESOURCE_ID)).some(item => item.name === "storage-full.bin")).toBe(false);

    await expect(service.appendUpload(upload.id, 0, payload.length, Readable.from(payload))).resolves.toMatchObject({ receivedSize: payload.length });
    const completed = await service.completeUpload(upload.id);
    expect((await collect(await storage.openRead(completed.resource.storagePath))).equals(payload)).toBe(true);
  }));

  it("does not revive an abandoned or committed upload when a late PATCH arrives", async () => safetyFixture(async (service, _repository, storage) => {
    const cancelled = await service.createUpload({ parentId: SYNC_RESOURCE_ID, filename: "cancelled.bin", expectedSize: 6, idempotencyKey: "late-cancelled-patch" });
    await service.abandonUpload(cancelled.id);
    await expect(service.appendUpload(cancelled.id, 0, 6, Readable.from(["saturn"]))).rejects.toThrow("current state");
    expect((await service.getUpload(cancelled.id)).status).toBe("abandoned");
    expect(await storage.exists(cancelled.tempPath)).toBe(false);
    const committed = await pending(service, "committed.bin", "saturn");
    await service.completeUpload(committed.id);
    await expect(service.appendUpload(committed.id, 0, 6, Readable.from(["saturn"]))).rejects.toThrow("current state");
    expect((await service.getUpload(committed.id)).status).toBe("active");
    const resourceId = (await service.getUpload(committed.id)).resourceId;
    if (resourceId === undefined) throw new Error("Committed resource missing");
    expect((await service.getResource(resourceId)).sha256).toBe(committed.expectedSha256);
  }));

  it("preserves temporary bytes and rejects commit when the parent is trashed during hashing", async () => safetyFixture(async (service, _repository, storage) => {
    const folder = await service.createFolder(SYNC_RESOURCE_ID, 'trashed-during-hash');
    const upload = await pending(service, 'valuable.txt', 'valuable', { parentId: folder.id });
    let release: () => void = () => undefined, entered: () => void = () => undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const open = storage.openRead.bind(storage);
    vi.spyOn(storage, 'openRead').mockImplementation(async (file, options) => {
      if (file === upload.tempPath && options === undefined) { entered(); await held; }
      return open(file, options);
    });
    const completed = service.completeUpload(upload.id);
    const rejected = expect(completed).rejects.toThrow('Upload parent is not active');
    try {
      await started;
      await service.trashResource(folder.id, { idempotencyKey: 'safety-trash-during-hash' });
    } finally { release(); await rejected; }
    expect((await service.getUpload(upload.id)).status).toBe('failed_retryable');
    expect((await collect(await storage.openRead(upload.tempPath))).toString()).toBe('valuable');
    expect(await storage.exists(upload.targetPath)).toBe(false);
  }));

  it("recovers a process interruption after the final rename", async () => safetyFixture(async (service, repository, storage) => {
    const upload = await pending(service, 'interrupted.txt', 'valuable');
    await repository.setUploadState(upload.id, 'committing', upload.expectedSha256 === undefined ? {} : { actualSha256: upload.expectedSha256 });
    await storage.rename(upload.tempPath, upload.targetPath);
    const completed = await service.completeUpload(upload.id);
    expect(completed.upload.status).toBe('active');
    expect(Buffer.concat(await (await storage.openRead(completed.resource.storagePath)).toArray()).toString()).toBe('valuable');
  }));

  it("recovers an interrupted overwrite while preserving its original version", async () => safetyFixture(async (service, repository, storage) => {
    const original = (await service.completeUpload((await pending(service, 'overwrite.txt', 'original')).id)).resource;
    if (original.currentVersionId === undefined) throw new Error('Version missing');
    const upload = await pending(service, 'overwrite.txt', 'replacement', { overwriteResourceId: original.id, expectedVersionId: original.currentVersionId });
    const archive = `_system/versions/${original.id}/${original.currentVersionId}/overwrite.txt`;
    await repository.setUploadState(upload.id, 'committing', upload.expectedSha256 === undefined ? {} : { actualSha256: upload.expectedSha256 });
    await storage.rename(upload.targetPath, archive); await storage.rename(upload.tempPath, upload.targetPath);
    const completed = await service.completeUpload(upload.id);
    expect(completed.resource.sha256).toBe(upload.expectedSha256);
    expect(Buffer.concat(await (await storage.openRead(archive)).toArray()).toString()).toBe('original');
    expect(await service.listVersions(original.id)).toHaveLength(2);
  }));

  it.each([false, true])("preserves an overwrite for recovery when rollback fails (rename applied: %s)", async (renameApplied) => safetyFixture(async (service, _repository, storage) => {
    const original = (await service.completeUpload((await pending(service, 'rollback-outage.txt', 'original')).id)).resource;
    if (original.currentVersionId === undefined) throw new Error('Version missing');
    const upload = await pending(service, 'rollback-outage.txt', 'replacement', { overwriteResourceId: original.id, expectedVersionId: original.currentVersionId });
    const archive = `_system/versions/${original.id}/${original.currentVersionId}/rollback-outage.txt`;
    const rename = storage.rename.bind(storage);
    const fault = vi.spyOn(storage, 'rename').mockImplementation(async (source, destination) => {
      if (source === upload.tempPath && destination === upload.targetPath) {
        if (renameApplied) await rename(source, destination);
        throw new Error('commit rename response lost');
      }
      if (source === archive && destination === upload.targetPath) throw new Error('rollback storage unavailable');
      await rename(source, destination);
    });
    await expect(service.completeUpload(upload.id)).rejects.toThrow('commit rename response lost');
    expect(await service.getUpload(upload.id)).toMatchObject({ status: 'committing', actualSha256: upload.expectedSha256 });
    await expect(service.abandonUpload(upload.id)).rejects.toThrow('recovering');
    expect((await collect(await storage.openRead(archive))).toString()).toBe('original');
    expect((await collect(await storage.openRead(upload.tempPath))).toString()).toBe('replacement');
    fault.mockRestore();
    const completed = await service.completeUpload(upload.id);
    expect(completed.upload.id).toBe(upload.id);
    expect(completed.upload.status).toBe('active');
    expect(completed.resource.id).toBe(original.id);
    expect((await collect(await storage.openRead(upload.targetPath))).toString()).toBe('replacement');
    expect((await collect(await storage.openRead(archive))).toString()).toBe('original');
    expect(await service.listVersions(original.id)).toHaveLength(2);
  }));

  it("keeps committed bytes when the database acknowledgement is lost", async () => safetyFixture(async (service, repository, storage) => {
    const upload = await pending(service, 'acknowledged.txt', 'valuable');
    const commit = repository.commitUpload.bind(repository);
    vi.spyOn(repository, 'commitUpload').mockImplementationOnce(async record => { await commit(record); throw new Error('response lost'); });
    const completed = await service.completeUpload(upload.id);
    expect(completed.upload.status).toBe('active'); expect(await storage.exists(completed.resource.storagePath)).toBe(true);
    expect(await storage.exists(upload.tempPath)).toBe(false);
  }));

  it("uses the current parent path when a folder moved before upload completion", async () => safetyFixture(async (service, _repository, storage) => {
    const folder = await service.createFolder(SYNC_RESOURCE_ID, 'before');
    const upload = await pending(service, 'moved.txt', 'valuable', { parentId: folder.id });
    await service.moveResource(folder.id, { parentId: SYNC_RESOURCE_ID, name: 'after', idempotencyKey: 'safety-parent-move' });
    const completed = await service.completeUpload(upload.id);
    expect(completed.resource.storagePath).toBe('# sync windows/after/moved.txt'); expect(await storage.exists('# sync windows/before/moved.txt')).toBe(false);
  }));

  it("allows only one concurrent overwrite with the same expected version", async () => safetyFixture(async (service) => {
    const original = (await service.completeUpload((await pending(service, 'conditional.txt', 'original')).id)).resource;
    if (original.currentVersionId === undefined) throw new Error('Version missing');
    const first = await pending(service, 'conditional.txt', 'first', { expectedVersionId: original.currentVersionId });
    const second = await pending(service, 'conditional.txt', 'second', { expectedVersionId: original.currentVersionId });
    const result = await Promise.allSettled([service.completeUpload(first.id), service.completeUpload(second.id)]);
    expect(result.filter(value => value.status === 'fulfilled')).toHaveLength(1);
    const failure = result.find(value => value.status === 'rejected');
    expect(failure?.status === 'rejected' ? failure.reason : undefined).toBeInstanceOf(Error);
    expect(await service.listVersions(original.id)).toHaveLength(2);
  }));
  it("keeps only ten downloadable versions and physically removes older archives", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "saturn-pluto-retention-"));
    const storage = new LocalStorageAdapter(root), repository = new MemoryRepository(), service = new FileService(repository, storage);
    try {
      await storage.initialize(); await service.initializeStorage();
      let resource: Resource | undefined;
      for (let index = 0; index < 13; index++) {
        const body = Buffer.from(`revision ${String(index)}`);
        const upload = await service.createUpload({ parentId: BACKUPS_RESOURCE_ID, filename: "config.json", expectedSize: body.length,
          idempotencyKey: `pluto-copy-${String(index)}`, ...(resource === undefined ? {} : { overwriteResourceId: resource.id }) });
        await service.appendUpload(upload.id, 0, body.length, Readable.from(body));
        resource = (await service.completeUpload(upload.id)).resource;
        await service.limitVersions(resource.id, 10);
      }
      if (resource === undefined) throw new Error("No resource was uploaded");
      const resourceId = resource.id;
      const versions = await service.listVersions(resourceId);
      expect(versions.filter(version => version.state === "active")).toHaveLength(10);
      expect(versions.filter(version => version.state === "expired")).toHaveLength(3);
      for (const version of versions.filter(version => version.state === "expired")) {
        expect(await storage.exists(version.storagePath)).toBe(false);
        await expect(service.openVersionDownload(resourceId, version.id)).rejects.toThrow();
      }
      const current = await service.openDownload(resourceId);
      expect((await collect(current.stream)).toString()).toBe("revision 12");
      const oldestRetained = versions.filter(version => version.state === "active").at(-1);
      if (oldestRetained === undefined) throw new Error("Retained version is missing");
      const old = await service.openVersionDownload(resourceId, oldestRetained.id);
      expect((await collect(old.stream)).toString()).toBe("revision 3");
      expect(repository.locks.size).toBe(0);
      await expect(service.limitVersions(resourceId, 0)).rejects.toThrow("Version limit is invalid");
    } finally { await storage.close(); await fs.rm(root, { recursive: true, force: true }); }
  });
  it("retains an old public pin outside the newest ten versions until it is released", async () => safetyFixture(async (service, repository, storage) => {
    let resource: Resource | undefined, pinnedId: string | undefined;
    for (let index = 0; index < 13; index++) {
      resource = (await service.completeUpload((await pending(service, "pinned-history.txt", `generation ${String(index)}`,
        { idempotencyKey: `retention-pin-${String(index)}`, ...(resource === undefined ? {} : { overwriteResourceId: resource.id }) })).id)).resource;
      if (index === 0) pinnedId = resource.currentVersionId;
    }
    if (resource === undefined || pinnedId === undefined) throw new Error("History fixture missing");
    repository.pinnedVersions.add(pinnedId);
    await service.limitVersions(resource.id, 10);
    const retained = await service.listVersions(resource.id);
    expect(retained.filter(v => v.state === "active")).toHaveLength(11);
    expect(await collect((await service.openVersionDownload(resource.id, pinnedId)).stream)).toEqual(Buffer.from("generation 0"));
    expect(await collect((await service.openDownload(resource.id)).stream)).toEqual(Buffer.from("generation 12"));
    await service.limitVersions(resource.id, 10);
    expect(await service.listVersions(resource.id)).toEqual(retained);
    repository.pinnedVersions.delete(pinnedId);
    await service.limitVersions(resource.id, 10);
    expect((await service.listVersions(resource.id)).filter(v => v.state === "active")).toHaveLength(10);
    expect(await storage.exists((await service.getVersion(resource.id, pinnedId)).storagePath)).toBe(false);
    for (const version of retained.filter(v => v.state === "active" && v.id !== pinnedId)) {
      expect(createHash("sha256").update(await collect((await service.openVersionDownload(resource.id, version.id)).stream)).digest("hex")).toBe(version.sha256);
    }
    expect(repository.locks.size).toBe(0);
  }));

  it("commits expiry before physical deletion and resumes the same archive after a storage failure", async () => safetyFixture(async (service, repository, storage) => {
    const first = (await service.completeUpload((await pending(service, "cleanup-history.txt", "original")).id)).resource;
    if (first.currentVersionId === undefined) throw new Error("Version missing");
    await service.completeUpload((await pending(service, first.name, "replacement", { overwriteResourceId: first.id })).id);
    const original = await service.getVersion(first.id, first.currentVersionId);
    const remove = storage.delete.bind(storage);
    const deletion = vi.spyOn(storage, "delete").mockImplementationOnce(async selected => {
      expect(selected).toBe(original.storagePath);
      expect((await repository.getVersion(first.id, original.id))?.state).toBe("expired");
      throw new Error("Storage temporarily unavailable");
    });
    await expect(service.limitVersions(first.id, 1)).rejects.toThrow("Storage temporarily unavailable");
    expect(await storage.exists(original.storagePath)).toBe(true);
    expect(repository.locks.size).toBe(0);
    deletion.mockImplementation(remove);
    await new FileService(repository, storage).limitVersions(first.id, 1);
    expect(await storage.exists(original.storagePath)).toBe(false);
    expect((await service.listVersions(first.id)).filter(v => v.state === "active")).toHaveLength(1);
    expect(await collect((await service.openDownload(first.id)).stream)).toEqual(Buffer.from("replacement"));
    expect(repository.locks.size).toBe(0);
  }));

  it.each(["keepass", "laboratory_immutable"] as const)("does not automatically expire %s history", async retentionClass => safetyFixture(async (service, repository, storage) => {
    const first = (await service.completeUpload((await pending(service, "immutable-history.txt", "protected original", { idempotencyKey: "retention-immutable-original" })).id)).resource;
    const latest = (await service.completeUpload((await pending(service, first.name, "current", { overwriteResourceId: first.id })).id)).resource;
    repository.resources.set(first.id, { ...latest, retentionClass });
    const before = await service.listVersions(first.id);
    await service.limitVersions(first.id, 1);
    expect(await service.listVersions(first.id)).toEqual(before);
    for (const version of before) expect(await storage.exists(version.storagePath)).toBe(true);
    expect(repository.locks.size).toBe(0);
  }));

  it("pins a download version while an overwrite changes both bytes and length", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "saturn-read-overwrite-"));
    const storage = new LocalStorageAdapter(root);
    const repository = new MemoryRepository();
    const service = new FileService(repository, storage);
    try {
      await storage.initialize(); await service.initializeStorage();
      const upload = async (body: string, key: string, overwriteResourceId?: string) => {
        const value = await service.createUpload({ parentId: SYNC_RESOURCE_ID, filename: "changing.txt", expectedSize: Buffer.byteLength(body), idempotencyKey: key, ...(overwriteResourceId === undefined ? {} : { overwriteResourceId }) });
        await service.appendUpload(value.id, 0, Buffer.byteLength(body), Readable.from(body));
        return value;
      };
      const original = (await service.completeUpload((await upload("watcher-run", "read-old")).id)).resource;
      const replacement = await upload("timer-run", "read-new", original.id);
      let releaseOpen!: () => void;
      let reachedOpen!: () => void;
      const barrier = new Promise<void>((resolve) => { releaseOpen = resolve; });
      const reached = new Promise<void>((resolve) => { reachedOpen = resolve; });
      const realOpen = storage.openRead.bind(storage);
      const spy = vi.spyOn(storage, "openRead").mockImplementation(async (file, options) => {
        if (file === original.storagePath) { reachedOpen(); await barrier; }
        return realOpen(file, options);
      });
      const reading = service.openDownload(original.id);
      await reached;
      const replacing = service.completeUpload(replacement.id);
      releaseOpen();
      const opened = await reading;
      await replacing;
      expect(opened.resource.sizeBytes).toBe(11);
      expect((await collect(opened.stream)).toString()).toBe("watcher-run");
      spy.mockRestore();
      const latest = await service.openDownload(original.id, (resource) => ({ offset: resource.sizeBytes - 3, length: 3 }));
      expect(latest.resource.sizeBytes).toBe(9);
      expect((await collect(latest.stream)).toString()).toBe("run");
      expect(repository.locks.size).toBe(0);
    } finally {
      await storage.close(); await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("allows ordinary root folders while canonical roots remain immutable", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "saturn-root-policy-"));
    const storage = new LocalStorageAdapter(root);
    const repository = new MemoryRepository();
    const service = new FileService(repository, storage);
    try {
      await storage.initialize();
      await service.initializeStorage();

      const ordinary = await service.createFolder(ROOT_RESOURCE_ID, "ordinary");
      const nested = await service.createFolder(ordinary.id, "nested");
      const promoted = await service.moveResource(nested.id, {
        parentId: ROOT_RESOURCE_ID,
        name: "promoted",
        idempotencyKey: "root-promote-001",
      });
      expect(promoted.parentId).toBe(ROOT_RESOURCE_ID);
      const copied = await service.copyResource(promoted.id, {
        parentId: ROOT_RESOURCE_ID,
        name: "promoted copy",
        idempotencyKey: "root-copy-001",
      });
      expect(copied.storagePath).toBe("promoted copy");
      expect((await service.trashResource(ordinary.id, { idempotencyKey: "root-trash-001" })).status).toBe("trashed");

      await expect(service.moveResource(SYNC_RESOURCE_ID, {
        parentId: ROOT_RESOURCE_ID,
        name: "device files",
        idempotencyKey: "canonical-rename-001",
      })).rejects.toThrow(/immutable/);
      await service.initializeStorage();
      expect(await storage.exists("# sync windows")).toBe(true);

      await expect(service.moveResource(SYNC_RESOURCE_ID, {
        parentId: promoted.id,
        idempotencyKey: "canonical-move-001",
      })).rejects.toThrow(/immutable/);
      await expect(service.copyResource(SYNC_RESOURCE_ID, {
        parentId: ROOT_RESOURCE_ID,
        name: "sync copy",
        idempotencyKey: "canonical-copy-001",
      })).rejects.toThrow(/immutable/);
      await expect(service.trashResource(SYNC_RESOURCE_ID, { idempotencyKey: "canonical-trash-001" })).rejects.toThrow(/cannot be trashed/);
      await expect(service.createFolder(ROOT_RESOURCE_ID, "sync")).rejects.toThrow(/root name is reserved/);
      await expect(service.createFolder(ROOT_RESOURCE_ID, "# sync windows")).rejects.toThrow(/root name is reserved/);
      await expect(service.createFolder(ROOT_RESOURCE_ID, "_system")).rejects.toThrow(/root name is reserved/);
    } finally {
      await storage.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a logical folder path to its stable resource chain", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "saturn-path-resolution-"));
    const storage = new LocalStorageAdapter(root);
    const service = new FileService(new MemoryRepository(), storage);
    try {
      await storage.initialize();
      await service.initializeStorage();
      const archive = await service.createFolder(ROOT_RESOURCE_ID, "Archive");
      const photos = await service.createFolder(archive.id, "Photos 2026");

      expect((await service.resolveFolderPath(["archive", "photos 2026"])).map((resource) => resource.id)).toEqual([
        ROOT_RESOURCE_ID,
        archive.id,
        photos.id,
      ]);
      await expect(service.resolveFolderPath(["archive", "missing"])).rejects.toThrow(/not found/);
      await expect(service.resolveFolderPath(["archive", ".."]))
        .rejects.toThrow(/reserved/);
    } finally {
      await storage.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("uses indexed child lookup while preserving exact names and active-folder validation", async () => safetyFixture(async (service, repository) => {
    const parent = await service.createFolder(ROOT_RESOURCE_ID, "Reports");
    const target = await service.createFolder(parent.id, "Record");
    for (let index = 0; index < 5000; index++) {
      repository.resources.set(`lookup-sibling-${String(index)}`, { ...target, id: `lookup-sibling-${String(index)}`, name: `sibling-${String(index)}` });
    }
    const lookup = vi.spyOn(repository, "getChild");
    const enumeration = vi.spyOn(repository, "listChildren").mockRejectedValue(new Error("Child lookup must not enumerate siblings"));
    expect((await service.findChildExact(parent.id, "Record"))?.id).toBe(target.id);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(await service.findChildExact(parent.id, "record")).toBeUndefined();
    expect(await service.findChildExact(parent.id, "missing")).toBeUndefined();
    repository.resources.set(target.id, { ...target, status: "trashed" });
    expect(await service.findChildExact(parent.id, "Record")).toBeUndefined();
    repository.resources.set(parent.id, { ...parent, type: "file" });
    await expect(service.findChildExact(parent.id, "Record")).rejects.toThrow("Parent folder is not active");
    repository.resources.set(parent.id, { ...parent, status: "trashed" });
    await expect(service.findChildExact(parent.id, "Record")).rejects.toThrow("Parent folder is not active");
    expect(enumeration).not.toHaveBeenCalled();
  }));

  it("bounds archive traversal across 501 sibling parents using catalog parents rather than physical object paths", async () => safetyFixture(async (service, repository) => {
    const root = repository.resources.get(SYNC_RESOURCE_ID);
    if (!root) throw Error("Fixture root missing");
    const folders = Array.from({ length: 501 }, (_, i): Resource => ({ ...root,
      id: `00000000-0000-7000-8000-${String(i + 10000).padStart(12, "0")}`,
      parentId: root.id, name: `branch-${String(i)}`, storagePath: `immutable-object/${String(i)}` }));
    for (const row of folders) repository.resources.set(row.id, row);
    const last = folders.at(-1); if (!last) throw Error("Fixture branch missing");
    const leaf: Resource = { ...last, id: "00000000-0000-7000-8000-000000099999", type: "file",
      parentId: last.id, name: "файл.bin", storagePath: "unrelated/immutable-body", sizeBytes: 1 };
    repository.resources.set(leaf.id, leaf);
    const batched = repository as MemoryRepository & { readChildrenBatch: NonNullable<FileRepository["readChildrenBatch"]> };
    const read = vi.fn(async (parents: readonly string[], maximum: number) => ({
      parents: parents.map(id => repository.resources.get(id)).filter((r): r is Resource => r !== undefined),
      children: [...repository.resources.values()].filter(r => r.parentId !== undefined && parents.includes(r.parentId) && r.status === "active").slice(0, maximum),
    }));
    batched.readChildrenBatch = read;
    const rows = await service.readFolderDescendants(root.id, 502);
    expect(new Set(rows.map(r => r.id))).toEqual(new Set([...folders, leaf].map(r => r.id)));
    expect(rows.find(r => r.id === leaf.id)).toMatchObject({ parentId: last.id, storagePath: "unrelated/immutable-body" });
    expect(read.mock.calls.some(([parents]) => parents.length > 1)).toBe(true);
    expect(read.mock.calls.every(([parents]) => parents.length <= 500)).toBe(true);
    await expect(service.readFolderDescendants(root.id, 501)).rejects.toThrow("item limit");
  }));

  it.each(["missing-parent", "inactive-parent", "foreign-child", "cycle"] as const)("refuses an archive batch with %s instead of silently dropping or reparenting data", async kind => safetyFixture(async (service, repository) => {
    const root = repository.resources.get(SYNC_RESOURCE_ID); if (!root) throw Error("Fixture root missing");
    const batched = repository as MemoryRepository & { readChildrenBatch: NonNullable<FileRepository["readChildrenBatch"]> };
    batched.readChildrenBatch = async () => ({
      parents: kind === "missing-parent" ? [] : [{ ...root, ...(kind === "inactive-parent" ? { status: "trashed" as const } : {}) }],
      children: kind === "foreign-child" ? [{ ...root, id: "foreign", parentId: ROOT_RESOURCE_ID }]
        : kind === "cycle" ? [{ ...root, parentId: root.id }] : [],
    });
    await expect(service.readFolderDescendants(root.id, 10)).rejects.toThrow();
  }));

  it("creates a folder and commits a resumable upload only after checksum verification", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-file-service-"));
    const storage = new LocalStorageAdapter(root);
    const repository = new MemoryRepository();
    const service = new FileService(repository, storage);
    const payload = Buffer.from("hello resumable vault");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    try {
      await storage.initialize();
      await service.initializeStorage();
      const rootFolder = await service.createFolder(ROOT_RESOURCE_ID, "Documents");
      expect(rootFolder.storagePath).toBe("Documents");
      await expect(service.createUpload({
        parentId: ROOT_RESOURCE_ID,
        filename: "root-file.txt",
        expectedSize: 0,
        idempotencyKey: "upload-root-rejected",
      })).rejects.toThrow(/cannot be uploaded directly/);
      const folder = await service.createFolder(SYNC_RESOURCE_ID, "Documents");
      const upload = await service.createUpload({
        parentId: folder.id,
        filename: "note.txt",
        expectedSize: payload.length,
        expectedSha256: sha256,
        idempotencyKey: "upload-test-001",
      });
      const repeated = await service.createUpload({
        parentId: folder.id,
        filename: "note.txt",
        expectedSize: payload.length,
        expectedSha256: sha256,
        idempotencyKey: "upload-test-001",
      });
      expect(repeated.id).toBe(upload.id);
      await service.appendUpload(upload.id, 0, 5, Readable.from(payload.subarray(0, 5)));
      await expect(service.appendUpload(upload.id, 4, 1, Readable.from("x"))).rejects.toThrow(/offset mismatch/);
      await service.appendUpload(upload.id, 5, payload.length - 5, Readable.from(payload.subarray(5)));
      await repository.setUploadState(upload.id, "verifying");
      const completed = await service.completeUpload(upload.id);
      expect(completed.resource.sha256).toBe(sha256);
      expect(completed.resource.storagePath).toBe("# sync windows/Documents/note.txt");
      expect((await service.completeUpload(upload.id)).resource.id).toBe(completed.resource.id);
      expect((await service.getResource(folder.id)).sizeBytes).toBe(payload.length);
      expect((await service.getResource(SYNC_RESOURCE_ID)).sizeBytes).toBe(payload.length);
      expect((await service.getResource(ROOT_RESOURCE_ID)).sizeBytes).toBe(payload.length);
      const download = await service.openDownload(completed.resource.id, 6, 9);
      expect((await collect(download.stream)).toString()).toBe("resumable");
      expect(await storage.exists(upload.tempPath)).toBe(false);

      const archive = await service.createFolder(SYNC_RESOURCE_ID, "Archive");
      const moved = await service.moveResource(completed.resource.id, {
        parentId: archive.id,
        name: "moved.txt",
        idempotencyKey: "move-test-001",
      });
      expect(moved.id).toBe(completed.resource.id);
      expect(moved.storagePath).toBe("# sync windows/Archive/moved.txt");
      expect((await service.getResource(folder.id)).sizeBytes).toBe(0);
      expect((await service.getResource(archive.id)).sizeBytes).toBe(payload.length);
      expect((await service.getResource(SYNC_RESOURCE_ID)).sizeBytes).toBe(payload.length);
      expect((await service.getResource(ROOT_RESOURCE_ID)).sizeBytes).toBe(payload.length);
      expect((await service.moveResource(completed.resource.id, {
        parentId: archive.id,
        name: "moved.txt",
        idempotencyKey: "move-test-001",
      })).id).toBe(moved.id);

      const replacement = Buffer.from("replacement content");
      const replacementSha = createHash("sha256").update(replacement).digest("hex");
      const overwrite = await service.createUpload({
        parentId: archive.id,
        filename: "MOVED.TXT",
        expectedSize: replacement.length,
        expectedSha256: replacementSha,
        idempotencyKey: "overwrite-test-001",
      });
      expect(overwrite.overwriteResourceId).toBe(moved.id);
      expect(overwrite.filename).toBe("moved.txt");
      await service.appendUpload(overwrite.id, 0, replacement.length, Readable.from(replacement));
      const overwritten = await service.completeUpload(overwrite.id);
      expect(overwritten.resource.id).toBe(moved.id);
      expect(overwritten.resource.sha256).toBe(replacementSha);
      expect((await service.createUpload({
        parentId: archive.id,
        filename: "MOVED.TXT",
        expectedSize: replacement.length,
        expectedSha256: replacementSha,
        idempotencyKey: "overwrite-test-001",
      })).id).toBe(overwrite.id);
      expect((await service.getResource(archive.id)).sizeBytes).toBe(replacement.length);
      expect((await service.getResource(ROOT_RESOURCE_ID)).sizeBytes).toBe(replacement.length);
      const versions = await service.listVersions(moved.id);
      expect(versions).toHaveLength(2);
      const originalVersion = versions.find((item) => item.sha256 === sha256);
      if (originalVersion === undefined) throw new Error("Original version fixture missing");
      const versionRestored = await service.restoreVersion(moved.id, originalVersion.id, {
        idempotencyKey: "version-restore-test-001",
      });
      expect(versionRestored.id).toBe(moved.id);
      expect(versionRestored.sha256).toBe(sha256);
      expect((await service.getResource(archive.id)).sizeBytes).toBe(payload.length);
      expect((await service.getResource(ROOT_RESOURCE_ID)).sizeBytes).toBe(payload.length);
      expect((await collect((await service.openDownload(moved.id)).stream)).toString()).toBe(payload.toString());

      const copied = await service.copyResource(moved.id, {
        parentId: folder.id,
        name: "copied.txt",
        idempotencyKey: "copy-test-001",
      });
      expect(copied.id).not.toBe(moved.id);
      expect((await collect((await service.openDownload(copied.id)).stream)).toString()).toBe(payload.toString());
      expect((await service.getResource(folder.id)).sizeBytes).toBe(payload.length);
      expect((await service.getResource(SYNC_RESOURCE_ID)).sizeBytes).toBe(payload.length * 2);
      expect((await service.getResource(ROOT_RESOURCE_ID)).sizeBytes).toBe(payload.length * 2);
      expect((await service.copyResource(moved.id, {
        parentId: folder.id,
        name: "copied.txt",
        idempotencyKey: "copy-test-001",
      })).id).toBe(copied.id);

      repository.trashRetentionDays = 14;
      const trashed = await service.trashResource(copied.id, { idempotencyKey: "trash-test-001" });
      expect(trashed.status).toBe("trashed");
      expect(trashed.storagePath).toMatch(/^_system\/trash\/\d{4}\/\d{2}\//);
      expect(trashed.purgeAfter?.getTime()).toBeGreaterThan(Date.now() + 13 * 24 * 60 * 60 * 1_000);
      expect(trashed.purgeAfter?.getTime()).toBeLessThan(Date.now() + 15 * 24 * 60 * 60 * 1_000);
      expect(await storage.exists(trashed.storagePath)).toBe(true);
      expect((await service.getResource(folder.id)).sizeBytes).toBe(0);
      expect((await service.getResource(ROOT_RESOURCE_ID)).sizeBytes).toBe(payload.length);
      const restored = await service.restoreResource(copied.id, { idempotencyKey: "trash-restore-test-001" });
      expect(restored.id).toBe(copied.id);
      expect(restored.status).toBe("active");
      expect((await service.getResource(folder.id)).sizeBytes).toBe(payload.length);
      expect((await service.getResource(SYNC_RESOURCE_ID)).sizeBytes).toBe(payload.length * 2);
      expect((await service.getResource(ROOT_RESOURCE_ID)).sizeBytes).toBe(payload.length * 2);
      expect((await collect((await service.openDownload(restored.id)).stream)).toString()).toBe(payload.toString());

      const trashedAgain = await service.trashResource(moved.id, { idempotencyKey: "trash-purge-test-001" });
      const versionStoragePaths = [...new Set((await repository.listVersions(moved.id, 0, 100)).map((version) => version.storagePath))];
      expect(versionStoragePaths.length).toBeGreaterThan(1);
      expect((await Promise.all(versionStoragePaths.map((storagePath) => storage.exists(storagePath)))).every(Boolean)).toBe(true);
      expect(await storage.exists(trashedAgain.storagePath)).toBe(true);
      repository.purgeFailuresRemaining = 1;
      await expect(service.purgeTrashResource(moved.id, { idempotencyKey: "purge-test-001" })).rejects.toThrow(/database failure/);
      expect(await storage.exists(trashedAgain.storagePath)).toBe(false);
      expect((await Promise.all(versionStoragePaths.map((storagePath) => storage.exists(storagePath)))).every((exists) => !exists)).toBe(true);
      const purged = await service.purgeTrashResource(moved.id, { idempotencyKey: "purge-test-001" });
      expect(purged.status).toBe("purged");
      expect(purged.purgeAfter).toBeUndefined();
      expect(await storage.exists(trashedAgain.storagePath)).toBe(false);
      expect((await repository.listVersions(moved.id, 0, 100)).every((version) => version.state === "expired")).toBe(true);
      expect((await repository.listTrash(0, 100)).some((item) => item.id === moved.id)).toBe(false);
      expect((await service.purgeTrashResource(moved.id, { idempotencyKey: "purge-test-001" })).status).toBe("purged");
    } finally {
      await storage.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("permanently deletes a trashed folder tree and all nested file versions", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "saturn-folder-purge-"));
    const storage = new LocalStorageAdapter(root);
    const repository = new MemoryRepository();
    const service = new FileService(repository, storage);
    const firstPayload = Buffer.from("first nested version");
    const secondPayload = Buffer.from("second nested version");
    try {
      await storage.initialize();
      await service.initializeStorage();
      const folder = await service.createFolder(SYNC_RESOURCE_ID, "Project");
      const nested = await service.createFolder(folder.id, "Nested");
      const firstUpload = await service.createUpload({
        parentId: nested.id,
        filename: "artifact.bin",
        expectedSize: firstPayload.length,
        idempotencyKey: "folder-purge-upload-001",
      });
      await service.appendUpload(firstUpload.id, 0, firstPayload.length, Readable.from(firstPayload));
      const file = (await service.completeUpload(firstUpload.id)).resource;
      const secondUpload = await service.createUpload({
        parentId: nested.id,
        filename: "artifact.bin",
        expectedSize: secondPayload.length,
        idempotencyKey: "folder-purge-upload-002",
      });
      await service.appendUpload(secondUpload.id, 0, secondPayload.length, Readable.from(secondPayload));
      await service.completeUpload(secondUpload.id);

      const trashed = await service.trashResource(folder.id, { idempotencyKey: "folder-purge-trash-001" });
      const versionStoragePaths = (await repository.listVersions(file.id, 0, 100)).map((version) => version.storagePath);
      expect(await storage.exists(trashed.storagePath)).toBe(true);
      expect(versionStoragePaths).toHaveLength(2);

      const [purged, concurrentRetry] = await Promise.all([
        service.purgeTrashResource(folder.id, { idempotencyKey: "folder-purge-delete-001" }),
        service.purgeTrashResource(folder.id, { idempotencyKey: "folder-purge-delete-001" }),
      ]);
      expect(purged.status).toBe("purged");
      expect(concurrentRetry.id).toBe(purged.id);
      expect(await storage.exists(trashed.storagePath)).toBe(false);
      expect((await service.getResource(nested.id)).status).toBe("purged");
      expect((await service.getResource(file.id)).status).toBe("purged");
      expect((await repository.listVersions(file.id, 0, 100)).every((version) => version.state === "expired")).toBe(true);
      expect((await Promise.all(versionStoragePaths.map((storagePath) => storage.exists(storagePath)))).every((exists) => !exists)).toBe(true);
      expect((await repository.listTrash(0, 100)).some((item) => item.id === folder.id)).toBe(false);
      expect(repository.purgeCalls).toBe(1);
    } finally {
      await storage.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("serializes concurrent uploads with the same name and commits the latter as an overwrite", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "saturn-concurrent-overwrite-"));
    const storage = new LocalStorageAdapter(root);
    const repository = new MemoryRepository();
    const service = new FileService(repository, storage);
    const firstPayload = Buffer.from("first payload");
    const secondPayload = Buffer.from("second payload");
    try {
      await storage.initialize();
      await service.initializeStorage();
      const folder = await service.createFolder(SYNC_RESOURCE_ID, "Concurrent");
      const first = await service.createUpload({
        parentId: folder.id,
        filename: "same.txt",
        expectedSize: firstPayload.length,
        idempotencyKey: "concurrent-upload-first",
      });
      const second = await service.createUpload({
        parentId: folder.id,
        filename: "same.txt",
        expectedSize: secondPayload.length,
        idempotencyKey: "concurrent-upload-second",
      });
      await service.appendUpload(first.id, 0, firstPayload.length, Readable.from(firstPayload));
      await service.appendUpload(second.id, 0, secondPayload.length, Readable.from(secondPayload));

      const completed = await Promise.all([service.completeUpload(first.id), service.completeUpload(second.id)]);
      expect(completed[0].resource.id).toBe(completed[1].resource.id);
      const resource = completed[1].resource;
      expect(await service.listVersions(resource.id)).toHaveLength(2);
      expect((await service.listChildren(folder.id)).filter((item) => item.name === "same.txt")).toHaveLength(1);
      expect(repository.locks.size).toBe(0);
    } finally {
      await storage.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("fails final verification when the expected checksum differs", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-file-checksum-"));
    const storage = new LocalStorageAdapter(root);
    const repository = new MemoryRepository();
    const service = new FileService(repository, storage);
    try {
      await storage.initialize();
      await service.initializeStorage();
      const upload = await service.createUpload({
        parentId: SYNC_RESOURCE_ID,
        filename: "bad.bin",
        expectedSize: 3,
        expectedSha256: "0".repeat(64),
        idempotencyKey: "upload-test-bad",
      });
      await service.appendUpload(upload.id, 0, 3, Readable.from("abc"));
      await expect(service.completeUpload(upload.id)).rejects.toThrow(/checksum/);
      expect((await service.getUpload(upload.id)).status).toBe("failed_final");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("commits zero-byte files and rolls a short first chunk back before retry", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-file-edge-"));
    const storage = new LocalStorageAdapter(root);
    const repository = new MemoryRepository();
    const service = new FileService(repository, storage);
    try {
      await storage.initialize();
      await service.initializeStorage();
      repository.uploadLimits = { bufferMaxBytes: 10, maximumFileBytes: 2, maximumItems: 5 };
      await expect(service.createUpload({
        parentId: SYNC_RESOURCE_ID,
        filename: "runtime-too-large.bin",
        expectedSize: 3,
        idempotencyKey: "upload-runtime-limit-001",
      })).rejects.toThrow("payload_too_large");
      repository.uploadLimits = undefined;
      const limited = new FileService(repository, storage, { uploadMaxBytes: 2 });
      await expect(limited.createUpload({
        parentId: SYNC_RESOURCE_ID,
        filename: "too-large.bin",
        expectedSize: 3,
        idempotencyKey: "upload-limit-001",
      })).rejects.toThrow("payload_too_large");
      const empty = await service.createUpload({
        parentId: SYNC_RESOURCE_ID,
        filename: "empty.txt",
        expectedSize: 0,
        idempotencyKey: "upload-empty-001",
      });
      const completedEmpty = await service.completeUpload(empty.id);
      expect(completedEmpty.resource.sizeBytes).toBe(0);
      expect((await storage.stat(completedEmpty.resource.storagePath)).size).toBe(0);

      const retry = await service.createUpload({
        parentId: SYNC_RESOURCE_ID,
        filename: "retry.bin",
        expectedSize: 3,
        idempotencyKey: "upload-short-001",
      });
      await expect(service.appendUpload(retry.id, 0, 3, Readable.from("ab"))).rejects.toThrow(/Content-Length/);
      expect(await storage.exists(retry.tempPath)).toBe(false);
      await service.appendUpload(retry.id, 0, 3, Readable.from("abc"));
      expect((await service.completeUpload(retry.id)).resource.sizeBytes).toBe(3);
    } finally {
      await storage.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("adopts a committed backup object without copying its bytes and is idempotent", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-file-adopt-"));
    const storage = new LocalStorageAdapter(root);
    const repository = new MemoryRepository();
    const service = new FileService(repository, storage);
    const payload = Buffer.from("recovery-zip");
    const storagePath = "# sync inner services/chronos/vps-1/2026/09/19/archive.zip";
    try {
      await storage.initialize();
      await service.initializeStorage();
      for (const directory of ["# sync inner services/chronos", "# sync inner services/chronos/vps-1", "# sync inner services/chronos/vps-1/2026", "# sync inner services/chronos/vps-1/2026/09", "# sync inner services/chronos/vps-1/2026/09/19"])
        await storage.mkdir(directory);
      await storage.write(storagePath, Readable.from(payload), { offset: 0, create: true, exclusive: true, truncate: true });
      const input = {
        rootId: BACKUPS_RESOURCE_ID,
        storagePath,
        sizeBytes: payload.length,
        sha256: createHash("sha256").update(payload).digest("hex"),
        mimeType: "application/zip",
      } as const;

      const first = await service.adoptExistingFile(input);
      const second = await service.adoptExistingFile(input);

      expect(second.id).toBe(first.id);
      expect((await service.resolveFolderPath(["chronos", "vps-1", "2026", "09", "19"], BACKUPS_RESOURCE_ID)).at(-1)?.type).toBe("folder");
      if (first.parentId === undefined) throw new Error("Adopted backup has no parent");
      expect((await service.listChildren(first.parentId)).map((item) => item.name)).toContain("archive.zip");
      expect(await fs.readFile(path.join(root, storagePath))).toEqual(payload);
      await expect(service.trashResource(first.id, { idempotencyKey: "managed-backup-trash" })).rejects.toThrow(/immutable/);
      await service.purgeAdoptedFile({ rootId: BACKUPS_RESOURCE_ID, storagePath, sha256: input.sha256 });
      await service.purgeAdoptedFile({ rootId: BACKUPS_RESOURCE_ID, storagePath, sha256: input.sha256 });
      expect(await storage.exists(storagePath)).toBe(false);
      expect(await repository.getResourceAtPath(storagePath)).toMatchObject({ status: "purged" });
      expect((await service.listVersions(first.id)).every(version => version.state === "expired")).toBe(true);
    } finally {
      await storage.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
