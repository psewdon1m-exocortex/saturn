import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { Body, ConflictException, Controller, ForbiddenException, Get, GoneException, Head, Headers, HttpException, Inject, Param, Post, Put, Res, UseFilters, UseGuards } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import { OwnerTokenGuard } from "./owner-token.guard.js";
import { RecoveryWorkflowService } from "./recovery-workflow.service.js";
import { SaturnApiExceptionFilter } from "./saturn-api-exception.filter.js";
import { policyMutationSchema } from "./service-backup-policy.js";

const initializeSchema = z.object({ enrollment_code: z.string().regex(/^[A-Za-z0-9_-]{32}$/), request_id: z.uuid().optional() }).strict();
type JsonObject = Record<string, unknown>;

export function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

function safeBearer(authorization: string | undefined, tokenFile: string): boolean {
  if (!authorization?.startsWith("Bearer ") || !fs.existsSync(tokenFile)) return false;
  const supplied = Buffer.from(authorization.slice(7).trim());
  const expected = Buffer.from(fs.readFileSync(tokenFile, "utf8").trim());
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

export function unixJson(socketPath: string, host: string, method: string, route: string, tokenHeader?: [string, string], body?: JsonObject, timeout = 30_000): Promise<JsonObject> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const request = http.request({
      socketPath, host, path: route, method, timeout,
      headers: {
        Host: host, Accept: "application/json", ...(tokenHeader === undefined ? {} : { [tokenHeader[0]]: tokenHeader[1] }),
        ...(payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": String(payload.length) }),
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("error", reject);
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) request.destroy(new Error("Local agent response exceeds 1 MB"));
        else chunks.push(chunk);
      });
      response.on("end", () => {
        let parsed: JsonObject = {};
        try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as JsonObject; }
        catch { reject(new Error("Local agent returned invalid JSON")); return; }
        if ((response.statusCode ?? 500) < 200 || (response.statusCode ?? 500) >= 300) reject(new HttpException(typeof parsed.error === "string" ? parsed.error : `Local agent returned HTTP ${String(response.statusCode)}`, response.statusCode ?? 502));
        else resolve(parsed);
      });
    });
    request.on("timeout", () => request.destroy(new Error("Local agent request timed out")));
    request.on("error", reject);
    if (payload !== undefined) request.write(payload);
    request.end();
  });
}

function neptune(method: string, route: string, body?: JsonObject) {
  const project = process.env.NEPTUNE_PROJECT_ID?.trim() || "saturn";
  const token = fs.readFileSync(required("NEPTUNE_CONTROL_TOKEN_FILE"), "utf8").trim();
  return unixJson(process.env.NEPTUNE_SOCKET_PATH?.trim() || "/run/neptune/neptuned.sock", "neptune.local", method, `/v1/projects/${encodeURIComponent(project)}${route}`, ["X-Neptune-Token", token], body);
}

export function servitorRequest(method: string, route: string, body?: JsonObject, timeout?: number) {
  const socket = process.env.SERVITOR_SOCKET_PATH?.trim() || process.env.UPDATER_SOCKET_PATH?.trim() || "/run/exocortex/updater.sock";
  const canonical = process.env.SERVITOR_BACKUP_ROUTES === "true";
  return unixJson(socket, canonical ? "servitor.local" : "updater.local", method, route,
    [canonical ? "X-Servitor-Token" : "X-Updater-Token", servitorToken()], body, timeout);
}
export function servitorHeadId() {
  return process.env.SERVITOR_HEAD_ID?.trim() || process.env.UPDATER_HEAD_ID?.trim() || "saturn";
}
export function servitorToken(): string {
  if (process.env.SERVITOR_CONTROL_TOKEN_FILE === undefined && process.env.SERVITOR_CONTROL_TOKEN !== undefined) {
    return required("SERVITOR_CONTROL_TOKEN");
  }
  const filename = process.env.SERVITOR_CONTROL_TOKEN_FILE ?? process.env.UPDATER_CONTROL_TOKEN_FILE;
  if (filename === undefined) return required("UPDATER_CONTROL_TOKEN");
  if (fs.statSync(filename).size > 8192) throw new Error("Invalid Servitor credential file");
  const token = fs.readFileSync(filename, "utf8").trim();
  if (token.length < 32) throw new Error("Invalid Servitor credential");
  return token;
}

function backupComponentPath() {
  return process.env.SERVITOR_BACKUP_ROUTES === "true" ? "/v1/components/servitor-backup" : "/v1/components/neptune-linux";
}

function neptuneHealth() {
  return unixJson(process.env.NEPTUNE_SOCKET_PATH?.trim() || "/run/neptune/neptuned.sock", "neptune.local", "GET", "/v1/health");
}

@Controller("internal/neptune")
@UseFilters(SaturnApiExceptionFilter)
export class NeptuneExportController {
  constructor(@Inject(RecoveryWorkflowService) private readonly recovery: RecoveryWorkflowService) {}

