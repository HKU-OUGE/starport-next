import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureLocalTraining } from '../scripts/configure-local-training.mjs';
import { createCompute } from '../packages/control/compute.mjs';
import { loadControlOptions } from '../packages/control/config.mjs';
import { controlNodes } from '../packages/control/compute-nodes.mjs';
import { localLogWindow } from '../packages/control/local-training.mjs';
import { snapshotControl } from '../packages/control/config-transfer.mjs';
import { createJobManagement } from '../packages/control/job-management.mjs';

const node = {id:'local', adapter:'starport-local', url:'http://127.0.0.1:19093/', name:'Local GPU'};
const request = {node:'local', files:{'verify.py':'eA=='}, entry:'verify.py', gpus:1};
const id = '1'.repeat(32);
const token = 'private-test-value-'.repeat(2);
const result = Buffer.from('trained');
const sha256 = crypto.createHash('sha256').update(result).digest('hex');

function temp(t) {
  const state = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'starport-local-'));
  t.after(()=>fs.rmSync(state,{recursive:true,force:true}));
  return state;
}

function service() {
  const health = {ready:true, accepting_new_jobs:true, local_ea_ready:true, max_parallel_local:1,
    network:'router-proxy-only', limits:{server_max_gpus:32,max_timeout:3600}, targets:{
      local:{ready:true, environments:['base','a3-ea'], max_gpus:1,
        environment_resources:{'a3-ea':{max_cpus:12, max_memory_gib:20, default_cpus:8,
          default_memory_gib:12, max_gpus:1, private_value:'private-edge'}}},
      server:{provider:'private-edge'} }};
  const control = {health, active:[], calls:[], payloads:[]};
  control.fetcher = async (url, options) => {
    assert.equal(options.headers.authorization,'Bearer '+token);
    assert.equal(options.redirect,'error');
    const route = url.pathname + url.search;
    control.calls.push([options.method,route]);
    if (route === '/health') return Response.json(health);
    if (route === '/jobs?scope=active') return Response.json(control.active);
    if (route === '/jobs' && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      control.payloads.push(payload);
      if (control.unknown) return Response.json({error:'connection_reset'}, {status:503});
      if (control.conflict) return Response.json({error:'local_task_limit', job_created:false}, {status:409});
      return Response.json({id,target:'local',environment:payload.environment,status:'provisioning',gpus:1}, {status:201});
    }
    const data = {id,target:'local',environment:control.payloads[0]?.environment, status:'completed',
      gpus:1,allocation_released:true,cleanup_finished:true,private_field:'private-edge',
      artifacts:[{path:'weights.bin',bytes:result.length,sha256}]};
    if (route === '/jobs/'+id+'/logs') return Response.json({text:'xy好z',debug:'private-edge'});
    if (route === '/jobs/'+id+'/cancel') return Response.json({...data,status:'cancelled'});
    if (route === '/jobs/'+id) return Response.json(data);
    if (route === '/jobs/'+id+'/artifact/weights.bin') return new Response(result);
    throw Error('unexpected route');
  };
  return control;
}

async function fixture(t) {
  const state = temp(t), backend = service();
  const c=await createCompute({state,connections:[{...node,token}],fetcher:backend.fetcher});
  t.after(()=>c.close());
  const call = (route,body,project='check') => fetch('http://127.0.0.1:'+c.port+route,{
    method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+c.capability(project)},
    body:body===undefined?undefined:JSON.stringify(body)});
  return {c,backend,call};
}

test('local task protocol, shared capacity, byte logs and verified panel downloads', async t => {
  const {c,backend,call}=await fixture(t);
  const health=await c.health();
  assert.equal(health.limits.server_max_gpus,1);
  assert.equal(health.limits.server_max_cpus,12);
  assert.ok(!JSON.stringify(health).includes('private-edge'));
  assert.equal((await c.resources('local')).environments.base.fixed,true);
  const job=await (await call('/jobs',request)).json();
  assert.notEqual(job.id,id);
  assert.deepEqual(backend.payloads[0],{target:'local',files:request.files,entry:request.entry,
    language:'en',environment:'a3-ea',cpus:8,memory_gib:12,args:[],timeout:120,gpus:1,distributed:false});
  const jobs=createJobManagement(c);
  const detail=await jobs.detail(job.id);
  assert.equal(detail.resources_released,true);
  assert.equal(detail.config.environment,'a3-ea');
  assert.ok(!JSON.stringify(detail).includes('private-edge'));
  const logs=await jobs.logs(job.id,2);
  assert.equal(logs.text,'好z');
  assert.equal(logs.next_cursor,6);
  assert.equal((await jobs.logs(job.id,6)).text,'');
  const {response}=await jobs.artifact(job.id,'weights.bin');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),result);
  const count=backend.calls.length;
  for (const suffix of ['', '/logs', '/config','/artifact/weights.bin','/cancel']) {
    assert.equal((await call('/jobs/'+job.id+suffix,suffix==='/cancel'?{}:undefined,'other')).status,403);
  }
  assert.equal(backend.calls.length,count);
  assert.equal((await call('/management/resume',{})).status,403);
  assert.equal((await call('/jobs/'+job.id+'/artifact/missing')).ok,false);
});

