import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PgExecutor } from '../src/agent/postgres/pg-executor';
import { PGliteExecutor } from '../src/agent/postgres/pglite-executor';
import {
  NATIVE_EMPTY_DATABASE_CHECK_SQL,
  NATIVE_SANDBOX_DATABASE_PREFIX,
  NativeSandboxProvider,
  assertDedicatedSandboxDatabase,
  nativeSandboxDescriptor,
} from '../src/agent/sandbox/native-provider';
import { buildConformanceArtifact } from '../src/agent/sandbox/conformance';
import type { SnapshotArtifact } from '../src/agent/sandbox/snapshot';

let db: PGlite;
let server: PGLiteSocketServer;
let address: { host: string; port: number };
let artifact: SnapshotArtifact;

beforeAll(async () => {
  db = new PGlite();
  await db.waitReady;
  server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' });
  await server.start();
  const value = server.getServerConn();
  const index = value.lastIndexOf(':');
  address = { host: value.slice(0, index), port: Number(value.slice(index + 1)) };

  const source = await PGliteExecutor.create();
  try {
    artifact = await buildConformanceArtifact(source);
  } finally {
    await source.close();
  }
});

afterAll(async () => {
  await server.stop();
  await db.close();
});

function config(database: string) {
  return {
    host: address.host,
    port: address.port,
    database,
    user: 'postgres',
    sslMode: 'disable' as const,
    applicationName: 'sequelflow-native-preflight-test',
  };
}

describe('native sandbox preflight', () => {
  it('declares native fidelity and a sandbox database prefix', () => {
    expect(NATIVE_SANDBOX_DATABASE_PREFIX).toBe('sequelflow_sandbox_');
    expect(nativeSandboxDescriptor()).toMatchObject({
      kind: 'native-postgres',
      engine: 'postgres',
      isolation: 'database-session',
      fidelity: {
        nativeServer: true,
        timeoutEnforcement: 'postgres',
        catalog: 'full',
        wireProtocol: 'postgres',
      },
    });
  });

  it('refuses an endpoint that reports PGlite instead of native PostgreSQL', async () => {
    const executor = await PgExecutor.connect(config('postgres'), '');
    try {
      await expect(assertDedicatedSandboxDatabase(executor, 'postgres')).rejects.toMatchObject({
        code: 'NATIVE_SANDBOX_NOT_NATIVE',
      });
    } finally {
      await executor.close();
    }
  });

  it('refuses a connection that reached a different database than configured', async () => {
    const executor = await PgExecutor.connect(config('postgres'), '');
    try {
      await expect(
        assertDedicatedSandboxDatabase(executor, 'sequelflow_sandbox_expected'),
      ).rejects.toMatchObject({ code: 'NATIVE_SANDBOX_DATABASE_MISMATCH' });
    } finally {
      await executor.close();
    }
  });

  it('executes the empty-database check without a dialect error', async () => {
    const executor = await PgExecutor.connect(config('postgres'), '');
    try {
      const result = await executor.query(NATIVE_EMPTY_DATABASE_CHECK_SQL);
      expect(result.rows).toEqual([]);
    } finally {
      await executor.close();
    }
  });

  it('aborts provisioning before applying snapshot DDL to a non-native endpoint', async () => {
    const provider = new NativeSandboxProvider({ config: config('postgres'), password: '' });
    await expect(provider.provision(artifact)).rejects.toMatchObject({
      code: 'NATIVE_SANDBOX_NOT_NATIVE',
    });
    const applied = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'app'`,
    );
    expect(applied.rows[0]?.count).toBe(0);
  });
});
