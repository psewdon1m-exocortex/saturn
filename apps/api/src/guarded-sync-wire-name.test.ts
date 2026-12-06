import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { expect, it } from "vitest";
import type { Database } from "@saturn/database";
import type { GuardedRuntime } from "../../../packages/sync/src/guarded-runtime.js";
import { CatalogFolderAuthorityIssuer } from "../../../packages/file-core/src/catalog-folder-authority.js";
import { guardedSyncRuntimeHttp } from "./guarded-sync-runtime-http.js";
import { guardedSyncWireName } from "./guarded-sync-wire-name.js";
import { guardedMetadataParser } from "./guarded-metadata-http.js";

async function fixture() {
  const app = Fastify(), rootId = randomUUID(), calls: unknown[] = [];
  const binding = { protocol: "neptune-sync/1" as const, descriptor_schema: "saturn.current-namespace.v1" as const,
    server_identity: "same-retained-server", root_id: rootId, server_epoch: randomUUID(), policy_version: "1", binding_version: randomUUID() };
  const original = { operationId: randomUUID(), idempotencyKey: "retained-operation", rootId, epoch: randomUUID(), bindingVersion: randomUUID(), parentId: rootId,
    name: "neptune-sync-1.txt", mode: "ensure", parentTopology: [{ nodeId: rootId, parentId: null, name: "retained-root" }] };
  const authorize = (auth: string | undefined) => {
    if (auth !== "Bearer retained") throw Object.assign(Error("revoked"), { code: "authority_invalid" });
  };
  const authority = new CatalogFolderAuthorityIssuer({} as Database, { authenticateDevice: async auth => {
    authorize(auth);
    return { device: { id: randomUUID(), tokenHash: "a".repeat(64), deviceKind: "windows_sync", syncRootId: rootId, scopeIds: [rootId], rights: { write: true } } };
  } });
  const capabilities = { schema: "saturn.sync-capabilities.v1", binding, cursor: "opaque-neptune-sync/1-MAC",
    receipt: { binding: { ...binding }, name: "neptune-sync/1" } };
  const runtime = { scope: async (id: string) => id === rootId ? { binding, authority,
    files: { ensureCatalogFolderV2: async (input: unknown) => { calls.push(input); return { historical: "neptune-sync/1", result: input }; } } } : undefined,
    capabilities: async (_id: string, auth: string | undefined) => { authorize(auth); return capabilities; },
    smallBatchCapabilities: async () => undefined, smallExecutionJobCapabilities: async () => undefined,
    rootDiagnostics: async () => undefined } as unknown as GuardedRuntime;
  const database = { withSharedMaintenance: async (action: () => Promise<unknown>) => await action() } as unknown as Database;
  await app.register(guardedSyncRuntimeHttp, { runtime, database });
  const headers = { authorization: "Bearer retained" };
  return { app, rootId, binding, original, capabilities, calls, headers };
}

it("preserves legacy response bytes and projects only the negotiated public binding", async () => {
  const f = await fixture();
  try {
    const before = JSON.stringify(f.capabilities), url = `/sync/v1/roots/${f.rootId}/capabilities`;
    const legacy = await f.app.inject({ url, headers: f.headers });
    expect(legacy.statusCode).toBe(200); expect(legacy.body).toBe(before);
    const next = await f.app.inject({ url, headers: { ...f.headers, "x-exocortex-sync-protocol": "hyperion-sync/1" } });
    expect(next.statusCode).toBe(200);
    const result = next.json<typeof f.capabilities>();
    expect(result.binding.protocol).toBe("hyperion-sync/1");
    expect(result.cursor).toBe(f.capabilities.cursor); expect(result.receipt).toEqual(f.capabilities.receipt);
    expect(JSON.stringify(f.capabilities)).toBe(before);
    expect(next.headers.vary).toContain("X-Exocortex-Sync-Protocol");
    expect((await f.app.inject({ url, headers: { "x-exocortex-sync-protocol": "hyperion-sync/1", authorization: "Bearer revoked" } })).statusCode).toBe(401);
    expect((await f.app.inject({ url, headers: { ...f.headers, "x-exocortex-sync-protocol": "other-sync/1" } })).statusCode).toBe(400);
  } finally { await f.app.close(); }
});

