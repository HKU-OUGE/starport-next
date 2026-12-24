import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {credentials,discover,privateText} from '../packages/control/dsw-cloud.mjs';
import {configureDsw,budget} from '../packages/control/dsw-configure.mjs';
import {probeJob,provision} from '../packages/control/dsw-worker.mjs';
import {loadWorkerConnection,workerSshArgs} from '../packages/control/worker-transport.mjs';
import {loadControlOptions} from '../packages/control/config.mjs';
import {read,writePrivate} from '../packages/runtime/common.mjs';

const auth={accessKeyId:'sample',accessKeySecret:'private-fixture',regionId:'region-test'};
const row={instanceId:'dsw-'+String(1).padStart(16,'0'),instanceName:'example-node',status:'Running',workspaceId:'123',
  requestedResource:{CPU:'8',GPU:'2',memory:'24Gi'}};
const cloud=()=>({list:async()=>({totalCount:1,instances:[row]}),get:async()=>row});
function fixture(t){
  const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'next dsw '));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const save=(name,value)=>{const file=path.join(dir,name); writePrivate(file,value); return file;};
  const token=save('local-token','a'.repeat(48));
  const node={id:'local',adapter:'starport-local',tokenFile:path.basename(token),url:'http://127.0.0.1:18772/'};
  const config=save('host-control.json',{format:'starport-host-control',version:1,computeNodes:[node],
    nodesFile:'nodes.json',proxyBinary:'proxy',port:19091});
  save('nodes.json',{nodes:[{}]});save('proxy','fixture');
  const key=Buffer.concat([Buffer.from([0,0,0,11]),Buffer.from('ssh-ed25519'),Buffer.from([0,0,0,32]),Buffer.alloc(32,1)]);
  const opts={config,'credentials-file':save('cloud.ini',auth),identity:save('identity',['-----BEGIN OPENSSH',' PRIVATE KEY-----','\nfixture'].join('')),
    'host-key-file':save('host.pub','ssh-ed25519 '+key.toString('base64')+' stripped-comment'),apply:true,'install-worker':true};
  const deps={cloud,proxyClient:async dst=>{
    const name=process.platform==='win32'?'proxyclient.exe':'proxyclient';
    writePrivate(path.join(dst,name),'fixture');return name;
  },provision:async()=>'b'.repeat(64),verifyWorker:async()=>({isolation:true,controlledHttps:true,
      logs:true,artifactVerified:true,resourcesReleased:true,gpusTested:0})};
  return {dir,opts,deps};
}
test('credential inputs are explicit, profile-aware and reject ambiguous secrets',()=>{
  for(const text of [JSON.stringify(auth),
    '[default]\naccess_key_id=sample\naccess_key_secret=private-fixture\nregion=region-test',
    "accesskeyid = 'sample'\naccesskeysecret = 'private-fixture'\nregionid='region-test'",
    '\uFEFFAccessKey ID,AccessKey Secret,RegionId\nsample,private-fixture,region-test',
    JSON.stringify({current:'default',profiles:[{name:'default',...auth}]})]) {
    assert.deepEqual(credentials(text),auth);
  }
  assert.equal(credentials(JSON.stringify({...auth,stsToken:'fixture+=/'})).securityToken,'fixture+=/');
  assert.throws(()=>credentials(JSON.stringify({...auth,access_key_id:'other'})),/invalid_credential_field/);
  assert.throws(()=>credentials(JSON.stringify({...auth,accessKeySecret:"sample'\n"})),/invalid_credential_field/);
});
test('discover all resource groups with pagination; do not pick an ambiguous server or leak details',async()=>{
  const second={...row,instanceId:'dsw-'+String(2).padStart(16,'0')};
  const make=()=>({list:async q=>{
    assert.equal(q.resourceId,'ALL');
    return {totalCount:2,instances:q.pageNumber===1?[row]:[second]};
  },get:async()=>second});
  const v=await discover(auth,{},make);
  assert.equal(v.inventory.length,2);
  assert.doesNotMatch(JSON.stringify(v),/dsw-|example-node|private-fixture/);
  await assert.rejects(discover(auth,{apply:true},make),/choose_dsw_instance/);
  assert.equal((await discover(auth,{ref:v.inventory[1].ref},make)).instanceId,second.instanceId);
  await assert.rejects(discover(auth,{instance:'dsw-proxy'},make),/dsw_instance_id_required/);
  await assert.rejects(discover(auth,{instance:row.instanceId},make),/dsw_instance_mismatch/);
  await assert.rejects(discover(auth,{apply:true,instance:row.instanceId},()=>({get:async()=>({...row,status:'Stopped'})})),/not_running/);
  await assert.rejects(discover(auth,{},()=>({list:async()=>{throw new Error('private-fixture');}})),/dsw_api_unavailable/);
});
test('enrolment is private, bounded, preserves the default, and is idempotent',async t=>{
  const {dir,opts,deps}=fixture(t);
  const before=fs.readFileSync(opts.config);
  await configureDsw({...opts,apply:false},deps);
  assert.deepEqual(fs.readFileSync(opts.config),before);
  assert.equal(fs.existsSync(path.join(dir,'dsw')),false);
  const report=await configureDsw(opts,deps);
  assert.equal(report.changed,true);
  const config=read(opts.config);
  assert.equal(config.defaultComputeNode,'local');
  assert.equal(config.computeNodes.length,2);
  assert.notEqual(new URL(config.computeNodes[1].url).port,'19091');
  assert.equal(loadControlOptions(opts.config).computeNodes[1].id,'dsw-1');
  const file=path.join(dir,read(path.join(dir,'worker-dsw-1.json')).connectionFile);
  const c=loadWorkerConnection(file);
  const args=workerSshArgs(c,file);
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  assert.ok(args.some(s=>s.includes('ProxyCommand=')&&s.includes('--config-file=')));
  assert.doesNotMatch(JSON.stringify([config,report,args]),/private-fixture|stripped-comment|PRIVATE KEY/);
  assert.doesNotMatch(fs.readFileSync(c.knownHostsFile,'utf8'),/stripped-comment/);
  assert.throws(()=>workerSshArgs({...c,proxyClient:'$UNTRUSTED'},file),/invalid_dsw_proxy_path/);
  deps.verifyWorker=async()=>assert.fail('a registered node must not start another probe');
  assert.equal((await configureDsw(opts,deps)).changed,false);
  await assert.rejects(configureDsw({...opts,id:'other'},deps),/already_registered/);
  await assert.rejects(configureDsw({...opts,cpus:'6'},deps),/binding_changed/);
  writePrivate(c.credentialsFile,'edited');
  await assert.rejects(configureDsw(opts,deps),/binding_changed/);
});
test('failed verification, missing trust and changed config leave admission closed',async t=>{
  const {opts,deps}=fixture(t);
  const before=read(opts.config);
  await assert.rejects(configureDsw({...opts,'host-key-file':null},deps),/host_public_key_required/);
  await assert.rejects(configureDsw(opts,{...deps,verifyWorker:async()=>({isolation:true})}),/incomplete_dsw_verification/);
  assert.deepEqual(read(opts.config),before);
  const another={...before,port:19221};
  const changed=async()=>{writePrivate(opts.config,another);return deps.verifyWorker();};
  await assert.rejects(configureDsw(opts,{...deps,verifyWorker:changed}),/control_configuration_changed/);
  assert.deepEqual(read(opts.config),another);
});
test('no automatic GPU claim, no takeover and no GPU change on a foreign worker',async()=>{
  assert.equal(budget({},{}).limits.gpus,0);
  assert.throws(()=>budget({'gpu-indices':'2'},{gpus:2}),/gpu_indices/);
  assert.throws(()=>budget({'gpu-indices':'0,0'},{gpus:2}),/gpu_indices/);
  const args={...budget({'gpu-indices':'0'},{gpus:2}),install:true};
  const inspect=async(file,header)=>{
    assert.equal(header.action,'inspect');
    return {installed:true,owned:false,receipt:'a'.repeat(64),cpus:4,memoryGiB:8,indices:[]};
  };
  await assert.rejects(provision(args,inspect),/existing_worker_reuse_required/);
  await assert.rejects(provision({...args,install:false,reuse:true},inspect),/budget_or_devices_mismatch/);
});
test('unknown probe submission cannot be replayed on reconnection',async t=>{
  const {dir}=fixture(t);
  const file=path.join(dir,'probe.json'), limits=budget({},{}).limits;
  let calls=0;
  const request=async(url,opts)=>{
    if(url.endsWith('/health'))return Response.json({ready:true,accepting_new_jobs:true,
      limits:{server_max_cpus:4,server_max_memory_gib:7,server_max_gpus:0}});
    assert.equal(opts.method,'POST');calls++;throw new Error('lost_ack');
  };
  await assert.rejects(probeJob('http://localhost','sample',limits,file,request),/lost_ack/);
  await assert.rejects(probeJob('http://localhost','sample',limits,file,request),/outcome_unknown/);
  assert.equal(calls,1);
});
test('CLI redacts invalid files and refuses public operator files',t=>{
  const {opts}=fixture(t),file=opts['credentials-file'];
  writePrivate(file,'{"invalid":"private-fixture"}');
  const p=spawnSync(process.execPath,['scripts/configure-dsw.mjs','--credentials-file',file],{encoding:'utf8'});
  assert.notEqual(p.status,0);
  assert.deepEqual(JSON.parse(p.stderr),{error:'missing_access_key'});
  assert.equal(p.stdout,'');
  if(process.platform!=='win32'){
    fs.chmodSync(file,0o644);assert.throws(()=>privateText(file),/permissions_required/);
  }
});
test('a different egress requires fresh proof after the old probe releases resources',async t=>{
  const {dir}=fixture(t);
  const receipt=path.join(dir,'probe.json'),limits=budget({},{}).limits;
  const old='a'.repeat(32),job='b'.repeat(32);
  writePrivate(receipt,{job:old,scope:'past'});
  let released=false,submissions=0;
  const handler=async (route,opts)=>{
    if(route.endsWith('/health'))return Response.json({ready:true,accepting_new_jobs:true,
      limits:{server_max_cpus:4,server_max_memory_gib:7,server_max_gpus:0}});
    if(route.endsWith('/'+old))return Response.json({id:old,status:released?'completed':'running',resources_released:released});
    if(opts.method==='POST'){submissions++;return Response.json({id:job});}
    if(route.endsWith('/'+job))return Response.json({id:job,status:'completed',resources_released:true,exit_code:0});
    if(route.endsWith('/logs'))return Response.json({text:'DSW_PROBE_OK'});
    if(route.endsWith('/result.txt'))return new Response('STARPORT_REMOTE_OK\n');
    assert.fail('unexpected route');
  };
  const invoke=()=>probeJob('http://localhost','sample',limits,receipt,handler,'current');
  await assert.rejects(invoke(),/pending_reconcile/);
  assert.equal(submissions,0);
  released=true;
  assert.equal((await invoke()).available.memory_gib,7);
  assert.equal((await invoke()).artifactVerified,true);
  assert.equal(submissions,1);
  assert.deepEqual(read(receipt),{job,scope:'current'});
});
