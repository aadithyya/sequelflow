// Verifies a packaged .vsix by extracting it and driving the packaged agent
// through a real protocol/sandbox flow against an embedded PostgreSQL socket.
//
// Usage: npm run package && npm run verify:vsix
// Requires `unzip` (macOS/Linux). The script exits non-zero on any failure.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { mkdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import process from 'node:process';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const pkg = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8'));
const vsix = path.resolve(process.argv[2] ?? `${pkg.name}-${pkg.version}.vsix`);
if (!existsSync(vsix)) {
  console.error(`VSIX not found: ${vsix}. Run "npm run package" first.`);
  process.exit(1);
}

const extractDir = path.resolve('test/.tmp/vsix');
rmSync(extractDir, { recursive: true, force: true });
mkdirSync(extractDir, { recursive: true });
try {
  execFileSync('unzip', ['-oq', vsix, '-d', extractDir], { stdio: 'inherit' });
} catch (error) {
  console.error('Could not extract the VSIX. Install `unzip` or extract it manually.');
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

const agentPath = path.join(extractDir, 'extension', 'dist', 'agent.js');
if (!existsSync(agentPath)) {
  console.error(`Packaged agent not found at ${agentPath}.`);
  process.exit(1);
}

const seed = `
  CREATE SCHEMA app;
  CREATE TYPE app.user_state AS ENUM ('active', 'disabled');
  CREATE DOMAIN app.email_address AS text CHECK (VALUE LIKE '%@%');
  CREATE TYPE app.contact AS (label text, address app.email_address);
  CREATE TABLE app.users (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL,
    email app.email_address UNIQUE,
    state app.user_state NOT NULL DEFAULT 'active'
  );
  CREATE TABLE app.profiles (
    id integer PRIMARY KEY,
    contact app.contact
  );
  CREATE TABLE app.docs (
    id integer PRIMARY KEY,
    body text NOT NULL
  );
  INSERT INTO app.users(name,email,state) VALUES ('Ada','ada@example.com','active');
  INSERT INTO app.profiles(id,contact) VALUES (1, ROW('primary','ada@example.com'));
`;

const db = new PGlite();
await db.waitReady;
await db.exec(seed);
const socket = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' });
await socket.start();

// A second, independently seeded database acts as the promotion target. It
// must have an identical schema fingerprint for the plan to be eligible.
const targetDb = new PGlite();
await targetDb.waitReady;
await targetDb.exec(seed);
const targetSocket = new PGLiteSocketServer({ db: targetDb, port: 0, host: '127.0.0.1' });
await targetSocket.start();

function addressConfig(address) {
  const split = address.lastIndexOf(':');
  return {
    host: address.slice(0, split),
    port: Number(address.slice(split + 1)),
    database: 'postgres',
    user: 'postgres',
    sslMode: 'disable',
    applicationName: 'sequelflow-vsix-check',
  };
}

const config = addressConfig(socket.getServerConn());
const targetConfig = addressConfig(targetSocket.getServerConn());

const child = spawn(process.execPath, [agentPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: {
    ...process.env,
    SEQUELFLOW_LEDGER_PATH: path.join(extractDir, 'promotion-ledger.jsonl'),
    // Nested on purpose: the packaged agent must create the parent directory.
    SEQUELFLOW_HISTORY_PATH: path.join(extractDir, 'state', 'review-history.jsonl'),
  },
});
const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
let counter = 0;
let maxLineBytes = 0;
const pending = new Map();
const untracked = [];
let stderr = '';

child.stderr.on('data', (chunk) => {
  stderr += chunk.toString('utf8');
});

reader.on('line', (line) => {
  maxLineBytes = Math.max(maxLineBytes, Buffer.byteLength(line, 'utf8'));
  const message = JSON.parse(line);
  const entry = pending.get(message.id);
  if (entry) {
    pending.delete(message.id);
    if (message.ok) entry.resolve(message.result);
    else entry.reject(new Error(`${message.error.code}: ${message.error.message}`));
    return;
  }
  // Responses that do not match a tracked request (for example the reply to an
  // oversized line, whose id the agent cannot trust) are offered to waiters.
  const index = untracked.findIndex((waiter) => waiter.match(message));
  if (index >= 0) untracked.splice(index, 1)[0].resolve(message);
});

function waitForMessage(match, label, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const waiter = {
      match,
      resolve: (message) => {
        clearTimeout(timer);
        resolve(message);
      },
    };
    const timer = setTimeout(() => {
      const index = untracked.indexOf(waiter);
      if (index >= 0) untracked.splice(index, 1);
      reject(new Error(`Timed out waiting for ${label}`));
    }, timeoutMs);
    untracked.push(waiter);
  });
}

