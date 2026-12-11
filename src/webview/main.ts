import type {
  AnalysisSummary,
  HostMessage,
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
  );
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
