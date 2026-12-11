import { BadRequestException, Body, Controller, Delete, Get, Head, Headers, HttpCode, Inject, Param, Patch, Post, Query, Req, Res, UnauthorizedException, UseFilters, UseGuards } from "@nestjs/common";
import type { SaturnConfig } from "@saturn/config";
import type { ShareService, ShareThumbnailService } from "@saturn/shares";
import { fastifyCookie } from "@fastify/cookie";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { OwnerTokenGuard, RequireRecentReauthentication } from "./owner-token.guard.js";
import { ShareApiExceptionFilter } from "./share-api-exception.filter.js";
import { APP_CONFIG, SHARE_SERVICE, SHARE_THUMBNAIL_SERVICE } from "./tokens.js";
import { TransferMonitorService } from "./transfer-monitor.service.js";
import { downloadEtag, validatedRange } from "./download-http.js";

const mode = z.enum(["view", "download", "browse", "download_folder"]);
const createSchema = z.object({
  resourceId: z.uuid(),
  mode,
  expiresAt: z.iso.datetime({ offset: true }).optional(),
  password: z.string().min(1).max(128).optional(),
  maxDownloads: z.number().int().min(1).max(1_000_000).optional(),
  allowedCidr: z.string().min(3).max(64).optional(),
}).strict();
const updateSchema = z.object({
  mode: mode.optional(),
  expiresAt: z.union([z.iso.datetime({ offset: true }), z.null()]).optional(),
  password: z.union([z.string().min(1).max(128), z.null()]).optional(),
  maxDownloads: z.union([z.number().int().min(1).max(1_000_000), z.null()]).optional(),
  allowedCidr: z.union([z.string().min(3).max(64), z.null()]).optional(),
}).strict();
const unlockSchema = z.object({ password: z.string().min(1).max(256) }).strict();
const classificationSchema = z.object({ classification: z.enum(["public", "internal", "confidential", "secret"]) }).strict();

function cookies(request: FastifyRequest): Record<string, string> {
  try { return fastifyCookie.parse(request.headers.cookie ?? ""); } catch { return {}; }
}

function sessionName(config: SaturnConfig): string {
  return config.environment === "production" ? "__Host-vault_share_session" : "vault_share_session_dev";
}

function setSessionCookie(config: SaturnConfig, reply: FastifyReply, value: { readonly token: string; readonly session: { readonly expiresAt: Date } }): void {
  reply.header("Set-Cookie", fastifyCookie.serialize(sessionName(config), value.token, {
    path: "/",
    sameSite: "strict",
    secure: config.environment === "production",
    httpOnly: true,
    expires: value.session.expiresAt,
  }));
}

function accessInput(config: SaturnConfig, request: FastifyRequest, overrideToken?: string) {
  const token = overrideToken ?? cookies(request)[sessionName(config)];
  return {
    sourceIp: request.ip,
    userAgent: request.headers["user-agent"] ?? "",
    ...(token === undefined ? {} : { sessionToken: token }),
  };
}

function requireSameOrigin(config: SaturnConfig, request: FastifyRequest): void {
  let origin = "";
  try { origin = new URL(request.headers.origin ?? "").origin; } catch { throw new UnauthorizedException(); }
  if (origin !== new URL(config.publicOrigin).origin) throw new UnauthorizedException();
}

function range(value: string | undefined, size: number): { readonly offset: number; readonly length?: number; readonly partial: boolean } {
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
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(requestedEnd) || offset < 0 || offset >= size || requestedEnd < offset) throw new Error("Range is invalid");
  const end = Math.min(requestedEnd, size - 1);
  return { offset, length: end - offset + 1, partial: true };
}

function disposition(kind: "inline" | "attachment", filename: string): string {
  const fallback = filename.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 180) || "shared-file";
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

@Controller("shares")
@UseGuards(OwnerTokenGuard)
@UseFilters(ShareApiExceptionFilter)
export class ShareOwnerController {
  constructor(@Inject(SHARE_SERVICE) private readonly shares: ShareService) {}

