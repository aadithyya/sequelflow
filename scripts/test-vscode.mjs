import { runTests } from '@vscode/test-electron';
import { build } from 'esbuild';
import { cp, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

/**
 * Launch a real VS Code Extension Host with the built SequelFlow extension and
 * run test/vscode/run.ts inside it.
 *
 * The suite is bundled rather than executed as TypeScript because the
 * Extension Host only loads JavaScript. `vscode` stays external: it is provided
 * by the host, never bundled or mocked.
 */

const root = process.cwd();
const tmp = path.join(root, 'test', '.tmp', 'vscode');
const suitePath = path.join(tmp, 'suite', 'index.cjs');
const workspace = path.join(tmp, 'workspace');
const userData = path.join(tmp, 'user-data');
const extensionsDir = path.join(tmp, 'extensions');
const version = process.env.SEQUELFLOW_VSCODE_VERSION ?? '1.96.4';

for (const required of [
  'dist/extension.js',
  'dist/agent.js',
  'dist/webview.js',
  'dist/webview.css',
]) {
  const info = await stat(path.join(root, required)).catch(() => undefined);
  if (!info || !info.isFile() || info.size === 0) {
    console.error(`Missing ${required}. Run "npm run build" before "npm run test:vscode".`);
    process.exit(1);
  }
}

await rm(tmp, { recursive: true, force: true });
await mkdir(path.dirname(suitePath), { recursive: true });
await cp(path.join(root, 'test', 'vscode', 'fixtures', 'workspace'), workspace, {
  recursive: true,
});
await mkdir(userData, { recursive: true });
await mkdir(extensionsDir, { recursive: true });

await build({
  entryPoints: [path.join(root, 'test', 'vscode', 'run.ts')],
  outfile: suitePath,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
  logLevel: 'silent',
});

console.log(`VS Code ${version}: ${root}`);
try {
  await runTests({
    version,
    extensionDevelopmentPath: root,
    extensionTestsPath: suitePath,
    launchArgs: [
      workspace,
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--no-sandbox',
      `--user-data-dir=${userData}`,
      `--extensions-dir=${extensionsDir}`,
    ],
    extensionTestsEnv: {
      SEQUELFLOW_E2E: '1',
      SEQUELFLOW_VSCODE_TEST: '1',
    },
  });
} catch (error) {
  console.error('The VS Code Extension Host suite failed.');
  console.error(error);
  process.exit(1);
}
process.exit(0);
