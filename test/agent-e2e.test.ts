import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { AgentServer } from '../src/agent/agent-server';
import { validateMethodResult } from '../src/protocol/agent';

const seed = `
  CREATE SCHEMA app;
  CREATE TABLE app.users (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL,
    email text UNIQUE
  );
  CREATE TABLE app.orders (
    id serial PRIMARY KEY,
    user_id integer NOT NULL REFERENCES app.users(id),
    total numeric(12,2) NOT NULL
  );
  INSERT INTO app.users(name,email) VALUES ('Ada','ada@example.com'), ('Grace','grace@example.com');
  INSERT INTO app.orders(user_id,total) VALUES (1,10.00),(2,20.00);
`;

interface Running {
  server: AgentServer;
  sourceServer: PGLiteSocketServer;
  targetServer: PGLiteSocketServer;
  sourceDb: PGlite;
  targetDb: PGlite;
  ledgerPath: string;
  call: (method: string, params: unknown) => Promise<unknown>;
  targetConfig: { host: string; port: number };
}

let running: Running | undefined;
let workerPath: string;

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
});

afterEach(async () => {
  if (!running) return;
  const current = running;
  running = undefined;
  await current.server.dispose();
  await current.targetServer.stop();
  await current.sourceServer.stop();
  await current.sourceDb.close();
  await current.targetDb.close();
});

async function start(
  options: { ledgerPath?: string; historyStoreImages?: boolean; planTtlMs?: number } = {},
): Promise<Running> {
  const sourceDb = new PGlite();
  const targetDb = new PGlite();
  await sourceDb.waitReady;
  await targetDb.waitReady;
  await sourceDb.exec(seed);
  await targetDb.exec(seed);
  const sourceServer = new PGLiteSocketServer({ db: sourceDb, port: 0, host: '127.0.0.1' });
  const targetServer = new PGLiteSocketServer({ db: targetDb, port: 0, host: '127.0.0.1' });
  await sourceServer.start();
  await targetServer.start();
  const ledgerPath =
    options.ledgerPath ??
    path.join(process.cwd(), 'test', '.tmp', 'ledger', `ledger-${randomUUID()}.jsonl`);
  // Each test gets its own history journal; the default places it beside the
  // ledger, and the ledger directory is shared by all test runs.
  const historyPath = path.join(path.dirname(ledgerPath), `history-${randomUUID()}.jsonl`);
  const server = new AgentServer({
    workerPath,
    ledgerPath,
    historyPath,
    ...(options.historyStoreImages !== undefined
      ? { historyStoreImages: options.historyStoreImages }
      : {}),
    ...(options.planTtlMs !== undefined ? { planTtlMs: options.planTtlMs } : {}),
  });
  let counter = 0;
  const call = async (method: string, params: unknown): Promise<unknown> => {
    const response = await server.handle({ v: 1, id: `req_${++counter}`, method, params });
    if (response.result !== undefined) {
      const validation = validateMethodResult(method, response.result);
      if (!validation.ok) {
        throw new Error(
          `${method} result did not match the protocol contract at ${
            validation.path || '<root>'
          }: ${validation.message}`,
        );
      }
    }
    return response.result;
  };
  const result: Running = {
    server,
    sourceServer,
    targetServer,
    sourceDb,
    targetDb,
    ledgerPath,
    call,
    targetConfig: splitAddress(targetServer.getServerConn()),
  };
  running = result;
  return result;
}

function splitAddress(address: string): { host: string; port: number } {
  const index = address.lastIndexOf(':');
  return { host: address.slice(0, index), port: Number(address.slice(index + 1)) };
}

function config(address: { host: string; port: number }) {
  return {
    host: address.host,
    port: address.port,
    database: 'postgres',
    user: 'postgres',
    sslMode: 'disable',
    applicationName: 'sequelflow-test',
  };
}