  @Post()
  async create(@Body() body: unknown) {
    const input = createSchema.parse(body);
    return this.shares.createShare({
      resourceId: input.resourceId,
      mode: input.mode,
      ...(input.expiresAt === undefined ? {} : { expiresAt: new Date(input.expiresAt) }),
      ...(input.password === undefined ? {} : { password: input.password }),
      ...(input.maxDownloads === undefined ? {} : { maxDownloads: input.maxDownloads }),
      ...(input.allowedCidr === undefined ? {} : { allowedCidr: input.allowedCidr }),
    });
  }

  @Get()
  list(@Query("offset") offset?: string, @Query("limit") limit?: string) {
    return this.shares.listShares(offset === undefined ? 0 : Number(offset), limit === undefined ? 100 : Number(limit));
  }

  @Post(":id/capability")
  @HttpCode(200)
  capability(@Param("id") id: string) { return this.shares.getShareCapability(id); }

  @Patch(":id")
  @RequireRecentReauthentication()
  async update(@Param("id") id: string, @Body() body: unknown) {
    const input = updateSchema.parse(body);
    return this.shares.updateShare(id, {
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt === null ? null : new Date(input.expiresAt) }),
      ...(input.password === undefined ? {} : { password: input.password }),
      ...(input.maxDownloads === undefined ? {} : { maxDownloads: input.maxDownloads }),
      ...(input.allowedCidr === undefined ? {} : { allowedCidr: input.allowedCidr }),
    });
  }

  @Delete(":id")
  revoke(@Param("id") id: string) { return this.shares.revokeShare(id); }
}

@Controller("resources")
@UseGuards(OwnerTokenGuard)
@UseFilters(ShareApiExceptionFilter)
export class ResourceClassificationController {
  constructor(@Inject(SHARE_SERVICE) private readonly shares: ShareService) {}

  @Patch(":id/classification")
  @RequireRecentReauthentication()
  classify(@Param("id") id: string, @Body() body: unknown) {
    return this.shares.classifyResource(id, classificationSchema.parse(body).classification);
  }
}

