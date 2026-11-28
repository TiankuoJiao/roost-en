import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { createStore } from '../lib/store';
import { stamp,type Store,type Task,type McpConnection } from '../lib/types';
import { prepareAction,executeTool } from '../lib/tools';
import { actionFingerprint } from '../lib/permissions';
import { finishTurn } from '../lib/router';
let store:Store;
const task={...stamp('u','t'),roomId:'r',stack:[{agentId:'a',assignment:'test'}]} as Task;
const connection:McpConnection={...stamp('u','service'),name:'test',url:'https://example.com/mcp',enabled:true,allowedTools:['send']};
beforeEach(async()=>{store=await createStore({dataDir:'memory://'});await store.put('mcp',connection);});
afterEach(async()=>store.close());
it('invalidates approval when an external tool\'s endpoint changes',async()=>{
  const action=await prepareAction(store,task,{id:'a1',agentId:'a',name:'mcp.service.send',args:{message:'test'}});
  await store.put('mcp',{...connection,url:'https://changed.example.com/mcp'});
  const result=await executeTool(store,task,action);expect(result.ok).toBe(false);expect(result.output).toContain('configuration changed');
  const fresh=await prepareAction(store,task,{...action,id:'a2'});expect(actionFingerprint(task,fresh)).not.toBe(actionFingerprint(task,action));
});
it('replaces model-supplied connection bindings with the real configuration',async()=>{
  const action=await prepareAction(store,task,{id:'a1',agentId:'a',name:'mcp.service.send',args:{__roostConnection:'forged'}});
  expect(action.args.__roostConnection).not.toBe('forged');expect(action.args.__roostEndpoint).toBe(connection.url);
});
it('passes the child agent\'s actual file to the parent without granting access to later tasks',()=>{
  const child={...task,stack:[{agentId:'a',assignment:'Summary'},{agentId:'b',assignment:'Write a file'}]};
  const resumed=finishTurn(child,'File was written successfully',['artifact-1']);
  expect(resumed.stack).toHaveLength(1);expect(resumed.stack[0].agentId).toBe('a');
  expect(resumed.stack[0].input?.artifactIds).toEqual(['artifact-1']);
  expect(task.stack[0].input).toBeUndefined();
});
