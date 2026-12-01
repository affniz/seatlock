import type { Strategy } from '../types.ts';
import { appMutex } from './app-mutex.ts';
import { naive } from './naive.ts';
import { optimistic } from './optimistic.ts';
import { pessimistic, pessimisticUnordered, skipLocked } from './pessimistic.ts';
import { serializable } from './serializable.ts';
import { singleStatement } from './single-statement.ts';

export const strategies: Record<string, Strategy> = Object.fromEntries(
  [naive, appMutex, pessimistic, pessimisticUnordered, skipLocked, singleStatement, optimistic, serializable].map((s) => [s.name, s]),
);

export const strategyNames = Object.keys(strategies);

export function getStrategy(name: string): Strategy | undefined {
  return Object.hasOwn(strategies, name) ? strategies[name] : undefined;
}
