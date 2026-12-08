import type { BackupIngestService } from "@saturn/backup-ingest";
import type { DeviceService } from "@saturn/sync";
import { expect, it, vi } from "vitest";
import { BackupEnrollmentController } from "./backup.controller.js";

it("uses Servitor display names and preserves the enrolled backup capabilities", async () => {
  const createDevice = vi.fn()
    .mockResolvedValueOnce({ token: "fixture-mirror-token", device: { id: "fixture-mirror-id" } })
    .mockResolvedValueOnce({ token: "fixture-reader-token", device: { id: "fixture-reader-id" } });
  const attachMirrorDevice = vi.fn();
  const redeemed = {
    serviceId: "fixture-backup-service",
    namespaceSlug: "mastermind",
    deploymentId: "a".repeat(63),
    mirrorRoot: "mastermind",
  };
  const code = "a".repeat(32);
  const redeemEnrollment = vi.fn().mockResolvedValue(redeemed);
  const controller = new BackupEnrollmentController(
    { attachMirrorDevice, redeemEnrollment } as unknown as BackupIngestService,
    { createDevice } as unknown as DeviceService,
  );

  await expect(controller.redeem({ code })).resolves.toMatchObject({
    ...redeemed,
    mirrorToken: "fixture-mirror-token",
    mirrorMode: "zip-tree",
    readerToken: "fixture-reader-token",
    readerCapability: "neptune.resource-reader.v1",
  });
  expect(redeemEnrollment).toHaveBeenCalledWith(code);
  const label = `Servitor mastermind/${"a".repeat(53)}`;
  expect(createDevice).toHaveBeenNthCalledWith(1, expect.objectContaining({
    name: `${label} mirror`,
    deviceKind: "mirror",
    rights: { read: true, write: true, move: true, delete: true },
  }));
  expect(createDevice).toHaveBeenNthCalledWith(2, expect.objectContaining({
    name: `${label} reader`,
    deviceKind: "mirror",
    rights: { read: true, write: false, move: false, delete: false },
  }));
  expect(attachMirrorDevice).toHaveBeenCalledWith(
    redeemed.serviceId, "fixture-mirror-id", expect.any(Date), "fixture-reader-id",
  );
});
