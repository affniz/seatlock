// Live demo: pick a scenario and a strategy, fire thousands of users at the venue, and watch
// the seat map while it happens.
//
//   npm run demo                  → http://localhost:4200
//   npm run demo -- --workers 1   → app-mutex becomes correct (one process, one lock)
//
// Starts the API (4 worker processes, like the benchmark), then serves the page and a small
// JSON API that runs the same load runner and audit the benchmark uses.

import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { parseArgs } from 'node:util';
import { startApiServer } from '../bench/api-process.ts';
import { audit, doubleBookedSeatIds, verdict, type Audit } from '../bench/audit.ts';
import { newLoadResult, percentile, runLoad, type LoadResult } from '../bench/runner.ts';
import { scenarios, seededRng } from '../bench/scenarios.ts';
import { migrate, resetAll, seedVenue, setGuardrails } from '../src/admin.ts';
import { closePool, pool } from '../src/db.ts';
import { strategies, strategyNames } from '../src/strategies/index.ts';

const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: '4200' },
    'api-port': { type: 'string', default: '4100' },
    workers: { type: 'string', default: '4' },
    'pool-size': { type: 'string', default: '20' },
  },
});
const workers = Number(args.workers);
const apiUrl = `http://localhost:${args['api-port']}`;

// ─── Runs ─────────────────────────────────────────────────────────────────────────

type Phase = 'preparing' | 'running' | 'auditing' | 'done' | 'failed';

/**
 * One letter per seat, in seat order:
 *   F free · H held · S sold · D promised to 2+ live holds right now · X sold 2+ times
 * D and X use the holds and tickets tables, not the seat row: the seat row only remembers
 * whoever wrote it last, which is exactly how naive hides its double-bookings.
 */
type SeatSnapshot = { codes: string; tickets: number; sold: number; held: number };

type Run = {
  id: number;
  scenario: string;
  strategy: string;
  users: number;
  guardrails: boolean;
  phase: Phase;
  error?: string;
  /** Stopped from the page before every user finished; the audit covers what happened until then. */
  stopped?: boolean;
  abort: AbortController;
  startedAt?: number;
  endedAt?: number;
  eventId?: number;
  venue?: { rows: string[]; perRow: number; capacity: number; ttlMs: number };
  load: LoadResult;
  audit?: Audit;
  verdict?: string;
  finalSeats?: SeatSnapshot;
  /** Seat indexes (0-based, row-major) that were ever double-booked, from the audit. */
  doubleSeats?: number[];
};

let nextId = 1;
let current: Run | null = null;
const history: Run[] = [];

const busy = () => current !== null && ['preparing', 'running', 'auditing'].includes(current.phase);

function startRun(body: any): Run | string {
  const scenario = String(body?.scenario ?? '');
  const strategy = String(body?.strategy ?? '');
  const users = Number(body?.users);
  if (!scenarios[scenario]) return `unknown scenario "${scenario}"`;
  if (!strategyNames.includes(strategy)) return `unknown strategy "${strategy}"`;
  if (!Number.isInteger(users) || users < 100 || users > 20_000) return 'users must be 100-20,000';
  const run: Run = {
    id: nextId++,
    scenario,
    strategy,
    users,
    guardrails: body?.guardrails !== false,
    phase: 'preparing',
    abort: new AbortController(),
    load: newLoadResult(users),
  };
  current = run;
  void execute(run);
  return run;
}

