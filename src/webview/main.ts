import type {
  AnalysisSummary,
  HistoryEventView,
  HistoryPageView,
  HostMessage,
  PromotionStatusView,
  PublicProfile,
  SandboxSummary,
} from '../protocol/webview';
import type { ChangeRecord } from '../core/changes/types';
import type { PromotionPlan } from '../agent/promotion/types';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();

interface ExecutionResult {
  readonly id: string;
  readonly contextId: string;
  readonly statementType: string;
  readonly columns: readonly { name: string; dataTypeID?: number }[];
  readonly rows: readonly Record<string, unknown>[];
  readonly rowCount: number;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly limitReached: boolean;
  readonly changeSetId?: string;
  readonly changes: readonly ChangeRecord[];
  readonly changeSummary: {
    inserts: number;
    updates: number;
    deletes: number;
    total: number;
    truncated: boolean;
  };
  readonly changesTruncated: boolean;
  readonly schemaChanged: boolean;
  readonly warnings: readonly string[];
}

interface ExecutionCard {
  readonly sandboxId: string;
  readonly result: ExecutionResult;
}

interface UiState {
  profiles: PublicProfile[];
  sourceProfileId: string | null;
  targetProfileId: string | null;
  sandbox: SandboxSummary | null;
  busy: boolean;
  status: string;
  agentVersion?: string;
}

const state: UiState = {
  profiles: [],
  sourceProfileId: null,
  targetProfileId: null,
  sandbox: null,
  busy: false,
  status: 'Starting…',
};

let analysis: AnalysisSummary | null = null;
let executions: ExecutionCard[] = [];
let plan: PromotionPlan | null = null;
let planSandboxId: string | null = null;
const selectedExecutions = new Set<string>();
let lastError: { code?: string; message: string } | null = null;
let createMode: 'none' | 'all' | 'selected' = 'none';
let tablesText = '';

interface HistoryFilters {
  kind: string;
  from: string;
  to: string;
  contextId: string;
  planId: string;
}

const historyFilters: HistoryFilters = { kind: '', from: '', to: '', contextId: '', planId: '' };
let historyPage: HistoryPageView | null = null;
let historyEvents: HistoryEventView[] = [];
let historyLoading = false;
let historyError: { code?: string; message: string } | null = null;
let historyStale = false;
let historySelectedId: string | null = null;
let historyFiltersDirty = false;
let promotionStatus: PromotionStatusView | null = null;

const app = document.getElementById('app');
if (!app) throw new Error('SequelFlow webview root is missing.');

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
  const message = event.data;
  switch (message.type) {
    case 'state':
      state.profiles = [...message.profiles];
      state.sourceProfileId = message.sourceProfileId;
      state.targetProfileId = message.targetProfileId;
      state.sandbox = message.sandbox;
      state.busy = message.busy;
      state.status = message.status;
      state.agentVersion = message.agentVersion;
      if (plan && planSandboxId !== state.sandbox?.sandboxId) {
        plan = null;
        planSandboxId = null;
      }
      render();
      return;
    case 'analysis':
      analysis = message.analysis;
      render();
      return;
    case 'execution': {
      if (!isExecutionResult(message.result)) return;
      const card: ExecutionCard = { sandboxId: message.sandboxId, result: message.result };
      executions = [card, ...executions.filter((item) => item.result.id !== card.result.id)].slice(
        0,
        50,
      );
      if (card.result.changes.length > 0) selectedExecutions.add(card.result.id);
      render();
      return;
    }
    case 'schema':
      render();
      return;
    case 'promotionPlan':
      plan = message.plan as PromotionPlan;
      planSandboxId = message.sandboxId;
      render();
      return;
    case 'promotionApplied': {
      const removed = new Set(message.executionIds);
      executions = executions.filter((card) => !removed.has(card.result.id));
      for (const id of removed) selectedExecutions.delete(id);
      plan = null;
      planSandboxId = null;
      render();
      // The apply event is now in the journal; refresh so the History view shows it.
      requestHistory();
      return;
    }
    case 'changesCleared':
      if (message.sandboxId === '*') {
        executions = [];
        selectedExecutions.clear();
        plan = null;
        planSandboxId = null;
      } else {
        executions = executions.filter((card) => card.sandboxId !== message.sandboxId);
        plan = null;
        planSandboxId = null;
      }
      render();
      return;
    case 'historyPage': {
      const page = message.page;
      if (message.cursor) {
        const seen = new Set(historyEvents.map((event) => event.id));
        historyEvents = [...historyEvents, ...page.events.filter((event) => !seen.has(event.id))];
      } else {
        historyEvents = [...page.events];
      }
      historyPage = page;
      historyStale = page.staleCursor;
      historyLoading = false;
      historyError = null;
      if (historySelectedId && !historyEvents.some((event) => event.id === historySelectedId)) {
        historySelectedId = null;
      }
      render();
      return;
    }
    case 'historyError':
      historyLoading = false;
      historyError = { code: message.code, message: message.message };
      render();
      return;
    case 'promotionStatus':
      promotionStatus = message.status;
      render();
      return;
    case 'error':
      lastError = { code: message.code, message: message.message };
      render();
      return;
    case 'status':
      state.status = message.message;
      render();
      return;
    case 'busy':
      state.busy = message.busy;
      render();
      return;
  }
});

