import { afterEach,beforeEach,expect,it } from 'vitest';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/store';
import { seedWorkspace } from '../lib/seed';
import { createTask } from '../lib/tasks';
import { handoff } from '../lib/router';
import { stamp,type Agent,type Artifact,type Room,type Store,type Task } from '../lib/types';

let store:Store,task:Task,directory:string;
beforeEach(async()=>{
  directory=await mkdtemp(join(tmpdir(),'roost-handoff-'));
  store=await createStore({dataDir:directory});
  await seedWorkspace(store,'handoff-owner');
  task=(await createTask(store,'handoff-owner',{roomId:'handoff-owner-welcome',content:'@Files Organise the files you received',requestId:'handoff-test',evaluation:true,dispatch:false})).task;
});
afterEach(async()=>{await store.close();await rm(directory,{recursive:true,force:true});});

async function artifact(id:string,agentId:string,ownerId=task.ownerId){
  return store.put<Artifact>('artifact',{...stamp(ownerId,id),agentId,taskId:'prior-task',name:'private.txt',path:'private.txt',mimeType:'text/plain',size:12});
}
async function transfer(current:Task,ids:string[],extraArtifacts:Artifact[]=[]){
  const [room,agents,artifacts]=await Promise.all([
    store.get<Room>('room',current.roomId,current.ownerId),store.list<Agent>('agent',current.ownerId),store.list<Artifact>('artifact',current.ownerId),
  ]);
  return handoff(current,'handoff-owner-calendar',{summary:'Continue using the files handed to you',facts:[],artifactIds:ids},room!,agents,[...artifacts,...extraArtifacts]);
}

it('prevents agents from passing another agent’s historical file as their own',async()=>{
  const privateFile=await artifact('unshared-research','handoff-owner-research');
  await store.close();store=await createStore({dataDir:directory});
  const persistedTask=(await store.get<Task>('task',task.id,task.ownerId))!;
  await expect(transfer(persistedTask,[privateFile.id])).rejects.toThrow(/not handed|cannot be forwarded/i);
  expect((await store.get<Task>('task',task.id,task.ownerId))?.stack).toHaveLength(1);
});

it('allows an agent to hand off its own historical file explicitly',async()=>{
  const owned=await artifact('owned-history','handoff-owner-files');
  const next=await transfer(task,[owned.id]);
  expect(next.stack.at(-1)?.input?.artifactIds).toEqual([owned.id]);
  expect(task.stack).toHaveLength(1);
});

it('allows an agent to forward a file that its frame received',async()=>{
  const received=await artifact('received-file','handoff-owner-research');
  const current=await store.put<Task>('task',{...task,stack:[{...task.stack[0],input:{summary:'Research file delivered',facts:[],artifactIds:[received.id]}}]});
  const next=await transfer(current,[received.id]);
  expect(next.stack.at(-1)?.input?.artifactIds).toEqual([received.id]);
});

it('does not grant a child access to an undelivered file held by its parent',async()=>{
  const parentFile=await artifact('parent-only','handoff-owner-research');
  const current=await store.put<Task>('task',{...task,stack:[
    {agentId:'handoff-owner-steward',assignment:'Summary',input:{summary:'For the Coordinator only',facts:[],artifactIds:[parentFile.id]}},
    {agentId:'handoff-owner-files',assignment:'Work only on files in your workspace'},
  ]});
  await expect(transfer(current,[parentFile.id])).rejects.toThrow(/not handed|cannot be forwarded/i);
});

it('rejects nonexistent file IDs even if listed as inherited',async()=>{
  const current={...task,stack:[{...task.stack[0],input:{summary:'Stale file reference',facts:[],artifactIds:['missing-artifact']}}]};
  await expect(transfer(current,['missing-artifact'])).rejects.toThrow(/does not exist/i);
});

it('rejects files from another owner even when listed as inherited',async()=>{
  const foreign=await artifact('foreign-artifact','handoff-owner-files','other-owner');
  const current={...task,stack:[{...task.stack[0],input:{summary:'Cross-owner reference',facts:[],artifactIds:[foreign.id]}}]};
  await expect(transfer(current,[foreign.id],[foreign])).rejects.toThrow(/does not exist|another user/i);
});