async function execute(run: Run) {
  try {
    await resetAll();
    await setGuardrails(run.guardrails);
    const sc = scenarios[run.scenario];
    const venue = await seedVenue({ name: `${run.scenario} / ${run.strategy}`, ...sc.defaults });
    run.eventId = venue.eventId;
    run.venue = { rows: venue.rows.map((r) => r.label), perRow: sc.defaults.perRow, capacity: venue.capacity, ttlMs: venue.ttlMs };
    const rng = seededRng(42);
    const plans = Array.from({ length: run.users }, (_, i) => sc.plan(venue, i, rng));

    run.phase = 'running';
    run.startedAt = Date.now();
    await runLoad({
      baseUrl: apiUrl,
      connections: 256,
      eventId: venue.eventId,
      strategy: run.strategy,
      plans,
      result: run.load,
      signal: run.abort.signal,
    });
    run.stopped = run.abort.signal.aborted;

    run.phase = 'auditing';
    run.audit = await audit(venue.eventId);
    run.verdict = verdict(run.audit);
    const index = new Map(venue.rows.flatMap((r) => r.seatIds).map((id, i) => [id, i]));
    run.doubleSeats = (await doubleBookedSeatIds(venue.eventId)).map((id) => index.get(id)!).filter((i) => i !== undefined);
    run.finalSeats = await querySeats(venue.eventId);
    run.phase = 'done';
  } catch (err) {
    run.phase = 'failed';
    run.error = (err as Error).message;
    console.error(`[demo] run ${run.id} failed:`, err);
  } finally {
    run.endedAt = Date.now();
    history.unshift(run);
    history.splice(30);
  }
}

// ─── Seat map ─────────────────────────────────────────────────────────────────────

const SEATS_SQL = `
  WITH live AS (
    SELECT s.seat_id, count(*)::int AS n
      FROM holds h CROSS JOIN LATERAL unnest(h.seat_ids) AS s(seat_id)
     WHERE h.event_id = $1
       AND (h.status = 'confirmed' OR (h.status = 'active' AND h.expires_at > clock_timestamp()))
     GROUP BY s.seat_id
  ), sold AS (
    SELECT seat_id, count(*)::int AS n FROM tickets WHERE event_id = $1 GROUP BY seat_id
  )
  SELECT string_agg(
           CASE
             WHEN coalesce(sold.n, 0) > 1 THEN 'X'
             WHEN coalesce(live.n, 0) > 1 THEN 'D'
             WHEN s.status = 'sold' THEN 'S'
             WHEN s.status = 'held' AND s.hold_expires_at > clock_timestamp() THEN 'H'
             ELSE 'F'
           END, '' ORDER BY s.id) AS codes,
         (SELECT coalesce(sum(n), 0)::int FROM sold) AS tickets,
         count(*) FILTER (WHERE s.status = 'sold')::int AS sold,
         count(*) FILTER (WHERE s.status = 'held' AND s.hold_expires_at > clock_timestamp())::int AS held
    FROM seats s
    LEFT JOIN live ON live.seat_id = s.id
    LEFT JOIN sold ON sold.seat_id = s.id
   WHERE s.event_id = $1`;

const NO_SEATS: SeatSnapshot = { codes: '', tickets: 0, sold: 0, held: 0 };

async function querySeats(eventId: number): Promise<SeatSnapshot> {
  const { rows } = await pool().query<SeatSnapshot & { codes: string | null }>(SEATS_SQL, [eventId]);
  return rows[0] ? { ...rows[0], codes: rows[0].codes ?? '' } : NO_SEATS;
}

// However many browser tabs are polling, the database sees at most ~5 seat-map queries a second.
let seatCache: { eventId: number; at: number; value: Promise<SeatSnapshot> } | null = null;
function liveSeats(eventId: number): Promise<SeatSnapshot> {
  if (!seatCache || seatCache.eventId !== eventId || Date.now() - seatCache.at > 200) {
    seatCache = { eventId, at: Date.now(), value: querySeats(eventId).catch(() => NO_SEATS) };
  }
  return seatCache.value;
}

// ─── JSON views ───────────────────────────────────────────────────────────────────

