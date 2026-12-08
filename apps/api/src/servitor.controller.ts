import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { BadRequestException, Body, Controller, ForbiddenException, Get, Headers, Inject, Param, Post, Res, UseFilters, UseGuards } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { backupReceipt, savedBackup, readUpdateBytes } from "./update-backup.js";
import type { SaturnConfig } from "@saturn/config";
import type { Database } from "@saturn/database";
import { z } from "zod";
import { registeredOrigin } from "./kernel-discovery.js";
import { servitorRequest, servitorToken, servitorHeadId } from "./neptune.controller.js";
import { OwnerTokenGuard } from "./owner-token.guard.js";
import { RecoveryWorkflowService } from "./recovery-workflow.service.js";
import { SaturnApiExceptionFilter } from "./saturn-api-exception.filter.js";
import { APP_CONFIG, DATABASE } from "./tokens.js";

const versionSchema = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/) }).strict();
function jobId(id: string) { if (!/^[A-Za-z0-9-]{1,128}$/.test(id)) throw new BadRequestException("Invalid job ID"); return id; }

@Controller("operator/updates")
@UseGuards(OwnerTokenGuard)
@UseFilters(SaturnApiExceptionFilter)
export class ServitorController {
  constructor(@Inject(RecoveryWorkflowService) private readonly recovery: RecoveryWorkflowService,
    @Inject(DATABASE) private readonly database: Database, @Inject(APP_CONFIG) private readonly config: SaturnConfig) {}

  @Get()
  async status() {
    const [health, registry] = await Promise.all([
      servitorRequest("GET", "/v1/health").catch(() => undefined),
      registeredOrigin(this.database, this.config, "saturn")().then(() => true).catch(() => false),
    ]);
    return { installedVersion: process.env.VAULT_RELEASE_VERSION ?? "0.0.0",
      updater: health === undefined ? { state: "unavailable", reason: "Local Servitor is unavailable" } : { state: health.busy === true ? "busy" : "ready", version: health.version },
      registry: { state: registry ? "ready" : "unavailable" }, discoveryEnabled: health !== undefined && registry };
  }
  @Post("check") check() { return servitorRequest("POST", "/v1/releases/check", { head_id: servitorHeadId() }, 90_000); }
  @Get("jobs/:id") job(@Param("id") id: string) { return servitorRequest("GET", `/v1/jobs/${jobId(id)}`); }
  @Post("jobs/:id/rollback")
  rollback(@Param("id") id: string) { return servitorRequest("POST", `/v1/jobs/${jobId(id)}/rollback`, {}); }

  @Post("install")
  install() { throw new BadRequestException("Use the update dialog to save the mandatory pre-update ZIP before installation"); }
  @Post(["servitor/install", "updater/install"])
  selfUpdate() { throw new ForbiddenException("Update Servitor with sudo servitor tui on the host"); }

  @Post("flow/check")
  async flowCheck(@Body() body: unknown) {
    const { component } = z.object({ component: z.enum(["saturn", "servitor", "updater", "gryphon", "neptune", "servitor-backup"]) }).strict().parse(body);
    if (component === "updater" || component === "servitor" || component === "servitor-backup") throw new ForbiddenException("Check Servitor releases with sudo servitor tui on the host");
    if (component === "gryphon") throw new BadRequestException("Check shared Gryphon releases with sudo servitor tui");
    if (component === "neptune") throw new ForbiddenException("Check backup worker releases with sudo servitor tui on the host");
    const health = await servitorRequest("GET", "/v1/health");
    if (health.update_protocol !== 2) throw new BadRequestException("Servitor 0.5.0 or later is required for the saved-copy update protocol");
    return servitorRequest("POST", "/v2/check", { head_id: servitorHeadId(), component }, 45_000);
  }

  @Post("flow/backup")
  async flowBackup(@Body() body: unknown, @Res() reply: FastifyReply) {
    const { version } = versionSchema.parse(body);
    const candidate = await this.flowCheck({ component: "saturn" });
    if (candidate.update_available !== true || candidate.available_version !== version) throw new BadRequestException("Release changed; check again");
    const snapshot = await this.recovery.createSnapshot();
    let archive: Buffer;
    try { archive = await readUpdateBytes(snapshot.stream); } finally { snapshot.stream.destroy(); await fs.rm(snapshot.created.archivePath, { force: true }); }
    const receipt = backupReceipt(archive, snapshot.filename, "saturn", servitorHeadId(), version, servitorToken());
    reply.header("Content-Type", "application/zip").header("Content-Length", archive.length)
      .header("Cache-Control", "no-store").header("X-Update-Receipt", receipt)
      .header("Content-Disposition", `attachment; filename="${snapshot.filename}"`).send(archive);
  }

  @Post("flow/install/:component")
  async flowInstall(@Param("component") component: string, @Body() body: unknown,
    @Headers("x-update-receipt") receipt = "", @Headers("x-update-saved") saved = "") {
    if (component === "updater" || component === "servitor" || component === "servitor-backup") throw new ForbiddenException("Update Servitor with sudo servitor tui on the host");
    if (component === "gryphon") throw new BadRequestException("Update the shared Gryphon gateway with sudo servitor tui");
    if (component === "neptune") throw new ForbiddenException("Update the backup worker with sudo servitor tui on the host");
    if (component === "saturn") {
      if (saved !== "1") throw new BadRequestException("Save the ZIP on your computer before installing");
      const archive = await readUpdateBytes(body);
      try { return await servitorRequest("POST", "/v2/updates", savedBackup(archive, receipt, servitorToken(), "saturn", servitorHeadId()), 90_000); }
      finally { archive.fill(0); }
    }
    throw new BadRequestException("Unknown component");
  }

  @Get("flow/jobs") flowJobs() { return servitorRequest("GET", `/v1/jobs?head_id=${encodeURIComponent(servitorHeadId())}`); }
  @Get("flow/jobs/:id") flowJob(@Param("id") id: string) { return this.job(id); }
  @Post("flow/jobs/:id/rollback")
  async flowRollback(@Param("id") id: string, @Body() body: unknown) {
    const archive = await readUpdateBytes(body);
    try { return await servitorRequest("POST", `/v2/jobs/${jobId(id)}/rollback`, { filename: "backup.zip", sha256: createHash("sha256").update(archive).digest("hex"), data_base64: archive.toString("base64") }, 90_000); }
    finally { archive.fill(0); }
  }
}
