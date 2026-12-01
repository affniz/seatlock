const env = process.env;

export const config = {
  databaseUrl: env.DATABASE_URL ?? 'postgres://seatlock:seatlock@localhost:54400/seatlock',
  port: Number(env.PORT ?? 4100),
  /** App server processes. More than one is the realistic case, and it's what breaks in-process locks. */
  workers: Number(env.WORKERS ?? 4),
  /** Postgres connections per worker process. */
  poolSize: Number(env.PG_POOL_SIZE ?? 20),
  /** Extra connections per worker reserved for confirm/release, so checkout never queues behind holds. */
  checkoutPoolSize: Number(env.PG_CHECKOUT_POOL_SIZE ?? 5),
  defaultStrategy: env.STRATEGY ?? 'pessimistic',
  sweepIntervalMs: Number(env.SWEEP_INTERVAL_MS ?? 1000),
};
