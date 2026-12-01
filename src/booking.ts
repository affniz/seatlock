import { checkoutPool, pool, PG, pgCode, Rollback, tx, type Queryable } from './db.ts';
import type { ConfirmResult, ReleaseResult, Ticket } from './types.ts';

type HoldRow = {
  event_id: number;
  user_id: string;
  seat_ids: number[];
  status: 'active' | 'confirmed' | 'released' | 'expired';
};

/**
 * Turns a hold into tickets. Safe against:
 *  - double-clicks / retried requests: the hold row is locked, and a second confirm returns
 *    the same tickets instead of selling again;
 *  - confirming too late: seats flip held→sold only while hold_expires_at is in the future;
 *  - confirming after someone else took the seat over: only seats whose hold_id is still
 *    ours are flipped. If even one seat is gone, the whole confirm rolls back.
 */
export async function confirmHold(holdId: string): Promise<ConfirmResult> {
  try {
    return await tx<ConfirmResult>(async (c) => {
      const { rows } = await c.query<HoldRow>(
        `SELECT event_id, user_id, seat_ids, status FROM holds WHERE id = $1 FOR UPDATE`,
        [holdId],
      );
      const h = rows[0];
      if (!h) throw new Rollback({ ok: false, reason: 'not_found' });
      if (h.status === 'confirmed') return { ok: true, tickets: await ticketsFor(c, holdId), alreadyConfirmed: true };
      if (h.status !== 'active') throw new Rollback({ ok: false, reason: h.status });

      await lockSeatsOf(c, holdId);
      const sold = await c.query(
        `UPDATE seats SET status = 'sold', hold_expires_at = NULL, version = version + 1
          WHERE hold_id = $1 AND status = 'held' AND hold_expires_at > clock_timestamp()
          RETURNING id`,
        [holdId],
      );
      if (sold.rowCount !== h.seat_ids.length) throw new Rollback({ ok: false, reason: 'expired' });

      const ins = await c.query<{ id: number; seat_id: number }>(
        `INSERT INTO tickets (event_id, seat_id, hold_id, user_id)
         SELECT $1, unnest($2::int[]), $3, $4 RETURNING id, seat_id`,
        [h.event_id, h.seat_ids, holdId, h.user_id],
      );
      await c.query(`UPDATE holds SET status = 'confirmed', ended_at = clock_timestamp() WHERE id = $1`, [holdId]);
      return { ok: true, tickets: ins.rows.map(toTicket), alreadyConfirmed: false };
    }, { db: checkoutPool() });
  } catch (err) {
    // Can only happen if a hold strategy let two holds own one seat. The guardrail caught it.
    if (pgCode(err) === PG.uniqueViolation) return { ok: false, reason: 'already_sold' };
    throw err;
  }
}

/** The user gave up (closed checkout, removed from cart). Frees the seats immediately. */
export async function releaseHold(holdId: string): Promise<ReleaseResult> {
  return tx<ReleaseResult>(async (c) => {
    // ended_at is capped at expires_at: a hold that already timed out stopped owning its
    // seats at expiry, even if the user only clicks "cancel" later.
    const { rowCount } = await c.query(
      `UPDATE holds SET status = 'released', ended_at = LEAST(clock_timestamp(), expires_at)
        WHERE id = $1 AND status = 'active'`,
      [holdId],
    );
    if (rowCount === 0) {
      const { rows } = await c.query<{ status: HoldRow['status'] }>(`SELECT status FROM holds WHERE id = $1`, [holdId]);
      const status = rows[0]?.status;
      throw new Rollback({ ok: false, reason: !status ? 'not_found' : (status as 'confirmed' | 'released' | 'expired') });
    }
    // Only seats still pointing at this hold: if it lapsed and someone else took a seat, leave it alone.
    await lockSeatsOf(c, holdId);
    const freed = await c.query(
      `UPDATE seats SET status = 'available', hold_id = NULL, hold_expires_at = NULL, version = version + 1
        WHERE hold_id = $1 AND status = 'held'`,
      [holdId],
    );
    return { ok: true, seatsReleased: freed.rowCount ?? 0 };
  }, { db: checkoutPool() });
}

export async function eventSummary(eventId: number) {
  const { rows } = await pool().query(
    `SELECT e.id, e.name, e.capacity, extract(epoch FROM e.hold_ttl)::float8 AS hold_ttl_seconds,
            count(*) FILTER (WHERE s.status = 'available'
                               OR (s.status = 'held' AND s.hold_expires_at <= clock_timestamp()))::int AS available,
            count(*) FILTER (WHERE s.status = 'held' AND s.hold_expires_at > clock_timestamp())::int AS held,
            count(*) FILTER (WHERE s.status = 'sold')::int AS sold
       FROM events e JOIN seats s ON s.event_id = e.id
      WHERE e.id = $1
      GROUP BY e.id`,
    [eventId],
  );
  return rows[0] ?? null;
}

/**
 * Lock a hold's seats in id order before touching them. A bare `UPDATE … WHERE hold_id = $1`
 * locks rows in whatever order the index hands them back. The hold path locks in id order, so
 * a hold expiring mid-checkout used to let a confirm and a new buyer each grab one of the
 * other's seats: a deadlock. Lock ordering only prevents deadlocks if every code path follows it.
 */
async function lockSeatsOf(c: Queryable, holdId: string): Promise<void> {
  await c.query(`SELECT id FROM seats WHERE hold_id = $1 ORDER BY id FOR UPDATE`, [holdId]);
}

async function ticketsFor(db: Queryable, holdId: string): Promise<Ticket[]> {
  const { rows } = await db.query<{ id: number; seat_id: number }>(
    `SELECT id, seat_id FROM tickets WHERE hold_id = $1 ORDER BY seat_id`,
    [holdId],
  );
  return rows.map(toTicket);
}

const toTicket = (r: { id: number; seat_id: number }): Ticket => ({ id: r.id, seatId: r.seat_id });
