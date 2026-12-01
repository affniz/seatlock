import { migrate } from '../src/admin.ts';
import { closePool } from '../src/db.ts';

await migrate();
await closePool();
console.log('schema applied');
