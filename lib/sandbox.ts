import { randomUUID } from 'node:crypto';
import type { ToolResult } from './types';
import { validateAction,sandboxIdentity, type SandboxAction } from '../sandbox/policy.mjs';
export type { SandboxAction };

function settings(){
  const endpoint=process.env.ROOST_SANDBOX_URL,token=process.env.ROOST_SANDBOX_TOKEN;
  if(!endpoint||!token)throw new Error('The Docker execution service is not configured.');
  const url=new URL(endpoint);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw new Error('Invalid execution service endpoint');
  return {endpoint:url.origin,token};
}
export async function sandboxStatus():Promise<{available:boolean;detail:string}>{
  try{const {endpoint,token}=settings();const response=await fetch(`${endpoint}/health`,{headers:{authorization:`Bearer ${token}`},signal:AbortSignal.timeout(5000),cache:'no-store',redirect:'error'});
    if(!response.ok)return {available:false,detail:'The execution service is temporarily unavailable'};
    const value=await response.json();return {available:value.available===true,detail:typeof value.detail==='string'?value.detail:'The execution service returned an invalid status'};
  }catch(error){return {available:false,detail:error instanceof Error&&error.message.includes('configured')?error.message:'Could not connect to the Docker execution service'};}
}
export async function executeSandboxTool(input:SandboxAction):Promise<ToolResult>{
  let cfg:ReturnType<typeof settings>;
  try{validateAction(input);cfg=settings();}catch(error){return {ok:false,output:error instanceof Error?error.message:'Invalid execution arguments'};}
  try{
    const response=await fetch(`${cfg.endpoint}/execute`,{method:'POST',headers:{authorization:`Bearer ${cfg.token}`,'content-type':'application/json'},body:JSON.stringify(input),signal:AbortSignal.timeout(90000),redirect:'error'});
    const value=await response.json();
    if(typeof value.ok!=='boolean')return {ok:false,uncertain:response.ok,output:'The execution service returned an unrecognised result'};
    return {ok:value.ok,output:value.output,uncertain:value.uncertain===true,artifactIds:Array.isArray(value.artifactIds)?value.artifactIds:undefined};
  }catch{return {ok:false,uncertain:true,output:'The execution receipt is incomplete. Verify the outcome before repeating the action.'};}
}
export async function listSandboxFiles(ownerId:string,agentId:string):Promise<ToolResult>{
  return executeSandboxTool({ownerId,agentId,taskId:'file-browser',actionId:randomUUID(),name:'file.list',args:{path:'.'}});
}
/** Backend lifecycle operation, deliberately absent from Agent tool catalogs. */
export async function stopOwnerSandboxes(ownerId:string):Promise<{stopped:number}>{
  sandboxIdentity(ownerId,'lifecycle');
  const {endpoint,token}=settings();
  const response=await fetch(`${endpoint}/lifecycle/stop-owner`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({ownerId}),signal:AbortSignal.timeout(90000),redirect:'error'});
  const value=await response.json();
  if(!response.ok||value.ok!==true||!Number.isInteger(value.stopped))throw new Error('The execution environment could not be suspended');
  return {stopped:value.stopped};
}
export const SANDBOX_TOOLS = [
  {name:'file.list',description:'List files in the agent workspace. Optional path relative to the workspace.'},
  {name:'file.read',description:'Read a text file of up to 1 MB from the workspace. Supply path.'},
  {name:'file.write',description:'Save a workspace file and create missing parent directories. Supply path, content and optional encoding (utf8 or base64, default utf8).'},
  {name:'file.delete',description:'Delete a workspace file or directory by path. Requires approval.'},
  {name:'shell.exec',description:'Run a shell command in the agent container. Requires approval. Supply command, optional relative cwd, and timeoutMs from 100 to 60000.'},
  {name:'browser.open',description:'Open a public page by url and return visible content and current element IDs. Discover UK jobs on employer career sites or https://www.jobs.service.gov.uk/jobs/search?keywords=junior+developer. Greenhouse, Lever and Ashby JSON listings support jobKeywords and jobLocations arrays. Any term within each group matches, and both groups must match when provided. Results contain up to 10 listings; pass nextOffset as jobOffset for more. Example listings: https://boards-api.greenhouse.io/v1/boards/fosphamarketing/jobs and https://api.lever.co/v0/postings/palantir?mode=json&location=London%2C%20United%20Kingdom. Choose employers relevant to the user. Follow each individual posting with url alone to confirm that it is open and read its requirements.'},
  {name:'browser.snapshot',description:'Read visible page text and interactive element IDs. Takes no arguments.'},
  {name:'browser.click',description:'Click an elementId from the latest page observation. Requires approval.'},
  {name:'browser.type',description:'Type text into an elementId from the latest observation. Requires approval. Password fields require the user.'},
  {name:'browser.screenshot',description:'Save a screenshot under artifacts in the workspace. Optional path.'},
];