vscode.postMessage({ type: 'ready' });
requestHistory();

function render(): void {
  const root = app as HTMLElement;
  root.textContent = '';
  root.append(
    renderHeader(),
    renderStatus(),
    renderProfiles(),
    renderSandbox(),
    renderAnalysis(),
    renderResults(),
    renderChanges(),
    renderPromotion(),
    renderHistory(),
  );
  if (promotionStatus) root.append(renderPromotionStatus());
}

function renderHeader(): HTMLElement {
  const header = el('header', 'hero');
  const title = el('div', 'hero-title');
  title.append(
    el('h1', '', 'SequelFlow'),
    el('p', 'muted', 'Safe PostgreSQL experimentation, review, and promotion.'),
  );
  header.append(title);
  const badges = el('div', 'hero-badges');
  badges.append(
    el('span', 'badge', state.agentVersion ? `agent ${state.agentVersion}` : 'agent offline'),
  );
  badges.append(
    el('span', `badge ${state.busy ? 'badge-warn' : 'badge-ok'}`, state.busy ? 'busy' : 'ready'),
  );
  header.append(badges);
  return header;
}

function renderStatus(): HTMLElement {
  const wrap = el('section', 'status');
  wrap.append(el('span', 'status-dot'), el('span', '', state.status));
  if (lastError) {
    const error = el('div', 'error');
    const text = el('div', 'error-text');
    text.append(
      el('strong', '', lastError.code ? `${lastError.code}: ` : 'Error: '),
      el('span', '', lastError.message),
    );
    const dismiss = el('button', 'link-button', 'Dismiss');
    dismiss.addEventListener('click', () => {
      lastError = null;
      render();
    });
    error.append(text, dismiss);
    wrap.append(error);
  }
  return wrap;
}

function renderProfiles(): HTMLElement {
  const section = card(
    'Connections',
    'Source profiles are read-only. Target profiles receive reviewed changes.',
  );
  const grid = el('div', 'grid two');
  grid.append(
    selectField(
      'Source profile',
      state.profiles.filter((profile) => profile.purpose === 'source'),
      state.sourceProfileId,
      (value) => vscode.postMessage({ type: 'selectSource', profileId: value }),
    ),
    selectField(
      'Target profile',
      state.profiles.filter((profile) => profile.purpose === 'target'),
      state.targetProfileId,
      (value) => vscode.postMessage({ type: 'selectTarget', profileId: value }),
    ),
  );
  section.append(grid);
  const actions = el('div', 'row');
  actions.append(
    actionButton('Add connection', 'secondary', () =>
      vscode.postMessage({ type: 'addConnection' }),
    ),
    actionButton('Test connection', 'secondary', () =>
      vscode.postMessage({ type: 'testConnection' }),
    ),
    actionButton('Remove connection', 'ghost', () =>
      vscode.postMessage({ type: 'removeConnection' }),
    ),
  );
  section.append(actions);
  return section;
}

