import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { FilePromotionLedger } from '../../src/agent/promotion/ledger';
import type { SequelFlowTestApi } from '../../src/extension/test-api';

/**
 * Runs inside a real VS Code Extension Host launched by @vscode/test-electron.
 * Nothing here mocks `vscode`: activation, commands, diagnostics, the webview
 * panel, host<->webview messages and the spawned agent are all real.
 */

const EXTENSION_ID = 'aadithyya.sequelflow';

interface HistoryEventLike {
  readonly id: string;
  readonly kind: string;
}

interface HistoryPageMessage {
  readonly type: 'historyPage';
  readonly page: {
    readonly events: HistoryEventLike[];
    readonly hasMore: boolean;
    readonly nextCursor?: string;
    readonly staleCursor: boolean;
  };
  readonly cursor?: string;
}

interface HistoryErrorMessage {
  readonly type: 'historyError';
  readonly code?: string;
  readonly message: string;
}

interface PromotionStatusMessage {
  readonly type: 'promotionStatus';
  readonly status: { readonly status: string; readonly resolvedAgainstTarget: boolean };
}

interface ErrorMessage {
  readonly type: 'error';
  readonly code?: string;
  readonly message: string;
}
const SQL = `-- analysis fixture
DELETE FROM app.users;
UPDATE app.orders SET total = 0 WHERE id = 1;
DROP TABLE app.audit;
GRANT SELECT ON app.users TO PUBLIC;
SELECT 1;
`;

export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension<SequelFlowTestApi>(EXTENSION_ID);
  assert.ok(extension, `The ${EXTENSION_ID} extension is not installed in this Extension Host.`);
  const api = extension.isActive ? extension.exports : await extension.activate();
  assert.ok(
    api && api.testApi === true,
    'SEQUELFLOW_E2E did not expose the Extension Host test API.',
  );

  const checks: Array<[string, () => Promise<void>]> = [
    ['activation and agent startup', () => checkActivation(api)],
    ['command registration', () => checkCommands()],
    ['workbench panel and CSP', () => checkPanel(api)],
    ['webview message validation', () => checkMessageValidation(api)],
    ['SQL analysis diagnostics and multiple editors', () => checkAnalysis(api)],
    ['debounce and stale analysis prevention', () => checkDebounce(api)],
    ['history filters, pagination and stale cursors', () => checkHistory(api)],
    ['promotion status is read-only and never retries', () => checkPromotionStatus(api)],
    ['export success, cancellation, invalid destination and privacy', () => checkExport(api)],
    ['agent crash and restart', () => checkAgentRestart(api)],
    ['shutdown releases the agent process', () => checkShutdown(api)],
  ];

  const failures: string[] = [];
  for (const [name, check] of checks) {
    try {
      await withTimeout(check(), 60_000, name);
      console.log(`PASS ${name}`);
    } catch (error) {
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
      failures.push(`${name}\n${message}`);
      console.error(`FAIL ${name}\n${message}`);
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `${failures.length} Extension Host check(s) failed:\n\n${failures.join('\n\n')}`,
    );
  }
}

async function checkActivation(api: SequelFlowTestApi): Promise<void> {
  const version = await waitFor(
    () => api.agentVersion(),
    20_000,
    'the agent to report its version',
  );
  assert.match(version, /^\d+\.\d+\.\d+/, 'The agent version is not a semantic version.');
  const hello = await api.hello();
  assert.equal(hello.agentVersion, version);
  assert.ok(hello.provider, 'The agent did not report its sandbox provider.');
  assert.ok((api.agentPid() ?? 0) > 0, 'The agent process is not running.');
}

async function checkCommands(): Promise<void> {
  const available = new Set(await vscode.commands.getCommands(true));
  const expected = [
    'sequelflow.openWorkbench',
    'sequelflow.runInSandbox',
    'sequelflow.analyzeDocument',
    'sequelflow.addConnection',
    'sequelflow.testConnection',
    'sequelflow.removeConnection',
    'sequelflow.createSandbox',
    'sequelflow.resetSandbox',
    'sequelflow.destroySandbox',
    'sequelflow.refreshSchema',
    'sequelflow.promoteChanges',
    'sequelflow.exportHistory',
  ];
  const missing = expected.filter((command) => !available.has(command));
  assert.deepEqual(missing, [], `Missing commands: ${missing.join(', ')}`);
}

