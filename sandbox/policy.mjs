import { createHash } from 'node:crypto';
import { realpath, lstat } from 'node:fs/promises';
import path from 'node:path';

export const TOOL_NAMES = ['shell.exec','file.list','file.read','file.write','file.delete','browser.open','browser.snapshot','browser.click','browser.type','browser.screenshot'];
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
export function validateAction(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid action');
  for (const key of ['ownerId','agentId','taskId','actionId']) if(typeof value[key] !== 'string' || !ID.test(value[key])) throw new Error(`Invalid ${key}`);
  if (!TOOL_NAMES.includes(value.name)) throw new Error('Unknown sandbox tool');
  if (!value.args || typeof value.args !== 'object' || Array.isArray(value.args)) throw new Error('Invalid tool arguments');
  if (Buffer.byteLength(JSON.stringify(value.args)) > 1_600_000) throw new Error('Tool input too large');
  const a=value.args;
  if(a.timeoutMs !== undefined && (!Number.isInteger(a.timeoutMs)||a.timeoutMs<100||a.timeoutMs>60000)) throw new Error('Timeout must be between 100 and 60000 ms');
  if(value.name==='shell.exec' && (typeof a.command!=='string'||!a.command.trim()||a.command.length>16000||a.command.includes('\0')))throw new Error('Invalid shell command');
  if(['file.read','file.write','file.delete'].includes(value.name) && (typeof a.path!=='string'||!a.path||a.path.length>1024||a.path.includes('\0')))throw new Error('Invalid file path');
  if(value.name==='file.write' && (typeof a.content!=='string'||Buffer.byteLength(a.content)>1_400_000||a.encoding&&!['utf8','base64'].includes(a.encoding)))throw new Error('Invalid file contents');
  if(value.name==='browser.open' && (typeof a.url!=='string'||a.url.length>4096))throw new Error('Invalid browser URL');
  if(value.name==='browser.open'){
    for(const terms of [a.jobKeywords,a.jobLocations]){
      if(terms!==undefined&&(!Array.isArray(terms)||terms.length>12||terms.some(term=>typeof term!=='string'||!term.trim()||term.length>100)))throw new Error('Job filters must be lists containing at most 12 keywords');
    }
    if(a.jobOffset!==undefined&&(!Number.isSafeInteger(a.jobOffset)||a.jobOffset<0))throw new Error('The listing offset must be a non-negative integer');
  }
  if(['browser.click','browser.type'].includes(value.name) && (typeof a.elementId!=='string'||a.elementId.length>80))throw new Error('A current browser elementId is required');
  if(value.name==='browser.type' && (typeof a.text!=='string'||a.text.length>20000))throw new Error('Invalid input text');
  return value;
}
export function sandboxIdentity(ownerId,agentId) {
  if(!ID.test(ownerId)||!ID.test(agentId))throw new Error('Invalid sandbox identity');
  const hash=createHash('sha256').update(JSON.stringify([ownerId,agentId])).digest('hex').slice(0,32);
  return {name:`roost-en-agent-${hash}`,volume:`roost-en-work-${hash}`,hash};
}
export function containerConfig(ownerId,agentId,options={}) {
  const {name,volume,hash}=sandboxIdentity(ownerId,agentId);
  const proxy=options.proxy||'http://roost-en-sandbox-broker:8081';
  return {
    name,Image:options.image||'roost-en-agent:0.1',User:'10001:10001',WorkingDir:'/workspace',
    Cmd:['node','/app/worker.mjs'],
    Env:['NODE_ENV=production','HOME=/workspace','ROOST_WORKSPACE=/workspace',`HTTP_PROXY=${proxy}`,`HTTPS_PROXY=${proxy}`,`http_proxy=${proxy}`,`https_proxy=${proxy}`,`ROOST_EGRESS_PROXY=${proxy}`],
    Labels:{'roost-en.managed':'agent-v1','roost.identity':hash,'roost.owner':ownerId,'roost.agent':agentId},
    HostConfig:{
      Privileged:false,ReadonlyRootfs:true,CapDrop:['ALL'],SecurityOpt:['no-new-privileges:true'],
      Memory:options.memoryBytes||536870912,NanoCpus:options.nanoCpus||500000000,PidsLimit:128,
      NetworkMode:options.network||'roost-en-sandboxes',
      Mounts:[{Type:'volume',Source:volume,Target:'/workspace'}],
      Tmpfs:{'/tmp':'rw,noexec,nosuid,size=128m','/run':'rw,noexec,nosuid,size=8m'},
      ShmSize:134217728,RestartPolicy:{Name:'unless-stopped'},
      LogConfig:{Type:'json-file',Config:{'max-size':'5m','max-file':'2'}},
    },
  };
}
function within(root,target) {const relative=path.relative(root,target);return relative===''||(!relative.startsWith(`..${path.sep}`)&&relative!=='..'&&!path.isAbsolute(relative));}
export async function safeWorkspacePath(root,input='.',allowMissing=false) {
  if(typeof input!=='string'||input.includes('\0')||input.length>1024)throw new Error('Invalid file path');
  const base=await realpath(/*turbopackIgnore: true*/ root);
  let relative=input.replaceAll('\\','/');
  if(relative==='/workspace')relative='.';
  else if(relative.startsWith('/workspace/'))relative=relative.slice('/workspace/'.length);
  if(path.isAbsolute(relative)||/^[a-zA-Z]:/.test(relative))throw new Error('Path must remain inside /workspace');
  const target=path.resolve(base,relative);
  if(!within(base,target))throw new Error('Path escapes /workspace');
  let nearest=target;
  while(true) {
    try {
      const resolved=await realpath(/*turbopackIgnore: true*/ nearest);
      if(!within(base,resolved))throw new Error('Symlink escapes /workspace');
      // A final symbolic link is not an editable file target, even inside the workspace.
      if(nearest===target && (await lstat(target)).isSymbolicLink())throw new Error('Symbolic link targets are not permitted');
      break;
    }catch(error) {
      if(error.code!=='ENOENT'||!allowMissing)throw error;
      const parent=path.dirname(nearest);if(parent===nearest)throw new Error('Missing workspace');nearest=parent;
    }
  }
  return target;
}
