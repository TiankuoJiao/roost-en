/** Real local-stack integration, including explicit crash checkpoints.
 * Run after the production Compose stack is healthy:
 * node --env-file=.env.local --import tsx scripts/verify-durable.ts --restart
 * The --restart switch restarts only roost-en-app and roost-en-inngest on this machine.
 */
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir,writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createStore } from '../lib/store';
import { seedWorkspace } from '../lib/seed';
import { OWNER,modelSettings,updateSettings } from '../lib/config';
import { cancelTask,createTask,resumeApproval,signalTask } from '../lib/tasks';
import { dispatchOutbox,enqueue } from '../lib/outbox';
import { authorizeAction,decideApproval } from '../lib/permissions';
import { executeSandboxTool,stopOwnerSandboxes } from '../lib/sandbox';
import { redisClient } from '../lib/coordination';
import { publicError } from '../lib/auth';
import { stamp,type ActionRecord,type Agent,type Approval,type Room,type Task,type ToolAction,type ToolResult,type Trace } from '../lib/types';

const restart=process.argv.includes('--restart');
if(!restart)throw new Error('Use --restart to explicitly enable the local production-container restart test.');
const base=process.env.ROOST_VERIFY_URL||'http://127.0.0.1:3101';
if(!['127.0.0.1','localhost'].includes(new URL(base).hostname))throw new Error('This integration script only operates on the local stack.');
const runId=randomUUID(),ownerId='durable-'+runId,folder='durable-'+runId;
const store=await createStore();
const report:{runId:string;ownerId:string;startedAt:string;completedAt?:string;model?:string;checks:Record<string,unknown>[];taskIds:string[];httpSubmission?:unknown;restart?:unknown;passed:boolean;error?:string}={runId,ownerId,startedAt:new Date().toISOString(),checks:[],taskIds:[],passed:false};
const exec=promisify(execFile),sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const docker=process.platform==='win32'?path.join(process.env.LOCALAPPDATA||'','Programs','DockerDesktop','resources','bin','docker.exe'):'docker';
let cookie='',apiRoomId='',apiTaskId='';
const isolatedTasks:string[]=[];
async function saveReport(){await mkdir('.data/durable-runs',{recursive:true});const json=JSON.stringify(report,null,2);await writeFile('.data/durable-verification.json',json);await writeFile('.data/durable-runs/'+runId+'.json',json);}
async function http<T>(resource:string,method='GET',body?:unknown):Promise<T>{
  const response=await fetch(base+'/api/'+resource,{method,headers:{'content-type':'application/json',origin:new URL(base).origin,...(cookie?{cookie}:{})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
  const next=response.headers.get('set-cookie');if(next)cookie=next.split(';')[0];
  const data=await response.json();if(!response.ok)throw new Error(`HTTP ${response.status}: ${data.error||'request failed'}`);return data;
}
async function until<T>(label:string,read:()=>Promise<T>,done:(value:T)=>boolean|Promise<boolean>,timeout=180000):Promise<T>{
  const deadline=Date.now()+timeout;let nextLog=0;
  while(Date.now()<deadline){const value=await read();if(await done(value))return value;
    if(Date.now()>nextLog){console.log(label+': waiting');nextLog=Date.now()+20000;}await sleep(750);
  }
  throw new Error(label+' timed out');
}
async function taskAt(id:string,owner=ownerId){const task=await store.get<Task>('task',id,owner);if(!task)throw new Error('Task not found');return task;}
async function waitTask(id:string,status:Task['status'],owner=ownerId){
  return until(id+' -> '+status,()=>taskAt(id,owner),async task=>{
    if(task.status===status)return true;
    // Approval is stored before its asynchronous resume event is consumed.
    // During that short interval the task correctly still says waiting_approval.
    if(task.status==='waiting_approval'&&task.approvalId){
      const approval=await store.get<Approval>('approval',task.approvalId,owner);
      if(approval?.status==='approved')return false;
    }
    if(['failed','cancelled','uncertain','completed','waiting_approval'].includes(task.status))throw new Error(`Unexpected task state ${task.status}: ${task.error||task.result||''}`);
    return false;
  });
}
async function sandbox(taskId:string,name:string,args:Record<string,unknown>,actionId='verify-'+randomUUID(),owner=ownerId){
  const result=await executeSandboxTool({ownerId:owner,agentId:owner+'-files',taskId,actionId,name,args});
  if(!result.ok||result.uncertain)throw new Error('Sandbox tool failed: '+JSON.stringify(result.output));return result;
}
async function content(taskId:string,file:string,owner=ownerId){return (await sandbox(taskId,'file.read',{path:file},undefined,owner)).output as {content:string};}
async function create(label:string,prompt:string,dispatch=true){
  const room:Room={...stamp(ownerId,ownerId+'-'+label),name:'Durability test '+label,agentIds:[ownerId+'-files'],archived:false};await store.put('room',room);
  const result=await createTask(store,ownerId,{roomId:room.id,requestId:runId+':'+label,content:prompt,evaluation:true,dispatch});isolatedTasks.push(result.task.id);
  report.taskIds.push(result.task.id);await saveReport();
  await store.mutate<Task>('task',result.task.id,ownerId,task=>task&&({...task,maxTurns:10}));
  if(dispatch)await dispatchOutbox(store,ownerId);return result.task;
}
async function actions(id:string,owner=ownerId){return (await store.list<ActionRecord>('action',owner)).filter(action=>action.taskId===id);}
async function evidence(task:Task,extra:Record<string,unknown>={}){
  const records=await actions(task.id,task.ownerId),events=(await store.list<Trace>('trace',task.ownerId)).filter(row=>row.taskId===task.id);
  return {taskId:task.id,ownerId:task.ownerId,status:task.status,turns:task.turns,actionCount:records.length,actions:records.map(row=>({id:row.id,tool:row.action.name,state:row.state,ok:row.result?.ok})),traceTypes:events.map(row=>row.type),...extra};
}
async function restartContainers(){
  const before=(await exec(docker,['inspect','--format','{{.Name}} {{.State.StartedAt}}','roost-en-app','roost-en-inngest'])).stdout.trim();
  await exec(docker,['stop','--time','15','roost-en-app','roost-en-inngest'],{timeout:60000});
  const stoppedAt=new Date().toISOString();await sleep(1500);
  await exec(docker,['start','roost-en-app'],{timeout:30000});
  await until('app restart',async()=>{try{return (await fetch(base+'/',{signal:AbortSignal.timeout(3000)})).ok;}catch{return false;}},Boolean,90000);
  await exec(docker,['start','roost-en-inngest'],{timeout:30000});
  await until('Inngest restart',async()=>{try{return (await exec(docker,['inspect','--format','{{.State.Health.Status}}','roost-en-inngest'])).stdout.trim()==='healthy';}catch{return false;}},Boolean,90000);
  const after=(await exec(docker,['inspect','--format','{{.Name}} {{.State.StartedAt}}','roost-en-app','roost-en-inngest'])).stdout.trim();
  assert.notEqual(before,after);report.restart={before,stoppedAt,after,method:'docker stop/start; persistent volumes retained'};await saveReport();
}
async function checkpoint(label:string,state:'completed'|'started'){
  const file=folder+'/'+label+'.txt';
  const task=await create(label,`@Files We are recovering a task. A command has already written one line to ${file} containing checkpoint. Do not run the command again, use a shell, or write a file. Use file.read to inspect ${file} and report the actual line count.`,false);
  const action:ToolAction={id:task.id+'-checkpoint-action',agentId:ownerId+'-files',name:'shell.exec',args:{command:`echo checkpoint >> ${file}`}};
  const approval=await authorizeAction(store,task,action);assert.ok(approval.approval);await decideApproval(store,ownerId,approval.approval.id,'approve','once');
  const result=await sandbox(task.id,action.name,action.args,action.id);
  const record:ActionRecord={...stamp(ownerId,action.id),taskId:task.id,action,state,result:state==='completed'?result:undefined,claimToken:'controlled-checkpoint'};
  await store.put('action',record);await store.put('task',{...task,status:'running',pendingAction:action,turns:1,maxTurns:8});
  return {task,file,action,result};
}
try{
  const settings=await modelSettings(store,OWNER);assert.ok(settings.apiKey,'A real model must be configured');report.model=settings.model;
  await seedWorkspace(store,ownerId);await updateSettings(store,ownerId,settings);
  await sandbox('setup','file.write',{path:folder+'/.fixture',content:'Local durability verification; isolated test data.'});
  await http('auth','POST',{password:process.env.ROOST_ACCESS_PASSWORD});
  const bootstrap=await http<{agents:Agent[]}>('bootstrap');assert.ok(bootstrap.agents.some(agent=>agent.id===OWNER+'-files'));
  const apiRoom=await http<Room>('rooms','POST',{name:'Recovery check '+runId.slice(0,8),agentIds:[OWNER+'-files']});apiRoomId=apiRoom.id;
  const apiFile=folder+'/http.txt',started=Date.now();
  const submitted=await http<{task:Task}>(`rooms/${apiRoom.id}/messages`,'POST',{requestId:runId+':http',content:`@Files Use file.write to create ${apiFile} containing "Background recovery check ${runId}", then use file.read to verify the content and report it. Do not run scripts or delete files.`});
  apiTaskId=submitted.task.id;
  const responseMs=Date.now()-started;assert.equal(submitted.task.status,'queued');
  report.taskIds.push(submitted.task.id);report.httpSubmission={taskId:submitted.task.id,responseMs,status:submitted.task.status,openClientConnectionAfterSubmission:false};await saveReport();
  await store.mutate<Task>('task',submitted.task.id,OWNER,task=>task&&({...task,evaluation:true,maxTurns:10}));
  // There is no open HTTP request, SSE connection or browser while the backend runs.
  const apiTask=await waitTask(submitted.task.id,'completed',OWNER),apiRead=await content(apiTask.id,apiFile,OWNER);assert.ok(apiRead.content.includes(runId));
  report.checks.push({name:'http-submit-and-disconnect',passed:true,...await evidence(apiTask,{responseMs,returnedStatus:submitted.task.status,readback:apiRead.content})});await saveReport();

  const approvalFile=folder+'/approved.txt',command=`echo approved-once >> ${approvalFile}`;
  const approvalTask=await create('approval',`@Files Request shell.exec now with exactly this command, once: ${command}. The approval workflow will pause the tool automatically. Do not wait, schedule a delay or substitute file.write. After the command finishes, use only file.read to inspect ${approvalFile} and report the line count.`);
  const waiting=await waitTask(approvalTask.id,'waiting_approval');assert.ok(waiting.approvalId);
  const approval=await store.get<Approval>('approval',waiting.approvalId,ownerId);assert.equal(approval?.action.name,'shell.exec');assert.equal(approval?.action.args.command,command);
  assert.equal((await actions(waiting.id)).filter(row=>row.action.name==='shell.exec').length,0);

  const wakeFile=folder+'/wake.txt',wakeAt=new Date(Date.now()+60000).toISOString();
  const wait=await create('wait',`@Files This is a timed task. First use wait until ${wakeAt}. Do not write now. When the wait ends, use file.write to create ${wakeFile} containing wake-once. Read it back with file.read and report the result. Do not use shell or replace wait with a calendar entry.`);
  const sleeping=await waitTask(wait.id,'waiting_time');assert.ok(sleeping.wakeAt);
  // Give the real worker time to return its waiting step to Inngest before restart.
  await sleep(1500);
  const completed=await checkpoint('completed-checkpoint','completed');
  const uncertain=await checkpoint('uncertain-checkpoint','started');
  await restartContainers();

  assert.equal((await taskAt(waiting.id)).status,'waiting_approval');
  await decideApproval(store,ownerId,waiting.approvalId,'approve','once');await resumeApproval(store,ownerId,waiting.approvalId);
  for(const item of [completed,uncertain])await enqueue(store,ownerId,item.task.id+'-after-restart','roost/task.requested',{ownerId,taskId:item.task.id,roomId:item.task.roomId});
  await dispatchOutbox(store,ownerId);
  const approvedDone=await waitTask(waiting.id,'completed');const approvedText=(await content(waiting.id,approvalFile)).content;
  assert.equal(approvedText,'approved-once\n');assert.equal((await actions(waiting.id)).filter(row=>row.action.name==='shell.exec').length,1);
  report.checks.push({name:'approval-survives-restart-and-resumes',passed:true,...await evidence(approvedDone,{readback:approvedText,shellExecutions:1})});await saveReport();

  const wakeDone=await waitTask(wait.id,'completed'),wakeText=(await content(wait.id,wakeFile)).content;
  assert.equal(wakeText,'wake-once');assert.equal((await actions(wait.id)).filter(row=>row.action.name==='file.write'&&row.action.args.path===wakeFile).length,1);
  report.checks.push({name:'real-inngest-sleep-survives-restart',passed:true,...await evidence(wakeDone,{wakeAt:sleeping.wakeAt,readback:wakeText,writeExecutions:1,resumeEventSent:false})});await saveReport();

  const recovered=await waitTask(completed.task.id,'completed'),recoveredText=(await content(recovered.id,completed.file)).content;
  assert.equal(recoveredText,'checkpoint\n');assert.equal((await actions(recovered.id)).filter(row=>row.action.name==='shell.exec').length,1);
  report.checks.push({name:'completed-action-checkpoint-not-replayed',passed:true,controlledFault:true,checkpoint:'Actual Docker command completed; persisted completion exists while task still references pending action',...await evidence(recovered,{readback:recoveredText,shellExecutions:1})});await saveReport();

  const unconfirmed=await waitTask(uncertain.task.id,'uncertain');
  await signalTask(store,ownerId,unconfirmed.id,'verification-duplicate');await dispatchOutbox(store,ownerId);await sleep(1500);
  assert.equal((await taskAt(unconfirmed.id)).status,'uncertain');const uncertainText=(await content(unconfirmed.id,uncertain.file)).content;assert.equal(uncertainText,'checkpoint\n');
  assert.equal((await actions(unconfirmed.id)).filter(row=>row.action.name==='shell.exec').length,1);
  report.checks.push({name:'missing-receipt-checkpoint-blocks-replay',passed:true,controlledFault:true,checkpoint:'Actual Docker command completed; application completion receipt deliberately omitted',...await evidence(unconfirmed,{readback:uncertainText,shellExecutions:1})});
  report.passed=true;
}catch(error){report.error=publicError(error as Error);console.error(report.error);process.exitCode=1;}
finally{
  report.completedAt=new Date().toISOString();await saveReport();
  for(const id of isolatedTasks){const task=await taskAt(id);if(!['completed','failed','cancelled','uncertain'].includes(task.status))await cancelTask(store,ownerId,id);}
  if(apiTaskId){const task=await taskAt(apiTaskId,OWNER);if(!['completed','failed','cancelled','uncertain'].includes(task.status))await cancelTask(store,OWNER,apiTaskId);}
  try{await dispatchOutbox(store,ownerId);await stopOwnerSandboxes(ownerId);}catch{}
  if(apiRoomId)await store.mutate<Room>('room',apiRoomId,OWNER,room=>room&&({...room,archived:true,updatedAt:new Date().toISOString()}));
  if(cookie)try{await http('auth','DELETE');}catch{}
  await redisClient()?.quit();await store.close();
  console.log(JSON.stringify({report:'.data/durable-verification.json',passed:report.passed,checks:report.checks.map(check=>({name:check.name,passed:check.passed}))}));
}
