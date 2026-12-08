import 'reflect-metadata';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Database, migrate } from '@saturn/database';
import { FileService, PostgresFileRepository } from '@saturn/file-core';
import { LocalStorageAdapter } from '@saturn/storage';
import { DeviceService, PostgresDeviceRepository } from '@saturn/sync';
import { expect, it } from 'vitest';
import { SyncMetadataController } from './sync-metadata.controller.js';
import { registerSyncMetadataLimits } from './sync-metadata-limits.js';
import { DEVICE_SERVICE } from './tokens.js';

// An explicit own PostgreSQL + NTFS + .NET fixture, separately evidenced from
// ordinary CI. It never installs a CA or changes the production TLS policy.
const url=process.env.INCREMENTAL_METADATA_DATABASE_URL;
const directory=process.env.INCREMENTAL_SOCKET_DIRECTORY;
const source=process.env.INCREMENTAL_SOCKET_SOURCE;
const proofFile=process.env.INCREMENTAL_METADATA_POSTGRES_PROOF;
const hyperion=process.env.INCREMENTAL_SOCKET_HYPERION;
const clientRoot=hyperion??process.env.INCREMENTAL_SOCKET_NEPTUNE;
const clientProject=hyperion
  ? 'tests/Hyperion.Core.Tests/Hyperion.Core.Tests.csproj'
  : 'tests/Neptune.Core.Tests/Neptune.Core.Tests.csproj';

