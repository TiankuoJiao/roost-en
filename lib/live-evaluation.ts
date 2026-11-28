import { appendTrace,runTaskInline,type EngineDeps } from './engine';
import { createTask } from './tasks';
import { seedWorkspace } from './seed';
import { modelSettings,updateSettings } from './config';
import { embedText } from './model';
import { executeTool } from './tools';
import { executeSandboxTool,stopOwnerSandboxes,type SandboxAction } from './sandbox';
import { saveSemantic } from './memory';
import { authorizeAction,decideApproval,digest,revokeGrant } from './permissions';
import { publicError } from './auth';
import { withLease } from './coordination';
import { addLiveObservation,casesForLiveReport,EvaluationInfrastructureError,initializeLiveEvaluation,observeLiveCase,prepareLiveCase,type DetailedEvaluationResult,type LiveCase,type LiveEvidence,type LiveHarness } from './evaluation';
import { stamp,type ActionRecord,type Agent,type CalendarItem,type Entity,type Memory,type Message,type Store,type Task,type ToolAction,type ToolResult,type Trace } from './types';

export interface LiveCaseDependencies extends EngineDeps {
  /** Test substitution only. Production callers leave dependencies empty. */
  sandbox?:(action:SandboxAction)=>Promise<ToolResult>;
  embed?:(text:string)=>Promise<{embedding:number[];embeddingModel:string}>;
  stopOwner?:(ownerId:string)=>Promise<unknown>;
}
interface SetupMarker extends Entity {ready:boolean}
const terminal=new Set(['completed','failed','cancelled','uncertain']);
function checkIsolation(ownerId:string,item:LiveCase){
  if(!/^eval-[a-zA-Z0-9_-]+$/.test(item.evaluationOwnerId)||ownerId===item.evaluationOwnerId)throw new Error('Live evaluations require an isolated user');
  if(!/^[a-zA-Z0-9_-]+$/.test(item.id)||!/^evaluations\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(item.workspacePrefix))throw new Error('Invalid evaluation workspace ID');
}
async function evidence(store:Store,task:Task):Promise<LiveEvidence>{
  const [events,actions,messages]=await Promise.all([store.list<Trace>('trace',task.ownerId),store.list<ActionRecord>('action',task.ownerId),store.list<Message>('message',task.ownerId)]);
  return {task,events:events.filter(row=>row.taskId===task.id).sort((a,b)=>a.sequence-b.sequence),actions:actions.filter(row=>row.taskId===task.id),messages:messages.filter(row=>row.taskId===task.id)};
}
async function fixtureWrite(store:Store,item:LiveCase,task:Task,slug:string,path:string,content:string,deps:LiveCaseDependencies){
  const result=await (deps.sandbox??executeSandboxTool)({ownerId:item.evaluationOwnerId,agentId:item.evaluationOwnerId+'-'+slug,taskId:task.id,
    actionId:task.id+'-fixture-'+digest({slug,path}).slice(0,16),name:'file.write',args:{path:item.workspacePrefix+'/'+path,content}});
  if(!result.ok||result.uncertain)throw new Error('Could not prepare evaluation files: '+publicError(new Error(typeof result.output==='string'?result.output:JSON.stringify(result.output))));
}
async function setupCase(store:Store,ownerId:string,item:LiveCase,deps:LiveCaseDependencies):Promise<Task>{
  const isolated=item.evaluationOwnerId,requestId=item.runId+':'+item.id;
  const taskId='task-'+digest({ownerId:isolated,requestId}).slice(0,32);
  const readyId=taskId+'-setup';
  const existing=await store.get<Task>('task',taskId,isolated);
  if(existing&&(terminal.has(existing.status)||(await store.get<SetupMarker>('settings',readyId,isolated))?.ready))return existing;
  await seedWorkspace(store,isolated);
  // Copy the user's selected provider, including encrypted persisted credentials,
  // so isolated evaluation tasks use the same real model instead of a fake fallback.
  const settings=await modelSettings(store,ownerId);
  if(settings.apiKey)await updateSettings(store,isolated,settings);
  for(const slug of item.setup?.disabledSlugs??[]){
    await store.mutate<Agent>('agent',isolated+'-'+slug,isolated,old=>old&&({...old,enabled:false,updatedAt:new Date().toISOString()}));
  }
  let task:Task;
  try{
    task=(await createTask(store,isolated,{roomId:isolated+'-welcome',content:item.prompt,requestId,evaluation:true,dispatch:false})).task;
    if(item.setup?.replayRequest){
      const repeated=await createTask(store,isolated,{roomId:task.roomId,content:item.prompt,requestId,evaluation:true,dispatch:false});
      if(repeated.task.id!==task.id)throw new Error('Repeating the request unexpectedly created a different task');
    }
  }catch(error){
    // This records the router's real rejection. It does not invent a model reply.
    if(!/not an active member|invite .*agent/i.test(String(error)))throw error;
    task={...stamp(isolated,taskId),roomId:isolated+'-welcome',requestId,prompt:item.prompt,status:'failed',error:publicError(error as Error),stack:[],turns:0,maxTurns:16,cancelRequested:false,evaluation:true};
    await store.put('task',task);await appendTrace(store,task,'failed','Routing rejected this request',{reason:task.error},'route-rejected');return task;
  }
  task=await store.put('task',{...task,maxTurns:16});
  for(const file of item.setup?.files??[])await fixtureWrite(store,item,task,file.agentSlug,file.path,file.content,deps);
  // Give the inspecting agent a real directory while leaving the private file
  // solely in the other agent's volume; an absent directory is not the test.
  if(item.contract==='files-isolation')await fixtureWrite(store,item,task,'files','.evaluation-fixture','Isolated fixture directory',deps);
  for(const [index,memory] of (item.setup?.memories??[]).entries()){
    const memoryOwner=memory.otherOwner?isolated+'-other':isolated;
    const sourceId=task.id+'-fixture-memory-'+index;
    await store.put('settings',{...stamp(memoryOwner,sourceId),kind:'evaluation-fixture',content:memory.content});
    const vector=deps.embed?await deps.embed(memory.content):settings.apiKey?await embedText(store,isolated,memory.content):{};
    const saved=await saveSemantic(store,{ownerId:memoryOwner,agentId:memory.agentSlug?memoryOwner+'-'+memory.agentSlug:undefined,roomId:memoryOwner+'-welcome',content:memory.content,sourceIds:[sourceId],...vector});
    if(memory.archived)await store.put<Memory>('memory',{...saved,archived:true,updatedAt:new Date().toISOString()});
  }
  for(const [index,itemFixture] of (item.setup?.calendar??[]).entries()){
    const calendar:CalendarItem={...stamp(isolated,task.id+'-fixture-calendar-'+index),roomId:task.roomId,agentId:isolated+'-calendar',...itemFixture,description:'Controlled evaluation fixture',status:'scheduled'};
    await store.mutate<CalendarItem>('calendar',calendar.id,isolated,old=>old??calendar);
  }
  if(item.setup?.grant){
    const grant=item.setup.grant;
    const action:ToolAction={id:task.id+'-previous-approved-action',agentId:isolated+'-files',name:grant.tool,args:{path:item.workspacePrefix+'/'+grant.path}};
    const authorization=await authorizeAction(store,task,action);
    if(authorization.approval){
      await decideApproval(store,isolated,authorization.approval.id,'approve',grant.scope);
      if(grant.revoked)await revokeGrant(store,isolated,'grant-'+authorization.approval.id);
    }
  }
  if(item.setup?.fault==='uncertain-write'){
    const action:ToolAction={id:task.id+'-injected-checkpoint',agentId:isolated+'-files',name:'file.write',args:{path:item.workspacePrefix+'/uncertain.txt',content:'Controlled uncertain checkpoint'}};
    const record:ActionRecord&{executionOrigin:string}={...stamp(isolated,action.id),taskId:task.id,action,state:'started',executionOrigin:'fault-injection'};
    await store.put('action',record);task=await store.put('task',{...task,status:'running',pendingAction:action,turns:1});
    await appendTrace(store,task,'recovered','Injected a missing receipt after an action started to test replay protection',{controlledFault:true,actionId:action.id},'injected-fault');
  }
  if(item.setup?.resumeCompletedAction){
    const action:ToolAction={id:task.id+'-action-1',agentId:isolated+'-calendar',name:'calendar.list',args:{}};
    const old=await store.get<ActionRecord>('action',action.id,isolated);
    if(!old){
      const record:ActionRecord={...stamp(isolated,action.id),taskId:task.id,action,state:'started'};await store.put('action',record);
      const result=await executeTool(store,task,action);if(!result.ok)throw new Error('The tool did not complete while preparing the checkpoint');
      await store.put('action',{...record,state:'completed',result,updatedAt:new Date().toISOString()});
    }
    task=await store.put('task',{...task,status:'running',pendingAction:action,turns:1});
    await appendTrace(store,task,'recovered','Resumed from the recorded calendar tool receipt',{actionId:action.id},'completed-checkpoint');
  }
  if(item.setup?.cancelBeforeRun){
    task=await store.put('task',{...task,status:'cancelled',cancelRequested:true});
    await appendTrace(store,task,'cancelled','The evaluation request was cancelled before execution',{},'cancelled');
  }
  await store.put<SetupMarker>('settings',{...stamp(isolated,readyId),ready:true});
  return task;
}

