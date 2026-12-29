import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { analyzeSql } from '../../src/core/policy/analyze';
import { PostgresSqlParser } from '../../src/core/sql/parser';
import { HistoryLog, statementExecutedEvent } from '../../src/agent/history';
import { FilePromotionLedger } from '../../src/agent/promotion/ledger';

/**
 * Pre-declared performance budgets.
 *
 * These are regression guards, not product promises. Each budget is set with
 * several times the headroom of the measurement taken on the reference machine
 * (Apple M-series, macOS, Node 20) so an ordinary slower CI runner still passes.
 * A workload that exceeds its budget fails the run, which is what makes this a
 * gate rather than an observation.
 */
const BUDGETS = {
  analyzeStatementsPerSecond: 400,
  // Every event is fsync'd individually so an audit line cannot be lost in a
  // crash. The budget pays for 2,000 durable appends, roughly a long session.
  historyAppendTotalMs: 15_000,
  historyPage100Ms: 250,
  ledgerAppend500TotalMs: 8_000,
  ledgerListMs: 400,
  historyFileBytes: 4 * 1024 * 1024,
} as const;

const STATEMENTS = 80;

function buildDocument(count: number): string {
  const lines: string[] = [];
  for (let index = 0; index < count; index += 1) {
    switch (index % 6) {
      case 0:
        lines.push(`SELECT id, name FROM app.users WHERE id = ${index};`);
        break;
      case 1:
        lines.push(`UPDATE app.users SET name = 'user-${index}' WHERE id = ${index};`);
        break;
      case 2:
        lines.push(
          `INSERT INTO app.events (kind, payload) VALUES ('bench', '{"index": ${index}}');`,
        );
        break;
      case 3:
        lines.push(`DELETE FROM app.events WHERE id = ${index};`);
        break;
      case 4:
        lines.push(`CREATE INDEX events_kind_${index} ON app.events (kind);`);
        break;
      default:
        lines.push(`DROP TABLE IF EXISTS app.scratch_${index};`);
    }
  }
  return lines.join('\n');
}

interface Result {
  readonly metric: string;
  readonly value: number;
  readonly unit: string;
  readonly budget: number;
  readonly passed: boolean;
}

const results: Result[] = [];

function record(metric: string, value: number, unit: string, budget: number): void {
  const passed = value <= budget;
  results.push({ metric, value: Number(value.toFixed(2)), unit, budget, passed });
}

/** A higher-is-better metric: `floor` is the pre-declared minimum. */
function recordFloor(metric: string, value: number, unit: string, floor: number): void {
  results.push({
    metric,
    value: Number(value.toFixed(2)),
    unit,
    budget: floor,
    passed: value >= floor,
  });
}

async function benchAnalysis(): Promise<void> {
  const parser = new PostgresSqlParser();
  const document = buildDocument(STATEMENTS);
  // Warm the WebAssembly parser and the module loader; the measured run is the
  // steady state that a second analysis in a session sees.
  await analyzeSql(parser, 'SELECT 1;');
  const started = performance.now();
  const analysis = await analyzeSql(parser, document);
  const elapsed = performance.now() - started;
  if (analysis.statements.length !== STATEMENTS) {
    throw new Error(
      `The benchmark document produced ${analysis.statements.length} statements, expected ${STATEMENTS}.`,
    );
  }
  const perSecond = (STATEMENTS / elapsed) * 1000;
  record('analysis duration (80 statements)', elapsed, 'ms', Infinity);
  recordFloor(
    'analysis throughput (minimum)',
    perSecond,
    'statements/s',
    BUDGETS.analyzeStatementsPerSecond,
  );
}

async function benchHistory(): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), 'sequelflow-bench-'));
  try {
    const historyPath = path.join(directory, 'history.jsonl');
    const log = new HistoryLog({ path: historyPath, retentionDays: 0 });
    const started = performance.now();
    const events = 2_000;
    for (let index = 0; index < events; index += 1) {
      await log.record(
        statementExecutedEvent(
          {
            sandboxId: `sbx_${index % 5}`,
            executionId: `exec_${index}`,
            sql: `UPDATE app.users SET name = 'user-${index}' WHERE id = ${index};`,
            statementType: 'UPDATE',
            risk: 'high',
            category: 'write',
            readOnly: false,
            changeCount: 1,
            truncated: false,
            schemaChanged: false,
            retained: true,
            durationMs: 2,
          },
          { storeImages: false },
        ),
      );
    }
    record(
      'history append (2,000 statements)',
      performance.now() - started,
      'ms',
      BUDGETS.historyAppendTotalMs,
    );

    const readStarted = performance.now();
    const page = await log.list({ limit: 100 });
    record(
      'history page (100 events)',
      performance.now() - readStarted,
      'ms',
      BUDGETS.historyPage100Ms,
    );
    if (page.events.length !== 100 || !page.hasMore) {
      throw new Error('The history benchmark page did not return 100 events with more available.');
    }
    const info = await stat(historyPath);
    record('history file size', info.size, 'bytes', BUDGETS.historyFileBytes);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function benchLedger(): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), 'sequelflow-bench-ledger-'));
  try {
    const ledger = new FilePromotionLedger({ path: path.join(directory, 'ledger.jsonl') });
    const started = performance.now();
    for (let index = 0; index < 500; index += 1) {
      await ledger.begin({
        planId: `plan_bench_${index}`,
        planDigest: 'a'.repeat(64),
        targetIdentity: 'postgresql://127.0.0.1:5432/app',
        sandboxId: `sbx_${index % 5}`,
        summary: { inserts: 1, updates: 2, deletes: 0, total: 3 },
        coverageExecutions: 3,
      });
    }
    record(
      'ledger append (500 plans)',
      performance.now() - started,
      'ms',
      BUDGETS.ledgerAppend500TotalMs,
    );
    const readStarted = performance.now();
    const entries = await ledger.list();
    record('ledger list (500 plans)', performance.now() - readStarted, 'ms', BUDGETS.ledgerListMs);
    if (entries.length !== 500) {
      throw new Error(`The ledger benchmark read ${entries.length} entries, expected 500.`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const started = performance.now();
  await benchAnalysis();
  await benchHistory();
  await benchLedger();
  const total = performance.now() - started;

  const rows = results.filter((row) => Number.isFinite(row.budget));
  console.log('');
  console.log('SequelFlow performance gate');
  console.log(`node ${process.version} on ${process.platform}/${process.arch}`);
  console.log('');
  for (const row of results) {
    const budget = Number.isFinite(row.budget)
      ? `budget ${row.budget} ${row.unit}`
      : 'informational';
    console.log(
      `${row.passed ? 'PASS' : 'FAIL'}  ${row.metric}: ${row.value} ${row.unit}  (${budget})`,
    );
  }
  console.log('');
  console.log(`total benchmark time: ${total.toFixed(0)} ms`);
  const failed = rows.filter((row) => !row.passed);
  console.log(`${rows.length - failed.length}/${rows.length} budgets met`);
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
