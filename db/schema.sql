-- seatlock schema. Idempotent: safe to run repeatedly.
--
-- The seat row is the single source of truth for who owns a seat right now:
--   status = 'available'                      nobody
--   status = 'held',  hold_id, hold_expires_at  a checkout in progress (TTL)
--   status = 'sold',  hold_id                   the hold that bought it
-- A held seat whose hold_expires_at has passed counts as available. TTL is enforced at
-- read time by every query, so correctness never depends on a sweeper having run.

CREATE TABLE IF NOT EXISTS events (
  id         int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       text NOT NULL,
  capacity   int NOT NULL,
  hold_ttl   interval NOT NULL DEFAULT '5 minutes',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS seats (
  id              int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id        int NOT NULL REFERENCES events (id),
  label           text NOT NULL,
  row_label       text NOT NULL,
  seat_number     int NOT NULL,
  section         text NOT NULL,
  status          text NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'held', 'sold')),
  hold_id         uuid,
  hold_expires_at timestamptz,
  -- Bumped on every change. Optimistic locking compares against it.
  version         int NOT NULL DEFAULT 0,
  UNIQUE (event_id, label)
);
CREATE INDEX IF NOT EXISTS seats_event_status_idx ON seats (event_id, status, id);
CREATE INDEX IF NOT EXISTS seats_hold_idx ON seats (hold_id) WHERE hold_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS seats_held_expiry_idx ON seats (hold_expires_at) WHERE status = 'held';

-- No foreign key from holds/tickets to events on purpose: an FK check takes a KEY SHARE lock
-- on the referenced row, and every checkout for one concert would pile onto the same
-- events row (MultiXact contention). The seat FK below is fine: we already lock that row.
CREATE TABLE IF NOT EXISTS holds (
  id         uuid PRIMARY KEY,
  event_id   int NOT NULL,
  user_id    text NOT NULL,
  seat_ids   int[] NOT NULL,
  status     text NOT NULL CHECK (status IN ('active', 'confirmed', 'released', 'expired')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  ended_at   timestamptz
);
CREATE INDEX IF NOT EXISTS holds_active_expiry_idx ON holds (expires_at) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS holds_event_idx ON holds (event_id);

CREATE TABLE IF NOT EXISTS tickets (
  id         int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id   int NOT NULL,
  seat_id    int NOT NULL REFERENCES seats (id),
  hold_id    uuid NOT NULL REFERENCES holds (id),
  user_id    text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS tickets_event_idx ON tickets (event_id);

-- The last line of defence ("guardrail"): whatever the application gets wrong, the database
-- refuses to sell one seat twice. The benchmark can drop it (--guardrails off) to show what
-- the naive strategies do without it. (If a --guardrails off run left duplicate tickets behind,
-- skip it here: the next benchmark or demo run resets the tables and puts it back.)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tickets_one_per_seat')
     AND NOT EXISTS (SELECT 1 FROM tickets GROUP BY seat_id HAVING count(*) > 1) THEN
    ALTER TABLE tickets ADD CONSTRAINT tickets_one_per_seat UNIQUE (seat_id);
  END IF;
END $$;
