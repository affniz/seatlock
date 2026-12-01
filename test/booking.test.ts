// Correctness tests against a real Postgres (npm run db:up first).
// Concurrency is real too: hundreds of in-flight holds over a 20-connection pool.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { audit } from '../bench/audit.ts';
import { migrate, resetAll, seedVenue, setGuardrails, type Venue } from '../src/admin.ts';
import { confirmHold, releaseHold } from '../src/booking.ts';
import { closePool, pool } from '../src/db.ts';
import { strategies } from '../src/strategies/index.ts';
import { sweepOnce } from '../src/sweeper.ts';
import type { HoldResult } from '../src/types.ts';

const SAFE = Object.values(strategies).filter((s) => s.safe).map((s) => s.name);
const NO_RETRY = ['pessimistic', 'pessimistic-unordered', 'skip-locked', 'single-statement'];

let n = 0;
const venue = (ttlMs = 60_000, rows = 2, perRow = 10) => seedVenue({ name: `test-${++n}`, rows, perRow, ttlMs });
const granted = (rs: HoldResult[]) => rs.filter((r) => r.ok);
const together = <T>(count: number, fn: (i: number) => Promise<T>) => Promise.all(Array.from({ length: count }, (_, i) => fn(i)));

before(async () => {
  await migrate();
  await resetAll();
  await setGuardrails(true);
});
after(closePool);

describe('one seat, 300 simultaneous buyers', () => {
  for (const name of SAFE) {
    test(`${name}: exactly one hold`, async () => {
      const v = await venue();
      const seat = v.rows[0].seatIds[0];
      const rs = await together(300, (i) => strategies[name].hold({ eventId: v.eventId, userId: `u${i}`, seatIds: [seat] }));
      assert.equal(granted(rs).length, 1);
      assert.equal((await audit(v.eventId)).doubleGrants, 0);
    });
  }

  test('naive: the race is real, more than one buyer is told the seat is theirs', async () => {
    const v = await venue();
    const seat = v.rows[0].seatIds[0];
    const rs = await together(300, (i) => strategies.naive.hold({ eventId: v.eventId, userId: `u${i}`, seatIds: [seat] }));
    assert.ok(granted(rs).length > 1, `expected a double booking, got ${granted(rs).length} hold(s)`);
    assert.ok((await audit(v.eventId)).doubleGrants > 0);
  });

  test('app-mutex: correct inside a single process (the bench shows it failing across 4)', async () => {
    const v = await venue();
    const seat = v.rows[0].seatIds[0];
    const rs = await together(300, (i) => strategies['app-mutex'].hold({ eventId: v.eventId, userId: `u${i}`, seatIds: [seat] }));
    assert.equal(granted(rs).length, 1);
  });
});

describe('best available: 20 seats, 200 buyers wanting 2 each', () => {
  for (const name of SAFE) {
    test(`${name}: never more than 10 holds, never a seat twice`, async () => {
      const v = await venue(60_000, 2, 10);
      const rs = await together(200, (i) => strategies[name].hold({ eventId: v.eventId, userId: `u${i}`, quantity: 2 }));
      const ok = granted(rs);
      if (NO_RETRY.includes(name)) assert.equal(ok.length, 10);
      else assert.ok(ok.length <= 10);
      const seats = ok.flatMap((r) => (r.ok ? r.seatIds : []));
      assert.equal(new Set(seats).size, seats.length);
      assert.equal((await audit(v.eventId)).doubleGrants, 0);
    });
  }
});

describe('hold lifecycle', () => {
  const holdOne = async (v: Venue, user: string, seatIds: number[]) => {
    const r = await strategies.pessimistic.hold({ eventId: v.eventId, userId: user, seatIds });
    assert.ok(r.ok, `${user} should get ${seatIds}`);
    return r.holdId;
  };

  test('multi-seat holds are all-or-nothing', async () => {
    const v = await venue();
    const [a1, a2] = v.rows[0].seatIds;
    await holdOne(v, 'alice', [a2]);
    for (const name of SAFE) {
      const r = await strategies[name].hold({ eventId: v.eventId, userId: 'bob', seatIds: [a1, a2] });
      assert.equal(r.ok, false, name);
    }
    // a1 must not have been left half-held by any of those attempts
    await holdOne(v, 'carol', [a1]);
  });

  test('TTL: a lapsed hold cannot be confirmed, and the seat is resold without waiting for the sweeper', async () => {
    const v = await venue(300);
    const seat = v.rows[0].seatIds[0];
    const alice = await holdOne(v, 'alice', [seat]);
    assert.equal((await strategies.pessimistic.hold({ eventId: v.eventId, userId: 'bob', seatIds: [seat] })).ok, false);

    await sleep(450);
    const bob = await holdOne(v, 'bob', [seat]); // lazily reclaimed, no sweeper ran
    assert.deepEqual(await confirmHold(alice), { ok: false, reason: 'expired' });
    const confirmed = await confirmHold(bob);
    assert.ok(confirmed.ok && confirmed.tickets.length === 1);
    assert.equal((await audit(v.eventId)).doubleGrants, 0);
  });

  test('confirm is idempotent: a double-click sells once', async () => {
    const v = await venue();
    const holdId = await holdOne(v, 'alice', v.rows[0].seatIds.slice(0, 3));
    const [a, b] = await Promise.all([confirmHold(holdId), confirmHold(holdId)]);
    assert.ok(a.ok && b.ok);
    assert.deepEqual([a.alreadyConfirmed, b.alreadyConfirmed].sort(), [false, true]);
    const { rows } = await pool().query(`SELECT count(*)::int AS n FROM tickets WHERE hold_id = $1`, [holdId]);
    assert.equal(rows[0].n, 3);
  });

  test('release frees seats immediately; the released hold cannot be confirmed', async () => {
    const v = await venue();
    const seats = v.rows[0].seatIds.slice(0, 2);
    const alice = await holdOne(v, 'alice', seats);
    assert.deepEqual(await releaseHold(alice), { ok: true, seatsReleased: 2 });
    await holdOne(v, 'bob', seats);
    assert.deepEqual(await confirmHold(alice), { ok: false, reason: 'released' });
    assert.deepEqual(await releaseHold(alice), { ok: false, reason: 'released' });
  });

  test('sweeper returns expired seats to "available" and closes out their holds', async () => {
    const v = await venue(200);
    const holdId = await holdOne(v, 'alice', v.rows[0].seatIds.slice(0, 2));
    await sleep(300);
    await sweepOnce();
    const { rows: seats } = await pool().query(`SELECT DISTINCT status FROM seats WHERE event_id = $1`, [v.eventId]);
    assert.deepEqual(seats.map((r) => r.status), ['available']);
    const { rows: holds } = await pool().query(`SELECT status FROM holds WHERE id = $1`, [holdId]);
    assert.equal(holds[0].status, 'expired');
  });

  test('guardrail: even naive cannot sell one seat twice while UNIQUE(seat_id) is on', async () => {
    const v = await venue();
    const seat = v.rows[0].seatIds[0];
    const rs = await together(100, (i) => strategies.naive.hold({ eventId: v.eventId, userId: `u${i}`, seatIds: [seat] }));
    const confirms = await Promise.all(granted(rs).map((r) => strategies.naive.confirm((r as { holdId: string }).holdId)));
    assert.equal(confirms.filter((c) => c.ok).length, 1);
    assert.equal((await audit(v.eventId)).oversold, 0);
  });
});
