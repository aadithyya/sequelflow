import { build, context } from 'esbuild';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const production = process.argv.includes('--production');
const root = process.cwd();
const dist = path.join(root, 'dist');

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

const common = {
  bundle: true,
  sourcemap: production ? false : 'linked',
  minify: production,
  logLevel: 'info',
  define: {
    'process.env.NODE_ENV': JSON.stringify(production ? 'production' : 'development'),
  },
};

const extensionConfig = {
  ...common,
  entryPoints: [path.join(root, 'src/extension/extension.ts')],
  outfile: path.join(dist, 'extension.js'),
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode', 'libpg-query', 'pg'],
};

const agentConfig = {
  ...common,
  entryPoints: [path.join(root, 'src/agent/main.ts')],
  outfile: path.join(dist, 'agent.js'),
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['libpg-query', 'pg'],
};

const workerConfig = {
  ...common,
  entryPoints: [path.join(root, 'src/agent/sandbox/sandbox-worker.ts')],
  outfile: path.join(dist, 'sandbox-worker.js'),
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['@electric-sql/pglite'],
};

const webviewConfig = {
  ...common,
  entryPoints: [path.join(root, 'src/webview/main.ts')],
  outfile: path.join(dist, 'webview.js'),
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
};

await copyFile(path.join(root, 'src/webview/styles.css'), path.join(dist, 'webview.css'));

if (production) {
  await Promise.all([
    build(extensionConfig),
    build(agentConfig),
    build(workerConfig),
    build(webviewConfig),
  ]);
} else {
  const contexts = await Promise.all([
    context(extensionConfig),
    context(agentConfig),
    context(workerConfig),
    context(webviewConfig),
  ]);
  await Promise.all(contexts.map((ctx) => ctx.rebuild()));
  await Promise.all(contexts.map((ctx) => ctx.dispose()));
}

console.log(`Built SequelFlow${production ? ' (production)' : ''}`);
