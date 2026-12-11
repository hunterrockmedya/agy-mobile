import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { toHttpUrl, type PushPrivacyMode, type WorkspaceFileItem } from '@agy-mobile/shared';
import { BridgeService } from './bridge_service';
import { SidebarProvider } from './sidebar_provider';

const SENSITIVE_FILE_RE =
  /^(\.env($|\.)|id_rsa|id_ed25519|id_ecdsa|credentials\.json|secrets\.|\.npmrc$|\.netrc$)/i;
const SENSITIVE_EXT_RE = /\.(pem|key|p12|pfx|jks)$/i;

function isSensitiveFileName(fsPath: string): boolean {
  const base = path.basename(fsPath);
  return SENSITIVE_FILE_RE.test(base) || SENSITIVE_EXT_RE.test(base);
}

let bridgeService: BridgeService | null = null;
let statusBarItem: vscode.StatusBarItem | null = null;

function applyConfigToBridge(bridge: BridgeService): void {
  const config = vscode.workspace.getConfiguration('agyMobile');
  const rawServerUrl = config.get<string>('serverUrl', 'https://agymobile.cv').trim();
  bridge.serverUrl = rawServerUrl ? toHttpUrl(rawServerUrl) : 'https://agymobile.cv';
  bridge.accessToken = config.get<string>('accessToken', '').trim();
  const customName = config.get<string>('deviceName', '').trim();
  bridge.deviceName = customName || os.hostname();
  bridge.idleTimeoutMinutes = config.get<number>('idleTimeoutMinutes', 0);
  bridge.ideInactivitySleepHours = config.get<number>('ideInactivitySleepHours', 0);
  bridge.pushPrivacyMode = config.get<PushPrivacyMode>('pushPrivacyMode', 'private');
}

function updateStatusBar(): void {
  if (!statusBarItem || !bridgeService) return;
  const status = bridgeService.getStatus();
  const code = bridgeService.roomCode;
  if (status === 'paired') {
    statusBarItem.text = '$(device-mobile) AGY: Paired';
    statusBarItem.tooltip = `AGY Mobile (E2EE): Paired on room ${code}`;
    statusBarItem.show();
  } else if (status === 'online') {
    statusBarItem.text = `$(device-mobile) AGY: ${code}`;
    statusBarItem.tooltip = `AGY Mobile (E2EE): Ready (PIN: ${bridgeService.roomPin}). Click for options.`;
    statusBarItem.show();
  } else if (status === 'connecting') {
    statusBarItem.text = '$(sync~spin) AGY: Connecting...';
    statusBarItem.tooltip = `AGY Mobile: Connecting to ${bridgeService.serverUrl}`;
    statusBarItem.show();
  } else if (status === 'sleeping') {
    statusBarItem.text = '$(moon) AGY: Sleeping';
    statusBarItem.tooltip = 'AGY Mobile: Sleeping due to IDE inactivity. Click or edit a file to wake.';
    statusBarItem.show();
  } else {
    statusBarItem.text = '$(circle-slash) AGY: Offline';
    statusBarItem.tooltip = bridgeService.getLastError() || 'AGY Mobile: Disconnected. Click to connect.';
    statusBarItem.show();
  }
}

