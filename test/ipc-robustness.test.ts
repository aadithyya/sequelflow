import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AgentClient, AgentClientError } from '../src/extension/agent-client';
import { MAX_IPC_MESSAGE_BYTES, type MethodParams } from '../src/protocol/agent';

const FIXTURE = String.raw`
const readline = require('node:readline');

const execution = {
  id: 'exec_ipc',
  contextId: 'ctx',
  statementType: 'SelectStmt',
  columns: [{ name: 'x', dataTypeID: 23 }],
  rows: [{ x: 1 }],
  rowCount: 1,
  durationMs: 1,
  truncated: false,
  limitReached: false,
  changes: [],
  changeSummary: { inserts: 0, updates: 0, deletes: 0, total: 0, truncated: false },
  changesTruncated: false,
  schemaChanged: false,
  warnings: [],
};

function write(line) {
  process.stdout.write(line + '\n');
}
function send(id, result) {
  write(JSON.stringify({ v: 1, id, type: 'response', ok: true, result }));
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
  if (request.method === 'shutdown') {
    send(request.id, { shutdown: true });
    setTimeout(() => process.exit(0), 10);
    return;
  }
  if (request.method !== 'sandbox.execute') {
    send(request.id, {});
    return;
  }
  switch (params.contextId) {
    case 'unknown-id':
      send('req_not_pending', execution);
      send(request.id, execution);
      return;
    case 'malformed':
      write('{not-json');
      send(request.id, execution);
      return;
    case 'duplicate':
      send(request.id, execution);
      send(request.id, execution);
      return;
    case 'oversize':
      write(
        '{"v":1,"id":"' +
          request.id +
          '","type":"response","ok":true,"result":"' +
          'x'.repeat(${MAX_IPC_MESSAGE_BYTES}) +
          '"}',
      );
      return;
    case 'exit':
      process.exit(3);
      return;
    case 'hang':
      return;
    default:
      send(request.id, execution);
  }
});
`;

const clients: AgentClient[] = [];

function newClient(agentPath: string): AgentClient {
  const client = new AgentClient({ agentPath });
  clients.push(client);
  return client;
}

function validParams(contextId: string): MethodParams<'sandbox.execute'> {
  return { sandboxId: 'sbx_ipc', contextId, sql: 'select 1' };
}

describe('agent IPC robustness', () => {
  let directory: string;
  let fixturePath: string;

  beforeAll(async () => {
    directory = path.join(process.cwd(), 'test', '.tmp', 'ipc-robustness');
    await mkdir(directory, { recursive: true });
    fixturePath = path.join(directory, 'fixture.cjs');
    await writeFile(fixturePath, FIXTURE, 'utf8');
  });

  afterEach(async () => {
    while (clients.length > 0) {
      const client = clients.pop();
      if (client) await client.dispose();
    }
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('ignores responses for unknown ids and malformed lines', async () => {
    const client = newClient(fixturePath);
    const first = await client.request('sandbox.execute', validParams('unknown-id'));
    expect(first.rowCount).toBe(1);
    const second = await client.request('sandbox.execute', validParams('malformed'));
    expect(second.rowCount).toBe(1);
  });

  it('ignores a duplicate response without corrupting later requests', async () => {
    const client = newClient(fixturePath);
    const first = await client.request('sandbox.execute', validParams('duplicate'));
    expect(first.rowCount).toBe(1);
    const second = await client.request('sandbox.execute', validParams('ctx'));
    expect(second.rowCount).toBe(1);
  });

  it('rejects an oversized agent line and stops the client', async () => {
    const client = newClient(fixturePath);
    await expect(
      client.request('sandbox.execute', validParams('oversize'), 30_000),
    ).rejects.toMatchObject({ code: 'MESSAGE_TOO_LARGE' });
    await expect(client.request('sandbox.execute', validParams('ctx'))).rejects.toMatchObject({
      code: 'AGENT_STOPPED',
    });
  });

  it('times out a request the agent never answers', async () => {
    const client = newClient(fixturePath);
    await expect(client.request('sandbox.execute', validParams('hang'), 150)).rejects.toMatchObject(
      { code: 'AGENT_TIMEOUT' },
    );
  });

  it('rejects pending work when the agent exits mid-request', async () => {
    const client = newClient(fixturePath);
    const error = await client.request('sandbox.execute', validParams('exit')).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(AgentClientError);
    expect(error).toMatchObject({ code: 'AGENT_STOPPED' });
  });

  it('rejects an oversized outgoing request before starting the agent', async () => {
    const missing = path.join(directory, 'missing-agent.cjs');
    const client = newClient(missing);
    const params = validParams('ctx');
    const oversized = {
      ...params,
      params: ['x'.repeat(MAX_IPC_MESSAGE_BYTES)],
    };
    const error = await client.request('sandbox.execute', oversized).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(AgentClientError);
    expect(error).toMatchObject({ code: 'MESSAGE_TOO_LARGE' });
  });
});
