import { randomUUID } from 'node:crypto';
import { mkdir,writeFile } from 'node:fs/promises';
import { createStore } from '../lib/store';
import { seedWorkspace } from '../lib/seed';
import { createTask } from '../lib/tasks';
import { advanceTask } from '../lib/engine';
import { executeSandboxTool } from '../lib/sandbox';
import { redisClient } from '../lib/coordination';
import type { Task,Trace,Artifact } from '../lib/types';

const store=await createStore(),ownerId='smoke-'+randomUUID();
try{
  await seedWorkspace(store,ownerId);
  const {task}=await createTask(store,ownerId,{roomId:ownerId+'-welcome',requestId:'handoff-file',evaluation:true,dispatch:false,
    content:'@Coordinator Ask Files to create roost-smoke.txt with the exact text "Roost collaboration verified". After writing it, Files should return the result to you. Report the actual path. Do not run shell commands or search the web.'});
  await store.put('task',{...task,maxTurns:10});
  let current=task;
  for(let i=0;i<20;i++){
    const p=await advanceTask(store,ownerId,task.id);console.log(JSON.stringify({step:i,status:p.status}));
    current=(await store.get<Task>('task',task.id,ownerId))!;
    if(!['queued','running'].includes(p.status))break;
  }
  const events=(await store.list<Trace>('trace',ownerId)).filter(e=>e.taskId===task.id);
  const artifacts=(await store.list<Artifact>('artifact',ownerId)).filter(a=>a.taskId===task.id);
  const artifact=artifacts.find(a=>a.path==='roost-smoke.txt');
  const file=artifact?await executeSandboxTool({ownerId,agentId:artifact.agentId,taskId:task.id,actionId:'readback-'+randomUUID(),name:'file.read',args:{path:artifact.path}}):undefined;
  const report={ownerId,taskId:task.id,status:current.status,result:current.result,turns:current.turns,handoffs:events.filter(e=>e.type==='handoff').map(e=>e.data),returns:events.filter(e=>e.type==='return').length,artifacts,file};
  await mkdir('.data',{recursive:true});await writeFile('.data/live-smoke.json',JSON.stringify(report,null,2));
  console.log(JSON.stringify(report));
  if(current.status!=='completed'||!artifact||!file?.ok||!JSON.stringify(file.output).includes('Roost collaboration verified')||!report.handoffs.some(h=>h.accepted===true)||!report.returns)process.exitCode=1;
}catch(error){console.error(error instanceof Error?error.message:'Smoke failed');process.exitCode=1;}
finally{await redisClient()?.quit();await store.close();}
