#!/usr/bin/env node
// Operator-side configuration only. Never pass the training token on the command line.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readJson } from '../packages/config/store.mjs';
import { relative } from '../packages/config/model.mjs';
import { error, writePrivate } from '../packages/runtime/common.mjs';
import { controlNodes } from '../packages/control/compute-nodes.mjs';
import { LOCAL_TRAINING, localHealth, validateAdapter } from '../packages/control/local-training.mjs';

export async function configureLocalTraining(options, fetcher = fetch) {
  if (!options.config || !relative(options['token-file'])) throw error('relative_task_token_file_required');
  const file = path.resolve(options.config);
  const dir = path.dirname(file);
  const tokenFile = options['token-file'];
  const node = {id:options.id ?? 'local', name:'本机 GPU', adapter:LOCAL_TRAINING,
    url:options.url ?? 'http://127.0.0.1:18772/', tokenFile,
    defaultEnvironment:options.environment ?? 'a3-ea'};
  validateAdapter(node);
  if (!fs.lstatSync(file).isFile()) throw error('regular_control_file_required');
  const snapshot = fs.readFileSync(file);
  const config = readJson(file);
  if (config.format !== 'starport-host-control' || config.version !== 1) throw error('invalid_control_configuration');
  const current = controlNodes(config);
  const existing = current.nodes.find(n => n.id === node.id);
  if (existing && (existing.adapter !== LOCAL_TRAINING || existing.tokenFile !== tokenFile ||
      new URL(existing.url).href !== new URL(node.url).href)) {
    throw error('local_training_node_conflict');
  }
  if (current.nodes.some(n => n.id !== node.id && n.url && new URL(n.url).href === new URL(node.url).href)) {
    throw error('duplicate_compute_endpoint');
  }
  const updated = {...config, computeNodes:existing
    ? current.nodes.map(n => n === existing ? {...n, defaultEnvironment:node.defaultEnvironment} : n)
    : [...current.nodes, node]};
  if (current.legacy) {
    delete updated.compute;
    delete updated.workerComputeFile;
  }
  if (!existing && current.nodes.length === 1 && config.defaultComputeNode === undefined) {
    updated.defaultComputeNode = current.nodes[0].id;
  }
  controlNodes(updated);
  let secretPath = dir;
  for (const part of tokenFile.split('/')) {
    secretPath = path.join(secretPath, part);
    if (fs.lstatSync(secretPath).isSymbolicLink()) throw error('invalid_secret_file');
  }
  const st = fs.lstatSync(secretPath);
  if (!st.isFile() || st.size > 65536 || (process.platform !== 'win32' && (st.mode & 0o077))) {
    throw error('private_task_token_file_required');
  }
  const token = fs.readFileSync(secretPath,'utf8').trim();
  if (!/^[A-Za-z0-9_+/=.-]{24,512}$/.test(token)) throw error('invalid_task_credential');
  const status = await localHealth(node, route => fetcher(new URL(route, node.url), {
    headers:{authorization:'Bearer '+token}, redirect:'error', signal:AbortSignal.timeout(15000),
  }));
  if (!status.ready) throw error(status.error || 'local_training_unavailable');
  const changed = JSON.stringify(config) !== JSON.stringify(updated);
  if (changed && options.apply) {
    if (!snapshot.equals(fs.readFileSync(file))) throw error('control_configuration_changed');
    writePrivate(file, updated);
  }
  return {node:node.id, ready:true, acceptingNewJobs:status.acceptingNewJobs,
    environment:node.defaultEnvironment, limits:status.limits, wouldChange:changed,
    applied:Boolean(changed && options.apply)};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const {values} = parseArgs({options:{
      config:{type:'string'}, 'token-file':{type:'string'}, url:{type:'string'},
      id:{type:'string'}, environment:{type:'string'}, apply:{type:'boolean'},
      help:{type:'boolean'},
    }});
    if (values.help) {
      console.log('node scripts/configure-local-training.mjs --config FILE --token-file RELATIVE_FILE [--url LOOPBACK_URL] [--id local] [--environment a3-ea|base] [--apply]');
    } else {
      console.log(JSON.stringify(await configureLocalTraining(values), null, 2));
    }
  } catch (e) {
    const code = /^[a-z][a-z_0-9]{1,80}$/.test(e.code || '') ? e.code : 'local_training_setup_failed';
    console.error(JSON.stringify({error:code}));
    process.exitCode = 1;
  }
}
