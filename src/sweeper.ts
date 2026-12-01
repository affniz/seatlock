import { pool } from './db.ts';

/**
 * Housekeeping for expired holds. Correctness doesn't depend on this: every hold query
 * already treats an expired hold as free. Without it, though, seat maps and dashboards
 * would show expired holds as "held", and the holds table would never reach a final state.
 *
 * Two separate statements, each touching one table. Doing both in one transaction would lock
 * seats then holds, while confirm locks holds then seats: a deadlock waiting to happen.
 * SKIP LOCKED means the sweeper never queues behind live checkout traffic; it just picks
 * up what it skipped on the next pass.
 */
export async function sweepOnce(): Promise<{ seatsFreed: number; holdsExpired: number }> {
  const seats = await pool().query(
    `WITH victims AS (
       SELECT id FROM seats
        WHERE status = 'held' AND hold_expires_at <= clock_timestamp()
        ORDER BY id LIMIT 5000
        FOR UPDATE SKIP LOCKED
     )
     UPDATE seats s
        SET status = 'available', hold_id = NULL, hold_expires_at = NULL, version = s.version + 1
       FROM victims v
      WHERE s.id = v.id`,
  );
  const holds = await pool().query(
    `UPDATE holds SET status = 'expired', ended_at = expires_at
      WHERE id IN (
        SELECT id FROM holds
         WHERE status = 'active' AND expires_at <= clock_timestamp()
         LIMIT 5000
         FOR UPDATE SKIP LOCKED
      )`,
  );
  return { seatsFreed: seats.rowCount ?? 0, holdsExpired: holds.rowCount ?? 0 };
}

export function startSweeper(intervalMs: number): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const loop = async () => {
    try {
      await sweepOnce();
    } catch (err) {
      console.error('[sweeper]', (err as Error).message);
    }
    if (!stopped) timer = setTimeout(loop, intervalMs);
  };
  timer = setTimeout(loop, intervalMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
