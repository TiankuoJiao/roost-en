import { z } from 'zod';
import { executeSandboxTool, SANDBOX_TOOLS } from './sandbox';
import { callMcpTool, listMcpTools } from './mcp';
import { searchMemories, saveSemantic, saveSkill } from './memory';
import { embedText } from './model';
import {decrypt,modelSettings} from './config';
import { digest } from './permissions';
import { usableLearnedSkill,validateSkillInput } from './learned-skills';
import { executeIsolatedSkill } from './skill-execution';
import {publicSearchTool,searchPublicWeb,supportsPublicSearch} from './web-search';
import { stamp, type Agent, type Artifact, type CalendarItem, type McpConnection, type Memory, type Store, type Task, type ToolAction, type ToolResult } from './types';

const INTERNAL_TOOLS=[
  {name:'memory.search',description:'Search this agent\'s memory and shared memory. Supply query. Returns matching memories with their sources.'},
  {name:'memory.save',description:'Save a confirmed fact or user preference from this task. Supply content; kind defaults to semantic. For a draft skill, use kind=procedural and supply name, description, script and language (python, javascript or shell).'},
  {name:'calendar.list',description:'List calendar entries and reminders. Takes no arguments.'},
  {name:'calendar.create',description:'Create a calendar reminder. Supply title, description and dueAt as an ISO timestamp with a time zone. The reminder appears in this room when due.'},
  {name:'skill.run',description:'Run a reviewed or automatically verified skill. Requires approval. Supply skillId and, for a learned skill, an input object matching its declared parameters. Use file.write separately to save the result.'},
  {name:'artifact.read',description:'Read a file handed to this agent. Supply artifactId.'},
];
export async function toolCatalog(store:Store,agent:Agent){
  const all=[...SANDBOX_TOOLS,...INTERNAL_TOOLS];
  const tools=all.filter(t=>agent.tools.includes(t.name)||t.name==='artifact.read');
  if(agent.tools.includes('browser.open')&&supportsPublicSearch(await modelSettings(store,agent.ownerId)))tools.push(publicSearchTool);
  const connections=(await store.list<McpConnection>('mcp',agent.ownerId)).filter(c=>c.enabled);
  for(const connection of connections){
    if(!agent.tools.includes('mcp.*')&&!agent.tools.some(n=>n.startsWith('mcp.'+connection.id+'.')))continue;
    try{
      const list=await listMcpTools(await privateConnection(connection));
      for(const tool of list)if(connection.allowedTools.includes(tool.name)&&(agent.tools.includes('mcp.*')||agent.tools.includes(`mcp.${connection.id}.${tool.name}`)))tools.push({name:`mcp.${connection.id}.${tool.name}`,description:`${connection.name} / ${tool.description||tool.name} Input JSON schema: ${JSON.stringify(tool.inputSchema)}`});
    }catch{tools.push({name:`mcp.${connection.id}.unavailable`,description:'The external service is unavailable. Do not report a successful call.'});}
  }
  return tools;
}
export async function privateConnection(connection:McpConnection):Promise<McpConnection>{
  const encrypted=(connection as McpConnection&{encryptedHeaders?:string}).encryptedHeaders;
  return encrypted?{...connection,headers:JSON.parse(await decrypt(encrypted))}:connection;
}
export async function prepareAction(store:Store,task:Task,action:ToolAction):Promise<ToolAction>{
  if(action.name.startsWith('mcp.')){
    const [,id,...rest]=action.name.split('.');
    const connection=await store.get<McpConnection>('mcp',id,task.ownerId);
    if(!connection?.enabled||!connection.allowedTools.includes(rest.join('.')))throw new Error('MCP tool is disabled');
    return {...action,args:{...action.args,__roostConnection:mcpConfigurationHash(connection),__roostEndpoint:connection.url}};
  }
  if(action.name!=='skill.run')return action;
  const skill=await store.get<Memory>('memory',String(action.args.skillId),task.ownerId);
  if(!skill?.skill?.approved||skill.archived||skill.agentId&&skill.agentId!==action.agentId)throw new Error('The skill has not been reviewed or is not available to this agent');
  if(skill.skill.learned||skill.skill.runtime){
    if(!await usableLearnedSkill(store,skill))throw new Error('The learned skill version is unverified or has changed');
    const input=validateSkillInput(skill.skill.parameters!,action.args.input);
    return {...action,args:{skillId:skill.id,name:skill.skill.name,script:skill.skill.script,language:'javascript',runtime:'isolated-json-v1',scriptHash:digest(skill.skill.script),versionHash:skill.skill.learned!.versionHash,input}};
  }
  return {...action,args:{skillId:skill.id,name:skill.skill.name,script:skill.skill.script,language:skill.skill.language,scriptHash:digest(skill.skill.script)}};
}
function mcpConfigurationHash(connection:McpConnection){
  return digest({url:connection.url,headers:connection.headers,encryptedHeaders:(connection as McpConnection&{encryptedHeaders?:string}).encryptedHeaders,allowedTools:connection.allowedTools});
}
export async function executeTool(store:Store,task:Task,action:ToolAction):Promise<ToolResult>{
  const a=action.args;
  if(action.name===publicSearchTool.name)return searchPublicWeb(store,task,action);
  if(action.name==='memory.search'){
    const input=z.object({query:z.string().min(1).max(4000)}).parse(a);
    let vector:{}={};try{vector=await embedText(store,task.ownerId,input.query);}catch{ /* Explicit lexical fallback still returns stored facts only. */ }
    return {ok:true,output:await searchMemories(store,{ownerId:task.ownerId,agentId:action.agentId,query:input.query,...vector,limit:12})};
  }
  if(action.name==='memory.save'){
    if(a.kind==='procedural'){
      const input=z.object({name:z.string(),description:z.string(),script:z.string(),language:z.enum(['python','javascript','shell'])}).parse(a);
      const memory=await saveSkill(store,{...input,ownerId:task.ownerId,agentId:action.agentId,roomId:task.roomId,approved:false,sourceIds:[task.id]});
      return {ok:true,output:{id:memory.id,approved:false,message:'Skill draft saved. Review it before running.'}};
    }
    const input=z.object({content:z.string().min(1).max(4000)}).parse(a);
    const vector=await embedText(store,task.ownerId,input.content);
    const memory=await saveSemantic(store,{ownerId:task.ownerId,agentId:action.agentId,roomId:task.roomId,content:input.content,sourceIds:[task.id],...vector});
    return {ok:true,output:{id:memory.id,content:memory.content}};
  }
  if(action.name==='calendar.list')return {ok:true,output:(await store.list<CalendarItem>('calendar',task.ownerId)).filter(e=>e.status==='scheduled')};
  if(action.name==='calendar.create'){
    // These checks run before any database mutation. A malformed proposal is a
    // definite rejection, not evidence that the reminder might have been made.
    const parsed=z.object({title:z.string().trim().min(1).max(200),description:z.string().max(4000).default(''),dueAt:z.iso.datetime({offset:true})}).safeParse({...a,description:a.description===null?'':a.description});
    if(!parsed.success)return {ok:false,uncertain:false,output:'Reminder not created: provide a title, description and ISO timestamp with a time zone. Invalid fields: '+[...new Set(parsed.error.issues.map(issue=>issue.path.join('.')))].join(', ')};
    const input=parsed.data,dueAt=new Date(input.dueAt).getTime();
    if(!Number.isFinite(dueAt)||dueAt<=Date.now())return {ok:false,uncertain:false,output:'Reminder not created: the scheduled time must be in the future'};
    const id='calendar-'+digest(action.id).slice(0,32);
    const item:CalendarItem={...stamp(task.ownerId,id),...input,roomId:task.roomId,agentId:action.agentId,status:'scheduled',taskId:task.id};
    const saved=await store.mutate<CalendarItem>('calendar',id,task.ownerId,old=>old??item);
    return {ok:true,output:saved};
  }
  if(action.name==='artifact.read'){
    const artifact=await store.get<Artifact>('artifact',String(a.artifactId),task.ownerId);
    const ids=task.stack.at(-1)?.input?.artifactIds??[];
    if(!artifact||!ids.includes(artifact.id))throw new Error('This file was not handed to the current task');
    return executeSandboxTool({ownerId:task.ownerId,agentId:artifact.agentId,taskId:task.id,actionId:action.id,name:'file.read',args:{path:artifact.path}});
  }
  if(action.name==='skill.run'){
    const memory=await store.get<Memory>('memory',String(a.skillId),task.ownerId);
    if(!memory?.skill?.approved||memory.archived||memory.agentId&&memory.agentId!==action.agentId||digest(memory.skill.script)!==a.scriptHash)throw new Error('The skill content or approval status changed. Request a new approval.');
    if(memory.skill.learned||memory.skill.runtime){
      if(!await usableLearnedSkill(store,memory)||a.versionHash!==memory.skill.learned!.versionHash||a.runtime!=='isolated-json-v1')throw new Error('The validated skill version changed. Review it again.');
      const result=await executeIsolatedSkill(memory.skill.script,validateSkillInput(memory.skill.parameters!,a.input));
      if(result.ok)await store.mutate<Memory>('memory',memory.id,task.ownerId,current=>current?{...current,accessCount:current.accessCount+1,lastAccessedAt:new Date().toISOString()}:null);
      return {ok:result.ok,uncertain:false,output:result.ok?result.output:result.error??'Skill execution failed'};
    }
    const ext={python:'py',javascript:'mjs',shell:'sh'}[memory.skill.language];
    const path=`.roost/skills/${digest(memory.id).slice(0,20)}.${ext}`;
    const written=await executeSandboxTool({ownerId:task.ownerId,agentId:action.agentId,taskId:task.id,actionId:action.id+'-write',name:'file.write',args:{path,content:memory.skill.script}});
    if(!written.ok)return written;
    const command={python:'python3',javascript:'node',shell:'sh'}[memory.skill.language]+' '+path;
    return executeSandboxTool({ownerId:task.ownerId,agentId:action.agentId,taskId:task.id,actionId:action.id+'-run',name:'shell.exec',args:{command,timeoutMs:60000}});
  }
  if(action.name.startsWith('mcp.')){
    const [,id,...rest]=action.name.split('.');const connection=await store.get<McpConnection>('mcp',id,task.ownerId);
    if(!connection?.enabled)throw new Error('MCP connection is disabled');
    if(a.__roostConnection!==mcpConfigurationHash(connection))return {ok:false,output:'The MCP configuration changed. Request approval again for the new endpoint or credentials.'};
    const {__roostConnection:binding,__roostEndpoint:endpoint,...toolArgs}=a;
    return callMcpTool(await privateConnection(connection),rest.join('.'),toolArgs);
  }
  if(!SANDBOX_TOOLS.some(t=>t.name===action.name))throw new Error('Unknown tool');
  const result=await executeSandboxTool({ownerId:task.ownerId,agentId:action.agentId,taskId:task.id,actionId:action.id,name:action.name,args:a});
  if(result.ok&&['file.write','browser.screenshot'].includes(action.name)){
    const output=result.output as Record<string,unknown>;
    if(typeof output?.path==='string'){
      const artifact:Artifact={...stamp(task.ownerId,'artifact-'+digest(action.id).slice(0,32)),agentId:action.agentId,taskId:task.id,path:output.path,
        name:String(output.name||output.path.split('/').at(-1)),mimeType:String(output.mimeType||'text/plain'),size:Number(output.size)||0};
      await store.put('artifact',artifact);result.artifactIds=[artifact.id];
    }
  }
  return result;
}
