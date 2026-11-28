import assert from 'node:assert/strict';
import { readFile,mkdir,writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import path from 'node:path';
const root=path.resolve(import.meta.dirname,'..');
const config=parseEnv(await readFile(path.join(root,'.data','runtime.env'),'utf8'));
const base=(process.env.ROOST_VERIFY_URL||config.ROOST_PUBLIC_URL).replace(/\/$/,'');
const origin=new URL(base).origin,results=[];
async function checked(name,fn){await fn();results.push({name,passed:true});console.log('PASS '+name);}
let cookie='';
await checked('Web page is reachable',async()=>assert.equal((await fetch(base+'/')).status,200));
await checked('Anonymous data access is rejected',async()=>assert.equal((await fetch(base+'/api/bootstrap')).status,401));
await checked('Access password creates a server session',async()=>{
  const response=await fetch(base+'/api/auth',{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({password:config.ROOST_ACCESS_PASSWORD})});
  assert.equal(response.status,200);cookie=response.headers.get('set-cookie').split(';')[0];assert.match(cookie,/^roost_en_session=/);
});
await checked('Database, Redis, browser broker and workflows are reachable',async()=>{
  const response=await fetch(base+'/api/bootstrap',{headers:{cookie}});assert.equal(response.status,200);
  const data=await response.json();assert.equal(data.authenticated,true);assert.ok(data.agents.length>=4);assert.equal(data.health.redis,true);assert.equal(data.health.workflow,true);assert.equal(data.health.sandbox,true);
  assert.equal(data.health.database,'PostgreSQL + pgvector');
});
await checked('Inngest has registered the Roost app',async()=>{
  const response=await fetch('http://127.0.0.1:8289/v0/gql',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'{ apps { id name functions { name } } }'})});
  const data=await response.json(),app=data.data.apps.find(app=>app.name==='roost');assert.ok(app);
  for(const name of ['task-runner','calendar-reminder','nightly-memory','evaluation-runner','skill-learning'])assert.ok(app.functions.some(fn=>fn.name===name),'Workflow not registered: '+name);
});
await checked('Logging out invalidates the old server session',async()=>{
  assert.equal((await fetch(base+'/api/auth',{method:'DELETE',headers:{cookie,origin}})).status,200);
  assert.equal((await fetch(base+'/api/bootstrap',{headers:{cookie}})).status,401);
});
await mkdir(path.join(root,'.data','verification'),{recursive:true});
await writeFile(path.join(root,'.data','verification','runtime.json'),JSON.stringify({at:new Date().toISOString(),base,results},null,2)+'\n');
console.log('Runtime verification complete: '+results.length+' checks.');
