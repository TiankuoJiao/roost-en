import { describe, expect, it } from 'vitest';
import { routeAgent, handoff, finishTurn } from '../lib/router';
import { stamp, type Agent, type Room, type Task } from '../lib/types';
const agents: Agent[] = ['Coordinator','Calendar','Files','Research'].map((name,i)=>({...stamp('u',`a${i}`),name,slug:`agent-${i}`,role:name,instructions:'help',color:'green',enabled:true,tools:[]}));
const room: Room = {...stamp('u','room'),name:'Work',agentIds:agents.map(a=>a.id),archived:false};
const task: Task = {...stamp('u','task'),roomId:'room',requestId:'req',prompt:'Help me research this',status:'running',stack:[{agentId:'a0',assignment:'Help me research this'}],turns:0,maxTurns:32,cancelRequested:false,evaluation:false};
describe('Agent handoff protocol',()=>{
  it('routes agent names and slugs to room members',()=>{
    expect(routeAgent('@Research Compare the options',room,agents).id).toBe('a3');
    expect(routeAgent('@agent-2 Organise the files',room,agents).id).toBe('a2');
    expect(routeAgent('@Files, check my note from hello@example.org.',room,agents).id).toBe('a2');
    expect(routeAgent('Use hello@example.org for the reply.',room,agents).id).toBe('a0');
  });
  it('rejects unknown agents and agents outside the room',()=>{
    expect(()=>routeAgent('@Other Read these sources',room,agents)).toThrow();
    expect(()=>routeAgent('@Research Read these sources',{...room,agentIds:['a0']},agents)).toThrow();
  });
  it('routes unnamed requests to the first active room member',()=>expect(routeAgent('Hello',room,agents).id).toBe('a0'));
  it('accepts a structurally valid handoff',()=>{
    const next=handoff(task,'a3',{summary:'Analyse the options against this research brief',artifactIds:[],facts:['Budget constraint']},room,agents,[]);
    expect(next.stack.map(f=>f.agentId)).toEqual(['a0','a3']);
    expect(task.stack).toHaveLength(1);
  });
  it('rejects a handoff back to an agent holding a turn',()=>{
    const child={...task,stack:[...task.stack,{agentId:'a3',assignment:'Research'}]};
    expect(()=>handoff(child,'a0',{summary:'Continue working on the current task',artifactIds:[],facts:[]},room,agents,[])).toThrow(/already holds/);
  });
  it('requires file references to exist and belong to the user',()=>{
    expect(()=>handoff(task,'a3',{summary:'Read this file before starting the research',artifactIds:['missing'],facts:[]},room,agents,[])).toThrow(/referenced file/i);
  });
  it('returns a child turn to its parent and completes only the root task',()=>{
    const child={...task,stack:[...task.stack,{agentId:'a3',assignment:'Research'}]};
    expect(finishTurn(child,'Research complete').stack.map(f=>f.agentId)).toEqual(['a0']);
    expect(finishTurn(task,'Result').status).toBe('completed');
  });
});