export function activate(context: vscode.ExtensionContext): void {
  bridgeService = new BridgeService();
  bridgeService.setEcdhApprovalHandler(({ label }) => {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (allow: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(allow);
      };
      const timer = setTimeout(() => done(false), 45000);
      void vscode.window
        .showWarningMessage(
          `AGY Mobile: Allow PIN-only connection from "${label}"?`,
          'Allow',
          'Deny'
        )
        .then(
          (choice) => done(choice === 'Allow'),
          () => done(false)
        );
    });
  });
  applyConfigToBridge(bridgeService);

  bridgeService.hubClient.setWorkspaceProvider(
    () =>
      (vscode.workspace.workspaceFolders || []).map((f) => ({
        name: f.name,
        uri: f.uri.toString(),
      })),
    async (query: string, limit: number): Promise<WorkspaceFileItem[]> => {
      const exclude = '**/{node_modules,.git,dist,build,.next,out,__pycache__,.venv}/**';
      const uris = await vscode.workspace.findFiles('**/*', exclude, 1500);
      const q = query.trim().toLowerCase();
      const items: WorkspaceFileItem[] = [];
      for (const uri of uris) {
        if (isSensitiveFileName(uri.fsPath)) continue;
        const rel = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
        if (q && !rel.toLowerCase().includes(q)) continue;
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        items.push({
          relativePath: rel,
          fullPath: uri.fsPath,
          workspaceName: folder?.name,
        });
      }
      if (q) {
        items.sort((a, b) => {
          const aBase = path.basename(a.relativePath).toLowerCase();
          const bBase = path.basename(b.relativePath).toLowerCase();
          const aMatch = aBase.startsWith(q) ? 0 : aBase.includes(q) ? 1 : 2;
          const bMatch = bBase.startsWith(q) ? 0 : bBase.includes(q) ? 1 : 2;
          if (aMatch !== bMatch) return aMatch - bMatch;
          return a.relativePath.length - b.relativePath.length;
        });
      } else {
        items.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
      }
      return items.slice(0, Math.max(1, Math.min(100, limit || 40)));
    }
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument(() => bridgeService?.notifyIdeActivity()),
    vscode.window.onDidChangeActiveTextEditor(() => bridgeService?.notifyIdeActivity()),
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) bridgeService?.notifyIdeActivity();
    })
  );

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  statusBarItem.command = 'agyMobile.showCredentials';
  updateStatusBar();
  context.subscriptions.push(statusBarItem);

  const sidebarProvider = new SidebarProvider(context.extensionUri, bridgeService);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SidebarProvider.viewType, sidebarProvider)
  );

  bridgeService.onStatusChange(() => {
    updateStatusBar();
  });

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!bridgeService || !e.affectsConfiguration('agyMobile')) return;
      const prevServer = bridgeService.serverUrl;
      const prevToken = bridgeService.accessToken;
      applyConfigToBridge(bridgeService);
      if (
        (prevServer !== bridgeService.serverUrl || prevToken !== bridgeService.accessToken) &&
        bridgeService.getStatus() !== 'disconnected'
      ) {
        bridgeService.stop();
        bridgeService.start();
      } else {
        void sidebarProvider.updateWebview();
      }
    })
  );

  const autoStart = vscode.workspace.getConfiguration('agyMobile').get<boolean>('autoStart', true);
  if (autoStart) {
    bridgeService.start();
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('agyMobile.start', () => {
      bridgeService?.start();
      vscode.window.showInformationMessage(`AGY Mobile bridge started: ${bridgeService?.roomCode}`);
    }),
    vscode.commands.registerCommand('agyMobile.stop', () => {
      bridgeService?.stop();
      vscode.window.showInformationMessage('AGY Mobile bridge disconnected.');
    }),
    vscode.commands.registerCommand('agyMobile.restart', () => {
      bridgeService?.stop();
      bridgeService?.start();
      vscode.window.showInformationMessage('AGY Mobile bridge restarted.');
    }),
    vscode.commands.registerCommand('agyMobile.copyRoomCode', async () => {
      if (bridgeService) {
        await vscode.env.clipboard.writeText(bridgeService.roomCode);
        vscode.window.showInformationMessage(`Copied Room Code: ${bridgeService.roomCode}`);
      }
    }),
    vscode.commands.registerCommand('agyMobile.copyPairingLink', async () => {
      if (bridgeService) {
        await vscode.env.clipboard.writeText(bridgeService.getPairingUrl());
        vscode.window.showInformationMessage('Copied E2EE Pairing Link to clipboard.');
      }
    }),
    vscode.commands.registerCommand('agyMobile.openWebApp', () => {
      if (!bridgeService) return;
      vscode.env.openExternal(vscode.Uri.parse(bridgeService.getPairingUrl()));
    }),
    vscode.commands.registerCommand('agyMobile.regenerateCredentials', async () => {
      if (!bridgeService) return;
      bridgeService.regenerateCredentials();
      vscode.window.showInformationMessage(`Generated new AGY Mobile room: ${bridgeService.roomCode}`);
    }),
    vscode.commands.registerCommand('agyMobile.diagnostics', async () => {
      if (!bridgeService) return;
      const diagnostics = await bridgeService.getHubDiagnostics();
      const unsupported = diagnostics.unsupportedMethods || [];
      const missingRequired = diagnostics.missingRequiredMethods || [];
      const rpcState =
        diagnostics.compatible === null
          ? 'no hub answered'
          : diagnostics.compatible
            ? `compatible${unsupported.length ? `, ${unsupported.length} optional RPC unavailable` : ''}`
            : `INCOMPATIBLE: missing ${missingRequired.join(', ')}`;
      const summary = `AGY Mobile [${bridgeService.getStatus()}] | Server: ${bridgeService.serverUrl} | Hub: ${diagnostics.activeHubPort ?? 'none'} | LS: ${diagnostics.activeLanguageServerVersion ?? 'unknown'} | ${rpcState} | Windows: ${diagnostics.liveHubCount}`;
      const choice = await vscode.window.showInformationMessage(summary, 'Copy Full Report');
      if (choice === 'Copy Full Report') {
        await vscode.env.clipboard.writeText(JSON.stringify(diagnostics, null, 2));
        vscode.window.showInformationMessage('Connection diagnostics copied to clipboard.');
      }
    }),
    vscode.commands.registerCommand('agyMobile.showCredentials', async () => {
      if (!bridgeService) return;
      const status = bridgeService.getStatus();
      const isConnected = status === 'paired' || status === 'online' || status === 'connecting';
      const toggleLabel = isConnected ? 'Disconnect Bridge' : 'Connect Bridge';
      const choice = await vscode.window.showInformationMessage(
        `AGY Mobile [${status.toUpperCase()}]: Room ${bridgeService.roomCode} | PIN ${bridgeService.roomPin}`,
        'Open Pairing Sidebar',
        toggleLabel,
        'Copy Pairing Link',
        'Open Mobile Web App',
        'Run Diagnostics'
      );
      if (choice === 'Open Pairing Sidebar') {
        await vscode.commands.executeCommand('agyMobile.sidebar.focus');
      } else if (choice === 'Connect Bridge') {
        bridgeService.start();
      } else if (choice === 'Disconnect Bridge') {
        bridgeService.stop();
      } else if (choice === 'Copy Pairing Link') {
        await vscode.env.clipboard.writeText(bridgeService.getPairingUrl());
        vscode.window.showInformationMessage('Copied E2EE Pairing Link to clipboard.');
      } else if (choice === 'Open Mobile Web App') {
        vscode.env.openExternal(vscode.Uri.parse(bridgeService.getPairingUrl()));
      } else if (choice === 'Run Diagnostics') {
        await vscode.commands.executeCommand('agyMobile.diagnostics');
      }
    })
  );
}

export function deactivate(): void {
  bridgeService?.stop();
}
