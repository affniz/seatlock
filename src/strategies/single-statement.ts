import { randomUUID } from 'node:crypto';
import { confirmHold } from '../booking.ts';
import { pool } from '../db.ts';
import type { HoldRequest, HoldResult, Strategy } from '../types.ts';
import { fail, FREE } from './shared.ts';

// The same lock → check → write as `pessimistic`, but as ONE statement. `locked` takes the
// row locks (in id order); the hold is only inserted if every wanted seat came back locked
// and free; the UPDATE then writes exactly those rows. All or nothing, and the locks are
// held for as long as Postgres takes to run it, never across a network round trip to the app.

const CHOSEN_SEATS = `
  WITH locked AS (
    SELECT id FROM seats
     WHERE event_id = $4 AND id = ANY($3::int[]) AND ${FREE}
     ORDER BY id
     FOR UPDATE
  ), h AS (
    INSERT INTO holds (id, event_id, user_id, seat_ids, status, created_at, expires_at)
    SELECT $1, e.id, $2, $3::int[], 'active', clock_timestamp(), clock_timestamp() + e.hold_ttl
      FROM events e
     WHERE e.id = $4 AND (SELECT count(*) FROM locked) = cardinality($3::int[])
    RETURNING id, expires_at
  )
  UPDATE seats s
     SET status = 'held', hold_id = h.id, hold_expires_at = h.expires_at, version = s.version + 1
    FROM h
   WHERE s.id IN (SELECT id FROM locked)
  RETURNING s.id, h.expires_at`;

const BEST_AVAILABLE = `
  WITH locked AS (
    SELECT id FROM seats
     WHERE event_id = $4 AND ${FREE}
     ORDER BY id
     LIMIT $3
     FOR UPDATE
  ), h AS (
    INSERT INTO holds (id, event_id, user_id, seat_ids, status, created_at, expires_at)
    SELECT $1, e.id, $2, (SELECT array_agg(id ORDER BY id) FROM locked), 'active',
           clock_timestamp(), clock_timestamp() + e.hold_ttl
      FROM events e
     WHERE e.id = $4 AND (SELECT count(*) FROM locked) = $3
    RETURNING id, expires_at
  )
  UPDATE seats s
     SET status = 'held', hold_id = h.id, hold_expires_at = h.expires_at, version = s.version + 1
    FROM h
   WHERE s.id IN (SELECT id FROM locked)
  RETURNING s.id, h.expires_at`;

async function hold(req: HoldRequest): Promise<HoldResult> {
  const holdId = randomUUID();
  const { rows } = await pool().query<{ id: number; expires_at: Date }>(
    req.seatIds ? CHOSEN_SEATS : BEST_AVAILABLE,
    [holdId, req.userId, req.seatIds ?? req.quantity, req.eventId],
  );
  if (rows.length === 0) return fail(req.seatIds ? 'unavailable' : 'sold_out');
  return {
    ok: true,
    holdId,
    seatIds: rows.map((r) => r.id).sort((a, b) => a - b),
    expiresAt: rows[0].expires_at,
    attempts: 1,
  };
}

export const singleStatement: Strategy = {
  name: 'single-statement',
  summary: 'Pessimistic, but lock + check + write in one SQL statement: no locks held across round trips.',
  safe: true,
  hold,
  confirm: confirmHold,
};