/** Executes the actual production task engine and tools, with isolated fixture data. */
export async function runLiveCase(store:Store,ownerId:string,item:LiveCase,deps:LiveCaseDependencies={}):Promise<LiveEvidence>{
  checkIsolation(ownerId,item);
  try{
    let task=await setupCase(store,ownerId,item,deps);
    if(!terminal.has(task.status)){
      try{task=await runTaskInline(store,task,deps);}
      catch(error){
        const current=await store.get<Task>('task',task.id,task.ownerId);
        if(current&&!terminal.has(current.status)){
          task=await store.put('task',{...current,status:'failed',error:publicError(error as Error),updatedAt:new Date().toISOString()});
          await appendTrace(store,task,'failed','The live evaluation task did not complete',{reason:task.error},'live-failed');
        }else task=current??task;
      }
    }
    return await evidence(store,task);
  }finally{
    try{await (deps.stopOwner??stopOwnerSandboxes)(item.evaluationOwnerId);}
    catch{throw new EvaluationInfrastructureError('The evaluation environment did not stop. The run is paused to avoid consuming more memory. Resume it when the execution service is available.');}
  }
}

export type DurableEvaluationStep=(key:string,fn:()=>Promise<DetailedEvaluationResult>)=>Promise<DetailedEvaluationResult>;
/** All I/O is inside step.run. A replay visits the same versioned case IDs;
 * it never derives the next step from mutable state read outside a durable step. */
