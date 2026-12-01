import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

/** Starts the API (src/server.ts: N worker processes + sweeper) and resolves once /health answers. */
export async function startApiServer(opts: { port: number; workers: number; poolSize: number }): Promise<ChildProcess> {
  const url = `http://localhost:${opts.port}/health`;
  if (await fetch(url).then(() => true, () => false)) {
    throw new Error(`something is already listening on :${opts.port}. Stop it or pick another port.`);
  }
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.ts', import.meta.url))], {
    env: { ...process.env, PORT: String(opts.port), WORKERS: String(opts.workers), PG_POOL_SIZE: String(opts.poolSize) },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) return child;
    await sleep(100);
  }
  child.kill();
  throw new Error('API server did not come up');
}
