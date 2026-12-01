// Load test: N users hit one concert at the same instant, once per locking strategy.
//
//   node bench/bench.ts                                   # flash-sale, every strategy
//   node bench/bench.ts --scenario all --repeat 3         # what the README numbers come from
//   node bench/bench.ts --scenario hot-seat --strategy optimistic,pessimistic
//   node bench/bench.ts --guardrails off                  # drop UNIQUE(seat_id): see real double sales
//   node bench/bench.ts --workers 1 --strategy app-mutex  # the in-process lock "works" on 1 server
//
//   node bench/bench.ts --scenario all --strategy safe --users 2000 --check   # CI: exit 1 on any oversell
//
// Spawns its own API server unless you pass --url.

import { spawn, type ChildProcess } from 'node:child_process';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { migrate, resetAll, seedVenue, setGuardrails } from '../src/admin.ts';
import { closePool } from '../src/db.ts';
import { strategies, strategyNames } from '../src/strategies/index.ts';
import { audit, type Audit } from './audit.ts';
import { percentile, runLoad, type LoadResult } from './runner.ts';
import { scenarios, seededRng } from './scenarios.ts';

const { values: args } = parseArgs({
  options: {
    scenario: { type: 'string', default: 'flash-sale' },
    strategy: { type: 'string', default: 'all' },
    repeat: { type: 'string', default: '1' },
    users: { type: 'string' },
    rows: { type: 'string' },
    'per-row': { type: 'string' },
    'ttl-ms': { type: 'string' },
    connections: { type: 'string', default: '256' },
    workers: { type: 'string', default: '4' },
    'pool-size': { type: 'string', default: '20' },
    port: { type: 'string', default: '4100' },
    url: { type: 'string' },
    guardrails: { type: 'string', default: 'on' },
    seed: { type: 'string', default: '42' },
    out: { type: 'string', default: 'results' },
    check: { type: 'boolean', default: false },
  },
});

/**
 * --check: errors a safe strategy is allowed to return. Anything else (a 500, a deadlock in a
 * strategy that orders its locks) means a bug, even if nothing was oversold this time.
 */
const EXPECTED_ERRORS: Record<string, string[]> = { 'pessimistic-unordered': ['deadlock'] };

const scenarioList = args.scenario === 'all' ? Object.keys(scenarios) : args.scenario.split(',');
const strategyList =
  args.strategy === 'all'
    ? strategyNames
    : args.strategy === 'safe'
      ? strategyNames.filter((s) => strategies[s].safe)
      : args.strategy.split(',');
const autoSelected = args.strategy === 'all' || args.strategy === 'safe';
const failures: string[] = [];
for (const s of scenarioList) if (!scenarios[s]) die(`unknown scenario "${s}" (have: ${Object.keys(scenarios).join(', ')})`);
for (const s of strategyList) if (!strategyNames.includes(s)) die(`unknown strategy "${s}" (have: ${strategyNames.join(', ')})`);
const guardrails = args.guardrails !== 'off';
const workers = Number(args.workers);
const repeat = Math.max(1, Number(args.repeat));

type Run = { load: LoadResult; audit: Audit };
type Summary = ReturnType<typeof summarize>;

await migrate();
const server = args.url ? null : await startServer();
const baseUrl = args.url ?? `http://localhost:${args.port}`;

