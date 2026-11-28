import { connectDatabase, migrateDatabase, type Database, type DatabaseOptions, type Queryable, type QueryResult } from './db';
import { LeaseLostError,type Entity,type EntityKind,type Memory,type Store,type StoreGuard } from './types';

const kinds = new Set<EntityKind>(['agent','room','message','task','approval','grant','action','trace','artifact','memory','calendar','mcp','evaluation','outbox','settings','skill_learning']);
function assertKey(kind: EntityKind, id: string, ownerId: string) {
  if (!kinds.has(kind) || typeof id !== 'string' || !id.trim() || id.length > 250 || id.includes('\0') || typeof ownerId !== 'string' || !ownerId.trim() || ownerId.length > 250 || ownerId.includes('\0')) {
    throw new Error('Invalid entity identity');
  }
}
function assertEntity(kind: EntityKind, entity: Entity) {
  assertKey(kind, entity.id, entity.ownerId);
  for (const value of [entity.createdAt,entity.updatedAt]) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value))) throw new Error('Invalid entity timestamp');
  }
  const serialized = JSON.stringify(entity);
  if (Buffer.byteLength(serialized) > 4_000_000) throw new Error('Entity is too large');
}

export function vectorLiteral(embedding: number[]): string {
  if (!Array.isArray(embedding) || !embedding.length || embedding.length > 16000 || embedding.some(value => typeof value !== 'number' || !Number.isFinite(value)) || !embedding.some(value => value !== 0)) {
    throw new Error('Embedding must contain finite numbers and a non-zero vector');
  }
  return `[${embedding.join(',')}]`;
}
export interface VectorSearch {
  ownerId: string; agentId?: string; embedding: number[]; model: string; limit: number;
}

