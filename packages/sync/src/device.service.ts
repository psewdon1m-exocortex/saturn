import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import type { AuditSink } from "@saturn/audit";
import { ROOT_RESOURCE_ID, OUTDOOR_CONNECTIONS_RESOURCE_ID, UploadPreconditionError, SYNC_METADATA_MAX_ITEMS, SYNC_METADATA_MAX_BYTES, SYNC_METADATA_MAX_ANCESTOR_HOPS, validSyncMetadataIds, type FileService, type Resource } from "@saturn/file-core";
import type { SyncMetadataBatchResponse, SyncMetadataResolveResponse } from "./sync-metadata.contract.js";
import { validSyncMetadataPaths } from '@saturn/file-core';
import { sameUploadPublicationRequest, type UploadPublicationRequest } from "@saturn/file-core";
import {logicalResourcePath, readerMetadata, readerRange} from "./resource-reader.js";
import { v7 as uuidv7 } from "uuid";
import {
  MASTERMIND_RESOURCE_ID,
  VOLT_RESOURCE_ID,
  SYNC_RESOURCE_ID,
  type DavEntry,
  type DavRead,
  type DeviceContext,
  type DeviceOptions,
  type DeviceRecord,
  type DeviceRepository,
  type DeviceRights,
  type PublicDevice,
  type PlutoStatus,
} from "./types.js";

const scopeAliases: ReadonlyMap<string, string> = new Map<string, string>([
  ["root", ROOT_RESOURCE_ID],
  ["mastermind", MASTERMIND_RESOURCE_ID],
  ["sync", SYNC_RESOURCE_ID],
  ["volt", VOLT_RESOURCE_ID],
] as const);
const idAliases: ReadonlyMap<string, string> = new Map<string, string>([...scopeAliases].map(([alias, id]) => [id, alias]));

export class DeviceServiceError extends Error {
  constructor(readonly code: "unauthorized" | "forbidden" | "not_found" | "precondition_required" | "precondition_failed" | "conflict" | "rate_limited" | "invalid_path" | "invalid_body" | "limit" | "payload_too_large") {
    super(code);
  }
}

function publicDevice(value: DeviceRecord, now: Date): PublicDevice {
  // Presence timestamps and the clock used to age them must come from Saturn.
  const presenceWindowMs = value.deviceKind === "pluto" ? 60_000 : 6 * 60_000;
  const online = value.state === "active" && (value.expiresAt === undefined || value.expiresAt > now)
    && value.lastSeenAt !== undefined && now.getTime() - value.lastSeenAt.getTime() < presenceWindowMs;
  return { id: value.id, name: value.name, deviceKind: value.deviceKind, ...(value.plutoStatus === undefined ? {} : { plutoStatus: value.plutoStatus }), ...(value.syncRootId === undefined ? {} : { syncRootId: value.syncRootId }), state: value.state, online, scopeIds: value.scopeIds, rights: value.rights, ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt }), ...(value.lastUsedAt === undefined ? {} : { lastUsedAt: value.lastUsedAt }), ...(value.lastSeenAt === undefined ? {} : { lastSeenAt: value.lastSeenAt }), ...(value.clientPlatform === undefined ? {} : { clientPlatform: value.clientPlatform }), ...(value.clientVersion === undefined ? {} : { clientVersion: value.clientVersion }), createdAt: value.createdAt, updatedAt: value.updatedAt, ...(value.revokedAt === undefined ? {} : { revokedAt: value.revokedAt }) };
}

export function resourceEtag(resource: Resource): string {
  return resource.type === "file" && resource.sha256 !== undefined
    ? `"sha256-${resource.sha256}"`
    : `"resource-${resource.id}-${String(resource.updatedAt.getTime())}"`;
}

export function normalizeDavPath(raw: string): readonly string[] {
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { throw new DeviceServiceError("invalid_path"); }
  if (decoded.includes("\\") || /%2e|%2f|%5c/i.test(decoded) || containsControl(decoded)) throw new DeviceServiceError("invalid_path");
  const value = decoded.replace(/^\/+|\/+$/g, "");
  if (!value) return [];
  const segments = value.split("/");
  if (segments.length > 128 || segments.some((item) => !item || item === "." || item === ".." || item.length > 255)) throw new DeviceServiceError("invalid_path");
  return segments;
}

function validRights(rights: DeviceRights): boolean {
  return rights.read || rights.write || rights.move || rights.delete;
}

function containsControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function cleanName(value: string): string {
  const name = value.trim();
  if (!name || name.length > 80 || containsControl(name)) throw new Error("Device name is invalid");
  return name;
}

export class DeviceService {
  // Per service instance/process admission only; no shared writer/backend budget.
  #activeMetadataBatches = 0;
  readonly #pepper: Buffer;

  constructor(private readonly input: { readonly repository: DeviceRepository; readonly files: FileService; readonly pepper: string; readonly options: DeviceOptions; readonly audit?: AuditSink }) {
    if (input.pepper.length < 32 || /[\r\n]/.test(input.pepper)) throw new Error("Device pepper is invalid");
    this.#pepper = Buffer.from(input.pepper, "utf8");
  }

  #hash(token: string): string { return createHmac("sha256", this.#pepper).update("device-capability-token\0").update(token).digest("hex"); }
  #enrollmentHash(code: string): string { return createHmac("sha256", this.#pepper).update("device-enrollment-code\0").update(code).digest("hex"); }