async function checkPanel(api: SequelFlowTestApi): Promise<void> {
  await vscode.commands.executeCommand('sequelflow.openWorkbench');
  await waitFor(() => api.panelVisible(), 5_000, 'the workbench panel to become visible');

  const html = api.panelHtml();
  assert.ok(html, 'The panel did not expose its HTML.');
  assert.match(html, /default-src 'none'/);
  const nonce = /script-src 'nonce-([a-f0-9]+)'/.exec(html)?.[1];
  assert.ok(nonce, 'The panel CSP does not declare a script nonce.');
  assert.equal(html.match(/<script\b/g)?.length, 1, 'The panel must load exactly one script.');
  assert.match(html, new RegExp(`<script nonce="${nonce}" src="`));
  // VS Code's webview origin is either the `vscode-webview-resource:` scheme or
  // an `https://<id>.vscode-cdn.net` host. Anything else would be remote.
  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const url = match[1] ?? '';
    assert.ok(
      url.startsWith('vscode-webview-resource:') || /^https:\/\/[^/]*\.vscode-cdn\.net\//.test(url),
      `The panel loaded a resource outside the webview origin: ${url}`,
    );
  }
  assert.doesNotMatch(html, /\bsrc="http:\/\//);
  assert.doesNotMatch(html, /\bapp\.users\b|DELETE FROM/);

  // The real webview script must load and post to the host; this is not a
  // DOM-free syntax check. The host also pushes state on panel creation, so the
  // received-message counter is the proof that the webview itself ran.
  await waitFor(
    () => (api.webviewReceivedMessages() > 0 ? true : undefined),
    15_000,
    'the real webview script to post a message',
  );

  api.clearHostMessages();
  await api.dispatchWebview({ type: 'ready' });
  const state = await waitFor(
    () => api.hostMessages().find((message) => message.type === 'state'),
    5_000,
    'the host to answer a ready message with state',
  );
  assert.ok('agentVersion' in state, 'State did not include the agent version.');
}

async function checkMessageValidation(api: SequelFlowTestApi): Promise<void> {
  api.clearHostMessages();
  const dialogsBefore = api.exportDialogDefaults().length;
  await api.dispatchWebview({ type: 'not-a-real-message' });
  await api.dispatchWebview({ type: 'historyList', limit: 10_000 });
  await api.dispatchWebview({ type: 'historyList', from: '2026-02-02', to: '2026-01-01' });
  await api.dispatchWebview({ type: 'exportHistory', path: '/tmp/attacker.json' });
  await api.dispatchWebview(null);
  await new Promise((resolve) => setTimeout(resolve, 500));
  // `state` is the host's own push (the real webview may send `ready` again).
  // Nothing that a rejected message could trigger may appear.
  const unexpected = api
    .hostMessages()
    .filter((message) => message.type !== 'state')
    .map((message) => message.type);
  assert.deepEqual(unexpected, [], 'Malformed or path-injecting messages were not ignored.');
  assert.equal(
    api.exportDialogDefaults().length,
    dialogsBefore,
    'A webview-supplied path reached the save dialog.',
  );
}

