import { randomUUID } from 'node:crypto';
import { confirmHold } from '../booking.ts';
import { pool, PG, pgCode, Rollback, tx } from '../db.ts';
import type { HoldRequest, HoldResult, Strategy } from '../types.ts';
import { backoff, fail, FREE } from './shared.ts';

const MAX_ATTEMPTS = 6;

/**
 * Writes the hold only if every seat still has the version we read. If anyone touched any
 * of them in between, fewer rows match, and the caller rolls back and retries.
 */
const WRITE_HOLD_IF_UNCHANGED = `
  WITH h AS (
    INSERT INTO holds (id, event_id, user_id, seat_ids, status, created_at, expires_at)
    SELECT $1, e.id, $2, $3::int[], 'active', clock_timestamp(), clock_timestamp() + e.hold_ttl
      FROM events e
     WHERE e.id = $5
    RETURNING id, expires_at
  ), expected AS (
    SELECT * FROM unnest($3::int[], $4::int[]) AS t(id, version)
  )
  UPDATE seats s
     SET status = 'held', hold_id = h.id, hold_expires_at = h.expires_at, version = s.version + 1
    FROM h, expected x
   WHERE s.id = x.id AND s.version = x.version AND s.event_id = $5
  RETURNING s.id, h.expires_at`;

type Candidate = { id: number; version: number };

/**
 * Optimistic locking: read without locking, decide, then write with a compare-and-set on
 * each seat's version number. A conflict means retry; no lock is held while the app thinks.
 * This pays off when conflicts are rare. When they're common it wastes work, so for
 * "best available" each buyer picks at random from a window of free seats instead of
 * everyone racing for the first N.
 */
async function hold(req: HoldRequest): Promise<HoldResult> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // 1. Read, no locks.
    let picked: Candidate[];
    if (req.seatIds) {
      const { rows } = await pool().query<Candidate & { free: boolean }>(
        `SELECT id, version, ${FREE} AS free FROM seats WHERE event_id = $1 AND id = ANY($2::int[])`,
        [req.eventId, req.seatIds],
      );
      if (rows.length !== req.seatIds.length) return fail('invalid', attempt);
      if (!rows.every((r) => r.free)) return fail('unavailable', attempt); // really taken: retrying won't help
      picked = rows;
    } else {
      const want = req.quantity!;
      const { rows } = await pool().query<Candidate>(
        `SELECT id, version FROM seats WHERE event_id = $1 AND ${FREE} ORDER BY id LIMIT $2`,
        [req.eventId, Math.max(64, want * 8)],
      );
      if (rows.length < want) return fail('sold_out', attempt);
      picked = sample(rows, want);
    }
    picked.sort((a, b) => a.id - b.id); // consistent row-lock order inside the UPDATE

    // 2. Compare-and-set.
    const ids = picked.map((p) => p.id);
    try {
      const won = await tx(async (c) => {
        const holdId = randomUUID();
        const { rows } = await c.query<{ expires_at: Date }>(WRITE_HOLD_IF_UNCHANGED, [
          holdId,
          req.userId,
          ids,
          picked.map((p) => p.version),
          req.eventId,
        ]);
        if (rows.length !== ids.length) throw new Rollback(null); // someone got there first
        return { holdId, expiresAt: rows[0].expires_at };
      });
      if (won) return { ok: true, holdId: won.holdId, seatIds: ids, expiresAt: won.expiresAt, attempts: attempt };
    } catch (err) {
      if (pgCode(err) !== PG.deadlock) throw err;
    }
    await backoff(attempt); // 3. Lost the race: back off, re-read, try again.
  }
  return fail('contention', MAX_ATTEMPTS);
}

function sample<T>(items: T[], n: number): T[] {
  const copy = items.slice();
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(Math.random() * (copy.length - i));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, n);
}

export const optimistic: Strategy = {
  name: 'optimistic',
  summary: 'Read, then UPDATE … WHERE version = $read; retry on conflict.',
  safe: true,
  hold,
  confirm: confirmHold,
};
