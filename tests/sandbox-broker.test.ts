import { expect, it } from 'vitest';
import { request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBroker } from '../sandbox/broker.mjs';
import { createEgressProxy } from '../sandbox/egress.mjs';

it('requires broker authentication before Docker calls and rejects malformed actions',async()=>{
  let touches=0;const docker={ping:async()=>{touches++;},getImage:()=>({inspect:async()=>({})}),getNetwork:()=>({inspect:async()=>({Internal:true})})};
  const dir=await mkdtemp(join(tmpdir(),'roost-en-broker-'));
  const token='test-broker-token-at-least-24-characters';
  const broker=createBroker({docker,token,stateDir:dir});await new Promise<void>(r=>broker.server.listen(0,'127.0.0.1',r));
  const endpoint=`http://127.0.0.1:${(broker.server.address() as {port:number}).port}`;
  try{
    expect((await fetch(`${endpoint}/health`)).status).toBe(401);expect(touches).toBe(0);
    const health=await fetch(`${endpoint}/health`,{headers:{authorization:`Bearer ${token}`}});expect((await health.json()).available).toBe(true);expect(touches).toBe(1);
    const invalid=await fetch(`${endpoint}/execute`,{method:'POST',headers:{authorization:`Bearer ${token}`},body:JSON.stringify({ownerId:'../../host',name:'shell.exec'})});expect(invalid.status).toBe(400);expect(touches).toBe(1);
  }finally{await new Promise<void>(r=>broker.server.close(()=>r()));await rm(dir,{recursive:true,force:true});}
});

it('blocks metadata and loopback requests at the real egress HTTP boundary',async()=>{
  const proxy=createEgressProxy();await new Promise<void>(r=>proxy.listen(0,'127.0.0.1',r));
  const port=(proxy.address() as {port:number}).port;
  try{
    for(const target of ['http://169.254.169.254/latest/meta-data/','http://127.0.0.1:8080/health','http://10.0.0.1/']){
      const code=await new Promise<number|undefined>((resolve,reject)=>{const req=request({host:'127.0.0.1',port,path:target},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});expect(code).toBe(403);
    }
  }finally{await new Promise<void>(r=>proxy.close(()=>r()));}
});
