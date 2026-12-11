import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentClient, AgentClientError } from '../src/extension/agent-client';
import { validateMethodParams, validateMethodResult } from '../src/protocol/agent';

/**
 * A tiny stand-in agent that answers with canned payloads. It lets the test
 * drive the real AgentClient line protocol without a database or worker.
 */
const FIXTURE = String.raw`
const readline = require('node:readline');

const validHello = {
  protocolVersion: 1,
  agentVersion: '0.1.0-fixture',
  nodeVersion: 'v26.0.0',
  features: {
    sandbox: 'pglite-worker',
    dockerSandbox: false,
    promotion: ['INSERT', 'UPDATE', 'DELETE'],
    provider: {
      kind: 'pglite-worker',
      engine: 'pglite',
      serverVersion: 'PostgreSQL 19.0 (PGlite 0.6.1)',
      isolation: 'worker-thread',
      fidelity: {
        nativeServer: false,
        timeoutEnforcement: 'worker-termination',
        catalog: 'partial',
        wireProtocol: 'embedded',
        gaps: ['fixture gap'],
      },
    },
  },
  extraField: 'preserved',
};

const invalidHello = {
  ...validHello,
  features: { ...validHello.features, provider: { kind: 'pglite-worker' } },
};

const execution = {
  id: 'exec_fixture',
  contextId: 'ctx',
  statementType: 'SelectStmt',
  columns: [{ name: 'x', dataTypeID: 23 }],
  rows: [{ x: 1 }],
  rowCount: 1,
  durationMs: 3,
  truncated: false,
  limitReached: false,
  changes: [],
  changeSummary: { inserts: 0, updates: 0, deletes: 0, total: 0, truncated: false },
  changesTruncated: false,
  schemaChanged: false,
  warnings: [],
  extraField: 'kept',
};

function send(id, result) {
  process.stdout.write(JSON.stringify({ v: 1, id, type: 'response', ok: true, result }) + '\n');
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  const params = request.params || {};
  switch (request.method) {
    case 'hello':
      send(request.id, params.protocolVersion === 2 ? invalidHello : validHello);
      return;
    case 'sandbox.execute':
      send(request.id, params.contextId === 'malformed' ? { id: 'exec_partial' } : execution);
      return;
    case 'connection.close':
      send(request.id, { closed: params.connectionId !== 'false' });
      return;
    case 'shutdown':
      send(request.id, { shutdown: true });
      setTimeout(() => process.exit(0), 10);
      return;
    default:
      send(request.id, {});
  }
});
`;

describe('agent response contracts', () => {
  let directory: string;
  let client: AgentClient;

  beforeAll(async () => {
    directory = path.join(process.cwd(), 'test', '.tmp', 'response-contract');
    await mkdir(directory, { recursive: true });
    const fixturePath = path.join(directory, 'fixture.cjs');
    await writeFile(fixturePath, FIXTURE, 'utf8');
    client = new AgentClient({ agentPath: fixturePath });
  });

  afterAll(async () => {
    await client?.dispose();
    await rm(directory, { recursive: true, force: true });
  });

  it('accepts a valid hello and does not strip unknown fields', async () => {
    const hello = await client.hello();
    expect(hello.agentVersion).toBe('0.1.0-fixture');
    expect(hello.features?.provider?.kind).toBe('pglite-worker');
    expect((hello as { extraField?: string }).extraField).toBe('preserved');
  });

  it('returns a valid sandbox execution result unchanged', async () => {
    const result = await client.request<{ rowCount: number; rows: unknown[]; extraField: string }>(
      'sandbox.execute',
      { sandboxId: 'sbx_fixture', contextId: 'ctx', sql: 'select 1' },
    );
    expect(result.rowCount).toBe(1);
    expect(result.rows).toEqual([{ x: 1 }]);
    expect(result.extraField).toBe('kept');
  });

  it('rejects a malformed method result with INVALID_RESPONSE', async () => {
    await expect(
      client.request('sandbox.execute', {
        sandboxId: 'sbx_fixture',
        contextId: 'malformed',
        sql: 'select 1',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('rejects an invalid provider descriptor in hello', async () => {
    await expect(client.request('hello', { protocolVersion: 2 })).rejects.toBeInstanceOf(
      AgentClientError,
    );
    await expect(client.request('hello', { protocolVersion: 2 })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  it('rejects a false success flag for connection.close', async () => {
    await expect(
      client.request('connection.close', { connectionId: 'false' }),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('rejects invalid params before the request reaches the agent', async () => {
    // Simulate a runtime value that violates the compile-time contract, as a
    // malformed webview or configuration value could.
    const params = { sandboxId: 123 } as unknown as { sandboxId: string };
    const error = await client.request('sandbox.destroy', params).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(AgentClientError);
    expect(error).toMatchObject({ code: 'INVALID_REQUEST' });
  });
});

describe('validateMethodParams', () => {
  it('accepts unknown methods rather than inventing a contract', () => {
    expect(validateMethodParams('not.a.method', { anything: true })).toEqual({ ok: true });
  });

  it('accepts a valid request and rejects a wrong type with a path', () => {
    expect(validateMethodParams('sandbox.destroy', { sandboxId: 'sbx_1' })).toEqual({ ok: true });
    const invalid = validateMethodParams('sandbox.destroy', { sandboxId: 123 });
    expect(invalid.ok).toBe(false);
    expect(invalid.path).toBe('sandboxId');
    expect(invalid.message).toBeTruthy();
  });

  it('rejects unexpected keys because request schemas are strict', () => {
    const invalid = validateMethodParams('sandbox.destroy', {
      sandboxId: 'sbx_1',
      injected: 'value',
    });
    expect(invalid.ok).toBe(false);
  });

  it('does not echo request values in the error', () => {
    const invalid = validateMethodParams('sandbox.destroy', {
      sandboxId: 'sbx_1',
      passwordHint: 'super-secret-value',
    });
    expect(invalid.ok).toBe(false);
    expect(JSON.stringify(invalid)).not.toContain('super-secret-value');
  });
});

describe('validateMethodResult', () => {
  it('accepts unknown methods rather than inventing a contract', () => {
    expect(validateMethodResult('not.a.method', { anything: true })).toEqual({ ok: true });
  });

  it('reports the failing path for a malformed plan', () => {
    const result = validateMethodResult('promotion.plan', { id: 'plan_1' });
    expect(result.ok).toBe(false);
    expect(result.path).toBeDefined();
    expect(result.message).toBeTruthy();
  });

  it('accepts a minimal valid destroy result', () => {
    expect(validateMethodResult('sandbox.destroy', { destroyed: true })).toEqual({ ok: true });
    expect(validateMethodResult('sandbox.destroy', { destroyed: false }).ok).toBe(false);
  });
});
