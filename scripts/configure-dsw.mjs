#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {configureDsw} from '../packages/control/dsw-configure.mjs';

const options={};
for(const k of ['credentials-file','profile','region','workspace','ref','instance','name','id','config',
  'identity','host-key-file','user','cpus','memory-gib','gpu-indices','parallel','timeout','port']) options[k]={type:'string'};
for(const k of ['apply','install-worker','reuse-worker','prepare-key','help']) options[k]={type:'boolean'};
try {
  const {values}=parseArgs({options});
  if(values.help) {
    console.log('node scripts/configure-dsw.mjs --credentials-file FILE [--region REGION] [--workspace ID] [--ref REF | --name NAME | --instance ID]\n'+
      '  --prepare-key [--config FILE] [--id ALIAS]    Create an operator SSH key pair only.\n'+
      '  --apply [--install-worker | --reuse-worker] [--config FILE] [--id ALIAS] [--identity KEY --host-key-file PUBLIC_KEY]\n'+
      '          [--cpus N --memory-gib N --gpu-indices 0,1 --parallel N --timeout SECONDS --port PORT]\n'+
      'Default: read-only inventory. Never creates, starts, stops or reconfigures cloud instances.');
  } else {
    if(values['install-worker']&&values['reuse-worker'])throw Object.assign(new Error(),{code:'choose_worker_mode'});
    const result=await configureDsw(values);
    console.log(JSON.stringify(result,null,2));
  }
} catch(e) {
  // SDK, HTTP, subprocess and filesystem errors can contain operator material.
  const code=/^[a-z][a-z_0-9]{2,78}$/.test(e.code||'')?e.code:
    e.code==='ENOENT'?'required_operator_file_missing':'dsw_setup_failed';
  console.error(JSON.stringify({error:code}));
  process.exitCode=1;
}
