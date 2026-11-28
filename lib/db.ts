import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export interface QueryResult<T> { rows: T[]; rowCount: number }
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  execute(sql: string): Promise<void>;
}
export interface Database extends Queryable {
  dialect: 'postgres'|'pglite';
  transaction<T>(fn: (transaction: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
export interface DatabaseOptions { databaseUrl?: string; dataDir?: string }

/** SQL always stays server-side; callers must enforce owner boundaries. */
export async function connectDatabase(options: DatabaseOptions = {}): Promise<Database> {
  // Explicit test/development storage must never accidentally use production data.
  const databaseUrl = options.databaseUrl ?? (options.dataDir === undefined ? process.env.DATABASE_URL : undefined);
  if (databaseUrl) {
    const { Pool } = await import('pg');
    const pool = new Pool({connectionString: databaseUrl, max: 8, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000});
    const adapter = (client: Pick<import('pg').PoolClient, 'query'>): Queryable => ({
      async query<T>(sql: string, params: unknown[] = []) {
        const result = await client.query(sql, params);
        return {rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length};
      },
      async execute(sql: string) { await client.query(sql); },
    });
    return {
      dialect: 'postgres', ...adapter(pool),
      async transaction<T>(fn: (transaction: Queryable) => Promise<T>) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await fn(adapter(client));
          await client.query('COMMIT');
          return result;
        } catch (error) { await client.query('ROLLBACK'); throw error; }
        finally { client.release(); }
      },
      async close() { await pool.end(); },
    };
  }
  if (process.env.NODE_ENV === 'production' && process.env.ROOST_ALLOW_EMBEDDED_DB !== '1' && !options.dataDir) {
    throw new Error('Production requires DATABASE_URL. PGlite supports single-process development and isolated tests.');
  }
  const directory = options.dataDir ?? process.env.ROOST_DATA_DIR ?? resolve(process.cwd(), '.data', 'postgres');
  if (directory !== 'memory://') await mkdir(directory, {recursive:true});
  const [{PGlite}, {vector}] = await Promise.all([import('@electric-sql/pglite'), import('@electric-sql/pglite-pgvector')]);
  const pg = new PGlite(directory, {extensions: {vector}});
  await pg.waitReady;
  type PGliteQueryable = Pick<import('@electric-sql/pglite').PGlite, 'query'|'exec'>;
  const adapter = (client: PGliteQueryable): Queryable => ({
    async query<T>(sql: string, params: unknown[] = []) {
      const result = await client.query<T>(sql, params);
      return {rows: result.rows, rowCount: result.affectedRows ?? result.rows.length};
    },
    async execute(sql: string) { await client.exec(sql); },
  });
  return {
    dialect: 'pglite', ...adapter(pg),
    async transaction<T>(fn: (transaction: Queryable) => Promise<T>) {
      return pg.transaction(tx => fn(adapter(tx)));
    },
    async close() { await pg.close(); },
  };
}

export async function migrateDatabase(db: Database): Promise<void> {
  const schemaPath = resolve(/* turbopackIgnore: true */ process.env.ROOST_SCHEMA_PATH ?? resolve(process.cwd(), 'lib', 'schema.sql'));
  const schema = await readFile(/* turbopackIgnore: true */ schemaPath, 'utf8');
  await db.transaction(async tx => {
    if (db.dialect === 'postgres') await tx.query('SELECT pg_advisory_xact_lock(192001117)');
    await tx.execute(schema);
  });
}
