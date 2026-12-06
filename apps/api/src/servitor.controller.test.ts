import { createServer, type IncomingHttpHeaders } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GUARDS_METADATA, MODULE_METADATA, PATH_METADATA } from "@nestjs/common/constants.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SaturnConfig } from "@saturn/config";
import type { Database } from "@saturn/database";
import type { RecoveryWorkflowService } from "./recovery-workflow.service.js";
import { ServitorController } from "./servitor.controller.js";
import { NeptuneFleetOwnerController, NeptuneAgentController } from "./neptune-fleet.controller.js";
import { NeptuneOwnerController } from "./neptune.controller.js";
import { OwnerTokenGuard } from "./owner-token.guard.js";

function controller() {
  return new ServitorController({} as RecoveryWorkflowService, {} as Database, {} as SaturnConfig);
}

describe("Servitor service boundary", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("rejects service routes that would check or update the shared host service", async () => {
    const value = controller();
    expect(() => value.selfUpdate()).toThrow(/servitor tui/);
    for (const component of ["servitor", "servitor-backup", "updater"]) {
      await expect(value.flowCheck({ component })).rejects.toThrow(/servitor tui/);
      await expect(value.flowInstall(component, { version: "1.2.3", request_id: "01234567-0123-4123-8123-012345678901" }))
        .rejects.toThrow(/servitor tui/);
    }
  });

  it("registers both backup API names with the existing owner guard", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("DATABASE_URL", "postgresql://fixture@127.0.0.1:5432/fixture");
    vi.stubEnv("OWNER_BOOTSTRAP_TOKEN_FILE", join(tmpdir(), "saturn-fixture-owner"));
    for (const component of ["AUTH", "DROP", "SHARE", "DEVICE", "BACKUP"]) {
      vi.stubEnv(`${component}_PEPPER_FILE`, join(tmpdir(), `saturn-fixture-${component.toLowerCase()}`));
    }
    vi.stubEnv("STORAGE_BACKEND", "local");
    vi.stubEnv("STORAGE_LOCAL_ROOT", join(tmpdir(), "saturn-fixture-storage"));
    vi.stubEnv("STORAGE_LOCAL_CUSTODY_FILE", join(tmpdir(), "saturn-fixture-custody"));
    const { AppModule } = await import("./app.module.js");
    const controllers: unknown[] = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, AppModule) as unknown[];
    expect(controllers).toEqual(expect.arrayContaining([
      ServitorController, NeptuneOwnerController, NeptuneAgentController, NeptuneFleetOwnerController,
    ]));
    expect(Reflect.getMetadata(PATH_METADATA, NeptuneAgentController)).toEqual(["servitor/backup-agent", "neptune/agent"]);
    expect(Reflect.getMetadata(PATH_METADATA, NeptuneOwnerController)).toEqual(["operator/servitor/backup", "operator/neptune"]);
    expect(Reflect.getMetadata(PATH_METADATA, NeptuneFleetOwnerController)).toEqual(["operator/servitor/backup-agents", "operator/neptune/agents"]);
    for (const guarded of [ServitorController, NeptuneOwnerController, NeptuneFleetOwnerController]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, guarded)).toContain(OwnerTokenGuard);
    }
  });

  it("checks an existing backup initialization through either local route with the same token", async () => {
    const socketName = `saturn-servitor-${randomUUID()}`;
    const socket = process.platform === "win32" ? `\\\\.\\pipe\\${socketName}` : join(tmpdir(), socketName);
    const requests: { path: string | undefined; headers: IncomingHttpHeaders }[] = [];
    const server = createServer((request, response) => {
      requests.push({ path: request.url, headers: request.headers });
      response.end(JSON.stringify({ state: "complete" }));
    });
    await new Promise<void>((resolve, reject) => server.listen(socket, resolve).once("error", reject));
    try {
      const token = "synthetic-existing-machine-token-000001";
      vi.stubEnv("SERVITOR_SOCKET_PATH", undefined);
      vi.stubEnv("UPDATER_SOCKET_PATH", socket);
      vi.stubEnv("UPDATER_CONTROL_TOKEN_FILE", undefined);
      vi.stubEnv("SERVITOR_CONTROL_TOKEN_FILE", undefined);
      vi.stubEnv("UPDATER_CONTROL_TOKEN", token);
      vi.stubEnv("SERVITOR_CONTROL_TOKEN", undefined);
      vi.stubEnv("UPDATER_HEAD_ID", "existing-saturn");
      vi.stubEnv("SERVITOR_HEAD_ID", undefined);
      const backup = new NeptuneOwnerController();
      const initialization = "neptune-1700000000000-0123456789abcdef";
      vi.stubEnv("SERVITOR_BACKUP_ROUTES", "false");
      await expect(backup.initialization(initialization)).resolves.toEqual({ state: "complete" });
      vi.stubEnv("SERVITOR_BACKUP_ROUTES", "true");
      await expect(backup.initialization(initialization)).resolves.toEqual({ state: "complete" });
      expect(requests.map(request => request.path)).toEqual([
        `/v1/components/neptune-linux/initializations/${initialization}?head_id=existing-saturn`,
        `/v1/components/servitor-backup/initializations/${initialization}?head_id=existing-saturn`,
      ]);
      expect(requests[0]?.headers["x-updater-token"]).toBe(token);
      expect(requests[1]?.headers["x-servitor-token"]).toBe(token);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it("gives both public backup agent paths the same Nginx streaming policy", async () => {
    const source = await readFile(new URL("../../../infra/production/nginx.saturn.conf.example", import.meta.url), "utf8");
    for (const route of ["neptune/agent", "servitor/backup-agent"]) {
      expect(source).toContain(`location ^~ /api/v1/${route}/ { proxy_pass http://saturn_api; proxy_request_buffering off; }`);
    }
  });
});
