import { fixtureValue } from './test-values.fixture.js';
import { PassThrough, Readable } from "node:stream";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { FileController } from "./file.controller.js";
import { FolderArchiveLimitError } from "@saturn/file-core";

it("bounds physical ZIP source opens to the active and following member", async () => {
  const now = new Date(), bytes = Buffer.alloc(64 * 1024, 23), sha256 = createHash("sha256").update(bytes).digest("hex");
  const root = { id: "root", name: "tree", type: "folder", status: "active", storagePath: "fixture/tree", updatedAt: now };
  const children = Array.from({ length: 32 }, (_, index) => ({ id: String(index), name: `${String(index)}.bin`, parentId: "root", type: "file", status: "active", storagePath: `fixture/tree/${String(index)}.bin`, sizeBytes: bytes.length, sha256, updatedAt: now }));
  let active = 0, peak = 0, opened = 0;
  const files = { getResource: vi.fn(async () => root), readFolderDescendants: vi.fn(async () => children),
    getUploadLimits: vi.fn(async () => ({ maximumItems: 5000, maximumFileBytes: 1024 ** 3 })),
    openDownload: vi.fn(async (id: string, select?: (value: unknown) => unknown) => {
      const resource = fixtureValue(children.find(r => r.id === id)); select?.(resource); active++; opened++; peak = Math.max(peak, active);
      const stream = Readable.from((async function* () { try { await new Promise<void>(resolve => setImmediate(resolve)); yield bytes; } finally { active--; } })());
      return { resource, stream };
    }) };
  let output: Readable | undefined;
  const reply = { raw: new PassThrough(), header: vi.fn().mockReturnThis(), send: vi.fn((stream: Readable) => { output = stream; }) };
  const controller = new FileController(files as never, {} as never, { trackDownload: (stream: Readable) => stream } as never);
  await controller.downloadFolder("root", {} as never, reply as never);
  let size = 0; for await (const chunk of fixtureValue(output)) size += (chunk as Buffer).length;
  expect(size).toBeGreaterThan(0); expect(opened).toBe(32); expect(active).toBe(0);
  expect(peak).toBeLessThanOrEqual(2);
});

it("uses the live item count and total original byte limits for folder downloads", async () => {
  const now = new Date();
  const root = { id: "root", name: "tree", type: "folder", status: "active", storagePath: "tree", updatedAt: now };
  const children = [
    { ...root, id: "folder-a", name: "a", parentId: root.id, storagePath: "tree/a" },
    { ...root, id: "folder-b", name: "b", parentId: root.id, storagePath: "tree/b" },
    { ...root, id: "file", name: "note.txt", parentId: "folder-a", type: "file", sizeBytes: 3, storagePath: "tree/a/note.txt" },
  ];
  const files = {
    getResource: vi.fn(async () => root),
    readFolderDescendants: vi.fn(async (_id: string, maximum: number) => {
      if (children.length > maximum) throw new FolderArchiveLimitError("item");
      return children;
    }),
    getUploadLimits: vi.fn(async () => ({ maximumItems: 3, maximumFileBytes: 3 })),
    openDownload: vi.fn(async (id: string, select: (value: unknown) => unknown) => {
      const resource = fixtureValue(children.find(entry => entry.id === id));
      select(resource);
      return { resource, stream: Readable.from([Buffer.from("zip")]) };
    }),
  };
  const controller = new FileController(files as never, {} as never,
    { trackDownload: (stream: Readable) => stream } as never);
  let archive: Readable | undefined;
  const reply = { raw: new PassThrough(), header: vi.fn().mockReturnThis(), send: vi.fn((value: Readable) => { archive = value; }) };

  await controller.downloadFolder(root.id, {} as never, reply as never);
  const chunks: Buffer[] = [];
  for await (const chunk of fixtureValue(archive)) chunks.push(chunk as Buffer);
  const zip = Buffer.concat(chunks);
  expect(zip.includes(Buffer.from("tree/a/note.txt"))).toBe(true);
  expect(zip.includes(Buffer.from("tree/b/"))).toBe(true);
  expect(files.readFolderDescendants).toHaveBeenCalledWith(root.id, 3);
  expect(files.openDownload).toHaveBeenCalledTimes(1);

  files.getUploadLimits.mockResolvedValueOnce({ maximumItems: 2, maximumFileBytes: 3 });
  await expect(controller.downloadFolder(root.id, {} as never, reply as never)).rejects.toThrow("item limit");
  files.getUploadLimits.mockResolvedValueOnce({ maximumItems: 3, maximumFileBytes: 2 });
  await expect(controller.downloadFolder(root.id, {} as never, reply as never)).rejects.toThrow("size limit");
  expect(files.openDownload).toHaveBeenCalledTimes(1);
});
