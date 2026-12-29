import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { AgentServer } from '../src/agent/agent-server';
import { validateMethodResult } from '../src/protocol/agent';
import {
  CommitFaultProxy,
  connectNative,
  dropNativeDatabase,
  nativeTarget,
  nativeUrl,
  parsePostgresUrl,
  resetNativeDatabase,
} from './native-helpers';

const enabled = nativeUrl() !== undefined;

if (process.env.SEQUELFLOW_REQUIRE_NATIVE === '1' && !enabled) {
  throw new Error(
    'SEQUELFLOW_REQUIRE_NATIVE=1 requires SEQUELFLOW_NATIVE_PG_URL; the ambiguous-commit suite would otherwise be skipped.',
  );
}

const SEED = `
  CREATE TABLE items (id integer PRIMARY KEY, note text NOT NULL);
  INSERT INTO items VALUES (1, 'alpha'), (2, 'beta');
`;

let workerPath: string;
const databases = new Set<string>();

describe.skipIf(!enabled)('real ambiguous COMMIT', () => {
  beforeAll(async () => {
    // This hook lives inside the skipped describe, so the default unit run does
    // not pay for the worker bundle when no native URL is configured.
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
  }, 120_000);

  afterAll(async () => {
    for (const database of databases) await dropNativeDatabase(database);
  });

  it('commits but loses the acknowledgement without claiming success', async () => {
    const outcome = await runAmbiguousCommit('drop-after-commit');
    try {
      // The independent direct connection proves the row change was durable.
      const direct = await connectNative(outcome.targetDatabase);
      try {
        const rows = await direct.query<{ id: number; note: string }>(
          'SELECT id, note FROM items ORDER BY id',
        );
        expect(rows.rows).toEqual([
          { id: 1, note: 'alpha-committed' },
          { id: 2, note: 'beta' },
        ]);
      } finally {
        await direct.close();
      }

      expect(outcome.ledgerBeforeResolution).toContain('"status":"unknown"');
      expect(outcome.ledgerBeforeResolution).toContain('"xid"');
      expect(outcome.ledgerBeforeResolution).not.toContain('alpha-committed');
      expect(lastLedgerEntry(outcome.ledgerBeforeResolution).attempts).toBe(1);
      expect(outcome.historyKinds).toContain('plan.created');
      expect(outcome.historyKinds).not.toContain('plan.applied');
      expect(outcome.replayError).toMatchObject({ code: 'COMMIT_OUTCOME_UNKNOWN' });
      expect(outcome.status).toMatchObject({
        status: 'resolved-committed',
        resolvedAgainstTarget: true,
      });
      expect(outcome.statusAfterRestart).toMatchObject({
        status: 'resolved-committed',
        resolvedAgainstTarget: true,
      });
      expect(outcome.restartApplyError).toMatchObject({ code: 'PLAN_NOT_FOUND' });
    } finally {
      await outcome.dispose();
    }
  }, 180_000);

  it('rolls back and reports an unknown outcome, never a false success', async () => {
    const outcome = await runAmbiguousCommit('drop-before-commit');
    try {
      const direct = await connectNative(outcome.targetDatabase);
      try {
        const rows = await direct.query<{ id: number; note: string }>(
          'SELECT id, note FROM items ORDER BY id',
        );
        expect(rows.rows).toEqual([
          { id: 1, note: 'alpha' },
          { id: 2, note: 'beta' },
        ]);
      } finally {
        await direct.close();
      }

      expect(outcome.ledgerBeforeResolution).toContain('"status":"unknown"');
      expect(lastLedgerEntry(outcome.ledgerBeforeResolution).attempts).toBe(1);
      expect(outcome.historyKinds).not.toContain('plan.applied');
      expect(outcome.replayError).toMatchObject({ code: 'COMMIT_OUTCOME_UNKNOWN' });
      expect(outcome.status).toMatchObject({
        status: 'resolved-aborted',
        resolvedAgainstTarget: true,
      });
    } finally {
      await outcome.dispose();
    }
  }, 180_000);

  it('keeps an unknown outcome unknown until the target can prove it', async () => {
    const outcome = await runAmbiguousCommit('drop-after-commit', {
      resolveWithTarget: false,
    });
    try {
      expect(outcome.status).toMatchObject({
        status: 'unknown',
        resolvedAgainstTarget: false,
      });
      expect(outcome.statusAfterRestart).toMatchObject({
        status: 'unknown',
        resolvedAgainstTarget: false,
      });
      // No retry happened: the direct target still contains a single change and
      // the ledger still records exactly one attempt.
      expect(lastLedgerEntry(outcome.ledgerBeforeResolution).attempts).toBe(1);
      const direct = await connectNative(outcome.targetDatabase);
      try {
        const rows = await direct.query<{ count: string }>('SELECT count(*) AS count FROM items');
        expect(Number(rows.rows[0]?.count)).toBe(2);
      } finally {
        await direct.close();
      }
    } finally {
      await outcome.dispose();
    }
  }, 180_000);
});