export class DatabaseStore implements Store {
  private closed = false;
  constructor(readonly database: Database,private readonly guard?:StoreGuard) {}
  withGuard(guard:StoreGuard):DatabaseStore {return new DatabaseStore(this.database,guard);}
  private async assertGuard(tx:Queryable,ownerId:string){
    if(!this.guard)return;
    const guard=this.guard;
    if(ownerId!==guard.ownerId)throw new LeaseLostError();
    // Acquisition, renewal, release and guarded writes all take this same lock.
    // Checking inside the write transaction closes the check-then-write race.
    await this.lock(tx,'settings',guard.leaseId);
    const result=await tx.query<{data:Entity&{token:string;fence:number;expiresAt:number}}>(
      'SELECT data FROM roost_entities WHERE kind=$1 AND id=$2 AND owner_id=$3 FOR UPDATE',
      ['settings',guard.leaseId,guard.ownerId]);
    const current=result.rows[0]?.data;
    if(!current||current.token!==guard.token||current.fence!==guard.fence||current.expiresAt<=Date.now())throw new LeaseLostError();
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> { return this.database.query<T>(sql, params); }
  async listOwners(): Promise<string[]> {
    const result = await this.database.query<{owner_id:string}>('SELECT DISTINCT owner_id FROM roost_entities ORDER BY owner_id');
    return result.rows.map(row => row.owner_id);
  }
  async get<T extends Entity>(kind: EntityKind, id: string, ownerId: string): Promise<T|null> {
    assertKey(kind,id,ownerId);
    const result = await this.database.query<{data:T}>('SELECT data FROM roost_entities WHERE kind=$1 AND id=$2 AND owner_id=$3',[kind,id,ownerId]);
    return result.rows[0]?.data ?? null;
  }
  async list<T extends Entity>(kind: EntityKind, ownerId: string): Promise<T[]> {
    assertKey(kind,'list',ownerId);
    const result = await this.database.query<{data:T}>('SELECT data FROM roost_entities WHERE kind=$1 AND owner_id=$2 ORDER BY created_at,id',[kind,ownerId]);
    return result.rows.map(row => row.data);
  }
  private async lock(tx: Queryable, kind: EntityKind, id: string) {
    // PostgreSQL row locks do not cover an absent row. This transaction-scoped lock
    // serializes create-or-modify for the same key too; hash collisions only serialize.
    if (this.database.dialect === 'postgres') await tx.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[kind,id]);
  }
  private async write<T extends Entity>(tx: Queryable, kind: EntityKind, entity: T): Promise<T> {
    assertEntity(kind,entity);
    const result = await tx.query<{data:T}>(`INSERT INTO roost_entities(kind,id,owner_id,data,created_at,updated_at)
      VALUES($1,$2,$3,$4::jsonb,$5::timestamptz,$6::timestamptz)
      ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data,created_at=excluded.created_at,updated_at=excluded.updated_at
      WHERE roost_entities.owner_id=excluded.owner_id RETURNING data`,
      [kind,entity.id,entity.ownerId,JSON.stringify(entity),entity.createdAt,entity.updatedAt]);
    if (!result.rows[0]) throw new Error('Entity owner mismatch');
    return result.rows[0].data;
  }
  async put<T extends Entity>(kind: EntityKind, entity: T): Promise<T> {
    assertEntity(kind,entity);
    return this.database.transaction(async tx => {
      await this.assertGuard(tx,entity.ownerId);
      await this.lock(tx,kind,entity.id);
      return this.write(tx,kind,entity);
    });
  }
  async remove(kind: EntityKind, id: string, ownerId: string): Promise<void> {
    assertKey(kind,id,ownerId);
    await this.database.transaction(async tx => {
      await this.assertGuard(tx,ownerId);
      await this.lock(tx,kind,id);
      await tx.query('DELETE FROM roost_entities WHERE kind=$1 AND id=$2 AND owner_id=$3',[kind,id,ownerId]);
    });
  }
  async mutate<T extends Entity>(kind: EntityKind, id: string, ownerId: string, fn: (value:T|null)=>T|null): Promise<T|null> {
    assertKey(kind,id,ownerId);
    return this.database.transaction(async tx => {
      await this.assertGuard(tx,ownerId);
      await this.lock(tx,kind,id);
      const existing = await tx.query<{owner_id:string;data:T}>('SELECT owner_id,data FROM roost_entities WHERE kind=$1 AND id=$2 FOR UPDATE',[kind,id]);
      if (existing.rows[0] && existing.rows[0].owner_id !== ownerId) throw new Error('Entity owner mismatch');
      const value = fn(existing.rows[0]?.data ?? null);
      if (value === null) return null;
      if (value.id !== id || value.ownerId !== ownerId) throw new Error('Mutation cannot change entity identity');
      return this.write(tx,kind,value);
    });
  }
  async setMemoryVector(memoryId:string,ownerId:string,embedding:number[],model:string):Promise<void> {
    const literal = vectorLiteral(embedding);
    if (!model.trim() || model.length > 200) throw new Error('Embedding model is required');
    await this.database.transaction(async tx => {
      await this.assertGuard(tx,ownerId);
      await this.lock(tx,'memory',memoryId);
      const result = await tx.query<{data:Memory}>('SELECT data FROM roost_entities WHERE kind=$1 AND id=$2 AND owner_id=$3 FOR UPDATE',['memory',memoryId,ownerId]);
      const memory = result.rows[0]?.data;
      if (!memory || memory.kind !== 'semantic') throw new Error('Semantic memory not found for owner');
      await tx.query(`INSERT INTO roost_memory_vectors(memory_id,owner_id,agent_id,model,dimensions,embedding)
        VALUES($1,$2,$3,$4,$5,$6::vector)
        ON CONFLICT(memory_id) DO UPDATE SET model=excluded.model,dimensions=excluded.dimensions,
          embedding=excluded.embedding,agent_id=excluded.agent_id,updated_at=now()
        WHERE roost_memory_vectors.owner_id=excluded.owner_id`,
        [memoryId,ownerId,memory.agentId ?? null,model,embedding.length,literal]);
      await this.write(tx,'memory',{...memory,embeddingModel:model,updatedAt:new Date().toISOString()});
    });
  }
  async searchMemoryVectors(input:VectorSearch):Promise<Memory[]> {
    const literal = vectorLiteral(input.embedding);
    const limit = Math.max(1,Math.min(100,Math.floor(input.limit)));
    const dimensions = input.embedding.length;
    const distance = dimensions === 1536 ? '(v.embedding::vector(1536)) <=> ($4::vector(1536))' : 'v.embedding <=> $4::vector';
    const result = await this.database.query<{data:Memory}>(`SELECT e.data FROM roost_memory_vectors v
      JOIN roost_entities e ON e.kind='memory' AND e.id=v.memory_id AND e.owner_id=v.owner_id
      WHERE v.owner_id=$1 AND (v.agent_id IS NULL OR v.agent_id=$2) AND v.model=$3
        AND v.dimensions=$5 AND COALESCE((e.data->>'archived')::boolean,false)=false
      ORDER BY ${distance},e.created_at DESC,e.id LIMIT $6`,
      [input.ownerId,input.agentId ?? null,input.model,literal,dimensions,limit]);
    return result.rows.map(row => row.data);
  }
  async close():Promise<void> { if (!this.closed) { this.closed=true; await this.database.close(); } }
}

export async function createStore(options:DatabaseOptions = {}):Promise<DatabaseStore> {
  const database = await connectDatabase(options);
  try { await migrateDatabase(database); return new DatabaseStore(database); }
  catch(error) { await database.close(); throw error; }
}
const globals = globalThis as typeof globalThis & {__roostStore?:Promise<DatabaseStore>};
export async function getStore():Promise<DatabaseStore> {
  globals.__roostStore ??= createStore().catch(error => { delete globals.__roostStore; throw error; });
  return globals.__roostStore;
}
