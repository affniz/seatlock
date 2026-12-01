export type HoldRequest = {
  eventId: number;
  userId: string;
  /** Specific seats picked on a seat map, in the order the user clicked them. */
  seatIds?: number[];
  /** "Best available": any N seats. */
  quantity?: number;
};

export type HoldFailReason =
  | 'unavailable' // a requested seat is taken
  | 'sold_out' // not enough free seats left
  | 'contention' // optimistic/serializable gave up after too many conflicts
  | 'deadlock' // Postgres killed this transaction to break a lock cycle
  | 'invalid'; // seats don't exist / belong to another event

export type HoldResult =
  | { ok: true; holdId: string; seatIds: number[]; expiresAt: Date; attempts: number }
  | { ok: false; reason: HoldFailReason; attempts: number };

export type Ticket = { id: number; seatId: number };

export type ConfirmResult =
  | { ok: true; tickets: Ticket[]; alreadyConfirmed: boolean }
  | { ok: false; reason: 'not_found' | 'expired' | 'released' | 'already_sold' };

export type ReleaseResult =
  | { ok: true; seatsReleased: number }
  | { ok: false; reason: 'not_found' | 'confirmed' | 'expired' | 'released' };

export interface Strategy {
  readonly name: string;
  readonly summary: string;
  /** False for the strategies that exist to show the failure. */
  readonly safe: boolean;
  hold(req: HoldRequest): Promise<HoldResult>;
  confirm(holdId: string): Promise<ConfirmResult>;
}
