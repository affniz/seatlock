import { confirmHold } from '../booking.ts';
import { PG, pgCode, Rollback, tx, type Client } from '../db.ts';
import type { HoldFailReason, HoldRequest, HoldResult, Strategy } from '../types.ts';
import { fail, FREE, writeHold } from './shared.ts';

type LockMode = 'ordered' | 'click-order' | 'skip-locked';

/**
 * Pessimistic locking: lock the rows first (SELECT … FOR UPDATE), then check them, then
 * write, all in one transaction. Anyone else who wants those rows waits until we commit,
 * and then re-checks them against the committed version. No one can see "available"
 * while we're mid-flight.
 */
async function lockThenHold(req: HoldRequest, mode: LockMode): Promise<HoldResult> {
  try {
    return await tx<HoldResult>(async (c) => {
      const seats = req.seatIds ? await lockChosenSeats(c, req, mode) : await lockBestAvailable(c, req, mode);
      if (typeof seats === 'string') throw new Rollback(fail(seats));
      const { holdId, expiresAt } = await writeHold(c, req, seats);
      return { ok: true, holdId, seatIds: seats, expiresAt, attempts: 1 };
    });
  } catch (err) {
    if (pgCode(err) === PG.deadlock) return fail('deadlock');
    throw err;
  }
}

async function lockChosenSeats(c: Client, req: HoldRequest, mode: LockMode): Promise<number[] | HoldFailReason> {
  const ids = req.seatIds!;

  if (mode === 'click-order') {
    // DELIBERATELY WRONG: lock seats one at a time in the order the user clicked them.
    // Alice clicks A5 then A6, Bob clicks A6 then A5: Alice holds A5 and waits for A6,
    // Bob holds A6 and waits for A5. Postgres notices after deadlock_timeout (1s) and
    // kills one of them.
    for (const id of ids) {
      const { rows } = await c.query<{ free: boolean }>(
        `SELECT ${FREE} AS free FROM seats WHERE event_id = $1 AND id = $2 FOR UPDATE`,
        [req.eventId, id],
      );
      if (rows.length === 0) return 'invalid';
      if (!rows[0].free) return 'unavailable';
    }
    return ids;
  }

  // Lock every requested seat in one statement, in id order. A global lock order means two
  // transactions can never each hold a lock the other is waiting for, so no deadlocks.
  // SKIP LOCKED: if someone is mid-checkout on one of our seats, don't wait. Fail now.
  const { rows } = await c.query<{ id: number; free: boolean }>(
    `SELECT id, ${FREE} AS free FROM seats
      WHERE event_id = $1 AND id = ANY($2::int[])
      ORDER BY id FOR UPDATE${mode === 'skip-locked' ? ' SKIP LOCKED' : ''}`,
    [req.eventId, ids],
  );
  if (rows.length !== ids.length) return mode === 'skip-locked' ? 'unavailable' : 'invalid';
  return rows.every((r) => r.free) ? ids : 'unavailable';
}

async function lockBestAvailable(c: Client, req: HoldRequest, mode: LockMode): Promise<number[] | HoldFailReason> {
  // FOR UPDATE: every buyer queues on the same "first N free" rows. After the leader commits,
  // each waiter re-checks the row, finds it held, and moves on to wait on the next one: a convoy.
  // FOR UPDATE SKIP LOCKED: rows another transaction has locked are simply skipped, so
  // concurrent buyers spread across different seats immediately. It's a work queue.
  const { rows } = await c.query<{ id: number }>(
    `SELECT id FROM seats
      WHERE event_id = $1 AND ${FREE}
      ORDER BY id LIMIT $2 FOR UPDATE${mode === 'skip-locked' ? ' SKIP LOCKED' : ''}`,
    [req.eventId, req.quantity],
  );
  return rows.length === req.quantity ? rows.map((r) => r.id) : 'sold_out';
}

export const pessimistic: Strategy = {
  name: 'pessimistic',
  summary: 'SELECT … FOR UPDATE (in id order), check, write, commit.',
  safe: true,
  hold: (req) => lockThenHold(req, 'ordered'),
  confirm: confirmHold,
};

export const pessimisticUnordered: Strategy = {
  name: 'pessimistic-unordered',
  summary: 'FOR UPDATE one seat at a time in click order. Deadlocks.',
  safe: true,
  hold: (req) => lockThenHold(req, 'click-order'),
  confirm: confirmHold,
};

export const skipLocked: Strategy = {
  name: 'skip-locked',
  summary: 'FOR UPDATE SKIP LOCKED: never wait on a row someone else has locked.',
  safe: true,
  hold: (req) => lockThenHold(req, 'skip-locked'),
  confirm: confirmHold,
};
