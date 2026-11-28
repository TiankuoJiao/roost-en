import { afterEach,beforeEach,expect,it } from 'vitest';
import { createStore } from '../lib/store';
import { executeTool } from '../lib/tools';
import { seedWorkspace } from '../lib/seed';
import { createTask } from '../lib/tasks';
import { advanceTask } from '../lib/engine';
import { type ActionRecord,type CalendarItem,type Store,type Task,type ToolAction } from '../lib/types';
let store:Store,task:Task;
beforeEach(async()=>{store=await createStore({dataDir:'memory://'});await seedWorkspace(store,'internal-test');task=(await createTask(store,'internal-test',{roomId:'internal-test-welcome',content:'@Calendar Schedule a reminder',requestId:'internal-calendar-test',evaluation:true,dispatch:false})).task;});
afterEach(async()=>store.close());
const action=(args:Record<string,unknown>):ToolAction=>({id:'calendar-create-action',name:'calendar.create',agentId:'internal-test-calendar',args});
it('accepts a null optional description as an empty string and preserves the exact timezone',async()=>{
  const result=await executeTool(store,task,action({title:'Nullable description',description:null,dueAt:'2099-06-01T09:00:00+01:00'}));
  expect(result.ok).toBe(true);
  const items=await store.list<CalendarItem>('calendar',task.ownerId);expect(items).toHaveLength(1);expect(items[0].description).toBe('');expect(items[0].dueAt).toBe('2099-06-01T09:00:00+01:00');
});
it.each([
  {dueAt:'2099-01-01T09:00:00Z'},
  {title:'',dueAt:'2099-01-01T09:00:00Z'},
  {title:'Invalid date',dueAt:'not-a-date'},
  {title:'Missing timezone',dueAt:'2099-01-01T09:00:00'},
  {title:'Past date',dueAt:'2000-01-01T09:00:00Z'},
  {title:'Invalid description',description:{text:'not a string'},dueAt:'2099-01-01T09:00:00Z'},
])('rejects invalid parameters before writing and reports a definite failure: %j',async args=>{
  const result=await executeTool(store,task,action(args));
  expect(result).toMatchObject({ok:false,uncertain:false});expect(typeof result.output).toBe('string');
  expect(await store.list('calendar',task.ownerId)).toEqual([]);
});
it('does not mislabel a rejected calendar input as an uncertain mutation in the engine',async()=>{
  const result=await advanceTask(store,task.ownerId,task.id,{decide:async()=>({kind:'tool',message:'Prepare reminder',toolName:'calendar.create',argsJson:JSON.stringify({dueAt:'2099-01-01T09:00:00Z'}),targetAgentId:null,deliverable:null,wakeAt:null})});
  expect(result.status).toBe('running');
  const records=await store.list<ActionRecord>('action',task.ownerId);expect(records).toHaveLength(1);expect(records[0].state).toBe('completed');expect(records[0].result).toMatchObject({ok:false,uncertain:false});
  expect(await store.list('calendar',task.ownerId)).toEqual([]);
});
it('does not turn a lost database acknowledgement after writing into a definite rejection',async()=>{
  const disconnected=new Proxy(store,{get(target,key){
    if(key==='mutate')return async(kind:Parameters<Store['mutate']>[0],id:string,ownerId:string,fn:Parameters<Store['mutate']>[3])=>{
      const result=await target.mutate(kind,id,ownerId,fn);
      if(kind==='calendar')throw new Error('database acknowledgement lost after commit');return result;
    };
    const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
  }});
  await expect(executeTool(disconnected,task,action({title:'Real write before disconnect',dueAt:'2099-01-01T09:00:00Z'}))).rejects.toThrow('after commit');
  expect(await store.list('calendar',task.ownerId)).toHaveLength(1);
});
