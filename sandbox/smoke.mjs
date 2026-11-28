// Run inside the broker container after building the actual Agent image.
// All containers/volumes touched below are created under this fresh test owner.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Docker from 'dockerode';
import { sandboxIdentity } from './policy.mjs';
const ownerId=`test-${randomUUID()}`,agentIds=['files','research'],taskId='docker-smoke';
const endpoint=process.env.ROOST_SANDBOX_URL||'http://127.0.0.1:8080',token=process.env.ROOST_SANDBOX_TOKEN;
assert(token,'Broker token must be configured');
const docker=new Docker({socketPath:process.env.DOCKER_SOCKET||'/var/run/docker.sock'});
const checks=[];
async function call(agentId,name,args,actionId=randomUUID()){
  const response=await fetch(`${endpoint}/execute`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({ownerId,agentId,taskId,actionId,name,args}),signal:AbortSignal.timeout(90000)});
  return response.json();
}
try{
  const health=await fetch(`${endpoint}/health`,{headers:{authorization:`Bearer ${token}`}}).then(r=>r.json());assert.equal(health.available,true,'Docker runtime or Agent image unavailable');
  const id=randomUUID(),args={path:'smoke.txt',content:'first'};
  assert.equal((await call('files','file.write',args,id)).ok,true,'Real container file write failed');
  assert.equal((await call('files','file.read',{path:'smoke.txt'})).output.content,'first');checks.push('real-container-file-read-write');
  assert.equal((await call('research','file.read',{path:'smoke.txt'})).ok,false,'Agent workspaces are not isolated');checks.push('cross-agent-workspace-isolation');
  const multilingual='Teamwork🌿'.repeat(12000);
  assert.equal((await call('files','file.write',{path:'unicode.txt',content:multilingual})).ok,true);
  assert((await call('files','file.read',{path:'unicode.txt'})).output.content===multilingual,'UTF-8 was corrupted across transport chunks');checks.push('large-unicode-roundtrip');
  const shell=await call('files','shell.exec',{command:'printf second > smoke.txt; node -e "process.stdout.write(String(Object.keys(process.env).some(k=>/API_KEY|SANDBOX_TOKEN/.test(k))))"'});
  assert.equal(shell.ok,true,'Real container shell failed');assert.equal(shell.output.stdout,'false','Management or model credential leaked into Agent environment');checks.push('real-shell-without-host-credentials');
  assert.equal((await call('files','file.write',args,id)).ok,true);
  assert.equal((await call('files','file.read',{path:'smoke.txt'})).output.content,'second','Duplicate action repeated a file mutation');checks.push('durable-action-deduplication');
  assert.equal((await call('files','file.read',{path:'/etc/passwd'})).ok,false);checks.push('workspace-boundary');
  const page=await call('research','browser.open',{url:'https://example.com'});
  assert.equal(page.ok,true,'Public browser access through egress proxy failed');assert.match(page.output.text,/documentation examples|Example Domain/i);checks.push('real-chromium-public-https');
  assert.equal((await call('research','browser.open',{url:'http://169.254.169.254/latest/meta-data/'})).ok,false);checks.push('metadata-blocked');
  const screenshot=await call('research','browser.screenshot',{});assert.equal(screenshot.ok,true);assert(screenshot.output.size>100);checks.push('real-browser-screenshot');
  console.log(JSON.stringify({ok:true,checks}));
}finally{
  for(const agentId of agentIds){
    const identity=sandboxIdentity(ownerId,agentId);
    try{const container=docker.getContainer(identity.name),info=await container.inspect();assert.equal(info.Config.Labels['roost.identity'],identity.hash);await container.remove({force:true});}catch(error){if(error.statusCode!==404)throw error;}
    try{const volume=docker.getVolume(identity.volume),info=await volume.inspect();assert.equal(info.Labels['roost.identity'],identity.hash);await volume.remove();}catch(error){if(error.statusCode!==404)throw error;}
  }
}
