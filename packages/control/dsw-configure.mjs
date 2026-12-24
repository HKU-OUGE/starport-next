import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import {error,privateDir,writePrivate,read,run,executable,hash} from '../runtime/common.mjs';
import {relative} from '../config/model.mjs';
import {defaultTarget} from '../installer/plan.mjs';
import {controlNodes,nodeId} from './compute-nodes.mjs';
import {credentials,privateText,proxyConfig,discover} from './dsw-cloud.mjs';
import {proxyClient,provision,verifyWorker} from './dsw-worker.mjs';

const random=()=>crypto.randomBytes(32).toString('hex');
const digest=v=>crypto.createHash('sha256').update(v).digest('hex');
function number(v,min,max) {
  const n=Number(v);
  if(!/^\d+$/.test(String(v))||!Number.isSafeInteger(n)||n<min||n>max) throw error('invalid_dsw_budget_or_port');
  return n;
}
export function budget(opts,r) {
  const indices=opts['gpu-indices']===undefined?[]:opts['gpu-indices'].split(',').map(v=>number(v,0,255));
  if(indices.length!==new Set(indices).size||indices.length>32||
     (r.gpus!=null&&indices.some(i=>i>=r.gpus))) throw error('invalid_dsw_gpu_indices');
  const cpus=number(opts.cpus??Math.min(4,r.cpus??4),1,Math.min(512,r.cpus??512));
  const memory_gib=number(opts['memory-gib']??Math.min(8,r.memoryGiB??8),2,Math.min(4096,r.memoryGiB??4096));
  return {indices,limits:{cpus,memory_gib,gpus:indices.length,timeout:number(opts.timeout??3600,120,604800),
    parallel:number(opts.parallel??1,1,512)}};
}
function assetPath(base,name) {
  if(!relative(name)) throw error('relative_operator_file_required');
  let file=base;
  for(const part of name.split('/')) {
    file=path.join(file,part);
    if(fs.lstatSync(file).isSymbolicLink()) throw error('linked_operator_file_rejected');
  }
  if(!fs.lstatSync(file).isFile()) throw error('invalid_operator_file');
  return file;
}
function configPath(opts) {
  if(opts.config) return path.resolve(opts.config);
  const base=defaultTarget();
  const found=[path.join(base,'private','host-control.json'),path.join(base,'host-control.json')].filter(f=>fs.existsSync(f));
  if(found.length!==1) throw error('specify_one_control_config');
  return found[0];
}
function trustedBase(file) {
  const base=path.dirname(file);
  if(fs.realpathSync(base)!==base||!fs.lstatSync(file).isFile()) throw error('private_control_directory_required');
  for(let p=base;;p=path.dirname(p)) {
    if(fs.existsSync(path.join(p,'.git'))) throw error('move_operator_profile_outside_git');
    if(p===path.dirname(p)) break;
  }
  if(process.platform!=='win32' && (fs.statSync(base).uid!==process.getuid()||fs.statSync(base).mode&0o077)) {
    throw error('private_control_directory_required');
  }
  return base;
}
async function choosePort(opts,config,rows) {
  const used=new Set([Number(config.port??18884),...rows.filter(n=>n.url).map(n=>Number(new URL(n.url).port))]);
  const initial=number(opts.port??19091,1024,65535);
  for(let p=initial;p<=Math.min(65535,initial+(opts.port?0:128));p++){
    if(used.has(p))continue;
    const free=await new Promise(resolve=>{
      const server=net.createServer();
      server.once('error',()=>resolve(false));
      server.listen(p,'127.0.0.1',()=>server.close(()=>resolve(true)));
    });
    if(free)return p;
  }
  throw error('dsw_bridge_port_unavailable');
}
function hostKey(file) {
  if(!file||!fs.existsSync(file)) throw error('trusted_dsw_host_public_key_required');
  if(!fs.lstatSync(file).isFile()||fs.statSync(file).size>16384) throw error('invalid_host_public_key');
  const line=fs.readFileSync(file,'utf8').trim();
  const m=/^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) ([A-Za-z0-9+/=]{32,8192})(?:[ \t]+[^\r\n]*)?$/.exec(line);
  if(!m)throw error('expected_one_trusted_host_public_key');
  const b=Buffer.from(m[2],'base64');
  if(b.toString('base64')!==m[2]||b.readUInt32BE(0)!==m[1].length||
    b.subarray(4,4+m[1].length).toString()!==m[1])throw error('invalid_host_public_key');
  return m[1]+' '+m[2];
}
async function keyPair(dir) {
  const file=path.join(dir,'id_ed25519');
  if(!fs.existsSync(file)){
    if(fs.existsSync(file+'.pub'))throw error('ssh_identity_conflict');
    const binary=executable('ssh-keygen');
    if(!binary)throw error('openssh_required');
    const result=await run(binary,['-q','-t','ed25519','-C','starport-worker','-N','','-f',file]);
    if(result.code!==0) throw error('ssh_key_generation_failed');
  }
  privateText(file);
  if(!fs.lstatSync(file+'.pub').isFile()) throw error('ssh_public_key_missing');
  return {prepared:true,publicKey:'id_ed25519.pub',hostKeyRequired:'host.pub'};
}
function controlUpdate(config,original,node) {
  const updated={...config,computeNodes:[...original.nodes,node]};
  if(original.legacy){delete updated.compute;delete updated.workerComputeFile;}
  if(original.nodes.length===1&&config.defaultComputeNode===undefined)updated.defaultComputeNode=original.nodes[0].id;
  controlNodes(updated);
  return updated;
}
async function binding(dir,files) {
  const h=crypto.createHash('sha256');
  for(const file of files) h.update(await hash(assetPath(dir,file)));
  return h.digest('hex');
}
export async function configureDsw(opts,deps={}) {
  const id=opts.id??'dsw-1';
  if(!nodeId(id)||id==='local')throw error('invalid_dsw_alias');
  if(opts['prepare-key']){
    if(opts.apply||opts.identity)throw error('choose_one_key_source');
    const base=trustedBase(configPath(opts));
    return {id,...await keyPair(privateDir(path.join(base,'dsw-trust',id)))};
  }
  if(!opts['credentials-file'])throw error('credentials_file_required');
  const auth=credentials(privateText(opts['credentials-file']),opts.profile);
  const result=await discover(auth,opts,deps.cloud);
  if(!opts.apply)return {readOnly:true,instances:result.inventory};
  const {instanceId,region}=result;
  const {limits,indices}=budget(opts,result.resources);
  const file=configPath(opts),base=trustedBase(file);
  const lock=path.join(base,'.dsw-config.lock');
  let fd;
  try {fd=fs.openSync(lock,'wx',0o600);}catch {throw error('dsw_setup_locked_check_previous_run');}
  try {
    const snapshot=fs.readFileSync(file),config=JSON.parse(snapshot);
    if(config.format!=='starport-host-control'||config.version!==1)throw error('invalid_control_configuration');
    const original=controlNodes(config);
    const relativeDir='dsw/'+id+'/',workerName='worker-'+id+'.json';
    const regFile=path.join(base,workerName);
    const prev=original.nodes.find(n=>n.id===id);
    if(prev && prev.workerComputeFile!==workerName)throw error('compute_node_conflict');
    for(const n of original.nodes){
      if(!n.workerComputeFile)continue;
      const wf=assetPath(base,n.workerComputeFile),w=read(wf);
      const c=read(assetPath(path.dirname(wf),w.connectionFile));
      const match=c.mode==='dsw'&&c.instanceId===instanceId&&c.region===region;
      if(n.id!==id&&match)throw error('dsw_instance_already_registered');
      if(n.id===id&&!match)throw error('dsw_connection_conflict');
    }
    const dir=privateDir(path.join(base,'dsw',id));
    const ownerFile=path.join(dir,'owner.json');
    const connectionFile=path.join(dir,'connection.json');
    const material=['connection.json','identity','known_hosts','proxy.toml','token',process.platform==='win32'?'proxyclient.exe':'proxyclient'];
    const bridgeHash=async()=>binding(base,[workerName,...material.map(x=>relativeDir+x)]);
    if(prev){
      const receipt=read(assetPath(dir,'owner.json'));
      if(receipt.binding!==await bridgeHash()||prev.url!==receipt.url||prev.tokenFile!==relativeDir+'token'||
         JSON.stringify(limits)!==JSON.stringify(receipt.limits)||JSON.stringify(indices)!==JSON.stringify(receipt.indices)||
         (opts.port&&Number(opts.port)!==read(regFile).port)||opts.user&&opts.user!==read(connectionFile).user||
         privateText(path.join(dir,'proxy.toml'))!==proxyConfig(auth,region)||
         opts.identity && privateText(opts.identity)!==privateText(path.join(dir,'identity'))||
         opts['host-key-file'] && !privateText(path.join(dir,'known_hosts')).endsWith(' '+hostKey(opts['host-key-file'])+'\n')) {
        throw error('dsw_binding_changed_reconcile_first');
      }
      return {id,registered:true,changed:false,limits,verification:'previous_receipt'};
    }
    if(!config.nodesFile||!config.proxyBinary)throw error('configure_controlled_exit_first');
    const nodesFile=assetPath(base,config.nodesFile),proxyBinary=assetPath(base,config.proxyBinary);
    if(!read(nodesFile).nodes?.length)throw error('configure_controlled_exit_first');
    const networkDigest=await binding(base,[config.nodesFile,config.proxyBinary]);
    const sshUser=opts.user||'root';
    if(!/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(sshUser))throw error('invalid_ssh_user');
    const trust=path.join(base,'dsw-trust',id);
    const host=hostKey(opts['host-key-file']||path.join(trust,'host.pub'));
    const identity=privateText(opts.identity||path.join(trust,'id_ed25519'));
    if(!/^-----BEGIN (OPENSSH|RSA|EC) PRIVATE KEY-----\r?\n/.test(identity))throw error('ssh_private_key_required');
    const pending=fs.existsSync(ownerFile)?read(assetPath(dir,'owner.json')):null;
    if(pending && (pending.instanceId!==instanceId||pending.region!==region||pending.user!==sshUser||
       !/^[0-9a-f]{64}$/.test(pending.owner)||pending.trust!==digest(host)||
       JSON.stringify(limits)!==JSON.stringify(pending.limits)||JSON.stringify(indices)!==JSON.stringify(pending.indices))) {
      throw error('dsw_pending_binding_mismatch');
    }
    if(!pending&&(fs.readdirSync(dir).length||fs.existsSync(regFile)))throw error('dsw_setup_directory_conflict');
    const port=await choosePort({...opts,port:pending?.port??opts.port},config,original.nodes);
    const url='http://127.0.0.1:'+port+'/';
    const node={id,name:'DSW · '+id,url,tokenFile:relativeDir+'token',workerComputeFile:workerName};
    const updated=controlUpdate(config,original,node);
    const ticket=pending??{owner:random(),instanceId,region,user:sshUser,trust:digest(host),port,url,limits,indices};
    const worker={format:'starport-worker-compute',version:1,port,state:relativeDir+'bridge',
      connectionFile:relativeDir+'connection.json',nodesFile:config.nodesFile,proxyBinary:config.proxyBinary,
      tokenFile:node.tokenFile,limits,...(config.hosts?{hosts:config.hosts}:{})};
    if(fs.existsSync(regFile)&&JSON.stringify(read(assetPath(base,workerName)))!==JSON.stringify(worker))throw error('worker_file_conflict');
    if(!pending)writePrivate(ownerFile,ticket);
    const client=await (deps.proxyClient||proxyClient)(dir);
    const alias='starport-'+id;
    const token=fs.existsSync(path.join(dir,'token'))?privateText(path.join(dir,'token')).trim():random();
    if(token.length!==64)throw error('invalid_dsw_token_file');
    const connection={mode:'dsw',nativeProxy:true,region,instanceId,user:sshUser,hostKeyAlias:alias,
      proxyClient:client,knownHostsFile:'known_hosts',credentialsFile:'proxy.toml',identityFile:'identity'};
    writePrivate(path.join(dir,'token'),token);
    writePrivate(path.join(dir,'proxy.toml'),proxyConfig(auth,region));
    writePrivate(path.join(dir,'identity'),identity);
    writePrivate(path.join(dir,'known_hosts'),alias+' '+host+'\n');
    writePrivate(connectionFile,connection);
    ticket.workerReceipt=await (deps.provision||provision)({file:connectionFile,owner:ticket.owner,
      install:!!opts['install-worker'],cache:path.join(base,'dsw-cache'),limits,indices,
      reuse:!!opts['reuse-worker'],prior:ticket.workerReceipt});
    writePrivate(ownerFile,ticket);
    const proof=await (deps.verifyWorker||verifyWorker)({file:connectionFile,state:path.join(dir,'acceptance'),
      nodesFile,proxyBinary,limits,hosts:config.hosts,token,networkDigest,workerReceipt:ticket.workerReceipt});
    if(!proof.isolation||!proof.controlledHttps||!proof.logs||!proof.artifactVerified||
       !proof.resourcesReleased||proof.gpusTested!==Math.min(indices.length,1))throw error('incomplete_dsw_verification');
    if(!snapshot.equals(fs.readFileSync(file))||networkDigest!==await binding(base,[config.nodesFile,config.proxyBinary])) {
      throw error('control_configuration_changed');
    }
    writePrivate(regFile,worker);
    writePrivate(ownerFile,{...ticket,proof,binding:await bridgeHash()});
    if(!snapshot.equals(fs.readFileSync(file)))throw error('control_configuration_changed');
    writePrivate(file,updated);
    return {id,registered:true,changed:true,limits,verification:proof,reloadWhenIdle:true};
  } finally {fs.closeSync(fd);fs.unlinkSync(lock);}
}