interface AmbiguousOutcome {
  readonly targetDatabase: string;
  readonly ledgerBeforeResolution: string;
  readonly historyKinds: string[];
  readonly replayError: unknown;
  readonly status: Record<string, unknown>;
  readonly statusAfterRestart: Record<string, unknown>;
  readonly restartApplyError: unknown;
  readonly dispose: () => Promise<void>;
}

async function runAmbiguousCommit(
  mode: 'drop-after-commit' | 'drop-before-commit',
  options: { resolveWithTarget?: boolean } = {},
): Promise<AmbiguousOutcome> {
  const suffix = randomUUID().slice(0, 8);
  const sourceDatabase = `sequelflow_sandbox_m17_fault_src_${suffix}`;
  const targetDatabase = `sequelflow_sandbox_m17_fault_tgt_${suffix}`;
  databases.add(sourceDatabase);
  databases.add(targetDatabase);
  await resetNativeDatabase(sourceDatabase);
  await resetNativeDatabase(targetDatabase);
  const source = await connectNative(sourceDatabase);
  const target = await connectNative(targetDatabase);
  await source.exec(SEED);
  await target.exec(SEED);
  await source.close();
  await target.close();

  const parsed = parsePostgresUrl(nativeUrl() as string);
  const proxy = await CommitFaultProxy.start(parsed.config.port);
  const ledgerPath = path.join(
    process.cwd(),
    'test',
    '.tmp',
    'native-fault',
    `${randomUUID()}.jsonl`,
  );
  const historyPath = path.join(path.dirname(ledgerPath), `history-${randomUUID()}.jsonl`);
  await mkdir(path.dirname(ledgerPath), { recursive: true });

  const server = new AgentServer({ workerPath, ledgerPath, historyPath });
  let counter = 0;
  const call = async (method: string, params: unknown): Promise<unknown> => {
    const response = await server.handle({ v: 1, id: `req_${++counter}`, method, params });
    if (response.result !== undefined) {
      const validation = validateMethodResult(method, response.result);
      if (!validation.ok) {
        throw new Error(
          `${method} result did not match the protocol contract: ${validation.message}`,
        );
      }
    }
    return response.result;
  };
  const expectFailure = async (method: string, params: unknown): Promise<unknown> => {
    try {
      await call(method, params);
      return undefined;
    } catch (error) {
      return error;
    }
  };

  const proxyConfig = {
    ...parsed.config,
    port: proxy.port,
    database: targetDatabase,
    applicationName: 'sequelflow-fault-target',
  };

  let restarted: AgentServer | undefined;
  try {
    await call('connection.open', {
      connectionId: 'src',
      purpose: 'source',
      config: nativeTarget(sourceDatabase).config,
      password: parsed.password,
    });
    await call('sandbox.create', {
      sandboxId: 'sbx_fault',
      sourceConnectionId: 'src',
      options: { dataMode: 'all', acknowledgeFullData: true },
    });
    const execution = (await call('sandbox.execute', {
      sandboxId: 'sbx_fault',
      contextId: 'ctx',
      sql: "UPDATE items SET note = 'alpha-committed' WHERE id = 1",
      explicitRun: true,
    })) as { id: string };
    await call('connection.open', {
      connectionId: 'tgt',
      purpose: 'target',
      config: proxyConfig,
      password: parsed.password,
    });
    const plan = (await call('promotion.plan', {
      sandboxId: 'sbx_fault',
      targetConnectionId: 'tgt',
      executionIds: [execution.id],
    })) as { id: string; eligible: boolean; blockers: string[] };
    if (!plan.eligible) throw new Error(`plan blocked: ${plan.blockers.join(' ')}`);

    proxy.arm(mode);
    const applyError = await expectFailure('promotion.apply', {
      sandboxId: 'sbx_fault',
      targetConnectionId: 'tgt',
      planId: plan.id,
    });
    expect(applyError).toMatchObject({ code: 'COMMIT_OUTCOME_UNKNOWN' });
    expect(proxy.intervened).toBe(true);

    const replayError = await expectFailure('promotion.apply', {
      sandboxId: 'sbx_fault',
      targetConnectionId: 'tgt',
      planId: plan.id,
    });

    const ledgerBeforeResolution = await readFile(ledgerPath, 'utf8');
    const history = (await call('history.list', {
      kinds: ['plan.created', 'plan.applied', 'plan.rejected'],
      planId: plan.id,
    })) as { events: Array<{ kind: string }> };
    const historyKinds = history.events.map((event) => event.kind);

    // Re-open the same endpoint (same identity) through the still-running proxy,
    // now disarmed, to ask PostgreSQL's transaction log what happened.
    await call('connection.close', { connectionId: 'tgt' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await call('connection.open', {
      connectionId: 'tgt2',
      purpose: 'target',
      config: proxyConfig,
      password: parsed.password,
    });
    const status = (await call('promotion.status', {
      planId: plan.id,
      ...(options.resolveWithTarget === false ? {} : { targetConnectionId: 'tgt2' }),
    })) as Record<string, unknown>;

    // Restart the agent with the same durable paths. The in-memory plan is gone;
    // the ledger is the only surviving record and must still refuse a retry.
    await server.dispose();
    restarted = new AgentServer({ workerPath, ledgerPath, historyPath });
    const restartCall = async (method: string, params: unknown): Promise<unknown> => {
      const response = await restarted?.handle({
        v: 1,
        id: `restart_${++counter}`,
        method,
        params,
      });
      return response?.result;
    };
    await restartCall('connection.open', {
      connectionId: 'src',
      purpose: 'source',
      config: nativeTarget(sourceDatabase).config,
      password: parsed.password,
    });
    await restartCall('connection.open', {
      connectionId: 'tgt',
      purpose: 'target',
      config: proxyConfig,
      password: parsed.password,
    });
    const statusAfterRestart = (await restartCall('promotion.status', {
      planId: plan.id,
      ...(options.resolveWithTarget === false ? {} : { targetConnectionId: 'tgt' }),
    })) as Record<string, unknown>;
    let restartApplyError: unknown;
    try {
      await restartCall('promotion.apply', {
        sandboxId: 'sbx_fault',
        targetConnectionId: 'tgt',
        planId: plan.id,
      });
    } catch (error) {
      restartApplyError = error;
    }

    return {
      targetDatabase,
      ledgerBeforeResolution,
      historyKinds,
      replayError,
      status,
      statusAfterRestart,
      restartApplyError,
      dispose: async () => {
        await restarted?.dispose();
        await proxy.stop();
      },
    };
  } catch (error) {
    await restarted?.dispose();
    await server.dispose();
    await proxy.stop();
    throw error;
  }
}

/**
 * The ledger is append-only, so the newest entry for a plan is the last line.
 * `attempts` on that entry is the durable count of application attempts.
 */
function lastLedgerEntry(text: string): { attempts: number; status: string } {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const last = lines.at(-1);
  if (!last) throw new Error('The promotion ledger was empty.');
  return JSON.parse(last) as { attempts: number; status: string };
}
