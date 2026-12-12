import * as vscode from 'vscode';
import path from 'node:path';
import { AgentClient } from './agent-client';
import { ProfileStore } from './profile-store';
import { SequelFlowController } from './controller';

let controller: SequelFlowController | undefined;
let agent: AgentClient | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const profileStore = new ProfileStore(context);
  const agentPath = path.join(context.extensionPath, 'dist', 'agent.js');
  const config = vscode.workspace.getConfiguration('sequelflow');
  agent = new AgentClient({
    agentPath,
    ledgerPath: path.join(context.globalStorageUri.fsPath, 'promotion-ledger.jsonl'),
    historyPath: path.join(context.globalStorageUri.fsPath, 'review-history.jsonl'),
    historyRetentionDays: config.get<number>('history.retentionDays', 90),
    historyStoreImages: config.get<boolean>('history.storeImages', false),
    onExit: (message) => controller?.handleAgentExit(message),
  });
  controller = new SequelFlowController(context, agent, profileStore);

  const register = (command: string, handler: () => unknown): void => {
    context.subscriptions.push(
      vscode.commands.registerCommand(command, () => {
        void Promise.resolve(handler()).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          void vscode.window.showErrorMessage(`SequelFlow: ${message}`);
        });
      }),
    );
  };

  register('sequelflow.openWorkbench', () => controller?.openWorkbench());
  register('sequelflow.runInSandbox', () => controller?.runActive());
  register('sequelflow.analyzeDocument', () => controller?.analyzeActive());
  register('sequelflow.addConnection', () => controller?.addConnection());
  register('sequelflow.testConnection', () => controller?.testConnection());
  register('sequelflow.removeConnection', () => controller?.removeConnection());
  register('sequelflow.createSandbox', () => controller?.createSandboxCommand());
  register('sequelflow.resetSandbox', () => controller?.resetSandboxCommand());
  register('sequelflow.destroySandbox', () => controller?.destroySandboxCommand());
  register('sequelflow.refreshSchema', () => controller?.refreshSchemaCommand());
  register('sequelflow.promoteChanges', () => controller?.promoteCommand());
  register('sequelflow.exportHistory', () => controller?.exportHistoryCommand());

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      controller?.scheduleAnalysis(event.document);
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor?.document.languageId === 'sql') {
        void controller?.analyzeDocument(editor);
      }
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      controller?.clearDiagnostics(document.uri);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        !event.affectsConfiguration('sequelflow.history.retentionDays') &&
        !event.affectsConfiguration('sequelflow.history.storeImages')
      ) {
        return;
      }
      // The agent reads these once, at process start, so a running agent keeps
      // the old policy. Say so instead of silently ignoring the change.
      void vscode.window.showInformationMessage(
        'SequelFlow: history settings take effect when the agent restarts (a window reload, or after the agent exits).',
      );
    }),
    { dispose: () => controller?.dispose() },
  );

  void controller.initialize();
}

export async function deactivate(): Promise<void> {
  controller?.dispose();
  controller = undefined;
  await agent?.dispose();
  agent = undefined;
}