it.skipIf(!url||!directory||!source||!proofFile||!clientRoot)('production Windows metadata reader verifies physical100k through actual HTTPS, Nest and PostgreSQL',async()=>{
  if(!url||!directory||!source||!proofFile||!clientRoot)throw Error('Explicit own socket fixture required');
  const sourceRoot=source;
  const proof=JSON.parse(await fs.readFile(proofFile,'utf8')) as {id:string;name:string;imageId:string;created:string;hostPort:number;labels:Record<string,string>};
  const inspected=spawnSync('C:/Program Files/Docker/Docker/resources/bin/docker.exe',['container','inspect',proof.id],{encoding:'utf8',windowsHide:true,timeout:30000});
  if(inspected.status!==0)throw Error('Own PostgreSQL identity unavailable');
  const actual=JSON.parse(inspected.stdout) as {Id:string;Name:string;Image:string;Created:string;Config:{Labels:Record<string,string>}}[];
  expect(actual[0]).toMatchObject({Id:proof.id,Name:'/'+proof.name,Image:proof.imageId,Created:proof.created});expect(actual[0]?.Config.Labels).toMatchObject(proof.labels);
  expect(proof.labels['com.exocortex.project']).toBe('incremental-sync');
  const endpoint=new URL(url);expect(endpoint.hostname).toBe('127.0.0.1');expect(endpoint.port).toBe(String(proof.hostPort));expect(endpoint.username).toBe('exo_incremental');
  const tls=JSON.parse(await fs.readFile(path.join(directory,'tls-public.json'),'utf8')) as {certificate:string;privateKey:string;sha256:string};
  const sourceResult=JSON.parse(await fs.readFile(path.join(path.dirname(source),'result.json'),'utf8')) as {source:string;files:number};
  expect(path.resolve(sourceResult.source)).toBe(path.resolve(source));expect(sourceResult.files).toBe(100000);
  const run=path.join(directory,'run-'+randomUUID());await fs.mkdir(run,{mode:0o700});
  const name='incnative_'+randomUUID().replaceAll('-','');const connection=new URL(url);connection.pathname='/'+name;
  const admin=new Database(url),database=new Database(connection.toString());
  const storage=new LocalStorageAdapter(path.join(run,'storage'));
  const files=new FileService(new PostgresFileRepository(database),storage);
  const devices=new DeviceService({files,repository:new PostgresDeviceRepository(database),pepper:'incremental-native-socket-pepper-1234567890',
    options:{enabled:true,publicOrigin:'https://fixture.invalid',uploadChunkMaxBytes:8*1024*1024,propfindMaxItems:100,deleteMaxItems:2,deleteWindowMs:1000}});
  @Module({controllers:[SyncMetadataController],providers:[{provide:DEVICE_SERVICE,useValue:devices}]})
  class SocketModule {readonly fixture='explicit-native-socket';}
  let app:NestFastifyApplication|undefined,passed=false;
  try{
    const owner=await admin.withSql(sql=>sql<{name:string}[]>`SELECT session_user AS name`);expect(owner[0]?.name).toBe('exo_incremental');
    await admin.withSql(sql=>sql.unsafe(`CREATE DATABASE ${name}`));await migrate(connection.toString());await storage.initialize();await files.initializeStorage();
    const enrollment=await devices.createWindowsEnrollment('Assigned'),peer=await devices.createPlutoEnrollment('Peer');
    const credential=await devices.redeemWindowsEnrollment(enrollment.code,'incremental-native-socket');
    const root=enrollment.device.syncRootId,peerRoot=peer.device.syncRootId;if(!root||!peerRoot)throw Error('Assigned socket roots missing');
    const sourceFolder=await files.createFolder(root,'source');
    const folders=new Map<string,string>([['',sourceFolder.id]]);
    const rows:{id:string;parent_id:string;name:string;storage_path:string;size_bytes:string;sha256:string;relative:string}[]=[];
    async function walk(relative:string):Promise<void>{
      const entries=await fs.readdir(path.join(sourceRoot,relative),{withFileTypes:true});entries.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
      for(const entry of entries){
        if(entry.isSymbolicLink())throw Error('Native fixture cannot follow links');
        const child=relative?relative+'/'+entry.name:entry.name;
        const parent=folders.get(relative);if(!parent)throw Error('Unresolved synthetic parent');
        if(entry.isDirectory()){const folder=await files.createFolder(parent,entry.name);folders.set(child,folder.id);await walk(child);}
        else if(entry.isFile()){
          const bytes=await fs.readFile(path.join(sourceRoot,child));expect(bytes.length).toBe(4);
          const id=randomUUID();rows.push({id,parent_id:parent,name:entry.name,storage_path:'synthetic/'+id,size_bytes:String(bytes.length),sha256:createHash('sha256').update(bytes).digest('hex'),relative:child});
        }
      }
    }
    await walk('');expect(rows.length).toBe(100000);
    for(let offset=0;offset<rows.length;offset+=500){
      const batch=rows.slice(offset,offset+500);
      await database.withSql(sql=>sql`INSERT INTO resources(id,type,parent_id,name,storage_path,size_bytes,sha256,status)
        SELECT x.id::uuid,'file',x.parent_id::uuid,x.name,x.storage_path,x.size_bytes::bigint,x.sha256,'active'
        FROM jsonb_to_recordset(${sql.json(batch)}::jsonb) AS x(id text,parent_id text,name text,storage_path text,size_bytes text,sha256 text)`);
    }
    await database.withSql(sql=>sql`ANALYZE resources`);
    const resourcePin=()=>database.withSql(sql=>sql`SELECT count(*)::text AS rows,
      encode(sha256(convert_to(string_agg(row_to_json(r)::text,'' ORDER BY r.id),'UTF8')),'hex') AS sha256 FROM resources r`);
    const before=await resourcePin();
    const adapter=new FastifyAdapter({logger:false,bodyLimit:8*1024*1024,https:{key:await fs.readFile(tls.privateKey),cert:await fs.readFile(tls.certificate)}});
    registerSyncMetadataLimits(adapter.getInstance());
    const statuses:Record<string,number>={};
    adapter.getInstance().addHook('onResponse',async(request,reply)=>{if(request.url.endsWith('/metadata/resolve')){const key=String(reply.statusCode);statuses[key]=(statuses[key]??0)+1;}});
    app=await NestFactory.create<NestFastifyApplication>(SocketModule,adapter,{logger:false});app.setGlobalPrefix('api/v1');await app.listen(0,'127.0.0.1');
    const address=adapter.getInstance().server.address();if(!address||typeof address==='string')throw Error('Owned TLS listener absent');
    const origin='https://127.0.0.1:'+String(address.port);
    const spec=path.join(run,'client-spec.json');await fs.writeFile(spec,JSON.stringify({origin,rootId:root,peerRootId:peerRoot,token:credential.token,
      certificateFile:tls.certificate,certificateSha256:tls.sha256,source,directory:run}),{flag:'wx',mode:0o600});
    const env:NodeJS.ProcessEnv={...process.env,INCREMENTAL_SOCKET_SPEC:spec};delete env.INCREMENTAL_METADATA_DATABASE_URL;
    const result=await new Promise<number>((resolve,reject)=>{
      const child=spawn(process.env.INCREMENTAL_SOCKET_DOTNET??'dotnet',['test',clientProject,'--no-build','--no-restore',
        '--filter','FullyQualifiedName~ActualSaturnHttpsResolvesPhysical100kAndRejectsBadTrustCredentialAndPeerRoot','--logger',`trx;LogFileName=socket-native-${name}.trx`,
        '--results-directory',path.resolve(directory,'../../results')],{cwd:clientRoot,env,windowsHide:true,shell:false,stdio:['ignore','pipe','pipe']});
      const output:string[]=[];child.stdout.on('data',(chunk:Buffer)=>output.push(chunk.toString()));child.stderr.on('data',(chunk:Buffer)=>output.push(chunk.toString()));
      child.once('error',reject);child.once('exit',code=>{void fs.writeFile(path.join(run,'client.log'),output.join('')).then(()=>resolve(code??1),reject);});
    });
    expect(result).toBe(0);
    const client=JSON.parse(await fs.readFile(path.join(run,'client-result.json'),'utf8')) as {files:number;bytes:number;batches:number;pathDigest:string};
    const expected=createHash('sha256');for(const row of rows.sort((a,b)=>a.relative<b.relative?-1:a.relative>b.relative?1:0))expected.update('source/'+row.relative+'\n'+row.sha256+'\n');
    expect(client).toMatchObject({files:100000,bytes:400000,batches:200,pathDigest:expected.digest('hex')});
    expect(statuses).toMatchObject({'200':200,'401':1,'404':1});expect(await resourcePin()).toEqual(before);passed=true;
    await fs.writeFile(path.join(run,'result.json'),JSON.stringify({passed,name,client,statuses,resourcesUnchanged:true,
      scope:'Actual production Windows reader, TLS/Nest/DeviceService/PostgreSQL and100k physical NTFS sources; scheduling/DAV qualified separately'},null,2));
  }finally{
    await app?.close();await storage.close();await database.close();await admin.close();
    await fs.writeFile(path.join(run,'retained.json'),JSON.stringify({name,passed,databaseRetained:true}));
  }
},600000);
