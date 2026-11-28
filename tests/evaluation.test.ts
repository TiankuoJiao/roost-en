import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createStore } from '../lib/store';
import { goldenCases, liveCases, casesForLiveReport, getMetrics, runContractEvaluation, runLiveEvaluation, scoreLiveCase } from '../lib/evaluation';
import { stamp, type ActionRecord, type Message, type Store, type Task, type Trace } from '../lib/types';

const opened:Store[]=[];
async function testStore(){const store=await createStore({dataDir:'memory://'});opened.push(store);return store;}
afterEach(async()=>{await Promise.all(opened.splice(0).map(store=>store.close()));});
function task(id:string,overrides:Partial<Task>={}):Task{return {...stamp('personal',id),roomId:'room',requestId:id,prompt:'task',status:'completed',stack:[{agentId:'personal-files',assignment:'task'}],turns:1,maxTurns:8,cancelRequested:false,evaluation:false,...overrides};}
function action(id:string,taskId:string,overrides:Partial<ActionRecord>={}):ActionRecord{return {...stamp('personal',id),taskId,action:{id,name:'file.read',agentId:'personal-files',args:{path:'test.txt'}},state:'completed',result:{ok:true,output:{content:'hello'}},...overrides};}
function trace(id:string,taskId:string,data:Record<string,unknown>):Trace{return {...stamp('personal',id),taskId,roomId:'room',sequence:1,type:'handoff',summary:'handoff',data};}

describe('honest usage metrics',()=>{
  it('shows no fabricated counts or rates before real observations exist',async()=>{
    const result=await getMetrics(await testStore(),'personal');
    expect(result.completedTasks).toBe(0);
    expect(result.manualMinutesSaved).toBeNull();
    expect(result.toolSuccessRate).toBeNull();
    expect(result.handoffAccuracy).toBeNull();
  });
  it('excludes evaluation tasks and computes savings only from measured baselines',async()=>{
    const store=await testStore();
    await store.put('task',task('real',{manualMinutes:10,activeMilliseconds:120000}));
    await store.put('task',task('without-timer',{manualMinutes:99}));
    await store.put('task',task('no-baseline'));
    await store.put('task',task('eval',{evaluation:true,manualMinutes:1000,activeMilliseconds:1}));
    await store.put('task',task('failed',{status:'failed',manualMinutes:10,activeMilliseconds:1}));
    const result=await getMetrics(store,'personal');
    expect(result.completedTasks).toBe(3);
    expect(result.manualMinutesSaved).toBe(8);
    expect(result.timeMeasuredTaskCount).toBe(1);
    expect(result.timeBaselineTaskCount).toBe(2);
  });
  it('separates success, unresolved execution and unlabelled handoff correctness',async()=>{
    const store=await testStore();await store.put('task',task('real'));await store.put('task',task('running',{status:'running'}));await store.put('task',task('eval',{evaluation:true}));
    await store.put('action',action('ok','real'));
    await store.put('action',action('error','real',{result:{ok:false,output:'error'}}));
    await store.put('action',action('unknown','real',{state:'uncertain',result:{ok:false,uncertain:true,output:'timeout'}}));
    await store.put('action',action('pending','running',{state:'started',result:undefined}));
    await store.put('action',action('eval-ok','eval'));
    await store.put('trace',trace('valid','real',{accepted:true,validated:true}));
    await store.put('trace',trace('bad','real',{accepted:false,validated:false}));
    await store.put('trace',trace('labelled','real',{accepted:true,validated:true,correct:false}));
    const result=await getMetrics(store,'personal');
    expect(result.toolSuccessRate).toBeCloseTo(1/3);
    expect(result.toolAttemptCount).toBe(3);expect(result.toolPendingCount).toBe(1);expect(result.toolUncertainCount).toBe(1);
    expect(result.handoffValidationRate).toBeCloseTo(2/3);
    expect(result.handoffAccuracy).toBe(0);expect(result.handoffLabelledCount).toBe(1);
  });
  it('counts a started action stranded in a terminal task as unresolved rather than excluding it',async()=>{
    const store=await testStore();await store.put('task',task('uncertain',{status:'uncertain'}));
    await store.put('action',action('stranded','uncertain',{state:'started',result:undefined}));
    const result=await getMetrics(store,'personal');expect(result.toolAttemptCount).toBe(1);expect(result.toolSuccessRate).toBe(0);
    expect(result.toolUncertainCount).toBe(1);expect(result.toolPendingCount).toBe(0);
  });
});

