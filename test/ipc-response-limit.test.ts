import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { MAX_IPC_MESSAGE_BYTES } from '../src/protocol/agent';

/**
 * Drives the real agent entry point over its real stdio protocol. The other
 * agent tests call `AgentServer.handle` directly, which cannot observe the IPC
 * line encoder in `main.ts`. This test exists specifically to prove that a
 * genuinely oversized *result* is turned into one small `MESSAGE_TOO_LARGE`
 * reply at the process boundary instead of a line the client must reject.
 */
interface AgentClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly maxLineBytes: number;
  call: (method: string, params: unknown, timeoutMs?: number) => Promise<unknown>;
  close: () => Promise<void>;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function start(paths: { agent: string }): AgentClient {
  const child = spawn(process.execPath, [paths.agent], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8');
  let buffer = '';
  let maxLineBytes = 0;
  let counter = 0;
  let stderr = '';
  const pending = new Map<string, PendingCall>();
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      maxLineBytes = Math.max(maxLineBytes, Buffer.byteLength(line, 'utf8'));
      if (line.trim().length === 0) continue;
      const message = JSON.parse(line) as {
        id?: string;
        ok?: boolean;
        result?: unknown;
        error?: { code: string; message: string };
      };
      if (typeof message.id !== 'string') continue;
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok) {
        entry.resolve(message.result);
      } else {
        const error = new Error(
          `${message.error?.code ?? 'UNKNOWN'}: ${message.error?.message ?? ''}`,
        ) as Error & { code?: string };
        error.code = message.error?.code;
        entry.reject(error);
      }
    }
  });
  child.on('exit', (code) => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(
        new Error(`agent exited with ${String(code)} before answering ${id}: ${stderr.trim()}`),
      );
    }
  });
  const call = (method: string, params: unknown, timeoutMs = 120_000): Promise<unknown> => {
    const id = `req_${++counter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timed out waiting for ${method}; stderr: ${stderr.trim()}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ v: 1, id, method, params })}\n`);
    });
  };
  const close = async (): Promise<void> => {
    try {
      await call('shutdown', {}, 5_000);
    } catch {
      // The shutdown reply races process exit; killing below is authoritative.
    }
    child.kill('SIGTERM');
  };
  return {
    child,
    get maxLineBytes() {
      return maxLineBytes;
    },
    call,
    close,
  };
}

