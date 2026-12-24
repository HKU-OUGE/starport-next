// Adapter for an operator-owned Starport training front door. All authentication
// and upstream job IDs stay in the host controller.
import {error} from '../runtime/common.mjs';

export const LOCAL_TRAINING = 'starport-local';
const knownEnvironments = ['base', 'a3-ea'];
const terminal = new Set(['completed', 'failed', 'cancelled']);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;

export function validateAdapter(node) {
  if (node.adapter === undefined) {
    if (node.defaultEnvironment !== undefined) throw error('local_training_adapter_required');
    return;
  }
  if (node.adapter !== LOCAL_TRAINING || node.workerComputeFile || node.ssh ||
      typeof node.url !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(node.url) ||
      !knownEnvironments.includes(node.defaultEnvironment ?? 'a3-ea')) {
    throw error('invalid_local_training_node');
  }
}

// Read only the local service contract. Never advertise cloud quotas or
// return another client's job names, paths, progress, IDs or logs.
export async function localHealth(node, read) {
  const response = await read('/health');
  if (!response.ok) throw error('local_training_unavailable');
  const value = await response.json();
  const local = value?.targets?.local;
  if (value?.network !== 'router-proxy-only' || value.max_parallel_local !== 1 ||
      local?.max_gpus !== 1 || !Array.isArray(local.environments)) {
    throw error('local_training_boundary_unverified');
  }
  const environments = {};
  if (local.environments.includes('base')) {
    // The standard service uses a fixed resource profile for base jobs.
    environments.base = {cpus:4, memory_gib:8, fixed:true};
  }
  const ea = local.environment_resources?.['a3-ea'];
  if (value.local_ea_ready === true && local.environments.includes('a3-ea') && ea &&
      integer(ea.max_cpus,1,65536) && integer(ea.max_memory_gib,2,1048576) &&
      integer(ea.default_cpus,1,ea.max_cpus) && integer(ea.default_memory_gib,2,ea.max_memory_gib) &&
      ea.max_gpus === 1) {
    environments['a3-ea'] = {cpus:ea.max_cpus, memory_gib:ea.max_memory_gib,
      default_cpus:ea.default_cpus, default_memory_gib:ea.default_memory_gib, fixed:false};
  }
  const defaultEnvironment = node.defaultEnvironment ?? 'a3-ea';
  const profile = environments[defaultEnvironment];
  const ready = value.ready === true && local.ready === true && !!profile;
  let busy = false;
  if (ready) {
    const result = await read('/jobs?scope=active');
    if (!result.ok) throw error('local_training_status_unavailable');
    const jobs = await result.json();
    if (!Array.isArray(jobs)) throw error('local_training_status_unavailable');
    busy = jobs.some(job => job.target === 'local' && !localReleased(job));
  }
  const timeout = integer(value.limits?.max_timeout,10,604800) ? value.limits.max_timeout : 604800;
  return {
    adapter: LOCAL_TRAINING, ready, busy, defaultEnvironment, environments,
    acceptingNewJobs: ready && value.accepting_new_jobs === true && !busy,
    configuredLimits: {cpus:profile?.cpus, memory_gib:profile?.memory_gib, gpus:1, timeout},
    limits: {server_max_cpus:profile?.cpus, server_max_memory_gib:profile?.memory_gib,
      server_max_gpus:1, max_timeout:timeout},
    capacity: {max_parallel:1, max_parallel_local:1},
    ...(!ready ? {error:'local_training_environment_unavailable'} : {}),
  };
}

export function localReleased(value) {
  if (!terminal.has(value.status)) return false;
  if (value.environment === 'base' && value.allocation_released === undefined) return true;
  return value.allocation_released === true && value.cleanup_finished !== false;
}

export function localTrainingRequest(input, health) {
  if (!health.ready) throw error('local_training_environment_unavailable');
  if (health.busy) throw error('local_task_limit');
  if (!health.acceptingNewJobs) throw error('new_jobs_paused');
  const fields = ['entry','files','args','gpus','cpus','memory_gib','timeout','language',
                  'environment','mounts','target','distributed'];
  if (Object.keys(input).some(k=>!fields.includes(k)) ||
      (input.target !== undefined && input.target !== 'local') ||
      (input.distributed !== undefined && input.distributed !== false) ||
      (input.mounts !== undefined && (!Array.isArray(input.mounts) || input.mounts.length)) ||
      input.gpus !== 1 || (input.language ?? 'python') !== 'python') {
    throw error('unsupported_local_training_request');
  }
  const environment = input.environment ?? health.defaultEnvironment;
  const profile = knownEnvironments.includes(environment) && health.environments[environment];
  if (!profile) throw error('local_training_environment_unavailable');
  const files = input.files;
  const names = Object.keys(files || {});
  if (typeof input.entry !== 'string' || !input.entry.endsWith('.py') ||
      !Object.hasOwn(files, input.entry) || !names.length || names.length > 16) {
    throw error('invalid_job_files');
  }
  let size = 0;
  for (const name of names) {
    const content = files[name];
    if (!/^[a-zA-Z0-9_./-]{1,239}$/.test(name) ||
        name.split('/').some(p=>!p || p==='.' || p==='..') ||
        name.split('/')[0] === '__deps__' || typeof content !== 'string') {
      throw error('invalid_job_file');
    }
    const data = Buffer.from(content, 'base64');
    if (data.toString('base64') !== content) throw error('invalid_job_file');
    size += data.length;
    if (size > 16 * 1024 * 1024) throw error('job_upload_too_large');
  }
  const args = input.args ?? [];
  if (!Array.isArray(args) || args.length > 64 ||
      args.some(a=>typeof a !== 'string' || a.length > 4096 || a.includes('\0'))) {
    throw error('invalid_arguments');
  }
  const timeout = input.timeout ?? 120;
  if (!integer(timeout,10,health.limits.max_timeout)) throw error('compute_resource_limit');
  const payload = {target:'local', entry:input.entry, files, args, environment,
    gpus:1, distributed:false, timeout, language:'en'};
  if (profile.fixed) {
    if ((input.cpus !== undefined && input.cpus !== profile.cpus) ||
        (input.memory_gib !== undefined && input.memory_gib !== profile.memory_gib)) {
      throw error('local_base_fixed_resources');
    }
  } else {
    payload.cpus = input.cpus ?? profile.default_cpus;
    payload.memory_gib = input.memory_gib ?? profile.default_memory_gib;
    if (!integer(payload.cpus,1,profile.cpus) || !integer(payload.memory_gib,2,profile.memory_gib)) {
      throw error('compute_resource_limit');
    }
  }
  return payload;
}

// Standard-service logs are snapshots. Adapt offsets to Next's UTF-8 byte
// cursors without sending a query string to legacy receivers.
export function localLogWindow(value, query, done) {
  const text = Buffer.from(typeof value.text === 'string' ? value.text : '');
  const offset = Number(query.get('cursor') ?? query.get('after') ?? 0);
  const limit = Number(query.get('limit') ?? 262144);
  if (!integer(offset,0,Number.MAX_SAFE_INTEGER) || !integer(limit,1,1048576)) {
    throw error('invalid_cursor');
  }
  const reset = offset > text.length;
  const start = reset ? 0 : offset;
  if (start < text.length && (text[start] & 0xc0) === 0x80) throw error('invalid_cursor');
  let end = Math.min(start + limit, text.length);
  while (end < text.length && (text[end] & 0xc0) === 0x80) end++;
  return {text:text.subarray(start,end).toString(), cursor:start, next_cursor:end,
          truncated:end < text.length, done:done && end === text.length, bytes:end-start, reset};
}
