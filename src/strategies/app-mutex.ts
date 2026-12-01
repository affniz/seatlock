import type { Strategy } from '../types.ts';
import { naive, naiveConfirm } from './naive.ts';

const tails = new Map<string, Promise<void>>();

/** An async mutex that lives in this process's memory. */
async function withLocalLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  let unlock!: () => void;
  const mine = new Promise<void>((resolve) => (unlock = resolve));
  const tail = previous.then(() => mine);
  tails.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    unlock();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

/**
 * The naive code wrapped in an in-memory lock per event. Correct with exactly one app
 * server process. Run more than one (any real deployment) and each process has its own
 * lock, so they race each other just like naive.
 */
export const appMutex: Strategy = {
  name: 'app-mutex',
  summary: 'Naive, inside an in-process mutex. Fine on 1 server, races across N.',
  safe: false,
  hold: (req) => withLocalLock(`event:${req.eventId}`, () => naive.hold(req)),
  confirm: naiveConfirm,
};
