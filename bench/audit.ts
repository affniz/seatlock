import { pool } from '../src/db.ts';

// For every (seat, hold): when the hold started owning the seat and until when (released, expired,
// or forever if confirmed). Then, per seat in grant order, the latest end time of every earlier grant.
const GRANTS_ORDERED = `
    WITH grants AS (
       SELECT h.id, s.seat_id, h.created_at,
              CASE h.status
                WHEN 'confirmed' THEN 'infinity'::timestamptz
                WHEN 'released'  THEN h.ended_at
                ELSE h.expires_at
              END AS live_until
         FROM holds h CROSS JOIN LATERAL unnest(h.seat_ids) AS s(seat_id)
        WHERE h.event_id = $1
     ), ordered AS (
       SELECT seat_id, created_at,
              max(live_until) OVER (PARTITION BY seat_id ORDER BY created_at, id
                                    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_live_until
         FROM grants
     )`;

export type Audit = {
  capacity: number;
  /** Ticket rows issued. */
  tickets: number;
  /** Distinct seats with at least one ticket. */
  seatsSold: number;
  /** Tickets beyond one per seat: people who paid for a seat someone else also owns. */
  oversold: number;
  doubleSoldSeats: number;
  /**
   * Holds granted on a seat while another hold on it was still live (or it was sold).
   * Each one is a user who was told "it's yours, you have 4 minutes to pay" for a seat that
   * already belonged to someone else. The guardrail can stop this becoming a double *sale*,
   * but by then you've already lied to them.
   */
  doubleGrants: number;
  doubleHeldSeats: number;
  /** Seats marked sold with no ticket behind them (a half-finished non-transactional confirm). */
  phantomSold: number;
  /**
   * From the first hold granted to the moment every seat in the venue had been claimed at
   * least once (DB clock). This is the contended phase, before the crowd is just being told
   * "sold out". Null if some seat was never claimed.
   */
  claimAllMs: number | null;
};

export function verdict(a: Audit): string {
  if (a.oversold > 0 || a.tickets > a.capacity) return '✗ OVERSOLD';
  if (a.doubleGrants > 0) return '✗ DOUBLE-BOOKED';
  if (a.phantomSold > 0) return '✗ INCONSISTENT';
  return '✓ correct';
}

/** Ids of seats that were promised to two live holds at once at some point (same rule as doubleGrants). */
export async function doubleBookedSeatIds(eventId: number): Promise<number[]> {
  const { rows } = await pool().query<{ seat_id: number }>(
    `${GRANTS_ORDERED}
     SELECT DISTINCT seat_id FROM ordered WHERE created_at < prev_live_until ORDER BY seat_id`,
    [eventId],
  );
  return rows.map((r) => r.seat_id);
}

/**
 * Ground truth, read straight from Postgres after the run. It doesn't rely on anything the
 * API said, so a strategy can't look good by reporting success it didn't have.
 */
export async function audit(eventId: number): Promise<Audit> {
  const db = pool();
  const { rows: sales } = await db.query(
    `SELECT
       (SELECT capacity FROM events WHERE id = $1) AS capacity,
       (SELECT count(*) FROM tickets WHERE event_id = $1)::int AS tickets,
       (SELECT count(DISTINCT seat_id) FROM tickets WHERE event_id = $1)::int AS seats_sold,
       (SELECT count(*) FROM (SELECT 1 FROM tickets WHERE event_id = $1
                               GROUP BY seat_id HAVING count(*) > 1) d)::int AS double_sold_seats,
       (SELECT count(*) FROM seats s
         WHERE s.event_id = $1 AND s.status = 'sold'
           AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.seat_id = s.id))::int AS phantom_sold`,
    [eventId],
  );

  // For every (seat, hold) pair, how long did that hold own the seat? Until it was
  // released, until it expired, or forever if it was confirmed. Then, per seat, in grant
  // order: was any earlier hold still live when this one was granted?
  const { rows: overlap } = await db.query(
    `${GRANTS_ORDERED}
     SELECT count(*) FILTER (WHERE created_at < prev_live_until)::int AS double_grants,
            count(DISTINCT seat_id) FILTER (WHERE created_at < prev_live_until)::int AS double_held_seats
       FROM ordered`,
    [eventId],
  );

  const { rows: claim } = await db.query(
    `SELECT CASE WHEN count(*) = (SELECT capacity FROM events WHERE id = $1)
                 THEN extract(epoch FROM max(first_grant) - min(first_grant)) * 1000 END AS ms
       FROM (SELECT s.seat_id, min(h.created_at) AS first_grant
               FROM holds h CROSS JOIN LATERAL unnest(h.seat_ids) AS s(seat_id)
              WHERE h.event_id = $1
              GROUP BY s.seat_id) firsts`,
    [eventId],
  );

  const s = sales[0];
  return {
    claimAllMs: claim[0].ms === null ? null : Number(claim[0].ms),
    capacity: s.capacity,
    tickets: s.tickets,
    seatsSold: s.seats_sold,
    oversold: s.tickets - s.seats_sold,
    doubleSoldSeats: s.double_sold_seats,
    doubleGrants: overlap[0].double_grants,
    doubleHeldSeats: overlap[0].double_held_seats,
    phantomSold: s.phantom_sold,
  };
}