function renderSandbox(): HTMLElement {
  const section = card(
    'Sandbox',
    'A disposable local PostgreSQL instance created from the source profile.',
  );
  if (!state.sandbox) {
    section.append(el('p', 'muted', 'No sandbox for this source profile yet.'));
    const controls = el('div', 'grid three');
    const mode = el('label', 'field');
    mode.append(el('span', '', 'Data to copy'));
    const select = el('select');
    for (const option of [
      { value: 'none', label: 'Schema only' },
      { value: 'all', label: 'All table data' },
      { value: 'selected', label: 'Selected tables' },
    ]) {
      const item = el('option', '', option.label);
      item.value = option.value;
      item.selected = createMode === option.value;
      select.append(item);
    }
    select.addEventListener('change', () => {
      createMode = select.value as 'none' | 'all' | 'selected';
      render();
    });
    mode.append(select);
    controls.append(mode);
    if (createMode === 'selected') {
      const tables = el('label', 'field');
      tables.append(el('span', '', 'Tables (schema.name, comma separated)'));
      const input = el('input');
      input.value = tablesText;
      input.placeholder = 'app.users, app.orders';
      input.addEventListener('input', () => {
        tablesText = input.value;
      });
      tables.append(input);
      controls.append(tables);
    }
    section.append(controls);
    const create = actionButton(
      'Create sandbox',
      'primary',
      () => {
        const source = state.sourceProfileId;
        if (!source) {
          lastError = { message: 'Choose a source profile first.' };
          render();
          return;
        }
        const tables =
          createMode === 'selected'
            ? tablesText
                .split(',')
                .map((value) => value.trim())
                .filter(Boolean)
            : undefined;
        if (createMode === 'selected' && (!tables || tables.length === 0)) {
          lastError = { message: 'Enter at least one schema.name table.' };
          render();
          return;
        }
        vscode.postMessage({
          type: 'createSandbox',
          profileId: source,
          dataMode: createMode,
          tables,
          acknowledgeFullData: createMode === 'all' ? true : undefined,
        });
      },
      state.busy || !state.sourceProfileId,
    );
    const createRow = el('div', 'row');
    createRow.append(create);
    section.append(createRow);
    return section;
  }

  const sandbox = state.sandbox;
  const stats = el('div', 'stats');
  stats.append(
    stat('Tables', String(sandbox.tableCount)),
    stat('Rows copied', String(sandbox.rowCount)),
    stat('Data mode', sandbox.dataMode),
    stat('Schema match', sandbox.schemaMatchesSource ? 'yes' : 'no'),
    stat('Data complete', sandbox.partial ? 'no' : 'yes'),
  );
  section.append(stats);
  if (sandbox.partial) {
    section.append(
      el(
        'p',
        'warning',
        'Sandbox data is partial because a copy limit stopped the snapshot. Promotion is allowed only when SequelFlow can prove the statement affects exactly the reviewed rows on the target.',
      ),
    );
    for (const reason of sandbox.partialReasons.slice(0, 8)) {
      section.append(el('p', 'warning', reason));
    }
  }
  if (!sandbox.schemaMatchesSource) {
    section.append(
      el(
        'p',
        'warning',
        'The sandbox schema differs from the source snapshot. Promotion is blocked until the sandbox is reset or recreated.',
      ),
    );
  }
  for (const warning of sandbox.warnings.slice(0, 8)) {
    section.append(el('p', 'warning', warning));
  }
  const details = el('details', 'table-details');
  details.append(el('summary', '', `Tables (${sandbox.tables.length})`));
  const list = el('div', 'table-list');
  for (const table of sandbox.tables) {
    const row = el('div', 'table-row');
    row.append(
      el('span', 'mono', `${table.schema}.${table.name}`),
      el('span', 'muted', `${table.columnCount} columns`),
      el(
        'span',
        `pill ${table.promotable ? 'pill-ok' : 'pill-warn'}`,
        table.promotable ? 'promotable' : 'preview only',
      ),
    );
    list.append(row);
  }
  details.append(list);
  section.append(details);
  const actions = el('div', 'row');
  actions.append(
    actionButton('Refresh schema', 'secondary', () =>
      vscode.postMessage({ type: 'refreshSandbox', profileId: sandbox.sourceProfileId }),
    ),
    actionButton('Reset sandbox', 'secondary', () =>
      vscode.postMessage({ type: 'resetSandbox', profileId: sandbox.sourceProfileId }),
    ),
    actionButton('Destroy sandbox', 'danger', () =>
      vscode.postMessage({ type: 'destroySandbox', profileId: sandbox.sourceProfileId }),
    ),
  );
  section.append(actions);
  return section;
}

function renderAnalysis(): HTMLElement {
  const section = card(
    'Analysis',
    'Policy decisions are fail-closed and derived from the PostgreSQL parser AST.',
  );
  if (!analysis) {
    section.append(el('p', 'muted', 'Open a SQL editor or run Analyze SQL.'));
    return section;
  }
  const summary = el('div', 'row wrap');
  summary.append(
    badge(`risk ${analysis.documentRisk}`, `risk-${analysis.documentRisk}`),
    badge(
      analysis.eligible ? 'execution eligible' : 'execution blocked',
      analysis.eligible ? 'pill-ok' : 'pill-warn',
    ),
  );
  section.append(summary);
  if (!analysis.eligible) section.append(el('p', 'warning', analysis.reason));
  const list = el('div', 'stack');
  for (const statement of analysis.statements.slice(0, 20)) {
    const item = el('div', 'statement');
    const head = el('div', 'row wrap');
    head.append(
      el('span', 'mono', `#${statement.index + 1} ${statement.nodeType}`),
      badge(statement.category, 'pill'),
      badge(`risk ${statement.risk}`, `risk-${statement.risk}`),
      badge(
        statement.allowedForPromotion ? 'promotable' : 'sandbox only',
        statement.allowedForPromotion ? 'pill-ok' : 'pill-warn',
      ),
    );
    item.append(head);
    const preview = el('pre', 'sql-preview', statement.text);
    item.append(preview);
    for (const reason of statement.reasons.filter((reason) => reason.severity !== 'info')) {
      item.append(el('p', reason.severity === 'error' ? 'error-line' : 'warning', reason.message));
    }
    list.append(item);
  }
  section.append(list);
  return section;
}

