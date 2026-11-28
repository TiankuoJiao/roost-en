import { beforeEach,afterEach,it,expect } from 'vitest';
import { createStore } from '../lib/store';
import { seedWorkspace } from '../lib/seed';
import { createTask,retryTask,reconcileTask } from '../lib/tasks';
import { stamp,type Store,type Task,type ActionRecord } from '../lib/types';
let store:Store;
beforeEach(async()=>{store=await createStore({dataDir:'memory://'});await seedWorkspace(store,'u');});
afterEach(async()=>store.close());
it('keeps one task and user message for repeated requests with the same requestId',async()=>{
 const input={roomId:'u-welcome',content:'@Files Organise the material',requestId:'one'};
 const results=await Promise.all([createTask(store,'u',input),createTask(store,'u',input)]);
 expect(results[0].task.id).toBe(results[1].task.id);
 expect(await store.list('task','u')).toHaveLength(1);expect(await store.list('message','u')).toHaveLength(1);expect(await store.list('outbox','u')).toHaveLength(1);
 await expect(createTask(store,'u',{...input,content:'A different request'})).rejects.toThrow();
});
it('requires reconciliation before replaying an action with an unknown outcome',async()=>{
 const {task}=await createTask(store,'u',{roomId:'u-welcome',content:'Write a file',requestId:'two'});
 const action={id:'a1',agentId:'u-files',name:'file.write',args:{path:'x',content:'y'}};
 await store.put('task',{...task,status:'uncertain',pendingAction:action});
 await store.put('action',{...stamp('u','a1'),taskId:task.id,action,state:'uncertain'} as ActionRecord);
 await expect(retryTask(store,'u',task.id)).rejects.toThrow(/Verify/i);
 await reconcileTask(store,'u',task.id,{ok:true,output:'I verified that the file was written successfully'});
 const record=await store.get<ActionRecord>('action','a1','u');expect(record?.state).toBe('completed');expect(record?.result?.ok).toBe(true);
 expect((await store.get<Task>('task',task.id,'u'))?.status).toBe('queued');
});