async function preparePlan(fx: Running): Promise<{ planId: string; sandboxId: string }> {
  const sourceConfig = splitAddress(fx.sourceServer.getServerConn());
  await fx.call('connection.open', {
    connectionId: 'src',
    purpose: 'source',
    config: config(sourceConfig),
    password: '',
  });
  await fx.call('sandbox.create', {
    sandboxId: 'sbx_1',
    sourceConnectionId: 'src',
    options: { dataMode: 'all', acknowledgeFullData: true },
  });
  const update = (await fx.call('sandbox.execute', {
    sandboxId: 'sbx_1',
    contextId: 'ctx',
    sql: "update app.users set name = name || '!' where email is not null",
    explicitRun: true,
  })) as { id: string };
  await fx.call('connection.open', {
    connectionId: 'tgt',
    purpose: 'target',
    config: config(fx.targetConfig),
    password: '',
  });
  const plan = (await fx.call('promotion.plan', {
    sandboxId: 'sbx_1',
    targetConnectionId: 'tgt',
    executionIds: [update.id],
  })) as { id: string; eligible: boolean; blockers: string[] };
  if (!plan.eligible) throw new Error(plan.blockers.join(' '));
  return { planId: plan.id, sandboxId: 'sbx_1' };
}

async function applyOneUpdate(fx: Running): Promise<{
  planId: string;
  applied: { xid?: string; applied: { updates: number; total: number } };
}> {
  const { planId } = await preparePlan(fx);
  const applied = (await fx.call('promotion.apply', {
    sandboxId: 'sbx_1',
    targetConnectionId: 'tgt',
    planId,
  })) as { xid?: string; applied: { updates: number; total: number } };
  return { planId, applied };
}

