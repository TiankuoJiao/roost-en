import { inngest } from './inngest';
import { advanceTask } from './engine';
import { getStore } from './store';
import { deliverReminder,failTask } from './background';
import { consolidateMemories } from './memory';
import { extractSemantic } from './model';
import { OWNER,modelSettings } from './config';
import { runContractEvaluation } from './evaluation';
import { type EvaluationJob } from './tasks';
import { publicError } from './auth';
import { advanceSkillLearning,failSkillLearning } from './skill-learning';

export const taskRunner=inngest.createFunction({
  id:'task-runner',triggers:{event:'roost/task.requested'},retries:3,
  concurrency:[{limit:4},{limit:1,key:'event.data.ownerId + ":" + event.data.taskId'}],
  cancelOn:[{event:'roost/task.cancelled',if:'async.data.ownerId == event.data.ownerId && async.data.taskId == event.data.taskId'}],
  onFailure:async({event})=>{const data=event.data.event.data;await failTask(data.ownerId,data.taskId,new Error(event.data.error.message));},
},async({event,step})=>{
  const {ownerId,taskId}=event.data as {ownerId:string;taskId:string};
  for(let index=0;index<220;index++){
    const progress=await step.run('advance-'+index,async()=>advanceTask(await getStore(),ownerId,taskId));
    if(progress.busy){await step.sleep('lease-'+index,'2s');continue;}
    if(progress.status==='waiting_time'&&progress.wakeAt){await step.sleepUntil('wake-'+index,progress.wakeAt);continue;}
    // Approval is a durable pause. The approval endpoint publishes a fresh,
    // uniquely identified resume event; no browser or request remains open.
    if(progress.status!=='running'&&progress.status!=='queued')return progress;
  }
  await step.run('limit',()=>failTask(ownerId,taskId,new Error('The workflow reached its step limit. Task progress was saved.')));
  return {status:'failed'};
});

export const calendarReminder=inngest.createFunction({id:'calendar-reminder',triggers:{event:'roost/calendar.due'},retries:4},async({event,step})=>
  step.run('deliver',async()=>deliverReminder(await getStore(),event.data.ownerId,event.data.id)));

export const nightlyMemory=inngest.createFunction({id:'nightly-memory',triggers:[{cron:'0 3 * * *'},{event:'roost/memory.consolidate'}],concurrency:1,retries:2},async({step})=>{
  return step.run('consolidate',async()=>{const store=await getStore(),settings=await modelSettings(store,OWNER);
    return consolidateMemories(store,OWNER,new Date(),settings.apiKey?{extractSemantic:episodes=>extractSemantic(store,OWNER,episodes)}:{});
  });
});

export const evaluationRunner=inngest.createFunction({id:'evaluation-runner',triggers:{event:'roost/evaluation.requested'},concurrency:1,retries:2,
  onFailure:async({event})=>{const {ownerId,id}=event.data.event.data;await (await getStore()).mutate<EvaluationJob>('settings',id,ownerId,old=>old&&({...old,status:'failed',error:publicError(new Error(event.data.error.message)),updatedAt:new Date().toISOString()}));},
},async({event,step})=>{
  const {ownerId,id,mode}=event.data;
  await step.run('start',async()=>{await (await getStore()).mutate<EvaluationJob>('settings',id,ownerId,old=>old&&({...old,status:'running',updatedAt:new Date().toISOString()}));});
  if(mode==='contract')await step.run('contract',async()=>runContractEvaluation(await getStore(),ownerId,{id}));
  else {
    const {runDurableLiveEvaluation}=await import('./live-evaluation');
    await runDurableLiveEvaluation(await getStore(),ownerId,id,(key,fn)=>step.run(key,fn));
  }
  await step.run('finish',async()=>{await (await getStore()).mutate<EvaluationJob>('settings',id,ownerId,old=>old&&({...old,status:'completed',updatedAt:new Date().toISOString()}));});
  return {id,status:'completed'};
});
export const skillLearningRunner=inngest.createFunction({id:'skill-learning',triggers:{event:'roost/skill.learn'},concurrency:1,retries:2,
  onFailure:async({event})=>{const {ownerId,id}=event.data.event.data;await failSkillLearning(await getStore(),ownerId,id);},
},async({event,step})=>{
  // A crashed processor's lease may take 180 seconds to expire. Leave room for
  // those durable 5-second waits and the complete validation suite afterwards.
  for(let index=0;index<80;index++){
    const job=await step.run('learning-'+index,async()=>advanceSkillLearning(await getStore(),event.data.ownerId,event.data.id));
    if(!job){await step.sleep('lease-'+index,'5s');continue;}
    if(['published','skipped','rejected','failed'].includes(job.state))return {id:job.id,state:job.state,skillId:job.skillId};
  }
  await step.run('limit',async()=>failSkillLearning(await getStore(),event.data.ownerId,event.data.id));
  return {state:'failed'};
});
export const functions=[taskRunner,calendarReminder,nightlyMemory,evaluationRunner,skillLearningRunner];