it("accepts only the known binding alias without changing intent or weakening incarnation/auth fences", async () => {
  const f = await fixture();
  try {
    const send = (binding: unknown, authorization = f.headers.authorization) => f.app.inject({ method: "POST",
      url: `/sync/v1/roots/${f.rootId}/directories/ensure-v2`, headers: { authorization, "x-exocortex-sync-protocol": "hyperion-sync/1" },
      payload: { binding, input: f.original } });
    expect((await send({ ...f.binding, protocol: "hyperion-sync/1" })).statusCode).toBe(200);
    expect(f.calls).toEqual([f.original]);
    expect((await send({ ...f.binding, protocol: "hyperion-sync/1", binding_version: randomUUID() })).statusCode).toBe(409);
    expect((await send({ ...f.binding, protocol: "hyperion-sync/1", server_epoch: randomUUID() })).statusCode).toBe(409);
    expect((await send({ ...f.binding, protocol: "unknown/1" })).statusCode).toBe(400);
    expect((await send({ ...f.binding, protocol: "hyperion-sync/1" }, "Bearer revoked")).statusCode).toBe(401);
    expect(f.calls).toHaveLength(1);
  } finally { await f.app.close(); }
});

it("projects before gzip and preserves both Vary dimensions", async () => {
  const f = await fixture(); await f.app.close();
  const app = Fastify();
  await app.register(async child => {
    guardedSyncWireName(child); guardedMetadataParser(child, 4 * 1024 * 1024, async () => true);
    child.get("/metadata", async () => ({ ...f.binding, padding: "x".repeat(20000) }));
  });
  try {
    const response = await app.inject({ url: "/metadata", headers: { "x-exocortex-sync-protocol": "hyperion-sync/1", "accept-encoding": "gzip" } });
    expect(response.statusCode).toBe(200); expect(response.headers["content-encoding"]).toBe("gzip");
    const decoded: unknown = JSON.parse(gunzipSync(response.rawPayload).toString());
    expect(decoded).toHaveProperty("protocol", "hyperion-sync/1");
    expect(response.headers.vary).toContain("X-Exocortex-Sync-Protocol"); expect(response.headers.vary).toContain("Accept-Encoding");
  } finally { await app.close(); }
});

it("rechecks the uncompressed byte limit after the longer alias is applied", async () => {
  const app = Fastify();
  await app.register(async child => {
    guardedSyncWireName(child);
    const data = { protocol: "neptune-sync/1", descriptor_schema: "saturn.current-namespace.v1", server_identity: "s", root_id: "r", server_epoch: "e", policy_version: "1", binding_version: "v", padding: "" };
    data.padding = "x".repeat(4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(data)));
    child.get("/boundary", async () => data);
  });
  try {
    expect((await app.inject("/boundary")).statusCode).toBe(200);
    const response = await app.inject({ url: "/boundary", headers: { "x-exocortex-sync-protocol": "hyperion-sync/1" } });
    expect(response.statusCode).toBe(413); expect(response.json()).toEqual({ code: "page_limit" });
  } finally { await app.close(); }
});

it("does not project a historical top-level binding or an unknown future envelope", async () => {
  const app = Fastify();
  const binding = { protocol: "neptune-sync/1", descriptor_schema: "saturn.current-namespace.v1", server_identity: "s", root_id: "r", server_epoch: "e", policy_version: "1", binding_version: "v" };
  const historical = { schema: "saturn.historical-operation.v1", binding, receipt: "immutable" };
  await app.register(async child => { guardedSyncWireName(child); child.get("/historical", async () => historical); });
  try {
    const result = await app.inject({ url: "/historical", headers: { "x-exocortex-sync-protocol": "hyperion-sync/1" } });
    expect(result.statusCode).toBe(200); expect(result.body).toBe(JSON.stringify(historical));
  } finally { await app.close(); }
});
