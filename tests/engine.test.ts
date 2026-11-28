import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { createStore } from '../lib/store';
import { advanceTask } from '../lib/engine';
import { leaseIdentity } from '../lib/coordination';
import { seedWorkspace } from '../lib/seed';
import { decideApproval } from '../lib/permissions';
import { stamp, type ActionRecord, type Agent, type Entity, type Memory, type Message, type Room, type Store, type Task } from '../lib/types';
import type { Decision } from '../lib/model';
let store:Store;
const response=(overrides:Partial<Decision>):Decision=>({kind:'reply',message:'Completed',toolName:null,argsJson:null,targetAgentId:null,deliverable:null,wakeAt:null,...overrides});
let task:Task;
beforeEach(async()=>{store=await createStore({dataDir:'memory://'});await seedWorkspace(store,'u');task={...stamp('u','t'),roomId:'u-welcome',requestId:'q',prompt:'Organise the material',status:'queued',stack:[{agentId:'u-files',assignment:'Organise the material'}],turns:0,maxTurns:12,cancelRequested:false,evaluation:true};await store.put('task',task);});
afterEach(async()=>store.close());
describe('Durable task execution',()=>{
  it('records failure if a proposed completion is unverified and no safe check remains',async()=>{
    const progress=await advanceTask(store,'u','t',{decide:async()=>({...response({message:'Cannot confirm completion: no read receipt'}),completionRejected:'no read receipt'})});
    expect(progress.status).toBe('failed');
    const saved=await store.get<Task>('task','t','u');
    expect(saved?.error).toContain('no read receipt');
    expect((await store.list<any>('trace','u')).some(event=>event.type==='completed')).toBe(false);
    expect((await store.list<Message>('message','u')).some(message=>message.content.includes('Cannot confirm'))).toBe(true);
  });
  it('bases decisions on chronological receipts from this task without borrowing from another task in the room',async()=>{
    const make=(id:string,taskId:string,at:string,state:ActionRecord['state'],ok:boolean):ActionRecord=>({
      ...stamp('u',id),createdAt:at,updatedAt:at,taskId,state,
      action:{id,agentId:'u-files',name:'file.list',args:{path:'.'}},result:{ok,output:[]},
    });
    await store.put('action',make('read-after','t','2026-01-01T00:02:00Z','completed',true));
    await store.put('action',make('read-before','t','2026-01-01T00:01:00Z','completed',false));
    await store.put('action',make('old-group-task','other-task','2026-01-01T00:00:00Z','completed',true));
    let records:ActionRecord[]=[];
    await advanceTask(store,'u','t',{decide:async context=>{records=context.actions??[];return response({message:'Answer from the actual results of this task'});}});
    expect(records?.map(record=>record.id)).toEqual(['read-before','read-after']);
    expect(records[0].result?.ok).toBe(false);
    expect(records[1].result?.ok).toBe(true);
  });
  it('pauses for deletion approval, executes once and does not repeat an action on re-entry',async()=>{
    let calls=0;
    const deps={decide:async()=>response({kind:'tool',message:'Prepare to delete the specified test file',toolName:'file.delete',argsJson:'{"path":"old.txt"}'}),execute:async()=>{calls++;return {ok:true,output:'deleted'};}};
    const waiting=await advanceTask(store,'u','t',deps);expect(waiting.status).toBe('waiting_approval');expect(calls).toBe(0);
    await decideApproval(store,'u',waiting.approvalId!,'approve','once');
    await advanceTask(store,'u','t',deps);expect(calls).toBe(1);
    const done=await store.get<Task>('task','t','u');
    const record=(await store.list<ActionRecord>('action','u'))[0];
    await store.put('task',{...done!,pendingAction:record.action});
    await advanceTask(store,'u','t',deps);expect(calls).toBe(1);
  });
  it('does not replay writes that have started without a result',async()=>{
    const action={id:'t-action-1',agentId:'u-files',name:'file.write',args:{path:'x.txt',content:'hello'}};
    await store.put('task',{...task,status:'running',pendingAction:action});
    await store.put('action',{...stamp('u',action.id),taskId:'t',action,state:'started'} as ActionRecord);
    let calls=0;const result=await advanceTask(store,'u','t',{execute:async()=>{calls++;return {ok:true,output:'bad'};}});
    expect(result.status).toBe('uncertain');expect(calls).toBe(0);
  });
  it('does not call the model again when a completed task re-enters',async()=>{
    await store.put('task',{...task,status:'completed',result:'Done'});
    await advanceTask(store,'u','t',{decide:async()=>{throw new Error('must not be called');}});
    expect((await store.get<Task>('task','t','u'))?.result).toBe('Done');
  });
  it('does not execute tools after cancellation',async()=>{
    await store.put('task',{...task,cancelRequested:true});let calls=0;
    const result=await advanceTask(store,'u','t',{decide:async()=>{calls++;return response({});}});
    expect(result.status).toBe('cancelled');expect(calls).toBe(0);
  });
  it('delivers a wait-complete receipt to the model after waking',async()=>{
    await store.put('task',{...task,status:'waiting_time',wakeAt:'2020-01-01T00:00:00.000Z',turns:1});
    let sawWakeReceipt=false;
    const result=await advanceTask(store,'u','t',{decide:async context=>{
      sawWakeReceipt=context.messages.some(message=>message.role==='tool'&&message.content.includes('The wait has ended')&&message.content.includes('2020-01-01'));
      return response({message:'Continue the task now'});
    }});
    expect(sawWakeReceipt).toBe(true);expect(result.status).toBe('completed');
  });
  it('recovers the wait-complete receipt idempotently after a crash',async()=>{
    const checkpoint={...task,status:'waiting_time' as const,wakeAt:'2020-01-01T00:00:00.000Z',turns:1};
    await store.put('task',checkpoint);
    await advanceTask(store,'u','t',{decide:async()=>response({message:'Continued'})});
    await store.put('task',checkpoint);
    await advanceTask(store,'u','t',{decide:async()=>response({message:'Continued'})});
    expect((await store.list<Message>('message','u')).filter(message=>message.content.includes('The wait has ended'))).toHaveLength(1);
    expect((await store.list<Memory>('memory','u')).filter(memory=>memory.sourceIds.includes('t-wait-completed-1'))).toHaveLength(1);
  });
  it('corrects a past wake time so the next turn can proceed',async()=>{
    const progress=await advanceTask(store,'u','t',{decide:async()=>response({kind:'wait',wakeAt:'2020-01-01T00:00:00.000Z'})});
    expect(progress.status).toBe('running');
    let corrected=false;await advanceTask(store,'u','t',{decide:async context=>{corrected=context.messages.some(message=>message.role==='tool'&&message.content.includes('has passed'));return response({message:'Continue the scheduled work'});}});
    expect(corrected).toBe(true);expect((await store.get<Task>('task','t','u'))?.status).toBe('completed');
  });
  it('rejects a handoff to an agent already holding a turn and records the reason',async()=>{
    const result=await advanceTask(store,'u','t',{decide:async()=>response({kind:'handoff',targetAgentId:'u-files',deliverable:{summary:'Continue organising the current files',artifactIds:[],facts:[]}})});
    expect(result.status).toBe('running');
    const traces=await store.list<any>('trace','u');expect(traces.some(t=>t.type==='handoff'&&t.data.accepted===false)).toBe(true);
  });
  it('marks an in-flight write uncertain after takeover and rejects stale receipts',async()=>{
    let started!:()=>void,finish!:(value:{ok:boolean;output:string})=>void;
    const entered=new Promise<void>(resolve=>{started=resolve;});
    const pending=new Promise<{ok:boolean;output:string}>(resolve=>{finish=resolve;});let calls=0;
    const first=advanceTask(store,'u','t',{decide:async()=>response({kind:'tool',toolName:'file.write',argsJson:'{"path":"x.txt","content":"hello"}'}),execute:async()=>{calls++;started();return pending;}});
    await entered;
    await store.mutate<Entity&{expiresAt:number}>('settings',leaseIdentity('u','task-t'),'u',old=>old&&({...old,expiresAt:0}));
    const next=await advanceTask(store,'u','t',{execute:async()=>{calls++;return {ok:true,output:'duplicate'};}});
    expect(next.status).toBe('uncertain');finish({ok:true,output:'late result'});await first;
    expect(calls).toBe(1);expect((await store.get<Task>('task','t','u'))?.status).toBe('uncertain');
    expect((await store.list<ActionRecord>('action','u'))[0].state).toBe('uncertain');
  });
  it('rejects stale model output after a worker takes over the lease',async()=>{
    let started!:()=>void,finish!:(value:Decision)=>void;
    const entered=new Promise<void>(resolve=>{started=resolve;});const delayed=new Promise<Decision>(resolve=>{finish=resolve;});
    const first=advanceTask(store,'u','t',{decide:async()=>{started();return delayed;}});await entered;
    await store.mutate<Entity&{expiresAt:number}>('settings',leaseIdentity('u','task-t'),'u',old=>old&&({...old,expiresAt:0}));
    await advanceTask(store,'u','t',{decide:async()=>response({message:'Valid result from the current worker'})});
    finish(response({message:'Stale worker output'}));await first;
    expect((await store.get<Task>('task','t','u'))?.result).toBe('Valid result from the current worker');
  });
  it.each(['removed-tool','removed-member','archived-room'])('does not execute after configuration changes while awaiting approval: %s',async change=>{
    const waiting=await advanceTask(store,'u','t',{decide:async()=>response({kind:'tool',toolName:'file.delete',argsJson:'{"path":"old.txt"}'})});
    await decideApproval(store,'u',waiting.approvalId!,'approve','once');
    if(change==='removed-tool')await store.mutate<Agent>('agent','u-files','u',old=>old&&({...old,tools:old.tools.filter(name=>name!=='file.delete')}));
    else await store.mutate<Room>('room','u-welcome','u',old=>old&&({...old,archived:change==='archived-room',agentIds:change==='removed-member'?old.agentIds.filter(id=>id!=='u-files'):old.agentIds}));
    let calls=0;await expect(advanceTask(store,'u','t',{execute:async()=>{calls++;return {ok:true,output:'deleted'};}})).rejects.toThrow();
    expect(calls).toBe(0);
  });
  it.each(['started','completed'] as const)('does not call the tool if %s appears before the worker claims the action',async state=>{
    const action={id:'t-action-1',agentId:'u-files',name:'file.write',args:{path:'x.txt',content:'hello'}};
    await store.put('task',{...task,status:'running',pendingAction:action});
    let read!:()=>void,resume!:()=>void;
    const afterRead=new Promise<void>(resolve=>{read=resolve;}),continueRead=new Promise<void>(resolve=>{resume=resolve;});
    const original=store.withGuard!.bind(store);let paused=false;
    store.withGuard=guard=>{
      const view=original(guard),get=view.get.bind(view);
      view.get=async <T extends Entity>(kind:Parameters<Store['get']>[0],id:string,owner:string):Promise<T|null>=>{
        const value=await get<T>(kind,id,owner);
        if(kind==='action'&&id===action.id&&!paused){paused=true;read();await continueRead;}
        return value;
      };
      return view;
    };
    let calls=0;const run=advanceTask(store,'u','t',{execute:async()=>{calls++;return {ok:true,output:'duplicate'};}});
    await afterRead;
    await store.put<ActionRecord>('action',{...stamp('u',action.id),taskId:'t',action,state,claimToken:'another-claim',result:state==='completed'?{ok:true,output:'already done'}:undefined});
    resume();const result=await run;
    expect(calls).toBe(0);expect(result.status).toBe(state==='started'?'uncertain':'running');
  });
});
