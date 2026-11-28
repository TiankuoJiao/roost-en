import { afterEach, describe, expect, it } from 'vitest';
import { createStore } from '../lib/store';
import { consolidateMemories, recordEpisode, saveSemantic, saveSkill, searchMemories } from '../lib/memory';
import type { Memory, Store } from '../lib/types';

const open: Store[] = [];
async function memoryStore() { const store = await createStore({dataDir:'memory://'}); open.push(store); return store; }
afterEach(async () => { await Promise.all(open.splice(0).map(store => store.close())); });

describe('layered memory', () => {
  it('archives episodes by day and makes source replay idempotent', async () => {
    const store = await memoryStore();
    const input = {ownerId:'alice', agentId:'research', roomId:'room-1', content:'Find primary sources', sourceIds:['message-1']};
    const first = await recordEpisode(store, input);
    const replay = await recordEpisode(store, input);
    expect(replay.id).toBe(first.id);
    expect(first.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect((await store.list<Memory>('memory','alice')).length).toBe(1);
  });

  it('does vector similarity search in pgvector while keeping owner and agent boundaries', async () => {
    const store = await memoryStore();
    const target = await saveSemantic(store, {ownerId:'alice', agentId:'research', content:'Preferred sources are original papers', sourceIds:['m1'], embedding:[1,0,0], embeddingModel:'test-model'});
    await saveSemantic(store, {ownerId:'alice', agentId:'research', content:'A separate topic', sourceIds:['m2'], embedding:[0,1,0], embeddingModel:'test-model'});
    await saveSemantic(store, {ownerId:'alice', agentId:'files', content:'Other agent secret', sourceIds:['m3'], embedding:[1,0,0], embeddingModel:'test-model'});
    await saveSemantic(store, {ownerId:'bob', agentId:'research', content:'Other owner secret', sourceIds:['m4'], embedding:[1,0,0], embeddingModel:'test-model'});
    const shared = await saveSemantic(store, {ownerId:'alice', content:'General source preference', sourceIds:['m5'], embedding:[0.9,0.1,0], embeddingModel:'test-model'});
    const results = await searchMemories(store, {ownerId:'alice', agentId:'research', query:'sources', embedding:[1,0,0], embeddingModel:'test-model', limit:2});
    expect(results.map(row=>row.id)).toEqual([target.id, shared.id]);
    expect((await store.get<Memory>('memory',target.id,'alice'))?.accessCount).toBe(1);
  });

  it('does not compare embeddings from different models or dimensions', async () => {
    const store = await memoryStore();
    await saveSemantic(store,{ownerId:'alice',content:'Space A',sourceIds:['a'],embedding:[1,0],embeddingModel:'a'});
    await saveSemantic(store,{ownerId:'alice',content:'Space B',sourceIds:['b'],embedding:[1,0,0],embeddingModel:'b'});
    const results = await searchMemories(store,{ownerId:'alice',query:'nonsense',embedding:[1,0,0],embeddingModel:'a'});
    expect(results).toEqual([]);
    await expect(saveSemantic(store,{ownerId:'alice',content:'Bad vector',sourceIds:[],embedding:[Number.NaN,1]})).rejects.toThrow();
    await expect(saveSemantic(store,{ownerId:'alice',content:'Zero vector',sourceIds:[],embedding:[0,0]})).rejects.toThrow();
  });

  it('supports lexical retrieval without silently inventing an embedding', async () => {
    const store = await memoryStore();
    const target = await saveSemantic(store,{ownerId:'alice',agentId:'research',content:'Prefer original research papers when citing evidence in reports',sourceIds:['m']});
    await saveSemantic(store,{ownerId:'alice',agentId:'files',content:'Reports folder location',sourceIds:['other']});
    const results = await searchMemories(store,{ownerId:'alice',agentId:'research',query:'original research papers'});
    expect(results.map(m=>m.id)).toEqual([target.id]);
    expect(results[0].embeddingModel).toBeUndefined();
  });

  it('stores a skill as reviewable data and never executes it on save', async () => {
    const store = await memoryStore();
    const skill = await saveSkill(store,{ownerId:'alice',agentId:'files',name:'List files',description:'Read workspace filenames',script:'print("hello")',language:'python'});
    expect(skill.kind).toBe('procedural');
    expect(skill.skill?.approved).toBe(false);
    expect(skill.skill?.script).toBe('print("hello")');
    const found = await searchMemories(store,{ownerId:'alice',agentId:'files',query:'List files'});
    expect(found[0].id).toBe(skill.id);
  });

  it('merges matching semantic facts with provenance and archives stale low-value episodes', async () => {
    const store = await memoryStore();
    const fact = await saveSemantic(store,{ownerId:'alice',content:'Use original research',sourceIds:['m1']});
    const same = await saveSemantic(store,{ownerId:'alice',content:'Use original research',sourceIds:['m2']});
    expect(same.id).toBe(fact.id);
    expect(same.sourceIds).toEqual(['m1','m2']);
    const old = await recordEpisode(store,{ownerId:'alice',content:'Transient old step',sourceIds:['old'],importance:0.05});
    await store.put('memory',{...old,createdAt:'2025-01-01T00:00:00.000Z',updatedAt:'2025-01-01T00:00:00.000Z',lastObservedAt:'2025-01-01T00:00:00.000Z',day:'2025-01-01'});
    const keep = await saveSkill(store,{ownerId:'alice',name:'Important skill',description:'Reusable',script:'print(1)',language:'python',approved:true});
    await store.put('memory',{...keep,createdAt:'2025-01-01T00:00:00.000Z',updatedAt:'2025-01-01T00:00:00.000Z'});
    const result = await consolidateMemories(store,'alice',new Date('2026-11-11T12:00:00Z'));
    expect(result.archived).toBe(1);
    expect((await store.get<Memory>('memory',old.id,'alice'))?.archived).toBe(true);
    expect((await store.get<Memory>('memory',keep.id,'alice'))?.archived).toBe(false);
  });

  it('has an actual pgvector index and retrieves a default-size embedding', async () => {
    const store=await createStore({dataDir:'memory://'});open.push(store);
    const embedding=Array.from({length:1536},(_,index)=>index===0 ? 1 : 0);
    const memory=await saveSemantic(store,{ownerId:'alice',content:'Indexed semantic fact',sourceIds:['source'],embedding,embeddingModel:'default'});
    const indexes=await store.query<{indexdef:string}>("SELECT indexdef FROM pg_indexes WHERE indexname='roost_memory_vectors_1536_hnsw'");
    expect(indexes.rows[0].indexdef).toContain('hnsw');
    expect((await searchMemories(store,{ownerId:'alice',query:'',embedding,embeddingModel:'default'}))[0].id).toBe(memory.id);
  });

  it('consolidates duplicate facts without double-counting accesses across concurrent runs', async () => {
    const store=await memoryStore();
    const first=await saveSemantic(store,{ownerId:'alice',content:'Reusable fact',sourceIds:['a']});
    await store.put('memory',{...first,id:'zz-imported-duplicate',sourceIds:['b'],accessCount:3});
    await Promise.all([consolidateMemories(store,'alice'),consolidateMemories(store,'alice')]);
    const active=(await store.list<Memory>('memory','alice')).filter(memory=>!memory.archived);
    expect(active).toHaveLength(1);
    expect(active[0].accessCount).toBe(3);
    expect(active[0].sourceIds.sort()).toEqual(['a','b']);
  });

  it('rejects source IDs fabricated by semantic extraction', async () => {
    const store=await memoryStore();
    await recordEpisode(store,{ownerId:'alice',agentId:'research',content:'Observed task event',sourceIds:['m1']});
    await expect(consolidateMemories(store,'alice',new Date(),{extractSemantic:async()=>[{content:'Fabricated conclusion',sourceIds:['not-provided']}]})).rejects.toThrow(/ungrounded/);
    expect((await store.list<Memory>('memory','alice')).filter(memory=>memory.kind==='semantic')).toEqual([]);
  });
});
