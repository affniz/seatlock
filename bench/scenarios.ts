import type { Venue } from '../src/admin.ts';

export type HoldBody = { seatIds?: number[]; quantity?: number };

/** Everything one simulated fan will do, decided up front from a seeded RNG so every strategy faces the same crowd. */
export type UserPlan = {
  userId: string;
  /** Hold requests to try in order. Later entries are what they try after a rejection (refreshing the page). */
  attempts: HoldBody[];
  /** Pause before each retry. */
  retryDelaysMs: number[];
  /** How long they sit on the checkout page once they have a hold. */
  thinkMs: number;
  then: 'confirm' | 'release' | 'abandon';
};

export type Scenario = {
  name: string;
  description: string;
  defaults: { users: number; rows: number; perRow: number; ttlMs: number };
  /** Strategies that run identical code to another in this scenario; skipped unless asked for by name. */
  redundant?: Record<string, string>;
  plan(venue: Venue, i: number, rng: Rng): UserPlan;
};

/** What fans do once they get a hold. Most pay; some are too slow; some bail. */
function checkout(r: Rng, ttlMs: number): Pick<UserPlan, 'thinkMs' | 'then'> {
  const x = r();
  if (x < 0.7) return { then: 'confirm', thinkMs: r.between(200, Math.min(2500, ttlMs * 0.6)) };
  if (x < 0.78) return { then: 'confirm', thinkMs: ttlMs + r.between(300, 1500) }; // hold lapses before they pay
  if (x < 0.88) return { then: 'release', thinkMs: r.between(200, 2000) }; // clicks "cancel"
  return { then: 'abandon', thinkMs: 0 }; // closes the tab: only the TTL gets the seats back
}

export const scenarios: Record<string, Scenario> = {
  'hot-seat': {
    name: 'hot-seat',
    description: 'Every user clicks the same front-row seat at the same instant. Exactly one may get it.',
    defaults: { users: 10_000, rows: 10, perRow: 50, ttlMs: 60_000 },
    redundant: { 'pessimistic-unordered': 'one seat per request: same code path as pessimistic' },
    plan(venue, i, r) {
      const front = venue.rows[0].seatIds;
      return {
        userId: `fan-${i}`,
        attempts: [{ seatIds: [front[Math.floor(front.length / 2)]] }],
        retryDelaysMs: [],
        thinkMs: r.between(50, 300),
        then: 'confirm',
      };
    },
  },

  'flash-sale': {
    name: 'flash-sale',
    description:
      'Tickets drop: every user asks for 1-4 "best available" seats at the same instant. Rejected users refresh up to 3 times. Holds expire after the TTL and the seats go back on sale.',
    defaults: { users: 10_000, rows: 20, perRow: 50, ttlMs: 4_000 },
    redundant: { 'pessimistic-unordered': 'best-available locks in one statement: same code path as pessimistic' },
    plan(venue, i, r) {
      const quantity = r.weighted([
        [1, 0.15],
        [2, 0.5],
        [3, 0.1],
        [4, 0.25],
      ]);
      return {
        userId: `fan-${i}`,
        attempts: Array.from({ length: 4 }, () => ({ quantity })),
        retryDelaysMs: Array.from({ length: 3 }, () => r.between(400, 1500)),
        ...checkout(r, venue.ttlMs),
      };
    },
  },

  'seat-map': {
    name: 'seat-map',
    description:
      'Users pick 1-4 adjacent seats on a seat map, crowding toward the front rows, clicking them in random order. Rejected users pick another block (up to 3 tries).',
    defaults: { users: 10_000, rows: 20, perRow: 50, ttlMs: 4_000 },
    plan(venue, i, r) {
      const pickBlock = (): HoldBody => {
        const size = r.weighted([
          [1, 0.1],
          [2, 0.45],
          [3, 0.15],
          [4, 0.3],
        ]);
        const row = venue.rows[Math.floor(venue.rows.length * r() ** 2.5)]; // front-heavy demand
        const start = r.int(0, row.seatIds.length - size);
        return { seatIds: r.shuffle(row.seatIds.slice(start, start + size)) }; // click order ≠ seat order
      };
      return {
        userId: `fan-${i}`,
        attempts: [pickBlock(), pickBlock(), pickBlock()],
        retryDelaysMs: [r.between(200, 800), r.between(200, 800)],
        ...checkout(r, venue.ttlMs),
      };
    },
  },
};

// ─── Seeded RNG (mulberry32) so runs are reproducible ────────────────────────────

export type Rng = {
  (): number;
  between(lo: number, hi: number): number;
  int(lo: number, hi: number): number;
  shuffle<T>(xs: T[]): T[];
  weighted<T>(options: [T, number][]): T;
};

export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  const next = (() => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }) as Rng;
  next.between = (lo, hi) => Math.round(lo + next() * (hi - lo));
  next.int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  next.shuffle = (xs) => {
    const out = xs.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  next.weighted = (options) => {
    let x = next() * options.reduce((s, [, w]) => s + w, 0);
    for (const [v, w] of options) if ((x -= w) < 0) return v;
    return options[options.length - 1][0];
  };
  return next;
}
