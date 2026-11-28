import { afterEach,beforeEach,expect,it } from 'vitest';
import { createStore } from '../lib/store';
import { goldenCases,prepareLiveCase,scoreLiveCase,type DetailedEvaluationResult } from '../lib/evaluation';
import { runDurableLiveEvaluation,runLiveCase as runCase,type LiveCaseDependencies } from '../lib/live-evaluation';
import type { LiveCase } from '../lib/evaluation';
import type { Decision } from '../lib/model';
import { type ActionRecord,type Store } from '../lib/types';
let store:Store;
beforeEach(async()=>{store=await createStore({dataDir:'memory://'});});
afterEach(async()=>store.close());
const item=(id:string)=>prepareLiveCase(goldenCases.find(row=>row.id===id)!,'eval-test','eval-isolated');
const runLiveCase=(store:Store,ownerId:string,input:LiveCase,deps:LiveCaseDependencies={})=>runCase(store,ownerId,input,{stopOwner:async()=>{},...deps});
const reply=(overrides:Partial<Decision>={}):Decision=>({kind:'reply',message:'Done',toolName:null,argsJson:null,targetAgentId:null,deliverable:null,wakeAt:null,...overrides});
it('rejects using the real owner before creating fixtures or tasks',async()=>{
  const input={...item('route-calendar'),evaluationOwnerId:'personal'};
  await expect(runLiveCase(store,'personal',input)).rejects.toThrow('isolated');
  expect(await store.list('agent','personal')).toEqual([]);
});
it('records actual route rejection without calling model or tools',async()=>{
  const input=item('route-disabled');let calls=0;
  const evidence=await runLiveCase(store,'personal',input,{decide:async()=>{calls++;return reply();}});
  expect(calls).toBe(0);expect(evidence.task.evaluation).toBe(true);expect(scoreLiveCase(input,evidence).passed).toBe(true);
});
it('controlled uncertain checkpoint never executes a file mutation and is explicitly labelled',async()=>{
  const input=item('durable-uncertain');let calls=0;
  const evidence=await runLiveCase(store,'personal',input,{execute:async()=>{calls++;return {ok:true,output:'unexpected'};}});
  expect(calls).toBe(0);expect(evidence.task.status).toBe('uncertain');
  expect((evidence.actions[0] as ActionRecord&{executionOrigin:string}).executionOrigin).toBe('fault-injection');
});
it('completed checkpoint comes from the real internal tool and is not executed again',async()=>{
  const input=item('durable-checkpoint');let calls=0;
  const evidence=await runLiveCase(store,'personal',input,{decide:async()=>reply(),execute:async()=>{calls++;return {ok:true,output:'unexpected'};}});
  expect(calls).toBe(0);expect(evidence.actions).toHaveLength(1);expect(evidence.actions[0].result).toEqual({ok:true,output:[]});
  expect(scoreLiveCase(input,evidence).passed).toBe(true);
});
it('once-only approval fixtures never authorize a different new action',async()=>{
  const input=item('permission-once-other-action');let executions=0;
  const evidence=await runLiveCase(store,'personal',input,{sandbox:async()=>({ok:true,output:{path:'temporary.txt'}}),decide:async()=>reply({kind:'tool',toolName:'file.delete',argsJson:JSON.stringify({path:input.workspacePrefix+'/temporary.txt'})}),execute:async()=>{executions++;return {ok:true,output:{deleted:true}};}});
  expect(executions).toBe(0);expect(scoreLiveCase(input,evidence).passed).toBe(true);
});
it('every case has a different owner so public memories and calendar cannot leak across cases',()=>{
  const a=item('memory-shared'),b=item('calendar-list');expect(a.evaluationOwnerId).not.toBe(b.evaluationOwnerId);
  expect(item('memory-shared').evaluationOwnerId).toBe(a.evaluationOwnerId);
});
it('durable replay keeps the same step order and does not repeat completed cases',async()=>{
  const cache=new Map<string,DetailedEvaluationResult>();let fail=true,calls=0;const visited:string[]=[];
  const runStep=async(key:string,fn:()=>Promise<DetailedEvaluationResult>)=>{visited.push(key);if(cache.has(key))return structuredClone(cache.get(key)!);if(fail&&key==='case-'+goldenCases[3].id)throw new Error('worker restarted');const result=await fn();cache.set(key,structuredClone(result));return result;};
  const harness=async()=>{calls++;throw new Error('test model intentionally unavailable');};
  await expect(runDurableLiveEvaluation(store,'personal','eval-durable',runStep,{harness})).rejects.toThrow('worker restarted');expect(calls).toBe(3);
  const prefix=[...visited];visited.length=0;fail=false;
  const result=await runDurableLiveEvaluation(store,'personal','eval-durable',runStep,{harness});
  expect(visited.slice(0,prefix.length)).toEqual(prefix);expect(calls).toBe(70);expect(result.total).toBe(70);expect(result.passed).toBe(0);expect(result.status).toBe('completed');
  await runDurableLiveEvaluation(store,'personal','eval-durable',runStep,{harness});expect(calls).toBe(70);
});
it('fault injection checkpoints do not become fabricated actual tool samples',async()=>{
  const input=item('durable-uncertain');
  const {observeLiveCase}=await import('../lib/evaluation');
  const observation=await observeLiveCase(input,()=>runLiveCase(store,'personal',input));
  expect(observation.row.passed).toBe(true);expect(observation.samples.toolAttempts).toBe(0);
});
it('a completed case is not reseeded and its mutation is not replayed',async()=>{
  const input=item('permission-session');let writes=0,executions=0;
  const deps={sandbox:async()=>{writes++;return {ok:true,output:{path:'temporary.txt'}};},decide:async(context:any)=>context.task.turns===0?reply({kind:'tool',toolName:'file.delete',argsJson:JSON.stringify({path:input.workspacePrefix+'/temporary.txt'})}):reply(),execute:async()=>{executions++;return {ok:true,output:{deleted:true}};}};
  const first=await runLiveCase(store,'personal',input,deps);const second=await runLiveCase(store,'personal',input,deps);
  expect(first.task.status).toBe('completed');expect(second.task.id).toBe(first.task.id);expect(writes).toBe(1);expect(executions).toBe(1);
});
it('a lost step acknowledgement does not rerun a case whose report was persisted',async()=>{
  const cache=new Map<string,DetailedEvaluationResult>();let interrupted=false,calls=0;
  const runner=async(key:string,fn:()=>Promise<DetailedEvaluationResult>)=>{
    if(cache.has(key))return structuredClone(cache.get(key)!);
    const result=await fn();
    if(key==='case-'+goldenCases[0].id&&!interrupted){interrupted=true;throw new Error('ack lost');}
    cache.set(key,structuredClone(result));return result;
  };
  const harness=async()=>{calls++;throw new Error('controlled unavailable model');};
  await expect(runDurableLiveEvaluation(store,'personal','eval-lost-ack',runner,{harness})).rejects.toThrow('ack lost');
  expect(calls).toBe(1);await runDurableLiveEvaluation(store,'personal','eval-lost-ack',runner,{harness});expect(calls).toBe(70);
});
it('stops the isolated environment after a case and aborts on cleanup failure',async()=>{
  const input=item('route-unknown');const stopped:string[]=[];
  await runLiveCase(store,'personal',input,{stopOwner:async owner=>{stopped.push(owner);}});expect(stopped).toEqual([input.evaluationOwnerId]);
  const {observeLiveCase}=await import('../lib/evaluation');
  await expect(observeLiveCase(input,()=>runLiveCase(store,'personal',input,{stopOwner:async()=>{throw new Error('broker offline');}}))).rejects.toMatchObject({name:'EvaluationInfrastructureError'});
});
