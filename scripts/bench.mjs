import { build } from 'esbuild';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

/**
 * Bundle and run the performance gate. The workload imports the real parser,
 * history log and promotion ledger; it does not reimplement them, so a
 * regression in production code is what the numbers reflect.
 */

const root = process.cwd();
const tmp = path.join(root, 'test', '.tmp', 'bench');
const outfile = path.join(tmp, 'bench.mjs');

await rm(tmp, { recursive: true, force: true });
await mkdir(tmp, { recursive: true });

await build({
  entryPoints: [path.join(root, 'test', 'bench', 'bench.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  // Keep the real PostgreSQL parser package external so its WebAssembly is
  // loaded from node_modules exactly as the extension loads it.
  external: ['libpg-query', 'pg'],
  logLevel: 'silent',
});

await import(pathToFileURL(outfile).href);
