import { Readable } from "node:stream";
import { createDownloadArchive, downloadTreeFingerprint } from "@saturn/archive";
import { downloadEtag, validatedRange } from "./download-http.js";
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Head,
  Headers,
  HttpCode,
  Inject,
  Optional,
  Param,
  PayloadTooLargeException,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from "@nestjs/common";
import { detectContentType, FolderArchiveLimitError, ROOT_RESOURCE_ID, type FileService, type Resource, type UploadLimits } from "@saturn/file-core";
import type { SaturnConfig } from "@saturn/config";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { OwnerTokenGuard } from "./owner-token.guard.js";
import { OWNER_SESSION, type AuthenticatedOwnerRequest } from "./owner-token.guard.js";
import { APP_CONFIG, FILE_SERVICE, GUARDED_RUNTIME } from "./tokens.js";
import type { GuardedRuntime } from "../../../packages/sync/src/guarded-runtime.js";
import { guardedOwnerInput } from "./guarded-owner-context.js";
import { SaturnApiExceptionFilter } from "./saturn-api-exception.filter.js";
import { TransferMonitorService } from "./transfer-monitor.service.js";
import { awaitTransferRunnable } from "./transfer-request.js";

const folderSchema = z.object({
  parentId: z.uuid().optional(),
  name: z.string().min(1).max(255),
}).strict();
const uploadSchema = z.object({
  parentId: z.uuid().optional(),
  filename: z.string().min(1).max(255),
  expectedSize: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  overwriteResourceId: z.uuid().optional(),
}).strict();
const moveSchema = z.object({ parentId: z.uuid(), name: z.string().min(1).max(255).optional() }).strict();
const copySchema = moveSchema;
const resolveFolderSchema = z.object({
  rootId: z.uuid().default(ROOT_RESOURCE_ID),
  path: z.string().max(4_096).default(""),
}).strict();

function requiredHeader(value: string | undefined, name: string): string {
  if (value === undefined || !value.trim()) throw new Error(`${name} is invalid`);
  return value;
}

