import { BadRequestException, Body, Controller, Delete, Get, HttpException, HttpStatus, Inject, Post, Put, Req, Res, UnauthorizedException, UseGuards } from "@nestjs/common";
import { OwnerAuthenticationError, type OwnerAuthService } from "@saturn/auth";
import type { SaturnConfig } from "@saturn/config";
import { fastifyCookie } from "@fastify/cookie";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  OWNER_SESSION,
  OwnerTokenGuard,
  RequireRecentReauthentication,
  ownerCookieNames,
  type AuthenticatedOwnerRequest,
} from "./owner-token.guard.js";
import { APP_CONFIG, AUTH_SERVICE } from "./tokens.js";

const accessKeySchema = z.object({ accessKey: z.string().min(1) }).strict();
const accessKeyChangeSchema = z.object({
  currentAccessKey: z.string().min(1),
  newAccessKey: z.string().min(1),
  confirmation: z.string().min(1),
}).strict();

const appearanceSchema = z.object({
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  sidebarMode: z.enum(["fixed", "auto-hide"]),
  navigationOrder: z.array(z.enum(["dashboard", "files", "storage-new", "inbox", "shared", "synchronization", "trash", "settings"]))
    .min(7).max(8)
    .refine((value) => new Set(value).size === value.length, "Navigation destinations must be unique")
    .refine((value) => value.length === 8 || !value.includes("storage-new"), "Navigation must include every destination")
    .transform((value) => {
      const order = [...value];
      if (!order.includes("storage-new")) order.splice(order.indexOf("files") + 1, 0, "storage-new");
      return order;
    }),
  dashboardOrder: z.array(z.enum(["cpu", "ram", "disk", "uptime", "storage", "drop", "reachability", "tasks"]))
    .length(8)
    .refine((value) => new Set(value).size === value.length, "Dashboard cards must be unique"),
  settingsOrder: z.array(z.enum(["appearance", "security", "storage", "backup", "gryphon", "updates", "logs"]))
    .min(6).max(7)
    .refine((value) => new Set(value).size === value.length, "Settings cards must be unique")
    .refine((value) => value.length === 7 || !value.includes("storage"), "Settings cards must include every section")
    .transform((value) => {
      const order = [...value];
      if (!order.includes("storage")) order.splice(order.indexOf("security") + 1, 0, "storage");
      return order;
    }),
  trashRetentionDays: z.number().int().min(1).max(365).optional(),
  uploadBufferGiB: z.number().int().min(1).max(8_192).optional(),
  maximumUploadFileGiB: z.number().int().min(1).max(4_096).optional(),
  maximumTransferItems: z.number().int().min(1).max(10_000).optional(),
}).strict();

function requestCookies(request: FastifyRequest): Record<string, string> {
  try {
    return fastifyCookie.parse(request.headers.cookie ?? "");
  } catch {
    return {};
  }
}

@Controller("auth")
export class AuthController {
  readonly #auth: OwnerAuthService;
  readonly #config: SaturnConfig;

  constructor(
    @Inject(AUTH_SERVICE) auth: OwnerAuthService,
    @Inject(APP_CONFIG) config: SaturnConfig,
  ) {
    this.#auth = auth;
    this.#config = config;
  }

  #setCookies(reply: FastifyReply, session: { readonly token: string; readonly csrfToken: string; readonly session: { readonly expiresAt: Date } }): void {
    const names = ownerCookieNames(this.#config);
    const common = {
      path: "/",
      sameSite: "strict" as const,
      secure: this.#config.environment === "production",
      expires: session.session.expiresAt,
    };
    reply.header("Set-Cookie", [
      fastifyCookie.serialize(names.session, session.token, { ...common, httpOnly: true }),
      fastifyCookie.serialize(names.csrf, session.csrfToken, { ...common, httpOnly: false }),
    ]);
  }

