import { Pool, PoolClient, types } from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from './config';

types.setTypeParser(1082, (v) => v); // date stays 'YYYY-MM-DD'
types.setTypeParser(1700, (v) => Number(v)); // numeric(14,2) fits a double

export const pool = new Pool({ connectionString: env.databaseUrl, max: 20 });
export type Db = Pool | PoolClient;

export async function query<T = any>(sql: string, params: unknown[] = [], db: Db = pool): Promise<T[]> {
  return (await db.query(sql, params)).rows as T[];
}
export async function one<T = any>(sql: string, params: unknown[] = [], db: Db = pool): Promise<T | undefined> {
  return (await query<T>(sql, params, db))[0];
}
export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

export const audit = (db: Db, a: { circleId?: string | null; actorId: string | null; action: string; entityType: string; entityId: string; detail?: unknown }) =>
  db.query('INSERT INTO audit_log (circle_id, actor_id, action, entity_type, entity_id, detail) VALUES ($1,$2,$3,$4,$5,$6)', [
    a.circleId ?? null, a.actorId, a.action, a.entityType, a.entityId, a.detail ? JSON.stringify(a.detail) : null,
  ]);

export const graphEvent = (db: Db, kind: 'membership' | 'referral' | 'note', circleId: string, entityId: string) =>
  db.query('INSERT INTO graph_events (kind, circle_id, entity_id) VALUES ($1,$2,$3)', [kind, circleId, entityId]);

export async function migrate() {
  const dir = path.join(__dirname, '../migrations');
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(727001)');
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
    for (const name of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      if ((await c.query('SELECT 1 FROM schema_migrations WHERE name=$1', [name])).rowCount) continue;
      await c.query('BEGIN');
      try {
        await c.query(await readFile(path.join(dir, name), 'utf8'));
        await c.query('INSERT INTO schema_migrations VALUES ($1)', [name]);
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      }
    }
  } finally {
    await c.query('SELECT pg_advisory_unlock(727001)');
    c.release();
  }
}