function renderResults(): HTMLElement {
  const section = card('Latest result', 'Rows are limited by the configured byte and row caps.');
  const sandbox = state.sandbox;
  const latest = executions.find((card) => !sandbox || card.sandboxId === sandbox.sandboxId);
  if (!latest) {
    section.append(el('p', 'muted', 'Run a statement to see results here.'));
    return section;
  }
  const result = latest.result;
  const row = el('div', 'row wrap');
  row.append(
    badge(result.statementType, 'pill'),
    el('span', 'muted', `${result.rowCount} row(s) · ${result.durationMs} ms`),
    badge(
      `${result.changeSummary.total} change(s)`,
      result.changeSummary.total > 0 ? 'pill-ok' : 'pill',
    ),
  );
  if (result.truncated) row.append(badge('truncated', 'pill-warn'));
  if (result.limitReached) row.append(badge('row limit', 'pill-warn'));
  section.append(row);
  for (const warning of result.warnings.slice(0, 6)) {
    section.append(el('p', 'warning', warning));
  }
  if (result.rows.length > 0) {
    const columns =
      result.columns.length > 0
        ? result.columns.map((column) => column.name)
        : Object.keys(result.rows[0] ?? {});
    const table = el('table', 'result-table');
    const head = el('thead');
    const headRow = el('tr');
    for (const column of columns) headRow.append(el('th', '', column));
    head.append(headRow);
    table.append(head);
    const body = el('tbody');
    for (const dataRow of result.rows.slice(0, 50)) {
      const tr = el('tr');
      for (const column of columns) {
        tr.append(el('td', '', displayValue(dataRow[column])));
      }
      body.append(tr);
    }
    table.append(body);
    section.append(table);
    if (result.rows.length > 50) {
      section.append(el('p', 'muted', `Showing 50 of ${result.rows.length} returned rows.`));
    }
  }
  return section;
}

function renderChanges(): HTMLElement {
  const sandbox = state.sandbox;
  const changes = executions.filter(
    (card) => (!sandbox || card.sandboxId === sandbox.sandboxId) && card.result.changes.length > 0,
  );
  const section = card(
    'Captured changes',
    'Select captured executions to review. Only row changes can be promoted in this release.',
  );
  if (changes.length === 0) {
    section.append(el('p', 'muted', 'No sandbox writes captured for this sandbox.'));
    return section;
  }
  for (const card of changes) {
    const result = card.result;
    const item = el('div', 'change-card');
    const head = el('label', 'change-head');
    const checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selectedExecutions.has(result.id);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedExecutions.add(result.id);
      else selectedExecutions.delete(result.id);
      render();
    });
    head.append(checkbox);
    const title = el('div', 'change-title');
    title.append(
      el('strong', '', `${result.statementType} · ${result.changeSummary.total} change(s)`),
      el(
        'span',
        'muted mono',
        `${result.changeSummary.inserts}I ${result.changeSummary.updates}U ${result.changeSummary.deletes}D · ${result.id.slice(0, 16)}…`,
      ),
    );
    head.append(title);
    if (result.changesTruncated) head.append(badge('truncated capture', 'pill-warn'));
    if (!result.changesTruncated) head.append(badge('promotable', 'pill-ok'));
    item.append(head);
    const details = el('details', 'change-details');
    details.append(el('summary', '', 'Preview diff'));
    const list = el('div', 'stack tight');
    for (const change of result.changes.slice(0, 10)) {
      const entry = el('div', 'diff');
      entry.append(
        el(
          'div',
          'mono',
          `${change.operation} ${change.schema}.${change.table}${
            change.changedColumns.length > 0 ? ` (${change.changedColumns.join(', ')})` : ''
          }`,
        ),
      );
      if (change.before) entry.append(el('pre', 'diff-before', displayValue(change.before)));
      if (change.after) entry.append(el('pre', 'diff-after', displayValue(change.after)));
      list.append(entry);
    }
    if (result.changes.length > 10) {
      list.append(el('p', 'muted', `Showing 10 of ${result.changes.length} changes.`));
    }
    details.append(list);
    item.append(details);
    section.append(item);
  }
  section.append(
    el(
      'p',
      'muted',
      'A change set that was truncated, changed schema, or used unverified functions is shown but cannot be promoted.',
    ),
  );
  return section;
}

