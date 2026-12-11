import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import * as QRCode from 'qrcode';
import { toHttpUrl, type ConnectedMobileClient, type PushPrivacyMode } from '@agy-mobile/shared';
import type { BridgeService } from './bridge_service';

export class SidebarProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'agyMobile.sidebar';
  private view?: vscode.WebviewView;
  private cachedQrDataUrl = '';
  private cachedQrKey = '';

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly bridgeService: BridgeService
  ) {
    this.bridgeService.onStatusChange(() => {
      void this.updateWebview();
    });
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.onDidReceiveMessage(async (data) => {
      const config = vscode.workspace.getConfiguration('agyMobile');
      switch (data.type) {
        case 'copy':
          await vscode.env.clipboard.writeText(String(data.value || ''));
          vscode.window.showInformationMessage(`Copied to clipboard.`);
          break;
        case 'copyPairingLink':
          await vscode.env.clipboard.writeText(this.bridgeService.getPairingUrl());
          vscode.window.showInformationMessage('Copied E2EE pairing link to clipboard.');
          break;
        case 'openApp':
          vscode.env.openExternal(vscode.Uri.parse(this.bridgeService.getPairingUrl()));
          break;
        case 'start':
          this.bridgeService.start();
          break;
        case 'stop':
          this.bridgeService.stop();
          break;
        case 'restart':
          this.bridgeService.stop();
          this.bridgeService.start();
          break;
        case 'regenerate': {
          const confirm = await vscode.window.showWarningMessage(
            'Rotating Room Code, PIN, and E2EE key will require re-pairing mobile devices. Continue?',
            { modal: true },
            'Rotate Credentials'
          );
          if (confirm === 'Rotate Credentials') {
            this.bridgeService.regenerateCredentials();
            vscode.window.showInformationMessage('New Room Code, PIN, and E2EE key generated.');
          }
          break;
        }
        case 'diagnostics':
          await vscode.commands.executeCommand('agyMobile.diagnostics');
          break;
        case 'kickClient':
          if (typeof data.cid === 'string' && data.cid.trim()) {
            this.bridgeService.kickClient(data.cid.trim());
          }
          break;
        case 'saveServerConfig':
          if (typeof data.serverUrl === 'string' && data.serverUrl.trim()) {
            const cleanUrl = toHttpUrl(data.serverUrl.trim());
            await config.update('serverUrl', cleanUrl, vscode.ConfigurationTarget.Global);
            await config.update('accessToken', String(data.accessToken || '').trim(), vscode.ConfigurationTarget.Global);
            this.bridgeService.serverUrl = cleanUrl;
            this.bridgeService.accessToken = String(data.accessToken || '').trim();
            this.bridgeService.stop();
            this.bridgeService.start();
            vscode.window.showInformationMessage(`AGY Mobile server updated to ${cleanUrl}`);
          }
          break;
        case 'updateSetting':
          if (data.key && data.value !== undefined) {
            await config.update(data.key, data.value, vscode.ConfigurationTarget.Global);
          }
          break;
      }
    });

    void this.updateWebview();
  }

  async updateWebview(): Promise<void> {
    if (!this.view) return;

    const status = this.bridgeService.getStatus();
    const roomCode = this.bridgeService.roomCode;
    const roomPin = this.bridgeService.roomPin;
    const serverUrl = this.bridgeService.serverUrl;
    const accessToken = this.bridgeService.accessToken;
    const lastError = this.bridgeService.getLastError();
    const fingerprint = await this.bridgeService.getKeyFingerprint();

    let statusText = 'Offline';
    let statusColor = '#EF4444';
    if (status === 'connecting') {
      statusText = 'Connecting...';
      statusColor = '#F59E0B';
    } else if (status === 'online') {
      statusText = 'Ready';
      statusColor = '#10B981';
    } else if (status === 'paired') {
      statusText = 'Paired';
      statusColor = '#3B82F6';
    } else if (status === 'sleeping') {
      statusText = 'Sleeping';
      statusColor = '#8B5CF6';
    }

    const pairingUrl = this.bridgeService.getPairingUrl();
    const qrKey = pairingUrl;
    let qrDataUrl = this.cachedQrKey === qrKey ? this.cachedQrDataUrl : '';

    const config = vscode.workspace.getConfiguration('agyMobile');
    const settings = {
      autoStart: config.get<boolean>('autoStart', true),
      idleTimeout: config.get<number>('idleTimeoutMinutes', 0),
      sleepHours: config.get<number>('ideInactivitySleepHours', 0),
      pushPrivacyMode: config.get<PushPrivacyMode>('pushPrivacyMode', 'private'),
    };
    const connected = this.bridgeService.getConnectedClients();

    const render = (qr: string) => {
      if (!this.view) return;
      this.view.webview.html = this.getHtml({
        status,
        statusText,
        statusColor,
        roomCode,
        roomPin,
        fingerprint,
        serverUrl,
        accessToken,
        lastError,
        qrDataUrl: qr,
        settings,
        connected,
      });
    };

    render(qrDataUrl);
    if (qrDataUrl) return;

    try {
      qrDataUrl = await QRCode.toDataURL(pairingUrl, {
        margin: 1,
        width: 184,
        color: { dark: '#FFFFFF', light: '#00000000' },
      });
      this.cachedQrKey = qrKey;
      this.cachedQrDataUrl = qrDataUrl;
      render(qrDataUrl);
    } catch {}
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  private getHtml(opts: {
    status: string;
    statusText: string;
    statusColor: string;
    roomCode: string;
    roomPin: string;
    fingerprint: string;
    serverUrl: string;
    accessToken: string;
    lastError: string;
    qrDataUrl: string;
    settings: {
      autoStart: boolean;
      idleTimeout: number;
      sleepHours: number;
      pushPrivacyMode: PushPrivacyMode;
    };
    connected: {
      count: number;
      clients: ConnectedMobileClient[];
    };
  }): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const e = this.escapeHtml;
    const isOff = opts.status === 'disconnected' || opts.status === 'sleeping';

    const formatTime = (iso: string) => {
      try {
        return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      } catch {
        return '';
      }
    };

    const deviceRows: string[] = opts.connected.clients.map((c) => {
      const isOnline = c.online !== false;
      const time = isOnline ? formatTime(c.connectedAt) : 'Offline';
      const pwaBadge = c.isPwa ? `<span class="pwa-tag">PWA</span>` : '';
      const dotClass = isOnline ? 'dev-dot' : 'dev-dot offline';
      const kickBtn = c.cid
        ? `<button class="kick-btn" data-kick="${e(c.cid)}" title="Revoke &amp; disconnect device" aria-label="Revoke &amp; disconnect device">&times;</button>`
        : '';
      return `<div class="dev-row">
        <span class="dev-left"><span class="${dotClass}"></span><span class="dev-name">${e(c.label)}</span>${pwaBadge}</span>
        <span class="dev-right">${time ? `<span class="muted">${e(time)}</span>` : ''}${kickBtn}</span>
      </div>`;
    });
    const onlineCount = opts.connected.clients.filter((c) => c.online !== false).length;
    for (let i = onlineCount; i < opts.connected.count; i++) {
      deviceRows.push(`<div class="dev-row">
        <span class="dev-left"><span class="dev-dot"></span><span class="dev-name">Mobile Device</span></span>
        <span class="muted">Active</span>
      </div>`);
    }
    const devicesHtml =
      deviceRows.length > 0
        ? deviceRows.join('')
        : `<div class="muted" style="text-align:left;">No mobile devices paired</div>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <style>
    body {
      font-family: var(--vscode-font-family);
      padding: 14px;
      color: var(--vscode-foreground);
      background-color: var(--vscode-sideBar-background);
      margin: 0;
      line-height: 1.4;
      font-size: 12px;
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 12px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    .title {
      font-weight: 700;
      font-size: 12px;
      letter-spacing: 0.6px;
      text-transform: uppercase;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 8px;
      border-radius: 12px;
      font-size: 11px;
      font-weight: 600;
      background: rgba(255,255,255,0.06);
      border: 1px solid var(--vscode-panel-border);
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: ${opts.statusColor};
    }
    .card {
      background: var(--vscode-editor-background);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      padding: 12px;
      margin-bottom: 12px;
    }
    .cred-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin: 5px 0;
    }
    .muted { color: var(--vscode-descriptionForeground); font-size: 11px; }
    .cred-val {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 14px;
      font-weight: 700;
      color: var(--vscode-textLink-foreground);
      cursor: pointer;
      background: none;
      border: none;
      padding: 0;
    }
    .e2ee-pill {
      display: inline-block;
      margin-top: 6px;
      padding: 2px 8px;
      border-radius: 10px;
      font-size: 10px;
      font-weight: 600;
      background: rgba(16, 185, 129, 0.14);
      color: #34D399;
      border: 1px solid rgba(16, 185, 129, 0.3);
    }
    .qr-wrap {
      display: flex;
      justify-content: center;
      margin: 10px 0;
    }
    .qr-img {
      width: 164px;
      height: 164px;
      padding: 6px;
      border-radius: 8px;
      background: rgba(255,255,255,0.04);
      border: 1px solid var(--vscode-panel-border);
    }
    .btn {
      display: block;
      width: 100%;
      padding: 7px 10px;
      margin-top: 6px;
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      border-radius: 5px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .btn:hover { background: var(--vscode-button-hoverBackground); }
    .btn-sec {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    .btn-sec:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .row-btns { display: flex; gap: 6px; margin-top: 6px; }
    .row-btns .btn { margin-top: 0; }
    input[type="text"], input[type="password"], select {
      width: 100%;
      box-sizing: border-box;
      padding: 5px 7px;
      margin-top: 3px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
      border-radius: 4px;
      font-size: 11px;
    }
    .field { margin-bottom: 8px; }
    .error-box {
      padding: 8px;
      margin-bottom: 10px;
      border-radius: 6px;
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(239, 68, 68, 0.35);
      color: #FCA5A5;
      font-size: 11px;
    }
    details.collapsible {
      padding: 0;
      overflow: hidden;
    }
    details.collapsible > summary {
      list-style: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 12px;
      cursor: pointer;
      font-weight: 600;
      user-select: none;
    }
    details.collapsible > summary::-webkit-details-marker {
      display: none;
    }
    details.collapsible > summary:hover {
      background: rgba(255, 255, 255, 0.03);
    }
    .summary-left {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .summary-meta {
      color: var(--vscode-descriptionForeground);
      font-size: 10px;
      font-weight: 400;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 140px;
    }
    .chev {
      display: inline-block;
      font-size: 10px;
      color: var(--vscode-descriptionForeground);
      transition: transform 0.15s ease;
    }
    details.collapsible[open] > summary .chev {
      transform: rotate(90deg);
    }
    .collapsible-body {
      padding: 10px 12px 12px 12px;
      border-top: 1px solid var(--vscode-panel-border);
    }
    .pin-wrap {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .pin-val.blurred {
      filter: blur(5px);
    }
    .pin-val {
      transition: filter 0.15s ease;
    }
    .icon-btn {
      background: none;
      border: none;
      color: var(--vscode-textLink-foreground);
      cursor: pointer;
      padding: 0 2px;
      font-size: 14px;
      line-height: 1;
    }
    .dev-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 8px;
      font-weight: 600;
    }
    .count-pill {
      font-size: 10px;
      font-weight: 700;
      padding: 1px 7px;
      border-radius: 999px;
      background: rgba(255,255,255,0.08);
      color: var(--vscode-descriptionForeground);
    }
    .count-pill.active {
      background: rgba(16, 185, 129, 0.16);
      color: #34D399;
      border: 1px solid rgba(16, 185, 129, 0.3);
    }
    .dev-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 4px 0;
      font-size: 11px;
    }
    .dev-left {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .dev-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #10B981;
      flex-shrink: 0;
    }
    .dev-dot.offline {
      background: #64748B;
    }
    .dev-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .pwa-tag {
      font-size: 9px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 4px;
      background: rgba(59, 130, 246, 0.18);
      color: #60A5FA;
      flex-shrink: 0;
    }
    .dev-right {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .kick-btn {
      background: transparent;
      border: none;
      color: var(--vscode-descriptionForeground);
      cursor: pointer;
      width: 18px;
      height: 18px;
      border-radius: 4px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 14px;
      line-height: 1;
      padding: 0;
    }
    .kick-btn:hover {
      color: #F87171;
      background: rgba(239, 68, 68, 0.14);
    }
  </style>
</head>
<body>
  <div class="header">
    <span class="title">AGY Mobile</span>
    <span class="badge"><span class="dot"></span><span>${e(opts.statusText)}</span></span>
  </div>

  ${opts.lastError ? `<div class="error-box">${e(opts.lastError)}</div>` : ''}

  <div class="card" style="text-align: center;">
    <div class="cred-row">
      <span class="muted">Room Code</span>
      <button class="cred-val" data-copy="${e(opts.roomCode)}">${e(opts.roomCode)} ⎘</button>
    </div>
    <div class="cred-row">
      <span class="muted">Room PIN</span>
      <span class="pin-wrap">
        <button type="button" class="cred-val pin-val blurred" id="btnPinToggle" title="Click to reveal or hide PIN">${e(opts.roomPin)}</button>
        <button type="button" class="icon-btn" data-copy="${e(opts.roomPin)}" title="Copy PIN">⎘</button>
      </span>
    </div>
    <div><button class="e2ee-pill" style="cursor:pointer;" data-copy="${e(this.bridgeService.e2eeKey)}" title="Click to copy full static E2EE key">E2EE AES-256-GCM · ${e(opts.fingerprint)} ⎘</button></div>

    ${opts.qrDataUrl ? `<div class="qr-wrap"><img class="qr-img" src="${opts.qrDataUrl}" alt="Pairing QR"/></div>` : ''}

    <button class="btn" id="btnOpenApp">Open Mobile Web App</button>
    <div class="row-btns">
      <button class="btn btn-sec" id="btnCopyLink">Copy Pairing Link</button>
      <button class="btn btn-sec" id="btnRotate">Rotate Key</button>
    </div>
  </div>

  <div class="row-btns" style="margin-bottom: 12px;">
    ${
      isOff
        ? `<button class="btn" id="btnStart" style="background:#10B981;color:#fff;">Connect Bridge</button>`
        : `<button class="btn btn-sec" id="btnStop" style="border:1px solid #EF4444;color:#EF4444;">Disconnect</button>
           <button class="btn btn-sec" id="btnRestart">Restart</button>`
    }
  </div>

  <div class="card">
    <div class="dev-head">
      <span>Connected Devices</span>
      <span class="count-pill ${opts.connected.count > 0 ? 'active' : ''}">${opts.connected.count}</span>
    </div>
    ${devicesHtml}
  </div>

  <details class="card collapsible" id="secServer">
    <summary>
      <span class="summary-left"><span class="chev">▸</span><span>Self-Hosted Server</span></span>
      <span class="summary-meta">${e(opts.serverUrl.replace(/^https?:\/\//i, ''))}</span>
    </summary>
    <div class="collapsible-body">
      <div class="field">
        <label class="muted" for="serverUrlInput">Server URL</label>
        <input type="text" id="serverUrlInput" value="${e(opts.serverUrl)}" placeholder="https://agy.yourdomain.com" />
      </div>
      <div class="field">
        <label class="muted" for="tokenInput">Access Token (optional)</label>
        <input type="password" id="tokenInput" value="${e(opts.accessToken)}" placeholder="Leave empty for public server" />
      </div>
      <button class="btn btn-sec" id="btnSaveServer">Save &amp; Reconnect</button>
    </div>
  </details>

  <details class="card collapsible" id="secSettings">
    <summary>
      <span class="summary-left"><span class="chev">▸</span><span>Quick Settings</span></span>
    </summary>
    <div class="collapsible-body">
      <div class="cred-row" style="margin-bottom:8px;">
        <span>Auto-Start on Launch</span>
        <input type="checkbox" id="chkAutoStart" ${opts.settings.autoStart ? 'checked' : ''} />
      </div>
      <div class="field">
        <label class="muted" for="selPushPrivacy">Push Notification Privacy</label>
        <select id="selPushPrivacy">
          <option value="private" ${opts.settings.pushPrivacyMode === 'private' ? 'selected' : ''}>Private (No titles/text sent to server)</option>
          <option value="detailed" ${opts.settings.pushPrivacyMode === 'detailed' ? 'selected' : ''}>Detailed (Includes task titles)</option>
        </select>
      </div>
      <div class="field">
        <label class="muted" for="selIdle">No-Phone Disconnect</label>
        <select id="selIdle">
          <option value="0" ${opts.settings.idleTimeout === 0 ? 'selected' : ''}>Disabled (Stay Open)</option>
          <option value="15" ${opts.settings.idleTimeout === 15 ? 'selected' : ''}>15 minutes</option>
          <option value="30" ${opts.settings.idleTimeout === 30 ? 'selected' : ''}>30 minutes</option>
          <option value="60" ${opts.settings.idleTimeout === 60 ? 'selected' : ''}>1 hour</option>
        </select>
      </div>
      <div class="field" style="margin-bottom:0;">
        <label class="muted" for="selSleep">IDE Inactivity Sleep</label>
        <select id="selSleep">
          <option value="0" ${opts.settings.sleepHours === 0 ? 'selected' : ''}>Disabled (24/7)</option>
          <option value="2" ${opts.settings.sleepHours === 2 ? 'selected' : ''}>Sleep after 2 hours</option>
          <option value="4" ${opts.settings.sleepHours === 4 ? 'selected' : ''}>Sleep after 4 hours</option>
          <option value="8" ${opts.settings.sleepHours === 8 ? 'selected' : ''}>Sleep after 8 hours</option>
        </select>
      </div>
      <button class="btn btn-sec" id="btnDiag" style="margin-top:10px;">Run Connection Diagnostics</button>
    </div>
  </details>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const uiState = vscode.getState() || {};
    ['secServer', 'secSettings'].forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      if (uiState[id] === true) el.open = true;
      el.addEventListener('toggle', () => {
        const next = Object.assign({}, vscode.getState() || {}, { [id]: el.open });
        vscode.setState(next);
      });
    });
    const pinToggle = document.getElementById('btnPinToggle');
    if (pinToggle) {
      if (uiState.pinVisible === true) pinToggle.classList.remove('blurred');
      pinToggle.addEventListener('click', () => {
        const nowBlurred = pinToggle.classList.toggle('blurred');
        const next = Object.assign({}, vscode.getState() || {}, { pinVisible: !nowBlurred });
        vscode.setState(next);
      });
    }
    document.querySelectorAll('[data-copy]').forEach(el => {
      el.addEventListener('click', () => vscode.postMessage({ type: 'copy', value: el.getAttribute('data-copy') }));
    });
    document.querySelectorAll('[data-kick]').forEach(el => {
      el.addEventListener('click', () => vscode.postMessage({ type: 'kickClient', cid: el.getAttribute('data-kick') }));
    });
    const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
    on('btnOpenApp', 'click', () => vscode.postMessage({ type: 'openApp' }));
    on('btnCopyLink', 'click', () => vscode.postMessage({ type: 'copyPairingLink' }));
    on('btnRotate', 'click', () => vscode.postMessage({ type: 'regenerate' }));
    on('btnStart', 'click', () => vscode.postMessage({ type: 'start' }));
    on('btnStop', 'click', () => vscode.postMessage({ type: 'stop' }));
    on('btnRestart', 'click', () => vscode.postMessage({ type: 'restart' }));
    on('btnDiag', 'click', () => vscode.postMessage({ type: 'diagnostics' }));
    on('btnSaveServer', 'click', () => {
      const serverUrl = document.getElementById('serverUrlInput').value;
      const accessToken = document.getElementById('tokenInput').value;
      vscode.postMessage({ type: 'saveServerConfig', serverUrl, accessToken });
    });
    on('chkAutoStart', 'change', (e) => vscode.postMessage({ type: 'updateSetting', key: 'autoStart', value: e.target.checked }));
    on('selPushPrivacy', 'change', (e) => vscode.postMessage({ type: 'updateSetting', key: 'pushPrivacyMode', value: e.target.value }));
    on('selIdle', 'change', (e) => vscode.postMessage({ type: 'updateSetting', key: 'idleTimeoutMinutes', value: parseInt(e.target.value, 10) }));
    on('selSleep', 'change', (e) => vscode.postMessage({ type: 'updateSetting', key: 'ideInactivitySleepHours', value: parseInt(e.target.value, 10) }));
  </script>
</body>
</html>`;
  }
}
