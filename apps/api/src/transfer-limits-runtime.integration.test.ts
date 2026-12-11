import fs from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";

const fixturePath = process.env.SATURN_TRANSFER_FIXTURE;

it.skipIf(!fixturePath)("applies saved transfer limits across owner ZIP, share ZIP and existing Drop sessions", async () => {
  if (!fixturePath) throw new Error("An isolated Saturn instance is required");
  const fixture = JSON.parse(await fs.readFile(fixturePath, "utf8")) as { origin: string; ownerTokenFile: string };
  const origin = new URL(fixture.origin);
  if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port || origin.origin !== fixture.origin) {
    throw new Error("Expected the origin of an owned loopback fixture");
  }
  const owner = (await fs.readFile(fixture.ownerTokenFile, "utf8")).trim();
  const prefix = "/api/v1";
  async function request(route: string, options: RequestInit & { owner?: boolean } = {}) {
    const { owner: authenticated = true, ...init } = options;
    const headers = new Headers(init.headers);
    if (authenticated) headers.set("Authorization", "Bearer " + owner);
    if (init.method !== undefined) headers.set("Origin", origin.origin);
    return fetch(origin.origin + prefix + route, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
  }
  async function json<T>(route: string, body: unknown, options: { method?: string; owner?: boolean; headers?: RequestInit["headers"]; status?: number } = {}): Promise<T> {
    const headers = new Headers(options.headers);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const response = await request(route, { ...(options.method === undefined ? {} : { method: options.method }), ...(options.owner === undefined ? {} : { owner: options.owner }), headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    expect(response.status, route.replace(/\/public\/shares\/[^/]+/, "/public/shares/[redacted]")).toBe(options.status ?? 200);
    return response.json() as Promise<T>;
  }
  async function folder(name: string, parentId?: string) {
    return json<{ id: string }>("/folders", { name, parentId }, { method: "POST", headers: { "Idempotency-Key": randomUUID() }, status: 201 });
  }
  async function dropSession(response: Response): Promise<Headers> {
    expect(response.status).toBe(201);
    const value = await response.json() as { channelId: string };
    const cookies = response.headers.getSetCookie().map(header => header.split(";", 1)[0] ?? "");
    const csrf = cookies.find(cookie => cookie.startsWith("vault_drop_csrf_dev="))?.split("=")[1];
    if (!csrf) throw new Error("Missing fixture Drop CSRF cookie");
    return new Headers({ Cookie: cookies.join("; "), "X-Vault-CSRF": csrf, "X-Saturn-Drop-Channel": value.channelId });
  }
  const original = await json<Record<string, unknown>>("/auth/preferences", undefined);
  delete original.updatedAt;
  const setLimit = (items: number) => json("/auth/preferences", { ...original, maximumTransferItems: items, maximumUploadFileGiB: 1 }, { method: "PUT" });
  const tree = await folder("transfer-test-" + randomUUID());
  try {
    const nested = await folder("nested", tree.id);
    await folder("empty", tree.id);
    const contents = "transfer fixture";
    const upload = await json<{ id: string }>("/uploads", {
      parentId: nested.id, filename: "file.txt", expectedSize: contents.length, expectedSha256: createHash("sha256").update(contents).digest("hex"),
    }, { method: "POST", headers: { "Idempotency-Key": randomUUID() }, status: 201 });
    const append = await request("/uploads/" + upload.id, { method: "PATCH", headers: { "Content-Type": "application/offset+octet-stream", "Upload-Offset": "0" }, body: contents });
    expect(append.status).toBe(204);
    await json("/uploads/" + upload.id + "/complete", {}, { method: "POST", status: 201 });
    const { token } = await json<{ token: string }>("/shares", { resourceId: tree.id, mode: "download_folder" }, { method: "POST", status: 201 });
    const publicArchive = "/public/shares/" + token + "/package";
    const ownerArchive = "/folders/" + tree.id + "/archive";
    const { code } = await json<{ code: string }>("/drop/codes", undefined, { method: "POST", status: 201 });
    const publicDrop = await dropSession(await request("/drop/redeem", {
      owner: false, method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }),
    }));
    const internalDrop = await dropSession(await request("/drop/internal/session", { method: "POST" }));

    async function awaitZip(status: number) {
      await json(publicArchive, undefined, { owner: false, method: "POST", status: 201 });
      await expect.poll(async () => {
        const reply = await request(publicArchive + "/status", { owner: false });
        return { status: reply.status, body: await reply.json() as { state?: string; code?: string } };
      }, { timeout: 15_000 }).toMatchObject(status === 200 ? { status, body: { state: "ready" } } : { status, body: { code: "package_limit" } });
    }

    await setLimit(2);
    expect(await json(ownerArchive, undefined, { status: 413 })).toMatchObject({ code: "package_limit" });
    await awaitZip(413);
    for (const headers of [publicDrop, internalDrop]) {
      const limits = await json("/drop/session", undefined, { owner: false, headers });
      expect(limits).toMatchObject({ maxFiles: 2, maxBytes: 1024 ** 3, maxFileBytes: 1024 ** 3 });
      async function reserve(filename: string, expectedSize: number, status: number, key = randomUUID()) {
        headers.set("Idempotency-Key", key);
        return json<{ id: string }>("/drop/uploads", { filename, expectedSize }, { owner: false, headers, method: "POST", status });
      }
      const key = randomUUID();
      const first = await reserve("first.bin", 1, 201, key);
      await reserve("second.bin", 1, 201);
      expect(await reserve("third.bin", 1, 413)).toMatchObject({ code: "drop_quota_exhausted" });
      expect(await reserve("oversize.bin", 1024 ** 3 + 1, 413)).toMatchObject({ code: "payload_too_large" });
      expect(await reserve("first.bin", 1, 201, key)).toMatchObject({ id: first.id });
    }

    await setLimit(3);
    await awaitZip(200);
    for (const response of [await request(ownerArchive), await request(publicArchive, { owner: false })]) {
      expect(response.status).toBe(200);
      const zip = Buffer.from(await response.arrayBuffer());
      expect(zip.readUInt32LE(0)).toBe(0x04034b50);
      expect(zip.includes(Buffer.from("nested/file.txt"))).toBe(true);
      expect(zip.includes(Buffer.from("empty/"))).toBe(true);
    }
  } finally {
    await json("/auth/preferences", original, { method: "PUT" });
  }
}, 45_000);