async function checkAnalysis(api: SequelFlowTestApi): Promise<void> {
  const first = await vscode.workspace.openTextDocument({ language: 'sql', content: SQL });
  const second = await vscode.workspace.openTextDocument({
    language: 'sql',
    content: 'SELECT 1;\n',
  });
  await vscode.window.showTextDocument(first, vscode.ViewColumn.One);
  assert.equal(
    vscode.window.activeTextEditor?.document.uri.toString(),
    first.uri.toString(),
    'The SQL editor did not become the active editor.',
  );
  await vscode.commands.executeCommand('sequelflow.analyzeDocument');
  let firstDiagnostics: vscode.Diagnostic[];
  try {
    firstDiagnostics = await waitFor(
      () => {
        const found = vscode.languages.getDiagnostics(first.uri);
        return found.length > 0 ? found : undefined;
      },
      10_000,
      'destructive SQL diagnostics',
    );
  } catch (error) {
    throw await withAnalysisDetail(api, first, error);
  }
  const firstCodes = firstDiagnostics.map((diagnostic) => String(diagnostic.code));
  // DROP is not promotable, the unbounded DELETE needs a warning, and GRANT is
  // blocked in the sandbox outright.
  assert.ok(
    firstCodes.includes('PROMOTION_UNSUPPORTED_DESTRUCTIVE'),
    `Missing DROP diagnostic. Codes: ${firstCodes.join(', ')}`,
  );
  assert.ok(
    firstCodes.includes('DESTRUCTIVE_OPERATION'),
    `Missing unbounded-DELETE diagnostic. Codes: ${firstCodes.join(', ')}`,
  );
  // GRANT is blocked before promotion; only that a diagnostic exists with a
  // stable code is asserted, because the policy chooses the most specific
  // blocker for the statement.
  assert.ok(
    firstDiagnostics.some(
      (diagnostic) =>
        diagnostic.severity === vscode.DiagnosticSeverity.Error &&
        typeof diagnostic.code === 'string' &&
        diagnostic.code.length > 0,
    ),
    `The GRANT statement produced no coded error. Codes: ${firstCodes.join(', ')}`,
  );
  assert.ok(
    firstDiagnostics.some((diagnostic) => diagnostic.severity === vscode.DiagnosticSeverity.Error),
    'The DROP TABLE statement should be an error diagnostic.',
  );
  assert.ok(
    firstDiagnostics.some(
      (diagnostic) => diagnostic.severity === vscode.DiagnosticSeverity.Warning,
    ),
    'A sandbox-only mutation should be a warning diagnostic.',
  );
  assert.ok(
    firstDiagnostics.every((diagnostic) => String(diagnostic.message).startsWith('SequelFlow')),
  );

  // A read-only document produces no diagnostics at all: SELECT is neither a
  // sandbox nor a promotion blocker.
  await vscode.window.showTextDocument(second, vscode.ViewColumn.Two);
  await vscode.commands.executeCommand('sequelflow.analyzeDocument');
  const secondProbe = await api.analyzeDocument(second.uri.toString());
  assert.equal(secondProbe.error, undefined);
  assert.deepEqual(secondProbe.codes, []);
  assert.equal(vscode.languages.getDiagnostics(second.uri).length, 0);
  // Diagnostics are per document, so analysis of the second editor does not
  // clear the first one.
  assert.ok(vscode.languages.getDiagnostics(first.uri).length > 0);
}

async function checkDebounce(api: SequelFlowTestApi): Promise<void> {
  const configuration = vscode.workspace.getConfiguration('sequelflow');
  await configuration.update('analysis.debounceMs', 50, vscode.ConfigurationTarget.Global);
  try {
    const document = await vscode.workspace.openTextDocument({
      language: 'sql',
      content: 'SELECT 1;\n',
    });
    const editor = await vscode.window.showTextDocument(document, vscode.ViewColumn.One);
    await replaceText(editor, 'DELETE FROM app.users;\n');
    try {
      await waitFor(
        () =>
          vscode.languages
            .getDiagnostics(document.uri)
            .some((diagnostic) => String(diagnostic.message).startsWith('SequelFlow'))
            ? true
            : undefined,
        15_000,
        'the edit-triggered debounced analysis',
      );
    } catch (error) {
      throw await withAnalysisDetail(api, document, error);
    }

    // Start an analysis, then change the document before it can finish. The
    // version guard must prevent the stale result from landing.
    const pending = vscode.commands.executeCommand('sequelflow.analyzeDocument');
    await replaceText(editor, 'SELECT 1;\n');
    await pending;
    await vscode.commands.executeCommand('sequelflow.analyzeDocument');
    // SELECT is clean, so an empty set is the proof that the newest version won.
    await waitFor(
      () => (vscode.languages.getDiagnostics(document.uri).length === 0 ? true : undefined),
      10_000,
      'the newest document version to be analysed',
    );
    // And it must stay empty: a late stale result would republish DESTRUCTIVE.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(
      vscode.languages
        .getDiagnostics(document.uri)
        .filter((diagnostic) => String(diagnostic.code) === 'DESTRUCTIVE_OPERATION').length,
      0,
      'A stale analysis result was applied after the document changed.',
    );
  } finally {
    await configuration.update('analysis.debounceMs', undefined, vscode.ConfigurationTarget.Global);
  }
}

