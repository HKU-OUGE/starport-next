import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {pipeline} from 'node:stream/promises';
import {cleanEnv,error,executable,privateDir,read,writePrivate,hash,sleep} from '../runtime/common.mjs';
import {downloadVerified} from '../installer/download.mjs';
import {workerSshArgs,loadWorkerConnection,WorkerRemote} from './worker-transport.mjs';
import {createWorkerComputeBridge} from './worker-compute.mjs';
import {managedProxy} from '../runtime/managed-proxy.mjs';
import {createEgress,DEFAULT_HOSTS} from '../runtime/egress.mjs';

const assets=read(new URL('../installer/dsw-assets.json',import.meta.url));
const source=name=>fs.readFileSync(new URL('../worker/'+name,import.meta.url));
const digest=data=>crypto.createHash('sha256').update(data).digest('hex');
export async function proxyClient(dir) {
  const spec=assets.proxyclient[process.platform+'-'+process.arch];
  if(!spec) throw error('dsw_platform_unsupported');
  const name=process.platform==='win32'?'proxyclient.exe':'proxyclient';
  const target=path.join(dir,name);
  await asset(spec,target);
  if(process.platform!=='win32') fs.chmodSync(target,0o700);
  return name;
}
async function asset(spec,file) {
  for(const f of [file,file+'.partial']) {
    try {
      const st=fs.lstatSync(f);
      if(!st.isFile()||st.nlink!==1) throw error('unsafe_dsw_asset');
    } catch(e) { if(e.code!=='ENOENT') throw e; }
  }
  await downloadVerified(spec.url,file,spec.sha256);
  if(await hash(file)!==spec.sha256) throw error('dsw_asset_mismatch');
  return file;
}

