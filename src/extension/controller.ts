import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import type { ConnectionProfile } from '../core/connection/types';
import type { TableInfo } from '../agent/postgres/introspect';
import { analyzeSql, type SqlAnalysis } from '../core/policy/analyze';
import { PostgresSqlParser } from '../core/sql/parser';
import { AgentClient, AgentClientError, type AgentHello } from './agent-client';
import { ProfileStore } from './profile-store';
import type { MethodName, MethodParams, MethodResult } from '../protocol/agent';
import {
  webviewMessageSchema,
  type AnalysisSummary,
  type HostMessage,
  type PublicProfile,
  type SandboxSummary,
  type WebviewMessage,
} from '../protocol/webview';
import type { PromotionPlan } from '../agent/promotion/types';
import type { SnapshotDataMode } from '../agent/sandbox/snapshot';

interface SandboxState {
  readonly sandboxId: string;
  readonly sourceProfileId: string;
  readonly fingerprint: string;
  readonly sourceFingerprint: string;
  readonly schemaMatchesSource: boolean;
  readonly warnings: readonly string[];
  readonly tables: readonly TableInfo[];
  readonly rowCount: number;
  readonly dataMode: SnapshotDataMode;
  readonly partial: boolean;
  readonly partialReasons: readonly string[];
  readonly createdAt: string;
}

interface LastPlan {
  readonly plan: PromotionPlan;
  readonly executionIds: readonly string[];
  readonly sourceProfileId: string;
  readonly targetProfileId: string;
}

export class WorkbenchPanel {
  private panel: vscode.WebviewPanel | undefined;
  private htmlText: string | undefined;
  private receivedMessages = 0;
  private readonly captured: HostMessage[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onMessage: (message: unknown) => void,
    private readonly onReady: () => void,
    private readonly capture = false,
  ) {}

  reveal(): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Beside, true);
      return;
    }
    this.panel = vscode.window.createWebviewPanel(
      'sequelflow.workbench',
      'SequelFlow',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')],
      },
    );
    this.panel.webview.html = this.html(this.panel.webview);
    this.htmlText = this.panel.webview.html;
    this.panel.webview.onDidReceiveMessage((message) => {
      this.receivedMessages += 1;
      this.onMessage(message);
    });
    this.panel.onDidDispose(() => {
      this.panel = undefined;
    });
    this.onReady();
  }

  post(message: HostMessage): void {
    if (this.capture) {
      this.captured.push(message);
      if (this.captured.length > 500) this.captured.shift();
    }
    void this.panel?.webview.postMessage(message);
  }

  /** Extension Host test probe: the HTML handed to the real webview. */
  testHtml(): string | undefined {
    return this.htmlText;
  }

  /** Extension Host test probe: messages the host sent to the webview. */
  testMessages(): readonly HostMessage[] {
    return this.captured;
  }

  testClearMessages(): void {
    this.captured.length = 0;
  }

  /** How many messages the real webview has posted to the host. */
  testReceivedCount(): number {
    return this.receivedMessages;
  }

  /** Drives the same receive handler the real webview drives. */
  async testDispatch(message: unknown): Promise<void> {
    await Promise.resolve(this.onMessage(message));
  }

  get visible(): boolean {
    return this.panel?.visible ?? false;
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomUUID().replaceAll('-', '');
    const script = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js'),
    );
    const style = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.css'),
    );
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
<title>SequelFlow</title>
</head>
<body>
<div id="app" class="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }
}

/**
 * Extension Host test seams. Production never sets these: the save dialog is
 * always chosen by the extension host user, and webview traffic is not retained.
 */
export interface ControllerHooks {
  readonly captureWebview?: boolean;
  readonly pickExportPath?: (defaultUri: vscode.Uri) => Promise<vscode.Uri | undefined>;
  readonly onExportDialog?: (defaultUri: vscode.Uri) => void;
}

