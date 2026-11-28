import { afterEach,beforeEach,expect,it } from 'vitest';
import { authenticate,issueSession,revokeSession,COOKIE,checkOrigin,publicError } from '../lib/auth';
import { createStore } from '../lib/store';
import { updateSettings } from '../lib/config';
import type { Store } from '../lib/types';
let store:Store;
beforeEach(async()=>{store=await createStore({dataDir:'memory://'});});
afterEach(async()=>store.close());
const request=(token:string)=>new Request('http://localhost/api/test',{headers:{cookie:COOKIE+'='+token}});
it('revokes even a copied cookie on sign-out',async()=>{
  const token=await issueSession(store);expect(await authenticate(request(token),store)).toBe('personal');
  await revokeSession(request(token),store);await expect(authenticate(request(token),store)).rejects.toMatchObject({status:401});
  const next=await issueSession(store);expect(await authenticate(request(next),store)).toBe('personal');
});
it('rejects forged signatures and missing cookies',async()=>{
  const token=await issueSession(store);await expect(authenticate(request(token+'x'),store)).rejects.toMatchObject({status:401});
  await expect(authenticate(new Request('http://localhost'),store)).rejects.toMatchObject({status:401});
});
it('blocks cross-origin writes',()=>{expect(()=>checkOrigin(new Request('http://localhost/api',{method:'POST',headers:{origin:'https://other.invalid'}}))).toThrow('origin');});
it('rejects model endpoints that could expose credentials to the client',async()=>{
  for(const baseUrl of ['https://user:secret@example.com/v1','https://example.com/v1?token=secret'])await expect(updateSettings(store,'personal',{baseUrl})).rejects.toThrow('API key field');
});
it('retains task identifiers while redacting secrets from errors',()=>{
  expect(publicError(new Error('task-123abc failed'))).toBe('task-123abc failed');
  expect(publicError(new Error('key sk-secret123 failed'))).toBe('key [Secret redacted] failed');
});