// Only this fixed helper runs over operator SSH. No shell text is taken from the caller.
export function bootstrapCommand() {
  return "python3 -I -c '"+source('dsw_setup.py').toString('utf8').replaceAll('\r\n','\n').replaceAll("'","'\\''")+"'";
}
export async function invokeSetup(connectionFile,header,files=[]) {
  const ssh=executable('ssh');
  if(!ssh) throw error('openssh_required');
  const connection=loadWorkerConnection(connectionFile);
  const args=workerSshArgs(connection,connectionFile);
  const child=spawn(ssh,[...args,bootstrapCommand()],{env:cleanEnv(),shell:false,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const timer=setTimeout(()=>child.kill(),files.length?1800000:180000);
  let out='';
  child.stdout.on('data',data=>{out+=data;if(out.length>8192)child.kill();});
  const exit=new Promise(resolve=>{child.once('error',()=>resolve(-1));child.once('close',resolve);});
  async function* send(){
    yield Buffer.from(JSON.stringify(header)+'\n');
    for(const filename of files) yield* fs.createReadStream(filename);
  }
  try {
    const [,code]=await Promise.all([pipeline(send(),child.stdin),exit]);
    if(code!==0) throw error('dsw_ssh_or_setup_failed');
    const response=JSON.parse(out);
    if(typeof response.installed!=='boolean') throw error('invalid_dsw_response');
    return response;
  } catch {
    child.kill();
    throw error(header.action==='inspect'?'dsw_check_ssh_host_key_and_worker':'dsw_setup_unconfirmed_reconcile_first');
  } finally { clearTimeout(timer); }
}

export async function provision({file,owner,install,cache,limits,indices,reuse,prior},call=invokeSetup) {
  let status=await call(file,{action:'inspect',owner});
  if(prior && (!status.installed || status.receipt!==prior)) throw error('dsw_worker_changed');
  if(!status.installed) {
    if(!install) throw error('dsw_worker_missing_install_required');
    privateDir(cache);
    const header={action:'install',owner,cpus:limits.cpus,memoryGiB:limits.memory_gib,sources:{}};
    for(const name of ['install.py','worker.py','guest_entry.py','configure_gpu.py','probe.py','gpu_probe.py']) {
      header.sources[name]=source(name).toString('base64');
    }
    const files=[];
    for(const name of ['rootfs','runtime']) {
      const artifact=await asset(assets[name],path.join(cache,assets[name].sha256));
      header[name]={size:fs.statSync(artifact).size,sha256:assets[name].sha256};
      files.push(artifact);
    }
    status=await call(file,header,files);
    if(!status.owned) throw error('dsw_worker_ownership_unconfirmed');
  }
  if(!status.owned&&!reuse&&!prior) throw error('dsw_existing_worker_reuse_required');
  if(!Array.isArray(status.indices)) throw error('invalid_worker_devices');
  if(indices.length && !status.indices.length && status.owned && install) {
    status=await call(file,{action:'gpu',owner,indices});
  }
  if(!status.installed||!/^[a-f0-9]{64}$/.test(status.receipt||'')||
    !Number.isInteger(status.cpus)||status.cpus<limits.cpus||
    !Number.isInteger(status.memoryGiB)||status.memoryGiB<limits.memory_gib||
    (indices.length&&JSON.stringify(status.indices)!==JSON.stringify(indices))) {
    throw error('dsw_worker_budget_or_devices_mismatch');
  }
  return status.receipt;
}

// Save intent *before* POST. On a lost submission response the bridge ledger is
// authoritative. A subsequent call never blindly replays an uncertain job.
export async function probeJob(url,token,limits,receipt,request=fetch,scope='') {
  const headers={authorization:'Bearer '+token,'content-type':'application/json'};
  async function call(route,body) {
    const r=await request(url+route,{headers,redirect:'error',signal:AbortSignal.timeout(240000),
      ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
    if(!r.ok) throw error('dsw_verification_request_failed');
    return r;
  }
  const h=await (await call('/health')).json();
  const available={cpus:h.limits?.server_max_cpus,memory_gib:h.limits?.server_max_memory_gib,
    gpus:h.limits?.server_max_gpus};
  if(!h.ready||!h.accepting_new_jobs||available.gpus!==limits.gpus||
     !Number.isInteger(available.cpus)||available.cpus<1||available.cpus>limits.cpus||
     !Number.isInteger(available.memory_gib)||available.memory_gib<2||available.memory_gib>limits.memory_gib) {
    throw error('dsw_worker_capacity_unverified');
  }
  const expected=Buffer.from('STARPORT_REMOTE_OK\n');
  let saved=fs.existsSync(receipt)?read(receipt):null;
  if(saved && !/^[a-f0-9]{32}$/.test(saved.job||'')) throw error('dsw_probe_outcome_unknown_check_ledger');
  if(saved && saved.scope!==scope) {
    const prior=await (await call('/jobs/'+saved.job)).json();
    if(prior.id!==saved.job||prior.resources_released!==true||!['completed','failed','cancelled'].includes(prior.status)) {
      throw error('dsw_probe_pending_reconcile_first');
    }
    fs.renameSync(receipt,receipt+'.superseded-'+saved.job);
    saved=null;
  }
  if(!saved) {
    const files={'network.py':source('network_probe.py').toString('base64'),
      'profile.py':source('probe.py').toString('base64')};
    const steps=['profile.py','network.py'];
    if(limits.gpus) {files['device.py']=source('gpu_probe.py').toString('base64');steps.push('device.py');}
    files['check.py']=Buffer.from('import runpy\nfor step in '+JSON.stringify(steps)+
      ':\n    try: runpy.run_path("/workspace/"+step,run_name="__main__")\n    except SystemExit as e:\n        if e.code != 0: raise\nprint("DSW_PROBE_OK",flush=True)\n').toString('base64');
    writePrivate(receipt,{pending:true,scope});
    const row=await (await call('/jobs',{entry:'check.py',files,cpus:1,memory_gib:2,
      timeout:120,gpus:limits.gpus?1:0})).json();
    if(!/^[a-f0-9]{32}$/.test(row.id||'')) throw error('dsw_probe_outcome_unknown_check_ledger');
    saved={job:row.id,scope};writePrivate(receipt,saved);
  }
  const route='/jobs/'+saved.job,deadline=Date.now()+240000;
  while(Date.now()<deadline) {
    const state=await (await call(route)).json();
    if(state.id!==saved.job) throw error('dsw_probe_id_mismatch');
    if(!state.resources_released) {await sleep(1800);continue;}
    if(state.status!=='completed'||state.exit_code!==0) {
      fs.renameSync(receipt,receipt+'.failed-'+saved.job);
      throw error('dsw_isolated_probe_failed');
    }
    const logs=await (await call(route+'/logs')).json();
    if(!logs.text?.includes('DSW_PROBE_OK')) throw error('dsw_probe_logs_missing');
    const output=Buffer.from(await (await call(route+'/artifact/result.txt')).arrayBuffer());
    if(digest(output)!==digest(expected)) throw error('dsw_probe_hash_mismatch');
    return {isolation:true,controlledHttps:true,logs:true,artifactVerified:true,resourcesReleased:true,
      gpusTested:limits.gpus?1:0,available};
  }
  throw error('dsw_probe_pending_reconcile_first');
}
export async function verifyWorker({file,state,nodesFile,proxyBinary,limits,hosts,token,networkDigest,workerReceipt},openProxy=managedProxy) {
  const connection=loadWorkerConnection(file);
  const remoteFactory=w=>new WorkerRemote(connection,file,w);
  const health=await remoteFactory().call('health');
  if(!health.ready||health.egress_ready) throw error('dsw_worker_busy_or_in_use');
  const nodes=read(nodesFile);
  const scope=digest(JSON.stringify({networkDigest,hosts:hosts||[],limits,workerReceipt,defaults:DEFAULT_HOSTS,
    adapter:await hash(new URL('./dsw-worker.mjs',import.meta.url)),
    probes:['network_probe.py','probe.py','gpu_probe.py'].map(f=>digest(source(f)))}));
  privateDir(state);
  let proxy,egress,tunnel,bridge;
  try {
    proxy=await openProxy(state,nodes.nodes.slice(0,8).map(node=>({node,hosts:nodes.hosts||{}})),
      {binary:proxyBinary,onExit:()=>egress?.pause()});
    egress=await createEgress({upstream:proxy.upstream,hosts:[...new Set([...DEFAULT_HOSTS,...(hosts||[])])]});
    tunnel=await remoteFactory().tunnel(egress.proxyPort);
    bridge=await createWorkerComputeBridge({state,token,binding:digest(fs.readFileSync(file)),remoteFactory,limits,port:0});
    return await probeJob('http://127.0.0.1:'+bridge.port,token,limits,path.join(state,'probe.json'),fetch,scope);
  } finally {
    bridge?.close(); tunnel?.close(); egress?.close(); proxy?.close();
  }
}