function renderPromotion(): HTMLElement {
  const section = card(
    'Promotion',
    'Promotion is explicit, transactional, and limited to reviewed row changes.',
  );
  const selected = [...selectedExecutions].filter((id) =>
    executions.some(
      (card) =>
        card.result.id === id && (!state.sandbox || card.sandboxId === state.sandbox.sandboxId),
    ),
  );
  const controls = el('div', 'row wrap');
  controls.append(el('span', 'muted', `${selected.length} execution(s) selected`));
  const target = state.profiles.find(
    (profile) => profile.purpose === 'target' && profile.id === state.targetProfileId,
  );
  if (!target) controls.append(badge('choose a target profile', 'pill-warn'));
  const review = actionButton(
    'Review promotion',
    'primary',
    () => {
      if (!state.sourceProfileId || !state.targetProfileId) return;
      vscode.postMessage({
        type: 'promote',
        sourceProfileId: state.sourceProfileId,
        targetProfileId: state.targetProfileId,
        executionIds: selected,
      });
    },
    state.busy || selected.length === 0 || !target || !state.sandbox,
  );
  controls.append(review);
  section.append(controls);
  if (!plan) {
    section.append(
      el(
        'p',
        'muted',
        'Review builds a target-side plan with staleness checks before anything is applied.',
      ),
    );
    return section;
  }
  const planCard = el('div', 'plan');
  const head = el('div', 'row wrap');
  head.append(
    badge(plan.eligible ? 'plan ready' : 'plan blocked', plan.eligible ? 'pill-ok' : 'pill-warn'),
    el(
      'span',
      'muted',
      `${plan.summary.inserts} insert(s) · ${plan.summary.updates} update(s) · ${plan.summary.deletes} delete(s)`,
    ),
  );
  planCard.append(head);
  if (plan.blockers.length > 0) {
    const blockers = el('div', 'blockers');
    blockers.append(el('h3', '', 'Blockers'));
    for (const blocker of plan.blockers) blockers.append(el('p', 'error-line', blocker));
    planCard.append(blockers);
  }
  if (plan.warnings.length > 0) {
    for (const warning of plan.warnings.slice(0, 10)) {
      planCard.append(el('p', 'warning', warning));
    }
  }
  if (plan.steps.length > 0) {
    const table = el('table', 'result-table step-table');
    const headRow = el('tr');
    headRow.append(el('th', '', 'Operation'), el('th', '', 'Table'), el('th', '', 'Row key'));
    const thead = el('thead');
    thead.append(headRow);
    table.append(thead);
    const body = el('tbody');
    for (const step of plan.steps.slice(0, 100)) {
      const tr = el('tr');
      tr.append(
        el('td', '', step.operation),
        el('td', 'mono', `${step.schema}.${step.table}`),
        el('td', 'mono', displayValue(step.primaryKey)),
      );
      body.append(tr);
    }
    table.append(body);
    planCard.append(table);
    if (plan.steps.length > 100) {
      planCard.append(el('p', 'muted', `Showing 100 of ${plan.steps.length} steps.`));
    }
  }
  const apply = actionButton(
    'Apply reviewed promotion',
    'danger',
    () => {
      if (plan) vscode.postMessage({ type: 'applyPromotion', planId: plan.id });
    },
    state.busy || !plan.eligible,
  );
  const applyRow = el('div', 'row');
  applyRow.append(apply);
  planCard.append(applyRow);
  planCard.append(
    el(
      'p',
      'muted',
      'The target transaction re-checks schema fingerprints and every before-image. Any drift aborts the whole promotion.',
    ),
  );
  section.append(planCard);
  return section;
}

const HISTORY_KINDS = [
  'connection.opened',
  'connection.closed',
  'connection.failed',
  'sandbox.created',
  'sandbox.reset',
  'sandbox.destroyed',
  'sandbox.failed',
  'statement.executed',
  'statement.rejected',
  'statement.failed',
  'plan.created',
  'plan.blocked',
  'plan.applied',
  'plan.rejected',
  'plan.expired',
] as const;

