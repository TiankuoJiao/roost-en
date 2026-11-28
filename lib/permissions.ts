import { createHash } from 'node:crypto';
import { stamp, type Approval, type Grant, type PermissionScope, type Store, type Task, type ToolAction } from './types';

export function canonical(value:unknown):string {
  if(value===null||typeof value!=='object')return JSON.stringify(value)??'null';
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  return '{'+Object.entries(value as Record<string,unknown>).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+canonical(v)).join(',')+'}';
}
export const digest=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
export function actionRisk(name:string,args:Record<string,unknown>):string|null {
  if(name==='file.delete')return 'Deleting files requires your approval';
  if(name==='shell.exec'||name==='skill.run')return 'Scripts can modify the workspace or access the network. Your approval is required.';
  if(name==='browser.click'||name==='browser.type')return 'Interacting with a web page can submit information or change external data. Your approval is required.';
  if(name.startsWith('mcp.'))return 'Calling an external MCP tool requires your approval';
  if(/(?:send|delete|remove|purchase|pay|submit)/i.test(name))return 'This action sends information or changes data and needs your approval';
  return null;
}
export function actionResource(action:ToolAction):string {
  return canonical({tool:action.name,args:action.args});
}
export function actionFingerprint(task:Task,action:ToolAction):string {
  return digest({ownerId:task.ownerId,agentId:action.agentId,tool:action.name,args:action.args});
}
export async function authorizeAction(store:Store,task:Task,action:ToolAction):Promise<{allowed:boolean;approval?:Approval}> {
  const reason=actionRisk(action.name,action.args);
  if(!reason)return {allowed:true};
  const fingerprint=actionFingerprint(task,action),resource=actionResource(action);
  const grants=await store.list<Grant>('grant',task.ownerId);
  const denied=(await store.list<Approval>('approval',task.ownerId)).find(p=>p.taskId===task.id&&p.fingerprint===fingerprint&&p.status==='denied');
  if(denied)return {allowed:false,approval:denied};
  const allowed=grants.some(g=>!g.revoked&&g.agentId===action.agentId&&g.tool===action.name&&g.fingerprint===fingerprint&&g.resource===resource&&(
    g.scope==='permanent'||g.scope==='session'&&g.roomId===task.roomId||g.scope==='once'&&g.actionId===action.id));
  if(allowed)return {allowed:true};
  const revocations=grants.filter(g=>g.revoked&&g.fingerprint===fingerprint).map(g=>[g.id,g.updatedAt]).sort();
  const id='approval-'+digest({owner:task.ownerId,actionId:action.id,revocations}).slice(0,32);
  const prior=await store.get<Approval>('approval',id,task.ownerId);
  if(prior){
    if(prior.fingerprint!==fingerprint)throw new Error('The arguments for this action ID have changed');
    return {allowed:false,approval:prior};
  }
  const approval:Approval={...stamp(task.ownerId,id),taskId:task.id,roomId:task.roomId,agentId:action.agentId,action,fingerprint,reason,status:'pending'};
  const saved=await store.mutate<Approval>('approval',id,task.ownerId,current=>current??approval);
  return {allowed:false,approval:saved!};
}
export async function decideApproval(store:Store,ownerId:string,id:string,decision:'approve'|'deny',scope:PermissionScope):Promise<Approval> {
  if(!['approve','deny'].includes(decision)||!['once','session','permanent'].includes(scope))throw new Error('Invalid approval parameters');
  const result=await store.mutate<Approval>('approval',id,ownerId,old=>{
    if(!old)throw new Error('Approval not found');
    const status=decision==='approve'?'approved':'denied';
    if(old.status!=='pending'){
      if(old.status!==status||old.scope!==scope)throw new Error('This approval already has a decision and cannot be overwritten');
      return old;
    }
    return {...old,status,scope,decidedAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
  });
  if(result!.status==='approved'){
    const g:Grant={...stamp(ownerId,'grant-'+id),agentId:result!.agentId,roomId:result!.scope==='permanent'?undefined:result!.roomId,
      tool:result!.action.name,resource:actionResource(result!.action),fingerprint:result!.fingerprint,scope:result!.scope!,
      actionId:result!.scope==='once'?result!.action.id:undefined,revoked:false};
    await store.mutate<Grant>('grant',g.id,ownerId,current=>current??g);
  }
  return result!;
}
export async function revokeGrant(store:Store,ownerId:string,id:string):Promise<void> {
  await store.mutate<Grant>('grant',id,ownerId,g=>{if(!g)throw new Error('Grant not found');return {...g,revoked:true,updatedAt:new Date().toISOString()};});
}