export class SequelFlowController implements vscode.Disposable {
  private readonly parser = new PostgresSqlParser();
  private readonly diagnostics: vscode.DiagnosticCollection;
  private readonly panel: WorkbenchPanel;
  private readonly openedConnections = new Set<string>();
  private readonly sandboxes = new Map<string, SandboxState>();
  private analysisTimer: NodeJS.Timeout | undefined;
  private selectedSourceId: string | undefined;
  private selectedTargetId: string | undefined;
  private busy = false;
  private status = 'Ready';
  private agentVersion: string | undefined;
  private lastPlan: LastPlan | undefined;
  private activeRequestId: string | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly agent: AgentClient,
    private readonly profiles: ProfileStore,
    private readonly hooks: ControllerHooks = {},
  ) {
    this.diagnostics = vscode.languages.createDiagnosticCollection('sequelflow');
    this.panel = new WorkbenchPanel(
      context.extensionUri,
      (message) => void this.handleWebview(message),
      () => this.pushState(),
      hooks.captureWebview === true,
    );
    this.selectedSourceId = context.workspaceState.get<string>('sequelflow.selectedSource');
    this.selectedTargetId = context.workspaceState.get<string>('sequelflow.selectedTarget');
    this.reconcileSelections();
  }

  async initialize(): Promise<void> {
    try {
      const hello = await this.agent.hello();
      this.agentVersion = hello.agentVersion;
    } catch (error) {
      this.agentVersion = undefined;
      this.postError(error);
    }
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.languageId === 'sql') void this.analyzeDocument(editor);
  }

  openWorkbench(): void {
    this.panel.reveal();
    this.pushState();
  }

  handleAgentExit(message: string): void {
    this.openedConnections.clear();
    this.sandboxes.clear();
    this.lastPlan = undefined;
    this.activeRequestId = undefined;
    this.agentVersion = undefined;
    this.busy = false;
    this.status = 'The local agent stopped. Sandboxes must be recreated.';
    this.panel.post({ type: 'error', code: 'AGENT_STOPPED', message });
    this.panel.post({ type: 'changesCleared', sandboxId: '*' });
    this.pushState();
  }

  scheduleAnalysis(document: vscode.TextDocument): void {
    if (document.languageId !== 'sql') return;
    if (this.analysisTimer) clearTimeout(this.analysisTimer);
    const debounce = vscode.workspace
      .getConfiguration('sequelflow')
      .get<number>('analysis.debounceMs', 350);
    this.analysisTimer = setTimeout(() => {
      const editor = vscode.window.activeTextEditor;
      // Compare by URI, not object identity: the API may hand back a distinct
      // TextDocument wrapper for the same open document, and the analysis of the
      // document being edited must not be suppressed by that.
      if (editor?.document.uri.toString() === document.uri.toString()) {
        void this.analyzeDocument(editor);
      }
    }, debounce);
  }

  clearDiagnostics(uri: vscode.Uri): void {
    this.diagnostics.delete(uri);
  }

  async analyzeActive(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'sql') {
      void vscode.window.showInformationMessage('Open a SQL file to analyze with SequelFlow.');
      return;
    }
    await this.analyzeDocument(editor);
  }

  async analyzeDocument(editor: vscode.TextEditor): Promise<void> {
    if (editor.document.languageId !== 'sql') return;
    const document = editor.document;
    const version = document.version;
    const analysis = await analyzeSql(this.parser, document.getText());
    if (document.version !== version) return;
    this.applyDiagnostics(document, analysis);
    this.panel.post({ type: 'analysis', analysis: summarizeAnalysis(analysis) });
  }

  async runActive(): Promise<void> {
    this.openWorkbench();
    if (this.busy) {
      void vscode.window.showWarningMessage('SequelFlow is already running an operation.');
      return;
    }
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'sql') {
      void vscode.window.showInformationMessage('Open a SQL file to run in the sandbox.');
      return;
    }
    const selection = editor.selection;
    const sql = selection.isEmpty ? editor.document.getText() : editor.document.getText(selection);
    if (!sql.trim()) {
      void vscode.window.showInformationMessage('There is no SQL to run.');
      return;
    }
    const analysis = await analyzeSql(this.parser, sql);
    if (analysis.issue) {
      void vscode.window.showErrorMessage(`SequelFlow: ${analysis.issue.message}`);
      return;
    }
    if (analysis.statements.length !== 1) {
      void vscode.window.showErrorMessage(
        `SequelFlow runs one statement at a time. This ${selection.isEmpty ? 'document' : 'selection'} contains ${analysis.statements.length}.`,
      );
      return;
    }
    const statement = analysis.statements[0];
    if (!statement) return;
    if (!statement.policy.allowedInSandbox) {
      const reason = statement.policy.sandboxBlockers[0]?.message ?? 'The SQL policy blocks it.';
      void vscode.window.showErrorMessage(`SequelFlow blocked this statement: ${reason}`);
      return;
    }
    const write = statement.policy.category !== 'read';
    if (write) {
      const detail = [
        `Type: ${statement.nodeType}`,
        `Risk: ${statement.policy.risk}`,
        ...statement.policy.reasons.map((reason) => reason.message),
        '',
        'This runs only in the disposable sandbox. Nothing is written to a target database.',
      ].join('\n');
      const choice = await vscode.window.showWarningMessage(
        'Run this write in the SequelFlow sandbox?',
        { modal: true, detail },
        'Run in Sandbox',
      );
      if (choice !== 'Run in Sandbox') return;
    }

    const profile = await this.chooseSourceProfile();
    if (!profile) return;
    const sandbox =
      this.sandboxes.get(profile.id) ?? (await this.createSandboxInteractive(profile));
    if (!sandbox) return;
    await this.executeInSandbox(profile, sandbox, sql, write);
  }

  async addConnection(): Promise<void> {
    const host = await prompt('PostgreSQL host', 'localhost', (value) =>
      value.trim() ? undefined : 'Enter a host name.',
    );
    if (host === undefined) return;
    const portText = await prompt('PostgreSQL port', '5432', (value) => {
      const port = Number(value);
      return Number.isInteger(port) && port > 0 && port <= 65535
        ? undefined
        : 'Enter a valid TCP port.';
    });
    if (portText === undefined) return;
    const database = await prompt('Database name', '', (value) =>
      value.trim() ? undefined : 'Enter a database name.',
    );
    if (database === undefined) return;
    const user = await prompt('Database user', '', (value) =>
      value.trim() ? undefined : 'Enter a user name.',
    );
    if (user === undefined) return;
    const sslPick = await vscode.window.showQuickPick(
      [
        { label: 'disable', description: 'No TLS (trusted local network only)' },
        { label: 'require', description: 'TLS without certificate verification' },
        { label: 'verify-ca', description: 'TLS with CA verification' },
        { label: 'verify-full', description: 'TLS with CA and hostname verification' },
      ],
      { title: 'SequelFlow: TLS mode', placeHolder: 'Choose the PostgreSQL TLS mode' },
    );
    if (!sslPick) return;
    const purposePick = await vscode.window.showQuickPick(
      [
        {
          label: 'Source',
          description: 'Read-only origin used to create sandboxes',
          value: 'source' as const,
        },
        {
          label: 'Target',
          description: 'Persistent database that receives reviewed promotions',
          value: 'target' as const,
        },
      ],
      {
        title: 'SequelFlow: Connection purpose',
        placeHolder: 'Source profiles are read-only; targets receive reviewed changes',
      },
    );
    if (!purposePick) return;
    const password = await vscode.window.showInputBox({
      title: 'SequelFlow: Database password',
      password: true,
      ignoreFocusOut: true,
      prompt:
        'Stored in VS Code SecretStorage. It is never sent to the webview or written to settings.',
    });
    if (password === undefined) return;
    const name = await prompt('Profile name', `${database} (${host})`, (value) =>
      value.trim() ? undefined : 'Enter a profile name.',
    );
    if (name === undefined) return;

    const config = {
      host: host.trim(),
      port: Number(portText),
      database: database.trim(),
      user: user.trim(),
      sslMode: sslPick.label as 'disable' | 'require' | 'verify-ca' | 'verify-full',
      applicationName: 'sequelflow',
    };
    this.setBusy(true, `Testing ${name.trim()}...`);
    try {
      const result = await vscode.window.withProgress<MethodResult<'connection.test'>>(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'SequelFlow: testing connection',
          cancellable: false,
        },
        () => this.agent.request('connection.test', { config, password }, 30_000),
      );
      const info = result;
      const saved = await this.profiles.save(
        { name: name.trim(), purpose: purposePick.value, config },
        password,
      );
      if (saved.purpose === 'source' && !this.selectedSourceId) this.selectedSourceId = saved.id;
      if (saved.purpose === 'target' && !this.selectedTargetId) this.selectedTargetId = saved.id;
      await this.persistSelection();
      this.pushState();
      void vscode.window.showInformationMessage(
        `SequelFlow added ${saved.name}. ${String(info.serverVersion ?? '').split(',')[0] ?? ''}`,
      );
    } catch (error) {
      this.postError(error);
    } finally {
      this.setBusy(false, 'Ready');
    }
  }

  async testConnection(): Promise<void> {
    const profile = await this.chooseProfile('Choose a connection to test', undefined);
    if (!profile) return;
    const password = await this.getPassword(profile);
    if (password === undefined) return;
    try {
      this.setBusy(true, `Testing ${profile.name}...`);
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'SequelFlow: testing connection',
          cancellable: false,
        },
        () => this.agent.request('connection.test', { config: profile.config, password }, 30_000),
      );
      const info = result;
      const tlsLabel =
        info.tlsStatus === 'enabled-verified'
          ? 'TLS active (certificate verified)'
          : info.tlsStatus === 'enabled-unverified'
            ? 'TLS active (certificate not verified)'
            : info.tlsStatus === 'disabled'
              ? 'TLS disabled'
              : 'TLS status unknown';
      void vscode.window.showInformationMessage(
        `${profile.name}: ${info.database} as ${info.currentUser}; ${tlsLabel}. ${info.serverVersion.split(',')[0] ?? ''}`,
      );
    } catch (error) {
      this.postError(error);
    } finally {
      this.setBusy(false, 'Ready');
    }
  }

  async removeConnection(): Promise<void> {
    const profile = await this.chooseProfile('Choose a connection to remove', undefined);
    if (!profile) return;
    const choice = await vscode.window.showWarningMessage(
      `Remove the SequelFlow profile "${profile.name}"?`,
      {
        modal: true,
        detail: 'The stored password is deleted from SecretStorage. Database data is not touched.',
      },
      'Remove Profile',
    );
    if (choice !== 'Remove Profile') return;
    try {
      await this.agent.request('connection.close', { connectionId: profile.id }, 10_000);
    } catch {
      // The agent may already be gone; the secret and metadata are still removed.
    }
    this.openedConnections.delete(profile.id);
    const sandbox = this.sandboxes.get(profile.id);
    if (sandbox) {
      try {
        await this.agent.request('sandbox.destroy', { sandboxId: sandbox.sandboxId }, 30_000);
      } catch {
        // Best effort.
      }
      this.sandboxes.delete(profile.id);
    }
    await this.profiles.remove(profile.id);
    if (this.selectedSourceId === profile.id) this.selectedSourceId = undefined;
    if (this.selectedTargetId === profile.id) this.selectedTargetId = undefined;
    if (this.lastPlan?.targetProfileId === profile.id) this.lastPlan = undefined;
    this.reconcileSelections();
    await this.persistSelection();
    this.pushState();
  }

  async createSandboxCommand(): Promise<void> {
    const profile = await this.chooseSourceProfile();
    if (!profile) return;
    const existing = this.sandboxes.get(profile.id);
    if (existing) {
      const replace = await vscode.window.showWarningMessage(
        'Replace the current sandbox?',
        {
          modal: true,
          detail:
            'Captured changes in the current sandbox will be lost. The target is not affected.',
        },
        'Replace Sandbox',
      );
      if (replace !== 'Replace Sandbox') return;
    }
    await this.createSandboxInteractive(profile);
  }

  async resetSandboxCommand(): Promise<void> {
    const sandbox = await this.chooseSandbox();
    if (!sandbox) return;
    await this.resetSandbox(sandbox);
  }

  async destroySandboxCommand(): Promise<void> {
    const sandbox = await this.chooseSandbox();
    if (!sandbox) return;
    const choice = await vscode.window.showWarningMessage(
      'Destroy this sandbox?',
      {
        modal: true,
        detail: 'Captured changes are discarded. The source and target are not touched.',
      },
      'Destroy Sandbox',
    );
    if (choice === 'Destroy Sandbox') await this.destroySandbox(sandbox);
  }

  async refreshSchemaCommand(): Promise<void> {
    const profile = await this.chooseSourceProfile();
    if (!profile) return;
    const sandbox = this.sandboxes.get(profile.id);
    if (sandbox) {
      await this.refreshSandbox(sandbox);
      return;
    }
    try {
      await this.ensureConnection(profile);
      const info = await this.agent.request(
        'schema.introspect',
        { connectionId: profile.id },
        60_000,
      );
      this.panel.post({ type: 'schema', tables: info.tables, fingerprint: info.fingerprint });
      this.setStatus(`Source schema: ${info.tables.length} table(s).`);
    } catch (error) {
      this.postError(error);
    }
  }

  async promoteCommand(): Promise<void> {
    this.openWorkbench();
    this.setStatus(
      'Select captured execution cards, choose a target profile, and review the promotion.',
    );
  }

  /**
   * Load one bounded page of the review history for the webview. The agent
   * validates the whole request again; the webview never supplies a path.
   */
  private async listHistory(
    message: Extract<WebviewMessage, { type: 'historyList' }>,
  ): Promise<void> {
    try {
      const page = await this.agent.request(
        'history.list',
        {
          ...(message.limit !== undefined ? { limit: message.limit } : {}),
          ...(message.cursor !== undefined ? { cursor: message.cursor } : {}),
          ...(message.kinds !== undefined ? { kinds: message.kinds } : {}),
          ...(message.from !== undefined ? { from: message.from } : {}),
          ...(message.to !== undefined ? { to: message.to } : {}),
          ...(message.contextId !== undefined ? { contextId: message.contextId } : {}),
          ...(message.planId !== undefined ? { planId: message.planId } : {}),
        },
        30_000,
      );
      this.panel.post({
        type: 'historyPage',
        page,
        ...(message.cursor !== undefined ? { cursor: message.cursor } : {}),
      });
    } catch (error) {
      const code = error instanceof AgentClientError ? error.code : undefined;
      const text =
        error instanceof Error
          ? error.message.slice(0, 2_000)
          : 'The review history could not be loaded.';
      this.panel.post({ type: 'historyError', code, message: text });
    }
  }

  /**
   * Read-only ledger lookup. It never changes the ledger, never retries an
   * apply, and returns the agent's exact status (including `unknown`).
   */
  async checkPromotionStatus(planId: string): Promise<void> {
    try {
      const status = await this.agent.request('promotion.status', { planId }, 30_000);
      this.panel.post({ type: 'promotionStatus', status });
    } catch (error) {
      this.postError(error);
    }
  }

  /**
   * Export the review history (and the durable promotion ledger) as JSON. The
   * file is chosen by the user; SequelFlow never writes to a path implicitly.
   */
  async exportHistoryCommand(): Promise<void> {
    const exported = await this.agent.request('history.export', { limit: 50_000 }, 120_000);
    if (exported.events.length === 0 && exported.promotions.length === 0) {
      void vscode.window.showInformationMessage(
        'SequelFlow: the review history is empty. Nothing has been reviewed on this machine yet.',
      );
      return;
    }
    const stamp = exported.exportedAt.slice(0, 10);
    const defaultUri = vscode.Uri.file(`sequelflow-history-${stamp}.json`);
    this.hooks.onExportDialog?.(defaultUri);
    const target = this.hooks.pickExportPath
      ? await this.hooks.pickExportPath(defaultUri)
      : await vscode.window.showSaveDialog({
          title: 'Export SequelFlow review history',
          saveLabel: 'Export',
          filters: { JSON: ['json'] },
          defaultUri,
        });
    if (!target) return;
    const document = JSON.stringify(
      {
        ...exported,
        note: 'Statements and counts are always recorded. Row values appear only when the history.storeImages setting was enabled.',
      },
      null,
      2,
    );
    await vscode.workspace.fs.writeFile(target, Buffer.from(document, 'utf8'));
    this.setStatus(
      `Exported ${exported.events.length} review event(s) and ${exported.promotions.length} promotion record(s).${
        exported.truncated
          ? ' The export was capped; older events remain in the local journal.'
          : ''
      }`,
    );
  }

  dispose(): void {
    if (this.analysisTimer) clearTimeout(this.analysisTimer);
    this.diagnostics.dispose();
    this.panel.dispose();
  }

  // --- Extension Host test probes -----------------------------------------
  // These read state that a real webview observes. They do not alter behavior.

  testAgentVersion(): string | undefined {
    return this.agentVersion;
  }

  testAgentPid(): number | undefined {
    return this.agent.pid;
  }

  async testAgentHello(): Promise<AgentHello> {
    return this.agent.hello();
  }

  testPanelHtml(): string | undefined {
    return this.panel.testHtml();
  }

  testPanelVisible(): boolean {
    return this.panel.visible;
  }

  testWebviewReceivedCount(): number {
    return this.panel.testReceivedCount();
  }

  testHostMessages(): readonly HostMessage[] {
    return this.panel.testMessages();
  }

  testClearHostMessages(): void {
    this.panel.testClearMessages();
  }

  async testDispatchWebview(message: unknown): Promise<void> {
    await this.panel.testDispatch(message);
  }

  async testAgentRequest<T>(method: string, params: unknown): Promise<T> {
    return this.agent.request<T>(method, params);
  }

  /**
   * Run the real analysis path for a document that the host has shown. Returns
   * the parser error instead of hiding it behind a notification, so the
   * Extension Host suite can distinguish "no diagnostics" from "analysis failed".
   */
  async testAnalyzeDocument(uri: vscode.Uri): Promise<{ codes: string[]; error?: string }> {
    const editor = vscode.window.visibleTextEditors.find(
      (candidate) => candidate.document.uri.toString() === uri.toString(),
    );
    if (!editor) return { codes: [], error: 'The document has no visible editor.' };
    try {
      await this.analyzeDocument(editor);
    } catch (error) {
      return {
        codes: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      codes: vscode.languages.getDiagnostics(uri).map((diagnostic) => String(diagnostic.code)),
    };
  }

  private async handleWebview(raw: unknown): Promise<void> {
    const parsed = webviewMessageSchema.safeParse(raw);
    if (!parsed.success) return;
    const message: WebviewMessage = parsed.data;
    try {
      switch (message.type) {
        case 'ready':
          this.pushState();
          return;
        case 'addConnection':
          await this.addConnection();
          return;
        case 'testConnection':
          await this.testConnection();
          return;
        case 'removeConnection':
          await this.removeConnection();
          return;
        case 'analyzeActive':
          await this.analyzeActive();
          return;
        case 'runActive':
          await this.runActive();
          return;
        case 'cancel':
          await this.cancelActive();
          return;
        case 'selectSource':
          this.setSource(message.profileId);
          return;
        case 'selectTarget':
          this.setTarget(message.profileId);
          return;
        case 'createSandbox': {
          const profile = this.profiles.get(message.profileId);
          if (!profile || profile.purpose !== 'source') {
            throw new Error('Choose a source profile before creating a sandbox.');
          }
          if (message.dataMode === 'selected' && (!message.tables || message.tables.length === 0)) {
            throw new Error('Select at least one table to copy.');
          }
          if (this.sandboxes.has(profile.id)) {
            const replace = await vscode.window.showWarningMessage(
              'Replace the current sandbox?',
              {
                modal: true,
                detail: 'Captured changes in the current sandbox will be lost.',
              },
              'Replace Sandbox',
            );
            if (replace !== 'Replace Sandbox') return;
          }
          if (message.dataMode === 'all' && message.acknowledgeFullData !== true) {
            throw new Error('Copying every row requires explicit confirmation.');
          }
          await this.createSandboxFor(profile, {
            dataMode: message.dataMode,
            tables: message.tables,
            acknowledgeFullData: message.acknowledgeFullData,
          });
          return;
        }
        case 'resetSandbox': {
          const sandbox = this.requireSandbox(message.profileId);
          await this.resetSandbox(sandbox);
          return;
        }
        case 'destroySandbox': {
          const sandbox = this.requireSandbox(message.profileId);
          await this.destroySandbox(sandbox);
          return;
        }
        case 'refreshSandbox': {
          const sandbox = this.requireSandbox(message.profileId);
          await this.refreshSandbox(sandbox);
          return;
        }
        case 'promote':
          await this.promote(
            message.sourceProfileId,
            message.targetProfileId,
            message.executionIds,
          );
          return;
        case 'applyPromotion':
          await this.applyPromotion(message.planId);
          return;
        case 'historyList':
          await this.listHistory(message);
          return;
        case 'exportHistory':
          await this.exportHistoryCommand();
          return;
        case 'promotionStatus':
          await this.checkPromotionStatus(message.planId);
          return;
      }
    } catch (error) {
      this.postError(error);
    }
  }

  private async executeInSandbox(
    profile: ConnectionProfile,
    sandbox: SandboxState,
    sql: string,
    write: boolean,
  ): Promise<void> {
    const config = vscode.workspace.getConfiguration('sequelflow');
    const limits = {
      statementTimeoutMs: config.get<number>('execution.statementTimeoutMs', 30_000),
      maxRows: config.get<number>('execution.maxRows', 1000),
      maxResultBytes: config.get<number>('execution.maxResultBytes', 5 * 1024 * 1024),
    };
    this.setBusy(true, write ? 'Running write in sandbox...' : 'Running query in sandbox...');
    try {
      await this.ensureConnection(profile);
      const timeout = limits.statementTimeoutMs + 20_000;
      const result = await this.runAgentRequest(
        'sandbox.execute',
        {
          sandboxId: sandbox.sandboxId,
          contextId: `editor:${profile.id}`,
          sql,
          explicitRun: write,
          limits,
        },
        timeout,
        'SequelFlow: running in sandbox',
      );
      this.panel.post({ type: 'execution', sandboxId: sandbox.sandboxId, result });
      const summary = result;
      this.setStatus(
        write
          ? `Sandbox write completed: ${summary.changeSummary?.total ?? 0} captured row change(s).`
          : `Sandbox query completed: ${summary.rowCount ?? 0} row(s).`,
      );
    } catch (error) {
      if (error instanceof AgentClientError && error.code === 'WORKER_CANCELLED') {
        this.setStatus('Sandbox operation cancelled.');
      } else {
        this.postError(error);
      }
    } finally {
      this.setBusy(false, this.status);
    }
  }

  private async createSandboxInteractive(
    profile: ConnectionProfile,
  ): Promise<SandboxState | undefined> {
    const mode = await vscode.window.showQuickPick(
      [
        {
          label: 'Schema only',
          description: 'No table rows copied',
          value: 'none' as const,
        },
        {
          label: 'Copy all table data',
          description: 'Every row is copied into the local sandbox',
          value: 'all' as const,
        },
        {
          label: 'Choose tables',
          description: 'Copy rows from selected tables only',
          value: 'selected' as const,
        },
      ],
      {
        title: `SequelFlow: sandbox data for ${profile.name}`,
        placeHolder: 'Choose what to copy into the sandbox',
      },
    );
    if (!mode) return undefined;
    let tables: string[] | undefined;
    let acknowledgeFullData = false;
    if (mode.value === 'all') {
      const consent = await vscode.window.showWarningMessage(
        'Copy every row from the source into the sandbox?',
        {
          modal: true,
          detail:
            'This copies all selected table data to local PGlite storage. Large sources may be slow. Nothing is written back to the source.',
        },
        'Copy All Data',
      );
      if (consent !== 'Copy All Data') return undefined;
      acknowledgeFullData = true;
    } else if (mode.value === 'selected') {
      try {
        await this.ensureConnection(profile);
        const info = await this.agent.request(
          'schema.introspect',
          { connectionId: profile.id },
          60_000,
        );
        const picks = await vscode.window.showQuickPick(
          info.tables.map((table) => ({
            label: `${table.schema}.${table.name}`,
            description: `${table.columns.length} column(s)`,
          })),
          {
            title: 'SequelFlow: tables to copy',
            canPickMany: true,
            placeHolder: 'Select tables whose rows should be copied',
          },
        );
        if (!picks || picks.length === 0) return undefined;
        tables = picks.map((pick) => pick.label);
      } catch (error) {
        this.postError(error);
        return undefined;
      }
    }
    return this.createSandboxFor(profile, {
      dataMode: mode.value,
      tables,
      acknowledgeFullData,
    });
  }

  private async createSandboxFor(
    profile: ConnectionProfile,
    options: {
      dataMode: SnapshotDataMode;
      tables?: readonly string[];
      acknowledgeFullData?: boolean;
    },
  ): Promise<SandboxState | undefined> {
    if (profile.purpose !== 'source') {
      throw new Error('Sandboxes are created from source profiles only.');
    }
    this.setBusy(true, `Capturing ${profile.name}...`);
    try {
      await this.ensureConnection(profile);
      const existing = this.sandboxes.get(profile.id);
      if (existing) {
        await this.agent.request('sandbox.destroy', { sandboxId: existing.sandboxId }, 30_000);
        this.sandboxes.delete(profile.id);
      }
      const sandboxId = `sbx_${randomUUID()}`;
      const config = vscode.workspace.getConfiguration('sequelflow');
      const result = await this.runAgentRequest(
        'sandbox.create',
        {
          sandboxId,
          sourceConnectionId: profile.id,
          options: {
            dataMode: options.dataMode,
            tables: options.tables ? [...options.tables] : undefined,
            acknowledgeFullData: options.acknowledgeFullData,
          },
          limits: {
            statementTimeoutMs: config.get<number>('execution.statementTimeoutMs', 30_000),
            maxRows: config.get<number>('execution.maxRows', 1000),
            maxResultBytes: config.get<number>('execution.maxResultBytes', 5 * 1024 * 1024),
          },
        },
        10 * 60_000,
        'SequelFlow: creating sandbox',
      );
      if (!result || typeof result.sandboxId !== 'string' || !Array.isArray(result.tables)) {
        throw new Error('The agent returned an invalid sandbox description.');
      }
      const state: SandboxState = {
        sandboxId: result.sandboxId,
        sourceProfileId: profile.id,
        fingerprint: result.fingerprint,
        sourceFingerprint: result.source.fingerprint,
        schemaMatchesSource: result.schemaMatchesSource,
        warnings: result.warnings,
        tables: result.tables,
        rowCount: result.snapshot.rowCount,
        dataMode: result.snapshot.dataMode,
        partial: result.snapshot.partial,
        partialReasons: result.snapshot.partialReasons,
        createdAt: result.snapshot.capturedAt,
      };
      this.sandboxes.set(profile.id, state);
      this.lastPlan = undefined;
      this.panel.post({ type: 'schema', tables: state.tables, fingerprint: state.fingerprint });
      this.setStatus(
        state.partial
          ? `Sandbox ready with partial data: ${state.tables.length} table(s), ${state.rowCount} row(s). Limits stopped the copy.`
          : `Sandbox ready: ${state.tables.length} table(s), ${state.rowCount} row(s).`,
      );
      this.pushState();
      return state;
    } catch (error) {
      this.postError(error);
      return undefined;
    } finally {
      this.setBusy(false, this.status);
    }
  }

  private async resetSandbox(sandbox: SandboxState): Promise<void> {
    this.setBusy(true, 'Resetting sandbox...');
    try {
      const result = await this.runAgentRequest(
        'sandbox.reset',
        { sandboxId: sandbox.sandboxId },
        5 * 60_000,
        'SequelFlow: resetting sandbox',
      );
      const updated: SandboxState = {
        ...sandbox,
        fingerprint: result.fingerprint,
        schemaMatchesSource: result.schemaMatchesSource,
        warnings: result.warnings,
        tables: result.tables,
      };
      this.sandboxes.set(sandbox.sourceProfileId, updated);
      this.lastPlan = undefined;
      this.panel.post({ type: 'changesCleared', sandboxId: sandbox.sandboxId });
      this.panel.post({ type: 'schema', tables: updated.tables, fingerprint: updated.fingerprint });
      this.setStatus('Sandbox reset to the captured source snapshot.');
      this.pushState();
    } catch (error) {
      this.postError(error);
    } finally {
      this.setBusy(false, this.status);
    }
  }

  private async destroySandbox(sandbox: SandboxState): Promise<void> {
    this.setBusy(true, 'Destroying sandbox...');
    try {
      await this.agent.request('sandbox.destroy', { sandboxId: sandbox.sandboxId }, 30_000);
      this.sandboxes.delete(sandbox.sourceProfileId);
      this.lastPlan = undefined;
      this.panel.post({ type: 'changesCleared', sandboxId: sandbox.sandboxId });
      this.setStatus('Sandbox destroyed.');
      this.pushState();
    } catch (error) {
      this.postError(error);
    } finally {
      this.setBusy(false, this.status);
    }
  }

  private async refreshSandbox(sandbox: SandboxState): Promise<void> {
    try {
      const result = await this.agent.request(
        'sandbox.refresh',
        { sandboxId: sandbox.sandboxId },
        60_000,
      );
      const matches = result.fingerprint === sandbox.sourceFingerprint;
      const updated: SandboxState = {
        ...sandbox,
        fingerprint: result.fingerprint,
        schemaMatchesSource: matches,
        tables: result.tables,
        warnings: matches
          ? sandbox.warnings
          : [
              ...sandbox.warnings,
              'The sandbox schema no longer matches the source snapshot. Promotion is disabled until it is reset or recreated.',
            ],
      };
      this.sandboxes.set(sandbox.sourceProfileId, updated);
      if (!matches) this.lastPlan = undefined;
      this.panel.post({ type: 'schema', tables: updated.tables, fingerprint: updated.fingerprint });
      this.setStatus(
        matches
          ? `Sandbox schema refreshed: ${updated.tables.length} table(s).`
          : 'Sandbox schema differs from the source snapshot; promotion is blocked.',
      );
      this.pushState();
    } catch (error) {
      this.postError(error);
    }
  }

  private async promote(
    sourceProfileId: string,
    targetProfileId: string,
    executionIds: readonly string[],
  ): Promise<void> {
    const sandbox = this.requireSandbox(sourceProfileId);
    const target = this.profiles.get(targetProfileId);
    if (!target || target.purpose !== 'target') {
      throw new Error('Choose a target profile for promotion.');
    }
    if (executionIds.length === 0) throw new Error('Select at least one captured execution.');
    this.setBusy(true, 'Building promotion plan...');
    try {
      await this.ensureConnection(target);
      const result = await this.runAgentRequest(
        'promotion.plan',
        {
          sandboxId: sandbox.sandboxId,
          targetConnectionId: target.id,
          executionIds: [...executionIds],
        },
        2 * 60_000,
        'SequelFlow: reviewing promotion',
      );
      const plan = result;
      this.lastPlan = {
        plan,
        executionIds,
        sourceProfileId: sandbox.sourceProfileId,
        targetProfileId: target.id,
      };
      this.panel.post({ type: 'promotionPlan', sandboxId: sandbox.sandboxId, plan });
      this.setStatus(
        plan.eligible
          ? `Promotion review ready: ${plan.summary.total} change(s).`
          : `Promotion blocked: ${plan.blockers.length} blocker(s).`,
      );
    } catch (error) {
      this.postError(error);
    } finally {
      this.setBusy(false, this.status);
    }
  }

  private async applyPromotion(planId: string): Promise<void> {
    const last = this.lastPlan;
    if (!last || last.plan.id !== planId) {
      throw new Error('That promotion plan is no longer open. Generate a fresh review.');
    }
    const sandbox = this.sandboxes.get(last.sourceProfileId);
    if (!sandbox) throw new Error('The sandbox for this plan no longer exists.');
    const target = this.profiles.get(last.targetProfileId);
    if (!target) throw new Error('The target profile for this plan no longer exists.');
    this.setBusy(true, 'Applying reviewed promotion...');
    try {
      await this.ensureConnection(target);
      const result = await this.runAgentRequest(
        'promotion.apply',
        {
          sandboxId: sandbox.sandboxId,
          targetConnectionId: target.id,
          planId,
        },
        2 * 60_000,
        'SequelFlow: applying promotion',
      );
      this.lastPlan = undefined;
      this.panel.post({
        type: 'promotionApplied',
        planId,
        executionIds: last.executionIds,
        applied: result.applied,
        durationMs: result.durationMs,
        warnings: result.warnings,
      });
      this.setStatus(
        `Promoted ${result.applied.total} change(s) to ${target.name} in ${result.durationMs} ms.`,
      );
      void vscode.window.showInformationMessage(
        `SequelFlow promoted ${result.applied.total} reviewed change(s) to ${target.name}.`,
      );
      // Show the ledger's authoritative status without any replay path.
      void this.checkPromotionStatus(planId);
    } catch (error) {
      this.postError(error);
    } finally {
      this.setBusy(false, this.status);
    }
  }

  private async cancelActive(): Promise<void> {
    if (!this.activeRequestId) return;
    const cancelled = await this.agent.cancel(this.activeRequestId);
    this.setStatus(cancelled ? 'Cancelling sandbox operation...' : 'Nothing to cancel.');
  }

  private async runAgentRequest<M extends MethodName>(
    method: M,
    params: MethodParams<M>,
    timeoutMs: number,
    title: string,
  ): Promise<MethodResult<M>> {
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title,
        cancellable: true,
      },
      async (_progress, token) => {
        const { id, promise } = this.agent.send<M>(method, params, timeoutMs);
        this.activeRequestId = id;
        const subscription = token.onCancellationRequested(() => {
          void this.agent.cancel(id);
        });
        try {
          return await promise;
        } finally {
          subscription.dispose();
          if (this.activeRequestId === id) this.activeRequestId = undefined;
        }
      },
    );
  }

  private async ensureConnection(profile: ConnectionProfile): Promise<void> {
    if (this.openedConnections.has(profile.id)) return;
    const password = await this.getPassword(profile);
    if (password === undefined) {
      throw new Error('A database password is required for this profile.');
    }
    try {
      await this.agent.request(
        'connection.open',
        {
          connectionId: profile.id,
          purpose: profile.purpose,
          config: profile.config,
          password,
        },
        30_000,
      );
      this.openedConnections.add(profile.id);
    } catch (error) {
      if (error instanceof AgentClientError && error.code === 'CONNECTION_EXISTS') {
        this.openedConnections.add(profile.id);
        return;
      }
      throw error;
    }
  }

  private async getPassword(profile: ConnectionProfile): Promise<string | undefined> {
    const stored = await this.profiles.password(profile.id);
    if (stored !== undefined) return stored;
    const entered = await vscode.window.showInputBox({
      title: `SequelFlow: password for ${profile.name}`,
      password: true,
      ignoreFocusOut: true,
      prompt: 'The stored secret is missing. Enter the password to reconnect.',
    });
    if (entered === undefined) return undefined;
    await this.profiles.setPassword(profile.id, entered);
    return entered;
  }

  private async chooseSourceProfile(): Promise<ConnectionProfile | undefined> {
    const sources = this.profiles.list().filter((profile) => profile.purpose === 'source');
    const current = sources.find((profile) => profile.id === this.selectedSourceId);
    if (current) return current;
    if (sources.length === 0) {
      void vscode.window.showInformationMessage('Add a source connection profile first.');
      return undefined;
    }
    if (sources.length === 1) {
      this.setSource(sources[0]?.id ?? null);
      return sources[0];
    }
    const picked = await vscode.window.showQuickPick(
      sources.map((profile) => ({
        label: profile.name,
        description: `${profile.config.database}@${profile.config.host}`,
        profile,
      })),
      { title: 'SequelFlow: choose a source profile' },
    );
    if (!picked) return undefined;
    this.setSource(picked.profile.id);
    return picked.profile;
  }

  private async chooseSandbox(): Promise<SandboxState | undefined> {
    if (this.sandboxes.size === 0) {
      void vscode.window.showInformationMessage('Create a sandbox first.');
      return undefined;
    }
    const profile = await this.chooseSourceProfile();
    if (!profile) return undefined;
    const sandbox = this.sandboxes.get(profile.id);
    if (!sandbox) {
      void vscode.window.showInformationMessage('That source profile has no sandbox yet.');
      return undefined;
    }
    return sandbox;
  }

  private async chooseProfile(
    title: string,
    purpose: 'source' | 'target' | undefined,
  ): Promise<ConnectionProfile | undefined> {
    const profiles = this.profiles
      .list()
      .filter((profile) => !purpose || profile.purpose === purpose);
    if (profiles.length === 0) {
      void vscode.window.showInformationMessage('Add a connection profile first.');
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      profiles.map((profile) => ({
        label: profile.name,
        description: `${profile.purpose} · ${profile.config.database}@${profile.config.host}`,
        profile,
      })),
      { title },
    );
    return picked?.profile;
  }

  private requireSandbox(sourceProfileId: string): SandboxState {
    const sandbox = this.sandboxes.get(sourceProfileId);
    if (!sandbox) throw new Error('That source profile has no sandbox. Create one first.');
    return sandbox;
  }

  private setSource(profileId: string | null): void {
    if (profileId === null) {
      this.selectedSourceId = undefined;
    } else {
      const profile = this.profiles.get(profileId);
      if (!profile || profile.purpose !== 'source') {
        throw new Error('Select a source profile.');
      }
      this.selectedSourceId = profileId;
    }
    void this.persistSelection();
    this.pushState();
  }

  private setTarget(profileId: string | null): void {
    if (profileId === null) {
      this.selectedTargetId = undefined;
    } else {
      const profile = this.profiles.get(profileId);
      if (!profile || profile.purpose !== 'target') {
        throw new Error('Select a target profile.');
      }
      this.selectedTargetId = profileId;
    }
    void this.persistSelection();
    this.pushState();
  }

  private reconcileSelections(): void {
    const profiles = this.profiles.list();
    if (!profiles.some((p) => p.id === this.selectedSourceId && p.purpose === 'source')) {
      this.selectedSourceId = profiles.find((p) => p.purpose === 'source')?.id;
    }
    if (!profiles.some((p) => p.id === this.selectedTargetId && p.purpose === 'target')) {
      this.selectedTargetId = profiles.find((p) => p.purpose === 'target')?.id;
    }
  }

  private async persistSelection(): Promise<void> {
    await this.context.workspaceState.update('sequelflow.selectedSource', this.selectedSourceId);
    await this.context.workspaceState.update('sequelflow.selectedTarget', this.selectedTargetId);
  }

  private pushState(): void {
    const sandbox = this.selectedSourceId ? this.sandboxes.get(this.selectedSourceId) : undefined;
    this.panel.post({
      type: 'state',
      profiles: this.publicProfiles(),
      sourceProfileId: this.selectedSourceId ?? null,
      targetProfileId: this.selectedTargetId ?? null,
      sandbox: sandbox ? summarizeSandbox(sandbox) : null,
      busy: this.busy,
      status: this.status,
      agentVersion: this.agentVersion,
    });
  }

  private publicProfiles(): PublicProfile[] {
    return this.profiles.list().map((profile) => ({
      id: profile.id,
      name: profile.name,
      purpose: profile.purpose,
      host: profile.config.host,
      port: profile.config.port,
      database: profile.config.database,
      user: profile.config.user,
      sslMode: profile.config.sslMode,
    }));
  }

  private applyDiagnostics(document: vscode.TextDocument, analysis: SqlAnalysis): void {
    const diagnostics: vscode.Diagnostic[] = [];
    if (analysis.issue) {
      const diagnostic = new vscode.Diagnostic(
        toRange(analysis.issue.range),
        `SequelFlow: ${analysis.issue.message}`,
        vscode.DiagnosticSeverity.Error,
      );
      diagnostic.code = analysis.issue.code;
      diagnostics.push(diagnostic);
    }
    for (const statement of analysis.statements) {
      if (statement.policy.sandboxBlockers.length > 0) {
        const blocker = statement.policy.sandboxBlockers[0];
        const diagnostic = new vscode.Diagnostic(
          toRange(statement.range),
          `SequelFlow: ${statement.policy.sandboxBlockers
            .map((reason) => reason.message)
            .join(' ')}`,
          vscode.DiagnosticSeverity.Error,
        );
        // The policy reason code is stable and lets a user filter the Problems
        // panel by cause instead of matching prose.
        if (blocker) diagnostic.code = blocker.code;
        diagnostics.push(diagnostic);
      } else if (statement.policy.promotionBlockers.length > 0) {
        const blocker = statement.policy.promotionBlockers[0];
        const diagnostic = new vscode.Diagnostic(
          toRange(statement.range),
          `SequelFlow sandbox-only: ${statement.policy.promotionBlockers
            .map((reason) => reason.message)
            .join(' ')}`,
          vscode.DiagnosticSeverity.Warning,
        );
        if (blocker) diagnostic.code = blocker.code;
        diagnostics.push(diagnostic);
      } else {
        // A statement can be allowed in the sandbox yet still need a visible
        // warning, for example an unbounded DELETE. Silence would let a
        // destructive statement look as safe as a SELECT.
        const reason = statement.policy.reasons.find(
          (candidate) => candidate.severity === 'warning' || candidate.severity === 'error',
        );
        if (reason) {
          const diagnostic = new vscode.Diagnostic(
            toRange(statement.range),
            `SequelFlow: ${reason.message}`,
            vscode.DiagnosticSeverity.Warning,
          );
          diagnostic.code = reason.code;
          diagnostics.push(diagnostic);
        }
      }
    }
    this.diagnostics.set(document.uri, diagnostics);
  }

  private setBusy(busy: boolean, status: string): void {
    this.busy = busy;
    this.status = status;
    this.panel.post({ type: 'busy', busy });
    this.panel.post({ type: 'status', message: status });
    if (!busy) this.pushState();
  }

  private setStatus(status: string): void {
    this.status = status;
    this.panel.post({ type: 'status', message: status });
  }

  private postError(error: unknown): void {
    const code = error instanceof AgentClientError ? error.code : undefined;
    const message =
      error instanceof Error ? error.message.slice(0, 4_000) : 'The SequelFlow operation failed.';
    this.panel.post({ type: 'error', code, message });
    void vscode.window.showErrorMessage(`SequelFlow: ${message}`);
  }
}

