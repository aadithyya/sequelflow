import { beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { PGliteExecutor } from '../src/agent/postgres/pglite-executor';
import type { SandboxProviderDescriptor } from '../src/protocol/agent';
import { PgliteSandboxProvider } from '../src/agent/sandbox/provider';
import { SessionSandboxProvider } from '../src/agent/sandbox/session-provider';
import { NativeSandboxProvider } from '../src/agent/sandbox/native-provider';
import {
  buildConformanceArtifact,
  runSandboxConformance,
  type SandboxConformanceReport,
} from '../src/agent/sandbox/conformance';
import type { SnapshotArtifact } from '../src/agent/sandbox/snapshot';
import type { ConnectionConfig, SslMode } from '../src/core/connection/types';
import { dropNativeDatabase, resetNativeDatabase } from './native-helpers';

let workerPath: string;
let artifact: SnapshotArtifact;

const nativeUrl = process.env.SEQUELFLOW_NATIVE_PG_URL;

// A CI job that means to exercise a native server sets this flag. Without the
// URL the native test would silently skip, so fail loudly instead of reporting
// a green run that never touched PostgreSQL.
if (process.env.SEQUELFLOW_REQUIRE_NATIVE === '1' && !nativeUrl) {
  throw new Error(
    'SEQUELFLOW_REQUIRE_NATIVE=1 requires SEQUELFLOW_NATIVE_PG_URL; the native conformance run would otherwise be skipped.',
  );
}

beforeAll(async () => {
  const dir = path.join(process.cwd(), 'test', '.tmp');
  await mkdir(dir, { recursive: true });
  workerPath = path.join(dir, 'sandbox-worker.cjs');
  await build({
    entryPoints: [path.join(process.cwd(), 'src/agent/sandbox/sandbox-worker.ts')],
    outfile: workerPath,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['@electric-sql/pglite'],
    logLevel: 'silent',
  });

  const source = await PGliteExecutor.create();
  try {
    artifact = await buildConformanceArtifact(source);
  } finally {
    await source.close();
  }
}, 120_000);

describe('sandbox provider conformance', () => {
  it('passes in the default PGlite worker provider', async () => {
    const report = await runSandboxConformance(new PgliteSandboxProvider({ workerPath }), artifact);
    expectFailures(report);
    expect(report.provider.kind).toBe('pglite-worker');
    expect(report.provider.engine).toBe('pglite');
    expect(report.provider.isolation).toBe('worker-thread');
    expect(report.provider.fidelity.nativeServer).toBe(false);
    expect(report.provider.fidelity.timeoutEnforcement).toBe('worker-termination');
    expect(report.provider.serverVersion).toMatch(/PostgreSQL/i);
  }, 120_000);

  it('passes through the session executor path used by the native provider', async () => {
    const descriptor: SandboxProviderDescriptor = {
      kind: 'pglite-session',
      engine: 'pglite',
      serverVersion: null,
      isolation: 'database-session',
      fidelity: {
        nativeServer: false,
        timeoutEnforcement: 'none',
        catalog: 'partial',
        wireProtocol: 'embedded',
        gaps: ['This session uses the embedded PGlite engine, not a native server.'],
      },
    };
    const provider = new SessionSandboxProvider({
      descriptor,
      createExecutor: () => PGliteExecutor.create(),
    });
    const report = await runSandboxConformance(provider, artifact);
    expectFailures(report);
    expect(report.provider.kind).toBe('pglite-session');
    expect(report.provider.isolation).toBe('database-session');
    expect(report.provider.fidelity.nativeServer).toBe(false);
    expect(report.provider.serverVersion).toMatch(/PostgreSQL/i);
  }, 120_000);

  it.skipIf(!nativeUrl)(
    'passes against a native PostgreSQL sandbox database',
    async () => {
      const { config, password } = parsePostgresUrl(nativeUrl as string);
      // The provider refuses a database that already contains objects, so each
      // conformance run starts from an empty disposable database.
      await resetNativeDatabase(config.database);
      const provider = new NativeSandboxProvider({ config, password });
      try {
        const report = await runSandboxConformance(provider, artifact);
        expectFailures(report);
        expect(report.provider.kind).toBe('native-postgres');
        expect(report.provider.engine).toBe('postgres');
        expect(report.provider.fidelity.nativeServer).toBe(true);
        expect(report.provider.fidelity.timeoutEnforcement).toBe('postgres');
        expect(report.provider.serverVersion).not.toMatch(/PGlite/i);
      } finally {
        await dropNativeDatabase(config.database);
      }
    },
    180_000,
  );
});

function expectFailures(report: SandboxConformanceReport): void {
  const failures = report.checks.filter((check) => check.status === 'FAIL');
  expect(
    failures,
    failures.map((check) => `${check.id}: ${check.detail ?? 'no detail'}`).join('\n'),
  ).toEqual([]);
  expect(report.passed).toBe(true);
}

function parsePostgresUrl(raw: string): { config: ConnectionConfig; password: string } {
  const url = new URL(raw);
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('SEQUELFLOW_NATIVE_PG_URL must use the postgres:// or postgresql:// scheme.');
  }
  const sslMode = (url.searchParams.get('sslmode') ?? 'disable') as SslMode;
  if (!['disable', 'require', 'verify-ca', 'verify-full'].includes(sslMode)) {
    throw new Error(`Unsupported sslmode in SEQUELFLOW_NATIVE_PG_URL: ${sslMode}`);
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!database) throw new Error('SEQUELFLOW_NATIVE_PG_URL must include a database name.');
  return {
    config: {
      host: url.hostname || '127.0.0.1',
      port: url.port ? Number(url.port) : 5432,
      database,
      user: decodeURIComponent(url.username),
      sslMode,
      connectTimeoutMs: 15_000,
      applicationName: 'sequelflow-conformance',
    },
    password: decodeURIComponent(url.password),
  };
}
