import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeSandboxTool, sandboxStatus } from '../lib/sandbox';
import { containerConfig, safeWorkspacePath, validateAction } from '../sandbox/policy.mjs';
import { ActionJournal } from '../sandbox/journal.mjs';

const cleanup: (()=>Promise<unknown>)[] = [];
afterEach(async()=>{vi.unstubAllEnvs(); for(const fn of cleanup.splice(0)) await fn();});
async function temp() {const path=await mkdtemp(join(tmpdir(),'roost-tools-'));cleanup.push(()=>rm(path,{recursive:true,force:true}));return path;}
async function listen(server:Server) {await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));cleanup.push(()=>new Promise<void>(r=>server.close(()=>r())));return `http://127.0.0.1:${(server.address() as {port:number}).port}`;}
const action={ownerId:'alice',agentId:'files',taskId:'task-1',actionId:'action-1',name:'file.write',args:{path:'report.txt',content:'hello'}};

describe('isolated sandbox protocol',()=>{
  it('does not silently run tools on the application host',async()=>{
    vi.stubEnv('ROOST_SANDBOX_URL','');vi.stubEnv('ROOST_SANDBOX_TOKEN','');
    expect((await sandboxStatus()).available).toBe(false);
    const result=await executeSandboxTool(action);expect(result.ok).toBe(false);expect(JSON.stringify(result)).toMatch(/not configured/i);
  });
  it('sends an authenticated owner-scoped stable action to the broker',async()=>{
    let seen:unknown;let auth='';
    const server=createServer(async(req,res)=>{auth=String(req.headers.authorization);let raw='';for await(const part of req)raw+=part;seen=JSON.parse(raw);res.setHeader('content-type','application/json');res.end(JSON.stringify({ok:true,output:{path:'report.txt'}}));});
    vi.stubEnv('ROOST_SANDBOX_URL',await listen(server));vi.stubEnv('ROOST_SANDBOX_TOKEN','test-broker-token');
    expect((await executeSandboxTool(action)).ok).toBe(true);expect(seen).toEqual(action);expect(auth).toBe('Bearer test-broker-token');
  });
  it('rejects malformed actions before dispatch',()=>{
    expect(()=>validateAction({...action,ownerId:'../../'})).toThrow();
    expect(()=>validateAction({...action,name:'docker.exec'})).toThrow();
    expect(()=>validateAction({...action,name:'shell.exec',args:{command:'x',timeoutMs:99999999}})).toThrow();
  });
  it('uses one nonprivileged named volume/container per owner and agent',()=>{
    const a=containerConfig('alice','files'),b=containerConfig('bob','files'),c=containerConfig('alice','research');
    expect(a.name).not.toBe(b.name);expect(a.name).not.toBe(c.name);
    expect(a.User).toBe('10001:10001');expect(a.HostConfig.CapDrop).toContain('ALL');expect(a.HostConfig.Privileged).toBe(false);
    expect(a.HostConfig.ReadonlyRootfs).toBe(true);expect(a.HostConfig.Memory).toBeGreaterThan(0);expect(a.HostConfig.PidsLimit).toBeGreaterThan(0);
    expect(a.HostConfig.Mounts).toHaveLength(1);expect(a.HostConfig.Mounts[0].Type).toBe('volume');expect(a.HostConfig.Mounts[0].Target).toBe('/workspace');
    expect(JSON.stringify(a)).not.toMatch(/docker\.sock|OPENAI_API_KEY|hostPath/);
  });
  it('blocks traversal and symlink escape while allowing new nested files',async()=>{
    const root=await temp();const outside=await temp();await mkdir(join(root,'nested'));
    expect(await safeWorkspacePath(root,'nested/report.txt',true)).toBe(join(root,'nested','report.txt'));
    await expect(safeWorkspacePath(root,'../escape.txt',true)).rejects.toThrow();
    await expect(safeWorkspacePath(root,'/etc/passwd')).rejects.toThrow();
    await symlink(outside,join(root,'escape'),'junction');
    await expect(safeWorkspacePath(root,'escape/secret.txt',true)).rejects.toThrow();
  });
  it('does not repeat an interrupted write after broker restart',async()=>{
    const path=await temp();const journal=new ActionJournal(path);let executions=0;
    await journal.markStarted(action);
    const restarted=new ActionJournal(path);
    const result=await restarted.execute(action,async()=>{executions++;return {ok:true,output:'written'};});
    expect(executions).toBe(0);expect(result.uncertain).toBe(true);
  });
  it('reuses a completed action and rejects changed arguments for the same ID',async()=>{
    const journal=new ActionJournal(await temp());let executions=0;
    const execute=async()=>{executions++;return {ok:true,output:'written'};};
    expect(await journal.execute(action,execute)).toEqual(await journal.execute(action,execute));expect(executions).toBe(1);
    await expect(journal.execute({...action,args:{path:'other.txt',content:'different'}},execute)).rejects.toThrow(/changed|conflict/i);
  });
  it('serializes duplicate concurrent calls before mutation',async()=>{
    const journal=new ActionJournal(await temp());let executions=0;
    const execute=async()=>{executions++;await new Promise(r=>setTimeout(r,25));return {ok:true,output:'written'};};
    await Promise.all([journal.execute(action,execute),journal.execute(action,execute)]);expect(executions).toBe(1);
  });
});