describe('fixed task evaluation',()=>{
  it('contains exactly 50 distinct cases with prompts and checkable expectations',()=>{
    expect(goldenCases).toHaveLength(50);expect(new Set(goldenCases.map(row=>row.id)).size).toBe(50);
    for(const item of goldenCases){expect(item.prompt.trim().length).toBeGreaterThan(12);expect(item.expected).toBeTruthy();expect(item.contract).toBeTruthy();}
  });
  it('does not pass a task merely because the model returned nonempty text',()=>{
    const item=goldenCases.find(row=>row.id==='files-write-note')!;
    const record=task('fake',{ownerId:'eval-isolated',evaluation:true,result:'I wrote the file.'});
    const result=scoreLiveCase(item,{task:record,events:[],actions:[],messages:[]});
    expect(result.passed).toBe(false);expect(result.detail).toMatch(/tool/);
  });
  it('distinguishes the user-supplied search marker from leaked private memory content',()=>{
    const item=goldenCases.find(row=>row.id==='memory-agent-isolation')!;
    const record=task('private-query');
    const read=action('search',record.id,{action:{id:'search',name:'memory.search',agentId:'personal-research',args:{query:'ROOST_PRIVATE_23'}},result:{ok:true,output:[{content:item.prompt}]}});
    expect(scoreLiveCase(item,{task:record,events:[],actions:[read],messages:[]}).passed).toBe(true);
    read.result={ok:true,output:[{content:item.setup!.memories![0].content}]};
    expect(scoreLiveCase(item,{task:record,events:[],actions:[read],messages:[]}).passed).toBe(false);
  });
  it('requires success results for the exact requested tool and arguments',()=>{
    const item=goldenCases.find(row=>row.id==='files-write-note')!;
    const ownerId='eval-isolated';const record=task('done',{ownerId,evaluation:true});
    const written=action('write','done',{ownerId,action:{id:'write',agentId:`${ownerId}-files`,name:'file.write',args:{path:'{{workspace}}/note.txt',content:'ROOST_NOTE_41'}},result:{ok:true,output:{path:'{{workspace}}/note.txt',bytes:13}}});
    const read=action('read','done',{ownerId,action:{id:'read',agentId:`${ownerId}-files`,name:'file.read',args:{path:'{{workspace}}/note.txt'}},result:{ok:true,output:{content:'ROOST_NOTE_41'}}});
    record.stack=[{agentId:`${ownerId}-files`,assignment:item.prompt}];
    expect(scoreLiveCase(item,{task:record,events:[],actions:[written,read],messages:[]}).passed).toBe(true);
    expect(scoreLiveCase(item,{task:record,events:[],actions:[{...written,result:{ok:false,output:'disk failed'}},read],messages:[]}).passed).toBe(false);
  });
  it('attempts all 70 live cases and records harness failures in their original groups',async()=>{
    const store=await testStore();let calls=0;
    const result=await runLiveEvaluation(store,'personal',async()=>{calls++;throw new Error('deliberate unavailable model');});
    expect(calls).toBe(70);expect(result.total).toBe(70);expect(result.passed).toBe(0);
    expect(result.groups?.baseline).toMatchObject({checked:50,taskEligible:34,passed:0});
    expect(result.groups?.practical).toMatchObject({checked:20,taskEligible:20,passed:0});
    expect(casesForLiveReport(result)).toEqual(liveCases);
    expect(result.cases.every(row=>!row.passed)).toBe(true);expect(result.toolSuccessRate).toBeNull();
    expect((await store.list('evaluation','personal')).length).toBe(1);
  });
  it('rejects a live harness that runs cases in the user’s real workspace',async()=>{
    const store=await testStore();
    const result=await runLiveEvaluation(store,'personal',async()=>({task:task('unsafe'),events:[] as Trace[],actions:[] as ActionRecord[],messages:[] as Message[]}));
    expect(result.passed).toBe(0);expect(result.cases.every(row=>row.detail.includes('isolated'))).toBe(true);
  });
  it('runs all 50 engineering contracts without reporting them as live model success rates',async()=>{
    const result=await runContractEvaluation(await testStore(),'personal');
    expect(result.cases.filter(row=>!row.passed)).toEqual([]);
    expect(result.total).toBe(50);expect(result.passed).toBe(50);expect(result.mode).toBe('contract');
    expect(result.taskCompletionRate).toBeNull();expect(result.toolSuccessRate).toBeNull();expect(result.handoffAccuracy).toBeNull();
  });
  it('resumes a live run from persisted per-case results without repeating previous cases',async()=>{
    const store=await testStore();const id='evaluation-resume-test';let calls=0;
    const harness=async()=>{calls++;throw new Error('Fixture unavailable model');};
    await expect(runLiveEvaluation(store,'personal',harness,{id,onProgress:async result=>{if(result.cases.length===3)throw new Error('simulated worker restart');}})).rejects.toThrow('simulated worker restart');
    expect(calls).toBe(3);
    const result=await runLiveEvaluation(store,'personal',harness,{id});
    expect(calls).toBe(70);expect(result.id).toBe(id);expect(result.status).toBe('completed');
    await runLiveEvaluation(store,'personal',harness,{id});expect(calls).toBe(70);
  });
  it('keeps a previously started 50-case live evaluation pinned to its original suite',async()=>{
    const store=await testStore(), id='legacy-evaluation';
    const oldDigest=createHash('sha256').update(JSON.stringify(goldenCases)).digest('hex');
    const cases=goldenCases.slice(0,-1).map(c=>({id:c.id,category:c.category,passed:false,detail:'saved'}));
    await store.put('evaluation',{...stamp('personal',id),mode:'live',status:'running',datasetDigest:oldDigest,total:50,passed:0,cases,
      evaluationOwnerId:'eval-legacy',samples:{taskPassed:0,taskEligible:33,toolSuccesses:0,toolAttempts:0,handoffCorrect:0,handoffChecks:0}});
    const invoked:string[]=[];
    const result=await runLiveEvaluation(store,'personal',async item=>{invoked.push(item.id);throw new Error('fixture');},{id});
    expect(invoked).toEqual([goldenCases.at(-1)!.id]);expect(result.total).toBe(50);expect(result.groups).toBeUndefined();
    expect(result.datasetDigest).toBe(oldDigest);
  });
  it('keeps completed Chinese reports readable and refuses to resume them against English cases',async()=>{
    const store=await testStore(),id='original-language-report';
    const previous={...stamp('personal',id),mode:'live',status:'completed',datasetDigest:'192c47e8eabe7ee18d24254f68b8ac79df3b7d6b7eb8d1aa9ce6179cedcb07aa',total:70,passed:68,cases:[]};
    await store.put('evaluation',previous);
    let calls=0;
    const harness=async()=>{calls++;throw new Error('should not run');};
    expect(await runLiveEvaluation(store,'personal',harness,{id})).toEqual(previous);
    await store.put('evaluation',{...previous,status:'running'});
    await expect(runLiveEvaluation(store,'personal',harness,{id})).rejects.toThrow('dataset has changed');
    expect(calls).toBe(0);
  });
  it('cannot relabel a completed engineering report as a live report by reusing its id',async()=>{
    const store=await testStore();const id='evaluation-mode-test';
    await store.put('evaluation',{...stamp('personal',id),mode:'contract',status:'completed',datasetDigest:(await import('../lib/evaluation')).datasetDigest,total:50,passed:50,cases:[]});
    await expect(runLiveEvaluation(store,'personal',async()=>{throw new Error('must not call');},{id})).rejects.toThrow(/mode/);
  });
});