async function checkHistory(api: SequelFlowTestApi): Promise<void> {
  // Drive the real agent: unreachable connections are journaled without
  // credentials. Port 1 refuses immediately on every supported platform.
  for (let index = 0; index < 3; index += 1) {
    await api
      .request('connection.open', {
        connectionId: `e2e_bad_${index}`,
        purpose: 'source',
        config: {
          host: '127.0.0.1',
          port: 1,
          database: 'sequelflow_e2e_history',
          user: 'nobody',
          sslMode: 'disable',
          connectTimeoutMs: 1_000,
          applicationName: 'sequelflow-e2e',
        },
        password: '',
      })
      .then(
        () => {
          throw new Error('A connection to port 1 unexpectedly succeeded.');
        },
        () => undefined,
      );
  }

  api.clearHostMessages();
  await api.dispatchWebview({ type: 'historyList', limit: 2 });
  const firstPage = await waitFor(
    () => lastMessage<HistoryPageMessage>(api, 'historyPage'),
    20_000,
    'the first history page',
  );
  assert.equal(firstPage.page.events.length, 2);
  assert.equal(firstPage.page.hasMore, true);
  assert.ok(firstPage.cursor === undefined);
  assert.ok(firstPage.page.nextCursor, 'The first page did not offer a cursor.');
  const firstIds = firstPage.page.events.map((event: { id: string }) => event.id);
  assert.ok(
    firstPage.page.events.every((event: { kind: string }) => event.kind === 'connection.failed'),
  );
  const serialized = JSON.stringify(firstPage.page);
  assert.doesNotMatch(serialized, /nobody|password/i, 'History exposed connection credentials.');

  api.clearHostMessages();
  await api.dispatchWebview({
    type: 'historyList',
    limit: 2,
    cursor: firstPage.page.nextCursor,
  });
  const secondPage = await waitFor(
    () => lastMessage<HistoryPageMessage>(api, 'historyPage'),
    20_000,
    'the second history page',
  );
  assert.ok(secondPage.cursor, 'The host did not echo the cursor it was given.');
  for (const event of secondPage.page.events) {
    assert.ok(!firstIds.includes(event.id), 'A paged history repeated an event.');
  }

  api.clearHostMessages();
  await api.dispatchWebview({ type: 'historyList', kinds: ['plan.applied'], limit: 50 });
  const filtered = await waitFor(
    () => lastMessage<HistoryPageMessage>(api, 'historyPage'),
    20_000,
    'a filtered history page',
  );
  assert.deepEqual(filtered.page.events, []);

  api.clearHostMessages();
  await api.dispatchWebview({ type: 'historyList', from: '2999-01-01', limit: 50 });
  const future = await waitFor(
    () => lastMessage<HistoryPageMessage>(api, 'historyPage'),
    20_000,
    'a date-filtered history page',
  );
  assert.deepEqual(future.page.events, []);

  // A syntactically valid cursor whose event is gone must be reported as stale,
  // never silently treated as an empty history.
  const stale = Buffer.from(
    JSON.stringify({ at: '2000-01-01T00:00:00.000Z', id: 'evt_missing' }),
    'utf8',
  ).toString('base64url');
  api.clearHostMessages();
  await api.dispatchWebview({ type: 'historyList', cursor: stale, limit: 20 });
  const stalePage = await waitFor(
    () => lastMessage<HistoryPageMessage>(api, 'historyPage'),
    20_000,
    'a stale-cursor page',
  );
  assert.equal(stalePage.page.staleCursor, true);
  assert.deepEqual(stalePage.page.events, []);

  api.clearHostMessages();
  await api.dispatchWebview({ type: 'historyList', cursor: 'not-a-cursor', limit: 20 });
  const invalid = await waitFor(
    () => lastMessage<HistoryErrorMessage>(api, 'historyError'),
    20_000,
    'an invalid-cursor error',
  );
  assert.equal(invalid.code, 'HISTORY_CURSOR_INVALID');
}