test('local adapter rejects remote targets, host paths, unsupported shells and allocations', async t => {
  const {backend,c,call}=await fixture(t);
  for(const extra of [{target:'server'},{gpus:2},{gpus:0},{distributed:true},{language:'bash'},
    {backend:'nccl'},{cpus:13},{memory_gib:25},{timeout:2},{node:undefined},{environment:'other'},
    {files:{'../a.py':'eA=='}},{files:{'verify.py':'not encoded'}},{mounts:[{path:'/example'}]},
    {dependency_layer:'secret'},{python_environment:'something'}]){
    assert.equal((await call('/jobs',{...request,...extra})).ok,false);
  }
  assert.equal(backend.payloads.length,0);
  await assert.rejects(c.manageResource('local','auto-conda',{}),/read_only/);
  backend.health.network='unknown';
  assert.equal((await c.health()).ready,false);
  assert.equal((await call('/jobs',request)).ok,false);
  assert.equal(backend.payloads.length,0);
  backend.health.network='router-proxy-only';
  backend.active=[{target:'local',environment:'a3-ea',status:'completed',allocation_released:false,id:'foreign-job'}];
  const h=await c.health();
  assert.equal(h.busy,true);assert.equal(h.acceptingNewJobs,false);
  assert.ok(!JSON.stringify(h).includes('foreign-job'));
  assert.equal((await (await call('/jobs',request)).json()).error,'local_task_limit');
  assert.deepEqual(c.jobs(),[]);
});

test('local base request omits fixed resource overrides, cancellation remains scoped', async t => {
  const {call,backend}=await fixture(t);
  const job=await (await call('/jobs',{...request,environment:'base'})).json();
  assert.equal(backend.payloads[0].target,'local');
  assert.equal(backend.payloads[0].environment,'base');
  assert.ok(!('cpus' in backend.payloads[0]));
  const status=await (await call('/jobs/'+job.id+'/cancel',{})).json();
  assert.equal(status.status,'cancelled');assert.equal(status.id,job.id);
});

test('known conflict is rejected; uncertain submissions retain a single reconciliation record',async t=>{
  const {call,c,backend}=await fixture(t);
  backend.conflict=true;
  assert.equal((await call('/jobs',request)).status,409);
  assert.equal(c.jobs().length,0);
  backend.unknown=true;
  const response=await call('/jobs',request);
  assert.match((await response.json()).error,/outcome_unknown/);
  assert.equal(c.jobs().length,1);assert.ok(c.jobs()[0].outcomeUnknown);
  assert.equal(backend.payloads.length,2);
});

test('operator setup is private, idempotent and preserves legacy connection and selection',async t=>{
  const state=temp(t),backend=service(),file=path.join(state,'host-control.json');
  const options={config:file,'token-file':'local.token',url:node.url};
  const cfg={format:'starport-host-control',version:1,port:18961,
    compute:{url:'http://127.0.0.1:19091/',tokenFile:'remote.token'}};
  fs.writeFileSync(file, JSON.stringify(cfg));
  for (const name of ['local.token','remote.token']) fs.writeFileSync(path.join(state,name),token,{mode:0o600});
  const check=await configureLocalTraining(options,backend.fetcher);
  assert.equal(check.applied,false);assert.deepEqual(JSON.parse(fs.readFileSync(file)),cfg);
  assert.equal((await configureLocalTraining({...options,apply:true},backend.fetcher)).applied,true);
  assert.equal((await configureLocalTraining({...options,apply:true},backend.fetcher)).applied,false);
  const loaded=loadControlOptions(file);
  assert.equal(loaded.defaultComputeNode,'primary');assert.equal(loaded.computeNodes[1].adapter,node.adapter);
  assert.ok(!fs.readFileSync(file,'utf8').includes(token));
  assert.ok(!JSON.stringify(snapshotControl(file,{includeSecrets:true})).includes(token));
  for(const override of [{url:'https://example.invalid/'},{url:'http://127.0.0.1:1234/private'},
      {adapter:'mystery'},{workerComputeFile:'other'},{ssh:{}}]){
    assert.throws(()=>controlNodes({computeNodes:[{...node,...override}]}));
  }
  await assert.rejects(configureLocalTraining({...options,id:'primary',apply:true},backend.fetcher),/conflict/);
});

test('UTF-8 cursor never splits a character and a shorter log can restart',()=>{
  assert.equal(localLogWindow({text:'好z'},new URLSearchParams('limit=1'),false).next_cursor,3);
  assert.throws(()=>localLogWindow({text:'好z'},new URLSearchParams('cursor=1'),false),/invalid_cursor/);
  assert.equal(localLogWindow({text:'ok'},new URLSearchParams('cursor=9'),true).reset,true);
});
