import { randomUUID } from 'node:crypto';
import { decide as modelDecide, DecisionSchema, type Decision, type DecisionContext } from './model';
import { authorizeAction, actionRisk } from './permissions';
import { handoff, finishTurn } from './router';
import { executeTool, prepareAction, toolCatalog } from './tools';
import { recordEpisode } from './memory';
import { queueSkillLearning } from './skill-learning';
import { notify, withLease,type LeaseHandle } from './coordination';
import { publicError } from './auth';
import { stamp,LeaseLostError, type ActionRecord, type Agent, type Artifact, type Message, type Room, type Store, type Task, type ToolAction, type ToolResult, type Trace } from './types';

export interface EngineDeps {
  decide?:(context:DecisionContext)=>Promise<Decision>;
  execute?:(task:Task,action:ToolAction)=>Promise<ToolResult>;
}
export interface Progress {status:Task['status'];approvalId?:string;wakeAt?:string;busy?:boolean}
const terminal=new Set<Task['status']>(['completed','failed','cancelled','uncertain']);
export function isMutation(name:string){return !!actionRisk(name,{})||['file.write','memory.save','calendar.create'].includes(name);}
export async function saveTask(store:Store,value:Task):Promise<Task>{
  const saved=await store.mutate<Task>('task',value.id,value.ownerId,current=>({...value,
    cancelRequested:current?.cancelRequested||value.cancelRequested,
    status:current?.cancelRequested?'cancelled':value.status,
    updatedAt:new Date().toISOString()}));
  await notify(value.ownerId,{taskId:value.id,status:saved!.status});return saved!;
}
export async function appendTrace(store:Store,task:Task,type:Trace['type'],summary:string,data:Record<string,unknown>={},key:string=randomUUID()):Promise<Trace>{
  const id=task.id+'-'+key;
  const prior=await store.get<Trace>('trace',id,task.ownerId);if(prior)return prior;
  const events=(await store.list<Trace>('trace',task.ownerId)).filter(e=>e.taskId===task.id);
  return (await store.mutate<Trace>('trace',id,task.ownerId,old=>old??{...stamp(task.ownerId,id),taskId:task.id,roomId:task.roomId,agentId:task.stack.at(-1)?.agentId,sequence:events.length+1,type,summary,data}))!;
}
async function message(store:Store,task:Task,id:string,role:Message['role'],content:string,agentId?:string,attachments?:string[]){
  const value:Message={...stamp(task.ownerId,id),roomId:task.roomId,taskId:task.id,role,content,agentId,attachments};
  const saved=await store.mutate<Message>('message',id,task.ownerId,old=>old??value);
  await recordEpisode(store,{ownerId:task.ownerId,agentId:saved!.agentId,roomId:saved!.roomId,content:saved!.content.slice(0,12000),sourceIds:[id]});
  return saved!;
}
async function completeAction(store:Store,task:Task,record:ActionRecord,result:ToolResult):Promise<Task>{
  const completed=await store.mutate<ActionRecord>('action',record.id,task.ownerId,current=>{
    if(!current||current.taskId!==task.id)throw new Error('Action record does not match the task');
    if(current.state==='completed'&&current.result)return current;
    if(current.claimToken!==record.claimToken||current.state==='uncertain')throw new LeaseLostError();
    return {...current,state:result.uncertain?'uncertain':'completed',result,updatedAt:new Date().toISOString()};
  });
  result=completed!.result!;
  await appendTrace(store,task,'tool_result',result.uncertain?'Action outcome needs verification':result.ok?'Tool completed':'Tool reported an incomplete action',{actionId:record.id,tool:record.action.name,ok:result.ok,uncertain:!!result.uncertain,output:result.output},record.id+'-result');
  await message(store,task,record.id+'-message','tool',JSON.stringify({tool:record.action.name,...result}).slice(0,24000),record.action.agentId,result.artifactIds);
  return saveTask(store,{...task,status:result.uncertain?'uncertain':'running',pendingAction:result.uncertain?task.pendingAction:undefined,approvalId:undefined,error:result.uncertain?'The action may have taken effect. Verify its outcome before continuing.':undefined});
}
async function validateExecution(store:Store,task:Task,action:ToolAction){
  const [agent,room]=await Promise.all([store.get<Agent>('agent',action.agentId,task.ownerId),store.get<Room>('room',task.roomId,task.ownerId)]);
  if(!room||room.archived||!agent?.enabled||!room.agentIds.includes(agent.id)||task.stack.at(-1)?.agentId!==agent.id)throw new Error('The room or its assigned agent is no longer available');
  if(!(await toolCatalog(store,agent)).some(tool=>tool.name===action.name))throw new Error('This tool is disabled. The previous approval cannot be used.');
}
async function interruptedAction(store:Store,task:Task,record:ActionRecord):Promise<Task>{
  const current=await store.mutate<ActionRecord>('action',record.id,task.ownerId,old=>{
    if(!old||old.taskId!==task.id)throw new Error('Action record does not match the task');
    return old.state==='completed'?old:{...old,state:'uncertain',updatedAt:new Date().toISOString()};
  });
  if(current?.state==='completed'&&current.result)return completeAction(store,task,current,current.result);
  return saveTask(store,{...task,status:'uncertain',error:'The action started but its receipt is missing. Verify the result before continuing.'});
}
async function executePending(store:Store,task:Task,deps:EngineDeps,lease:LeaseHandle):Promise<Task>{
  const action=task.pendingAction!;
  const previous=await store.get<ActionRecord>('action',action.id,task.ownerId);
  if(previous&&previous.taskId!==task.id)throw new Error('Action record does not match the task');
  if(previous?.state==='completed'&&previous.result)return completeAction(store,task,previous,previous.result);
  if(previous?.state==='started'||previous?.state==='uncertain'){
    if(isMutation(action.name))return interruptedAction(store,task,previous);
  }
  await validateExecution(store,task,action);
  const authorization=await authorizeAction(store,task,action);
  if(!authorization.allowed){
    if(authorization.approval?.status==='denied'||authorization.approval?.status==='expired'){
      await message(store,task,action.id+'-denied','tool','The user declined this action. Explain the current outcome without requesting the same action again.',action.agentId);
      await appendTrace(store,task,'approval','User declined the action',{actionId:action.id,decision:'denied'},action.id+'-denied');
      return saveTask(store,{...task,status:'running',pendingAction:undefined,approvalId:undefined});
    }
    await appendTrace(store,task,'approval',authorization.approval!.reason,{approvalId:authorization.approval!.id,actionId:action.id},action.id+'-approval');
    return saveTask(store,{...task,status:'waiting_approval',approvalId:authorization.approval!.id});
  }
  const record:ActionRecord={...stamp(task.ownerId,action.id),taskId:task.id,action,state:'started',claimToken:randomUUID()};
  const claimed=await store.mutate<ActionRecord>('action',action.id,task.ownerId,old=>{
    if(old&&old.taskId!==task.id)throw new Error('Action record does not match the task');
    if(old?.state==='completed')return old;
    if(old&&(old.state==='started'||old.state==='uncertain')&&isMutation(action.name))return old;
    return {...record,createdAt:old?.createdAt??record.createdAt};
  });
  if(claimed?.claimToken!==record.claimToken){
    if(claimed?.state==='completed'&&claimed.result)return completeAction(store,task,claimed,claimed.result);
    if(claimed)return interruptedAction(store,task,claimed);
    throw new Error('Could not acquire the action lease');
  }
  await appendTrace(store,task,'tool_start','Running '+action.name,{actionId:action.id,tool:action.name,args:action.args},action.id+'-start');
  const latest=await store.get<Task>('task',task.id,task.ownerId);
  if(latest?.cancelRequested)return saveTask(store,{...task,cancelRequested:true,status:'cancelled'});
  await lease.assertCurrent();
  let result:ToolResult;
  const started=Date.now();
  try{result=await (deps.execute?deps.execute(task,action):executeTool(store,task,action));}
  catch(error){result={ok:false,uncertain:isMutation(action.name),output:publicError(error as Error)};}
  return completeAction(store,{...task,activeMilliseconds:(task.activeMilliseconds??0)+Date.now()-started},claimed!,result);
}
async function replyAttachments(store:Store,task:Task,agentId:string){
  const inherited=new Set(task.stack.at(-1)?.input?.artifactIds??[]);
  const returning=task.stack.length>1;
  const artifacts=await store.list<Artifact>('artifact',task.ownerId);
  return artifacts.filter(file=>
    (file.taskId===task.id&&file.agentId===agentId) ||
    (inherited.has(file.id)&&(returning||file.taskId===task.id))
  ).map(({id,path})=>({id,path}));
}
async function advanceUnlocked(store:Store,ownerId:string,taskId:string,deps:EngineDeps,lease:LeaseHandle):Promise<Progress>{
  let task=await store.get<Task>('task',taskId,ownerId);if(!task)throw new Error('Task not found');
  if(task.cancelRequested){task=await saveTask(store,{...task,status:'cancelled'});return {status:task.status};}
  if(terminal.has(task.status))return {status:task.status};
  if(task.wakeAt&&new Date(task.wakeAt).getTime()>Date.now())return {status:'waiting_time',wakeAt:task.wakeAt};
  if(task.wakeAt){
    const resumedAt=new Date().toISOString(),key='wait-completed-'+task.turns;
    await message(store,task,task.id+'-'+key,'tool',`The wait has ended. Scheduled time: ${task.wakeAt}. Current time: ${resumedAt}. This wait is complete. Continue with the remaining task steps.`,task.stack.at(-1)?.agentId);
    await appendTrace(store,task,'recovered','Wait complete; resuming task',{wakeAt:task.wakeAt,resumedAt},key);
  }
  task=await saveTask(store,{...task,status:'running',startedAt:task.startedAt??new Date().toISOString(),wakeAt:undefined});
  if(task.pendingAction){task=await executePending(store,task,deps,lease);return {status:task.status,approvalId:task.approvalId};}
  if(task.turns>=task.maxTurns){task=await saveTask(store,{...task,status:'failed',error:'The task reached its turn limit. Progress has been saved.'});return {status:task.status};}
  const room=await store.get<Room>('room',task.roomId,ownerId);
  const agents=await store.list<Agent>('agent',ownerId),agent=agents.find(a=>a.id===task!.stack.at(-1)?.agentId);
  if(!room||room.archived||!agent?.enabled||!room.agentIds.includes(agent.id))throw new Error('The room or its assigned agent is no longer available');
  const messages=(await store.list<Message>('message',ownerId)).filter(m=>m.roomId===room.id);
  const tools=await toolCatalog(store,agent);
  const [allActions,allEvents]=await Promise.all([store.list<ActionRecord>('action',ownerId),store.list<Trace>('trace',ownerId)]);
  const actions=allActions.filter(record=>record.taskId===task!.id).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.id.localeCompare(b.id));
  const events=allEvents.filter(event=>event.taskId===task!.id).sort((a,b)=>a.sequence-b.sequence);
  const childAttachments=task.stack.length>1?await replyAttachments(store,task,agent.id):undefined;
  const context:DecisionContext={task,room,agent,agents,messages,tools,actions,events,childAttachments};
  const started=Date.now();
  const proposed=await (deps.decide?deps.decide(context):modelDecide(store,context));
  const decision=DecisionSchema.parse(proposed);
  task=await saveTask(store,{...task,turns:task.turns+1,activeMilliseconds:(task.activeMilliseconds??0)+Date.now()-started});
  if(task.cancelRequested)return {status:'cancelled'};
  const turn=task.turns,key=`turn-${turn}`;
  await appendTrace(store,task,'turn',`${agent.name} is working`,{kind:decision.kind},key);
  if(proposed.completionRejected!==undefined){
    await message(store,task,`${task.id}-${key}-unverified`,'assistant',decision.message,agent.id);
    task=await saveTask(store,{...task,status:'failed',error:'Completion check failed: '+proposed.completionRejected});
    await appendTrace(store,task,'failed','Some task steps still need verification',{reason:proposed.completionRejected},key+'-unverified');
    return {status:task.status};
  }
  if(decision.kind==='reply'){
    const result=decision.message.trim();if(!result)throw new Error('The model returned no usable result');
    const returning=task.stack.length>1;
    const returnedArtifactIds=(childAttachments??await replyAttachments(store,task,agent.id)).map(file=>file.id);
    await message(store,task,`${task.id}-${key}-reply`,'assistant',result,agent.id,returnedArtifactIds);
    task=await saveTask(store,finishTurn(task,result,returnedArtifactIds));
    await appendTrace(store,task,returning?'return':'completed',returning?`${agent.name} returned a result`:'Task completed',{fromAgentId:agent.id,targetAgentId:task.stack.at(-1)?.agentId},key+'-finish');
    // Extraction runs asynchronously. The dispatcher repairs a missing outbox
    // event after a crash between completion and this idempotent enqueue.
    if(task.status==='completed')await queueSkillLearning(store,task);
  }else if(decision.kind==='handoff'){
    try{
      const next=handoff(task,decision.targetAgentId??'',decision.deliverable!,room,agents,await store.list<Artifact>('artifact',ownerId));
      await appendTrace(store,task,'handoff',`${agent.name} handed off the task`,{accepted:true,validated:true,fromAgentId:agent.id,targetAgentId:decision.targetAgentId,deliverable:decision.deliverable},key+'-handoff');
      await message(store,task,`${task.id}-${key}-handoff`,'assistant',`${decision.message||'Task handoff'}\n${decision.deliverable!.summary}`,agent.id,decision.deliverable!.artifactIds);
      task=await saveTask(store,next);
    }catch(error){
      if(error instanceof LeaseLostError)throw error;
      await appendTrace(store,task,'handoff','Handoff failed validation',{accepted:false,validated:false,fromAgentId:agent.id,targetAgentId:decision.targetAgentId,reason:publicError(error as Error)},key+'-handoff-rejected');
      await message(store,task,`${task.id}-${key}-rejected`,'tool',publicError(error as Error)+'. Correct the handoff or return the available results.',agent.id);
    }
  }else if(decision.kind==='wait'){
    const at=decision.wakeAt?new Date(decision.wakeAt).getTime():NaN;
    if(Number.isFinite(at)&&at<=Date.now()){
      await message(store,task,`${task.id}-${key}-past-wait`,'tool',`The requested wake time ${decision.wakeAt} has passed. Current time: ${new Date().toISOString()}. If an action was due then, proceed with it now. Otherwise explain that the scheduled time has passed.`,agent.id);
      await appendTrace(store,task,'waiting','Skipped a wait whose wake time has passed',{rejected:true,wakeAt:decision.wakeAt},key+'-past-wait');
      return {status:task.status};
    }
    if(!Number.isFinite(at)||at>Date.now()+366*86400000)throw new Error('Specify a wake time within the next year');
    task=await saveTask(store,{...task,status:'waiting_time',wakeAt:new Date(at).toISOString()});
    await message(store,task,`${task.id}-${key}-wait`,'assistant',decision.message||'The task will resume at the scheduled time',agent.id);
    await appendTrace(store,task,'waiting','Waiting until the scheduled time',{wakeAt:task.wakeAt},key+'-wait');
  }else{
    if(!decision.toolName||!tools.some(t=>t.name===decision.toolName))throw new Error('The model requested an unavailable tool');
    let args:Record<string,unknown>;
    try{args=JSON.parse(decision.argsJson||'{}');if(!args||typeof args!=='object'||Array.isArray(args))throw new Error();}catch{throw new Error('Tool arguments must be a JSON object');}
    const action=await prepareAction(store,task,{id:`${task.id}-action-${turn}`,agentId:agent.id,name:decision.toolName,args});
    task=await saveTask(store,{...task,pendingAction:action});
    if(decision.message.trim())await message(store,task,`${task.id}-${key}-plan`,'assistant',decision.message,agent.id);
    task=await executePending(store,task,deps,lease);
  }
  return {status:task.status,approvalId:task.approvalId,wakeAt:task.wakeAt};
}
export async function advanceTask(store:Store,ownerId:string,taskId:string,deps:EngineDeps={}):Promise<Progress>{
  try{
    const result=await withLease(store,ownerId,'task-'+taskId,lease=>advanceUnlocked(lease.store,ownerId,taskId,deps,lease));
    return result??{status:'running',busy:true};
  }catch(error){
    if(!(error instanceof LeaseLostError))throw error;
    const current=await store.get<Task>('task',taskId,ownerId);
    return {status:current?.status??'running',busy:true,approvalId:current?.approvalId,wakeAt:current?.wakeAt};
  }
}
export async function runTaskInline(store:Store,task:Task,deps:EngineDeps&{onApproval?:(id:string)=>Promise<boolean>}={}):Promise<Task>{
  for(let i=0;i<task.maxTurns*3+10;i++){
    const result=await advanceTask(store,task.ownerId,task.id,deps);
    if(result.status==='waiting_approval'&&result.approvalId&&deps.onApproval){if(await deps.onApproval(result.approvalId))continue;}
    if(result.busy||terminal.has(result.status)||result.status==='waiting_approval'||result.status==='waiting_time')break;
  }
  return (await store.get<Task>('task',task.id,task.ownerId))!;
}