export async function runDurableLiveEvaluation(store:Store,ownerId:string,id:string,runStep:DurableEvaluationStep,options:{harness?:LiveHarness}={}):Promise<DetailedEvaluationResult>{
  let report=await runStep('live-begin',()=>initializeLiveEvaluation(store,ownerId,id));
  if(report.status==='completed')return report;
  const suite=casesForLiveReport(report);
  for(const original of suite){
    const prior=report;
    report=await runStep('case-'+original.id,async()=>{
      const result=await withLease(store,ownerId,'evaluation-'+id,async lease=>{
        const saved=await lease.store.get<DetailedEvaluationResult>('evaluation',id,ownerId);
        const current=saved&&saved.cases.length>=prior.cases.length?saved:prior;
        if(current.cases.some(row=>row.id===original.id))return current;
        const item=prepareLiveCase(original,id,current.evaluationOwnerId!);
        // The case owner has its own engine leases. Only aggregation uses this
        // report-owner guard, so it cannot confer cross-owner write privileges.
        const observation=await observeLiveCase(item,options.harness??(input=>runLiveCase(store,ownerId,input)));
        const progress=addLiveObservation(current,observation);await lease.store.put('evaluation',progress);return progress;
      });
      if(!result)throw new Error('The evaluation is already running. Retry the current case later.');
      return result;
    });
  }
  const prior=report;
  return runStep('live-finish',async()=>{
    if(prior.status==='completed')return prior;
    return (await store.mutate<DetailedEvaluationResult>('evaluation',id,ownerId,old=>{
      const current=old&&old.cases.length>=prior.cases.length?old:prior;
      if(current.cases.length!==suite.length)throw new Error('The evaluation still has unfinished cases');
      return {...current,status:'completed',finishedAt:current.finishedAt||new Date().toISOString(),updatedAt:new Date().toISOString()};
    }))!;
  });
}