function view(run: Run, full: boolean) {
  const l = run.load;
  const errors = Object.values(l.errors).reduce((s, n) => s + n, 0);
  return {
    id: run.id,
    scenario: run.scenario,
    strategy: run.strategy,
    safe: strategies[run.strategy].safe,
    users: run.users,
    guardrails: run.guardrails,
    workers,
    phase: run.phase,
    error: run.error,
    stopped: run.stopped ?? false,
    elapsedMs: run.startedAt ? (run.endedAt ?? Date.now()) - run.startedAt : 0,
    venue: run.venue,
    live: {
      answered: l.firstClickMs.length,
      finished: l.usersFinished,
      holdRequests: l.holdRequests,
      holdResponses: l.holdResponses,
      holdsGranted: l.holdsGranted,
      rejected: l.rejected,
      errors,
      errorKinds: l.errors,
      retries: l.serverRetries,
      confirmed: l.confirm.ok,
      expired: l.confirm.expired,
      failedCheckouts: l.confirm.alreadySold,
      released: l.released,
      p50: percentile(l.firstClickMs, 50),
      p99: percentile(l.firstClickMs, 99),
      drainMs: l.firstClickMs.length === run.users ? l.firstWaveDrainMs : null,
    },
    audit: run.audit,
    verdict: run.verdict,
    ...(full ? { seats: run.finalSeats, doubleSeats: run.doubleSeats } : {}),
  };
}

async function state() {
  const run = current;
  let seats: SeatSnapshot | null = null;
  if (run?.eventId && (run.phase === 'running' || run.phase === 'auditing')) seats = await liveSeats(run.eventId);
  return {
    run: run ? { ...view(run, run.phase === 'done'), ...(seats ? { seats } : {}) } : null,
    history: history.map((r) => view(r, false)),
  };
}

const RESULT_FILES = ['hot-seat', 'flash-sale', 'seat-map', 'hot-seat-no-guardrails', 'flash-sale-no-guardrails', 'hot-seat-1w'];

async function committedResults() {
  const out: Record<string, unknown> = {};
  for (const name of RESULT_FILES) {
    try {
      const data = JSON.parse(await readFile(new URL(`../results/${name}.json`, import.meta.url), 'utf8'));
      out[name] = { ...data, results: data.results.map(({ raw, ...rest }: { raw: unknown }) => rest) };
    } catch {
      // not generated on this machine; the page just leaves that panel out
    }
  }
  return out;
}

// ─── HTTP ─────────────────────────────────────────────────────────────────────────

const STATIC: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  const path = (req.url ?? '/').split('?')[0];
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  try {
    if (req.method === 'GET' && STATIC[path]) {
      const [file, type] = STATIC[path];
      const body = await readFile(new URL(file, import.meta.url));
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(body);
    } else if (req.method === 'GET' && path === '/api/meta') {
      json(200, {
        workers,
        scenarios: Object.values(scenarios).map((s) => ({ name: s.name, description: s.description, ...s.defaults })),
        strategies: strategyNames.map((n) => ({ name: n, summary: strategies[n].summary, safe: strategies[n].safe })),
      });
    } else if (req.method === 'GET' && path === '/api/state') {
      json(200, await state());
    } else if (req.method === 'GET' && /^\/api\/runs\/\d+$/.test(path)) {
      const run = history.find((r) => r.id === Number(path.split('/').pop()));
      run ? json(200, view(run, true)) : json(404, { error: 'not_found' });
    } else if (req.method === 'POST' && /^\/api\/runs\/\d+\/stop$/.test(path)) {
      const id = Number(path.split('/')[3]);
      if (!current || current.id !== id || current.phase !== 'running') return json(409, { error: 'That run is not running.' });
      current.abort.abort();
      json(202, { id });
    } else if (req.method === 'POST' && path === '/api/runs') {
      if (busy()) return json(409, { error: 'A run is already in progress.' });
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const run = startRun(JSON.parse(raw || '{}'));
      typeof run === 'string' ? json(400, { error: run }) : json(202, { id: run.id });
    } else if (req.method === 'GET' && path === '/api/results') {
      json(200, await committedResults());
    } else {
      json(404, { error: 'not_found' });
    }
  } catch (err) {
    console.error('[demo]', err);
    if (!res.headersSent) json(500, { error: (err as Error).message });
  }
}

await migrate();
let api: ChildProcess;
try {
  api = await startApiServer({ port: Number(args['api-port']), workers, poolSize: Number(args['pool-size']) });
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
const server = http.createServer((req, res) => void handle(req, res));
server.listen(Number(args.port), () => {
  console.log(`seatlock live demo → http://localhost:${args.port}   (API on :${args['api-port']}, ${workers} app workers)`);
});

const shutdown = async () => {
  server.close();
  api.kill('SIGTERM');
  await closePool();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
