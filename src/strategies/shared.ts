import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Queryable } from '../db.ts';
import type { HoldFailReason, HoldRequest, HoldResult } from '../types.ts';

/**
 * A seat is free if nobody holds it or the hold has run out. Every strategy uses this
 * predicate, so the TTL is enforced exactly, at read time, by the database's clock.
 * The sweeper is housekeeping, not correctness.
 */
export const FREE = `(status = 'available' OR (status = 'held' AND hold_expires_at <= clock_timestamp()))`;

/**
 * Creates the hold row and points the seats at it, in one statement. It does NOT check
 * that the seats are free: making sure of that is the whole job of each strategy.
 */
const WRITE_HOLD = `
  WITH h AS (
    INSERT INTO holds (id, event_id, user_id, seat_ids, status, created_at, expires_at)
    SELECT $1, e.id, $2, $3::int[], 'active', clock_timestamp(), clock_timestamp() + e.hold_ttl
      FROM events e
     WHERE e.id = $4
    RETURNING id, expires_at
  )
  UPDATE seats s
     SET status = 'held', hold_id = h.id, hold_expires_at = h.expires_at, version = s.version + 1
    FROM h
   WHERE s.id = ANY($3::int[]) AND s.event_id = $4
  RETURNING s.id, h.expires_at`;

export async function writeHold(
  db: Queryable,
  req: HoldRequest,
  seatIds: number[],
): Promise<{ holdId: string; expiresAt: Date }> {
  const holdId = randomUUID();
  const { rows } = await db.query<{ id: number; expires_at: Date }>(WRITE_HOLD, [
    holdId,
    req.userId,
    seatIds,
    req.eventId,
  ]);
  if (rows.length !== seatIds.length) throw new Error(`hold wrote ${rows.length}/${seatIds.length} seats`);
  return { holdId, expiresAt: rows[0].expires_at };
}

/**
 * The read half of read-check-write, with no locking at all. Returns the seats to take or
 * why not. On its own this is a race: by the time you write, the answer may be stale.
 */
export async function findFreeSeats(db: Queryable, req: HoldRequest): Promise<number[] | HoldFailReason> {
  if (req.seatIds) {
    const { rows } = await db.query<{ id: number; free: boolean }>(
      `SELECT id, ${FREE} AS free FROM seats WHERE event_id = $1 AND id = ANY($2::int[])`,
      [req.eventId, req.seatIds],
    );
    if (rows.length !== req.seatIds.length) return 'invalid';
    return rows.every((r) => r.free) ? req.seatIds : 'unavailable';
  }
  const { rows } = await db.query<{ id: number }>(
    `SELECT id FROM seats WHERE event_id = $1 AND ${FREE} ORDER BY id LIMIT $2`,
    [req.eventId, req.quantity],
  );
  return rows.length === req.quantity ? rows.map((r) => r.id) : 'sold_out';
}

export const fail = (reason: HoldFailReason, attempts = 1): HoldResult => ({ ok: false, reason, attempts });

/** Full-jitter exponential backoff between retries, capped at 200ms. */
export const backoff = (attempt: number) => sleep(Math.random() * Math.min(200, 4 * 2 ** attempt));
