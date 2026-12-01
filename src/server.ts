import cluster from 'node:cluster';
import http from 'node:http';
import { eventSummary, releaseHold } from './booking.ts';
import { config } from './config.ts';
import { closePool, configurePool, PG, pgCode } from './db.ts';
import { getStrategy, strategies, strategyNames } from './strategies/index.ts';
import { startSweeper } from './sweeper.ts';
import type { HoldRequest } from './types.ts';

// ─── Process layout ───────────────────────────────────────────────────────────────
// The primary forks N HTTP workers (separate processes, like N app servers behind a
// load balancer) and runs the one TTL sweeper.

if (cluster.isPrimary) {
  configurePool({ max: 2 });
  const stopSweeper = startSweeper(config.sweepIntervalMs);
  for (let i = 0; i < config.workers; i++) cluster.fork();
  let ready = 0;
  cluster.on('listening', () => {
    if (++ready === config.workers) {
      console.log(
        `seatlock listening on :${config.port} · ${config.workers} worker(s) × ${config.poolSize} pg connections · default strategy: ${config.defaultStrategy}`,
      );
    }
  });
  let stopping = false;
  cluster.on('exit', (worker, code, signal) => {
    if (!stopping) console.error(`worker ${worker.process.pid} died (${signal ?? code})`);
  });
  const shutdown = async () => {
    stopping = true;
    stopSweeper();
    for (const w of Object.values(cluster.workers ?? {})) w?.kill('SIGTERM');
    await closePool();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} else {
  const server = http.createServer((req, res) => void handle(req, res));
  server.keepAliveTimeout = 30_000;
  server.listen(config.port);
  process.on('disconnect', () => process.exit(0)); // primary went away
}

// ─── Routes ───────────────────────────────────────────────────────────────────────

type Reply = [status: number, body: unknown];
type Route = [method: string, path: RegExp, handler: (match: RegExpMatchArray, body: any) => Promise<Reply>];

const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';

const routes: Route[] = [
  ['GET', /^\/health$/, async () => [200, { ok: true, pid: process.pid }]],

  [
    'GET',
    /^\/strategies$/,
    async () => [200, strategyNames.map((n) => ({ name: n, safe: strategies[n].safe, summary: strategies[n].summary }))],
  ],

  [
    'GET',
    /^\/events\/(\d+)$/,
    async ([, id]) => {
      const ev = await eventSummary(Number(id));
      return ev ? [200, ev] : [404, { error: 'not_found' }];
    },
  ],

  [
    'POST',
    /^\/events\/(\d+)\/holds$/,
    async ([, id], body) => {
      const strategy = getStrategy(body?.strategy ?? config.defaultStrategy);
      if (!strategy) return [400, { error: 'unknown_strategy', strategies: strategyNames }];
      const parsed = parseHoldRequest(Number(id), body);
      if (typeof parsed === 'string') return [400, { error: 'invalid', detail: parsed }];

      const r = await strategy.hold(parsed);
      if (r.ok) return [201, { holdId: r.holdId, seatIds: r.seatIds, expiresAt: r.expiresAt, attempts: r.attempts }];
      const status = { unavailable: 409, sold_out: 409, contention: 409, deadlock: 503, invalid: 400 }[r.reason];
      return [status, { error: r.reason, attempts: r.attempts }];
    },
  ],

  [
    'POST',
    new RegExp(`^/holds/${UUID}/confirm$`),
    async ([, holdId], body) => {
      const strategy = getStrategy(body?.strategy ?? config.defaultStrategy);
      if (!strategy) return [400, { error: 'unknown_strategy', strategies: strategyNames }];
      const r = await strategy.confirm(holdId);
      if (r.ok) return [200, r];
      const status = { not_found: 404, expired: 410, released: 410, already_sold: 409 }[r.reason];
      return [status, { error: r.reason }];
    },
  ],

  [
    'DELETE',
    new RegExp(`^/holds/${UUID}$`),
    async ([, holdId]) => {
      const r = await releaseHold(holdId);
      if (r.ok) return [200, r];
      const status = { not_found: 404, confirmed: 409, expired: 410, released: 410 }[r.reason];
      return [status, { error: r.reason }];
    },
  ],
];

function parseHoldRequest(eventId: number, body: any): HoldRequest | string {
  if (!body || typeof body !== 'object') return 'body must be a JSON object';
  const { userId, seatIds, quantity } = body;
  if (typeof userId !== 'string' || userId.length === 0 || userId.length > 128) return 'userId must be a string';
  if (seatIds !== undefined) {
    if (!Array.isArray(seatIds) || seatIds.length < 1 || seatIds.length > 8) return 'seatIds must have 1-8 seats';
    if (!seatIds.every((s) => Number.isInteger(s) && s > 0)) return 'seatIds must be positive integers';
    if (new Set(seatIds).size !== seatIds.length) return 'seatIds must be unique';
    return { eventId, userId, seatIds };
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 8) return 'give seatIds, or a quantity of 1-8';
  return { eventId, userId, quantity };
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let reply: Reply;
  try {
    const path = (req.url ?? '/').split('?')[0];
    const route = routes.find(([m, re]) => m === req.method && re.test(path));
    if (!route) {
      reply = [404, { error: 'no_route' }];
    } else {
      const body = req.method === 'POST' ? await readJson(req) : undefined;
      reply = body instanceof Error ? [400, { error: 'bad_json' }] : await route[2](path.match(route[1])!, body);
    }
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    const overloaded = /timeout exceeded when trying to connect/i.test(message);
    // Strategies that order their locks never get here with a deadlock; naive does, constantly.
    const deadlock = pgCode(err) === PG.deadlock;
    if (!overloaded && !deadlock) console.error(`[worker ${process.pid}]`, err);
    reply = overloaded ? [503, { error: 'overloaded' }] : deadlock ? [503, { error: 'deadlock' }] : [500, { error: 'internal', message }];
  }
  const payload = JSON.stringify(reply[1]);
  res.writeHead(reply[0], { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 64 * 1024) return new Error('too large');
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    return err as Error;
  }
}
