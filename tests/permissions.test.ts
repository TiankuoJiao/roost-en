import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { createStore } from '../lib/store';
import { authorizeAction, decideApproval, revokeGrant, actionRisk } from '../lib/permissions';
import { stamp, type Store, type Task, type ToolAction, type Grant } from '../lib/types';
let store:Store;
const task:Task={...stamp('u','t'),roomId:'r',requestId:'req',prompt:'Organise files',status:'running',stack:[{agentId:'a',assignment:'Organise files'}],turns:0,maxTurns:32,cancelRequested:false,evaluation:false};
const action:ToolAction={id:'action1',agentId:'a',name:'file.delete',args:{path:'/workspace/old.txt'}};
beforeEach(async()=>{store=await createStore({dataDir:'memory://'});});
afterEach(async()=>{await store.close();});
describe('Action approvals',()=>{
  it('allows reads and requires approval for deletes, sends, shell and browser clicks',()=>{
    expect(actionRisk('file.read',{})).toBeNull();
    for(const name of ['file.delete','message.send','shell.exec','browser.click','mcp.external.write'])expect(actionRisk(name,{})).toBeTruthy();
  });
  it('reuses an existing pending approval without executing the action',async()=>{
    const first=await authorizeAction(store,task,action);
    const again=await authorizeAction(store,task,action);
    expect(first.allowed).toBe(false); expect(again.approval?.id).toBe(first.approval?.id);
  });
  it('scopes a one-time grant to a single action, including retries',async()=>{
    const x=await authorizeAction(store,task,action);
    await decideApproval(store,'u',x.approval!.id,'approve','once');
    expect((await authorizeAction(store,task,action)).allowed).toBe(true);
    expect((await authorizeAction(store,task,{...action,id:'another'})).allowed).toBe(false);
  });
  it('keeps room grants scoped to the room and approved target',async()=>{
    const x=await authorizeAction(store,task,action);
    await decideApproval(store,'u',x.approval!.id,'approve','session');
    expect((await authorizeAction(store,task,{...action,id:'next'})).allowed).toBe(true);
    expect((await authorizeAction(store,{...task,roomId:'other'},{...action,id:'other'})).allowed).toBe(false);
    expect((await authorizeAction(store,task,{...action,id:'different',args:{path:'/workspace/important.txt'}})).allowed).toBe(false);
  });
  it('applies permanent grants across rooms and supports revocation',async()=>{
    const x=await authorizeAction(store,task,action);
    await decideApproval(store,'u',x.approval!.id,'approve','permanent');
    expect((await authorizeAction(store,{...task,roomId:'other'},{...action,id:'next'})).allowed).toBe(true);
    const grants=await store.list<Grant>('grant','u');
    await revokeGrant(store,'u',grants[0].id);
    expect((await authorizeAction(store,task,{...action,id:'again'})).allowed).toBe(false);
  });
  it('rejects approval by another owner and preserves a denial on repeated requests',async()=>{
    const x=await authorizeAction(store,task,action);
    await expect(decideApproval(store,'other',x.approval!.id,'approve','once')).rejects.toThrow();
    await decideApproval(store,'u',x.approval!.id,'deny','once');
    await expect(decideApproval(store,'u',x.approval!.id,'approve','once')).rejects.toThrow();
    expect((await authorizeAction(store,task,action)).allowed).toBe(false);
  });
});
