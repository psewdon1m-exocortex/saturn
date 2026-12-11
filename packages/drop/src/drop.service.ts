import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Readable } from "node:stream";
import type { AuditSink } from "@saturn/audit";
import { DROP_POINT_RESOURCE_ID } from "@saturn/file-core";
import { normalizeStorageName } from "@saturn/storage";
import { v7 as uuidv7 } from "uuid";
import type { DropBufferStore } from "./buffer-store.js";
import type {
  DropCompletion,
  DropChallenge,
  DropFileGateway,
  DropNotificationSink,
  DropOptions,
  DropRepository,
  DropSession,
  DropSessionValidationInput,
  DropUploadCreateInput,
  DropUploadStatus,
  NewDropSession,
  TelegramIdentity,
} from "./types.js";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export class DropServiceError extends Error {
  readonly code: "invalid_code" | "rate_limited" | "invalid_session" | "csrf_rejected" | "not_bound" | "not_found" | "payload_too_large" | "quota_exhausted";

  constructor(code: DropServiceError["code"]) {
    super(code === "rate_limited"
      ? "Drop access is temporarily unavailable"
      : code === "not_found" ? "Drop upload not found" : "Drop request was not accepted");
    this.code = code;
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function secureEqual(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left, "utf8").digest();
  const rightDigest = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function opaqueToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(value);
}

function code(length: number): string {
  const bytes = randomBytes(length);
  let value = "";
  for (const byte of bytes) {
    const symbol = CROCKFORD[byte & 31];
    if (symbol === undefined) throw new Error("Drop code alphabet is invalid");
    value += symbol;
  }
  return value;
}

function displayCode(value: string): string {
  return value.match(/.{1,4}/g)?.join("-") ?? value;
}

function normalizeCode(value: string, length: number): string | undefined {
  const normalized = value.toUpperCase().replace(/[\s-]/g, "");
  return normalized.length === length && new RegExp(`^[${CROCKFORD}]+$`).test(normalized) ? normalized : undefined;
}

function validateIdentity(identity: TelegramIdentity): void {
  if (!/^[1-9]\d{0,18}$/.test(identity.userId) || !/^-?[1-9]\d{0,18}$/.test(identity.chatId)) {
    throw new Error("Telegram identity is invalid");
  }
  if (identity.displayName !== undefined && (identity.displayName.length > 256 || /[\r\n]/.test(identity.displayName))) {
    throw new Error("Telegram display name is invalid");
  }
}

function validateIdempotencyKey(value: string): string {
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(value)) throw new Error("Drop idempotency key is invalid");
  return value;
}

export class DropService {
  readonly #uploadLocks = new Map<string, Promise<unknown>>();
  readonly #repository: DropRepository;
  readonly #files: DropFileGateway;
  readonly #pepper: Buffer;
  readonly #options: DropOptions;
  readonly #audit: AuditSink | undefined;
  readonly #buffer: DropBufferStore | undefined;
  #notifications: DropNotificationSink | undefined;

  constructor(input: {
    readonly repository: DropRepository;
    readonly files: DropFileGateway;
    readonly pepper: string;
    readonly options: DropOptions;
    readonly audit?: AuditSink;
    readonly notifications?: DropNotificationSink;
    readonly buffer?: DropBufferStore;
  }) {
    if (input.pepper.length < 32 || /[\r\n]/.test(input.pepper)) throw new Error("Drop pepper is invalid");
    this.#repository = input.repository;
    this.#files = input.files;
    this.#pepper = Buffer.from(input.pepper, "utf8");
    this.#options = input.options;
    this.#audit = input.audit;
    this.#notifications = input.notifications;
    this.#buffer = input.buffer;
  }

  setNotificationSink(value: DropNotificationSink): void {
    this.#notifications = value;
  }

  #hmac(label: string, value: string): string {
    return createHmac("sha256", this.#pepper).update(label).update("\0").update(value).digest("hex");
  }

