import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createStore } from '../lib/store';
import { stamp, type Entity, type Store } from '../lib/types';

const open: Store[] = [];
async function memoryStore() { const store = await createStore({ dataDir: 'memory://' }); open.push(store); return store; }
afterEach(async () => { await Promise.all(open.splice(0).map(store => store.close())); });

describe('owner-scoped persistent store', () => {
  it('isolates reads and lists and rejects overwriting another owner’s entity', async () => {
    const store = await memoryStore();
    await store.put('settings', { ...stamp('alice', 'shared-id'), value: 'private' });
    expect(await store.get('settings', 'shared-id', 'bob')).toBeNull();
    expect(await store.list('settings', 'bob')).toEqual([]);
    await expect(store.put('settings', { ...stamp('bob', 'shared-id'), value: 'overwrite' })).rejects.toThrow(/owner/i);
    await expect(store.mutate('settings', 'shared-id', 'bob', () => ({...stamp('bob', 'shared-id')}))).rejects.toThrow(/owner/i);
    await store.remove('settings', 'shared-id', 'bob');
    expect((await store.get<Entity & { value: string }>('settings', 'shared-id', 'alice'))?.value).toBe('private');
  });

  it('serializes concurrent read-modify-write operations without dropping increments', async () => {
    const store = await memoryStore();
    type Counter = Entity & { count: number };
    await store.put('settings', {...stamp('alice', 'counter'), count: 0});
    await Promise.all(Array.from({length: 40}, () => store.mutate<Counter>('settings', 'counter', 'alice', row => ({...row!, count: row!.count + 1}))));
    expect((await store.get<Counter>('settings', 'counter', 'alice'))?.count).toBe(40);
  });

  it('rolls back callbacks that fail and treats null as no write', async () => {
    const store = await memoryStore();
    await store.put('settings', {...stamp('alice', 'record'), value: 1});
    await expect(store.mutate('settings', 'record', 'alice', () => { throw new Error('abort'); })).rejects.toThrow('abort');
    await store.mutate('settings', 'record', 'alice', () => null);
    expect((await store.get<Entity & {value: number}>('settings', 'record', 'alice'))?.value).toBe(1);
    await expect(store.mutate('settings', 'record', 'alice', () => stamp('alice', 'different-id'))).rejects.toThrow(/identity/i);
  });

  it('persists data across close and reopen and orders by creation time', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'roost-store-'));
    let first: Store|undefined; let second: Store|undefined;
    try {
      first = await createStore({dataDir: dir});
      await first.put('settings', {...stamp('alice', 'later'), createdAt:'2026-11-11T12:00:00.000Z'});
      await first.put('settings', {...stamp('alice', 'earlier'), createdAt:'2026-11-10T12:00:00.000Z'});
      await first.close(); first = undefined;
      second = await createStore({dataDir: dir});
      expect((await second.list('settings', 'alice')).map(row => row.id)).toEqual(['earlier', 'later']);
    } finally { await first?.close(); await second?.close(); await rm(dir, {recursive:true, force:true}); }
  });

  it('rejects invalid entity identity and timestamps before persisting', async () => {
    const store = await memoryStore();
    await expect(store.put('settings', {...stamp('', 'empty-owner')})).rejects.toThrow();
    await expect(store.put('settings', {...stamp('alice', 'invalid-time'), updatedAt:'yesterday'})).rejects.toThrow();
    expect(await store.list('settings', 'alice')).toEqual([]);
  });

  it('uses an explicit isolated dataDir even when production DATABASE_URL exists', async () => {
    const old = process.env.DATABASE_URL;
    process.env.DATABASE_URL='postgresql://unreachable.invalid:65534/never-connect';
    try {
      const store=await memoryStore();
      await store.put('settings',{...stamp('isolated','record')});
      expect(await store.get('settings','record','isolated')).not.toBeNull();
    } finally { if(old===undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL=old; }
  });
});

describe('real PostgreSQL integration', () => {
  it.runIf(!!process.env.ROOST_TEST_DATABASE_URL)('coordinates independent database connections and uses pgvector', async () => {
    const ownerId=`integration-${randomUUID()}`;
    const databaseUrl=process.env.ROOST_TEST_DATABASE_URL!;
    const [a,b]=await Promise.all([createStore({databaseUrl}),createStore({databaseUrl})]);
    type Counter=Entity & {count:number};
    const id=`counter-${randomUUID()}`;
    try {
      await a.put('settings',{...stamp(ownerId,id),count:0});
      await Promise.all(Array.from({length:40},(_,i)=>(i%2 ? a : b).mutate<Counter>('settings',id,ownerId,row=>({...row!,count:row!.count+1}))));
      expect((await b.get<Counter>('settings',id,ownerId))?.count).toBe(40);
      const {saveSemantic,searchMemories}=await import('../lib/memory');
      const vector=Array.from({length:1536},(_,i)=>i===0 ? 1 : 0);
      const memory=await saveSemantic(a,{ownerId,content:'Independent connection vector retrieval',sourceIds:['integration'],embedding:vector,embeddingModel:'integration'});
      expect((await searchMemories(b,{ownerId,query:'',embedding:vector,embeddingModel:'integration'}))[0]?.id).toBe(memory.id);
      const extension=await a.query<{extname:string}>("SELECT extname FROM pg_extension WHERE extname='vector'");
      expect(extension.rows[0]?.extname).toBe('vector');
    } finally {
      await a.query('DELETE FROM roost_entities WHERE owner_id=$1',[ownerId]);
      await Promise.all([a.close(),b.close()]);
    }
  });
});