try {
  for (const name of scenarioList) {
    const sc = scenarios[name];
    const users = Number(args.users ?? sc.defaults.users);
    const rows = Number(args.rows ?? sc.defaults.rows);
    const perRow = Number(args['per-row'] ?? sc.defaults.perRow);
    const ttlMs = Number(args['ttl-ms'] ?? sc.defaults.ttlMs);

    console.log(`\n━━ ${name} ━━ ${sc.description}`);
    console.log(
      `   ${fmt(users)} users · ${fmt(rows * perRow)} seats · hold TTL ${ttlMs / 1000}s · ${workers} app workers × ${args['pool-size']} pg conns · guardrail ${guardrails ? 'ON' : 'OFF'}` +
        (repeat > 1 ? ` · ${repeat} runs each: median performance, worst-case correctness` : '') +
        '\n',
    );

    const summaries: Summary[] = [];
    for (const strategy of strategyList) {
      const why = sc.redundant?.[strategy];
      if (why && autoSelected) {
        console.log(`   ${strategy.padEnd(22)} skipped (${why})`);
        continue;
      }
      const runs: Run[] = [];
      for (let i = 0; i < repeat; i++) {
        await resetAll();
        await setGuardrails(guardrails);
        const venue = await seedVenue({ name: `${name} / ${strategy}`, rows, perRow, ttlMs });
        const rng = seededRng(Number(args.seed)); // same crowd for every strategy and every run
        const plans = Array.from({ length: users }, (_, u) => sc.plan(venue, u, rng));

        process.stdout.write(`   ${(i === 0 ? strategy : '').padEnd(22)} `);
        const load = await runLoad({ baseUrl, connections: Number(args.connections), eventId: venue.eventId, strategy, plans });
        const a = await audit(venue.eventId);
        runs.push({ load, audit: a });
        console.log(
          `${verdict(a).padEnd(15)} sold ${fmt(a.tickets)}/${fmt(a.capacity)} · double-booked ${fmt(a.doubleGrants)} · ` +
            `all claimed in ${a.claimAllMs === null ? '—' : secs(a.claimAllMs)} · all ${fmt(users)} answered in ${secs(load.firstWaveDrainMs)}`,
        );
      }
      summaries.push(summarize(strategy, runs));
    }

    printTable(summaries, users);
    await mkdir(args.out, { recursive: true });
    const file = `${args.out}/${name}${guardrails ? '' : '-no-guardrails'}${workers === 4 ? '' : `-${workers}w`}.json`;
    const params = { users, rows, perRow, ttlMs, workers, poolSize: Number(args['pool-size']), connections: Number(args.connections), guardrails, seed: Number(args.seed), repeat };
    await writeFile(file, JSON.stringify({ scenario: name, ranAt: new Date().toISOString(), params, results: summaries }, null, 2));
    console.log(`   → ${file}`);

    failures.push(...checkSafeStrategies(name, summaries));
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdownTable(name, users, rows * perRow, summaries));
  }
} finally {
  server?.kill('SIGTERM');
  await closePool();
}

if (args.check) {
  if (failures.length) {
    console.error(`\n✗ CHECK FAILED: a strategy marked safe misbehaved\n${failures.map((f) => `   · ${f}`).join('\n')}`);
    process.exitCode = 1;
  } else {
    const safeCount = strategyList.filter((s) => strategies[s].safe).length;
    console.log(`\n✓ CHECK PASSED: ${safeCount} safe strategies × ${scenarioList.length} scenario(s): no double-booking, no oversell, no unexpected errors`);
  }
}

// ─── Check ───────────────────────────────────────────────────────────────────────

function checkSafeStrategies(scenario: string, rows: Summary[]): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (!strategies[r.strategy].safe) continue;
    const where = `${scenario} / ${r.strategy}`;
    if (r.verdict !== '✓ correct') out.push(`${where}: ${r.verdict}`);
    if (r.failedCheckouts > 0) out.push(`${where}: ${r.failedCheckouts} checkouts failed with "already sold"`);
    const allowed = EXPECTED_ERRORS[r.strategy] ?? [];
    const unexpected: Record<string, number> = {};
    for (const run of r.raw)
      for (const [kind, n] of Object.entries(run.load.errors))
        if (!allowed.includes(kind)) unexpected[kind] = (unexpected[kind] ?? 0) + n;
    for (const [kind, n] of Object.entries(unexpected)) out.push(`${where}: ${n} unexpected "${kind}" error(s)`);
  }
  return out;
}