describe('agent protocol against PostgreSQL wire protocol', () => {
  it('opens a read-only source, runs a sandbox change, and promotes it', async () => {
    const fx = await start();
    const hello = (await fx.call('hello', { protocolVersion: 1 })) as {
      features: {
        sandbox: string;
        dockerSandbox: boolean;
        provider: {
          kind: string;
          engine: string;
          serverVersion: string | null;
          fidelity: { nativeServer: boolean };
        };
      };
    };
    expect(hello.features.sandbox).toBe('pglite-worker');
    expect(hello.features.dockerSandbox).toBe(false);
    expect(hello.features.provider).toMatchObject({
      kind: 'pglite-worker',
      engine: 'pglite',
      serverVersion: null,
      fidelity: { nativeServer: false },
    });

    const sourceConfig = splitAddress(fx.sourceServer.getServerConn());
    const tested = (await fx.call('connection.test', {
      config: config(sourceConfig),
      password: '',
    })) as { database: string; tlsStatus: string };
    expect(tested.database).toBe('postgres');
    expect(['disabled', 'enabled-verified', 'enabled-unverified', 'unknown']).toContain(
      tested.tlsStatus,
    );

    const opened = (await fx.call('connection.open', {
      connectionId: 'src',
      purpose: 'source',
      config: config(sourceConfig),
      password: '',
    })) as { readOnly: boolean; database: string };
    expect(opened.readOnly).toBe(true);

    const introspected = (await fx.call('schema.introspect', {
      connectionId: 'src',
    })) as { tables: Array<{ schema: string; name: string }>; fingerprint: string };
    expect(introspected.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(introspected.tables.map((table) => `${table.schema}.${table.name}`)).toEqual([
      'app.orders',
      'app.users',
    ]);

    const sandbox = (await fx.call('sandbox.create', {
      sandboxId: 'sbx_1',
      sourceConnectionId: 'src',
      options: { dataMode: 'all', acknowledgeFullData: true },
    })) as {
      fingerprint: string;
      schemaMatchesSource: boolean;
      snapshot: { rowCount: number };
      tables: Array<{ schema: string; name: string }>;
      provider: {
        kind: string;
        serverVersion: string | null;
        fidelity: { nativeServer: boolean };
      };
    };
    expect(sandbox.schemaMatchesSource).toBe(true);
    expect(sandbox.snapshot.rowCount).toBe(4);
    expect(sandbox.provider.kind).toBe('pglite-worker');
    expect(sandbox.provider.serverVersion).toMatch(/PostgreSQL/i);
    expect(sandbox.provider.fidelity.nativeServer).toBe(false);
    expect(sandbox.tables.map((table) => `${table.schema}.${table.name}`)).toEqual([
      'app.orders',
      'app.users',
    ]);

    const read = (await fx.call('sandbox.execute', {
      sandboxId: 'sbx_1',
      contextId: 'ctx',
      sql: 'select id, name from app.users order by id',
    })) as { rows: unknown[]; rowCount: number };
    expect(read.rowCount).toBe(2);
    expect(read.rows).toHaveLength(2);

    await expect(
      fx.call('sandbox.execute', {
        sandboxId: 'sbx_1',
        contextId: 'ctx',
        sql: "update app.users set name = 'Augusta' where id = 1",
      }),
    ).rejects.toMatchObject({ code: 'EXPLICIT_RUN_REQUIRED' });

    const update = (await fx.call('sandbox.execute', {
      sandboxId: 'sbx_1',
      contextId: 'ctx',
      sql: "update app.users set name = 'Augusta' where id = 1",
      explicitRun: true,
    })) as { id: string; changes: unknown[]; changeSummary: { total: number } };
    expect(update.changes).toHaveLength(1);
    expect(update.changeSummary.total).toBe(1);

    const refreshed = (await fx.call('sandbox.refresh', { sandboxId: 'sbx_1' })) as {
      fingerprint: string;
      tables: unknown[];
    };
    expect(refreshed.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(refreshed.tables).toHaveLength(2);

    await fx.call('connection.open', {
      connectionId: 'tgt',
      purpose: 'target',
      config: config(fx.targetConfig),
      password: '',
    });
    const plan = (await fx.call('promotion.plan', {
      sandboxId: 'sbx_1',
      targetConnectionId: 'tgt',
      executionIds: [update.id],
    })) as {
      id: string;
      eligible: boolean;
      blockers: string[];
      steps: Array<{ operation: string }>;
    };
    expect(plan.eligible).toBe(true);
    expect(plan.blockers).toEqual([]);
    expect(plan.steps.map((step) => step.operation)).toEqual(['UPDATE']);

    const applied = (await fx.call('promotion.apply', {
      sandboxId: 'sbx_1',
      targetConnectionId: 'tgt',
      planId: plan.id,
    })) as { applied: { total: number } };
    expect(applied.applied.total).toBe(1);
    const targetRows = await fx.targetDb.query<{ name: string }>(
      'select name from app.users where id = 1',
    );
    expect(targetRows.rows[0]?.name).toBe('Augusta');

    await expect(
      fx.call('promotion.apply', {
        sandboxId: 'sbx_1',
        targetConnectionId: 'tgt',
        planId: plan.id,
      }),
    ).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });

    const cancelled = (await fx.call('cancel', { requestId: 'req_missing' })) as {
      cancelled: boolean;
    };
    expect(cancelled.cancelled).toBe(false);

    const reset = (await fx.call('sandbox.reset', { sandboxId: 'sbx_1' })) as {
      sandboxId: string;
      fingerprint: string;
    };
    expect(reset.sandboxId).toBe('sbx_1');
    expect(reset.fingerprint).toMatch(/^[a-f0-9]{64}$/);

    await expect(fx.call('sandbox.destroy', { sandboxId: 'sbx_1' })).resolves.toEqual({
      destroyed: true,
    });
    await expect(fx.call('connection.close', { connectionId: 'src' })).resolves.toEqual({
      closed: true,
    });
  }, 60_000);

  it('blocks unsupported statements at the agent, not only in the UI', async () => {
    const fx = await start();
    const sourceConfig = splitAddress(fx.sourceServer.getServerConn());
    await fx.call('connection.open', {
      connectionId: 'src',
      purpose: 'source',
      config: config(sourceConfig),
      password: '',
    });
    await fx.call('sandbox.create', {
      sandboxId: 'sbx_1',
      sourceConnectionId: 'src',
      options: { dataMode: 'all', acknowledgeFullData: true },
    });
    await expect(
      fx.call('sandbox.execute', {
        sandboxId: 'sbx_1',
        contextId: 'ctx',
        sql: "copy app.users to program 'echo pwned'",
        explicitRun: true,
      }),
    ).rejects.toMatchObject({ code: 'POLICY_BLOCKED' });
    await expect(
      fx.call('sandbox.execute', {
        sandboxId: 'sbx_1',
        contextId: 'ctx',
        sql: 'drop table app.orders',
        explicitRun: true,
      }),
    ).resolves.toBeTruthy();
    const promotion = (await fx.call('sandbox.execute', {
      sandboxId: 'sbx_1',
      contextId: 'ctx',
      sql: 'select 1',
    })) as { rows: Array<{ '?column?': number }> };
    expect(promotion.rows[0]?.['?column?']).toBe(1);
  }, 60_000);

  it('blocks a drifted target at plan time and again inside apply', async () => {
    const fx = await start();
    const sourceConfig = splitAddress(fx.sourceServer.getServerConn());
    await fx.call('connection.open', {
      connectionId: 'src',
      purpose: 'source',
      config: config(sourceConfig),
      password: '',
    });
    await fx.call('sandbox.create', {
      sandboxId: 'sbx_1',
      sourceConnectionId: 'src',
      options: { dataMode: 'all', acknowledgeFullData: true },
    });
    const update = (await fx.call('sandbox.execute', {
      sandboxId: 'sbx_1',
      contextId: 'ctx',
      sql: "update app.users set name = name || '!' where email is not null",
      explicitRun: true,
    })) as { id: string; changes: unknown[] };
    expect(update.changes).toHaveLength(2);

    await fx.call('connection.open', {
      connectionId: 'tgt',
      purpose: 'target',
      config: config(fx.targetConfig),
      password: '',
    });

    // A row that matches the statement now exists only on the target.
    await fx.targetDb.exec("insert into app.users(name,email) values ('Zoe','zoe@example.com')");
    const blocked = (await fx.call('promotion.plan', {
      sandboxId: 'sbx_1',
      targetConnectionId: 'tgt',
      executionIds: [update.id],
    })) as { eligible: boolean; blockers: string[]; coverage: Array<{ kind: string }> };
    expect(blocked.eligible).toBe(false);
    expect(blocked.blockers.join(' ')).toMatch(/different row set/i);
    expect(blocked.coverage.map((entry) => entry.kind)).toEqual(['selector']);

    // Restore the reviewed row set; the plan is now eligible.
    await fx.targetDb.exec("delete from app.users where email = 'zoe@example.com'");
    const plan = (await fx.call('promotion.plan', {
      sandboxId: 'sbx_1',
      targetConnectionId: 'tgt',
      executionIds: [update.id],
    })) as { id: string; eligible: boolean; blockers: string[] };
    expect(plan.blockers).toEqual([]);
    expect(plan.eligible).toBe(true);

    // Drift again after planning: apply is authoritative and must refuse.
    await fx.targetDb.exec("insert into app.users(name,email) values ('Zoe','zoe@example.com')");
    await expect(
      fx.call('promotion.apply', {
        sandboxId: 'sbx_1',
        targetConnectionId: 'tgt',
        planId: plan.id,
      }),
    ).rejects.toMatchObject({ code: 'PLAN_COVERAGE_MISMATCH' });

    await fx.targetDb.exec("delete from app.users where email = 'zoe@example.com'");
    const applied = (await fx.call('promotion.apply', {
      sandboxId: 'sbx_1',
      targetConnectionId: 'tgt',
      planId: plan.id,
    })) as { applied: { total: number } };
    expect(applied.applied.total).toBe(2);
    const names = await fx.targetDb.query<{ name: string }>(
      'select name from app.users order by id',
    );
    expect(names.rows.map((row) => row.name)).toEqual(['Ada!', 'Grace!']);
  }, 90_000);

  it('records a durable ledger entry and reports committed status from a new agent instance', async () => {
    const fx = await start();
    const { planId, applied } = await applyOneUpdate(fx);
    expect(applied.xid).toMatch(/^\d+$/);
    expect(applied.applied).toMatchObject({ updates: 2, total: 2 });

    const status = (await fx.call('promotion.status', { planId })) as {
      status: string;
      resolvedAgainstTarget: boolean;
      xid: string;
      summary: { updates: number; total: number };
    };
    expect(status).toMatchObject({
      status: 'committed',
      resolvedAgainstTarget: false,
      xid: applied.xid,
    });
    expect(status.summary).toMatchObject({ updates: 2, total: 2 });

    // A fresh agent process instance reads the same ledger file.
    const restarted = new AgentServer({ workerPath, ledgerPath: fx.ledgerPath });
    try {
      const again = await restarted.handle({
        v: 1,
        id: 'r1',
        method: 'promotion.status',
        params: { planId },
      });
      expect(again.result).toMatchObject({ status: 'committed', resolvedAgainstTarget: false });
    } finally {
      await restarted.dispose();
    }

    const missing = (await fx.call('promotion.status', {
      planId: 'plan_that_was_never_applied',
    })) as { status: string };
    expect(missing.status).toBe('not-found');
  }, 90_000);

  it('resolves an unconfirmed attempt against the target transaction log', async () => {
    const fx = await start();
    const { planId, applied } = await applyOneUpdate(fx);

    // Simulate a crash after COMMIT but before the local "committed" append:
    // the last durable snapshot for this plan becomes `applying`, with the xid
    // the apply transaction recorded before any row write.
    const text = await readFile(fx.ledgerPath, 'utf8');
    const record = JSON.parse(text.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>;
    expect(record.planId).toBe(planId);
    record.status = 'pending';
    record.resolvedAgainstTarget = false;
    delete record.finishedAt;
    delete record.resolvedAt;
    await appendFile(fx.ledgerPath, `${JSON.stringify(record)}\n`, 'utf8');

    // The PGlite socket server accepts one client at a time. Stop the first
    // agent and its target connection before the restarted agent reconnects.
    await fx.server.dispose();

    const restarted = new AgentServer({ workerPath, ledgerPath: fx.ledgerPath });
    try {
      await restarted.handle({
        v: 1,
        id: 'r1',
        method: 'connection.open',
        params: {
          connectionId: 'tgt2',
          purpose: 'target',
          config: config(fx.targetConfig),
          password: '',
        },
      });
      const response = await restarted.handle({
        v: 1,
        id: 'r2',
        method: 'promotion.status',
        params: { planId, targetConnectionId: 'tgt2' },
      });
      expect(response.result).toMatchObject({
        status: 'resolved-committed',
        resolvedAgainstTarget: true,
        xid: applied.xid,
      });
    } finally {
      await restarted.dispose();
    }
  }, 90_000);

  it('refuses to apply when the attempt cannot be recorded durably', async () => {
    const fx = await start();
    const sourceConfig = splitAddress(fx.sourceServer.getServerConn());
    await fx.call('connection.open', {
      connectionId: 'src',
      purpose: 'source',
      config: config(sourceConfig),
      password: '',
    });
    await fx.call('sandbox.create', {
      sandboxId: 'sbx_1',
      sourceConnectionId: 'src',
      options: { dataMode: 'all', acknowledgeFullData: true },
    });
    const update = (await fx.call('sandbox.execute', {
      sandboxId: 'sbx_1',
      contextId: 'ctx',
      sql: "update app.users set name = name || '!' where email is not null",
      explicitRun: true,
    })) as { id: string };
    await fx.call('connection.open', {
      connectionId: 'tgt',
      purpose: 'target',
      config: config(fx.targetConfig),
      password: '',
    });
    const plan = (await fx.call('promotion.plan', {
      sandboxId: 'sbx_1',
      targetConnectionId: 'tgt',
      executionIds: [update.id],
    })) as { id: string; eligible: boolean };

    await mkdir(path.dirname(fx.ledgerPath), { recursive: true });
    await writeFile(fx.ledgerPath, 'not-json\n', 'utf8');

    await expect(
      fx.call('promotion.apply', {
        sandboxId: 'sbx_1',
        targetConnectionId: 'tgt',
        planId: plan.id,
      }),
    ).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });

    const rows = await fx.targetDb.query<{ name: string }>(
      'select name from app.users order by id',
    );
    expect(rows.rows.map((row) => row.name)).toEqual(['Ada', 'Grace']);
  }, 90_000);

  it('records a review history of the review without row values by default', async () => {
    const fx = await start();
    const { planId } = await applyOneUpdate(fx);

    const exported = (await fx.call('history.export', {})) as {
      events: Array<{ kind: string; planId?: string; data: Record<string, unknown> }>;
      promotions: Array<{ planId: string; status: string; xid?: string }>;
      truncated: boolean;
      diagnostics: { droppedEvents: number; prunedEvents: number; corruptArchives: number };
    };
    const kinds = exported.events.map((event) => event.kind);
    expect(kinds.indexOf('sandbox.created')).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf('statement.executed')).toBeGreaterThan(kinds.indexOf('sandbox.created'));
    expect(kinds.indexOf('plan.created')).toBeGreaterThan(kinds.indexOf('statement.executed'));
    expect(kinds.indexOf('plan.applied')).toBeGreaterThan(kinds.indexOf('plan.created'));

    const appliedEvent = exported.events.find((event) => event.kind === 'plan.applied');
    expect(appliedEvent?.planId).toBe(planId);
    expect(appliedEvent?.data).toMatchObject({ ledgerRecorded: true });
    expect(typeof appliedEvent?.data.xid).toBe('string');

    const executed = exported.events.find((event) => event.kind === 'statement.executed');
    expect(executed?.data).toMatchObject({
      statementType: 'UpdateStmt',
      changes: 2,
      truncated: false,
      retained: true,
    });
    expect(executed?.data.images).toBeUndefined();
    // Row values must not appear anywhere in the default export.
    expect(JSON.stringify(exported)).not.toContain('Ada!');

    expect(exported.promotions).toHaveLength(1);
    expect(exported.promotions[0]).toMatchObject({ planId, status: 'committed' });
    expect(exported.diagnostics.droppedEvents).toBe(0);
    expect(exported.truncated).toBe(false);
  }, 90_000);

  it('stores captured images only when the operator opts in', async () => {
    const fx = await start({ historyStoreImages: true });
    await applyOneUpdate(fx);
    const exported = (await fx.call('history.export', {})) as {
      events: Array<{ kind: string; data: Record<string, unknown> }>;
    };
    const executed = exported.events.find((event) => event.kind === 'statement.executed');
    expect(executed?.data.images).toBeDefined();
    expect(JSON.stringify(executed?.data.images)).toContain('Ada!');
  }, 90_000);

  it('records a refused apply and an expired plan in the history', async () => {
    const fx = await start({ planTtlMs: 5 });
    const { planId } = await preparePlan(fx);

    await expect(
      fx.call('promotion.apply', {
        sandboxId: 'sbx_1',
        targetConnectionId: 'tgt',
        planId: 'promotion_never_created',
      }),
    ).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });

    await new Promise((resolve) => setTimeout(resolve, 20));

    await expect(
      fx.call('promotion.apply', { sandboxId: 'sbx_1', targetConnectionId: 'tgt', planId }),
    ).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });

    const exported = (await fx.call('history.export', {})) as {
      events: Array<{ kind: string; planId?: string; data: Record<string, unknown> }>;
    };
    const rejected = exported.events.find((event) => event.kind === 'plan.rejected');
    expect(rejected).toMatchObject({
      planId: 'promotion_never_created',
      data: { code: 'PLAN_NOT_FOUND' },
    });
    const expired = exported.events.find((event) => event.kind === 'plan.expired');
    expect(expired?.planId).toBe(planId);

    // Neither refusal touched the target, and neither wrote a ledger attempt.
    const rows = await fx.targetDb.query<{ name: string }>(
      'select name from app.users order by id',
    );
    expect(rows.rows.map((row) => row.name)).toEqual(['Ada', 'Grace']);
    const status = (await fx.call('promotion.status', { planId })) as { status: string };
    expect(status.status).toBe('not-found');
  }, 90_000);

  it('records a blocked plan with its reasons', async () => {
    const fx = await start();
    const sourceConfig = splitAddress(fx.sourceServer.getServerConn());
    await fx.call('connection.open', {
      connectionId: 'src',
      purpose: 'source',
      config: config(sourceConfig),
      password: '',
    });
    await fx.call('sandbox.create', {
      sandboxId: 'sbx_1',
      sourceConnectionId: 'src',
      options: { dataMode: 'all', acknowledgeFullData: true },
    });
    const update = (await fx.call('sandbox.execute', {
      sandboxId: 'sbx_1',
      contextId: 'ctx',
      sql: "update app.users set name = name || '!' where email is not null",
      explicitRun: true,
      limits: { maxChangeRecords: 1 },
    })) as { id: string };
    await fx.call('connection.open', {
      connectionId: 'tgt',
      purpose: 'target',
      config: config(fx.targetConfig),
      password: '',
    });
    const plan = (await fx.call('promotion.plan', {
      sandboxId: 'sbx_1',
      targetConnectionId: 'tgt',
      executionIds: [update.id],
    })) as { id: string; eligible: boolean; blockers: string[] };
    expect(plan.eligible).toBe(false);
    expect(plan.blockers.length).toBeGreaterThan(0);

    const exported = (await fx.call('history.export', {})) as {
      events: Array<{ kind: string; planId?: string; data: Record<string, unknown> }>;
    };
    const blocked = exported.events.find((event) => event.kind === 'plan.blocked');
    expect(blocked?.planId).toBe(plan.id);
    expect(Array.isArray(blocked?.data.blockers)).toBe(true);
    expect((blocked?.data.blockers as string[]).length).toBeGreaterThan(0);
  }, 90_000);
});
