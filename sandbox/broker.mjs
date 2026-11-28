import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import Docker from 'dockerode';
import { validateAction, containerConfig, sandboxIdentity } from './policy.mjs';
import { ActionJournal } from './journal.mjs';
import { createEgressProxy } from './egress.mjs';
import { readUtf8 } from './protocol.mjs';
import { createSkillExecutor, validateSkillRequest, MAX_SKILL_REQUEST_BYTES } from './skill-runner.mjs';

function sameToken(actual,expected){const a=Buffer.from(actual||''),b=Buffer.from(`Bearer ${expected}`);return a.length===b.length&&timingSafeEqual(a,b);}
export function createBroker(options={}){
  const docker=options.docker||new Docker({socketPath:process.env.DOCKER_SOCKET||'/var/run/docker.sock'});
  const token=options.token||process.env.ROOST_SANDBOX_TOKEN;
  if(!token||token.length<24)throw new Error('ROOST_SANDBOX_TOKEN must contain at least 24 characters');
  const image=options.image||process.env.ROOST_SANDBOX_IMAGE||'roost-en-agent:0.1';
  const skillScope=createHash('sha256').update(token).digest('hex');
  const executeSkill=createSkillExecutor({docker,image,scope:skillScope});
  const network=options.network||process.env.ROOST_SANDBOX_NETWORK||'roost-en-sandboxes';
  const proxy=options.proxy||process.env.ROOST_EGRESS_PROXY||'http://roost-en-sandbox-broker:8081';
  const journal=new ActionJournal(options.stateDir||process.env.ROOST_BROKER_DATA||'/data/actions');
  const locks=new Map();
  const activity=new Map();
  const idleMs=options.idleMs??Math.max(60_000,Number(process.env.ROOST_SANDBOX_IDLE_MS)||900_000);
  async function serial(key,fn){const previous=locks.get(key)||Promise.resolve();const next=previous.catch(()=>undefined).then(fn);locks.set(key,next);try{return await next;}finally{if(locks.get(key)===next)locks.delete(key);}}
  async function networkReady(){
    let info;try{info=await docker.getNetwork(network).inspect();}catch(error){if(error.statusCode!==404)throw error;await docker.createNetwork({Name:network,Internal:true,CheckDuplicate:true,Labels:{'roost-en.managed':'sandboxes'}});info=await docker.getNetwork(network).inspect();}
    if(!info.Internal)throw new Error('Sandbox network must be internal-only');
  }
  async function runExec(container,action,health=false){
    const exec=await container.exec({Cmd:['node','/app/client.mjs',...(health?['--health']:[])],User:'10001:10001',WorkingDir:'/workspace',AttachStdout:true,AttachStderr:true,AttachStdin:!health,Tty:false});
    const stream=await exec.start({hijack:true,stdin:!health});
    const stdoutChunks=[];let stderr='',bytes=0;
    const output=new Writable({write(chunk,_encoding,done){bytes+=chunk.length;if(bytes>2_000_000){stream.destroy(new Error('Result too large'));done(new Error('Result too large'));return;}stdoutChunks.push(Buffer.from(chunk));done();}});
    const errors=new Writable({write(chunk,_encoding,done){stderr+=chunk;done();}});
    // Handle demux destinations explicitly to avoid unhandled stream errors.
    output.on('error',()=>undefined);errors.on('error',()=>undefined);
    docker.modem.demuxStream(stream,output,errors);
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{stream.destroy();reject(new Error('Sandbox execution timed out'));},health?3000:80000);
      const finish=()=>{clearTimeout(timer);resolve();};stream.once('end',finish);stream.once('close',finish);stream.once('error',error=>{clearTimeout(timer);reject(error);});
      if(!health)stream.end(JSON.stringify(action));
    });
    const state=await exec.inspect();if(state.ExitCode!==0)throw new Error(`Sandbox worker exited without a result${stderr?' (worker error)':''}`);
    const result=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(stdoutChunks)));if(typeof result.ok!=='boolean')throw new Error('Invalid worker result');return result;
  }
  async function ensureContainer(ownerId,agentId){
    await networkReady();const identity=sandboxIdentity(ownerId,agentId);let container=docker.getContainer(identity.name);
    activity.set(identity.hash,{ownerId,agentId,name:identity.name,lastUsedAt:Date.now()});
    try{const info=await container.inspect();if(info.Config?.Labels?.['roost-en.managed']!=='agent-v1'||info.Config?.Labels?.['roost.identity']!==identity.hash)throw new Error('Container ownership mismatch');if(!info.State?.Running)await container.start();}
    catch(error){if(error.statusCode!==404)throw error;await docker.getImage(image).inspect();
      try{const volume=await docker.getVolume(identity.volume).inspect();if(volume.Labels?.['roost.identity']!==identity.hash)throw new Error('Volume ownership mismatch');}
      catch(error){if(error.statusCode!==404)throw error;await docker.createVolume({Name:identity.volume,Labels:{'roost-en.managed':'workspace-v1','roost.identity':identity.hash}});}
      container=await docker.createContainer(containerConfig(ownerId,agentId,{image,network,proxy}));await container.start();
    }
    for(let attempt=0;attempt<10;attempt++){
      try{if((await runExec(container,null,true)).ok)return container;}catch{ /* worker startup is bounded and read-only */ }
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    throw new Error('Sandbox worker is not ready');
  }
  async function managedContainers(){
    const rows=await docker.listContainers({all:false,filters:{label:['roost-en.managed=agent-v1']}});
    return rows.filter(row=>row.Labels?.['roost-en.managed']==='agent-v1'&&/^[a-f0-9]{32}$/.test(row.Labels?.['roost.identity']||''));
  }
  async function stopContainer(row,now,idleOnly=false){
    const hash=row.Labels['roost.identity'];
    if(idleOnly&&locks.has(hash))return false;
    return serial(hash,async()=>{
      const last=activity.get(hash);
      if(idleOnly&&(!last||now-last.lastUsedAt<idleMs))return false;
      const container=docker.getContainer(row.Id),info=await container.inspect();
      if(info.Config?.Labels?.['roost-en.managed']!=='agent-v1'||info.Config?.Labels?.['roost.identity']!==hash)throw new Error('Container ownership mismatch');
      if(!info.State?.Running)return false;
      await container.stop({t:15});activity.delete(hash);return true;
    });
  }
  async function stopOwner(ownerId){
    sandboxIdentity(ownerId,'lifecycle');let stopped=0;
    for(const row of await managedContainers()){
      const hash=row.Labels['roost.identity'];
      if(row.Labels['roost.owner']!==ownerId&&activity.get(hash)?.ownerId!==ownerId)continue;
      if(await stopContainer(row,Date.now()))stopped++;
    }
    return {stopped};
  }
  async function stopIdle(now=Date.now()){
    await executeSkill.sweepExpired(now).catch(()=>undefined);
    let stopped=0;
    for(const row of await managedContainers()){
      const hash=row.Labels['roost.identity'];
      if(!activity.has(hash))activity.set(hash,{ownerId:row.Labels['roost.owner'],agentId:row.Labels['roost.agent'],name:row.Id,lastUsedAt:now});
      if(await stopContainer(row,now,true))stopped++;
    }
    return {stopped};
  }
  const server=http.createServer(async(req,res)=>{
    res.setHeader('content-type','application/json');res.setHeader('cache-control','no-store');
    const reply=(status,value)=>{res.writeHead(status);res.end(JSON.stringify(value));};
    if(!sameToken(req.headers.authorization,token)){reply(401,{ok:false,output:'Unauthorized'});return;}
    if(req.method==='GET'&&req.url==='/health'){
      try{await docker.ping();await docker.getImage(image).inspect();await networkReady();reply(200,{available:true,detail:'Docker service and agent image ready'});}
      catch{reply(200,{available:false,detail:'Docker, the isolated network or the agent image is not ready'});}return;
    }
    if(req.method==='POST'&&req.url==='/lifecycle/stop-owner'){
      let ownerId;
      try{const value=JSON.parse(await readUtf8(req,1024));ownerId=value.ownerId;if(typeof ownerId!=='string')throw new Error();sandboxIdentity(ownerId,'lifecycle');}
      catch{reply(400,{ok:false,output:'Invalid owner identity'});return;}
      try{reply(200,{ok:true,...await stopOwner(ownerId)});}catch{reply(503,{ok:false,output:'Cannot stop owner containers yet'});}return;
    }
    if(req.method==='POST'&&req.url==='/skills/execute'){
      let action;
      try{action=validateSkillRequest(JSON.parse(await readUtf8(req,MAX_SKILL_REQUEST_BYTES)));}
      catch{reply(400,{ok:false,output:null,error:'Invalid skill execution request'});return;}
      try{reply(200,await executeSkill(action));}
      catch(error){reply(error.statusCode===429?429:503,{ok:false,output:null,error:error.statusCode===429?'Skill execution capacity reached':'Skill execution environment is unavailable'});}return;
    }
    if(req.method!=='POST'||req.url!=='/execute'){reply(404,{ok:false,output:'Unknown endpoint'});return;}
    let action;
    try{action=validateAction(JSON.parse(await readUtf8(req,1_700_000)));}
    catch{reply(400,{ok:false,output:'Invalid sandbox action'});return;}
    let effectStarted=false;
    try{
      const result=await serial(sandboxIdentity(action.ownerId,action.agentId).hash,async()=>{
        // Resolve availability before journalling an attempted effect.
        const container=await ensureContainer(action.ownerId,action.agentId);
        try{return await journal.execute(action,()=>{effectStarted=true;return runExec(container,action);});}
        finally{activity.set(sandboxIdentity(action.ownerId,action.agentId).hash,{ownerId:action.ownerId,agentId:action.agentId,name:sandboxIdentity(action.ownerId,action.agentId).name,lastUsedAt:Date.now()});}
      });reply(200,result);
    }catch(error){reply(503,{ok:false,uncertain:effectStarted,output:effectStarted?'The execution receipt could not be saved. Verify the outcome before continuing.':error.message?.includes('conflict')?'The arguments for this action ID changed. Execution was rejected.':'Execution environment unavailable. No new action was started.'});}
  });
  let sweeping=false;
  server.once('listening',()=>{void executeSkill.sweepExpired().catch(()=>undefined);});
  const timer=setInterval(()=>{if(sweeping)return;sweeping=true;void stopIdle().catch(()=>undefined).finally(()=>{sweeping=false;});},60_000);timer.unref();
  server.once('close',()=>clearInterval(timer));
  return {server,docker,journal,ensureContainer,runExec,stopOwner,stopIdle};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const broker=createBroker();const egress=createEgressProxy();
  broker.server.listen(Number(process.env.PORT||8080),'0.0.0.0');egress.listen(8081,'0.0.0.0');
  const stop=()=>{broker.server.close();egress.close();setTimeout(()=>process.exit(0),5000).unref();};
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
}
