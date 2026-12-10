import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';
import { createMockDb } from './mock.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: 10,
      connectionTimeoutMillis: 15000,
    });

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

let db: NodePgDatabase<typeof schema>;
const hasSqlConfig = Boolean(
  process.env['SQL_HOST']?.trim() && process.env['SQL_DB_NAME']?.trim()
);

if (hasSqlConfig) {
  try {
    const pool = createPool();
    db = drizzle(pool, { schema });
  } catch (err) {
    console.warn('[AI Studio] Database not connected — using in-memory mock', err);
    db = createMockDb() as unknown as NodePgDatabase<typeof schema>;
  }
} else {
  console.warn('[AI Studio] SQL_HOST not set — using in-memory mock database');
  db = createMockDb() as unknown as NodePgDatabase<typeof schema>;
}

export { db };