function requestHistory(cursor?: string): void {
  historyLoading = true;
  historyError = null;
  if (!cursor) {
    historyStale = false;
    historyEvents = [];
    historyPage = null;
    historySelectedId = null;
    historyFiltersDirty = false;
  }
  render();
  const kind = historyFilters.kind;
  const from = historyFilters.from;
  const to = historyFilters.to;
  const contextId = historyFilters.contextId.trim();
  const planId = historyFilters.planId.trim();
  vscode.postMessage({
    type: 'historyList',
    limit: 50,
    ...(kind ? { kinds: [kind] } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(contextId ? { contextId } : {}),
    ...(planId ? { planId } : {}),
    ...(cursor ? { cursor } : {}),
  });
}

function renderHistory(): HTMLElement {
  const section = card(
    'Review history',
    'Read-only audit journal. Statement text can contain sensitive literals; row and parameter values stay out unless image capture was explicitly enabled.',
  );
  const page = historyPage;
  const stats = el('div', 'stats');
  stats.append(
    stat('Events', page ? String(page.totalEvents) : '—'),
    stat(
      'Retention',
      page ? (page.retentionDays > 0 ? `${page.retentionDays} days` : 'keep all') : '—',
    ),
    stat('Images', page ? (page.storeImages ? 'opt-in on' : 'off') : '—'),
    stat('Newest', page?.newestEventAt ? formatTimestamp(page.newestEventAt) : '—'),
  );
  section.append(stats);

  const filters = el('div', 'grid three');
  filters.append(
    historyKindField(),
    historyTextField('From (UTC day)', 'date', '', 'from'),
    historyTextField('To (UTC day)', 'date', '', 'to'),
    historyTextField('Context ID', 'text', 'sandbox or execution context', 'contextId'),
    historyTextField('Plan ID', 'text', 'exact plan identifier', 'planId'),
  );
  section.append(filters);

  const actions = el('div', 'row wrap');
  actions.append(
    actionButton('Apply filters', 'primary', () => requestHistory()),
    actionButton('Refresh', 'secondary', () => requestHistory()),
    actionButton('Reset filters', 'ghost', () => {
      historyFilters.kind = '';
      historyFilters.from = '';
      historyFilters.to = '';
      historyFilters.contextId = '';
      historyFilters.planId = '';
      requestHistory();
    }),
    actionButton('Export history…', 'secondary', () =>
      vscode.postMessage({ type: 'exportHistory' }),
    ),
  );
  section.append(actions);

  if (page) {
    const diagnostics = page.diagnostics;
    if (diagnostics.droppedEvents > 0 || diagnostics.corruptArchives > 0) {
      const parts: string[] = [];
      if (diagnostics.droppedEvents > 0) {
        parts.push(
          `${diagnostics.droppedEvents} event(s) could not be recorded; the audited operations were not affected.`,
        );
      }
      if (diagnostics.corruptArchives > 0) {
        parts.push(`${diagnostics.corruptArchives} damaged journal file(s) were archived.`);
      }
      section.append(el('p', 'warning', `Journal warnings: ${parts.join(' ')}`));
    }
    if (diagnostics.prunedEvents > 0) {
      section.append(
        el('p', 'muted', `${diagnostics.prunedEvents} event(s) were pruned by retention.`),
      );
    }
    if (diagnostics.lastError) {
      section.append(el('p', 'warning', `Last journal error: ${diagnostics.lastError}`));
    }
  }

  if (historyStale) {
    section.append(
      el(
        'p',
        'warning',
        'The history changed and the page anchor was pruned. Reload from the newest events.',
      ),
    );
  }

  if (historyLoading) {
    section.append(el('p', 'muted', 'Loading review history…'));
  } else if (historyError) {
    const error = el('div', 'error');
    const text = el('div', 'error-text');
    text.append(
      el('strong', '', historyError.code ? `${historyError.code}: ` : 'Error: '),
      el('span', '', historyError.message),
    );
    const retry = el('button', 'link-button', 'Retry');
    retry.addEventListener('click', () => requestHistory());
    error.append(text, retry);
    section.append(error);
  } else if (historyEvents.length === 0) {
    section.append(
      el(
        'p',
        'muted',
        'No review events match these filters. SequelFlow records sandboxes, statements, plans and connection lifecycle here.',
      ),
    );
  }

  if (historyEvents.length > 0) {
    const list = el('div', 'history-list');
    for (const event of historyEvents) {
      const row = el('button', 'history-row');
      row.type = 'button';
      if (event.id === historySelectedId) row.classList.add('selected');
      const main = el('div', 'history-main');
      main.append(
        el('span', 'history-kind', event.kind),
        el('span', 'history-summary', historySummary(event)),
      );
      const meta = el('div', 'history-meta');
      meta.append(el('span', 'mono', formatTimestamp(event.at)));
      const context = event.contextId ?? event.sandboxId;
      if (context) meta.append(el('span', 'mono', `context ${truncate(context, 60)}`));
      if (event.planId) meta.append(el('span', 'mono', `plan ${truncate(event.planId, 60)}`));
      row.append(main, meta);
      row.addEventListener('click', () => {
        historySelectedId = historySelectedId === event.id ? null : event.id;
        render();
      });
      list.append(row);
    }
    section.append(list);
    const more = el('div', 'row wrap');
    if (page?.hasMore) {
      more.append(
        actionButton(
          'Load older events',
          'secondary',
          () => {
            if (page.nextCursor && !historyFiltersDirty) requestHistory(page.nextCursor);
          },
          historyFiltersDirty,
        ),
      );
      if (historyFiltersDirty) {
        more.append(el('span', 'muted', 'Apply filters before loading older events.'));
      }
    } else if (page) {
      more.append(el('span', 'muted', 'End of the retained history.'));
    }
    section.append(more);
  }

  const selected = historyEvents.find((event) => event.id === historySelectedId);
  if (selected) section.append(renderHistoryDetail(selected));
  return section;
}

function renderHistoryDetail(event: HistoryEventView): HTMLElement {
  const wrap = el('div', 'history-detail');
  wrap.append(el('h3', '', 'Event detail'));
  const detail = el('div', 'stack tight');
  addHistoryField(detail, 'Event', event.kind);
  addHistoryField(detail, 'Event ID', event.id);
  addHistoryField(detail, 'Recorded', formatTimestamp(event.at));
  addHistoryField(
    detail,
    'Schema version',
    event.v === undefined ? 'legacy (v1)' : `v${String(event.v)}`,
  );
  if (event.sandboxId) addHistoryField(detail, 'Sandbox', event.sandboxId);
  if (event.contextId) addHistoryField(detail, 'Context', event.contextId);
  if (event.planId) addHistoryField(detail, 'Plan', event.planId);
  if (event.executionId) addHistoryField(detail, 'Execution', event.executionId);
  if (event.targetIdentity) addHistoryField(detail, 'Target identity', event.targetIdentity);
  for (const [key, value] of Object.entries(event.data)) {
    if (event.kind === 'statement.executed' && key === 'sql') continue;
    addHistoryField(detail, key, detailValue(value));
  }
  wrap.append(detail);

  if (event.kind === 'statement.executed') {
    const sql = typeof event.data.sql === 'string' ? event.data.sql : undefined;
    if (sql !== undefined) {
      wrap.append(
        el(
          'p',
          'muted',
          'Statement text may contain sensitive literals. It is shown here only because this view is local.',
        ),
      );
      wrap.append(el('pre', 'sql-preview', truncate(sql, 4_000)));
      if (sql.length > 4_000) {
        wrap.append(
          el('p', 'muted', 'The preview above is bounded; the full text is in the journal.'),
        );
      }
    }
  }
  if (event.kind === 'statement.rejected' || event.kind === 'statement.failed') {
    wrap.append(
      el(
        'p',
        'muted',
        'SQL text is not recorded for rejected or failed statements. Only a fingerprint, length, stage and bounded codes are stored.',
      ),
    );
  }

  const planId = event.planId;
  if (planId) {
    const rowActions = el('div', 'row wrap');
    rowActions.append(
      actionButton('Check promotion status', 'secondary', () =>
        vscode.postMessage({ type: 'promotionStatus', planId }),
      ),
      el('span', 'muted', 'Read-only ledger lookup. It never retries or replays a promotion.'),
    );
    wrap.append(rowActions);
  }
  return wrap;
}

function renderPromotionStatus(): HTMLElement {
  // Only called when a status exists; the render function gates it.
  const status = promotionStatus as PromotionStatusView;
  const section = card(
    'Promotion status',
    'Read-only ledger result. SequelFlow never infers an outcome or retries from this view.',
  );
  const head = el('div', 'row wrap');
  head.append(badge(status.status, promotionBadgeClass(status.status)));
  head.append(el('span', 'mono', status.planId));
  section.append(head);
  section.append(el('p', '', status.message));
  const detail = el('div', 'stack tight');
  addHistoryField(
    detail,
    'Resolved against target',
    status.resolvedAgainstTarget ? 'yes (confirmed by the target)' : 'no',
  );
  if (status.xid) addHistoryField(detail, 'Transaction id', status.xid);
  if (status.targetIdentity) addHistoryField(detail, 'Target identity', status.targetIdentity);
  if (status.sandboxId) addHistoryField(detail, 'Sandbox', status.sandboxId);
  if (status.startedAt) addHistoryField(detail, 'Started', formatTimestamp(status.startedAt));
  if (status.updatedAt) addHistoryField(detail, 'Updated', formatTimestamp(status.updatedAt));
  if (status.finishedAt) addHistoryField(detail, 'Finished', formatTimestamp(status.finishedAt));
  if (status.resolvedAt) addHistoryField(detail, 'Resolved', formatTimestamp(status.resolvedAt));
  if (status.errorCode) addHistoryField(detail, 'Error code', status.errorCode);
  if (status.summary) {
    addHistoryField(
      detail,
      'Changes',
      `${status.summary.inserts} insert(s) · ${status.summary.updates} update(s) · ${status.summary.deletes} delete(s)`,
    );
  }
  section.append(detail);
  if (status.status === 'unknown') {
    const warning = el('div', 'blockers');
    warning.append(el('h3', '', 'Reconciliation required'));
    warning.append(
      el(
        'p',
        'error-line',
        'The target transaction outcome is unknown. Do not replay or retry this plan automatically; the commit may have succeeded.',
      ),
    );
    warning.append(
      el(
        'p',
        'muted',
        'Resolution requires a separately reviewed reconciliation. This view only reports the ledger.',
      ),
    );
    section.append(warning);
  }
  return section;
}

function promotionBadgeClass(status: string): string {
  switch (status) {
    case 'committed':
    case 'resolved-committed':
      return 'pill-ok';
    case 'not-found':
      return '';
    case 'aborted':
    case 'resolved-aborted':
    case 'pending':
    case 'unknown':
      return 'pill-warn';
    default:
      return 'pill-warn';
  }
}

function historyKindField(): HTMLElement {
  const field = el('label', 'field');
  field.append(el('span', '', 'Event type'));
  const select = el('select');
  const all = el('option', '', 'All events');
  all.value = '';
  all.selected = historyFilters.kind === '';
  select.append(all);
  for (const kind of HISTORY_KINDS) {
    const option = el('option', '', kind);
    option.value = kind;
    option.selected = historyFilters.kind === kind;
    select.append(option);
  }
  select.addEventListener('change', () => {
    historyFilters.kind = select.value;
    historyFiltersDirty = true;
  });
  field.append(select);
  return field;
}

function historyTextField(
  label: string,
  type: 'text' | 'date',
  placeholder: string,
  key: 'from' | 'to' | 'contextId' | 'planId',
): HTMLElement {
  const field = el('label', 'field');
  field.append(el('span', '', label));
  const input = el('input');
  input.type = type;
  input.value = historyFilters[key];
  if (placeholder) input.placeholder = placeholder;
  input.addEventListener('input', () => {
    historyFilters[key] = input.value;
    historyFiltersDirty = true;
  });
  field.append(input);
  return field;
}

function historySummary(event: HistoryEventView): string {
  const data = event.data;
  const provider = str(data.provider) ?? str(data.engine) ?? 'sandbox';
  switch (event.kind) {
    case 'connection.opened':
    case 'connection.closed':
    case 'connection.failed': {
      const endpoint = `${str(data.database) ?? '?'}@${str(data.host) ?? '?'}${
        typeof data.port === 'number' ? `:${String(data.port)}` : ''
      }`;
      if (event.kind === 'connection.opened') {
        return `${str(data.purpose) ?? 'connection'} opened · ${endpoint}${
          data.readOnly === true ? ' · read-only' : ''
        }`;
      }
      if (event.kind === 'connection.failed') {
        return `${str(data.purpose) ?? 'connection'} ${str(data.stage) ?? 'connection'} failed · ${endpoint} · ${
          str(data.code) ?? 'error'
        }`;
      }
      return `${str(data.purpose) ?? 'connection'} closed · ${endpoint}`;
    }
    case 'sandbox.created':
      return `${provider} sandbox · ${numberText(data.tables)} table(s), ${numberText(
        data.rows,
      )} row(s)${data.partial === true ? ' · partial' : ''}`;
    case 'sandbox.reset':
    case 'sandbox.destroyed': {
      const outcome = str(data.outcome) ?? 'done';
      const code = str(data.code);
      return `${provider} ${event.kind === 'sandbox.reset' ? 'reset' : 'destroyed'} ${outcome}${
        code ? ` · ${code}` : ''
      }`;
    }
    case 'sandbox.failed':
      return `${provider} creation failed at ${str(data.stage) ?? 'setup'} · ${
        str(data.code) ?? 'error'
      }`;
    case 'statement.executed':
      return `${str(data.statementType) ?? 'statement'} · ${str(data.category) ?? '?'}/${
        str(data.risk) ?? '?'
      } · ${numberText(data.changes)} change(s)${data.readOnly === true ? ' · read-only' : ''}`;
    case 'statement.rejected':
      return `${str(data.statementType) ?? 'statement'} rejected at ${
        str(data.stage) ?? 'policy'
      }${str(data.code) ? ` · ${str(data.code)}` : ''}`;
    case 'statement.failed':
      return `${str(data.statementType) ?? 'statement'} failed at ${
        str(data.stage) ?? 'execution'
      }${str(data.code) ? ` · ${str(data.code)}` : ''}`;
    case 'plan.created':
    case 'plan.blocked':
    case 'plan.applied': {
      const steps = data.steps;
      const counts =
        steps && typeof steps === 'object'
          ? `${numberText((steps as Record<string, unknown>).inserts)}I/${numberText(
              (steps as Record<string, unknown>).updates,
            )}U/${numberText((steps as Record<string, unknown>).deletes)}D`
          : '';
      return `plan ${event.kind.slice('plan.'.length)} · ${counts}`.trim();
    }
    case 'plan.rejected':
      return `plan rejected · ${str(data.code) ?? 'error'}`;
    case 'plan.expired':
      return 'plan expired';
    default:
      return event.kind;
  }
}

function addHistoryField(container: HTMLElement, label: string, value: string): void {
  const row = el('div', 'history-field');
  row.append(el('span', 'muted', label), el('span', 'mono', truncate(value, 4_000)));
  container.append(row);
}

function detailValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return displayValue(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberText(value: unknown): string {
  return typeof value === 'number' ? String(value) : '0';
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function card(title: string, subtitle: string): HTMLElement {
  const section = el('section', 'card');
  const header = el('div', 'card-head');
  header.append(el('h2', '', title), el('p', 'muted', subtitle));
  section.append(header);
  return section;
}

function selectField(
  label: string,
  profiles: readonly PublicProfile[],
  selectedId: string | null,
  onChange: (value: string | null) => void,
): HTMLElement {
  const field = el('label', 'field');
  field.append(el('span', '', label));
  const select = el('select');
  const empty = el('option', '', profiles.length === 0 ? 'No profiles' : 'Choose…');
  empty.value = '';
  empty.selected = !selectedId;
  select.append(empty);
  for (const profile of profiles) {
    const option = el('option', '', `${profile.name} · ${profile.database}@${profile.host}`);
    option.value = profile.id;
    option.selected = profile.id === selectedId;
    select.append(option);
  }
  select.addEventListener('change', () => onChange(select.value || null));
  field.append(select);
  return field;
}

function stat(label: string, value: string): HTMLElement {
  const item = el('div', 'stat');
  item.append(el('span', 'muted', label), el('strong', '', value));
  return item;
}

function badge(text: string, className: string): HTMLElement {
  return el('span', `pill ${className}`, text);
}

function actionButton(
  label: string,
  kind: 'primary' | 'secondary' | 'danger' | 'ghost',
  handler: () => void,
  disabled = false,
): HTMLButtonElement {
  const button = el('button', `button ${kind}`, label);
  button.disabled = disabled || state.busy;
  button.addEventListener('click', handler);
  return button;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function displayValue(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'string') return truncate(value, 160);
  try {
    return truncate(JSON.stringify(value), 240);
  } catch {
    return String(value);
  }
}

function truncate(value: string, length: number): string {
  return value.length > length ? `${value.slice(0, length)}…` : value;
}

function isExecutionResult(value: unknown): value is ExecutionResult {
  if (!value || typeof value !== 'object') return false;
  const result = value as Record<string, unknown>;
  return (
    typeof result.id === 'string' &&
    Array.isArray(result.rows) &&
    Array.isArray(result.changes) &&
    typeof result.changeSummary === 'object'
  );
}