function markdownTable(scenario: string, users: number, seats: number, rows: Summary[]): string {
  const head = ['strategy', 'verdict', 'double-booked', 'oversold', 'failed checkouts', 'errors', 'sold / cap', 'all seats claimed', `all ${fmt(users)} answered`];
  const lines = [
    `### ${scenario}: ${fmt(users)} users, ${fmt(seats)} seats`,
    '',
    `| ${head.join(' | ')} |`,
    `|${head.map((_, i) => (i < 2 ? '---' : '---:')).join('|')}|`,
    ...rows.map(
      (r) =>
        `| ${[
          `\`${r.strategy}\``,
          r.verdict,
          fmt(r.doubleBooked),
          fmt(r.oversold),
          fmt(r.failedCheckouts),
          r.errors ? `${fmt(r.errors)} (${r.errorKinds.join(', ')})` : '0',
          `${fmt(r.sold)} / ${fmt(r.capacity)}`,
          r.claimAllMs === null ? '—' : secs(r.claimAllMs),
          secs(r.drainMs),
        ].join(' | ')} |`,
    ),
    '',
    '',
  ];
  return lines.join('\n');
}

// ─── Aggregation ─────────────────────────────────────────────────────────────────

function summarize(strategy: string, runs: Run[]) {
  const worst = (f: (r: Run) => number) => Math.max(...runs.map(f));
  const median = (f: (r: Run) => number) => percentile(runs.map(f), 50);
  const sum = (m: Record<string, number>) => Object.values(m).reduce((s, n) => s + n, 0);
  const claim = runs.map((r) => r.audit.claimAllMs);
  return {
    strategy,
    runs: runs.length,
    verdict: runs.map((r) => verdict(r.audit)).sort().find((v) => v.startsWith('✗')) ?? '✓ correct',
    // correctness: worst run
    doubleBooked: worst((r) => r.audit.doubleGrants),
    oversold: worst((r) => r.audit.oversold),
    failedCheckouts: worst((r) => r.load.confirm.alreadySold),
    phantomSold: worst((r) => r.audit.phantomSold),
    // outcome & performance: median run
    capacity: runs[0].audit.capacity,
    sold: median((r) => r.audit.tickets),
    holds: median((r) => r.load.holdsGranted),
    errors: median((r) => sum(r.load.errors)),
    retries: median((r) => r.load.serverRetries),
    gaveUp: median((r) => r.load.rejected.contention ?? 0),
    soldOutReplies: median((r) => r.load.rejected.sold_out ?? 0),
    confirmExpired: median((r) => r.load.confirm.expired),
    p50: median((r) => percentile(r.load.firstClickMs, 50)),
    p99: median((r) => percentile(r.load.firstClickMs, 99)),
    drainMs: median((r) => r.load.firstWaveDrainMs),
    claimAllMs: claim.includes(null) ? null : percentile(claim as number[], 50),
    errorKinds: [...new Set(runs.flatMap((r) => Object.keys(r.load.errors)))],
    raw: runs.map(({ load, audit }) => ({ audit, load: { ...load, firstClickMs: undefined } })),
  };
}

function verdict(a: Audit): string {
  if (a.oversold > 0 || a.tickets > a.capacity) return '✗ OVERSOLD';
  if (a.doubleGrants > 0) return '✗ DOUBLE-BOOKED';
  if (a.phantomSold > 0) return '✗ INCONSISTENT';
  return '✓ correct';
}

// ─── Reporting ────────────────────────────────────────────────────────────────────

function printTable(rows: Summary[], users: number) {
  const head = ['strategy', 'verdict', 'double-booked', 'oversold', 'failed checkouts', 'sold / cap', 'errors', 'retries', 'p50 click', 'p99 click', 'all seats claimed', `all ${fmt(users)} answered`];
  const body = rows.map((r) => [
    r.strategy,
    r.verdict,
    fmt(r.doubleBooked),
    fmt(r.oversold),
    fmt(r.failedCheckouts),
    `${fmt(r.sold)} / ${fmt(r.capacity)}`,
    fmt(r.errors),
    fmt(r.retries),
    ms(r.p50),
    ms(r.p99),
    r.claimAllMs === null ? '—' : secs(r.claimAllMs),
    secs(r.drainMs),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((row) => row[i].length)));
  const line = (cells: string[]) => '   ' + cells.map((c, i) => (i < 2 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ');
  console.log('\n' + line(head));
  console.log('   ' + widths.map((w) => '─'.repeat(w)).join('  '));
  for (const row of body) console.log(line(row));

  console.log(
    '\n   double-booked: holds granted on a seat someone else still held (DB audit) · oversold: tickets beyond one per seat' +
      '\n   failed checkouts: paid for a "held" seat, then told it was sold · p50/p99 click: latency of each user\'s first click' +
      '\n   all seats claimed: first hold → every seat held at least once (DB clock) · answered: until the last first click got a reply',
  );
  const notes: string[] = [];
  for (const r of rows) {
    if (r.errors) notes.push(`${r.strategy}: ${fmt(r.errors)} errors (${r.errorKinds.join(', ')})`);
    if (r.gaveUp) notes.push(`${r.strategy}: ${fmt(r.gaveUp)} hold requests gave up after max retries`);
    if (r.phantomSold) notes.push(`${r.strategy}: ${fmt(r.phantomSold)} seats marked sold with no ticket behind them`);
  }
  if (notes.length) console.log('\n' + notes.map((n) => `   · ${n}`).join('\n'));
}

function fmt(n: number) {
  return Math.round(n).toLocaleString('en-US');
}
function ms(n: number) {
  return n < 10 ? `${n.toFixed(1)}ms` : `${Math.round(n)}ms`;
}
function secs(n: number) {
  return `${(n / 1000).toFixed(2)}s`;
}

// ─── Server lifecycle ─────────────────────────────────────────────────────────────

async function startServer(): Promise<ChildProcess> {
  const url = `http://localhost:${args.port}/health`;
  if (await fetch(url).then(() => true, () => false)) {
    die(`something is already listening on :${args.port}. Stop it, pass --port, or pass --url to use it.`);
  }
  const child = spawn(process.execPath, ['src/server.ts'], {
    env: { ...process.env, PORT: args.port, WORKERS: String(workers), PG_POOL_SIZE: args['pool-size'] },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) return child;
    await sleep(100);
  }
  child.kill();
  die('API server did not come up');
}

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}
