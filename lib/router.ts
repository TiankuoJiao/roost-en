import { z } from 'zod';
import type { Agent, Artifact, Deliverable, Room, Task } from './types';

export const DeliverableSchema=z.object({summary:z.string().trim().min(8).max(12000),artifactIds:z.array(z.string()).max(20),facts:z.array(z.string().max(2000)).max(30)});
export function routeAgent(content:string,room:Room,agents:Agent[]):Agent {
  const members=agents.filter(a=>a.ownerId===room.ownerId&&a.enabled&&room.agentIds.includes(a.id));
  if(!members.length)throw new Error('Invite an active agent to the room first');
  const mentions=[...content.matchAll(/(?<![\p{L}\p{N}_+.%@-])@([^\s@，。！？、:：]+)/gu)].map(x=>x[1].toLowerCase());
  const matched=mentions.map(name=>{
    const matches=(candidate:string)=>members.find(a=>a.name.toLowerCase()===candidate||a.slug.toLowerCase()===candidate);
    const agent=matches(name)??matches(name.replace(/[.,;!?)}\]"”’]+$/gu,''));
    if(!agent)throw new Error(`@${name} is not an active member of this room`);
    return agent;
  });
  return matched[0]??members[0];
}
export function handoff(task:Task,target:string,payload:Deliverable,room:Room,agents:Agent[],artifacts:Artifact[]):Task {
  const parsed=DeliverableSchema.safeParse(payload);
  if(!parsed.success)throw new Error('A handoff requires a complete summary, a list of facts and verifiable file references');
  if(room.id!==task.roomId||room.ownerId!==task.ownerId)throw new Error('Room ownership does not match the task');
  if(task.stack.some(f=>f.agentId===target))throw new Error('The target agent already holds a turn in this task');
  if(task.stack.length>=6)throw new Error('Handoff depth limit reached. Return a result before handing off again.');
  if(!room.agentIds.includes(target)||!agents.some(a=>a.id===target&&a.ownerId===task.ownerId&&a.enabled))throw new Error('The target agent is not an active member of this room');
  const current=task.stack.at(-1);
  for(const id of parsed.data.artifactIds){
    const artifact=artifacts.find(a=>a.id===id&&a.ownerId===task.ownerId);
    if(!artifact)throw new Error('The referenced file does not exist or belongs to another user');
    if(artifact.agentId!==current?.agentId&&!current?.input?.artifactIds.includes(id))throw new Error('This file was not handed to the current agent and cannot be forwarded');
  }
  return {...task,stack:[...task.stack,{agentId:target,assignment:payload.summary,input:parsed.data}],updatedAt:new Date().toISOString()};
}
export function finishTurn(task:Task,result:string,returnedArtifactIds:string[]=[]):Task {
  if(!result.trim())throw new Error('A turn cannot end with an empty result');
  if(task.stack.length>1){
    const stack=task.stack.slice(0,-1),parent=stack.at(-1)!;
    stack[stack.length-1]={...parent,input:{summary:[parent.input?.summary,'Returned by child agent: '+result].filter(Boolean).join('\n').slice(-12000),facts:parent.input?.facts??[],artifactIds:[...new Set([...(parent.input?.artifactIds??[]),...returnedArtifactIds])].slice(-20)}};
    return {...task,stack,updatedAt:new Date().toISOString()};
  }
  return {...task,result,status:'completed',completedAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
}
