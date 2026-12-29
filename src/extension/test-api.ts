import * as vscode from 'vscode';
import type { SequelFlowController, ControllerHooks } from './controller';
import type { AgentClient } from './agent-client';
import type { HostMessage } from '../protocol/webview';

/**
 * The object `activate()` returns when `SEQUELFLOW_E2E=1`.
 *
 * It exists so the `@vscode/test-electron` suite can observe the real
 * Extension Host's panel HTML, host-to-webview messages and agent process. It
 * is never created in a normal activation. Every method either reads state or
 * drives the same path a real webview drives; it deliberately offers no way to
 * write history or the ledger, and the webview still cannot choose an export
 * path.
 */
export interface SequelFlowTestApi {
  readonly testApi: true;
  agentVersion(): string | undefined;
  agentPid(): number | undefined;
  hello(): Promise<{ agentVersion: string; provider?: string }>;
  killAgent(): boolean;
  panelHtml(): string | undefined;
  panelVisible(): boolean;
  webviewReceivedMessages(): number;
  hostMessages(): readonly HostMessage[];
  clearHostMessages(): void;
  dispatchWebview(message: unknown): Promise<void>;
  request<T = unknown>(method: string, params: unknown): Promise<T>;
  analyzeDocument(uri: string): Promise<{ codes: string[]; error?: string }>;
  storagePath(): string;
  ledgerPath(): string;
  historyPath(): string;
  setExportPath(path: string | null): void;
  exportDialogDefaults(): readonly string[];
  dispose(): Promise<void>;
}

/** Mutable test-only state shared by the controller hooks and the test API. */
export interface TestState {
  exportPath: string | null | undefined;
  readonly dialogDefaults: string[];
}

export function createTestState(): TestState {
  return { exportPath: undefined, dialogDefaults: [] };
}

/** Controller seams used only while `SEQUELFLOW_E2E=1`. */
export function testHooksFor(state: TestState): ControllerHooks {
  return {
    captureWebview: true,
    onExportDialog: (defaultUri) => {
      state.dialogDefaults.push(defaultUri.fsPath);
    },
    pickExportPath: async () => {
      // No chosen destination behaves exactly like a user who cancelled.
      if (state.exportPath === undefined || state.exportPath === null) return undefined;
      return vscode.Uri.file(state.exportPath);
    },
  };
}

export interface TestApiOptions {
  readonly state: TestState;
  readonly controller: SequelFlowController;
  readonly agent: AgentClient;
  readonly storagePath: string;
  readonly ledgerPath: string;
  readonly historyPath: string;
  readonly shutdown: () => Promise<void>;
}

export function createTestApi(options: TestApiOptions): SequelFlowTestApi {
  let disposed = false;
  return {
    testApi: true,
    agentVersion: () => options.controller.testAgentVersion(),
    agentPid: () => options.controller.testAgentPid(),
    hello: async () => {
      const hello = await options.controller.testAgentHello();
      const descriptor = hello.features?.provider;
      return {
        agentVersion: hello.agentVersion,
        ...(descriptor ? { provider: descriptor.kind } : {}),
      };
    },
    killAgent: () => {
      const pid = options.controller.testAgentPid();
      if (pid === undefined) return false;
      try {
        process.kill(pid, 'SIGKILL');
        return true;
      } catch {
        return false;
      }
    },
    panelHtml: () => options.controller.testPanelHtml(),
    panelVisible: () => options.controller.testPanelVisible(),
    webviewReceivedMessages: () => options.controller.testWebviewReceivedCount(),
    hostMessages: () => options.controller.testHostMessages(),
    clearHostMessages: () => options.controller.testClearHostMessages(),
    dispatchWebview: (message) => options.controller.testDispatchWebview(message),
    request: <T>(method: string, params: unknown) =>
      options.controller.testAgentRequest<T>(method, params),
    analyzeDocument: (uri) => options.controller.testAnalyzeDocument(vscode.Uri.parse(uri)),
    storagePath: () => options.storagePath,
    ledgerPath: () => options.ledgerPath,
    historyPath: () => options.historyPath,
    setExportPath: (path) => {
      options.state.exportPath = path;
    },
    exportDialogDefaults: () => options.state.dialogDefaults,
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      await options.shutdown();
    },
  };
}
