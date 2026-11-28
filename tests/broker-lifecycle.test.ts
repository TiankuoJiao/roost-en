import { afterEach,expect,it } from 'vitest';
import { createBroker } from '../sandbox/broker.mjs';
import { sandboxIdentity } from '../sandbox/policy.mjs';
import type { Server } from 'node:http';
const closes:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const close of closes.splice(0))await close();});
const token='lifecycle-test-token-at-least-24';
function fixture(){
  const records=['alice','bob'].map(owner=>({Id:sandboxIdentity(owner,'files').name,Labels:{'roost-en.managed':'agent-v1','roost.identity':sandboxIdentity(owner,'files').hash,'roost.owner':owner,'roost.agent':'files'},State:'running'}));
  const stopped:string[]=[];
  const docker={listContainers:async()=>records.filter(x=>x.State==='running'),getContainer:(id:string)=>({inspect:async()=>{const row=records.find(x=>x.Id===id)!;return {Config:{Labels:row.Labels},State:{Running:row.State==='running'}};},stop:async()=>{stopped.push(id);records.find(x=>x.Id===id)!.State='exited';}})};
  return {docker,records,stopped};
}
async function start(server:Server){await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));closes.push(()=>new Promise(resolve=>server.close(()=>resolve())));return 'http://127.0.0.1:'+(server.address() as {port:number}).port;}
it('stops the specified owner\'s containers while preserving other owners and all workspaces',async()=>{
  const f=fixture(),broker=createBroker({docker:f.docker,token});
  expect(await broker.stopOwner('alice')).toEqual({stopped:1});
  expect(f.stopped).toEqual([sandboxIdentity('alice','files').name]);
  expect((await broker.stopOwner('alice')).stopped).toBe(0);
});
it('requires a service token and valid identity on lifecycle requests',async()=>{
  const f=fixture(),broker=createBroker({docker:f.docker,token}),base=await start(broker.server);
  expect((await fetch(base+'/lifecycle/stop-owner',{method:'POST',body:JSON.stringify({ownerId:'alice'})})).status).toBe(401);
  expect((await fetch(base+'/lifecycle/stop-owner',{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify({ownerId:'../../'})})).status).toBe(400);
  const response=await fetch(base+'/lifecycle/stop-owner',{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify({ownerId:'alice'})});
  expect(await response.json()).toMatchObject({ok:true,stopped:1});expect(f.stopped).toHaveLength(1);
});
it('tracks containers found after restart and waits for the idle deadline before stopping them',async()=>{
  const f=fixture(),broker=createBroker({docker:f.docker,token,idleMs:1000});
  const now=Date.now();expect((await broker.stopIdle(now)).stopped).toBe(0);expect(f.stopped).toHaveLength(0);
  expect((await broker.stopIdle(now+1001)).stopped).toBe(2);
});
