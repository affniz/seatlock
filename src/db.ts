import pg from 'pg';
import { config } from './config.ts';

export type Client = pg.PoolClient;

/** Anything you can run a query on: the pool (autocommit) or a client inside a transaction. */
export interface Queryable {
  query<R extends pg.QueryResultRow = any>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

let shared: pg.Pool | undefined;
let checkout: pg.Pool | undefined;
let poolOptions: pg.PoolConfig = {};

/** Call before the first query to size the pool differently (e.g. the sweeper needs 2 connections, not 20). */
export function configurePool(options: pg.PoolConfig): void {
  poolOptions = options;
}

const newPool = (max: number) =>
  new pg.Pool({
    connectionString: config.databaseUrl,
    max,
    // 10k users against a few dozen connections means a long queue for a connection.
    // That queue is part of the experiment, so don't time it out early.
    connectionTimeoutMillis: 120_000,
    ...poolOptions,
  });

/** Main pool: seat holds and everything else. */
export function pool(): pg.Pool {
  return (shared ??= newPool(config.poolSize));
}

/**
 * Connections reserved for confirm/release. Without this, people who already hold seats
 * and are trying to pay queue behind thousands of people refreshing a sold-out page.
 * Their holds expire in the queue and the seats churn instead of selling.
 */
export function checkoutPool(): pg.Pool {
  return (checkout ??= newPool(config.checkoutPoolSize));
}

export async function closePool(): Promise<void> {
  const pools = [shared, checkout];
  shared = checkout = undefined;
  await Promise.all(pools.map((p) => p?.end()));
}

/** Throw inside `tx()` to roll back and still return a normal value (e.g. "seat unavailable"). */
export class Rollback<T> extends Error {
  readonly value: T;
  constructor(value: T) {
    super('rollback');
    this.value = value;
  }
}

export async function tx<T>(
  fn: (c: Client) => Promise<T>,
  opts: { isolation?: 'READ COMMITTED' | 'SERIALIZABLE'; db?: pg.Pool } = {},
): Promise<T> {
  const c = await (opts.db ?? pool()).connect();
  try {
    await c.query(opts.isolation === 'SERIALIZABLE' ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN');
    const result = await fn(c);
    await c.query('COMMIT');
    return result;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    if (err instanceof Rollback) return err.value as T;
    throw err;
  } finally {
    c.release();
  }
}

export const PG = {
  deadlock: '40P01',
  serializationFailure: '40001',
  uniqueViolation: '23505',
} as const;

export const pgCode = (err: unknown): string | undefined => (err as { code?: string } | null)?.code;
