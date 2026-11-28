import { randomUUID } from 'node:crypto';
import { digest } from './permissions';
import { routeAgent } from './router';
import { appendTrace } from './engine';
import { enqueue } from './outbox';
import { recordEpisode } from './memory';
import { stamp,type ActionRecord,type Agent,type Approval,type Entity,type Message,type Room,type Store,type Task,type Trace } from './types';

export async function createTask(store:Store,ownerId:string,input:{roomId:string;content:string;requestId:string;evaluation?:boolean;dispatch?:boolean}){
  const content=input.content.trim();if(!content||content.length>24000||!input.requestId||input.requestId.length>160)throw new Error('Invalid message or request ID');
  const room=await store.get<Room>('room',input.roomId,ownerId);if(!room||room.archived)throw new Error('Room not found or archived');
  const agent=routeAgent(content,room,await store.list<Agent>('agent',ownerId));
  const id='task-'+digest({ownerId,requestId:input.requestId}).slice(0,32);
  const task=(await store.mutate<Task>('task',id,ownerId,prior=>{
    if(prior){if(prior.roomId!==room.id||prior.prompt!==content)throw new Error('The same request ID cannot be used for a different message');return prior;}
    return {...stamp(ownerId,id),roomId:room.id,requestId:input.requestId,prompt:content,status:'queued',stack:[{agentId:agent.id,assignment:content}],turns:0,maxTurns:Math.min(64,Math.max(8,Number(process.env.ROOST_MAX_TURNS)||32)),cancelRequested:false,evaluation:input.evaluation===true,learnSkills:input.evaluation!==true};
  }))!;
  const msg:Message={...stamp(ownerId,id+'-user'),roomId:room.id,taskId:id,role:'user',content};
  const message=(await store.mutate<Message>('message',msg.id,ownerId,old=>old??msg))!;
  await recordEpisode(store,{ownerId,roomId:room.id,content,sourceIds:[message.id]});
  await appendTrace(store,task,'queued','Task saved',{agentId:agent.id},'queued');
  if(input.dispatch!==false)await enqueue(store,ownerId,id+'-requested','roost/task.requested',{ownerId,taskId:id,roomId:room.id});
  return {task,message};
}
export async function getTaskDetail(store:Store,ownerId:string,id:string){
  const task=await store.get<Task>('task',id,ownerId);if(!task)throw new Error('Task not found');
  const events=(await store.list<Trace>('trace',ownerId)).filter(e=>e.taskId===id).sort((a,b)=>a.sequence-b.sequence||a.createdAt.localeCompare(b.createdAt));
  return {task,events};
}
export async function signalTask(store:Store,ownerId:string,id:string,reason='resume'){
  const task=await store.get<Task>('task',id,ownerId);if(!task)throw new Error('Task not found');
  const suffix=digest({reason,updatedAt:task.updatedAt,approvalId:task.approvalId}).slice(0,20);
  await enqueue(store,ownerId,id+'-signal-'+suffix,'roost/task.signal',{ownerId,taskId:id,roomId:task.roomId});
  // This event also resumes tasks whose earlier waiting workflow already expired.
  await enqueue(store,ownerId,id+'-resume-'+suffix,'roost/task.requested',{ownerId,taskId:id,roomId:task.roomId});
}
export async function resumeApproval(store:Store,ownerId:string,approvalId:string){
  const approval=await store.get<Approval>('approval',approvalId,ownerId);if(!approval)throw new Error('Approval not found');
  await signalTask(store,ownerId,approval.taskId,'approval-'+approvalId);
}
export async function cancelTask(store:Store,ownerId:string,id:string){
  const task=(await store.mutate<Task>('task',id,ownerId,old=>{if(!old)throw new Error('Task not found');if(old.status==='completed')return old;return {...old,cancelRequested:true,status:'cancelled',updatedAt:new Date().toISOString()};}))!;
  await appendTrace(store,task,'cancelled','Stop requested. Actions already performed retain their results.',{},'cancelled');
  await enqueue(store,ownerId,id+'-cancelled','roost/task.cancelled',{ownerId,taskId:id});
  return task;
}
export async function retryTask(store:Store,ownerId:string,id:string){
  const task=(await store.mutate<Task>('task',id,ownerId,old=>{
    if(!old)throw new Error('Task not found');
    if(old.status==='uncertain')throw new Error('Verify the previous action before retrying');
    if(old.status==='completed')return old;
    if(old.cancelRequested||old.status==='cancelled')throw new Error('Start a new request to resume work on a cancelled task');
    return {...old,status:'queued',error:undefined,updatedAt:new Date().toISOString()};
  }))!;
  if(task.status!=='completed')await signalTask(store,ownerId,id,'retry');return task;
}
export async function reconcileTask(store:Store,ownerId:string,id:string,result:{ok:boolean;output:string}){
  if(typeof result.ok!=='boolean'||typeof result.output!=='string'||!result.output.trim()||result.output.length>5000)throw new Error('Provide a confirmed outcome from your manual check');
  const task=await store.get<Task>('task',id,ownerId);if(!task||task.status!=='uncertain'||!task.pendingAction)throw new Error('This task has no action awaiting verification');
  const action=await store.get<ActionRecord>('action',task.pendingAction.id,ownerId);if(!action)throw new Error('Action record not found');
  await store.put('action',{...action,state:'completed',result:{ok:result.ok,output:{humanConfirmed:true,detail:result.output}},updatedAt:new Date().toISOString()});
  const saved=(await store.mutate<Task>('task',id,ownerId,current=>current&&({...current,status:'queued',error:undefined,updatedAt:new Date().toISOString()})))!;
  await appendTrace(store,saved,'recovered','User submitted a verified action outcome',{actionId:action.id,humanConfirmed:true,ok:result.ok,detail:result.output},action.id+'-reconciled');
  await signalTask(store,ownerId,id,'reconciled');return saved;
}
export interface EvaluationJob extends Entity {mode:'contract'|'live';status:'queued'|'running'|'completed'|'failed';error?:string}
export async function queueEvaluation(store:Store,ownerId:string,mode:'contract'|'live'='live'){
  const id='eval-'+randomUUID(),job:EvaluationJob={...stamp(ownerId,id),mode,status:'queued'};
  await store.put('settings',job);await enqueue(store,ownerId,id,'roost/evaluation.requested',{ownerId,id,mode});
  return {queued:true,id};
}
