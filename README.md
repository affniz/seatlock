# seatlock

[![CI](https://github.com/affniz/seatlock/actions/workflows/ci.yml/badge.svg)](https://github.com/affniz/seatlock/actions/workflows/ci.yml)

A seat-booking service that can't oversell, and a load test that tries hard to make it.

- Seats are **held with a TTL**, then **confirmed** (sold) or **released**. An abandoned checkout gives its seats back on its own.
- The same API runs on **eight concurrency strategies**: naive read-then-write, an in-process mutex, pessimistic `FOR UPDATE`, the same with unordered locks, `SKIP LOCKED`, a single-statement variant, optimistic version checks, and `SERIALIZABLE`. Two are deliberately broken and one deliberately deadlocks, to show *why* the others are built the way they are.
- The benchmark fires **10,000 users at one concert in the same instant**, through HTTP, against 4 app-server processes. Then it **audits Postgres directly**, so a strategy can't pass by reporting success it didn't have.
- A **[live demo](#live-demo)** (`npm run demo`) runs the same load against a seat map you watch fill in, seat by seat, while it happens.

![The live demo mid-run: 10,000 fans on a seat map with the naive strategy. Red seats are promised to two people at once; amber seats are held in checkout; the counters show 135 failed checkouts so far.](docs/demo-naive-live.png)

## Results

10,000 users click in the same instant against 4 app servers, with 3 runs per strategy. Correctness columns show the **worst** of the 3 runs; timings show the **median**. Raw data is in [`results/`](results).

### Hot seat: 10,000 people click the same seat

| strategy | people told "it's yours" | all 10,000 answered |
|---|---:|---:|
| naive | **35 – 205** | 1.7s |
| app-mutex | **4** (one per app server) | 1.9s |
| pessimistic | 1 | 4.8s |
| skip-locked | 1 | 2.2s |
| single-statement | 1 | 1.8s |
| optimistic | 1 | **1.5s** |
| serializable | 1 | 2.9s |

With the guardrail dropped (`--guardrails off`), naive **sold that one seat 97 times** and app-mutex sold it 4 times. On a single app server (`--workers 1`), app-mutex was correct in 3 of 3 runs.

### Flash sale: 10,000 people, 1,000 seats, 1–4 "best available" each, 4s holds

| strategy | double-booked holds | failed checkouts | seats sold | all 1,000 seats claimed in | p99 first click | retries · gave up |
|---|---:|---:|---:|---:|---:|---:|
| naive | **23,995** | **6,734** | 547 | — | 109s | – |
| app-mutex | **1,001** | **274** | 931 | 2.59s | 5.2s | – |
| pessimistic | 0 | 0 | 997 | 0.54s | 4.6s | – |
| skip-locked | 0 | 0 | 987 | 0.49s | **3.1s** | – |
| single-statement | 0 | 0 | 995 | **0.37s** | 3.4s | – |
| optimistic | 0 | 0 | 990 | 1.83s | 6.9s | 12,431 · 621 |
| serializable | 0 | 0 | 997 | 8.41s | 11.8s | 19,590 · 3,014 |

With the guardrail dropped, **naive sold 17,365 tickets for the 1,000-seat venue**, with 668 seats sold more than once. **App-mutex sold 2,169.**

"Seats sold" below 1,000 is the TTL at work, not lost inventory: when the crowd stopped refreshing, those seats were still held by checkouts that never finished, and they went back on sale when the holds expired.

### Seat map: specific adjacent seats, clicked in random order

| strategy | double-booked holds | deadlocks | p99 first click | all 10,000 answered |
|---|---:|---:|---:|---:|
| naive | **482** | 0 | 1.8s | 2.0s |
| app-mutex | **13** | 0 | 1.7s | 1.8s |
| pessimistic | 0 | 0 | 3.0s | 3.3s |
| pessimistic-unordered | 0 | **12 – 131** | 3.8s | 3.9s (worst run: **74.6s**) |
| skip-locked | 0 | 0 | 2.6s | 2.7s |
| single-statement | 0 | 0 | 2.0s | 2.6s |
| optimistic | 0 | 0 | **1.4s** | **1.5s** |
| serializable | 0 | 0 | 4.0s | 4.0s |

Across 48 runs of the six correct strategies (480,000 simulated users making 1.24 million hold requests), the audit found **zero** double-booked holds and **zero** oversold tickets. The two broken strategies double-booked in every single run.

## Quick start

Needs Node ≥ 22.18 (runs the TypeScript directly, no build) and Docker.

```bash
npm install
npm run db:up          # Postgres 18 on localhost:54400
npm run demo           # the live demo on http://localhost:4200
npm test               # 20 correctness tests, including real concurrency
npm run check          # what CI runs: 2,000 users, every safe strategy, exits 1 on any oversell (~2 min)
npm run bench          # flash-sale scenario, every strategy (~3-6 min; naive is the slow one)
npm run bench -- --scenario all --repeat 3        # what the numbers above come from (~30 min)
npm run bench -- --scenario hot-seat --guardrails off
npm run bench -- --scenario hot-seat --workers 1 --strategy app-mutex
```

Run the API on its own and poke it:

```bash
npm start              # :4100, 4 workers, default strategy "pessimistic"
curl -s -XPOST localhost:4100/events/1/holds -H 'content-type: application/json' \
  -d '{"userId":"alice","seatIds":[12,13],"strategy":"optimistic"}'
```

(The benchmark resets the database each run. `npm run bench -- --scenario hot-seat --users 10 --strategy pessimistic` leaves a small event 1 behind to play with.)

## Live demo

```bash
npm run demo           # http://localhost:4200
```

Pick a scenario, a strategy and a crowd size, press **Run**, and watch the seat map while it happens. The same seeded crowd is used every time, so switching strategy is the only thing that changes. It runs the same load runner and database audit as the benchmark, against the same 4 app-server processes.

| naive: 441 double-bookings, 136 failed checkouts | pessimistic: the same 10,000 fans, zero |
|---|---|
| ![The naive run finished: most seats sold, many with a red ring marking that they were double-booked, and a "Double-booked" verdict](docs/demo-naive.png) | ![The pessimistic run finished: seats sold with no red rings, and a "Correct" verdict](docs/demo-pessimistic.png) |

- **The map is drawn from the database, not from what the API said.** "Promised to 2+ people right now" counts live holds per seat in the holds table. The seat row can't show it, because it only remembers whoever wrote it last, which is exactly how naive hides its double-bookings. When the run ends, every seat the audit found double-booked keeps a red ring.
- **The counters** show answers per second, holds granted, seats sold vs. tickets issued (they disagree when naive's half-finished checkouts leave seats marked sold with no ticket), failed checkouts, errors by kind, and first-click latency.
- **Runs** lists every run with its audited verdict; click one to see its final map. **Benchmark results** charts the committed 10,000-user numbers.
- **Try:** naive, then pessimistic. Then `pessimistic-unordered` for deadlocks, the guardrail off for real double sales, or `npm run demo -- --workers 1` to watch app-mutex become correct on a single server.
- **Stop** ends a run early and still audits what happened. You'll want it for naive's flash sale: past a couple of thousand fans its blind writes start deadlocking against each other, and a run can take minutes.

Each run resets the database, so don't run the demo and the benchmark against the same database at the same time.

## Checked on every push

[CI](.github/workflows/ci.yml) runs two jobs on every push and pull request:

- **Typecheck + correctness tests**: the 20 tests in [`test/`](test/booking.test.ts) against a real Postgres.
- **Load test, must not oversell**: `npm run check` runs all three scenarios with 2,000 simultaneous users against 4 app-server processes, for every strategy marked safe. It fails if any of them double-books a seat, sells a ticket twice, breaks a checkout, or returns an error it shouldn't. Deadlocks are allowed only for `pessimistic-unordered`, which exists to produce them. The results table lands on the Actions run page, and the raw JSON is attached to the run.

The check has teeth: marking `naive` as safe, or no longer allowing the unordered strategy's deadlocks, makes it fail with the reason for each. An error from a safe strategy fails the build even when nothing was oversold, because that's how the confirm-path deadlock below first showed up.

## How it can't oversell

There are three layers. Each would stop the oversell on its own, and they're there for different failures.

**1. The seat row is the single source of truth.** `seats.status` is `available`, `held` (with `hold_id` and `hold_expires_at`) or `sold`. Every strategy is a different way to answer one question: *between checking that a seat is free and marking it held, how do I stop someone else doing the same?* That is the race.

**2. The TTL is enforced at read time, by the database's clock.** A seat is free if `status = 'available' OR (status = 'held' AND hold_expires_at <= clock_timestamp())`. Every query uses that predicate ([`FREE`](src/strategies/shared.ts)). So:
- an expired hold is reclaimable the instant it expires, whether or not the sweeper has run;
- there's exactly one clock (Postgres's), so app servers with skewed clocks can't disagree about who owns a seat;
- the [sweeper](src/sweeper.ts) is housekeeping: it flips expired seats back to `available` so seat maps look right. It uses `SKIP LOCKED` so it never queues behind checkout traffic, and two single-table statements so it can't deadlock with confirm.

**3. A guardrail constraint: `UNIQUE (seat_id)` on `tickets`.** Whatever the application gets wrong, Postgres refuses to issue a second ticket for a seat. It is a backstop, not a strategy. The benchmark shows why: with the naive strategy it turns oversells into *failed checkouts*, people told "it's yours, pay now" who then lose the seat at payment. `--guardrails off` drops it, so you can watch the naive strategies sell seats twice.

Confirm and release ([`booking.ts`](src/booking.ts)) are shared by all the correct strategies:
- **Confirm** locks the hold row (so a double-click or a retried request returns the same tickets instead of selling twice), locks its seats **in id order**, flips them `held → sold` *only if the seat still points at this hold and the hold hasn't expired*, inserts tickets and marks the hold confirmed, all in one transaction. If one seat was lost, the whole confirm rolls back.
- **Release** only frees seats that still point at this hold. If the hold lapsed and someone else already took a seat, that seat is left alone.
- Both run on a **separate connection pool** ([`checkoutPool`](src/db.ts)). See the third finding below for why.

## The strategies

| strategy | how it claims seats | correct? | the trade-off |
|---|---|---|---|
| [`naive`](src/strategies/naive.ts) | `SELECT` → check in JS → `UPDATE` | ✗ | The race window between read and write. |
| [`app-mutex`](src/strategies/app-mutex.ts) | naive inside an in-memory async mutex | ✗ | Works on one server. Every extra app process has its own lock. |
| [`pessimistic`](src/strategies/pessimistic.ts) | `BEGIN; SELECT … ORDER BY id FOR UPDATE; check; write; COMMIT` | ✓ | Waiters queue on row locks, and locks are held across app round trips. |
| [`pessimistic-unordered`](src/strategies/pessimistic.ts) | same, but locks seats one at a time **in the order the user clicked** | ✓ but deadlocks | Two users with overlapping seats lock them in opposite orders. |
| [`skip-locked`](src/strategies/pessimistic.ts) | `FOR UPDATE SKIP LOCKED` | ✓ | Never waits. Skips seats someone is mid-checkout on, which may reject a buyer whose competitor then backs out. |
| [`single-statement`](src/strategies/single-statement.ts) | lock + check + write in **one** SQL statement (CTE) | ✓ | Locks held for microseconds, not round trips. The SQL is harder to read. |
| [`optimistic`](src/strategies/optimistic.ts) | read `version` → `UPDATE … WHERE version = $read` → retry on conflict | ✓ | No locks held while thinking. Wastes work under contention, and can give up while seats remain. |
| [`serializable`](src/strategies/serializable.ts) | the *naive* code at `SERIALIZABLE` isolation, retry on `40001` | ✓ | Correct with zero explicit locking. Collapses under hot-row contention. |

## Scenarios

All three use 4 app-server processes (Node `cluster`, 20 pg connections each, plus 5 reserved for checkout), 256 client sockets, and a seeded RNG, so every strategy faces the identical crowd.

- **`hot-seat`**: 10,000 users click the same front-row seat at the same instant. Exactly one may get it.
- **`flash-sale`**: tickets drop. 10,000 users each want 1–4 "best available" seats, 1,000 seats exist, holds last 4s. 70% of fans pay, 8% are too slow (their hold expires first), 10% cancel, 12% close the tab. Rejected users refresh up to 3 times, so expired and released seats get resold.
- **`seat-map`**: users pick 1–4 adjacent seats, crowding toward the front, **clicking them in random order**. Rejected users pick another block.

Correctness is measured from the database after each run ([`bench/audit.ts`](bench/audit.ts)):
- **double-booked**: holds granted on a seat while another hold on it was still live (or it was sold). Computed per seat with a window function over every hold's lifetime.
- **oversold**: tickets beyond one per seat.
- **failed checkouts**: users who held a seat, paid, and were told it was already sold.

## What the numbers say

**Correctness has to come from the database.** Both strategies that check in application code double-booked in every run of every scenario. The in-process mutex is the instructive one: correct on one server, exactly one extra winner per extra server on four.

**Optimistic vs. pessimistic depends on what the losers do.**
- *Hot seat*: optimistic is the fastest (1.5s, against 4.8s for pessimistic). Once someone wins, every other reader sees "taken" and leaves without touching a lock. Pessimistic makes all 10,000 queue for that row's lock just to learn the same thing.
- *Flash sale*: optimistic takes 3–5× longer than the lock-based strategies to claim the venue (1.8s vs 0.4–0.5s). It makes 12,431 retries, and 621 requests give up while seats still exist. When everyone wants the same rows, compare-and-set mostly wastes work. Picking randomly among free seats, instead of everyone grabbing "the first N", is what keeps it workable at all.
- *Seat map*: optimistic is the fastest again (p99 1.4s vs 3.0s), because most buyers want different seats, so conflicts are rare.
- Rule of thumb: optimistic when conflicts are rare or a loser can simply give up; locks when many writers fight over the same rows.

**How long you hold a lock matters more than which lock you take.** `single-statement` does exactly what `pessimistic` does, as one SQL statement. It claims the venue 30% faster (0.37s vs 0.54s), and the hot seat drains 2.6× faster (1.8s vs 4.8s). Sampling `pg_stat_activity` during a pessimistic run showed why: most backends waiting on `Lock:tuple`, and the lock holders in `ClientRead`, idle inside a transaction, holding the lock while Node sends the next statement.

**`SKIP LOCKED` turns a queue into a work queue.** For "best available", everyone wants the same first free seats. `FOR UPDATE` lines them up behind each other; `SKIP LOCKED` sends each buyer to a different seat. It had the lowest flash-sale p99 (3.1s) and was the most consistent run to run (3.1–3.3s to answer everyone).

**Lock order has to hold on every code path.** Locking seats in click order produced 12–131 deadlocks per seat-map run. Postgres only notices a deadlock after `deadlock_timeout` (1s), and the worst run took 74.6s to answer everyone. The same bug was in this project's own confirm path (below).

**SERIALIZABLE gets correctness for free and pays for it under contention.** The *literally naive* code becomes correct, with zero double-bookings in every run. But in the flash sale it needed 19,590 retries, 3,014 requests gave up, and claiming the venue took 8.4s, 23× longer than single-statement. It's a good fit for invariants that are hard to express as row locks, and a bad one for a hot inventory row.

**The guardrail turns oversells into broken promises, which are still a bug.** With `UNIQUE(seat_id)` the naive flash sale issued no duplicate tickets. But 6,734 people were told the seats were theirs and then failed at payment, and 129 seats were left marked sold with no ticket behind them: non-transactional confirms that died halfway. Without the guardrail, the same crowd walked away with 17,365 tickets for 1,000 seats.

**Broken is also slow.** Naive needed a median of 109s to answer the flash-sale crowd (26–206s across runs), against 3–8s for the correct strategies. Nothing ever says no, so every one of the 10,000 "wins" and writes to the same few rows. Serialized on row locks, their blind updates also deadlock with each other.

### Bugs the load test found in this project's own code

The unit tests passed throughout. These only showed up under load:

1. **Confirm deadlocked with new holds.** Holds locked seats in id order, but confirm and release used `UPDATE … WHERE hold_id = $1`, which locks rows in index order. When a hold expired mid-checkout, a new buyer and the confirm could each hold a seat the other needed. That caused 29 deadlocks in one flash sale. Fix: [`lockSeatsOf`](src/booking.ts) takes the seat locks in id order first. After the fix: 0 in every run.
2. **Checkout starved behind the crowd.** Confirms shared a connection pool with ~36,000 sold-out refreshes, so 63% of checkouts (745 of 1,174) sat in the queue until their 4s hold expired. The seats churned instead of selling. Fix: a [reserved checkout pool](src/db.ts). Timeouts dropped to ~10%, close to the 8% of users scripted to be too slow, and seats sold went from 938 to 997.

## API

| | |
|---|---|
| `POST /events/:id/holds` | `{ userId, seatIds: [..] }` or `{ userId, quantity: n }`, optional `strategy` → `201 { holdId, seatIds, expiresAt }` · `409 unavailable / sold_out / contention` · `503 deadlock` |
| `POST /holds/:id/confirm` | → `200 { tickets }` (idempotent) · `410 expired / released` · `409 already_sold` |
| `DELETE /holds/:id` | release → `200 { seatsReleased }` · `410` · `409 confirmed` |
| `GET /events/:id` | capacity, available / held / sold counts |
| `GET /strategies` | the list above |

## Layout

```
db/schema.sql                  tables, indexes, the guardrail constraint
src/strategies/*.ts            one file per approach; shared.ts has the FREE predicate
src/booking.ts                 confirm / release (shared by the correct strategies)
src/sweeper.ts                 TTL housekeeping
src/server.ts                  HTTP API, Node cluster, sweeper in the primary
bench/scenarios.ts             the crowds (seeded)
bench/runner.ts                10k virtual users behind one barrier
bench/audit.ts                 ground truth from Postgres
demo/demo.ts                   live demo server: runs, live seat state, history
demo/index.html, app.js        the page (plain JS, no build step)
test/booking.test.ts           correctness tests
```

## Caveats

- These are numbers from one laptop: an 8-core Mac, Postgres in Docker Desktop (whose port forwarding adds latency to every round trip), and app servers and load generator on the same machine. Absolute throughput would differ on real hardware. The *relative* differences, and the correctness results, are what this is for.
- Latency is measured from the instant all 10,000 users click, so it includes queueing at the client (256 sockets), in the app, and for a database connection. That's what a user experiences.
- Confirm stands in for "payment succeeded". A real checkout would call a payment provider *outside* the transaction and confirm afterwards, with the TTL covering that window.
- No waiting room. Production ticketing puts a queue in front of exactly this stampede. This project is about what happens behind it, and what happens when it lets too many through.