  @Head("backup")
  async ready(@Headers("authorization") authorization: string | undefined, @Res() reply: FastifyReply): Promise<void> {
    if (!safeBearer(authorization, process.env.NEPTUNE_EXPORT_TOKEN_FILE?.trim() || "")) { reply.status(401).send(); return; }
    const status = await this.recovery.status();
    if (!status.exportEnabled) { reply.status(503).send(); return; }
    reply.header("X-Neptune-Ready", "1").status(204).send();
  }

  @Post("backup")
  async backup(@Headers("authorization") authorization: string | undefined, @Res() reply: FastifyReply): Promise<void> {
    const tokenFile = process.env.NEPTUNE_EXPORT_TOKEN_FILE?.trim() || "";
    if (!tokenFile || !safeBearer(authorization, tokenFile)) {
      reply.status(401).send({ error: "Backup client authentication required" });
      return;
    }
    const policy = await neptune("GET", "/policy");
    if (policy.paused === true) throw new ConflictException("Restored policy awaits verification; automatic export is paused");
    const result = await this.recovery.createSnapshot();
    reply
      .header("Content-Type", "application/zip")
      .header("Content-Length", result.created.archiveBytes)
      .header("X-Neptune-Archive-Sha256", result.created.archiveSha256)
      .header("X-Neptune-Source-Version", process.env.VAULT_RELEASE_VERSION ?? "unknown")
      .send(result.stream);
  }
}

@Controller(["operator/servitor/backup", "operator/neptune"])
@UseGuards(OwnerTokenGuard)
@UseFilters(SaturnApiExceptionFilter)
export class NeptuneOwnerController {
  private lastKnown: JsonObject = {};
  @Get("policy") policy() { return neptune("GET", "/policy"); }
  @Put("policy") changePolicy(@Body() body: unknown) { return neptune("PUT", "/policy", policyMutationSchema.parse(body)); }
  @Get("policy/runs") policyRuns() { return neptune("GET", "/policy/runs"); }
  @Post("policy/runs") policyRun() { throw new ForbiddenException("Manual backup runs are unavailable; configure the automatic schedule in Settings"); }
  @Get("initializations/:id")
  initialization(@Param("id") id: string) {
    if (!/^neptune-[0-9]+-[a-f0-9]{16}$/.test(id)) throw new Error("Invalid initialization job ID");
    return servitorRequest("GET", `${backupComponentPath()}/initializations/${encodeURIComponent(id)}?head_id=${encodeURIComponent(servitorHeadId())}`);
  }
  @Get("status") status() { return neptune("GET", "/status"); }

  @Get("availability")
  async availability() {
    try {
      const health = await neptuneHealth();
      try {
        const status = await this.status() as { project?: { unlinking?: boolean } };
        this.lastKnown = { ...status, installed: true, linked: true, state: status.project?.unlinking ? "unlinking" : "linked", last_verified_at: new Date().toISOString() };
        return this.lastKnown;
      } catch (error) {
        const status = error instanceof HttpException ? error.getStatus() : 503;
        return { linked: null, ...this.lastKnown, installed: true, state: status === 404 ? "unlinked" : [401, 403].includes(status) ? "authorization_failed" : "unavailable",
          ...(status === 404 ? { linked: false } : {}), version: health.version ?? null };
      }
    } catch { return { installed: null, linked: null, ...this.lastKnown, state: "unavailable" }; }
  }

  @Post("initialize")
  async initialize(@Body() body: unknown) {
    const input = initializeSchema.parse(body);
    return servitorRequest("POST", `${backupComponentPath()}/initialize`, {
      request_id: input.request_id ?? crypto.randomUUID(), head_id: servitorHeadId(), project_id: "saturn",
      export_url: "http://127.0.0.1:3000/api/v1/internal/neptune/backup", enrollment_code: input.enrollment_code,
    });
  }

  @Put("schedule")
  schedule() { throw new GoneException("Configure the service-owned backup policy in Saturn Settings"); }

  @Post("runs")
  run() { throw new ForbiddenException("Manual backup runs are unavailable; configure the automatic schedule in Settings"); }

  @Put("mirror/schedule")
  mirrorSchedule() { throw new GoneException("Configure the service-owned backup policy in Saturn Settings"); }

  @Post("mirror/runs")
  mirrorRun() { throw new ForbiddenException("Manual backup runs are unavailable; configure the automatic schedule in Settings"); }

  @Post("update/check")
  check() {
    throw new ForbiddenException("Check backup worker releases with sudo servitor tui on the host");
  }

  @Post("unlink")
  async unlink() {
    return servitorRequest("POST", `${backupComponentPath()}/unlink`, {
      request_id: crypto.randomUUID(), head_id: servitorHeadId(), project_id: "saturn",
    });
  }

  @Post("update/install")
  install() {
    throw new ForbiddenException("Update the backup worker with sudo servitor tui on the host");
  }
}
