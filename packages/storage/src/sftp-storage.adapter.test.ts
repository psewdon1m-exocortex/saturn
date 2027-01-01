import { Readable, Writable } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import type { SaturnConfig } from "@saturn/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SftpStorageAdapter } from "./sftp-storage.adapter.js";
import { callSftp } from "./sftp-pool.js";
import type * as SftpPoolModule from "./sftp-pool.js";

const fixture = vi.hoisted(() => ({ reader: undefined as Readable | undefined, writer: undefined as Writable | undefined, disconnect: undefined as AbortController | undefined, release: vi.fn(async () => undefined) }));
vi.mock("./sftp-pool.js", async (importOriginal) => ({
  ...await importOriginal<typeof SftpPoolModule>(),
  callSftp: vi.fn(),
  SftpConnectionPool: class {
    async acquire() {
      return { release: fixture.release, disconnected: fixture.disconnect?.signal, sftp: { createReadStream() {
        queueMicrotask(() => fixture.reader?.emit("open", Buffer.from("handle")));
        return fixture.reader;
      }, createWriteStream() { return fixture.writer; } } };
    }
  },
}));

const config: SaturnConfig["storage"] = {
  host: "fixture.invalid", port: 22, username: "saturn", root: "/fixture",
  hostFingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", authMode: "password_file",
  passwordFile: "/fixture/unused", operationTimeoutMs: 1000, healthTimeoutMs: 1000, maxConnections: 1,
};

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<unknown>) {
    if (!Buffer.isBuffer(chunk)) throw new Error("SFTP fixture emitted a non-buffer chunk");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function reader(): Readable {
  if (!fixture.reader) throw new Error("SFTP fixture reader is not initialized");
  return fixture.reader;
}

beforeEach(() => {
  vi.mocked(callSftp).mockReset();
  fixture.release.mockClear();
  fixture.reader = new Readable({ read() { /* The synthetic remote explicitly supplies bytes. */ } });
  fixture.writer = new Writable({ write() {}, destroy() {} });
  fixture.disconnect = new AbortController();
});
afterEach(() => { fixture.reader?.destroy(); vi.useRealTimers(); });

describe("SFTP read lifecycle", () => {
  it.each([true,false])("enforces configured remote fsync support (%s)",async(requireFsync)=>{
    vi.mocked(callSftp).mockImplementation(async(_sftp,method)=>{
      if(method==="ext_openssh_fsync") throw new Error("Server does not support this extended request");
      return Buffer.from("handle");
    });
    const operation=new SftpStorageAdapter({...config,requireFsync}).truncate("valuable.bin",0);
    if(requireFsync) {await expect(operation).rejects.toThrow("Server does not support");expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);}
    else {await operation;expect(fixture.release).toHaveBeenCalledExactlyOnceWith();}
    expect(vi.mocked(callSftp).mock.calls.some(call=>call[1]==="close")).toBe(true);
  });
  it.each(['read', 'write', 'copy'] as const)('fails %s immediately on transport loss even without handle-close callbacks', async kind => {
    fixture.reader = new Readable({ read() {}, destroy() {} });
    const storage = new SftpStorageAdapter(config);
    const operation = kind === 'read' ? collect(await storage.openRead('source.bin'))
      : kind === 'write' ? storage.write('pending.bin', Readable.from('valuable'), { offset: 0, create: true })
      : storage.copy('source.bin', 'pending.bin');
    let failure: unknown;
    const completed = operation.catch((error: unknown) => { failure = error; });
    await tick(); fixture.disconnect?.abort(); await tick(); await tick();
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('SFTP transport disconnected');
    await completed;
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });
  it.each(['write', 'copy'] as const)("fails %s without waiting for remote write or CLOSE acknowledgements", async kind => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const storage = new SftpStorageAdapter(config);
    let failure: unknown;
    const operation = (kind === 'write'
      ? storage.write('pending.bin', Readable.from('valuable'), { offset: 0, create: true })
      : storage.copy('source.bin', 'pending.bin')).catch((error: unknown) => { failure = error; });
    await tick();
    await vi.advanceTimersByTimeAsync(1001); await tick();
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(`SFTP ${kind} idle timeout`);
    await operation;
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });
  it("retains bytes supplied before the HTTP consumer attaches and releases once", async () => {
    const source = reader();
    source.push(Buffer.from("before open "));
    const stream = await new SftpStorageAdapter(config).openRead("note.md");
    await tick();
    source.push(Buffer.from("after open")); source.push(null);
    expect((await collect(stream)).toString()).toBe("before open after open");
    await tick();
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("fails and retires the connection when an open remote file stops producing data", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stream = await new SftpStorageAdapter(config).openRead("note.md");
    const result = expect(collect(stream)).rejects.toThrow("SFTP read idle timeout");
    reader().push(Buffer.from("partial")); await tick();
    await vi.advanceTimersByTimeAsync(1001);
    await result; await tick();
    expect(reader().destroyed).toBe(true);
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("propagates HTTP cancellation to the remote handle without leaking its lease", async () => {
    const stream = await new SftpStorageAdapter(config).openRead("note.md");
    stream.destroy(); await tick(); await tick();
    expect(reader().destroyed).toBe(true);
    await stream.storageClosed;
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("fails the consumer even when the disconnected remote never acknowledges handle destruction", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fixture.reader = new Readable({ read() {}, destroy() { /* A dead SSH channel cannot acknowledge CLOSE. */ } });
    const stream = await new SftpStorageAdapter(config).openRead("note.md");
    let failure: unknown;
    const completed = collect(stream).catch((error: unknown) => { failure = error; });
    reader().push(Buffer.from("partial")); await tick();
    await vi.advanceTimersByTimeAsync(1001); await tick();
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("SFTP read idle timeout");
    await completed;
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("accepts a progressing transfer whose total duration exceeds the idle budget", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stream = await new SftpStorageAdapter(config).openRead("note.md");
    const completed = collect(stream);
    for (let i = 0; i < 4; i++) {
      reader().push(Buffer.from(String(i))); await tick();
      await vi.advanceTimersByTimeAsync(600);
    }
    reader().push(null);
    expect((await completed).toString()).toBe("0123");
    await tick();
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(false);
  });
});

describe("Bounded independent SFTP verification", () => {
  it("joins two bounded reads, short replies and EOF before publishing the confirmed close", async () => {
    const content=Buffer.alloc(262144);
    for(let i=0;i<content.length;i++)content[i]=i%251;
    const positions:number[]=[];
    let releaseClose!:()=>void;
    const close=new Promise<void>(resolve=>{releaseClose=resolve;});
    vi.mocked(callSftp).mockImplementation(async (_sftp,method,_timeout,...args)=>{
      if(method==="open"){expect(args[1]).toBe("r");return Buffer.from("reader");}
      if(method==="close")return close;
      expect(method).toBe("read");
      const [,target,start,length,pos]=args;
      if(!Buffer.isBuffer(target)||typeof start!=="number"||typeof length!=="number"||typeof pos!=="number")throw Error("invalid read");
      expect(length).toBeLessThanOrEqual(131072);
      positions.push(pos);
      await tick();
      return content.copy(target,start,pos,Math.min(pos+length,pos+61439,content.length));
    });
    const reading=new SftpStorageAdapter(config).openRead("sealed",{verificationSize:content.length});
    await vi.waitFor(()=>expect(vi.mocked(callSftp).mock.calls.at(-1)?.[1]).toBe("close"));
    expect(positions.slice(0,3)).toEqual([0,131072,262144]);
    expect(fixture.release).not.toHaveBeenCalled();
    releaseClose();
    const stream=await reading;
    await expect(stream.storageClosed).resolves.toBeUndefined();
    expect((await collect(stream)).equals(content)).toBe(true);
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith();
  });
  it.each(["truncated","extended","bad count","read","close","abort","disconnect"])("fails closed on %s",async kind=>{
    const controller=new AbortController();
    const events:string[]=[];
    vi.mocked(callSftp).mockImplementation(async (_sftp,method,_timeout,...args)=>{
      if(method==="open")return Buffer.from("reader");
      if(method==="close"){
        events.push("close");
        if(kind==="close")throw Error("lost CLOSE");
        return;
      }
      if(args[4]===12){
        await tick();events.push("probe");
        return kind==="extended"?1:0;
      }
      if(kind==="read")throw Error("read failed");
      if(kind==="abort"){await tick();controller.abort();}
      if(kind==="disconnect")fixture.disconnect?.abort();
      return kind==="truncated"?0:kind==="bad count"?13:12;
    });
    await expect(new SftpStorageAdapter(config).openRead("sealed",{verificationSize:12,signal:controller.signal})).rejects.toThrow();
    expect(events).toEqual(["probe","close"]);
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });
  it("rejects invalid verification hints without opening a handle",async()=>{
    const storage=new SftpStorageAdapter(config);
    for(const options of [{verificationSize:0},{verificationSize:262145},{verificationSize:1.5},{verificationSize:1,length:1},{verificationSize:4,offset:1}])
      await expect(storage.openRead("sealed",options)).rejects.toThrow();
    expect(callSftp).not.toHaveBeenCalled();
  });
});