describe('agent IPC response limit', () => {
  let sourceDb: PGlite;
  let sourceServer: PGLiteSocketServer;
  let agent: AgentClient;
  let config: {
    host: string;
    port: number;
    database: string;
    user: string;
    sslMode: 'disable';
  };

  beforeAll(async () => {
    const dir = path.join(process.cwd(), 'test', '.tmp', 'ipc-agent');
    await mkdir(dir, { recursive: true });
    const agentPath = path.join(dir, 'main.js');
    await build({
      entryPoints: [path.join(process.cwd(), 'src/agent/main.ts')],
      outfile: agentPath,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      external: ['@electric-sql/pglite', 'libpg-query', 'pg'],
      logLevel: 'silent',
    });
    // `main.ts` resolves its worker next to its own directory, exactly as the
    // packaged `dist/agent.js` resolves `dist/sandbox-worker.js`.
    await build({
      entryPoints: [path.join(process.cwd(), 'src/agent/sandbox/sandbox-worker.ts')],
      outfile: path.join(dir, 'sandbox-worker.js'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      external: ['@electric-sql/pglite'],
      logLevel: 'silent',
    });

    sourceDb = new PGlite();
    await sourceDb.waitReady;
    await sourceDb.exec(`
      CREATE SCHEMA app;
      CREATE TABLE app.docs (
        id integer PRIMARY KEY,
        body text NOT NULL
      );
    `);
    sourceServer = new PGLiteSocketServer({ db: sourceDb, port: 0, host: '127.0.0.1' });
    await sourceServer.start();
    const address = sourceServer.getServerConn();
    const split = address.lastIndexOf(':');
    config = {
      host: address.slice(0, split),
      port: Number(address.slice(split + 1)),
      database: 'postgres',
      user: 'postgres',
      sslMode: 'disable',
    };
    agent = start({ agent: agentPath });
    await agent.call('hello', { protocolVersion: 1 });
    await agent.call('connection.open', {
      connectionId: 'src',
      purpose: 'source',
      config,
      password: '',
    });
  }, 120_000);

  afterAll(async () => {
    await agent?.close();
    await sourceServer?.stop();
    await sourceDb?.close();
  });

  it('bounds captured change bytes so a wide mutation stays under the IPC cap at default limits', async () => {
    await agent.call('sandbox.create', {
      sandboxId: 'sbx_bounded',
      sourceConnectionId: 'src',
      options: { dataMode: 'none' },
    });

    // 20 rows x 1 MB of text is far above the 5 MiB default change budget. The
    // database-side counter must stop recording and mark the set incomplete, so
    // the reply stays small instead of becoming a giant line the client rejects.
    const result = (await agent.call('sandbox.execute', {
      sandboxId: 'sbx_bounded',
      contextId: 'ctx',
      sql: `INSERT INTO app.docs(id, body)
            SELECT g, repeat('c', 1000000) FROM generate_series(1, 20) AS g`,
      explicitRun: true,
    })) as {
      rowCount: number;
      changes: unknown[];
      changesTruncated: boolean;
      warnings: string[];
    };

    expect(result.rowCount).toBe(20);
    expect(result.changesTruncated).toBe(true);
    expect(result.changes.length).toBeGreaterThan(0);
    expect(result.changes.length).toBeLessThan(20);
    expect(result.warnings.join(' ')).toMatch(/change limit/i);
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThan(MAX_IPC_MESSAGE_BYTES);
    expect(agent.maxLineBytes).toBeLessThanOrEqual(MAX_IPC_MESSAGE_BYTES);

    const count = (await agent.call('sandbox.execute', {
      sandboxId: 'sbx_bounded',
      contextId: 'ctx',
      sql: 'SELECT count(*)::int AS n FROM app.docs',
    })) as { rows: Array<{ n: number }> };
    expect(count.rows[0]?.n).toBe(20);

    await agent.call('sandbox.destroy', { sandboxId: 'sbx_bounded' });
  }, 180_000);

  it('answers a genuine over-16-MiB result with one small MESSAGE_TOO_LARGE reply and keeps serving', async () => {
    const hello = (await agent.call('hello', { protocolVersion: 1 })) as {
      agentVersion: string;
    };
    expect(typeof hello.agentVersion).toBe('string');

    await agent.call('sandbox.create', {
      sandboxId: 'sbx_ceiling',
      sourceConnectionId: 'src',
      options: { dataMode: 'none' },
    });

    // Returned rows and captured change records are capped independently, so a
    // caller that raises both to the protocol ceiling can still produce a reply
    // above the 16 MiB IPC cap: 11 x 1 MB returned rows plus 11 x 1 MB change
    // images is roughly 22 MB.
    const limits = {
      maxResultBytes: 12 * 1024 * 1024,
      maxChangeBytes: 12 * 1024 * 1024,
    };
    const attacking = agent.call('sandbox.execute', {
      sandboxId: 'sbx_ceiling',
      contextId: 'ctx',
      sql: `INSERT INTO app.docs(id, body)
            SELECT g, repeat('x', 1000000) FROM generate_series(1, 11) AS g
            RETURNING id, body`,
      limits,
      explicitRun: true,
    });
    await expect(attacking).rejects.toMatchObject({ code: 'MESSAGE_TOO_LARGE' });
    await expect(attacking).rejects.toThrow(/16[0-9,]*-byte IPC limit|IPC limit/i);

    // The agent must not have written the oversized line; every line it did
    // write has to satisfy the same cap the client enforces.
    expect(agent.maxLineBytes).toBeLessThanOrEqual(MAX_IPC_MESSAGE_BYTES);

    // The sandbox mutation itself succeeded; coupling the response limit to a
    // silent rollback would be a different (and surprising) behavior. The
    // error only says the result could not be delivered.
    const count = (await agent.call('sandbox.execute', {
      sandboxId: 'sbx_ceiling',
      contextId: 'ctx',
      sql: 'SELECT count(*)::int AS n FROM app.docs',
    })) as { rows: Array<{ n: number }> };
    expect(count.rows[0]?.n).toBe(11);

    // The same process must still answer a normal request after the rejection.
    const recovered = (await agent.call('hello', { protocolVersion: 1 })) as {
      agentVersion: string;
    };
    expect(recovered.agentVersion).toBe(hello.agentVersion);

    // A second oversized result is rejected the same way: the guard is not a
    // one-shot state flag that leaves the channel open to a later giant line.
    await expect(
      agent.call('sandbox.execute', {
        sandboxId: 'sbx_ceiling',
        contextId: 'ctx',
        sql: `INSERT INTO app.docs(id, body)
              SELECT g, repeat('y', 1000000) FROM generate_series(101, 111) AS g
              RETURNING id, body`,
        limits,
        explicitRun: true,
      }),
    ).rejects.toMatchObject({ code: 'MESSAGE_TOO_LARGE' });
    expect(agent.maxLineBytes).toBeLessThanOrEqual(MAX_IPC_MESSAGE_BYTES);

    await agent.call('sandbox.destroy', { sandboxId: 'sbx_ceiling' });
  }, 180_000);
});
