import { describe, expect, it, vi } from "vitest";
import type { ArgumentsHost } from "@nestjs/common";
import { FolderArchiveLimitError } from "@saturn/file-core";
import { SaturnApiExceptionFilter } from "./saturn-api-exception.filter.js";

describe("inactive resource HTTP refusal", () => {
  it("reports folder archive bounds as 413", () => {
    const reply = { status: vi.fn().mockReturnThis(), send: vi.fn() };
    const error = new FolderArchiveLimitError("item");
    new SaturnApiExceptionFilter().catch(error, { switchToHttp: () => ({ getResponse: () => reply }) } as unknown as ArgumentsHost);
    expect(reply.status).toHaveBeenCalledWith(413);
    expect(reply.send).toHaveBeenCalledWith({ statusCode: 413, code: "package_limit", message: error.message });
  });
  it("returns a bounded policy refusal for managed backup mutation", () => {
    const message = "Managed backup artifacts are immutable; use the backup retention policy";
    const reply = { status: vi.fn().mockReturnThis(), send: vi.fn() };
    new SaturnApiExceptionFilter().catch(new Error(message), { switchToHttp: () => ({ getResponse: () => reply }) } as unknown as ArgumentsHost);
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(reply.send).toHaveBeenCalledWith({ statusCode: 403, code: "backup_artifact_immutable", message });
  });
  it("preserves the identity conflict response for duplicate backup registrations", () => {
    const reply = { status: vi.fn().mockReturnThis(), send: vi.fn() };
    const error = new Error("duplicate key value violates unique constraint");
    new SaturnApiExceptionFilter().catch(error, { switchToHttp: () => ({ getResponse: () => reply }) } as unknown as ArgumentsHost);

    expect(reply.status).toHaveBeenCalledWith(409);
    expect(reply.send).toHaveBeenCalledWith({
      statusCode: 409,
      code: "identity_conflict",
      message: "An active backup client identity already owns this project/server pair or mirror root",
    });
  });

  it.each(["Resource is not an active file", "Resource is not an active folder", "Upload parent is not active"])("returns a client refusal for %s", message => {
    const reply = { status: vi.fn().mockReturnThis(), send: vi.fn() };
    new SaturnApiExceptionFilter().catch(new Error(message), { switchToHttp: () => ({ getResponse: () => reply }) } as unknown as ArgumentsHost);
    expect(reply.status).toHaveBeenCalledWith(400);
    expect(reply.send).toHaveBeenCalledWith({statusCode:400,code:"invalid_request",message});
  });
});
