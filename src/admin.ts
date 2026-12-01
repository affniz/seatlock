import { readFile } from 'node:fs/promises';
import { pool } from './db.ts';

export async function migrate(): Promise<void> {
  const sql = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
  await pool().query(sql);
}

export async function resetAll(): Promise<void> {
  await pool().query('TRUNCATE tickets, holds, seats, events RESTART IDENTITY CASCADE');
}

/** Turn the UNIQUE(seat_id) safety net on tickets on or off. */
export async function setGuardrails(on: boolean): Promise<void> {
  await pool().query(
    on
      ? `DO $$ BEGIN
           IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tickets_one_per_seat') THEN
             ALTER TABLE tickets ADD CONSTRAINT tickets_one_per_seat UNIQUE (seat_id);
           END IF;
         END $$`
      : `ALTER TABLE tickets DROP CONSTRAINT IF EXISTS tickets_one_per_seat`,
  );
}

export type Venue = {
  eventId: number;
  capacity: number;
  ttlMs: number;
  /** Rows front to back, each a list of seat ids left to right. */
  rows: { label: string; seatIds: number[] }[];
};

/** Creates an event with a rows × perRow seating chart. Row A is the front. */
export async function seedVenue(opts: { name: string; rows: number; perRow: number; ttlMs: number }): Promise<Venue> {
  const db = pool();
  const capacity = opts.rows * opts.perRow;
  const { rows: ev } = await db.query<{ id: number }>(
    `INSERT INTO events (name, capacity, hold_ttl) VALUES ($1, $2, make_interval(secs => $3::float8)) RETURNING id`,
    [opts.name, capacity, opts.ttlMs / 1000],
  );
  const eventId = ev[0].id;
  await db.query(
    `INSERT INTO seats (event_id, label, row_label, seat_number, section)
     SELECT $1, rl || '-' || n, rl, n,
            CASE WHEN r <= $2 * 0.25 THEN 'Floor' WHEN r <= $2 * 0.6 THEN 'Lower' ELSE 'Upper' END
       FROM generate_series(1, $2) r
      CROSS JOIN LATERAL (SELECT CASE WHEN r <= 26 THEN chr(64 + r) ELSE 'R' || r END AS rl) l
      CROSS JOIN generate_series(1, $3) n
      ORDER BY r, n`,
    [eventId, opts.rows, opts.perRow],
  );
  const { rows: seats } = await db.query<{ id: number; row_label: string }>(
    `SELECT id, row_label FROM seats WHERE event_id = $1 ORDER BY id`,
    [eventId],
  );
  const byRow = new Map<string, number[]>();
  for (const s of seats) {
    if (!byRow.has(s.row_label)) byRow.set(s.row_label, []);
    byRow.get(s.row_label)!.push(s.id);
  }
  return {
    eventId,
    capacity,
    ttlMs: opts.ttlMs,
    rows: [...byRow].map(([label, seatIds]) => ({ label, seatIds })),
  };
}