function integerHeader(value: string | undefined, name: string): number {
  const parsed = Number(requiredHeader(value, name));
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${name} is invalid`);
  return parsed;
}

export function parseRange(value: string | undefined, size: number): { readonly offset: number; readonly length?: number; readonly partial: boolean } {
  if (value === undefined) return { offset: 0, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (match === null || (match[1] === "" && match[2] === "") || size === 0) throw new Error("Range is invalid");
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix < 1) throw new Error("Range is invalid");
    const length = Math.min(suffix, size);
    return { offset: size - length, length, partial: true };
  }
  const offset = Number(match[1]);
  const requestedEnd = match[2] === "" ? size - 1 : Number(match[2]);
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(requestedEnd) || offset < 0 || offset >= size || requestedEnd < offset) {
    throw new Error("Range is invalid");
  }
  const end = Math.min(requestedEnd, size - 1);
  return { offset, length: end - offset + 1, partial: true };
}

const previewMimeTypes = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/svg+xml",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/yaml",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/flac",
  "audio/mp4",
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
]);

async function previewMime(resource: Resource, files: FileService): Promise<string | undefined> {
  const stored = resource.mimeType ?? "application/octet-stream";
  if (previewMimeTypes.has(stored)) return stored;
  if (stored !== "application/octet-stream") return undefined;
  const probeLength = Math.min(resource.sizeBytes, 64 * 1024);
  const chunks: Buffer[] = [];
  if (probeLength > 0) {
    const probe = await files.openDownload(resource.id, 0, probeLength);
    for await (const chunk of probe.stream as AsyncIterable<unknown>) {
      if (typeof chunk === "string" || chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
      else throw new Error("Preview probe returned an invalid chunk");
    }
  }
  const detected = await detectContentType(resource.name, Buffer.concat(chunks));
  return previewMimeTypes.has(detected) ? detected : undefined;
}

function contentDisposition(disposition: "attachment" | "inline", filename: string): string {
  const fallback = filename.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 180) || "download";
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

@Controller()
@UseGuards(OwnerTokenGuard)
@UseFilters(SaturnApiExceptionFilter)
export class FileController {
  constructor(
    @Inject(FILE_SERVICE) private readonly files: FileService,
    @Inject(APP_CONFIG) private readonly config: SaturnConfig,
    @Inject(TransferMonitorService) private readonly transfers: TransferMonitorService,
    @Optional() @Inject(GUARDED_RUNTIME) private readonly guarded?: GuardedRuntime,
  ) {}

  #isVolt(resource: { readonly storagePath: string }): boolean {
    return resource.storagePath === "# volt" || resource.storagePath.startsWith("# volt/");
  }

  #requireRecentProof(resource: { readonly storagePath: string }, request: AuthenticatedOwnerRequest): void {
    if (!this.#isVolt(resource)) return;
    const session = request[OWNER_SESSION];
    if (session !== undefined && session.reauthenticatedAt.getTime() < Date.now() - this.config.auth.reauthTtlMs) {
      throw new ForbiddenException({ code: "reauth_required" });
    }
  }

  #assertDownloadSize(resource: Resource, maximumBytes: number): void {
    if (resource.sizeBytes > maximumBytes) {
      throw new PayloadTooLargeException({ code: "payload_too_large", message: "The file exceeds the configured transfer size limit." });
    }
  }

  async #folderArchiveEntries(folder: Resource, { maximumItems, maximumFileBytes }: UploadLimits): Promise<{ readonly entries: readonly { readonly resource: Resource; readonly path: string }[]; readonly totalBytes: number }> {
    const entries: Array<{ readonly resource: Resource; readonly path: string }> = [];
    let totalBytes = 0;
    const children = new Map<string, Resource[]>();
    for (const resource of await this.files.readFolderDescendants(folder.id, maximumItems)) {
      const parent = resource.parentId;
      if (parent === undefined) throw new Error("Archive member has no parent");
      const page = children.get(parent) ?? []; page.push(resource); children.set(parent, page);
    }
    const visit = (parentId: string, prefix: string): void => {
        for (const resource of children.get(parentId) ?? []) {
          const archivePath = `${prefix}${resource.name}${resource.type === "folder" ? "/" : ""}`;
          entries.push({ resource, path: archivePath });
          if (resource.type === "file") {
            totalBytes += resource.sizeBytes;
            if (totalBytes > maximumFileBytes) throw new FolderArchiveLimitError("size");
          } else {
            visit(resource.id, archivePath);
          }
        }
    };
    visit(folder.id, `${folder.name}/`);
    return { entries, totalBytes };
  }

  @Get("resources/:id")
  getResource(@Param("id") id: string) {
    return this.files.getResource(id);
  }

  @Get("folders/:id/children")
  listChildren(
    @Param("id") id: string,
    @Query("offset") rawOffset?: string,
    @Query("limit") rawLimit?: string,
  ) {
    const offset = rawOffset === undefined ? 0 : Number(rawOffset);
    const limit = rawLimit === undefined ? 100 : Number(rawLimit);
    return this.files.listChildren(id, offset, limit);
  }

  @Get("folders/resolve")
  resolveFolder(@Query() query: unknown) {
    const input = resolveFolderSchema.parse(query);
    const segments = input.path === "" ? [] : input.path.split("/");
    return this.files.resolveFolderPath(segments, input.rootId);
  }

  @Get("trash")
  listTrash(@Query("offset") rawOffset?: string, @Query("limit") rawLimit?: string) {
    return this.files.listTrash(rawOffset === undefined ? 0 : Number(rawOffset), rawLimit === undefined ? 100 : Number(rawLimit));
  }

  @Post("folders")
  createFolder(@Body() body: unknown, @Req() request: AuthenticatedOwnerRequest, @Headers("idempotency-key") key?: string) {
    const input = folderSchema.parse(body);
    const action = () => this.files.createFolder(input.parentId ?? ROOT_RESOURCE_ID, input.name);
    return this.guarded ? this.guarded.ownerAction(guardedOwnerInput(request, this.config), action, key) : action();
  }

  @Post("uploads")
  async createUpload(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: AuthenticatedOwnerRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const input = uploadSchema.parse(body);
    const policyResource = input.overwriteResourceId === undefined
      ? await this.files.getResource(input.parentId ?? ROOT_RESOURCE_ID)
      : await this.files.getResource(input.overwriteResourceId);
    this.#requireRecentProof(policyResource, request);
    const upload = await this.files.createUpload({
      filename: input.filename,
      expectedSize: input.expectedSize,
      ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
      ...(input.expectedSha256 === undefined ? {} : { expectedSha256: input.expectedSha256 }),
      ...(input.overwriteResourceId === undefined ? {} : { overwriteResourceId: input.overwriteResourceId }),
      idempotencyKey: requiredHeader(idempotencyKey, "Idempotency-Key"),
    });
    reply.status(201).header("Location", `/api/v1/uploads/${upload.id}`);
    return upload;
  }

  @Head("uploads/:id")
  async inspectUpload(@Param("id") id: string, @Res() reply: FastifyReply): Promise<void> {
    const upload = await this.files.getUpload(id);
    reply
      .header("Upload-Offset", upload.receivedSize)
      .header("Upload-Length", upload.expectedSize)
      .header("Upload-Status", upload.status)
      .status(204)
      .send();
  }

  @Patch("uploads/:id")
  @HttpCode(204)
  async appendUpload(
    @Param("id") id: string,
    @Headers("upload-offset") rawOffset: string | undefined,
    @Headers("content-length") rawLength: string | undefined,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    if (!(request.body instanceof Readable)) throw new Error("Upload body is invalid");
    await awaitTransferRunnable(this.transfers, id, request, reply);
    const releaseBody = this.transfers.trackUploadBody(id, request.body);
    try {
      const upload = await this.files.appendUpload(
      id,
      integerHeader(rawOffset, "Upload-Offset"),
      integerHeader(rawLength, "Content-Length"),
      request.body,
    );
    reply.header("Upload-Offset", upload.receivedSize).status(204).send();
    } finally { releaseBody(); }
  }

  @Post("uploads/:id/complete")
  async completeUpload(@Param("id") id: string, @Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    await awaitTransferRunnable(this.transfers, id, request, reply);
    return this.files.completeUpload(id);
  }

  @Delete("uploads/:id")
  abandonUpload(@Param("id") id: string) {
    return this.files.abandonUpload(id);
  }

  @Head("files/:id/content")
  async downloadHead(
    @Param("id") id: string,
    @Headers("range") rawRange: string | undefined,
    @Req() request: AuthenticatedOwnerRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const resource = await this.files.getResource(id);
    if (resource.type !== "file" || resource.status !== "active") throw new Error("Resource is not an active file");
    this.#requireRecentProof(resource, request);
    const { maximumFileBytes } = await this.files.getUploadLimits();
    this.#assertDownloadSize(resource, maximumFileBytes);
    let range: ReturnType<typeof parseRange>;
    try { range = parseRange(validatedRange(rawRange, request.headers["if-range"], downloadEtag(resource)), resource.sizeBytes); }
    catch { reply.status(416).header("Content-Range", `bytes */${String(resource.sizeBytes)}`).send(); return; }
    this.#downloadHeaders(reply, resource, range);
    reply.send();
  }

  #downloadHeaders(reply: FastifyReply, resource: Resource, range: ReturnType<typeof parseRange>): void {
    const length = range.length ?? resource.sizeBytes;
    reply.header("Accept-Ranges", "bytes").header("Content-Length", length)
      .header("Cache-Control", "no-store, private")
      .header("Content-Type", resource.mimeType ?? "application/octet-stream")
      .header("Content-Disposition", contentDisposition("attachment", resource.name));
    const etag = downloadEtag(resource);
    if (etag !== undefined) reply.header("ETag", etag);
    if (range.partial) reply.status(206).header("Content-Range", `bytes ${String(range.offset)}-${String(range.offset + length - 1)}/${String(resource.sizeBytes)}`);
  }

  @Get("files/:id/content")
  async download(
    @Param("id") id: string,
    @Headers("range") rawRange: string | undefined,
    @Req() request: AuthenticatedOwnerRequest,
    @Res() reply: FastifyReply,
    @Query("transferId") rawTransferId?: string,
  ): Promise<void> {
    const transferId = z.uuid().optional().parse(rawTransferId);
    if (transferId !== undefined) this.transfers.assertDownloadAvailable(transferId);
    const resource = await this.files.getResource(id);
    this.#requireRecentProof(resource, request);
    const { maximumFileBytes } = await this.files.getUploadLimits();
    this.#assertDownloadSize(resource, maximumFileBytes);
    let range: ReturnType<typeof parseRange>;
    try { range = parseRange(validatedRange(rawRange, request.headers["if-range"], downloadEtag(resource)), resource.sizeBytes); }
    catch { reply.status(416).header("Content-Range", `bytes */${String(resource.sizeBytes)}`).send({ code: "range_not_satisfiable" }); return; }
    let invalidRangeSize: number | undefined;
    const download = await this.files.openDownload(id, current => {
      // Recheck both authority and representation under the FileService resource lock.
      this.#requireRecentProof(current, request);
      this.#assertDownloadSize(current, maximumFileBytes);
      try { range = parseRange(validatedRange(rawRange, request.headers["if-range"], downloadEtag(current)), current.sizeBytes); }
      catch (error) { invalidRangeSize = current.sizeBytes; throw error; }
      return range;
    }).catch((error: unknown) => {
      if (invalidRangeSize === undefined) throw error;
      reply.status(416).header("Content-Range", `bytes */${String(invalidRangeSize)}`).send({ code: "range_not_satisfiable" });
      return undefined;
    });
    if (download === undefined) return;
    const contentLength = range.length ?? download.resource.sizeBytes;
    this.#downloadHeaders(reply, download.resource, range);
    reply.send(this.transfers.trackDownload(download.stream, { ...(transferId === undefined ? {} : { id: transferId }), filename: resource.name, totalBytes: contentLength }));
  }

  @Get("folders/:id/archive")
  async downloadFolder(
    @Param("id") id: string,
    @Req() request: AuthenticatedOwnerRequest,
    @Res() reply: FastifyReply,
    @Query("transferId") rawTransferId?: string,
  ): Promise<void> {
    const transferId = z.uuid().optional().parse(rawTransferId);
    if (transferId !== undefined) this.transfers.assertDownloadAvailable(transferId);
    const folder = await this.files.getResource(id);
    if (folder.type !== "folder" || folder.status !== "active") throw new Error("Resource is not an active folder");
    this.#requireRecentProof(folder, request);
    const limits = await this.files.getUploadLimits();
    const prepared = await this.#folderArchiveEntries(folder, limits);
    const fingerprint = downloadTreeFingerprint(prepared.entries);
    const archive = createDownloadArchive({
      entries: prepared.entries,
      emptyRoot: `${folder.name}/`,
      open: async entry => (await this.files.openDownload(entry.resource.id, current => {
        this.#requireRecentProof(current, request);
        if (downloadTreeFingerprint([{ resource: current, path: entry.path }]) !== downloadTreeFingerprint([entry])) throw new Error("Archive source version changed");
        return { offset: 0 };
      })).stream,
      validate: async () => {
        const current = await this.files.getResource(id);
        this.#requireRecentProof(current, request);
        if (current.status !== "active" || current.type !== "folder" || current.storagePath !== folder.storagePath
          || fingerprint !== downloadTreeFingerprint((await this.#folderArchiveEntries(current, limits)).entries)) throw new Error("Archive source tree changed");
      },
    });
    archive.once("error", error => reply.raw.destroy(error));
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) archive.destroy(new Error("Archive download was cancelled"));
    });
    reply
      .header("Content-Type", "application/zip")
      .header("Cache-Control", "no-store, private")
      .header("Pragma", "no-cache")
      .header("Content-Disposition", contentDisposition("attachment", `${folder.name}.zip`))
      .send(this.transfers.trackDownload(archive, { ...(transferId === undefined ? {} : { id: transferId }), filename: `${folder.name}.zip` }));
  }

  @Get("files/:id/preview")
  async preview(
    @Param("id") id: string,
    @Headers("range") rawRange: string | undefined,
    @Req() request: AuthenticatedOwnerRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const resource = await this.files.getResource(id);
    if (this.#isVolt(resource)) throw new ForbiddenException({ code: "preview_forbidden" });
    this.#requireRecentProof(resource, request);
    let range: ReturnType<typeof parseRange>;
    try { range = parseRange(rawRange, resource.sizeBytes); }
    catch { reply.status(416).header("Content-Range", `bytes */${String(resource.sizeBytes)}`).send({ code: "range_not_satisfiable" }); return; }
    const mimeType = await previewMime(resource, this.files);
    if (mimeType === undefined) throw new Error("File type is not eligible for inline preview");
    const download = await this.files.openDownload(id, range.offset, range.length);
    const contentLength = range.length ?? resource.sizeBytes;
    reply
      .header("Accept-Ranges", "bytes")
      .header("Content-Length", contentLength)
      .header("Content-Type", mimeType)
      .header("Content-Disposition", contentDisposition("inline", resource.name))
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'; sandbox; frame-ancestors 'none'")
      .header("ETag", `"sha256-${resource.sha256 ?? "unknown"}"`);
    if (range.partial) {
      reply.status(206).header(
        "Content-Range",
        `bytes ${String(range.offset)}-${String(range.offset + contentLength - 1)}/${String(resource.sizeBytes)}`,
      );
    }
    reply.send(this.transfers.trackDownload(download.stream, { filename: resource.name, totalBytes: contentLength }));
  }

  @Post("resources/:id/move")
  moveResource(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    const input = moveSchema.parse(body);
    return this.files.moveResource(id, {
      parentId: input.parentId,
      ...(input.name === undefined ? {} : { name: input.name }),
      idempotencyKey: requiredHeader(idempotencyKey, "Idempotency-Key"),
    });
  }

  @Post("resources/:id/copy")
  copyResource(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    const input = copySchema.parse(body);
    return this.files.copyResource(id, {
      parentId: input.parentId,
      ...(input.name === undefined ? {} : { name: input.name }),
      idempotencyKey: requiredHeader(idempotencyKey, "Idempotency-Key"),
    });
  }

  @Delete("resources/:id")
  trashResource(
    @Param("id") id: string,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    return this.files.trashResource(id, { idempotencyKey: requiredHeader(idempotencyKey, "Idempotency-Key") });
  }

  @Post("resources/:id/restore")
  restoreResource(
    @Param("id") id: string,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    return this.files.restoreResource(id, { idempotencyKey: requiredHeader(idempotencyKey, "Idempotency-Key") });
  }

  @Delete("trash/:id")
  purgeTrashResource(
    @Param("id") id: string,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    return this.files.purgeTrashResource(id, { idempotencyKey: requiredHeader(idempotencyKey, "Idempotency-Key") });
  }

  @Get("files/:id/versions")
  listVersions(
    @Param("id") id: string,
    @Query("offset") rawOffset?: string,
    @Query("limit") rawLimit?: string,
  ) {
    const offset = rawOffset === undefined ? 0 : Number(rawOffset);
    const limit = rawLimit === undefined ? 100 : Number(rawLimit);
    return this.files.listVersions(id, offset, limit);
  }

  @Post("files/:id/versions/:versionId/restore")
  restoreVersion(
    @Param("id") id: string,
    @Param("versionId") versionId: string,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: AuthenticatedOwnerRequest,
  ) {
    return this.files.getResource(id).then((resource) => {
      this.#requireRecentProof(resource, request);
      return this.files.restoreVersion(id, versionId, {
      idempotencyKey: requiredHeader(idempotencyKey, "Idempotency-Key"),
      });
    });
  }
}
