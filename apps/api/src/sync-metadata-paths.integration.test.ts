import 'reflect-metadata';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Database, migrate } from '@saturn/database';
import { FileService, PostgresFileRepository, SYNC_METADATA_MAX_BYTES } from '@saturn/file-core';
import { LocalStorageAdapter } from '@saturn/storage';
import { DeviceService, PostgresDeviceRepository } from '@saturn/sync';
import { expect, it } from 'vitest';
import { SyncMetadataController } from './sync-metadata.controller.js';
import { registerSyncMetadataLimits } from './sync-metadata-limits.js';
import { DEVICE_SERVICE } from './tokens.js';

const url = process.env.INCREMENTAL_METADATA_DATABASE_URL;
const audit = process.env.INCREMENTAL_METADATA_AUDIT;
const proofFile = process.env.INCREMENTAL_METADATA_POSTGRES_PROOF;
type Proof = { id:string; name:string; imageId:string; created:string; hostPort:number; labels:Record<string,string> };
type Sql = Parameters<Parameters<Database['withSql']>[0]>[0];
class PathMetadataDatabase extends Database {
  pathStatements=0;
  lastPathQuery:{strings:TemplateStringsArray;parameters:readonly unknown[]}|undefined;
  override withSql<T>(action:(sql:Sql)=>Promise<T>):Promise<T> {
    return super.withSql(sql=>action(new Proxy(sql,{apply:(target,thisArg,args:unknown[])=>{
      const strings=args[0] as TemplateStringsArray;
      if(typeof strings[0]==='string'&&strings.join('?').includes("string_to_array(value,'/')")){
        this.pathStatements++;this.lastPathQuery={strings,parameters:args.slice(1)};
      }
      return Reflect.apply(target,thisArg,args) as unknown;
    }})));
  }
}
function scansResources(value:unknown):boolean {
  if(Array.isArray(value))return value.some(scansResources);
  if(value!==null&&typeof value==='object'){
    const row=value as Record<string,unknown>;
    if(row['Node Type']==='Seq Scan'&&row['Relation Name']==='resources')return true;
    return Object.values(row).some(scansResources);
  }
  return false;
}

