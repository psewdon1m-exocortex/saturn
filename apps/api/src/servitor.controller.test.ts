import { describe, expect, it } from "vitest";
import type { SaturnConfig } from "@saturn/config";
import type { Database } from "@saturn/database";
import type { RecoveryWorkflowService } from "./recovery-workflow.service.js";
import { ServitorController } from "./servitor.controller.js";

function controller() {
  return new ServitorController({} as RecoveryWorkflowService, {} as Database, {} as SaturnConfig);
}

describe("Servitor service boundary", () => {
  it("rejects service routes that would check or update the shared host service", async () => {
    const value = controller();
    expect(() => value.selfUpdate()).toThrow(/servitor tui/);
    for (const component of ["servitor", "servitor-backup", "updater"]) {
      await expect(value.flowCheck({ component })).rejects.toThrow(/servitor tui/);
      await expect(value.flowInstall(component, { version: "1.2.3", request_id: "01234567-0123-4123-8123-012345678901" }))
        .rejects.toThrow(/servitor tui/);
    }
  });
});