  #sourceHash(sourceIp: string): string {
    return this.#hmac("drop-source-ip", sourceIp.slice(0, 128));
  }

  #userAgentHash(userAgent: string): string {
    return this.#hmac("drop-user-agent", userAgent.slice(0, 1024));
  }

  issueDropCode(now = new Date()): Promise<DropChallenge> {
    return this.#issueDropCode(undefined, now);
  }

  issueDropCodeForGryphon(identity: TelegramIdentity, now = new Date()): Promise<DropChallenge> {
    validateIdentity(identity);
    return this.#issueDropCode(identity, now);
  }

  async #issueDropCode(identity: TelegramIdentity | undefined, now: Date): Promise<DropChallenge> {
    const { maximumItems, maximumFileBytes } = await this.#files.getUploadLimits();
    const raw = code(8);
    const expiresAt = new Date(now.getTime() + this.#options.codeTtlMs);
    const created = await this.#repository.createDropChallenge({
      id: uuidv7(),
      codeHash: this.#hmac("drop-code", raw),
      ...(identity === undefined ? {} : { identity }),
      createdAt: now,
      expiresAt,
      maxFiles: maximumItems,
      maxBytes: maximumFileBytes,
    });
    if (!created) throw new DropServiceError("not_bound");
    await this.#auditEvent("drop.challenge.created", "success", `drop-code:${uuidv7()}`, {
      source: identity === undefined ? "owner" : "telegram",
      ...(identity === undefined ? {} : { telegramUserId: identity.userId }),
    });
    return { code: displayCode(raw), url: new URL("/drop", this.#options.publicOrigin).toString(), expiresAt };
  }

  async redeem(rawCode: string, sourceIp: string, userAgent: string, now = new Date()): Promise<NewDropSession> {
    const sourceIpHash = this.#sourceHash(sourceIp);
    const attempt = await this.#repository.beginDropAttempt({
      sourceIpHash,
      since: new Date(now.getTime() - this.#options.failureWindowMs),
      sourceLimit: this.#options.failureLimit,
      globalLimit: this.#options.globalFailureLimit,
      occurredAt: now,
    });
    if (attempt === undefined) {
      await this.#notifications?.securityAlert().catch(() => undefined);
      await this.#auditEvent("drop.redeem", "denied", `drop-rate:${uuidv7()}`, { reason: "rate_limited" });
      await this.#failureDelay();
      throw new DropServiceError("rate_limited");
    }
    const normalized = normalizeCode(rawCode, 8);
    if (normalized === undefined) {
      await this.#failedRedeem(attempt, now);
      throw new DropServiceError("invalid_code");
    }
    const token = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(32).toString("base64url");
    const { maximumItems, maximumFileBytes } = await this.#files.getUploadLimits();
    const value = await this.#repository.redeemDropChallenge({
      codeHash: this.#hmac("drop-code", normalized),
      tokenHash: sha256(token),
      csrfHash: sha256(csrfToken),
      userAgentHash: this.#userAgentHash(userAgent),
      sessionId: uuidv7(),
      now,
      expiresAt: new Date(now.getTime() + this.#options.sessionTtlMs),
      maxFiles: maximumItems,
      maxBytes: maximumFileBytes,
    });
    if (value === undefined) {
      await this.#failedRedeem(attempt, now);
      throw new DropServiceError("invalid_code");
    }
    await this.#repository.finishDropAttempt(attempt, "success", now);
    await this.#auditEvent("drop.redeem", "success", `drop-session:${value.id}`, { sessionId: value.id });
    return { token, csrfToken, session: value };
  }

  async #failedRedeem(attempt: string, now: Date): Promise<void> {
    await this.#repository.finishDropAttempt(attempt, "failure", now);
    await this.#auditEvent("drop.redeem", "denied", `drop-failure:${uuidv7()}`, { reason: "invalid_code" });
    await this.#failureDelay();
  }

  async #failureDelay(): Promise<void> {
    const delayMs = this.#options.failureDelayMs ?? 250;
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  async validateSession(input: DropSessionValidationInput): Promise<DropSession> {
    if (!opaqueToken(input.token)) throw new DropServiceError("invalid_session");
    let value = await this.#repository.touchDropSession(
      sha256(input.token),
      this.#userAgentHash(input.userAgent),
      input.now ?? new Date(),
    );
    if (value === undefined && input.allowExpiredUploadId !== undefined && this.#repository.getContinuationSession !== undefined) {
      value = await this.#repository.getContinuationSession(sha256(input.token), this.#userAgentHash(input.userAgent), input.allowExpiredUploadId, input.now ?? new Date());
    }
    if (value === undefined) throw new DropServiceError("invalid_session");
    if (input.isMutation) {
      let origin: string;
      try {
        origin = input.origin === undefined ? "" : new URL(input.origin).origin;
      } catch {
        throw new DropServiceError("csrf_rejected");
      }
      if (origin !== new URL(this.#options.publicOrigin).origin
        || input.csrfCookie === undefined
        || input.csrfHeader === undefined
        || !opaqueToken(input.csrfCookie)
        || !secureEqual(input.csrfCookie, input.csrfHeader)
        || !secureEqual(sha256(input.csrfCookie), value.csrfHash)) {
        throw new DropServiceError("csrf_rejected");
      }
    }
    return value;
  }

  revokeSession(token: string, now = new Date()): Promise<void> {
    return opaqueToken(token) ? this.#repository.revokeDropSession(sha256(token), now) : Promise.resolve();
  }

  async revokeGryphonAccess(identity: TelegramIdentity, now = new Date()): Promise<{ readonly sessions: number; readonly challenges: number }> {
    validateIdentity(identity);
    const result = await this.#repository.revokeDropAccess(identity, now);
    await this.#auditEvent("drop.access.revoked", "success", `drop-revoke:${uuidv7()}`, { telegramUserId: identity.userId, ...result });
    return result;
  }

  async createUpload(session: DropSession, input: DropUploadCreateInput): Promise<DropUploadStatus> {
    const filename = normalizeStorageName(input.filename);
    const expectedSha256 = input.expectedSha256?.toLowerCase();
    const limits = await this.#files.getUploadLimits();
    if (!Number.isSafeInteger(input.expectedSize) || input.expectedSize < 0) throw new Error("Drop upload size is invalid");
    if (expectedSha256 !== undefined && !/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error("Drop upload checksum is invalid");
    const now = input.now ?? new Date();
    let refuseNewReservation = false;
    if (this.#buffer !== undefined && this.#repository.bufferReservedBytes !== undefined) {
      await this.#buffer.initialize();
      const capacity = await this.#buffer.capacity(await this.#repository.bufferReservedBytes(), input.expectedSize);
      refuseNewReservation = capacity.state === "refusing";
    }
    const reservation = await this.#repository.reserveUpload({
      id: uuidv7(),
      sessionId: session.id,
      channelId: session.channelId,
      clientKeyHash: this.#hmac("drop-upload-idempotency", validateIdempotencyKey(input.idempotencyKey)),
      filename,
      expectedSize: input.expectedSize,
      ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
      now,
      refuseNewReservation,
      transferLimits: limits,
      ...(this.#buffer === undefined ? {} : {
        continuationUntil: new Date(now.getTime() + (this.#options.continuationTtlMs ?? 24 * 60 * 60 * 1_000)),
        globalMaxBytes: await this.#buffer.reservationLimitBytes(),
      }),
    }).catch((error: unknown) => {
      if (error instanceof Error && error.message === "Drop file exceeds the transfer size limit") throw new DropServiceError("payload_too_large");
      if (error instanceof Error && /quota/i.test(error.message)) throw new DropServiceError("quota_exhausted");
      throw error;
    });
    // Serialize admission with append/cancel/replay across processes. A lost
    // reply is not proof that core creation or buffer initialization rolled back.
    // Keep the original ID and quota until explicit, safe cancellation.
    return this.#withUploadLock(reservation.value.id, async () => {
      let mapping = await this.#mapped(session.channelId, reservation.value.id);
      if (mapping.state !== "reserved") return this.#buffer === undefined ? this.#status(mapping) : this.#bufferStatus(mapping, session.expiresAt);
      if (this.#buffer !== undefined && this.#repository.initializeBufferedUpload !== undefined) {
        const localPath = this.#buffer.relativePath(mapping.id);
        await this.#buffer.createReserved(localPath);
        mapping = await this.#repository.initializeBufferedUpload(
          session.channelId,
          mapping.id,
          localPath,
          mapping.continuationUntil ?? new Date(mapping.createdAt.getTime() + (this.#options.continuationTtlMs ?? 24 * 60 * 60 * 1_000)),
          now,
        );
        return this.#bufferStatus(mapping, session.expiresAt);
      }
      const parentId = await this.#dateFolder(mapping.createdAt, mapping.sessionId);
      const core = await this.#files.createUpload({
        parentId,
        filename,
        expectedSize: input.expectedSize,
        ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
        idempotencyKey: `drop:${mapping.id}`,
        auditActor: { type: "drop_session", id: mapping.sessionId },
      });
      mapping = await this.#repository.attachUpload(session.channelId, mapping.id, core.id);
      return await this.#status(mapping);
    });
  }

  async inspectUpload(session: DropSession, id: string): Promise<DropUploadStatus> {
    const mapping = await this.#mapped(session.channelId, id);
    if (this.#buffer !== undefined && mapping.localPath !== undefined) return this.#bufferStatus(mapping, session.expiresAt);
    return this.#status(mapping);
  }

  async listUploads(session: DropSession): Promise<readonly DropUploadStatus[]> {
    if (this.#repository.listDropUploads === undefined) return [];
    return (await this.#repository.listDropUploads(session.channelId)).map((mapping) => this.#bufferStatus(mapping, session.expiresAt));
  }

  async bufferCapacity() {
    if (this.#buffer === undefined || this.#repository.bufferReservedBytes === undefined) return undefined;
    return this.#buffer.capacity(await this.#repository.bufferReservedBytes());
  }

  uploadLimits() {
    return this.#files.getUploadLimits();
  }

  async appendUpload(session: DropSession, id: string, offset: number, contentLength: number, source: Readable): Promise<DropUploadStatus> {
    return this.#withUploadLock(id, () => this.#appendUpload(session, id, offset, contentLength, source));
  }

  async #appendUpload(session: DropSession, id: string, offset: number, contentLength: number, source: Readable): Promise<DropUploadStatus> {
    const mapping = await this.#mapped(session.channelId, id);
    if (this.#buffer !== undefined && mapping.localPath !== undefined && this.#repository.advanceBufferedUpload !== undefined) {
      if (mapping.state !== "uploading") throw new Error("Drop upload is not writable");
      if (offset !== (mapping.receivedSize ?? 0) || offset + contentLength > mapping.expectedSize) throw new Error("Drop upload offset is invalid");
      try {
        const written = await this.#buffer.append(mapping.localPath, offset, contentLength, source);
        const updated = await this.#repository.advanceBufferedUpload(session.channelId, id, offset, written, new Date());
        return this.#bufferStatus(updated, session.expiresAt);
      } catch (error) {
        // Re-read the acknowledged offset in case the database committed but its response was lost.
        const current = await this.#mapped(session.channelId, id);
        await this.#buffer.truncate(mapping.localPath, current.receivedSize ?? 0);
        throw error;
      }
    }
    if (mapping.uploadId === undefined || mapping.state === "completed") throw new Error("Drop upload is not writable");
    await this.#files.appendUpload(mapping.uploadId, offset, contentLength, source);
    return this.#status(mapping);
  }

  async completeUpload(session: DropSession, id: string, now = new Date()): Promise<DropCompletion> {
    return this.#withUploadLock(id, () => this.#completeUpload(session, id, now));
  }

  async #completeUpload(session: DropSession, id: string, now: Date): Promise<DropCompletion> {
    const mapping = await this.#mapped(session.channelId, id);
    if (this.#buffer !== undefined && mapping.localPath !== undefined && this.#repository.markUploadBuffered !== undefined) {
      if (["buffered", "transferring", "verifying", "stored"].includes(mapping.state) && mapping.actualSha256 !== undefined) {
        return { upload: this.#bufferStatus(mapping, session.expiresAt), filename: mapping.filename, sizeBytes: mapping.expectedSize, sha256: mapping.actualSha256 };
      }
      if (mapping.state !== "uploading") throw new Error("Drop upload cannot be completed in its current state");
      if ((mapping.receivedSize ?? 0) !== mapping.expectedSize) throw new Error("Drop upload is incomplete");
      const digest = await this.#buffer.digest(mapping.localPath);
      if (digest.bytes !== mapping.expectedSize || (mapping.expectedSha256 !== undefined && mapping.expectedSha256 !== digest.sha256)) {
        await this.#repository.markUploadFailed?.(mapping.id, "checksum_mismatch", now);
        throw new Error("Drop upload checksum did not match");
      }
      const buffered = await this.#repository.markUploadBuffered(session.channelId, mapping.id, digest.sha256, now);
      await this.#auditEvent("drop.upload.buffered", "success", `drop-upload:${mapping.id}`, { sessionId: session.id, channelId: session.channelId, uploadId: mapping.id, sizeBytes: digest.bytes });
      return { upload: this.#bufferStatus(buffered, session.expiresAt), filename: mapping.filename, sizeBytes: digest.bytes, sha256: digest.sha256 };
    }
    if (mapping.state === "stored" && mapping.actualSha256 !== undefined) {
      return { upload: this.#bufferStatus(mapping, session.expiresAt), filename: mapping.filename, sizeBytes: mapping.expectedSize, sha256: mapping.actualSha256 };
    }
    if (mapping.uploadId === undefined) throw new Error("Drop upload is incomplete");
    const completed = await this.#files.completeUpload(mapping.uploadId);
    await this.#repository.completeDropUpload(session.channelId, mapping.id, completed.resource.id, now);
    if (session.telegramUserId !== undefined && session.telegramChatId !== undefined) {
      const identity = { userId: session.telegramUserId, chatId: session.telegramChatId };
      await this.#notifications?.uploadCompleted(identity, mapping.id, completed.resource.name, completed.resource.sizeBytes).catch(() => undefined);
    }
    await this.#auditEvent("drop.upload.completed", "success", `drop-upload:${mapping.id}`, {
      sessionId: session.id,
      channelId: session.channelId,
      uploadId: mapping.id,
      resourceId: completed.resource.id,
      sizeBytes: completed.resource.sizeBytes,
    });
    return {
      upload: await this.#status(await this.#mapped(session.channelId, id)),
      filename: completed.resource.name,
      sizeBytes: completed.resource.sizeBytes,
      sha256: completed.resource.sha256 ?? "",
    };
  }

  async cancelUpload(session: DropSession, id: string, now = new Date()): Promise<DropUploadStatus> {
    return this.#withUploadLock(id, () => this.#cancelUpload(session, id, now));
  }

  async #cancelUpload(session: DropSession, id: string, now: Date): Promise<DropUploadStatus> {
    if (this.#repository.cancelDropUpload === undefined) throw new Error("Buffered Drop cancellation is unavailable");
    const current = await this.#mapped(session.channelId, id);
    const cancelled = await this.#repository.cancelDropUpload(session.channelId, id, now);
    if (current.localPath !== undefined && this.#buffer !== undefined) {
      try { await this.#buffer.delete(current.localPath); await this.#repository.releaseBuffer?.(id); }
      catch { /* Cleanup worker retries; quota remains reserved. */ }
    }
    await this.#auditEvent("drop.upload.cancelled", "success", `drop-cancel:${id}`, { sessionId: session.id, channelId: session.channelId, uploadId: id });
    return this.#bufferStatus(cancelled, session.expiresAt);
  }

  async #mapped(channelId: string, id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new DropServiceError("not_found");
    const mapping = await this.#repository.getDropUpload(channelId, id);
    if (mapping === undefined) throw new DropServiceError("not_found");
    return mapping;
  }

  async #withUploadLock<T>(id: string, action: () => Promise<T>): Promise<T> {
    if (this.#repository.withUploadLock !== undefined) return this.#repository.withUploadLock(id, action);
    const previous = this.#uploadLocks.get(id) ?? Promise.resolve();
    const execution = previous.catch(() => undefined).then(action);
    this.#uploadLocks.set(id, execution);
    try { return await execution; }
    finally { if (this.#uploadLocks.get(id) === execution) this.#uploadLocks.delete(id); }
  }

  async #status(mapping: Awaited<ReturnType<DropRepository["getDropUpload"]>> & {}) : Promise<DropUploadStatus> {
    if (mapping.uploadId === undefined) throw new Error("Drop upload has no core session");
    const core = await this.#files.getUpload(mapping.uploadId);
    return {
      id: mapping.id,
      state: mapping.state,
      expectedSize: core.expectedSize,
      receivedSize: core.receivedSize,
      expiresAt: core.expiresAt,
      completed: mapping.state === "completed" || mapping.state === "stored" || core.status === "active",
      filename: mapping.filename,
      ...(mapping.failureCode === undefined ? {} : { failureCode: mapping.failureCode }),
    };
  }

  #bufferStatus(mapping: Awaited<ReturnType<DropRepository["getDropUpload"]>> & {}, sessionExpiresAt: Date): DropUploadStatus {
    return {
      id: mapping.id,
      state: mapping.state,
      expectedSize: mapping.expectedSize,
      receivedSize: mapping.receivedSize ?? (mapping.state === "stored" || mapping.state === "completed" ? mapping.expectedSize : 0),
      expiresAt: mapping.continuationUntil ?? sessionExpiresAt,
      completed: mapping.state === "stored" || mapping.state === "completed",
      filename: mapping.filename,
      ...(mapping.failureCode === undefined ? {} : { failureCode: mapping.failureCode }),
    };
  }

  async #dateFolder(now: Date, sessionId: string): Promise<string> {
    const name = `${String(now.getUTCFullYear()).padStart(4, "0")}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-${String(now.getUTCDate()).padStart(2, "0")}`;
    for (let offset = 0; ; offset += 500) {
      const children = await this.#files.listChildren(DROP_POINT_RESOURCE_ID, offset, 500);
      const found = children.find((item) => item.type === "folder" && item.name === name);
      if (found !== undefined) return found.id;
      if (children.length < 500) break;
    }
    try {
      return (await this.#files.createFolder(DROP_POINT_RESOURCE_ID, name, { type: "drop_session", id: sessionId })).id;
    } catch (error) {
      for (let offset = 0; ; offset += 500) {
        const children = await this.#files.listChildren(DROP_POINT_RESOURCE_ID, offset, 500);
        const found = children.find((item) => item.type === "folder" && item.name === name);
        if (found !== undefined) return found.id;
        if (children.length < 500) throw error;
      }
    }
  }

  async #auditEvent(action: string, outcome: "success" | "denied" | "failure", correlationId: string, details: Readonly<Record<string, unknown>>): Promise<void> {
    await this.#audit?.write({ actorType: "drop", actorId: "drop", action, outcome, correlationId, details }).catch(() => undefined);
  }
}