  #clearCookies(reply: FastifyReply): void {
    const names = ownerCookieNames(this.#config);
    const common = { path: "/", sameSite: "strict" as const, secure: this.#config.environment === "production", expires: new Date(0), maxAge: 0 };
    reply.header("Set-Cookie", [
      fastifyCookie.serialize(names.session, "", { ...common, httpOnly: true }),
      fastifyCookie.serialize(names.csrf, "", { ...common, httpOnly: false }),
    ]);
  }

  @Post("login")
  async login(@Body() body: unknown, @Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const input = accessKeySchema.parse(body);
    try {
      const created = await this.#auth.authenticate(input.accessKey, request.ip, request.headers["user-agent"] ?? "");
      this.#setCookies(reply, created);
      return { state: "authenticated", expiresAt: created.session.expiresAt, idleExpiresAt: created.session.idleExpiresAt };
    } catch (error) {
      if (error instanceof OwnerAuthenticationError && error.code === "rate_limited") {
        throw new HttpException({ code: "authentication_unavailable" }, HttpStatus.TOO_MANY_REQUESTS);
      }
      throw new UnauthorizedException({ code: "authentication_failed" });
    }
  }

  @Get("session")
  @UseGuards(OwnerTokenGuard)
  session(@Req() request: AuthenticatedOwnerRequest) {
    const session = request[OWNER_SESSION];
    return session === undefined
      ? { state: "break_glass" }
      : { state: "authenticated", expiresAt: session.expiresAt, idleExpiresAt: session.idleExpiresAt, reauthenticatedAt: session.reauthenticatedAt };
  }

  @Post("reauthenticate")
  @UseGuards(OwnerTokenGuard)
  async reauthenticate(
    @Body() body: unknown,
    @Req() request: AuthenticatedOwnerRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const previous = request[OWNER_SESSION];
    if (previous === undefined) throw new UnauthorizedException();
    const names = ownerCookieNames(this.#config);
    const token = requestCookies(request)[names.session];
    if (token === undefined) throw new UnauthorizedException();
    try {
      const replacement = await this.#auth.reauthenticate({
        previous,
        previousToken: token,
        accessKey: accessKeySchema.parse(body).accessKey,
        sourceIp: request.ip,
        userAgent: request.headers["user-agent"] ?? "",
      });
      this.#setCookies(reply, replacement);
      return { state: "reauthenticated", expiresAt: replacement.session.expiresAt };
    } catch {
      throw new UnauthorizedException({ code: "authentication_failed" });
    }
  }

  @Post("logout")
  @UseGuards(OwnerTokenGuard)
  async logout(@Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const names = ownerCookieNames(this.#config);
    await this.#auth.logout(requestCookies(request)[names.session] ?? "");
    this.#clearCookies(reply);
    return { state: "anonymous" };
  }

  @Post("access-key")
  @UseGuards(OwnerTokenGuard)
  @RequireRecentReauthentication()
  async changeAccessKey(
    @Body() body: unknown,
    @Req() request: AuthenticatedOwnerRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const previous = request[OWNER_SESSION];
    if (previous === undefined) throw new UnauthorizedException();
    const names = ownerCookieNames(this.#config);
    const previousToken = requestCookies(request)[names.session];
    if (previousToken === undefined) throw new UnauthorizedException();
    const input = accessKeyChangeSchema.safeParse(body);
    if (!input.success || input.data.newAccessKey !== input.data.confirmation) {
      throw new BadRequestException({ code: "invalid_access_key_change" });
    }
    try {
      const replacement = await this.#auth.changeAccessKey({
        previous,
        previousToken,
        ...input.data,
        sourceIp: request.ip,
        userAgent: request.headers["user-agent"] ?? "",
      });
      this.#setCookies(reply, replacement);
      return { state: "changed", revokedSessions: replacement.revokedSessions, expiresAt: replacement.session.expiresAt };
    } catch (error) {
      if (error instanceof OwnerAuthenticationError) throw new UnauthorizedException({ code: "authentication_failed" });
      throw error;
    }
  }

  @Delete("sessions")
  @UseGuards(OwnerTokenGuard)
  async revokeAll(@Res({ passthrough: true }) reply: FastifyReply) {
    const revoked = await this.#auth.revokeAll();
    this.#clearCookies(reply);
    return { state: "anonymous", revoked };
  }

  @Get("preferences")
  @UseGuards(OwnerTokenGuard)
  preferences() {
    return this.#auth.getPreferences();
  }

  @Get("public-appearance")
  async publicAppearance() {
    const preferences = await this.#auth.getPreferences();
    return { accentColor: preferences.accentColor };
  }

  @Put("preferences")
  @UseGuards(OwnerTokenGuard)
  async updatePreferences(@Body() body: unknown) {
    const parsed = appearanceSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException({ code: "invalid_preferences" });
    const current = await this.#auth.getPreferences();
    return this.#auth.updatePreferences({
      ...parsed.data,
      trashRetentionDays: parsed.data.trashRetentionDays ?? current.trashRetentionDays,
      uploadBufferGiB: parsed.data.uploadBufferGiB ?? current.uploadBufferGiB,
      maximumUploadFileGiB: parsed.data.maximumUploadFileGiB ?? current.maximumUploadFileGiB,
      maximumTransferItems: parsed.data.maximumTransferItems ?? current.maximumTransferItems,
    });
  }
}