it.skipIf(!url || !audit || !proofFile)('resolves 100k scoped paths over HTTP with bounded batches and a restored PostgreSQL checkpoint', async () => {
  if (!url || !audit || !proofFile) throw Error('Explicit isolated metadata scope required');
  const proof = JSON.parse(await fs.readFile(proofFile,'utf8')) as Proof;
  const docker = process.platform==='win32' ? 'C:/Program Files/Docker/Docker/resources/bin/docker.exe' : 'docker';
  const command = (args:string[], input?:Buffer) => {
    const result=spawnSync(docker,args,{input,windowsHide:true,encoding:null,maxBuffer:32*1024*1024,timeout:30000});
    if (result.status!==0) throw Error('Owned fixture command failed: '+result.stderr.toString());
    return result.stdout;
  };
  const identity = JSON.parse(command(['container','inspect',proof.id]).toString()) as {Id:string;Name:string;Image:string;Created:string;Config:{Labels:Record<string,string>}}[];
  expect(identity[0]).toMatchObject({Id:proof.id,Name:'/'+proof.name,Image:proof.imageId,Created:proof.created});
  expect(identity[0]?.Config.Labels).toMatchObject(proof.labels);
  expect(proof.labels['com.exocortex.project']).toBe('incremental-sync');
  const endpoint = new URL(url);
  expect(endpoint.hostname).toBe('127.0.0.1'); expect(endpoint.port).toBe(String(proof.hostPort)); expect(endpoint.username).toBe('exo_incremental');
  const name='incpaths_'+randomUUID().replaceAll('-',''), restored=name+'_restore';
  const directory=path.join(audit,name); await fs.mkdir(directory,{recursive:true,mode:0o700});
  const admin=new Database(url), connection=new URL(url); connection.pathname='/'+name;
  const database=new PathMetadataDatabase(connection.toString());
  const storage=new LocalStorageAdapter(path.join(directory,'storage'));
  const repository=new PostgresFileRepository(database), files=new FileService(repository,storage);
  const devices=new DeviceService({files,repository:new PostgresDeviceRepository(database),pepper:'isolated-incremental-metadata-pepper-1234567890',
    options:{enabled:true,publicOrigin:'https://fixture.invalid',uploadChunkMaxBytes:8*1024*1024,propfindMaxItems:100,deleteMaxItems:2,deleteWindowMs:1000}});
  @Module({controllers:[SyncMetadataController],providers:[{provide:DEVICE_SERVICE,useValue:devices}]})
  class TestModule { readonly fixture='owned-incremental-metadata'; }
  const adapter=new FastifyAdapter({logger:false,bodyLimit:8*1024*1024}); registerSyncMetadataLimits(adapter.getInstance());
  let app:NestFastifyApplication|undefined, passed=false;
  const checks:string[]=[];
  try {
    const owner=await admin.withSql(sql=>sql<{name:string}[]>`SELECT session_user AS name`); expect(owner[0]?.name).toBe('exo_incremental');
    await admin.withSql(sql=>sql.unsafe(`CREATE DATABASE ${name}`));
    const applied=await migrate(connection.toString());
    await storage.initialize(); await files.initializeStorage();
    const a=await devices.createWindowsEnrollment('Assigned'), b=await devices.createPlutoEnrollment('Peer');
    const windows=await devices.redeemWindowsEnrollment(a.code,'incremental-test'), pluto=await devices.redeemPlutoEnrollment(b.code,'incremental-test');
    const root=a.device.syncRootId, peer=b.device.syncRootId;
    if (!root || !peer) throw Error('Assigned test roots missing');
    const folder=await files.createFolder(root,'Проект'), inactive=await files.createFolder(root,'inactive');
    await database.withSql(async sql=>{
      await sql`INSERT INTO resources(id,type,parent_id,name,storage_path,size_bytes,sha256,status)
        SELECT ('11111111-1111-7111-8111-'||lpad(to_hex(i),12,'0'))::uuid,'file',${folder.id}::uuid,
          'file-'||i::text,'synthetic/'||i::text,9007199254740993::bigint,repeat('a',64),'active'
        FROM generate_series(1,100000) AS i`;
      await sql`INSERT INTO resources(id,type,parent_id,name,storage_path,status) VALUES
        (${randomUUID()},'file',${peer},'peer-file','synthetic/peer','active'),
        (${randomUUID()},'file',${inactive.id},'hidden','synthetic/hidden','active')`;
      await sql`UPDATE resources SET status='trashed' WHERE id=${inactive.id}`;
      await sql`ANALYZE resources`;
    });
    app=await NestFactory.create<NestFastifyApplication>(TestModule,adapter,{logger:false}); app.setGlobalPrefix('api/v1'); await app.listen(0,'127.0.0.1');
    const address=adapter.getInstance().server.address(); if (!address || typeof address==='string') throw Error('HTTP port missing');
    const origin='http://127.0.0.1:'+String(address.port), base=`/api/v1/sync/roots/${root}`;
    const request=async(route:string,paths?:readonly string[],token:string|null=windows.token)=>{
      const response=await fetch(origin+route,{method:paths===undefined?'GET':'POST',headers:{...(token===null?{}:{authorization:'Bearer '+token}),'content-type':'application/json',connection:'close'},
        ...(paths===undefined?{}:{body:JSON.stringify({paths})})});
      const text=await response.text();return {status:response.status,text,json:():unknown=>JSON.parse(text)};
    };
    expect((await request(base+'/capabilities')).json()).toMatchObject({features:{batchResolve:true,newSyncEngine:false,conditionalVersions:false}});
    const mixed=await request(base+'/metadata/resolve',['Проект/file-500','missing','Проект/file-1','Проект/file-500','inactive/hidden','проект/file-1','Проект/File-1','Проект/file-1/child']);
    expect(mixed.status).toBe(200);
    const results=(mixed.json() as {results:{status:string;metadata?:{sizeBytes:string;name:string}}[]}).results;
    expect(results.map(row=>row.status)).toEqual(['found','not_found','found','found','not_found','not_found','not_found','not_found']);
    expect(results[0]?.metadata).toMatchObject({name:'file-500',sizeBytes:'9007199254740993'});
    expect(mixed.text).not.toMatch(/storagePath|tokenHash|currentVersionId|securityClassification/);
    checks.push('exact-case-unicode-duplicates-bigint-live-ancestors-file-parent');
    expect((await request(base+'/metadata/resolve',['../Peer/peer-file'])).status).toBe(400);
    expect((await request(base+'/metadata/resolve',Array<string>(501).fill('Проект/file-1'))).status).toBe(400);
    expect((await request(base+'/metadata/resolve',['Проект/file-1'],null)).status).toBe(401);
    expect((await request(`/api/v1/sync/roots/${peer}/metadata/resolve`,['peer-file'])).status).toBe(404);
    expect((await request(`/api/v1/sync/roots/${peer}/metadata/resolve`,['peer-file'],pluto.token)).status).toBe(200);
    checks.push('auth-peer-traversal-item-limits');
    let observations=0,requests=0;const started=performance.now(),initialStatements=database.pathStatements;
    for (let offset=0;offset<100000;offset+=500) {
      const batch=await request(base+'/metadata/resolve',Array.from({length:500},(_,n)=>'Проект/file-'+String(offset+n+1)));
      expect(batch.status).toBe(200);
      const rows=(batch.json() as {results:{status:string}[]}).results;
      expect(rows).toHaveLength(500); expect(rows.every(row=>row.status==='found')).toBe(true);
      observations+=rows.length; requests++;
      if (requests%20===0) await fs.writeFile(path.join(directory,'progress.json'),JSON.stringify({requests,observations}));
    }
    expect(observations).toBe(100000); expect(requests).toBe(200);
    expect(database.pathStatements-initialStatements).toBe(200);
    const recorded=database.lastPathQuery;if(!recorded)throw Error('No path query captured');
    const strings=[...recorded.strings];strings[0]='EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+(strings[0]??'');
    const template=Object.assign(strings,{raw:[...strings]}) as unknown as TemplateStringsArray;
    const explain=await database.withSql(sql=>Reflect.apply(sql,sql,[template,...recorded.parameters]) as Promise<unknown>);
    expect(scansResources(explain)).toBe(false);
    await fs.writeFile(path.join(directory,'explain.json'),JSON.stringify(explain,null,2));
    await fs.writeFile(path.join(directory,'100k-paths.json'),JSON.stringify({observations,requests,metadataSelects:200,resourcesSequentialScan:false,elapsedMs:performance.now()-started,scope:'Synthetic PostgreSQL catalog and actual loopback HTTP, not 100k physical source files'},null,2));
    checks.push('100k-observations-200-http-requests');
    const oversized=JSON.stringify({paths:['Проект/file-1']})+' '.repeat(SYNC_METADATA_MAX_BYTES);
    const limited=await fetch(origin+base+'/metadata/resolve',{method:'POST',headers:{authorization:'Bearer '+windows.token,'content-type':'application/json',connection:'close'},body:oversized});
    expect(limited.status).toBe(413);await limited.arrayBuffer();
    const snapshot=async(db:Database)=>{
      const tables=await db.withSql(sql=>sql<{tablename:string}[]>`SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`);
      const pins:Record<string,unknown>={};
      for (const table of tables) {
        if (!/^[a-z_][a-z0-9_]*$/.test(table.tablename)) throw Error('Unexpected fixture identifier');
        pins[table.tablename]=await db.withSql(sql=>sql.unsafe(`SELECT count(*)::text AS rows,encode(sha256(convert_to(coalesce(string_agg(encode(sha256(convert_to(row_to_json(t)::text,'UTF8')),'hex'),'' ORDER BY row_to_json(t)::text),''),'UTF8')),'hex') AS sha256 FROM public.${table.tablename} t`));
      }
      return pins;
    };
    const before=await snapshot(database);
    const dump=command(['exec',proof.id,'pg_dump','-U','exo_incremental','-d',name,'--format=custom','--no-owner','--no-privileges']);
    await fs.writeFile(path.join(directory,'before-root-mutations.dump'),dump,{flag:'wx',mode:0o600});
    expect(command(['exec','-i',proof.id,'pg_restore','--list'],dump).length).toBeGreaterThan(0);
    await admin.withSql(sql=>sql.unsafe(`CREATE DATABASE ${restored}`));
    command(['exec','-i',proof.id,'pg_restore','-U','exo_incremental','-d',restored,'--exit-on-error'],dump);
    const restoreUrl=new URL(connection);restoreUrl.pathname='/'+restored;const restoreDb=new Database(restoreUrl.toString());
    try { expect(await snapshot(restoreDb)).toEqual(before); } finally { await restoreDb.close(); }
    await fs.writeFile(path.join(directory,'checkpoint.json'),JSON.stringify({restored,allPublicTablesMatched:true,pins:before},null,2));
    checks.push('coherent-dump-restored-all-public-table-pins');
    await database.withSql(sql=>sql`UPDATE resources SET status='trashed' WHERE id=${root}`);
    expect((await request(base+'/metadata/resolve',['Проект/file-1'])).status).toBe(404);
    await database.withSql(sql=>sql`UPDATE resources SET status='active' WHERE id=${root}`);
    await database.withSql(sql=>sql`UPDATE devices SET can_read=false WHERE id=${a.device.id}`);
    expect((await request(base+'/metadata/resolve',['Проект/file-1'])).status).toBe(403);
    await database.withSql(sql=>sql`UPDATE devices SET can_read=true,state='revoked' WHERE id=${a.device.id}`);
    expect((await request(base+'/metadata/resolve',['Проект/file-1'])).status).toBe(401);
    checks.push('live-root-read-right-and-revocation');passed=true;
    await fs.writeFile(path.join(directory,'results.json'),JSON.stringify({passed,checks,name,restored,applied,sourceRoot:root,peer,observations,requests,scope:'100k synthetic catalog; actual PostgreSQL and HTTP; no production data'},null,2));
  } finally {
    await app?.close();await storage.close();await database.close();await admin.close();
    await fs.writeFile(path.join(directory,'retained.json'),JSON.stringify({name,restored,passed,sourceAndRestoreRetained:true},null,2));
  }
},120000);
