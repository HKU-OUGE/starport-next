// Trusted operator only. Keep provider responses, IDs and credential material off the project API.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import Dsw from '@alicloud/pai-dsw20220101';
import {error} from '../runtime/common.mjs';

export function privateText(file) {
  if (!file) throw error('private_file_required');
  const st=fs.lstatSync(file);
  if (!st.isFile() || st.size>65536 || st.nlink!==1 ||
      (process.platform!=='win32' && (st.uid!==process.getuid() || (st.mode&0o077)))) {
    throw error('private_file_permissions_required');
  }
  return fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'');
}

function fields(text,profile) {
  let input;
  if (text.startsWith('{')) {
    try {input=JSON.parse(text);} catch {throw error('invalid_credentials_file');}
    if (Array.isArray(input.profiles)) {
      const name=profile || input.current;
      const rows=input.profiles.filter(p=>p.name===name);
      if (rows.length!==1) throw error('credential_profile_required');
      input=rows[0];
    } else if (profile) throw error('credential_profile_not_found');
    return Object.entries(input);
  }
  const lines=text.split(/\r?\n/).map(l=>l.trim()).filter(l=>l && !/^[#;]/.test(l));
  const unquote=v=>v.trim().replace(/^(['"])(.*)\1$/,'$2');
  if (lines.length===2 && lines[0].includes(',')) {
    if (profile) throw error('credential_profile_not_found');
    const values=lines[1].split(',');
    return lines[0].split(',').map((k,i)=>[unquote(k),unquote(values[i]||'')]);
  }
  let selected=!lines.some(l=>l.startsWith('['))&&!profile;
  const entries=[];
  for (const line of lines) {
    if (line.startsWith('[')) {selected=line==='['+(profile||'default')+']';continue;}
    if (!selected) continue;
    const p=/^(?:export\s+)?([\w -]+?)\s*[=:]\s*(.*?)\s*$/.exec(line);
    if (p) entries.push([p[1],unquote(p[2])]);
  }
  if (profile&&!entries.length) throw error('credential_profile_not_found');
  return entries;
}
export function credentials(text,profile) {
  const names=new Map(Object.entries({
    accesskeyid:'accessKeyId', accesskeysecret:'accessKeySecret',
    ststoken:'securityToken', securitytoken:'securityToken',
    region:'regionId', regionid:'regionId', workspaceid:'workspaceId',
  }));
  const out={};
  for (const [raw,value] of fields(text.trim(),profile)) {
    const key=names.get(raw.toLowerCase().replace(/[- _]/g,'').replace(/^alibabacloud|^aliyun/,''));
    if (!key || value==='' || value==null) continue;
    if (Object.hasOwn(out,key) || typeof value!=='string' || !/^[a-zA-Z0-9+/=_.~:-]{1,16384}$/.test(value)) {
      throw error('invalid_credential_field');
    }
    out[key]=value;
  }
  if (!out.accessKeyId || !out.accessKeySecret) throw error('missing_access_key');
  return out;
}
export function proxyConfig(auth,region) {
  return "accesskeyid = '"+auth.accessKeyId+"'\naccesskeysecret = '"+auth.accessKeySecret+
    "'\nregionid = '"+region+"'\nststoken = '"+(auth.securityToken||'')+"'\n";
}
export function cloudClient(auth,region) {
  const client=new Dsw.default({accessKeyId:auth.accessKeyId,accessKeySecret:auth.accessKeySecret,
    securityToken:auth.securityToken,regionId:region,endpoint:'pai-dsw.'+region+'.aliyuncs.com',
    protocol:'HTTPS',connectTimeout:10000,readTimeout:20000});
  return {
    list:async q=>(await client.listInstances(new Dsw.ListInstancesRequest(q))).body,
    get:async id=>(await client.getInstance(id,new Dsw.GetInstanceRequest({}))).body,
  };
}
const validId=id=>typeof id==='string'&&/^dsw-[a-z0-9]{12,64}$/.test(id);
const reference=(region,id)=>createHash('sha256').update(region+'/'+id).digest('hex').slice(0,12);
const amount=v=>/^\d+$/.test(String(v))?Number(v):null;
function spec(row) {
  const r=row.requestedResource||{};
  const m=/^(\d+)Gi(?:B)?$/i.exec(r.memory||'');
  return {cpus:amount(r.CPU),memoryGiB:m?Number(m[1]):null,gpus:amount(r.GPU)};
}
export function summary(row,region) {
  const state=['Running','Stopped','Starting','Stopping','Creating','Failed'].includes(row.status)?row.status:'Other';
  return {ref:reference(region,row.instanceId),status:state,...spec(row)};
}
export async function discover(auth,opts,make=cloudClient) {
  const region=opts.region||auth.regionId, workspaceId=opts.workspace||auth.workspaceId;
  if (!/^[a-z][a-z0-9-]{1,49}$/.test(region||'')) throw error('dsw_region_required');
  if (workspaceId && !/^[a-z0-9-]{1,64}$/.test(workspaceId)) throw error('invalid_workspace_id');
  if (opts.instance && !validId(opts.instance)) throw error('dsw_instance_id_required');
  if (opts.ref && !/^[a-f0-9]{12}$/.test(opts.ref)) throw error('invalid_instance_reference');
  if ([opts.instance,opts.name,opts.ref].filter(Boolean).length>1) throw error('choose_one_instance_selector');
  const api=make(auth,region);
  const safe=async fn=>{
    try {return await fn();} catch(e) {
      const code=Number(e?.statusCode);
      throw error(code===403?'dsw_permission_denied':code===404?'dsw_not_found_or_wrong_region':
        code===401?'dsw_authentication_failed':'dsw_api_unavailable_check_account_and_region');
    }
  };
  const rows=new Map();
  if (!opts.instance) {
    for (let page=1; ; page++) {
      if (page>100) throw error('dsw_inventory_incomplete');
      const data=await safe(()=>api.list({resourceId:'ALL',workspaceId,pageNumber:page,pageSize:50}));
      if (!Array.isArray(data?.instances)) throw error('invalid_dsw_inventory');
      const prior=rows.size;
      for (const row of data.instances) {
        if (!validId(row.instanceId) || workspaceId && workspaceId!==row.workspaceId) throw error('dsw_inventory_mismatch');
        rows.set(row.instanceId,row);
      }
      if (data.totalCount!=null ? rows.size===Number(data.totalCount) : data.instances.length<50) break;
      if (rows.size===prior) throw error('dsw_inventory_incomplete');
    }
  }
  const inventory=[...rows.values()].map(row=>summary(row,region));
  if (!opts.apply&&!opts.instance&&!opts.ref&&!opts.name) return {inventory};
  let id=opts.instance;
  if (!id) {
    const matches=[...rows.values()].filter(row=>opts.name?row.instanceName===opts.name:
      opts.ref?reference(region,row.instanceId)===opts.ref:row.status==='Running');
    if (matches.length!==1) throw error(matches.length?'choose_dsw_instance':'dsw_instance_not_found');
    id=matches[0].instanceId;
  }
  const row=await safe(()=>api.get(id)), old=rows.get(id);
  if (row?.instanceId!==id || workspaceId && row.workspaceId!==workspaceId ||
      old && (old.workspaceId!==row.workspaceId || old.instanceName!==row.instanceName)) {
    throw error('dsw_instance_mismatch');
  }
  if (opts.apply && row.status!=='Running') throw error('dsw_instance_not_running');
  return {inventory:[summary(row,region)],region,instanceId:id,resources:spec(row)};
}