function summarizeAnalysis(analysis: SqlAnalysis): AnalysisSummary {
  return {
    sqlLength: analysis.statements.reduce((sum, statement) => sum + statement.text.length, 0),
    documentRisk: analysis.documentRisk,
    eligible: analysis.execution.eligible,
    reason: analysis.execution.reason,
    statements: analysis.statements.map((statement) => ({
      index: statement.index,
      nodeType: statement.nodeType,
      text: statement.text.length > 500 ? `${statement.text.slice(0, 500)}...` : statement.text,
      category: statement.policy.category,
      risk: statement.policy.risk,
      allowedInSandbox: statement.policy.allowedInSandbox,
      allowedForPromotion: statement.policy.allowedForPromotion,
      reasons: statement.policy.reasons,
    })),
  };
}

function summarizeSandbox(sandbox: SandboxState): SandboxSummary {
  return {
    sandboxId: sandbox.sandboxId,
    sourceProfileId: sandbox.sourceProfileId,
    fingerprint: sandbox.fingerprint,
    sourceFingerprint: sandbox.sourceFingerprint,
    schemaMatchesSource: sandbox.schemaMatchesSource,
    warnings: sandbox.warnings,
    tableCount: sandbox.tables.length,
    tables: sandbox.tables.map((table) => ({
      schema: table.schema,
      name: table.name,
      primaryKey: table.primaryKey,
      columnCount: table.columns.length,
      promotable:
        table.primaryKey.length > 0 &&
        table.userTriggerCount === 0 &&
        table.userRuleCount === 0 &&
        !table.rowSecurityEnabled,
    })),
    rowCount: sandbox.rowCount,
    dataMode: sandbox.dataMode,
    partial: sandbox.partial,
    partialReasons: sandbox.partialReasons,
    createdAt: sandbox.createdAt,
  };
}

function toRange(range: {
  start: { line: number; character: number };
  end: { line: number; character: number };
}): vscode.Range {
  return new vscode.Range(
    range.start.line,
    range.start.character,
    range.end.line,
    range.end.character,
  );
}

async function prompt(
  title: string,
  value: string,
  validate: (value: string) => string | undefined,
): Promise<string | undefined> {
  return vscode.window.showInputBox({
    title: `SequelFlow: ${title}`,
    value,
    ignoreFocusOut: true,
    validateInput: validate,
  });
}