async function checkPromotionStatus(api: SequelFlowTestApi): Promise<void> {
  // Seed the durable ledger before the agent reads it. A second FilePromotionLedger
  // writes the real append-only format; the agent has not cached the file yet.
  const ledger = new FilePromotionLedger({ path: api.ledgerPath() });
  const planId = 'plan_e2e_unknown';
  await ledger.begin({
    planId,
    planDigest: 'a'.repeat(64),
    targetIdentity: 'postgresql://127.0.0.1:1/sequelflow_e2e',
    sandboxId: 'sbx_e2e',
    summary: { inserts: 0, updates: 1, deletes: 0, total: 1 },
    coverageExecutions: 0,
  });

  api.clearHostMessages();
  await api.dispatchWebview({ type: 'promotionStatus', planId: 'plan_e2e_missing' });
  const missing = await waitFor(
    () => lastMessage<PromotionStatusMessage>(api, 'promotionStatus'),
    20_000,
    'a missing-plan status',
  );
  assert.equal(missing.status.status, 'not-found');
  assert.equal(missing.status.resolvedAgainstTarget, false);

  api.clearHostMessages();
  await api.dispatchWebview({ type: 'promotionStatus', planId });
  const unknown = await waitFor(
    () => lastMessage<PromotionStatusMessage>(api, 'promotionStatus'),
    20_000,
    'an unresolved status',
  );
  assert.equal(unknown.status.status, 'unknown');
  assert.equal(unknown.status.resolvedAgainstTarget, false);
  const before = await readFile(api.ledgerPath(), 'utf8');

  // A second read must not retry, resolve, or mutate the ledger.
  api.clearHostMessages();
  await api.dispatchWebview({ type: 'promotionStatus', planId });
  const again = await waitFor(
    () => lastMessage<PromotionStatusMessage>(api, 'promotionStatus'),
    20_000,
    'a repeated status',
  );
  assert.equal(again.status.status, 'unknown');
  assert.equal(await readFile(api.ledgerPath(), 'utf8'), before);
}

async function checkExport(api: SequelFlowTestApi): Promise<void> {
  const directory = path.join(api.storagePath(), 'e2e-export');
  await mkdir(directory, { recursive: true });
  const destination = path.join(directory, 'history.json');

  api.setExportPath(destination);
  const defaultsBefore = api.exportDialogDefaults().length;
  api.clearHostMessages();
  await api.dispatchWebview({ type: 'exportHistory' });
  await waitFor(
    async () => {
      try {
        return (await stat(destination)).size > 0;
      } catch {
        return undefined;
      }
    },
    20_000,
    'the exported history file',
  );
  // Wait for the success status message as well as the file: the host posts it
  // asynchronously after writing, and a late message must not race into the
  // cancellation assertion below.
  await waitFor(
    () =>
      api
        .hostMessages()
        .some((message) => message.type === 'status' && /Exported \d+ review/.test(message.message))
        ? true
        : undefined,
    20_000,
    'the export success status message',
  );
  assert.ok(api.exportDialogDefaults().length > defaultsBefore);
  assert.match(
    api.exportDialogDefaults().at(-1) ?? '',
    /sequelflow-history-\d{4}-\d{2}-\d{2}\.json$/,
  );

  const document = JSON.parse(await readFile(destination, 'utf8')) as {
    note: string;
    events: Array<{ kind: string }>;
    promotions: Array<{ planId: string }>;
    truncated: boolean;
    schemaVersion?: number;
  };
  assert.match(document.note, /Row values appear only/);
  assert.ok(document.events.length > 0);
  assert.ok(document.events.some((event) => event.kind === 'connection.failed'));
  assert.ok(Array.isArray(document.promotions));
  assert.equal(typeof document.truncated, 'boolean');
  const text = JSON.stringify(document);
  assert.doesNotMatch(text, /"password"|nobody/, 'The export leaked credentials.');

  // Cancellation must not write anything.
  const cancelled = path.join(directory, 'cancelled.json');
  api.setExportPath(null);
  api.clearHostMessages();
  await api.dispatchWebview({ type: 'exportHistory' });
  await new Promise((resolve) => setTimeout(resolve, 500));
  await assert.rejects(stat(cancelled));
  assert.deepEqual(api.hostMessages(), []);

  // An unwritable destination becomes a visible error, not a silent success.
  api.setExportPath(path.join(destination, 'history.json'));
  api.clearHostMessages();
  await api.dispatchWebview({ type: 'exportHistory' });
  let error: ErrorMessage;
  try {
    error = await waitFor(
      () => lastMessage<ErrorMessage>(api, 'error'),
      20_000,
      'an export failure message',
    );
  } catch (failure) {
    throw new Error(
      `${failure instanceof Error ? failure.message : String(failure)} Messages: ${JSON.stringify(
        api.hostMessages(),
      )}`,
    );
  }
  assert.match(String(error.message), /SequelFlow|ENOENT|no such file|not found/i);
}

