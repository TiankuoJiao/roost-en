import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { createStore } from '../lib/store';
import { seedWorkspace } from '../lib/seed';
import { createTask } from '../lib/tasks';
import { advanceTask } from '../lib/engine';
import { authorizeAction,decideApproval } from '../lib/permissions';
import { prepareAction } from '../lib/tools';
import { queueSkillLearning,advanceSkillLearning,learningId,validateSkillInput,usableLearnedSkill } from '../lib/skill-learning';
import type { SkillLearning,SkillProposal,SkillReview,SkillSource } from '../lib/skill-contract';
import { stamp,type ActionRecord,type Memory,type Store,type Task } from '../lib/types';
let store:Store,task:Task;
const proposal:SkillProposal={reusable:true,reason:'Sum an array of numbers and reuse the operation with new inputs',name:'Sum numbers',description:'Calculate the sum of an array of numbers',inputDescription:'values is an array of finite numbers',outputDescription:'Return {sum:number}, or 0 as the sum of an empty array',parameters:[{name:'values',type:'array',description:'Values to sum',required:true}],script:'export function run(input){return {sum:input.values.reduce((a,b)=>a+b,0)}}',tests:[{name:'Original sample',inputJson:'{"values":[1,2]}',expectedJson:'{"sum":3}'},{name:'Empty array',inputJson:'{"values":[]}',expectedJson:'{"sum":0}'}]};
const review:SkillReview={accepted:true,reason:'Matches the source task and can be reused',tests:[{name:'New values',inputJson:'{"values":[8,13]}',expectedJson:'{"sum":21}'},{name:'Negative numbers',inputJson:'{"values":[-8,3]}',expectedJson:'{"sum":-5}'}]};
function deps(overrides:Record<string,unknown>={}){return {propose:vi.fn(async(_source:SkillSource)=>structuredClone(proposal)),review:vi.fn(async(_source:SkillSource,_contract:Omit<SkillProposal,'script'|'tests'>)=>structuredClone(review)),execute:vi.fn(async(_script:string,input:Record<string,unknown>)=>({ok:true,output:{sum:(input.values as number[]).reduce((a,b)=>a+b,0)}})),...overrides};}
async function finish(d=deps()){
  for(let n=0;n<15;n++){const job=await advanceSkillLearning(store,task.ownerId,learningId(task.id),d);if(job&&['published','skipped','rejected','failed'].includes(job.state))return job;}
  throw new Error('Skill learning has not finished');
}
beforeEach(async()=>{
  store=await createStore({dataDir:'memory://'});await seedWorkspace(store,'learn-test');
  task=(await createTask(store,'learn-test',{roomId:'learn-test-welcome',content:'@Files Add [1,2] and save the result',requestId:'skill-source',dispatch:false})).task;
  task={...task,status:'completed',result:'Calculated 3 and saved it',completedAt:new Date().toISOString()};await store.put('task',task);
  const action:ActionRecord={...stamp(task.ownerId,'source-write'),taskId:task.id,action:{id:'source-write',agentId:'learn-test-files',name:'file.write',args:{path:'sum.json',content:'{"sum":3}'}},state:'completed',result:{ok:true,output:{path:'sum.json',written:true}}};await store.put('action',action);
});
afterEach(async()=>store.close());
it('a new completed task queues exactly one persisted learning event across duplicate notifications',async()=>{
  await queueSkillLearning(store,task);await queueSkillLearning(store,task);
  expect(await store.list('skill_learning',task.ownerId)).toHaveLength(1);
  expect((await store.list<any>('outbox',task.ownerId)).filter(e=>e.name==='roost/skill.learn')).toHaveLength(1);
});
it('recovers an accepted event with no synced consumer using a bounded new identity',async()=>{
  const job=(await queueSkillLearning(store,task))!;
  await store.put('skill_learning',{...job,updatedAt:new Date(Date.now()-120000).toISOString()});
  const event=(await store.list<any>('outbox',task.ownerId)).find(e=>e.name==='roost/skill.learn');await store.put('outbox',{...event,state:'sent'});
  await queueSkillLearning(store,task);await queueSkillLearning(store,task);
  const events=(await store.list<any>('outbox',task.ownerId)).filter(e=>e.name==='roost/skill.learn');expect(events).toHaveLength(2);expect(events.filter(e=>e.state==='pending')).toHaveLength(1);
});
it('source eligibility excludes evaluation, historical, failed, cancelled and uncertain tasks',async()=>{
  for(const value of [{...task,evaluation:true},{...task,learnSkills:undefined},...['failed','cancelled','uncertain','running'].map(status=>({...task,status}))])expect(await queueSkillLearning(store,value as Task)).toBeNull();
  expect(await store.list('skill_learning',task.ownerId)).toEqual([]);
});
it('publishes only after independent unseen inputs and a repeat execute, and does not republish on retry',async()=>{
  const d=deps();await queueSkillLearning(store,task);const job=await finish(d);
  expect(job.state).toBe('published');expect(job.checks).toHaveLength(5);expect(job.checks.every(c=>c.passed)).toBe(true);
  expect(d.review.mock.calls[0][1]).not.toHaveProperty('script');expect(d.review.mock.calls[0][1]).not.toHaveProperty('tests');
  const skill=await store.get<Memory>('memory',job.skillId!,task.ownerId);expect(skill?.skill).toMatchObject({approved:true,runtime:'isolated-json-v1',learned:{sourceTaskIds:[task.id],testCount:5}});
  expect(await usableLearnedSkill(store,skill!)).toBe(true);
  await advanceSkillLearning(store,task.ownerId,job.id,d);expect(d.execute).toHaveBeenCalledTimes(5);expect((await store.list<Memory>('memory',task.ownerId)).filter(m=>m.skill)).toHaveLength(1);
});
it('rejects a hardcoded answer that passes its examples but fails an unseen input',async()=>{
  const d=deps({execute:vi.fn(async(_s:string,input:Record<string,unknown>)=>({ok:true,output:{sum:(input.values as number[]).length===0?0:3}}))});
  await queueSkillLearning(store,task);const job=await finish(d);expect(job.state).toBe('rejected');expect(job.checks.some(c=>c.kind==='heldout'&&!c.passed)).toBe(true);
  expect((await store.list<Memory>('memory',task.ownerId)).filter(m=>m.skill)).toEqual([]);
});
it('independent review rejection never executes or publishes generated code',async()=>{
  const d=deps({review:vi.fn(async()=>({...review,accepted:false,reason:'The source task does not support this algorithm'}))});await queueSkillLearning(store,task);expect((await finish(d)).state).toBe('rejected');expect(d.execute).not.toHaveBeenCalled();
});
it('refuses repeated training inputs masquerading as held-out validation',async()=>{
  const d=deps({review:vi.fn(async()=>({...review,tests:proposal.tests}))});await queueSkillLearning(store,task);expect((await finish(d)).state).toBe('rejected');expect(d.execute).not.toHaveBeenCalled();
});
it('records timeout as rejection and preserves the original successful task',async()=>{
  await queueSkillLearning(store,task);const job=await finish(deps({execute:vi.fn(async()=>({ok:false,output:null,error:'Execution timed out'}))}));expect(job.state).toBe('rejected');expect((await store.get<Task>('task',task.id,task.ownerId))?.status).toBe('completed');
});
it('chat-only work is visibly skipped without a model call',async()=>{
  await store.remove('action','source-write',task.ownerId);const d=deps();await queueSkillLearning(store,task);const job=await finish(d);expect(job.state).toBe('skipped');expect(job.reason).toBeTruthy();expect(d.propose).not.toHaveBeenCalled();
});
it('cannot read another owner learning record or source task',async()=>{
  await queueSkillLearning(store,task);await expect(advanceSkillLearning(store,'other',learningId(task.id),deps())).rejects.toThrow();expect(await store.list('memory','other')).toEqual([]);
});
it('validates input type, missing and unexpected arguments before running',()=>{
  expect(()=>validateSkillInput(proposal.parameters,{values:[2,3]})).not.toThrow();
  for(const input of [{},{values:'bad'},{values:[],secret:'x'},null,[]])expect(()=>validateSkillInput(proposal.parameters,input)).toThrow();
});
it('a published skill still requires input-bound approval and altered code fails the validated version check',async()=>{
  await queueSkillLearning(store,task);const job=await finish();
  const base={id:'reuse-1',name:'skill.run',agentId:'learn-test-files',args:{skillId:job.skillId,input:{values:[100,200]}}};
  const action=await prepareAction(store,task,base);expect(action.args.input).toEqual({values:[100,200]});
  const first=await authorizeAction(store,task,action);expect(first.allowed).toBe(false);await decideApproval(store,task.ownerId,first.approval!.id,'approve','permanent');expect((await authorizeAction(store,task,action)).allowed).toBe(true);
  const changed=await prepareAction(store,task,{...base,id:'reuse-2',args:{...base.args,input:{values:[20,30]}}});expect((await authorizeAction(store,task,changed)).allowed).toBe(false);
  const skill=(await store.get<Memory>('memory',job.skillId!,task.ownerId))!;await store.put('memory',{...skill,skill:{...skill.skill!,script:'export function run(){return 999}'}});
  expect(await usableLearnedSkill(store,(await store.get<Memory>('memory',skill.id,task.ownerId))!)).toBe(false);await expect(prepareAction(store,task,base)).rejects.toThrow();
});
it('engine completion creates a learning job without delaying for a model learning call',async()=>{
  await store.put('task',{...task,status:'running'});
  await advanceTask(store,task.ownerId,task.id,{decide:async()=>({kind:'reply',message:'Completed',toolName:null,argsJson:null,targetAgentId:null,deliverable:null,wakeAt:null})});
  expect((await store.get<SkillLearning>('skill_learning',learningId(task.id),task.ownerId))?.state).toBe('queued');
});
it('restart after persisting a rejected review still rejects without running code',async()=>{
  await queueSkillLearning(store,task);await advanceSkillLearning(store,task.ownerId,learningId(task.id),deps());
  const job=(await store.get<SkillLearning>('skill_learning',learningId(task.id),task.ownerId))!;
  await store.put('skill_learning',{...job,review:{...review,accepted:false,reason:'Independent review declined'}});
  const d=deps();expect((await finish(d)).state).toBe('rejected');expect(d.execute).not.toHaveBeenCalled();
});
it('changed persisted test expectations cannot reuse old passing receipts',async()=>{
  await queueSkillLearning(store,task);const d=deps();await advanceSkillLearning(store,task.ownerId,learningId(task.id),d);await advanceSkillLearning(store,task.ownerId,learningId(task.id),d);
  const job=(await store.get<SkillLearning>('skill_learning',learningId(task.id),task.ownerId))!;expect(job.checks).toHaveLength(1);
  job.proposal!.tests[0].expectedJson='{"sum":999}';await store.put('skill_learning',job);
  expect((await finish(d)).state).toBe('rejected');expect((await store.list<Memory>('memory',task.ownerId)).filter(m=>m.skill)).toHaveLength(0);
});
it('a new full validation repairs a prior interrupted publication without reviving revoked skills',async()=>{
  await queueSkillLearning(store,task);const first=await finish();const skill=(await store.get<Memory>('memory',first.skillId!,task.ownerId))!;
  await store.put('skill_learning',{...first,state:'failed'});expect(await usableLearnedSkill(store,skill)).toBe(false);
  const secondTask={...task,id:'second-source',requestId:'second-source'};await store.put('task',secondTask);
  const action=(await store.get<ActionRecord>('action','source-write',task.ownerId))!;await store.put('action',{...action,id:'second-write',taskId:secondTask.id,action:{...action.action,id:'second-write'}});
  task=secondTask;await queueSkillLearning(store,task);const second=await finish();expect(second.state).toBe('published');expect(second.skillId).toBe(first.skillId);expect(await usableLearnedSkill(store,(await store.get<Memory>('memory',second.skillId!,task.ownerId))!)).toBe(true);
});
it('reusing a skill and saving its result does not recursively learn another copy',async()=>{
  await store.put('action',{...stamp(task.ownerId,'source-reuse'),taskId:task.id,action:{id:'source-reuse',agentId:'learn-test-files',name:'skill.run',args:{skillId:'existing'}},state:'completed',result:{ok:true,output:{sum:3}}} as ActionRecord);
  const d=deps();await queueSkillLearning(store,task);expect((await finish(d)).state).toBe('skipped');expect(d.propose).not.toHaveBeenCalled();
});
