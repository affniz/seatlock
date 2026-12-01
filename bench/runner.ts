import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { Pool } from 'undici';
import type { UserPlan } from './scenarios.ts';

export type LoadResult = {
  users: number;
  holdRequests: number;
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
};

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
}): Promise<LoadResult> {
  const socketOpts = { pipelining: 1, keepAliveTimeout: 30_000, headersTimeout: 300_000, bodyTimeout: 300_000 };
  // One process is standing in for 10k browsers. Real users on the checkout page aren't stuck
  // behind strangers' requests in *their own* browser's queue, so checkout gets its own sockets.
  const browse = new Pool(opts.baseUrl, { ...socketOpts, connections: opts.connections });
  const checkout = new Pool(opts.baseUrl, { ...socketOpts, connections: 64 });

  const r: LoadResult = {
    users: opts.plans.length,
    holdRequests: 0,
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
  };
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

  let fire!: () => void;
  const barrier = new Promise<void>((resolve) => (fire = resolve));
  let t0 = 0;

  async function user(plan: UserPlan) {
    await barrier;
    let holdId: string | undefined;

    for (let a = 0; a < plan.attempts.length && !holdId; a++) {
      if (a > 0) await sleep(plan.retryDelaysMs[a - 1]);
      const start = a === 0 ? t0 : performance.now();
      r.holdRequests++;
      try {
        const { status, json } = await call(browse, 'POST', `/events/${opts.eventId}/holds`, {
          userId: plan.userId,
          strategy: opts.strategy,
          ...plan.attempts[a],
        });
        r.serverRetries += Math.max(0, (json.attempts ?? 1) - 1);
        if (status === 201) {
          holdId = json.holdId;
          r.holdsGranted++;
        } else if (status === 409) bump(r.rejected, json.error);
        else bump(r.errors, json.error ?? `http_${status}`);
        if (status !== 409 && status !== 201) break; // errors: don't hammer
      } catch (err) {
        bump(r.errors, 'network');
        break;
      } finally {
        if (a === 0) {
          r.firstClickMs.push(performance.now() - start);
          r.firstWaveDrainMs = Math.max(r.firstWaveDrainMs, performance.now() - t0);
        }
      }
    }
    if (!holdId) return;
    r.usersWithHold++;

    await sleep(plan.thinkMs);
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
      r.confirm.error++;
    }
  }

  const all = opts.plans.map(user);
  await sleep(50); // let every user reach the barrier
  t0 = performance.now();
  fire();
  await Promise.all(all);
  r.wallMs = performance.now() - t0;
  await Promise.all([browse.close(), checkout.close()]);
  return r;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