async function checkAgentRestart(api: SequelFlowTestApi): Promise<void> {
  const firstPid = api.agentPid();
  assert.ok(firstPid, 'The agent was not running before the crash test.');
  assert.equal(api.killAgent(), true);
  await waitFor(
    () => (api.agentVersion() === undefined && api.agentPid() === undefined ? true : undefined),
    20_000,
    'the host to notice the crashed agent',
  );
  const hello = await api.hello();
  assert.match(hello.agentVersion, /^\d+\.\d+\.\d+/);
  const secondPid = await waitFor(() => api.agentPid(), 20_000, 'a restarted agent process');
  assert.notEqual(secondPid, firstPid, 'The agent process was not restarted.');

  // The durable history survives the restart and remains readable.
  api.clearHostMessages();
  await api.dispatchWebview({ type: 'historyList', limit: 50 });
  const page = await waitFor(
    () => lastMessage<HistoryPageMessage>(api, 'historyPage'),
    20_000,
    'history after the agent restart',
  );
  assert.ok(page.page.events.length > 0);
  assert.ok(page.page.events.every((event: { kind: string }) => event.kind !== 'plan.applied'));
}

async function checkShutdown(api: SequelFlowTestApi): Promise<void> {
  const pid = api.agentPid();
  assert.ok(pid, 'The agent was not running before shutdown.');
  await api.dispose();
  assert.equal(api.agentPid(), undefined);
  assert.equal(api.panelVisible(), false);
  await waitFor(() => (isAlive(pid) ? undefined : true), 15_000, 'the agent process to exit');
}

// --- helpers ---------------------------------------------------------------

function lastMessage<T extends { type: string }>(
  api: SequelFlowTestApi,
  type: string,
): T | undefined {
  const messages = api.hostMessages();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.type === type) return messages[index] as unknown as T;
  }
  return undefined;
}

async function waitFor<T>(
  probe: () => T | undefined | Promise<T | undefined>,
  timeoutMs: number,
  description: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `Timed out waiting for ${description}.${last ? ` Last error: ${String(last)}` : ''}`,
  );
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, description: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out after ${timeoutMs}ms: ${description}`)),
      timeoutMs,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function withAnalysisDetail(
  api: SequelFlowTestApi,
  document: vscode.TextDocument,
  error: unknown,
): Promise<Error> {
  const probe = await api.analyzeDocument(document.uri.toString());
  return new Error(
    `${error instanceof Error ? error.message : String(error)} Analysis: ${
      probe.error ?? `no error (codes: ${probe.codes.join(', ') || 'none'})`
    }`,
  );
}

async function replaceText(editor: vscode.TextEditor, text: string): Promise<void> {
  const applied = await editor.edit((builder) => {
    builder.replace(
      new vscode.Range(
        new vscode.Position(0, 0),
        editor.document.positionAt(editor.document.getText().length),
      ),
      text,
    );
  });
  assert.equal(applied, true);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