  async #windowsRoot(device: DeviceRecord): Promise<Resource> {
    if (!device.syncRootId || device.scopeIds.length !== 1 || device.scopeIds[0] !== device.syncRootId) throw new DeviceServiceError("forbidden");
    const root = await this.input.files.getResource(device.syncRootId).catch(() => undefined);
    if (!root || root.type !== "folder" || root.status !== "active" || root.parentId !== SYNC_RESOURCE_ID) throw new DeviceServiceError("forbidden");
    return root;
  }

  async #publicDevice(device: DeviceRecord, now: Date): Promise<PublicDevice> {
    const root = (device.deviceKind === "windows_sync" || device.deviceKind === "pluto") && device.syncRootId
      ? await this.input.files.getResource(device.syncRootId).catch(() => undefined) : undefined;
    return { ...publicDevice(device, now), ...(root?.status === "active" && (device.deviceKind === "pluto" || root.parentId === SYNC_RESOURCE_ID) ? { syncFolderName: root.name } : {}) };
  }

  async #createWindowsRoot(value: string): Promise<Resource> {
    const name = cleanName(value).normalize("NFC");
    if (name === "." || name === ".." || /[\\/]/.test(name)) throw new DeviceServiceError("invalid_path");
    if (await this.#child(SYNC_RESOURCE_ID, name)) throw new DeviceServiceError("conflict");
    return this.input.files.createFolder(SYNC_RESOURCE_ID, name);
  }

  async #plutoRoot(device: DeviceRecord): Promise<Resource> {
    if (device.deviceKind !== "pluto" || !device.syncRootId || device.scopeIds.length !== 1 || device.scopeIds[0] !== device.syncRootId) throw new DeviceServiceError("forbidden");
    const root = await this.input.files.getResource(device.syncRootId).catch(() => undefined);
    if (!root || root.type !== "folder" || root.status !== "active" || root.parentId !== OUTDOOR_CONNECTIONS_RESOURCE_ID) throw new DeviceServiceError("forbidden");
    return root;
  }

  async plutoPath(context: DeviceContext, relative: string): Promise<string> {
    const root = await this.#plutoRoot(context.device);
    const segments = relative === "" ? [] : relative.split("/");
    if (relative.length > 4096 || relative.includes("\\") || containsControl(relative) || segments.length > 126 || segments.some(segment => !segment || segment === "." || segment === ".." || segment.length > 255)) throw new DeviceServiceError("invalid_path");
    return ["pluto", root.name, ...segments].map(encodeURIComponent).join("/");
  }
  async enforcePlutoRetention(context: DeviceContext, logical: string): Promise<void> {
    await this.#plutoRoot(context.device);
    const target = await this.#resolve(context, normalizeDavPath(logical));
    if (target.resource.type === "file") await this.input.files.limitVersions(target.resource.id, 10);
  }

  async createPlutoEnrollment(value: string, now = new Date()) {
    if (!this.input.options.enabled) throw new DeviceServiceError("forbidden");
    const name = cleanName(value).normalize("NFC");
    if (name === "." || name === ".." || /[\\/]/.test(name)) throw new DeviceServiceError("invalid_path");
    if (await this.#child(OUTDOOR_CONNECTIONS_RESOURCE_ID, name)) throw new DeviceServiceError("conflict");
    const root = await this.input.files.createFolder(OUTDOOR_CONNECTIONS_RESOURCE_ID, name);
    const record = await this.input.repository.create({ id: uuidv7(), name, deviceKind: "pluto", syncRootId: root.id, tokenHash: this.#hash(randomBytes(32).toString("base64url")), scopeIds: [root.id], rights: { read: true, write: true, move: false, delete: false }, createdAt: now });
    return this.createPlutoEnrollmentForDevice(record.id, now);
  }

  async createPlutoEnrollmentForDevice(id: string, now = new Date()) {
    const record = await this.input.repository.getById(id);
    if (!record || record.state !== "active" || record.deviceKind !== "pluto") throw new DeviceServiceError("not_found");
    await this.#plutoRoot(record);
    const code = randomBytes(24).toString("base64url"), expiresAt = new Date(now.getTime() + 15 * 60_000);
    await this.input.repository.createEnrollment({ id: uuidv7(), deviceId: id, codeHash: this.#enrollmentHash(code), expiresAt, createdAt: now });
    await this.#audit("pluto.enrollment.created", id, {});
    return { code, expiresAt: expiresAt.toISOString(), device: await this.#publicDevice(record, now) };
  }

  async redeemPlutoEnrollment(code: string, version: string, now = new Date()) {
    if (!/^[A-Za-z0-9_-]{32}$/.test(code) || !version.trim() || version.length > 100) throw new DeviceServiceError("unauthorized");
    const token = randomBytes(32).toString("base64url");
    const record = await this.input.repository.redeemEnrollment(this.#enrollmentHash(code), this.#hash(token), now, "pluto");
    if (!record || record.deviceKind !== "pluto") throw new DeviceServiceError("unauthorized");
    await this.#plutoRoot(record);
    const device = await this.input.repository.recordPresence(record.id, "linux", version, now, { enabled: false, intervalSeconds: 86400, uploadedFiles: 0 });
    await this.#audit("pluto.enrollment.redeemed", record.id, {});
    return { token, device: await this.#publicDevice(device, now) };
  }

  async plutoHeartbeat(authorization: string | undefined, version: string, status: PlutoStatus, now = new Date()) {
    const context = await this.authenticate(authorization, now);
    await this.#plutoRoot(context.device);
    return this.#publicDevice(await this.input.repository.recordPresence(context.device.id, "linux", version, now, status), now);
  }

  async createDevice(value: { readonly name: string; readonly scopeIds: readonly string[]; readonly rights: DeviceRights; readonly expiresAt?: Date; readonly deviceKind?: DeviceRecord["deviceKind"] }, now = new Date()) {
    if (!this.input.options.enabled) throw new DeviceServiceError("forbidden");
    const scopeIds = [...new Set(value.scopeIds)];
    if (scopeIds.length < 1 || scopeIds.length > 3 || scopeIds.some((id) => !idAliases.has(id)) || !validRights(value.rights)) throw new Error("Device scope or rights are invalid");
    if(scopeIds.includes(ROOT_RESOURCE_ID)&&(scopeIds.length!==1||!value.rights.read||value.rights.write||value.rights.move||value.rights.delete))
      throw new Error("Root resource capabilities are read-only");
    if (value.expiresAt !== undefined && value.expiresAt <= now) throw new Error("Device expiry is invalid");
    const token = randomBytes(32).toString("base64url");
    const record = await this.input.repository.create({ id: uuidv7(), name: cleanName(value.name), deviceKind: value.deviceKind ?? "generic", tokenHash: this.#hash(token), scopeIds, rights: value.rights, ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt }), createdAt: now });
    await this.#audit("device.created", record.id, { name: record.name, scopeIds: record.scopeIds, rights: record.rights });
    return { token, device: publicDevice(record, now) };
  }

  async createWindowsEnrollment(name: string, now = new Date()) {
    if (!this.input.options.enabled) throw new DeviceServiceError("forbidden");
    const root = await this.#createWindowsRoot(name);
    const placeholder = randomBytes(32).toString("base64url");
    const record = await this.input.repository.create({
      id: uuidv7(), name: root.name, deviceKind: "windows_sync", syncRootId: root.id, tokenHash: this.#hash(placeholder),
      scopeIds: [root.id], rights: { read: true, write: true, move: true, delete: true }, createdAt: now,
    });
    return this.createWindowsEnrollmentForDevice(record.id, now);
  }

  async createWindowsEnrollmentForDevice(id: string, now = new Date()) {
    let record = await this.input.repository.getById(id);
    if (record === undefined) throw new DeviceServiceError("not_found");
    if (record.deviceKind === "pluto") return this.createPlutoEnrollmentForDevice(id, now);
    if (record.state !== "active" || record.deviceKind !== "windows_sync") throw new DeviceServiceError("conflict");
    if (!record.syncRootId) {
      const root = await this.#createWindowsRoot(record.name);
      record = await this.input.repository.update(id, { syncRootId: root.id, scopeIds: [root.id], tokenHash: this.#hash(randomBytes(32).toString("base64url")) }, now);
    }
    await this.#windowsRoot(record);
    const code = randomBytes(24).toString("base64url");
    const expiresAt = new Date(now.getTime() + 15 * 60_000);
    await this.input.repository.createEnrollment({ id: uuidv7(), deviceId: record.id, codeHash: this.#enrollmentHash(code), expiresAt, createdAt: now });
    await this.#audit("device.enrollment.created", record.id, { expiresAt: expiresAt.toISOString() });
    return { code, expiresAt: expiresAt.toISOString(), device: await this.#publicDevice(record, now) };
  }

  async redeemWindowsEnrollment(code: string, version: string, now = new Date()) {
    if (!/^[A-Za-z0-9_-]{32}$/.test(code) || version.trim().length < 1 || version.length > 100) throw new DeviceServiceError("unauthorized");
    const token = randomBytes(32).toString("base64url");
    const record = await this.input.repository.redeemEnrollment(this.#enrollmentHash(code), this.#hash(token), now);
    if (record === undefined) throw new DeviceServiceError("unauthorized");
    if (record.deviceKind !== "windows_sync") throw new DeviceServiceError("unauthorized");
    await this.#windowsRoot(record);
    const present = await this.input.repository.recordPresence(record.id, "windows", version.trim(), now);
    await this.#audit("device.enrollment.redeemed", record.id, { platform: "windows", version: version.trim() }, { type: "device_token", id: record.id });
    return { token, device: await this.#publicDevice(present, now) };
  }

  async heartbeat(authorization: string | undefined, platform: "windows" | "linux", version: string, now = new Date()) {
    if (version.trim().length < 1 || version.length > 100) throw new DeviceServiceError("unauthorized");
    const context = await this.authenticate(authorization, now);
    return this.#publicDevice(await this.input.repository.recordPresence(context.device.id, platform, version.trim(), now), now);
  }

  async listDevices(offset = 0, limit = 100, now = new Date()): Promise<readonly PublicDevice[]> {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("Device page is invalid");
    return Promise.all((await this.input.repository.list(offset, limit)).map(device => this.#publicDevice(device, now)));
  }

  async updateDevice(id: string, value: { readonly name?: string; readonly scopeIds?: readonly string[]; readonly rights?: DeviceRights; readonly expiresAt?: Date | null }, now = new Date()): Promise<PublicDevice> {
    if (value.rights !== undefined && !validRights(value.rights)) throw new Error("Device rights are invalid");
    const previous=await this.input.repository.getById(id);
    if(previous===undefined)throw new DeviceServiceError("not_found");
    if (value.scopeIds !== undefined && (value.scopeIds.length < 1 || value.scopeIds.length > 3 || value.scopeIds.some(item => previous.deviceKind === "windows_sync" || previous.deviceKind === "pluto" ? item !== previous.syncRootId : !idAliases.has(item)))) throw new DeviceServiceError("forbidden");
    if (previous.deviceKind === "pluto" && value.rights !== undefined && (!value.rights.read || !value.rights.write || value.rights.move || value.rights.delete)) throw new DeviceServiceError("forbidden");
    const selectedScope=value.scopeIds??previous.scopeIds,selectedRights=value.rights??previous.rights;
    if(selectedScope.includes(ROOT_RESOURCE_ID)&&(selectedScope.length!==1||!selectedRights.read||selectedRights.write||selectedRights.move||selectedRights.delete))
      throw new Error("Root resource capabilities are read-only");
    const updated = await this.input.repository.update(id, { ...(value.name === undefined ? {} : { name: cleanName(value.name) }), ...(value.scopeIds === undefined ? {} : { scopeIds: [...new Set(value.scopeIds)] }), ...(value.rights === undefined ? {} : { rights: value.rights }), ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt }) }, now);
    await this.#audit("device.updated", updated.id, { scopeIds: updated.scopeIds, rights: updated.rights });
    return this.#publicDevice(updated, now);
  }

  async revokeDevice(id: string, now = new Date()): Promise<PublicDevice> {
    const value = await this.input.repository.revoke(id, now);
    await this.#audit("device.revoked", id, {});
    return publicDevice(value, now);
  }

  async authenticate(authorization: string | undefined, now = new Date()): Promise<DeviceContext> {
    const context = await this.authenticateSyncMetadata(authorization, now);
    if (context.device.deviceKind === "windows_sync") await this.#windowsRoot(context.device);
    if (context.device.deviceKind === "pluto") await this.#plutoRoot(context.device);
    return context;
  }

  /** New read-only routes prove the root inside the scoped metadata statement. */
  async authenticateSyncMetadata(authorization: string | undefined, now = new Date()): Promise<DeviceContext> {
    if (!this.input.options.enabled || authorization === undefined) throw new DeviceServiceError("unauthorized");
    let token = "";
    if (authorization.startsWith("Bearer ")) token = authorization.slice(7);
    else if (authorization.startsWith("Basic ")) {
      let decoded = "";
      try { decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8"); } catch { throw new DeviceServiceError("unauthorized"); }
      const separator = decoded.indexOf(":");
      if (separator < 0) throw new DeviceServiceError("unauthorized");
      token = decoded.slice(separator + 1) || decoded.slice(0, separator);
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new DeviceServiceError("unauthorized");
    const device = await this.input.repository.authenticate(this.#hash(token), now);
    if (device === undefined) throw new DeviceServiceError("unauthorized");
    return { device };
  }

  async #syncMetadataBinding(context: DeviceContext, rootId: string): Promise<string> {
    const device = await this.input.repository.getById(context.device.id);
    if (!this.input.options.enabled || device?.state !== "active" || device.tokenHash !== context.device.tokenHash
      || (device.expiresAt !== undefined && device.expiresAt <= new Date())) throw new DeviceServiceError("unauthorized");
    if ((device.deviceKind !== "windows_sync" && device.deviceKind !== "pluto") || !device.rights.read) {
      throw new DeviceServiceError("forbidden");
    }
    if (device.syncRootId !== rootId || device.scopeIds.length !== 1 || device.scopeIds[0] !== rootId) {
      throw new DeviceServiceError("not_found");
    }
    return device.deviceKind === "windows_sync" ? SYNC_RESOURCE_ID : OUTDOOR_CONNECTIONS_RESOURCE_ID;
  }

  async syncMetadataCapabilities(context: DeviceContext, rootId: string) {
    const rootParentId = await this.#syncMetadataBinding(context, rootId);
    if (this.input.files.supportsSyncMetadataBatch) {
      const result = await this.#readSyncMetadata(rootId, rootParentId, [rootId]);
      if (!result.rootActive) throw new DeviceServiceError("not_found");
    } else {
      const root = await this.input.files.getResource(rootId).catch(() => undefined);
      if (root?.type !== "folder" || root.status !== "active" || root.parentId !== rootParentId) throw new DeviceServiceError("not_found");
    }
    return {
      protocol: "saturn-sync-metadata/1", rootId, nameCodec: "legacy",
      features: {
        metadataBatch: this.input.files.supportsSyncMetadataBatch, stableNodeIds: true, snapshot: false,
        deltaFeed: false, batchResolve: this.input.files.supportsSyncMetadataResolve, batchDirectories: false, smallFileBatches: false,
        conditionalVersions: false, newSyncEngine: false, compressedMetadata: false, immutableUploadReceipt: false,
      },
      limits: { metadataItems: SYNC_METADATA_MAX_ITEMS, metadataUncompressedBytes: String(SYNC_METADATA_MAX_BYTES),
        maxAncestorHops: SYNC_METADATA_MAX_ANCESTOR_HOPS, concurrentMetadataBatchesPerProcess: 4 },
    };
  }

  async syncMetadataBatch(context: DeviceContext, rootId: string, nodeIds: readonly string[]): Promise<SyncMetadataBatchResponse> {
    if (!validSyncMetadataIds(nodeIds)) throw new DeviceServiceError("invalid_body");
    const rootParentId = await this.#syncMetadataBinding(context, rootId);
    if (!this.input.files.supportsSyncMetadataBatch) throw new DeviceServiceError("forbidden");
    const batch = await this.#readSyncMetadata(rootId, rootParentId, nodeIds);
    if (!batch.rootActive) throw new DeviceServiceError("not_found");
    const nodes = new Map(batch.nodes.map(node => [node.nodeId, node]));
    const response: SyncMetadataBatchResponse = { rootId, results: nodeIds.map(nodeId => {
      const metadata = nodes.get(nodeId.toLowerCase());
      return metadata === undefined ? { nodeId, status: "not_found" } : { nodeId, status: "found", metadata };
    }) };
    if (Buffer.byteLength(JSON.stringify(response), "utf8") > SYNC_METADATA_MAX_BYTES) throw new DeviceServiceError("limit");
    return response;
  }

  async syncMetadataResolve(context: DeviceContext, rootId: string, paths: readonly string[]): Promise<SyncMetadataResolveResponse> {
    if (!validSyncMetadataPaths(paths)) throw new DeviceServiceError('invalid_body');
    const rootParentId = await this.#syncMetadataBinding(context, rootId);
    if (!this.input.files.supportsSyncMetadataResolve) throw new DeviceServiceError('forbidden');
    if (this.#activeMetadataBatches >= 4) throw new DeviceServiceError('rate_limited');
    this.#activeMetadataBatches++;
    try {
      const batch = await this.input.files.readScopedSyncPathMetadata({ rootId, rootParentId, paths });
      if (!batch.rootActive) throw new DeviceServiceError('not_found');
      const response: SyncMetadataResolveResponse = { rootId, results: batch.results.map(result =>
        result.metadata === undefined ? { path: result.path, status: 'not_found' }
          : { path: result.path, status: 'found', metadata: result.metadata }) };
      if (Buffer.byteLength(JSON.stringify(response), 'utf8') > SYNC_METADATA_MAX_BYTES) throw new DeviceServiceError('limit');
      return response;
    } finally { this.#activeMetadataBatches--; }
  }

  async #readSyncMetadata(rootId: string, rootParentId: string, nodeIds: readonly string[]) {
    // No unbounded waiting queue: a fifth concurrent read receives retryable 429.
    if (this.#activeMetadataBatches >= 4) throw new DeviceServiceError("rate_limited");
    this.#activeMetadataBatches++;
    try { return await this.input.files.readScopedSyncMetadata({ rootId, rootParentId, nodeIds }); }
    finally { this.#activeMetadataBatches--; }
  }

  async propfind(context: DeviceContext, rawPath: string, depth: 0 | 1): Promise<readonly DavEntry[]> {
    this.#right(context, "read");
    const segments = normalizeDavPath(rawPath);
    if (segments.length === 0) {
      if (context.device.deviceKind === "windows_sync") {
        const root = await this.#windowsRoot(context.device);
        return [{ path: `sync/${root.name}`, resource: root }];
      }
      const entries: DavEntry[] = [];
      for (const id of context.device.scopeIds) {
        const alias = idAliases.get(id);
        if (alias !== undefined) entries.push({ path: alias, resource: await this.input.files.getResource(id) });
      }
      return entries;
    }
    const target = await this.#resolve(context, segments);
    const entries: DavEntry[] = [{ path: segments.join("/"), resource: target.resource }];
    if (depth === 1 && target.resource.type === "folder") {
      const children: Resource[] = [];
      while (children.length <= this.input.options.propfindMaxItems) {
        const remaining = this.input.options.propfindMaxItems + 1 - children.length;
        const requested = Math.min(500, remaining);
        const batch = await this.input.files.listChildren(target.resource.id, children.length, requested);
        children.push(...batch);
        if (batch.length < requested) break;
      }
      if (children.length > this.input.options.propfindMaxItems) throw new DeviceServiceError("limit");
      entries.push(...children.map((resource) => ({ path: [...segments, resource.name].join("/"), resource })));
    }
    return entries;
  }

  async openRead(context: DeviceContext, rawPath: string, range?: { readonly offset: number; readonly length?: number } | ((size: number) => { readonly offset: number; readonly length?: number } | undefined)): Promise<DavRead> {
    this.#right(context, "read");
    const target = await this.#resolve(context, normalizeDavPath(rawPath));
    if (target.resource.type !== "file") throw new DeviceServiceError("not_found");
    let selected: { readonly offset: number; readonly length?: number } | undefined;
    const opened = await this.input.files.openDownload(target.resource.id, (resource) => {
      selected = typeof range === "function" ? range(resource.sizeBytes) : range;
      return selected ?? { offset: 0 };
    }, undefined, this.#actor(context));
    const offset = selected?.offset ?? 0;
    const length = selected?.length ?? opened.resource.sizeBytes - offset;
    return { resource: opened.resource, stream: opened.stream, offset, length, partial: selected !== undefined };
  }

  async put(context: DeviceContext, rawPath: string, source: Readable, size: number, conditions: { readonly ifMatch?: string; readonly ifNoneMatch?: string; readonly expectedSha256?: string }): Promise<{ readonly resource: Resource; readonly created: boolean; readonly conflict: boolean }> {
    this.#right(context, "write");
    if (!Number.isSafeInteger(size) || size < 0) throw new DeviceServiceError("limit");
    const segments = normalizeDavPath(rawPath);
    if (segments.length < 2) throw new DeviceServiceError("invalid_path");
    const parent = await this.#resolve(context, segments.slice(0, -1));
    if (parent.resource.type !== "folder") throw new DeviceServiceError("not_found");
    const filename = segments.at(-1) ?? "";
    const current = await this.#child(parent.resource.id, filename);
    if (current === undefined) {
      if (conditions.ifMatch !== undefined) throw new DeviceServiceError("precondition_failed");
      const resource = await this.#upload(context, parent.resource.id, filename, source, size, undefined, conditions.expectedSha256, undefined, true);
      return { resource, created: true, conflict: false };
    }
    if (current.type !== "file") throw new DeviceServiceError("conflict");
    const currentEtag = resourceEtag(current);
    if (conditions.ifMatch === undefined) throw new DeviceServiceError("precondition_required");
    if (conditions.ifMatch !== "*" && conditions.ifMatch !== currentEtag) {
      if (context.device.deviceKind === "pluto") throw new DeviceServiceError("precondition_failed");
      const conflictName = this.#conflictName(filename, context.device);
      const conflict = await this.#upload(context, parent.resource.id, conflictName, source, size, undefined, conditions.expectedSha256);
      await this.input.repository.recordConflict({ id: uuidv7(), deviceId: context.device.id, resourceId: current.id, conflictResourceId: conflict.id, baseEtag: conditions.ifMatch, currentEtag, state: "open", createdAt: new Date() });
      await this.#audit("sync.conflict.created", context.device.id, { resourceId: current.id, conflictResourceId: conflict.id, baseEtag: conditions.ifMatch, currentEtag }, this.#actor(context));
      return { resource: conflict, created: true, conflict: true };
    }
    if (conditions.ifNoneMatch === "*") throw new DeviceServiceError("precondition_failed");
    const resource = await this.#upload(context, parent.resource.id, filename, source, size, current.id, conditions.expectedSha256,
      conditions.ifMatch === "*" ? undefined : current.currentVersionId);
    return { resource, created: false, conflict: false };
  }

  async createResumableUpload(context: DeviceContext, input: { path: string; expectedSize: number; expectedSha256: string; idempotencyKey: string; ifMatch?: string; ifNoneMatch?: string }) {
    this.#right(context, "write");
    if (context.device.deviceKind !== "windows_sync") throw new DeviceServiceError("forbidden");
    if (!/^[a-f0-9]{64}$/.test(input.expectedSha256) || !/^[a-f0-9]{64}$/.test(input.idempotencyKey)) throw new DeviceServiceError("invalid_path");
    if(input.ifNoneMatch !== undefined && input.ifNoneMatch !== "*")throw new DeviceServiceError("invalid_body");
    const segments = normalizeDavPath(input.path);
    if (segments.length < 3) throw new DeviceServiceError("forbidden");
    const device = await this.#publicationDevice(context);
    const root = await this.#windowsRoot(device);
    const request: UploadPublicationRequest = {deviceId:device.id,rootId:root.id,requestPath:segments.join("/"),
      sizeBytes:String(input.expectedSize),sha256:input.expectedSha256,ifMatch:input.ifMatch ?? null,
      ifNoneMatch:input.ifNoneMatch === "*" ? "*" : null};
    const key = `sync-resume-${createHmac("sha256", this.#pepper).update(context.device.id).update("\0").update(input.idempotencyKey).digest("hex")}`;
    const existing = await this.input.files.findUploadByIdempotencyKey(key);
    if(existing?.publicationIntent !== undefined) {
      if(!sameUploadPublicationRequest(existing.publicationIntent,request))throw new DeviceServiceError("conflict");
      return this.inspectResumableUpload(context,existing.id);
    }
    const parent = (await this.#resolve({device}, segments.slice(0, -1))).resource;
    const filename = segments.at(-1) ?? "";
    if (existing !== undefined) {
      if (existing.parentId !== parent.id || existing.filename !== filename || existing.expectedSize !== input.expectedSize || existing.expectedSha256 !== input.expectedSha256) throw new DeviceServiceError("conflict");
      return this.inspectResumableUpload(context, existing.id);
    }
    const current = await this.#child(parent.id, filename);
    if (current !== undefined && (current.type !== "file" || input.ifNoneMatch === "*" || input.ifMatch !== resourceEtag(current))) throw new DeviceServiceError("precondition_failed");
    if (current === undefined && input.ifMatch !== undefined) throw new DeviceServiceError("precondition_failed");
    let upload;
    try {
      upload = await this.input.files.createUpload({ parentId: parent.id, filename, expectedSize: input.expectedSize, expectedSha256: input.expectedSha256, idempotencyKey: key, requireAbsent: current === undefined,
        ...(current === undefined ? {} : { overwriteResourceId: current.id, expectedVersionId: current.currentVersionId }), auditActor: this.#actor(context),
        publicationIntent:{...request,schema:"saturn.upload-intent.v1",deviceKind:"windows_sync",idempotencyKey:key,parentId:parent.id,
          name:current?.name ?? filename,targetId:current?.id ?? null,requireAbsent:current === undefined,
          expectedVersionId:current?.currentVersionId ?? null} });
    } catch (error) {
      if (error instanceof Error && error.message === "payload_too_large") throw new DeviceServiceError("payload_too_large");
      throw error;
    }
    return this.inspectResumableUpload(context, upload.id);
  }

  async #scopedUpload(context: DeviceContext, id: string, allowExpired = false) {
    this.#right(context, "write");
    if (context.device.deviceKind !== "windows_sync") throw new DeviceServiceError("forbidden");
    const upload = await this.input.files.getUpload(id);
    if (upload.auditActorType !== "device_token" || upload.auditActorId !== context.device.id) throw new DeviceServiceError("not_found");
    if(upload.publicationIntent !== undefined) {
      const device = await this.#publicationDevice(context);
      const root = await this.#windowsRoot(device);
      if(upload.publicationIntent.deviceId !== device.id || upload.publicationIntent.rootId !== root.id)throw new DeviceServiceError("not_found");
      // Historical success is authorized by the sealed root, not by claiming
      // that its original parent/file is still present at the old path.
      if(upload.status === "active" && upload.publicationReceipt !== undefined)return upload;
    }
    const parent = await this.input.files.getResource(upload.parentId);
    if (parent.status !== "active") throw new DeviceServiceError("not_found");
    const root = await this.#windowsRoot(context.device);
    let ancestor = parent;
    let scoped = ancestor.id === root.id;
    for (let depth = 0; !scoped && depth < 128; depth += 1) {
      if (ancestor.parentId === undefined) break;
      ancestor = await this.input.files.getResource(ancestor.parentId).catch(() => { throw new DeviceServiceError("forbidden"); });
      if (ancestor.status !== "active") throw new DeviceServiceError("forbidden");
      scoped = ancestor.id === root.id;
    }
    if (!scoped) throw new DeviceServiceError("forbidden");
    if (!allowExpired && upload.status !== "active" && upload.expiresAt <= new Date()) throw new DeviceServiceError("conflict");
    return upload;
  }

  async inspectResumableUpload(context: DeviceContext, id: string) {
    const upload = await this.#scopedUpload(context, id);
    return { id: upload.id, status: upload.status, receivedSize: upload.receivedSize, expectedSize: upload.expectedSize,
      ...(upload.status === "active" && upload.resourceId !== undefined ? { etag: resourceEtag(await this.input.files.getResource(upload.resourceId)) } : {}),
      receiptState:upload.publicationReceipt !== undefined ? "published" : upload.publicationIntent !== undefined ? "pending" : "legacy_unqualified",
      ...(upload.intentHash === undefined ? {} : {intentHash:upload.intentHash}),
      ...(upload.publicationReceipt === undefined ? {} : {publicationReceipt:upload.publicationReceipt}) };
  }

  async #publicationDevice(context: DeviceContext): Promise<DeviceRecord> {
    const device = await this.input.repository.getById(context.device.id);
    if(!this.input.options.enabled || device?.state !== "active" || device.tokenHash !== context.device.tokenHash
      || (device.expiresAt !== undefined && device.expiresAt <= new Date()))throw new DeviceServiceError("unauthorized");
    if(device.deviceKind !== "windows_sync" || !device.rights.write)throw new DeviceServiceError("forbidden");
    return device;
  }

  async cancelResumableUpload(context: DeviceContext, idempotencyKey: string) {
    this.#right(context, "write");
    if (context.device.deviceKind !== "windows_sync") throw new DeviceServiceError("forbidden");
    if (!/^[a-f0-9]{64}$/.test(idempotencyKey)) throw new DeviceServiceError("invalid_path");
    const key = `sync-resume-${createHmac("sha256", this.#pepper).update(context.device.id).update("\0").update(idempotencyKey).digest("hex")}`;
    const existing = await this.input.files.findUploadByIdempotencyKey(key);
    if (existing === undefined) return { status: "absent" };
    const upload = await this.#scopedUpload(context, existing.id, true);
    // A lost completion acknowledgement is already a durable file. Superseding
    // its checkpoint must never delete that file or any retained version.
    if (upload.status === "active") return { id: upload.id, status: "active" };
    await this.input.files.abandonUpload(upload.id);
    return { id: upload.id, status: "abandoned" };
  }

  async appendResumableUpload(context: DeviceContext, id: string, offset: number, length: number, source: Readable) {
    await this.#scopedUpload(context, id);
    await this.input.files.appendUpload(id, offset, length, source);
    return this.inspectResumableUpload(context, id);
  }

  async completeResumableUpload(context: DeviceContext, id: string) {
    await this.#scopedUpload(context, id);
    const fresh = await this.input.repository.getById(context.device.id);
    if (fresh?.state !== "active" || fresh.tokenHash !== context.device.tokenHash || (fresh.expiresAt !== undefined && fresh.expiresAt <= new Date())) throw new DeviceServiceError("unauthorized");
    try { await this.input.files.completeUpload(id,{deviceId:fresh.id,rootId:fresh.syncRootId ?? "",tokenHash:fresh.tokenHash}); }
    catch (error) { if (error instanceof UploadPreconditionError) throw new DeviceServiceError("precondition_failed"); throw error; }
    return this.inspectResumableUpload(context, id);
  }

  async createCollection(context: DeviceContext, rawPath: string): Promise<Resource> {
    this.#right(context, "write");
    const segments = normalizeDavPath(rawPath);
    if (segments.length < 2) throw new DeviceServiceError("invalid_path");
    const parent = await this.#resolve(context, segments.slice(0, -1));
    if (await this.#child(parent.resource.id, segments.at(-1) ?? "")) throw new DeviceServiceError("conflict");
    return this.input.files.createFolder(parent.resource.id, segments.at(-1) ?? "", this.#actor(context));
  }

  async move(context: DeviceContext, sourcePath: string, destinationPath: string, copy: boolean, overwrite: boolean): Promise<Resource> {
    this.#right(context, "move");
    const sourceSegments = normalizeDavPath(sourcePath);
    const destinationSegments = normalizeDavPath(destinationPath);
    if (sourceSegments.length < 2 || destinationSegments.length < 2 || sourceSegments[0] !== destinationSegments[0]) throw new DeviceServiceError("forbidden");
    const source = await this.#resolve(context, sourceSegments);
    if (source.resource.id === context.device.syncRootId) throw new DeviceServiceError("forbidden");
    const parent = await this.#resolve(context, destinationSegments.slice(0, -1));
    const name = destinationSegments.at(-1) ?? "";
    const existing = await this.#child(parent.resource.id, name);
    if (existing !== undefined) {
      if (!overwrite) throw new DeviceServiceError("precondition_failed");
      throw new DeviceServiceError("conflict");
    }
    const mutation = { parentId: parent.resource.id, name, idempotencyKey: `dav-${copy ? "copy" : "move"}-${uuidv7()}`, auditActor: this.#actor(context) };
    return copy ? this.input.files.copyResource(source.resource.id, mutation) : this.input.files.moveResource(source.resource.id, mutation);
  }

  async remove(context: DeviceContext, rawPath: string, now = new Date()): Promise<Resource> {
    this.#right(context, "delete");
    const segments = normalizeDavPath(rawPath);
    if (segments.length < 2) throw new DeviceServiceError("forbidden");
    const target = await this.#resolve(context, segments);
    if (target.resource.id === context.device.syncRootId) throw new DeviceServiceError("forbidden");
    const count = await this.#treeCount(target.resource);
    if (!(await this.input.repository.reserveDelete({ deviceId: context.device.id, itemCount: count, since: new Date(now.getTime() - this.input.options.deleteWindowMs), limit: this.input.options.deleteMaxItems, occurredAt: now }))) throw new DeviceServiceError("rate_limited");
    return this.input.files.trashResource(target.resource.id, { idempotencyKey: `dav-delete-${uuidv7()}`, auditActor: this.#actor(context) });
  }

  async #resolve(context: DeviceContext, segments: readonly string[]): Promise<{ readonly resource: Resource; readonly scopeId: string }> {
    if (context.device.deviceKind === "windows_sync" || context.device.deviceKind === "pluto") {
      let resource = context.device.deviceKind === "pluto" ? await this.#plutoRoot(context.device) : await this.#windowsRoot(context.device);
      if (segments[0] !== (context.device.deviceKind === "pluto" ? "pluto" : "sync") || segments[1] !== resource.name) throw new DeviceServiceError("not_found");
      for (const name of segments.slice(2)) {
        const child = await this.#child(resource.id, name);
        if (!child || child.status !== "active") throw new DeviceServiceError("not_found");
        resource = child;
      }
      return { resource, scopeId: context.device.syncRootId as string };
    }
    const alias = segments[0];
    if (alias === undefined) throw new DeviceServiceError("not_found");
    const scopeId = scopeAliases.get(alias);
    if (scopeId === undefined || !context.device.scopeIds.includes(scopeId)) throw new DeviceServiceError("not_found");
    let resource = await this.input.files.getResource(scopeId).catch(() => undefined);
    if (resource === undefined || resource.status !== "active") throw new DeviceServiceError("not_found");
    for (const name of segments.slice(1)) {
      resource = await this.#child(resource.id, name);
      if (resource === undefined || resource.status !== "active") throw new DeviceServiceError("not_found");
    }
    return { resource, scopeId };
  }

  async #child(parentId: string, name: string): Promise<Resource | undefined> {
    return this.input.files.findChildExact(parentId, name);
  }

  async #upload(context: DeviceContext, parentId: string, filename: string, source: Readable, size: number, overwriteResourceId?: string, expectedSha256?: string, expectedVersionId?: string, requireAbsent = false): Promise<Resource> {
    let upload;
    try {
      upload = await this.input.files.createUpload({ parentId, filename, expectedSize: size, ...(expectedSha256 === undefined ? {} : { expectedSha256 }), idempotencyKey: `dav-upload-${uuidv7()}`, ...(overwriteResourceId === undefined ? {} : { overwriteResourceId }),
        ...(expectedVersionId === undefined ? {} : { expectedVersionId }), requireAbsent, auditActor: this.#actor(context) });
    } catch (error) {
      if (error instanceof Error && error.message === "payload_too_large") throw new DeviceServiceError("payload_too_large");
      throw error;
    }
    let offset = 0;
    // Network chunks are commonly 16-64 KiB. Each storage append opens an SFTP
    // handle and commits a database offset: coalesce them into bounded writes.
    const buffer = Buffer.alloc(Math.max(1, Math.min(size, this.input.options.uploadChunkMaxBytes, 1024 * 1024)));
    let buffered = 0;
    const flush = async (): Promise<void> => {
      if (buffered === 0) return;
      await this.input.files.appendUpload(upload.id, offset, buffered, Readable.from(buffer.subarray(0, buffered)));
      offset += buffered;
      buffered = 0;
    };
    try {
      for await (const raw of source) {
        const value = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
        if (offset + buffered + value.length > size) throw new DeviceServiceError("invalid_body");
        for (let cursor = 0; cursor < value.length;) {
          const count = Math.min(buffer.length - buffered, value.length - cursor);
          value.copy(buffer, buffered, cursor, cursor + count);
          cursor += count;
          buffered += count;
          if (buffered === buffer.length) await flush();
        }
      }
      await flush();
      if (offset !== size) throw new DeviceServiceError("invalid_body");
      if (context.device.deviceKind === "pluto") {
        const currentDevice = await this.input.repository.getById(context.device.id);
        if (currentDevice?.state !== "active" || currentDevice.tokenHash !== context.device.tokenHash || (currentDevice.expiresAt !== undefined && currentDevice.expiresAt <= new Date())) throw new DeviceServiceError("unauthorized");
      }
      const resource = (await this.input.files.completeUpload(upload.id)).resource;
      if (context.device.deviceKind === "pluto") await this.input.files.limitVersions(resource.id, 10);
      return resource;
    } catch (error) {
      await this.input.files.abandonUpload(upload.id).catch(() => undefined);
      if (error instanceof UploadPreconditionError) throw new DeviceServiceError("precondition_failed");
      throw error;
    }
  }

  #conflictName(filename: string, device: DeviceRecord): string {
    const dot = filename.lastIndexOf(".");
    const stem = dot > 0 ? filename.slice(0, dot) : filename;
    const extension = dot > 0 ? filename.slice(dot) : "";
    const safeDevice = device.name.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "device";
    return `${stem} (conflict ${new Date().toISOString().slice(0, 10)} ${safeDevice}-${device.id.slice(0, 6)})${extension}`;
  }

  async #treeCount(resource: Resource): Promise<number> {
    if (resource.type === "file") return 1;
    let total = 1;
    for (let offset = 0; ; offset += 500) {
      const children = await this.input.files.listChildren(resource.id, offset, 500);
      for (const child of children) total += await this.#treeCount(child);
      if (total > this.input.options.deleteMaxItems || children.length < 500) return total;
    }
  }

  #right(context: DeviceContext, right: keyof DeviceRights): void {
    // Enforce again at use, including concurrent administrative policy changes.
    if(right!=="read"&&context.device.scopeIds.includes(ROOT_RESOURCE_ID))throw new DeviceServiceError("forbidden");
    if (context.device.deviceKind === "pluto" && (right === "move" || right === "delete")) throw new DeviceServiceError("forbidden");
    if (!context.device.rights[right]) throw new DeviceServiceError("forbidden");
  }

  async readerResolve(context:DeviceContext,path:string):Promise<Resource>{
    this.#right(context,"read");
    if(context.device.rights.write||context.device.rights.move||context.device.rights.delete)throw new DeviceServiceError("forbidden");
    const parts=logicalResourcePath(path);
    if(context.device.scopeIds.includes(ROOT_RESOURCE_ID)){
      try{return await this.input.files.resolveResourcePath(parts.slice(1));}
      catch{throw new DeviceServiceError("not_found");}
    }
    if(parts.length<2)throw new DeviceServiceError("forbidden");
    return (await this.#resolve(context,parts.slice(1))).resource;
  }

  async readerPage(context:DeviceContext,path:string,cursor:string|undefined,limit=100){
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw new DeviceServiceError("invalid_path");
    const resource=await this.readerResolve(context,path);
    if(resource.type!=="folder")throw new DeviceServiceError("not_found");
    let offset=0;
    if(cursor!==undefined){
      try{
        if(cursor.length>2048)throw new Error("cursor");
        const parts=cursor.split("."),body=parts[0],signatureText=parts[1];
        if(parts.length!==2||body===undefined||signatureText===undefined)throw new Error("cursor");
        const signature=Buffer.from(signatureText,"base64url");
        const expected=createHmac("sha256",this.#pepper).update("resource-reader-cursor\0").update(body).digest();
        if(signature.length!==expected.length||!timingSafeEqual(signature,expected))throw new Error("cursor");
        const value=JSON.parse(Buffer.from(body,"base64url").toString("utf8")) as {device:string;path:string;etag:string;offset:number;expires:number};
        if(value.device!==context.device.id||value.path!==path||value.etag!==resourceEtag(resource)||!Number.isSafeInteger(value.expires)||value.expires<Date.now()
          ||!Number.isSafeInteger(value.offset)||value.offset<0)throw new Error("cursor");offset=value.offset;
      }catch{throw new DeviceServiceError("invalid_path");}
    }
    const entries=await this.input.files.listChildren(resource.id,offset,limit+1);
    let next:string|null=null;
    if(entries.length>limit){
      const body=Buffer.from(JSON.stringify({device:context.device.id,path,etag:resourceEtag(resource),offset:offset+limit,expires:Date.now()+15*60_000})).toString("base64url");
      next=body+"."+createHmac("sha256",this.#pepper).update("resource-reader-cursor\0").update(body).digest("base64url");
    }
    return {schema:"saturn.resource-reader.v1",entries:entries.slice(0,limit).map(entry=>readerMetadata(entry,path+"/"+entry.name)),next_cursor:next};
  }

  async readerContent(context:DeviceContext,path:string,range?:string,ifRange?:string):Promise<DavRead>{
    const resource=await this.readerResolve(context,path);
    if(resource.type!=="file")throw new DeviceServiceError("not_found");
    let selected:{offset:number;length:number}|undefined;
    const opened=await this.input.files.openDownload(resource.id,current=>{
      selected=readerRange(current,range,ifRange);return selected??{offset:0};
    },undefined,this.#actor(context));
    return {resource:opened.resource,stream:opened.stream,offset:selected?.offset??0,
      length:selected?.length??opened.resource.sizeBytes,partial:selected!==undefined};
  }

  #actor(context: DeviceContext) { return { type: "device_token", id: context.device.id }; }

  async #audit(action: string, subjectId: string, details: Readonly<Record<string, unknown>>, actor = { type: "owner_session", id: "owner" }): Promise<void> {
    await this.input.audit?.write({ actorType: actor.type, actorId: actor.id, action, outcome: "success", correlationId: `${action}:${uuidv7()}`, details: { subjectId, ...details } });
  }
}