function call(method, params) {
  const id = `req_${++counter}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for ${method}`));
    }, 60_000);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    child.stdin.write(`${JSON.stringify({ v: 1, id, method, params })}\n`);
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function errorCode(error) {
  return error instanceof Error ? error.message.split(':')[0]?.trim() : undefined;
}

let failed = false;
try {
  const hello = await call('hello', { protocolVersion: 1 });
  assert(hello.features.sandbox === 'pglite-worker', 'unexpected sandbox feature');
  assert(
    hello.features.provider?.kind === 'pglite-worker',
    'packaged agent did not report its sandbox provider',
  );
  assert(
    hello.features.provider?.fidelity?.nativeServer === false,
    'packaged agent misreported the embedded sandbox as native',
  );

  // The agent must reject a line over the IPC cap without buffering it without
  // bound, and must keep serving the same connection afterwards.
  const oversizeReply = waitForMessage(
    (message) => message.ok === false && message.error?.code === 'MESSAGE_TOO_LARGE',
    'oversized request rejection',
  );
  child.stdin.write(
    `${JSON.stringify({
      v: 1,
      id: 'req_oversize',
      method: 'hello',
      params: { protocolVersion: 1, pad: 'x'.repeat(16 * 1024 * 1024 + 4096) },
    })}\n`,
    'utf8',
  );
  const rejected = await oversizeReply;
  assert(
    rejected.error.code === 'MESSAGE_TOO_LARGE',
    'the agent did not reject an oversized request with MESSAGE_TOO_LARGE',
  );
  const recovered = await call('hello', { protocolVersion: 1 });
  assert(
    typeof recovered.agentVersion === 'string',
    'the agent stopped serving requests after an oversized line',
  );
  const opened = await call('connection.open', {
    connectionId: 'src',
    purpose: 'source',
    config,
    password: '',
  });
  assert(opened.readOnly === true, 'source connection was not read-only');
  const sandbox = await call('sandbox.create', {
    sandboxId: 'sbx_pkg',
    sourceConnectionId: 'src',
    options: { dataMode: 'all', acknowledgeFullData: true },
  });
  assert(sandbox.schemaMatchesSource === true, 'sandbox schema did not match source');
  assert(sandbox.snapshot.rowCount === 2, 'sandbox did not copy the seeded rows');
  assert(sandbox.provider?.kind === 'pglite-worker', 'sandbox provider descriptor is missing');
  assert(
    typeof sandbox.provider?.serverVersion === 'string' &&
      sandbox.provider.serverVersion.length > 0,
    'sandbox did not report its server version',
  );

  // At the default byte caps a wide mutation is truncated instead of becoming an
  // over-cap reply: the agent must return a normal result marked truncated, and
  // promotion must be blocked because the change set is incomplete.
  const bounded = await call('sandbox.execute', {
    sandboxId: 'sbx_pkg',
    contextId: 'ctx_bounded',
    sql: `INSERT INTO app.docs(id, body)
          SELECT g, repeat('c', 1000000) FROM generate_series(1, 20) AS g`,
    explicitRun: true,
  });
  assert(
    bounded.changesTruncated === true,
    'the packaged agent did not truncate an oversized change set at the default byte cap',
  );
  assert(
    bounded.changes.length < 20,
    `the packaged agent returned ${bounded.changes.length} of 20 oversized change records`,
  );
  // Force a genuine result above the 16 MiB IPC cap. Rows and change records are
  // capped independently (12 MiB each at the protocol ceiling), so a caller that
  // raises both can still produce a reply larger than 16 MiB. The packaged agent
  // must answer with one small MESSAGE_TOO_LARGE line instead of writing a
  // result the client is required to reject. The sandbox mutation itself still
  // succeeds; only the result is withheld.
  let oversizeError;
  try {
    await call('sandbox.execute', {
      sandboxId: 'sbx_pkg',
      contextId: 'ctx_oversize',
      sql: `INSERT INTO app.docs(id, body)
            SELECT g, repeat('x', 1000000) FROM generate_series(101, 111) AS g
            RETURNING id, body`,
      limits: { maxResultBytes: 12 * 1024 * 1024, maxChangeBytes: 12 * 1024 * 1024 },
      explicitRun: true,
    });
  } catch (error) {
    oversizeError = error;
  }
  assert(
    errorCode(oversizeError) === 'MESSAGE_TOO_LARGE',
    `the packaged agent did not reject an oversized response: ${String(oversizeError)}`,
  );
  assert(
    maxLineBytes <= 16 * 1024 * 1024,
    `the packaged agent wrote an over-cap response line (${maxLineBytes} bytes)`,
  );
  const afterOversize = await call('sandbox.execute', {
    sandboxId: 'sbx_pkg',
    contextId: 'ctx_oversize_recovery',
    sql: 'SELECT count(*)::int AS n FROM app.docs',
    explicitRun: true,
  });
  assert(
    afterOversize.rows[0].n === 31,
    'the sandbox mutation did not take effect after the response was withheld',
  );
  const afterOversizeHello = await call('hello', { protocolVersion: 1 });
  assert(
    afterOversizeHello.agentVersion === hello.agentVersion,
    'the packaged agent stopped serving after an oversized response',
  );
  assert(
    maxLineBytes <= 16 * 1024 * 1024,
    `the packaged agent wrote an over-cap response line (${maxLineBytes} bytes)`,
  );

  const read = await call('sandbox.execute', {
    sandboxId: 'sbx_pkg',
    contextId: 'ctx_read',
    sql: 'select count(*)::int as n from app.users',
    explicitRun: true,
  });
  assert(read.rows[0].n === 1, 'sandbox read returned the wrong count');
  const types = await call('sandbox.execute', {
    sandboxId: 'sbx_pkg',
    contextId: 'ctx_types',
    sql: `select 'disabled'::app.user_state::text as state,
                 (select contact::text from app.profiles where id = 1) as contact`,
    explicitRun: true,
  });
  assert(types.rows[0].state === 'disabled', 'the packaged sandbox did not recreate the enum');
  assert(
    String(types.rows[0].contact).includes('primary'),
    'the packaged sandbox did not recreate the composite type',
  );
  let domainRejected = false;
  try {
    await call('sandbox.execute', {
      sandboxId: 'sbx_pkg',
      contextId: 'ctx_domain',
      sql: "select 'not-an-email'::app.email_address",
      explicitRun: true,
    });
  } catch {
    domainRejected = true;
  }
  assert(domainRejected, 'the packaged sandbox did not enforce the domain check');
  const update = await call('sandbox.execute', {
    sandboxId: 'sbx_pkg',
    contextId: 'ctx_write',
    sql: "update app.users set name = 'Augusta' where id = 1",
    explicitRun: true,
  });
  assert(update.changes.length === 1, 'sandbox did not capture the update');

  await call('connection.open', {
    connectionId: 'tgt',
    purpose: 'target',
    config: targetConfig,
    password: '',
  });
  const boundedPlan = await call('promotion.plan', {
    sandboxId: 'sbx_pkg',
    targetConnectionId: 'tgt',
    executionIds: [bounded.id],
  });
  assert(
    boundedPlan.eligible === false && boundedPlan.blockers.length > 0,
    'the packaged agent allowed a truncated change set to be planned for promotion',
  );

  const plan = await call('promotion.plan', {
    sandboxId: 'sbx_pkg',
    targetConnectionId: 'tgt',
    executionIds: [update.id],
  });
  assert(plan.eligible === true, `promotion plan was ineligible: ${plan.blockers.join(' ')}`);
  assert(plan.blockers.length === 0, 'promotion plan reported blockers');
  const applied = await call('promotion.apply', {
    sandboxId: 'sbx_pkg',
    targetConnectionId: 'tgt',
    planId: plan.id,
  });
  assert(applied.applied.total === 1, 'packaged agent did not apply the planned change');
  assert(
    typeof applied.xid === 'string' && applied.xid.length > 0,
    'apply did not report a transaction id',
  );
  assert(
    applied.ledgerRecorded === true,
    'apply did not record the attempt in the promotion ledger',
  );
  const status = await call('promotion.status', { planId: plan.id });
  assert(
    status.status === 'committed' && status.resolvedAgainstTarget === false,
    `promotion.status did not report a recorded commit: ${status.status}`,
  );
  assert(status.xid === applied.xid, 'promotion.status reported a different transaction id');
  const history = await call('history.export', {});
  const kinds = history.events.map((event) => event.kind);
  assert(
    kinds.includes('sandbox.created') &&
      kinds.includes('statement.executed') &&
      kinds.includes('plan.created') &&
      kinds.includes('plan.applied'),
    `packaged agent did not record the review history: ${kinds.join(', ')}`,
  );
  // Row values are captured only when the operator opts in. Statement text is
  // recorded on purpose, so this checks the captured images structurally rather
  // than searching for a literal that also appears in the SQL.
  const imageLeaks = history.events.filter(
    (event) => event.data.images !== undefined || event.data.imagesBytes !== undefined,
  );
  assert(
    imageLeaks.length === 0,
    `default review history captured row images in ${imageLeaks.length} event(s)`,
  );
  assert(
    history.promotions.some((entry) => entry.planId === plan.id && entry.status === 'committed'),
    'packaged agent did not export the promotion ledger record',
  );

  // The History view pages through the same journal with an opaque cursor.
  const firstPage = await call('history.list', { limit: 3 });
  assert(firstPage.events.length === 3, 'history.list did not honour the page size');
  assert(
    firstPage.hasMore === true && typeof firstPage.nextCursor === 'string',
    'history.list did not report more events and a cursor',
  );
  assert(firstPage.staleCursor === false, 'history.list marked a fresh cursor stale');
  const newestFirst = firstPage.events.map((event) => event.at);
  assert(
    JSON.stringify(newestFirst) === JSON.stringify([...newestFirst].sort().reverse()),
    'history.list did not return newest events first',
  );
  const rest = await call('history.list', { limit: 100, cursor: firstPage.nextCursor });
  const firstIds = new Set(firstPage.events.map((event) => event.id));
  assert(
    rest.events.every((event) => !firstIds.has(event.id)),
    'history.list repeated an event across pages',
  );
  const openedFilter = await call('history.list', { kinds: ['connection.opened'] });
  assert(
    openedFilter.events.some((event) => event.kind === 'connection.opened'),
    'history.list did not return the filtered connection event',
  );
  assert(
    openedFilter.events.every((event) => event.v === 2),
    'packaged agent did not stamp the current history envelope',
  );
  const targetRows = await targetDb.query('select name from app.users where id = 1');
  assert(targetRows.rows[0]?.name === 'Augusta', 'promotion did not reach the target database');
  let replayBlocked = false;
  try {
    await call('promotion.apply', {
      sandboxId: 'sbx_pkg',
      targetConnectionId: 'tgt',
      planId: plan.id,
    });
  } catch {
    replayBlocked = true;
  }
  assert(replayBlocked, 'an applied promotion plan could be replayed');

  await call('sandbox.destroy', { sandboxId: 'sbx_pkg' });
  await call('shutdown', {});
  console.log(
    `PACKAGED_AGENT_OK agent=${hello.agentVersion} vsix=${path.basename(vsix)} promotion=applied types=ok ipc=ok oversize=ok`,
  );
} catch (error) {
  failed = true;
  console.error('PACKAGED_AGENT_FAILED', error instanceof Error ? error.message : error);
  if (stderr.trim()) console.error('agent stderr:', stderr.trim().slice(0, 2000));
} finally {
  child.kill('SIGTERM');
  await targetSocket.stop();
  await socket.stop();
  await targetDb.close();
  await db.close();
  process.exit(failed ? 1 : 0);
}
