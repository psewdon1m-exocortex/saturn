import type { EventEmitter as NodeEmitter } from "node:events";
import type { SaturnConfig } from "@saturn/config";
import { beforeEach, expect, it, vi } from "vitest";
import { SftpStorageAdapter } from "./sftp-storage.adapter.js";

const rpc = vi.hoisted(() => ({ steps: [] as string[], fail: "", bytes: Buffer.alloc(0), mode: 0, flags: "" }));
vi.mock("node:fs/promises", () => ({ default: { readFile: async () => "fixture-only" } }));
vi.mock("ssh2", async () => {
  const { EventEmitter } = await import("node:events");
  type Done = (error?: Error, handle?: Buffer) => void;
  return { Client: class extends EventEmitter {
    readonly handle = Buffer.from("single-handle");
    finish(step: string, handle: Buffer, done: Done) {
      rpc.steps.push(step);
      if (handle !== this.handle) throw Error("wrong handle");
      queueMicrotask(() => done(rpc.fail === step ? Error("failed " + step) : undefined, this.handle));
    }
    readonly channel = Object.assign(new EventEmitter(), {
      open: (_path: string, flags: string, mode: number, done: Done) => {
        rpc.flags = flags; rpc.mode = mode; this.finish("open", this.handle, done);
      },
      write: (h: Buffer, bytes: Buffer, offset: number, size: number, position: number, done: Done) => {
        if (offset !== 0 || position !== 0 || size !== bytes.length) throw Error("not a complete CREATE");
        rpc.bytes = Buffer.from(bytes); this.finish("write", h, done);
      },
      ext_openssh_fsync: (h: Buffer, done: Done) => this.finish("fsync", h, done),
      close: (h: Buffer, done: Done) => this.finish("close", h, done),
    });
    connect() { queueMicrotask(() => this.emit("ready")); return this; }
    setNoDelay() { return this; }
    sftp(callback: (error: undefined, channel: NodeEmitter) => void) { callback(undefined, this.channel); }
    end() { queueMicrotask(() => { this.emit("end"); this.emit("close"); }); return this; }
    destroy() { this.emit("close"); return this; }
  } };
});
const config: SaturnConfig["storage"] = {
  host: "fixture.invalid", port: 22, username: "qa", root: "/fixture", authMode: "password_file",
  passwordFile: "/fixture/unused", hostFingerprint: "SHA256:" + "A".repeat(43),
  maxConnections: 1, operationTimeoutMs: 5000, healthTimeoutMs: 1000, requireFsync: true,
};
beforeEach(() => { rpc.steps.length = 0; rpc.fail = ""; });
it("syncs a complete bounded CREATE before closing its only writable handle", async () => {
  const storage = new SftpStorageAdapter(config);
  try {
    const bytes = Buffer.alloc(262144, 27);
    expect(await storage.writeSmallExclusive("temp", bytes)).toBe(bytes.length);
    expect(rpc.flags).toBe("wx"); expect(rpc.mode).toBe(0o600); expect(bytes.equals(rpc.bytes)).toBe(true);
    expect(rpc.steps).toEqual(["open", "write", "fsync", "close"]);
  } finally { await storage.close(); }
});
it.each(["open", "write", "fsync", "close"])("never retries or accepts failed %s", async fail => {
  const storage = new SftpStorageAdapter(config); rpc.fail = fail;
  try {
    await expect(storage.writeSmallExclusive("temp", Buffer.from("x"))).rejects.toThrow("failed " + fail);
    expect(rpc.steps).toEqual(fail === "open" ? ["open"] : fail === "write" ? ["open", "write", "close"] : ["open", "write", "fsync", "close"]);
  } finally { await storage.close(); }
});
it("rejects unbounded or empty bytes before opening a handle", async () => {
  const storage = new SftpStorageAdapter(config);
  try {
    for (const n of [0,262145]) await expect(storage.writeSmallExclusive("temp", Buffer.alloc(n))).rejects.toThrow("Invalid small file");
    expect(rpc.steps).toHaveLength(0);
  } finally { await storage.close(); }
});