@Controller("public/shares")
@UseFilters(ShareApiExceptionFilter)
export class PublicShareController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: SaturnConfig,
    @Inject(SHARE_SERVICE) private readonly shares: ShareService,
    @Inject(SHARE_THUMBNAIL_SERVICE) private readonly thumbnails: ShareThumbnailService,
    @Inject(TransferMonitorService) private readonly transfers: TransferMonitorService,
  ) {}

  @Get(":token")
  async metadata(@Param("token") token: string, @Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const result = await this.shares.metadata(token, accessInput(this.config, request));
    if (result.session !== undefined) setSessionCookie(this.config, reply, result.session);
    return result.share;
  }

  @Post(":token/unlock")
  @HttpCode(200)
  async unlock(@Param("token") token: string, @Body() body: unknown, @Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    requireSameOrigin(this.config, request);
    const result = await this.shares.unlock(token, unlockSchema.parse(body).password, accessInput(this.config, request));
    setSessionCookie(this.config, reply, result.session);
    return result.share;
  }

  @Get(":token/children")
  async children(@Param("token") token: string, @Query("parentId") parentId: string | undefined, @Req() request: FastifyRequest) {
    return this.shares.listChildren(token, parentId, accessInput(this.config, request));
  }

  @Get(":token/children/page")
  async childrenPage(@Param("token") token: string, @Query("parentId") parentId: string | undefined, @Req() request: FastifyRequest,
    @Query("offset") rawOffset?: string, @Query("limit") rawLimit?: string) {
    const page = z.object({ offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 500).default(0), limit: z.coerce.number().int().min(1).max(500).default(500) })
      .parse({ offset: rawOffset, limit: rawLimit });
    return this.shares.listChildrenPage(token, parentId, accessInput(this.config, request), page);
  }

  @Get(":token/thumbnail/:resourceId")
  async thumbnail(@Param("token") token: string, @Param("resourceId") resourceId: string, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const opened = await this.thumbnails.open(token, resourceId, accessInput(this.config, request));
    if (opened.session !== undefined) setSessionCookie(this.config, reply, opened.session);
    reply
      .header("Content-Type", "image/webp")
      .header("Content-Length", opened.sizeBytes)
      .header("Content-Disposition", "inline")
      .header("Cache-Control", "private, no-cache")
      .header("ETag", `"${opened.etag}"`)
      .header("X-Content-Type-Options", "nosniff")
      .send(opened.stream);
  }

  @Head(":token/content")
  async contentHead(@Param("token") token: string, @Headers("range") rawRange: string | undefined, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const opened = await this.shares.contentMetadata(token, accessInput(this.config, request));
    if (opened.newSession !== undefined) setSessionCookie(this.config, reply, opened.newSession);
    let selectedRange: ReturnType<typeof range>;
    const etag = downloadEtag(opened.resource);
    if (etag !== undefined) reply.header("ETag", etag);
    try { selectedRange = range(validatedRange(rawRange, request.headers["if-range"], etag), opened.resource.sizeBytes); }
    catch { reply.status(416).header("Content-Range", `bytes */${String(opened.resource.sizeBytes)}`).send(); return; }
    const contentLength = selectedRange.length ?? opened.resource.sizeBytes;
    reply.header("Accept-Ranges", "bytes").header("Content-Length", contentLength)
      .header("Content-Type", opened.resource.mimeType ?? "application/octet-stream")
      .header("Content-Disposition", disposition(opened.share.mode === "view" ? "inline" : "attachment", opened.resource.name));
    if (selectedRange.partial) reply.status(206).header("Content-Range", `bytes ${String(selectedRange.offset)}-${String(selectedRange.offset + contentLength - 1)}/${String(opened.resource.sizeBytes)}`);
    reply.send();
  }

  @Get(":token/content")
  async content(@Param("token") token: string, @Headers("range") rawRange: string | undefined, @Req() request: FastifyRequest, @Res() reply: FastifyReply, @Query("transferId") rawTransferId?: string): Promise<void> {
    const metadata = await this.shares.metadata(token, accessInput(this.config, request));
    if (metadata.share.locked) throw new UnauthorizedException({ code: "share_locked" });
    if (metadata.session !== undefined) setSessionCookie(this.config, reply, metadata.session);
    const transferId = z.uuid().optional().parse(rawTransferId);
    if (transferId !== undefined) this.transfers.assertDownloadAvailable(transferId);
    let selectedRange: ReturnType<typeof range>;
    try { selectedRange = range(request.headers["if-range"] === undefined ? rawRange : undefined, metadata.share.resourceSize); }
    catch { reply.status(416).header("Content-Range", `bytes */${String(metadata.share.resourceSize)}`).send({ code: "range_not_satisfiable" }); return; }
    let invalidRangeSize: number | undefined;
    const opened = await this.shares.openContent(token, current => {
      try { selectedRange = range(validatedRange(rawRange, request.headers["if-range"], downloadEtag(current)), current.sizeBytes); }
      catch (error) { invalidRangeSize = current.sizeBytes; throw error; }
      return selectedRange;
    }, { ...accessInput(this.config, request, metadata.session?.token), ...(transferId === undefined ? {} : { transferId }) }).catch((error: unknown) => {
      if (invalidRangeSize === undefined) throw error;
      reply.status(416).header("Content-Range", `bytes */${String(invalidRangeSize)}`).send({ code: "range_not_satisfiable" });
      return undefined;
    });
    if (opened === undefined) return;
    const contentLength = selectedRange.length ?? opened.resource.sizeBytes;
    const etag = downloadEtag(opened.resource);
    if (etag !== undefined) reply.header("ETag", etag);
    reply
      .header("Accept-Ranges", "bytes")
      .header("Content-Length", contentLength)
      .header("Content-Type", opened.resource.mimeType ?? "application/octet-stream")
      .header("Content-Disposition", disposition(opened.share.mode === "view" ? "inline" : "attachment", opened.resource.name));
    if (selectedRange.partial) reply.status(206).header("Content-Range", `bytes ${String(selectedRange.offset)}-${String(selectedRange.offset + contentLength - 1)}/${String(opened.resource.sizeBytes)}`);
    reply.send(this.transfers.trackDownload(opened.stream, { ...(transferId === undefined ? {} : { id: transferId }), filename: opened.resource.name, totalBytes: contentLength }));
  }

  @Head(":token/content/:resourceId")
  async childContentHead(@Param("token") token: string, @Param("resourceId") resourceId: string, @Headers("range") rawRange: string | undefined, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const metadata = await this.shares.childMetadata(token, resourceId, accessInput(this.config, request));
    if (metadata.share.mode !== "download_folder") throw new BadRequestException({ code: "invalid_mode" });
    if (metadata.session !== undefined) setSessionCookie(this.config, reply, metadata.session);
    let selectedRange: ReturnType<typeof range>;
    const etag = downloadEtag(metadata.resource);
    if (etag !== undefined) reply.header("ETag", etag);
    try { selectedRange = range(validatedRange(rawRange, request.headers["if-range"], etag), metadata.resource.sizeBytes); }
    catch { reply.status(416).header("Content-Range", `bytes */${String(metadata.resource.sizeBytes)}`).send(); return; }
    const contentLength = selectedRange.length ?? metadata.resource.sizeBytes;
    reply.header("Accept-Ranges", "bytes").header("Content-Length", contentLength)
      .header("Content-Type", metadata.resource.mimeType ?? "application/octet-stream")
      .header("Content-Disposition", disposition("attachment", metadata.resource.name));
    if (selectedRange.partial) reply.status(206).header("Content-Range", `bytes ${String(selectedRange.offset)}-${String(selectedRange.offset + contentLength - 1)}/${String(metadata.resource.sizeBytes)}`);
    reply.send();
  }

  @Get(":token/content/:resourceId")
  async childContent(@Param("token") token: string, @Param("resourceId") resourceId: string, @Headers("range") rawRange: string | undefined, @Req() request: FastifyRequest, @Res() reply: FastifyReply, @Query("transferId") rawTransferId?: string): Promise<void> {
    const metadata = await this.shares.childMetadata(token, resourceId, accessInput(this.config, request));
    if (metadata.session !== undefined) setSessionCookie(this.config, reply, metadata.session);
    const transferId = z.uuid().optional().parse(rawTransferId);
    if (transferId !== undefined) this.transfers.assertDownloadAvailable(transferId);
    let selectedRange: ReturnType<typeof range>;
    try { selectedRange = range(validatedRange(rawRange, request.headers["if-range"], downloadEtag(metadata.resource)), metadata.resource.sizeBytes); }
    catch { reply.status(416).header("Content-Range", `bytes */${String(metadata.resource.sizeBytes)}`).send({ code: "range_not_satisfiable" }); return; }
    let invalidRangeSize: number | undefined;
    const opened = await this.shares.openChildContent(token, resourceId, current => {
      try { selectedRange = range(validatedRange(rawRange, request.headers["if-range"], downloadEtag(current)), current.sizeBytes); }
      catch (error) { invalidRangeSize = current.sizeBytes; throw error; }
      return selectedRange;
    }, { ...accessInput(this.config, request, metadata.session?.token), ...(transferId === undefined ? {} : { transferId }) }).catch((error: unknown) => {
      if (invalidRangeSize === undefined) throw error;
      reply.status(416).header("Content-Range", `bytes */${String(invalidRangeSize)}`).send({ code: "range_not_satisfiable" });
      return undefined;
    });
    if (opened === undefined) return;
    const contentLength = selectedRange.length ?? opened.resource.sizeBytes;
    const etag = downloadEtag(opened.resource);
    if (etag !== undefined) reply.header("ETag", etag);
    reply
      .header("Accept-Ranges", "bytes")
      .header("Content-Length", contentLength)
      .header("Content-Type", opened.resource.mimeType ?? "application/octet-stream")
      .header("Content-Disposition", disposition("attachment", opened.resource.name));
    if (selectedRange.partial) reply.status(206).header("Content-Range", `bytes ${String(selectedRange.offset)}-${String(selectedRange.offset + contentLength - 1)}/${String(opened.resource.sizeBytes)}`);
    reply.send(this.transfers.trackDownload(opened.stream, { ...(transferId === undefined ? {} : { id: transferId }), filename: opened.resource.name, totalBytes: contentLength }));
  }

  @Post(":token/package")
  async preparePackage(@Param("token") token: string, @Req() request: FastifyRequest) {
    requireSameOrigin(this.config, request);
    return this.shares.preparePackage(token, accessInput(this.config, request));
  }

  @Head(":token/package")
  async packageHead(@Param("token") token: string, @Headers("range") rawRange: string | undefined, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const metadata = await this.shares.metadata(token, accessInput(this.config, request));
    if (metadata.share.locked) throw new UnauthorizedException({ code: "share_locked" });
    if (metadata.session !== undefined) setSessionCookie(this.config, reply, metadata.session);
    const prepared = (await this.shares.packageMetadata(token, accessInput(this.config, request, metadata.session?.token))).package;
    if (prepared.state !== "ready") throw new BadRequestException({ code: "package_unavailable" });
    let selectedRange: ReturnType<typeof range>;
    const etag = downloadEtag(prepared);
    if (etag !== undefined) reply.header("ETag", etag);
    try { selectedRange = range(validatedRange(rawRange, request.headers["if-range"], etag), prepared.sizeBytes); }
    catch { reply.status(416).header("Content-Range", `bytes */${String(prepared.sizeBytes)}`).send(); return; }
    const contentLength = selectedRange.length ?? prepared.sizeBytes;
    reply.header("Accept-Ranges", "bytes").header("Content-Length", contentLength).header("Content-Type", "application/zip")
      .header("Content-Disposition", disposition("attachment", `${metadata.share.resourceName}.zip`));
    if (selectedRange.partial) reply.status(206).header("Content-Range", `bytes ${String(selectedRange.offset)}-${String(selectedRange.offset + contentLength - 1)}/${String(prepared.sizeBytes)}`);
    reply.send();
  }

  @Get(":token/package")
  async packageContent(@Param("token") token: string, @Headers("range") rawRange: string | undefined, @Req() request: FastifyRequest, @Res() reply: FastifyReply, @Query("transferId") rawTransferId?: string): Promise<void> {
    const metadata = await this.shares.metadata(token, accessInput(this.config, request));
    if (metadata.share.locked) throw new UnauthorizedException({ code: "share_locked" });
    if (metadata.session !== undefined) setSessionCookie(this.config, reply, metadata.session);
    const transferId = z.uuid().optional().parse(rawTransferId);
    if (transferId !== undefined) this.transfers.assertDownloadAvailable(transferId);
    const preparedAccess = await this.shares.packageMetadata(token, accessInput(this.config, request, metadata.session?.token));
    const prepared = preparedAccess.package;
    if (prepared.state !== "ready") throw new BadRequestException({ code: "package_unavailable" });
    let selectedRange: ReturnType<typeof range>;
    const etag = downloadEtag(prepared);
    if (etag !== undefined) reply.header("ETag", etag);
    try { selectedRange = range(validatedRange(rawRange, request.headers["if-range"], etag), prepared.sizeBytes); }
    catch { reply.status(416).header("Content-Range", `bytes */${String(prepared.sizeBytes)}`).send({ code: "range_not_satisfiable" }); return; }
    const opened = await this.shares.openPackage(token, { ...selectedRange, packageId: prepared.id }, { ...accessInput(this.config, request, metadata.session?.token), ...(transferId === undefined ? {} : { transferId }) });
    const contentLength = selectedRange.length ?? prepared.sizeBytes;
    reply.header("Accept-Ranges", "bytes").header("Content-Length", contentLength).header("Content-Type", "application/zip").header("Content-Disposition", disposition("attachment", `${metadata.share.resourceName}.zip`));
    if (selectedRange.partial) reply.status(206).header("Content-Range", `bytes ${String(selectedRange.offset)}-${String(selectedRange.offset + contentLength - 1)}/${String(prepared.sizeBytes)}`);
    reply.send(this.transfers.trackDownload(opened.stream, { ...(transferId === undefined ? {} : { id: transferId }), filename: `${metadata.share.resourceName}.zip`, totalBytes: contentLength }));
  }

  @Get(":token/package/status")
  async packageStatus(@Param("token") token: string, @Req() request: FastifyRequest) {
    const value = (await this.shares.packageMetadata(token, { ...accessInput(this.config, request), includeFailed: true })).package;
    return { state: value.state, sizeBytes: value.sizeBytes };
  }
}
