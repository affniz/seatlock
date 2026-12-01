import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { Pool } from 'undici';
import type { UserPlan } from './scenarios.ts';

export type LoadResult = {
  users: number;
  holdRequests: number;
  /** Hold requests that got an answer (any status). */
  holdResponses: number;
  holdsGranted: number;
  usersWithHold: number;
  /** Expected "no"s: seat taken, sold out, gave up after retries. */
  rejected: Record<string, number>;
  /** Things that shouldn't happen: deadlocks, 5xx, network errors. */
  errors: Record<string, number>;
  /** Retries the server did internally (optimistic / serializable). */
  serverRetries: number;
  /** Latency of every user's first click, measured from the moment all 10k clicked. Includes queueing. */
  firstClickMs: number[];
  /** Time until the last of the first-wave clicks got an answer. */
  firstWaveDrainMs: number;
  wallMs: number;
  confirm: { ok: number; expired: number; alreadySold: number; error: number };
  released: number;
  /** Users whose whole journey (hold, think, confirm/release/abandon) is over. */
  usersFinished: number;
};

export function newLoadResult(users: number): LoadResult {
  return {
    users,
    holdRequests: 0,
    holdResponses: 0,
    holdsGranted: 0,
    usersWithHold: 0,
    rejected: {},
    errors: {},
    serverRetries: 0,
    firstClickMs: [],
    firstWaveDrainMs: 0,
    wallMs: 0,
    confirm: { ok: 0, expired: 0, alreadySold: 0, error: 0 },
    released: 0,
    usersFinished: 0,
  };
}

/**
 * Runs every user concurrently. All of them wait on one barrier and fire their first
 * request at the same instant. Requests share `connections` keep-alive sockets: that's
 * the front door (load balancer to app tier), and the rest queue behind it, which is
 * what a user would see.
 */
export async function runLoad(opts: {
  baseUrl: string;
  connections: number;
  eventId: number;
  strategy: string;
  plans: UserPlan[];
  /** Pass one in to watch the numbers fill in while the run is going (the live demo does). */
  result?: LoadResult;
  /** Abort to stop the run early: queued requests are dropped and no user starts another step. */
  signal?: AbortSignal;
}): Promise<LoadResult> {
  const socketOpts = { pipelining: 1, keepAliveTimeout: 30_000, headersTimeout: 300_000, bodyTimeout: 300_000 };
  // One process is standing in for 10k browsers. Real users on the checkout page aren't stuck
  // behind strangers' requests in *their own* browser's queue, so checkout gets its own sockets.
  const browse = new Pool(opts.baseUrl, { ...socketOpts, connections: opts.connections });
  const checkout = new Pool(opts.baseUrl, { ...socketOpts, connections: 64 });
  let fire: (() => void) | undefined;
  const stopped = () => opts.signal?.aborted === true;
  opts.signal?.addEventListener('abort', () => {
    fire?.();
    void browse.destroy().catch(() => {});
    void checkout.destroy().catch(() => {});
  });

  const r = opts.result ?? newLoadResult(opts.plans.length);
  const bump = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);

  async function call(http: Pool, method: 'POST' | 'DELETE', path: string, body?: object) {
    const res = await http.request({
      method,
      path,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.statusCode, json: (await res.body.json()) as any };
  }

  const barrier = new Promise<void>((resolve) => (fire = resolve));
  let t0 = 0;

  /** One fan's journey. Resolves true if they finished it, false if the run was stopped first. */
  async function user(plan: UserPlan): Promise<boolean> {
    await barrier;
    let holdId: string | undefined;

    for (let a = 0; a < plan.attempts.length && !holdId; a++) {
      if (a > 0) await sleep(plan.retryDelaysMs[a - 1], undefined, { signal: opts.signal });
      if (stopped()) return false;
      const start = a === 0 ? t0 : performance.now();
      let answered = false; // a reply, or a real network error; not a request cancelled by Stop
      r.holdRequests++;
      try {
        const { status, json } = await call(browse, 'POST', `/events/${opts.eventId}/holds`, {
          userId: plan.userId,
          strategy: opts.strategy,
          ...plan.attempts[a],
        });
        answered = true;
        r.holdResponses++;
        r.serverRetries += Math.max(0, (json.attempts ?? 1) - 1);
        if (status === 201) {
          holdId = json.holdId;
          r.holdsGranted++;
        } else if (status === 409) bump(r.rejected, json.error);
        else bump(r.errors, json.error ?? `http_${status}`);
        if (status !== 409 && status !== 201) break; // errors: don't hammer
      } catch (err) {
        if (stopped()) return false;
        answered = true;
        bump(r.errors, 'network');
        break;
      } finally {
        if (a === 0 && answered) {
          r.firstClickMs.push(performance.now() - start);
          r.firstWaveDrainMs = Math.max(r.firstWaveDrainMs, performance.now() - t0);
        }
      }
    }
    if (!holdId) return !stopped();
    r.usersWithHold++;

    await sleep(plan.thinkMs, undefined, { signal: opts.signal });
    if (stopped()) return false;
    try {
      if (plan.then === 'confirm') {
        const { status } = await call(checkout, 'POST', `/holds/${holdId}/confirm`, { strategy: opts.strategy });
        if (status === 200) r.confirm.ok++;
        else if (status === 410) r.confirm.expired++;
        else if (status === 409) r.confirm.alreadySold++;
        else r.confirm.error++;
      } else if (plan.then === 'release') {
        const { status } = await call(checkout, 'DELETE', `/holds/${holdId}`);
        if (status === 200) r.released++;
      }
    } catch {
      if (stopped()) return false;
      r.confirm.error++;
    }
    return true;
  }

  const all = opts.plans.map((plan) =>
    user(plan).then(
      (finished) => {
        if (finished) r.usersFinished++;
      },
      (err) => {
        if (!stopped()) throw err; // an aborted sleep() rejects; anything else is a real bug
      },
    ),
  );
  await sleep(50); // let every user reach the barrier
  t0 = performance.now();
  fire!();
  await Promise.all(all);
  r.wallMs = performance.now() - t0;
  if (!stopped()) await Promise.all([browse.close(), checkout.close()]);
  return r;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
