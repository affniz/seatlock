import { confirmHold } from '../booking.ts';
import { PG, pgCode, Rollback, tx } from '../db.ts';
import type { HoldRequest, HoldResult, Strategy } from '../types.ts';
import { backoff, fail, findFreeSeats, writeHold } from './shared.ts';

const MAX_ATTEMPTS = 6;

/**
 * The exact naive read-check-write code, run at SERIALIZABLE isolation. Postgres tracks
 * what each transaction read and aborts one of any pair whose interleaving couldn't have
 * happened serially (SQLSTATE 40001). Correct without a single explicit lock. The price is
 * that the app has to retry, and under heavy contention most of the work gets thrown away.
 */
async function hold(req: HoldRequest): Promise<HoldResult> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await tx<HoldResult>(async (c) => {
        const seats = await findFreeSeats(c, req);
        if (typeof seats === 'string') throw new Rollback(fail(seats, attempt));
        const { holdId, expiresAt } = await writeHold(c, req, seats);
        return { ok: true, holdId, seatIds: seats, expiresAt, attempts: attempt };
      }, { isolation: 'SERIALIZABLE' });
    } catch (err) {
      const code = pgCode(err);
      if (code !== PG.serializationFailure && code !== PG.deadlock) throw err;
      await backoff(attempt);
    }
  }
  return fail('contention', MAX_ATTEMPTS);
}

export const serializable: Strategy = {
  name: 'serializable',
  summary: 'Naive code at SERIALIZABLE isolation; retry on 40001.',
  safe: true,
  hold,
  confirm: confirmHold,
};
