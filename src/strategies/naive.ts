import { checkoutPool, pool, PG, pgCode } from '../db.ts';
import type { ConfirmResult, Strategy } from '../types.ts';
import { fail, findFreeSeats, writeHold } from './shared.ts';

/**
 * What most people write first: read the seats, check them in application code, write.
 * Each statement is atomic, but nothing stops another request from reading "available"
 * in the gap between our read and our write. Both then "win".
 */
export const naive: Strategy = {
  name: 'naive',
  summary: 'Read, check in app code, write. No locks, no transaction.',
  safe: false,

  async hold(req) {
    const seats = await findFreeSeats(pool(), req); // ← read
    if (typeof seats === 'string') return fail(seats);
    // ← race window: any number of other requests can read the same "available" here
    const { holdId, expiresAt } = await writeHold(pool(), req, seats); // ← blind write
    return { ok: true, holdId, seatIds: seats, expiresAt, attempts: 1 };
  },

  confirm: naiveConfirm,
};

/**
 * Checks the hold row, then sells its seats, as separate autocommit statements, without
 * checking that the seats still belong to this hold. With the UNIQUE(seat_id) guardrail the
 * second buyer of a seat errors out at checkout; without it, the seat is sold twice.
 */
export async function naiveConfirm(holdId: string): Promise<ConfirmResult> {
  const db = checkoutPool();
  const { rows } = await db.query<{
    event_id: number;
    user_id: string;
    seat_ids: number[];
    status: 'active' | 'confirmed' | 'released' | 'expired';
    live: boolean;
  }>(
    `SELECT event_id, user_id, seat_ids, status, expires_at > clock_timestamp() AS live FROM holds WHERE id = $1`,
    [holdId],
  );
  const h = rows[0];
  if (!h) return { ok: false, reason: 'not_found' };
  if (h.status === 'confirmed') return { ok: true, tickets: [], alreadyConfirmed: true };
  if (h.status !== 'active') return { ok: false, reason: h.status };
  if (!h.live) return { ok: false, reason: 'expired' };

  await db.query(`UPDATE seats SET status = 'sold' WHERE id = ANY($1::int[])`, [h.seat_ids]);
  try {
    const ins = await db.query<{ id: number; seat_id: number }>(
      `INSERT INTO tickets (event_id, seat_id, hold_id, user_id)
       SELECT $1, unnest($2::int[]), $3, $4 RETURNING id, seat_id`,
      [h.event_id, h.seat_ids, holdId, h.user_id],
    );
    await db.query(`UPDATE holds SET status = 'confirmed', ended_at = clock_timestamp() WHERE id = $1`, [holdId]);
    return { ok: true, tickets: ins.rows.map((r) => ({ id: r.id, seatId: r.seat_id })), alreadyConfirmed: false };
  } catch (err) {
    if (pgCode(err) === PG.uniqueViolation) return { ok: false, reason: 'already_sold' };
    throw err;
  }
}
