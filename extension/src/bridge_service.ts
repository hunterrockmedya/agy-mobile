import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { exec } from 'node:child_process';
import WebSocket from 'ws';
import {
  buildPairingUrl,
  decryptJson,
  deriveEcdhSharedKey,
  encryptJson,
  generateE2EEKey,
  generateEcdhKeyPair,
  generatePin,
  generateRoomCode,
  isEncryptedEnvelope,
  keyFingerprint,
  toHttpUrl,
  toWsUrl,
  type BatteryInfo,
  type BridgeStatus,
  type ConnectedMobileClient,
  type EcdhPublicJwk,
  type HubDiagnostics,
  type InnerMessage,
  type PushPrivacyMode,
  type RpcRequestMessage,
} from '@agy-mobile/shared';
import { HubClient } from './hub_client';

export interface StoredDeviceKey {
  key: string;
  label: string;
  createdAt: string;
  isPwa?: boolean;
}

interface StoredBridgeCredentials {
  roomCode: string;
  roomPin: string;
  e2eeKey: string;
  deviceKeys?: Record<string, StoredDeviceKey>;
}

export class BridgeService {
  private ws: WebSocket | null = null;
  readonly hubClient = new HubClient();
  private status: BridgeStatus = 'disconnected';
  private lastError = '';
  private readonly statusListeners: Array<(status: BridgeStatus) => void> = [];

  roomCode = '';
  roomPin = '';
  e2eeKey = '';
  serverUrl = 'https://agymobile.cv';
  accessToken = '';
  deviceName = os.hostname();
  pushPrivacyMode: PushPrivacyMode = 'private';
  idleTimeoutMinutes = 0;
  ideInactivitySleepHours = 0;

  private lastIdeActivityTime = Date.now();
  activeAgentTaskCount = 0;
  agentNeedsApprovalCount = 0;
  latestAgentStepSummary = '';

  private monitorTimer: NodeJS.Timeout | null = null;
  private brainWatcher: fs.FSWatcher | null = null;
  private watchDebounceTimer: NodeJS.Timeout | null = null;
  private isCheckingTrajectories = false;
  private quotaInterval: NodeJS.Timeout | null = null;
  private batteryInterval: NodeJS.Timeout | null = null;
  private pingInterval: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connectTimeout: NodeJS.Timeout | null = null;
  private standbyInterval: NodeJS.Timeout | null = null;
  private idleCheckInterval: NodeJS.Timeout | null = null;

  private isStopped = false;
  private lastActivityTime = Date.now();
  private lastMobileActivityTime = 0;
  private lastConnectedMobileCount = 0;
  private readonly lastKnownStatuses = new Map<string, string>();
  private readonly lastKnownStepCounts = new Map<string, number>();
  private readonly lastKnownCurrentSteps = new Map<string, string>();
  private readonly lastKnownTitles = new Map<string, string>();
  private readonly pendingWatchedIds = new Set<string>();
  private readonly lastQuotaStates = new Map<string, string>();
  private lowBatteryAlertSent = false;
  private readonly lastNotifiedAt = new Map<string, number>();
  private readonly notifiedTurnKeys = new Set<string>();
  private readonly sessionKeys = new Map<string, string>();
  private readonly sessionCidMap = new Map<string, string>();
  private readonly deviceKeys = new Map<string, StoredDeviceKey>();
  private readonly pendingEcdhApprovals = new Map<string, Promise<boolean>>();
  private ecdhApprovalHandler?: (info: { cid: string; label: string }) => Promise<boolean>;
  private readonly connectedClients = new Map<string, ConnectedMobileClient>();
  private readonly configFile: string;

  constructor(configFileOverride?: string) {
    const configDir = path.join(os.homedir(), '.gemini', 'agy-mobile');
    this.configFile = configFileOverride || path.join(configDir, 'bridge-config.json');
    this.initCredentials();
  }

  private initCredentials(): void {
    if (fs.existsSync(this.configFile)) {
      try {
        const stored = JSON.parse(fs.readFileSync(this.configFile, 'utf8')) as Partial<StoredBridgeCredentials>;
        this.roomCode = stored.roomCode || generateRoomCode();
        this.roomPin = stored.roomPin || generatePin();
        this.e2eeKey = stored.e2eeKey && stored.e2eeKey.length >= 40 ? stored.e2eeKey : generateE2EEKey();
        this.deviceKeys.clear();
        if (stored.deviceKeys && typeof stored.deviceKeys === 'object') {
          for (const [cid, entry] of Object.entries(stored.deviceKeys)) {
            if (
              cid &&
              entry &&
              typeof entry.key === 'string' &&
              entry.key.length >= 40
            ) {
              this.deviceKeys.set(cid, {
                key: entry.key,
                label: String(entry.label || 'Mobile Browser').slice(0, 60),
                createdAt: String(entry.createdAt || new Date().toISOString()),
                isPwa: Boolean(entry.isPwa),
              });
            }
          }
        }
        if (!stored.roomCode || !stored.roomPin || !stored.e2eeKey) {
          this.saveCredentials();
        }
        return;
      } catch {}
    }
    this.roomCode = generateRoomCode();
    this.roomPin = generatePin();
    this.e2eeKey = generateE2EEKey();
    this.saveCredentials();
  }

  private saveCredentials(): void {
    try {
      fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
      const serializedDevices: Record<string, StoredDeviceKey> = {};
      for (const [cid, entry] of this.deviceKeys.entries()) {
        serializedDevices[cid] = entry;
      }
      const data: StoredBridgeCredentials = {
        roomCode: this.roomCode,
        roomPin: this.roomPin,
        e2eeKey: this.e2eeKey,
        ...(Object.keys(serializedDevices).length > 0 ? { deviceKeys: serializedDevices } : {}),
      };
      fs.writeFileSync(this.configFile, JSON.stringify(data, null, 2), { mode: 0o600 });
    } catch {}
  }

  regenerateCredentials(): void {
    this.roomCode = generateRoomCode();
    this.roomPin = generatePin();
    this.e2eeKey = generateE2EEKey();
    this.deviceKeys.clear();
    this.pendingEcdhApprovals.clear();
    this.sessionKeys.clear();
    this.sessionCidMap.clear();
    this.saveCredentials();
    if (!this.isStopped) {
      this.stop();
      this.start();
    } else {
      this.emitStatus();
    }
  }

  setEcdhApprovalHandler(handler: (info: { cid: string; label: string }) => Promise<boolean>): void {
    this.ecdhApprovalHandler = handler;
  }

  private provisionDeviceKey(cid: string, label: string, isPwa?: boolean): string {
    const cleanCid = String(cid || '').trim().slice(0, 64);
    const cleanLabel = String(label || 'Mobile Browser').slice(0, 60);
    const existing = this.deviceKeys.get(cleanCid);
    if (existing) {
      let changed = false;
      if (cleanLabel && existing.label !== cleanLabel) {
        existing.label = cleanLabel;
        changed = true;
      }
      if (typeof isPwa === 'boolean' && existing.isPwa !== isPwa) {
        existing.isPwa = isPwa;
        changed = true;
      }
      if (changed) this.saveCredentials();
      return existing.key;
    }
    if (this.deviceKeys.size >= 16) {
      const oldest = this.deviceKeys.keys().next().value;
      if (oldest) this.deviceKeys.delete(oldest);
    }
    const key = generateE2EEKey();
    this.deviceKeys.set(cleanCid, {
      key,
      label: cleanLabel,
      createdAt: new Date().toISOString(),
      ...(typeof isPwa === 'boolean' ? { isPwa } : {}),
    });
    this.saveCredentials();
    return key;
  }

  private resolveKeyForSid(sid?: string): string | null {
    if (!sid) return this.e2eeKey;
    if (sid.startsWith('dev:')) {
      return this.deviceKeys.get(sid.slice(4))?.key || null;
    }
    return this.sessionKeys.get(sid) || null;
  }

  getPairingUrl(): string {
    return buildPairingUrl(this.serverUrl, {
      code: this.roomCode,
      pin: this.roomPin,
      key: this.e2eeKey,
      server: toHttpUrl(this.serverUrl),
      token: this.accessToken || undefined,
      name: this.deviceName || os.hostname(),
    });
  }

  async getKeyFingerprint(): Promise<string> {
    try {
      return await keyFingerprint(this.e2eeKey);
    } catch {
      return '--------';
    }
  }

  getStatus(): BridgeStatus {
    return this.status;
  }

  getLastError(): string {
    return this.lastError;
  }

  getConnectedClients(): { count: number; clients: ConnectedMobileClient[] } {
    const list: ConnectedMobileClient[] = Array.from(this.connectedClients.values()).map((c) => ({
      ...c,
      online: true,
    }));
    for (const [cid, entry] of this.deviceKeys.entries()) {
      if (!this.connectedClients.has(cid)) {
        list.push({
          cid,
          label: entry.label,
          isPwa: entry.isPwa,
          connectedAt: entry.createdAt,
          online: false,
        });
      }
    }
    return {
      count: Math.max(this.lastConnectedMobileCount, this.connectedClients.size),
      clients: list,
    };
  }

  kickClient(cid: string): boolean {
    const cleanCid = String(cid || '').trim();
    if (!cleanCid) return false;
    const removedKey = this.deviceKeys.delete(cleanCid);
    if (removedKey) {
      this.saveCredentials();
    }
    this.connectedClients.delete(cleanCid);
    for (const [sid, mappedCid] of this.sessionCidMap.entries()) {
      if (mappedCid === cleanCid) {
        this.sessionKeys.delete(sid);
        this.sessionCidMap.delete(sid);
      }
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'kick_mobile', cid: cleanCid }));
    }
    this.emitStatus();
    return true;
  }

  async getHubDiagnostics(): Promise<HubDiagnostics> {
    return this.hubClient.getHubDiagnostics();
  }

  onStatusChange(listener: (status: BridgeStatus) => void): void {
    this.statusListeners.push(listener);
  }

  private emitStatus(): void {
    for (const listener of this.statusListeners) {
      listener(this.status);
    }
  }

  private setStatus(status: BridgeStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emitStatus();
  }

  private shouldNotify(key: string, cooldownMs = 15000): boolean {
    const now = Date.now();
    const prev = this.lastNotifiedAt.get(key);
    if (prev !== undefined && now - prev < cooldownMs) return false;
    this.lastNotifiedAt.set(key, now);
    return true;
  }

  start(): void {
    this.isStopped = false;
    this.lastError = '';
    this.clearReconnectTimers();
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (this.status === 'disconnected' || this.status === 'sleeping') {
      this.setStatus('connecting');
    }

    const wsBase = toWsUrl(this.serverUrl);
    const connectUrl = `${wsBase}/ws`;

    try {
      const ws = new WebSocket(connectUrl);
      this.ws = ws;

      this.connectTimeout = setTimeout(() => {
        if (this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
          try {
            ws.terminate();
          } catch {}
          this.ws = null;
          this.lastError = 'Connection timed out';
          this.scheduleReconnect(3000);
        }
      }, 12000);

      ws.on('open', () => {
        if (this.ws !== ws) return;
        if (this.connectTimeout) {
          clearTimeout(this.connectTimeout);
          this.connectTimeout = null;
        }
        ws.send(
          JSON.stringify({
            type: 'auth',
            role: 'desktop',
            room: this.roomCode,
            pin: this.roomPin,
            ...(this.accessToken ? { token: this.accessToken } : {}),
          })
        );
        this.lastError = '';
        this.lastActivityTime = Date.now();
        this.setStatus(Date.now() - this.lastMobileActivityTime < 15000 ? 'paired' : 'online');
        this.startMonitoring();
        this.startHeartbeat(ws);
        this.startIdleTimer();
        void this.sendDeviceInfo();
        setTimeout(() => void this.checkRoomPairingStatus(), 600);
      });

      ws.on('pong', () => {
        if (this.ws !== ws) return;
        this.lastActivityTime = Date.now();
      });

      ws.on('message', async (data) => {
        if (this.ws !== ws) return;
        this.lastActivityTime = Date.now();
        try {
          const msg = JSON.parse(data.toString()) as Record<string, unknown>;
          await this.handleRawMessage(msg);
        } catch {}
      });

      ws.on('close', (code, reason) => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.stopMonitoring();
        this.sessionKeys.clear();
        this.connectedClients.clear();
        this.lastConnectedMobileCount = 0;
        if (this.isStopped) {
          this.setStatus('disconnected');
          return;
        }
        const reasonStr = reason ? reason.toString() : '';
        if (code === 1000 && reasonStr.includes('Replaced by new desktop session')) {
          this.setStatus('online');
          this.startStandbyPolling();
          return;
        }
        if (code === 4001 || code === 4003) {
          this.lastError = reasonStr || `Auth rejected (${code})`;
          this.isStopped = true;
          this.setStatus('disconnected');
          this.emitStatus();
          return;
        }
        this.lastError = reasonStr || (code !== 1000 ? `Disconnected (${code})` : '');
        this.setStatus('disconnected');
        this.scheduleReconnect(3000);
      });

      ws.on('error', (err) => {
        if (this.ws !== ws) return;
        this.lastError = err?.message || 'WebSocket connection error';
        this.stopMonitoring();
        if (!this.isStopped) {
          this.scheduleReconnect(3000);
        }
      });
    } catch (e: any) {
      this.ws = null;
      this.stopMonitoring();
      this.lastError = e?.message || 'Failed to connect';
      this.setStatus('disconnected');
      if (!this.isStopped) {
        this.scheduleReconnect(4000);
      }
    }
  }

  private clearReconnectTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connectTimeout) {
      clearTimeout(this.connectTimeout);
      this.connectTimeout = null;
    }
    if (this.standbyInterval) {
      clearInterval(this.standbyInterval);
      this.standbyInterval = null;
    }
    if (this.idleCheckInterval) {
      clearInterval(this.idleCheckInterval);
      this.idleCheckInterval = null;
    }
  }

  private scheduleReconnect(delayMs = 3000): void {
    if (this.isStopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.isStopped) this.start();
    }, delayMs);
  }

  private startHeartbeat(ws: WebSocket): void {
    if (this.pingInterval) clearInterval(this.pingInterval);
    this.pingInterval = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastActivityTime > 110000) {
        try {
          ws.terminate();
        } catch {}
        this.ws = null;
        this.stopMonitoring();
        this.scheduleReconnect(1000);
        return;
      }
      try {
        ws.ping();
      } catch {}
      this.sendControl({ type: 'ping' });
    }, 45000);
  }

  private async checkRoomPairingStatus(): Promise<void> {
    if (this.isStopped || !this.roomCode) return;
    try {
      const httpBase = toHttpUrl(this.serverUrl);
      const statusUrl = `${httpBase}/status?room=${encodeURIComponent(this.roomCode)}`;
      const headers: Record<string, string> = {};
      if (this.accessToken) headers['x-access-token'] = this.accessToken;
      if (this.roomPin) headers['x-room-pin'] = this.roomPin;
      const res = await fetch(statusUrl, { headers });
      if (!res.ok) return;
      const data = (await res.json()) as { mobileClientsCount?: number };
      if (typeof data.mobileClientsCount === 'number') {
        this.lastConnectedMobileCount = data.mobileClientsCount;
        const hasRecentRpc = Date.now() - this.lastMobileActivityTime < 15000;
        if (data.mobileClientsCount > 0 || hasRecentRpc) {
          this.lastMobileActivityTime = Date.now();
          this.setStatus('paired');
        } else if (this.status === 'paired') {
          this.setStatus('online');
        }
      }
    } catch {}
  }

  private startStandbyPolling(): void {
    if (this.standbyInterval) clearInterval(this.standbyInterval);
    const httpBase = toHttpUrl(this.serverUrl);
    const statusUrl = `${httpBase}/status?room=${encodeURIComponent(this.roomCode)}`;
    this.standbyInterval = setInterval(async () => {
      if (this.isStopped) return;
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
        if (this.standbyInterval) {
          clearInterval(this.standbyInterval);
          this.standbyInterval = null;
        }
        return;
      }
      try {
        const headers: Record<string, string> = {};
        if (this.accessToken) headers['x-access-token'] = this.accessToken;
        if (this.roomPin) headers['x-room-pin'] = this.roomPin;
        const res = await fetch(statusUrl, { headers });
        if (!res.ok) return;
        const data = (await res.json()) as { desktopConnected?: boolean; mobileClientsCount?: number };
        if (data.desktopConnected === false) {
          if (this.standbyInterval) {
            clearInterval(this.standbyInterval);
            this.standbyInterval = null;
          }
          this.start();
        } else if (typeof data.mobileClientsCount === 'number') {
          this.setStatus(data.mobileClientsCount > 0 ? 'paired' : 'online');
        }
      } catch {}
    }, 12000);
  }

  notifyIdeActivity(): void {
    this.lastIdeActivityTime = Date.now();
    this.lastActivityTime = Date.now();
    if (this.status === 'sleeping') this.start();
  }

  private startIdleTimer(): void {
    if (this.idleCheckInterval) {
      clearInterval(this.idleCheckInterval);
      this.idleCheckInterval = null;
    }
    this.idleCheckInterval = setInterval(() => {
      if (this.isStopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      const isMobileConnected = this.lastConnectedMobileCount > 0 || this.status === 'paired';
      if (this.ideInactivitySleepHours > 0) {
        const sleepLimitMs = this.ideInactivitySleepHours * 3600 * 1000;
        const timeSinceIdeActive = now - this.lastIdeActivityTime;
        const timeSinceMobileActive =
          this.lastMobileActivityTime > 0 ? now - this.lastMobileActivityTime : timeSinceIdeActive;
        const isAgentBusy = this.activeAgentTaskCount > 0 || this.agentNeedsApprovalCount > 0;
        if (!isAgentBusy && timeSinceIdeActive >= sleepLimitMs && timeSinceMobileActive >= sleepLimitMs) {
          this.sleep();
          return;
        }
      }
      if (this.idleTimeoutMinutes > 0) {
        const idleLimitMs = this.idleTimeoutMinutes * 60 * 1000;
        if (isMobileConnected) {
          this.lastActivityTime = now;
          return;
        }
        if (now - this.lastActivityTime >= idleLimitMs) {
          this.stop();
        }
      }
    }, 30000);
  }

  sleep(): void {
    this.isStopped = true;
    this.clearReconnectTimers();
    this.stopMonitoring();
    this.sessionKeys.clear();
    this.sessionCidMap.clear();
    this.connectedClients.clear();
    this.lastConnectedMobileCount = 0;
    if (this.ws) {
      const current = this.ws;
      this.ws = null;
      try {
        current.close(1000, 'IDE Inactivity Sleep');
      } catch {}
    }
    this.setStatus('sleeping');
  }

  stop(): void {
    this.isStopped = true;
    this.clearReconnectTimers();
    this.stopMonitoring();
    this.sessionKeys.clear();
    this.sessionCidMap.clear();
    this.connectedClients.clear();
    this.lastConnectedMobileCount = 0;
    if (this.ws) {
      const current = this.ws;
      this.ws = null;
      try {
        current.close(1000, 'User disconnected');
      } catch {}
    }
    this.setStatus('disconnected');
  }

  private startMonitoring(): void {
    this.stopMonitoring();
    try {
      const brainDir = path.join(this.hubClient.getAppDataDir(), 'brain');
      if (fs.existsSync(brainDir)) {
        this.brainWatcher = fs.watch(brainDir, { recursive: true }, (_eventType, filename) => {
          if (filename && (filename.includes('transcript') || filename.includes('.jsonl') || filename.includes('logs'))) {
            const parts = filename.split(/[\\/]/);
            const convId = parts[0];
            if (convId && convId.length > 8) this.pendingWatchedIds.add(convId);
            if (this.watchDebounceTimer) clearTimeout(this.watchDebounceTimer);
            this.watchDebounceTimer = setTimeout(() => this.processWatchedTranscripts(), 25);
          }
        });
      }
    } catch {}

    this.scheduleTrajectoryCheck(2500);
    setTimeout(() => void this.checkQuotaThresholds(), 3000);
    this.quotaInterval = setInterval(() => void this.checkQuotaThresholds(), 180000);
    this.batteryInterval = setInterval(() => {
      if (this.lastConnectedMobileCount > 0) void this.sendDeviceInfo();
    }, 60000);
  }

  private scheduleTrajectoryCheck(overrideDelayMs?: number): void {
    if (this.monitorTimer) {
      clearTimeout(this.monitorTimer);
      this.monitorTimer = null;
    }
    if (this.isStopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const isActive =
      this.lastConnectedMobileCount > 0 ||
      this.activeAgentTaskCount > 0 ||
      this.agentNeedsApprovalCount > 0;
    const delay = overrideDelayMs ?? (isActive ? 2500 : 12000);
    this.monitorTimer = setTimeout(async () => {
      this.monitorTimer = null;
      await this.checkTrajectories();
      this.scheduleTrajectoryCheck();
    }, delay);
  }

  private stopMonitoring(): void {
    if (this.brainWatcher) {
      try {
        this.brainWatcher.close();
      } catch {}
      this.brainWatcher = null;
    }
    if (this.watchDebounceTimer) {
      clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = null;
    }
    if (this.monitorTimer) {
      clearTimeout(this.monitorTimer);
      this.monitorTimer = null;
    }
    if (this.quotaInterval) {
      clearInterval(this.quotaInterval);
      this.quotaInterval = null;
    }
    if (this.batteryInterval) {
      clearInterval(this.batteryInterval);
      this.batteryInterval = null;
    }
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  private async getBatteryInfo(): Promise<BatteryInfo | null> {
    try {
      const platform = os.platform();
      if (platform === 'win32') {
        const out = await new Promise<string>((resolve) => {
          exec(
            'powershell -NoProfile -NonInteractive -Command "Add-Type -AssemblyName System.Windows.Forms; $p = [System.Windows.Forms.SystemInformation]::PowerStatus; if ($p.BatteryChargeStatus -band 128) { \'null\' } else { @{ percent = [int][Math]::Round($p.BatteryLifePercent * 100); isCharging = ($p.PowerLineStatus -eq \'Online\') } | ConvertTo-Json -Compress }"',
            { timeout: 3000 },
            (err, stdout) => resolve(err ? '' : String(stdout || '').trim())
          );
        });
        if (!out || out === 'null') return null;
        const parsed = JSON.parse(out) as { percent?: number; isCharging?: boolean };
        if (typeof parsed.percent === 'number') {
          return {
            percent: Math.max(0, Math.min(100, Math.round(parsed.percent))),
            isCharging: Boolean(parsed.isCharging),
          };
        }
      } else if (platform === 'darwin') {
        const out = await new Promise<string>((resolve) => {
          exec('pmset -g batt', { timeout: 2500 }, (err, stdout) => resolve(err ? '' : String(stdout || '')));
        });
        const match = out.match(/(\d+)%/);
        if (!match) return null;
        return {
          percent: Math.max(0, Math.min(100, parseInt(match[1], 10))),
          isCharging: /charging|AC attached|charged/i.test(out) && !/discharging/i.test(out),
        };
      } else if (platform === 'linux') {
        const psDir = '/sys/class/power_supply';
        if (!fs.existsSync(psDir)) return null;
        const entries = fs.readdirSync(psDir).filter((e) => /^BAT/i.test(e));
        if (entries.length === 0) return null;
        const batDir = path.join(psDir, entries[0]);
        const percent = parseInt(fs.readFileSync(path.join(batDir, 'capacity'), 'utf8').trim(), 10);
        if (Number.isNaN(percent)) return null;
        const statusRaw = fs.existsSync(path.join(batDir, 'status'))
          ? fs.readFileSync(path.join(batDir, 'status'), 'utf8').trim()
          : '';
        return {
          percent: Math.max(0, Math.min(100, percent)),
          isCharging: /charging|full/i.test(statusRaw) && !/discharging/i.test(statusRaw),
        };
      }
    } catch {}
    return null;
  }

  private async sendDeviceInfo(targetSid?: string, sharedOnly = false): Promise<void> {
    const battery = await this.getBatteryInfo();
    const label = this.deviceName.trim() || os.hostname();
    await this.sendEncrypted(
      {
        type: 'device_info',
        desktopName: label,
        platform: os.platform(),
        battery,
      },
      targetSid,
      sharedOnly
    );
    if (battery) {
      if (battery.isCharging || battery.percent > 25) {
        this.lowBatteryAlertSent = false;
      } else if (battery.percent <= 20 && !battery.isCharging && !this.lowBatteryAlertSent && this.roomCode) {
        this.lowBatteryAlertSent = true;
        this.sendPushNotification(
          this.pushPrivacyMode === 'detailed'
            ? `PC Battery Low (${battery.percent}%)`
            : 'AGY Mobile: PC Battery Low',
          this.pushPrivacyMode === 'detailed'
            ? `${label} is at ${battery.percent}% and not charging.`
            : 'Your connected computer battery is low.',
          { type: 'low_battery', percent: battery.percent }
        );
      }
    }
  }

  private sendPushNotification(title: string, body: string, data?: Record<string, unknown>): void {
    if (!this.roomCode) return;
    this.sendControl({
      type: 'notify',
      roomCode: this.roomCode,
      title,
      body,
      data,
    });
  }

  private processWatchedTranscripts(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.pendingWatchedIds.size === 0) return;
    const ids = Array.from(this.pendingWatchedIds);
    this.pendingWatchedIds.clear();
    for (const convId of ids) {
      const snap = this.hubClient.inspectSingleTranscript(convId);
      if (!snap) continue;
      const id = this.lastKnownStatuses.has(snap.id)
        ? snap.id
        : this.lastKnownStatuses.has(convId)
          ? convId
          : snap.id;
      const title = this.lastKnownTitles.get(id) || this.lastKnownTitles.get(convId) || 'Antigravity Task';
      this.processTrajectorySummary(id, { ...snap, summary: title });
    }
  }

  private processTrajectorySummary(id: string, summary: any): void {
    const convId = summary.conversationId || id;
    const title =
      summary.summary ||
      summary.annotations?.title ||
      this.lastKnownTitles.get(id) ||
      this.lastKnownTitles.get(convId) ||
      'Antigravity Task';
    if (title && title !== 'Antigravity Task') {
      this.lastKnownTitles.set(id, title);
      if (convId) this.lastKnownTitles.set(convId, title);
    }

    const prevStatus = this.lastKnownStatuses.get(id) ?? this.lastKnownStatuses.get(convId);
    const currentStatus = String(summary.status || '');
    const prevSteps = this.lastKnownStepCounts.get(id) ?? this.lastKnownStepCounts.get(convId);
    const currentSteps = summary.stepCount || 0;
    const prevCurrentStep = this.lastKnownCurrentSteps.get(id) ?? this.lastKnownCurrentSteps.get(convId);
    const sUpper = currentStatus.toUpperCase();
    const isDoneOrIdle =
      sUpper.includes('IDLE') ||
      sUpper.includes('DONE') ||
      sUpper.includes('SUCCESS') ||
      sUpper.includes('CANCEL') ||
      sUpper.includes('STOP') ||
      sUpper.includes('ERROR');
    const currentStep = isDoneOrIdle ? '' : summary.currentStep || '';
    const statusChanged = prevStatus !== undefined && prevStatus !== currentStatus;
    const stepsChanged = prevSteps !== undefined && prevSteps !== currentSteps;
    const stepTextChanged = prevCurrentStep !== undefined && prevCurrentStep !== currentStep;

    if (statusChanged || stepsChanged || stepTextChanged) {
      if (this.lastConnectedMobileCount > 0) {
        void this.sendEncrypted({
          type: 'event',
          event: 'trajectory_updated',
          data: {
            cascadeId: id,
            conversationId: convId,
            title,
            status: currentStatus,
            stepCount: currentSteps,
            lastUserMessage: summary.lastUserMessage,
            currentStep,
            isLastStepUser: Boolean(summary.isLastStepUser),
          },
        });

        if (statusChanged) {
          void this.sendEncrypted({
            type: 'event',
            event: 'trajectory_status_changed',
            data: {
              cascadeId: id,
              conversationId: convId,
              title,
              status: currentStatus,
              prevStatus,
              stepCount: currentSteps,
              lastUserMessage: summary.lastUserMessage,
              lastAssistantMessage: summary.lastAssistantMessage,
              currentStep,
              isLastStepUser: Boolean(summary.isLastStepUser),
            },
          });
        }
      }

      const isPrevActive =
        prevStatus && (prevStatus.includes('RUNNING') || prevStatus.includes('BUSY') || prevStatus.includes('IN_PROGRESS'));
      const isNowIdle = currentStatus.includes('IDLE') || currentStatus.includes('DONE') || currentStatus.includes('SUCCESS');
      const isCancelled = currentStatus.includes('CANCEL') || Boolean(prevStatus && prevStatus.includes('CANCEL'));
      const isError = currentStatus.includes('ERROR') || currentStatus.includes('FAIL');
      const isNewAssistantResponse =
        stepsChanged && isNowIdle && Boolean(summary.lastAssistantMessage && summary.lastAssistantMessage.trim().length > 0);
      const shouldNotifyCompletion =
        (isPrevActive && (isNowIdle || isCancelled || isError)) || isNewAssistantResponse;

      const isSubagent = Boolean(summary.parentConversationId) || Boolean(summary.nestingDepth && summary.nestingDepth > 0);
      if (this.roomCode && !isSubagent) {
        if (shouldNotifyCompletion) {
          const cleanMsg = (summary.lastUserMessage || '').trim().replace(/\s+/g, ' ');
          const canonicalId = summary.conversationId || summary.trajectoryId || id;
          const turnKey = `${canonicalId}_${summary.stepCount || 0}_${cleanMsg.substring(0, 30)}`;
          if (!this.notifiedTurnKeys.has(turnKey)) {
            this.notifiedTurnKeys.add(turnKey);
            if (this.notifiedTurnKeys.size > 1000) {
              const firstKey = this.notifiedTurnKeys.values().next().value;
              if (firstKey) this.notifiedTurnKeys.delete(firstKey);
            }

            if (this.pushPrivacyMode === 'detailed') {
              const rawAssistant = String(summary.lastAssistantMessage || '').trim().replace(/\s+/g, ' ');
              const truncated = rawAssistant.length > 160 ? `${rawAssistant.substring(0, 157)}...` : rawAssistant;
              let notifyTitle = truncated || title;
              let notifyBody = truncated ? title : 'Finished executing on your computer.';
              if (isCancelled) {
                notifyTitle = `Cancelled: ${title}`;
                notifyBody = 'Task execution was stopped.';
              } else if (isError) {
                notifyTitle = `Failed: ${title}`;
                notifyBody = 'Task execution encountered an error.';
              }
              this.sendPushNotification(notifyTitle, notifyBody, { trajectoryId: canonicalId });
            } else {
              const notifyTitle = isCancelled
                ? 'AGY Mobile: Task Cancelled'
                : isError
                  ? 'AGY Mobile: Task Failed'
                  : 'AGY Mobile: Task Completed';
              this.sendPushNotification(notifyTitle, 'Open AGY Mobile to view the encrypted result.', {
                trajectoryId: canonicalId,
              });
            }
          }
          void this.checkQuotaThresholds();
        } else if (
          currentStatus.includes('WAITING') ||
          currentStatus.includes('APPROVAL') ||
          currentStatus.includes('INPUT')
        ) {
          if (this.shouldNotify(`waiting_${id}`, 30000)) {
            const titleText =
              this.pushPrivacyMode === 'detailed'
                ? 'Antigravity Needs Your Input'
                : 'AGY Mobile: Approval Needed';
            const bodyText =
              this.pushPrivacyMode === 'detailed'
                ? `Paused awaiting input in "${title}".`
                : 'An agent session is waiting for your approval or answer.';
            this.sendPushNotification(titleText, bodyText, { trajectoryId: id });
          }
        }
      }
    }

    this.lastKnownStatuses.set(id, currentStatus);
    this.lastKnownStepCounts.set(id, currentSteps);
    this.lastKnownCurrentSteps.set(id, currentStep);
    if (convId && convId !== id) {
      this.lastKnownStatuses.set(convId, currentStatus);
      this.lastKnownStepCounts.set(convId, currentSteps);
      this.lastKnownCurrentSteps.set(convId, currentStep);
    }
  }

  async checkTrajectories(force = false): Promise<void> {
    if (this.isCheckingTrajectories || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.isCheckingTrajectories = true;
    try {
      const trajectoriesData = await this.hubClient.getAllTrajectories(force);
      if (!trajectoriesData?.trajectorySummaries) return;
      let runningCount = 0;
      let approvalCount = 0;
      let latestStep = '';
      for (const [id, summary] of Object.entries(trajectoriesData.trajectorySummaries)) {
        const sUpper = (summary.status || '').toUpperCase();
        if (sUpper.includes('RUNNING') || sUpper.includes('BUSY') || sUpper.includes('IN_PROGRESS')) {
          runningCount++;
          if (summary.currentStep) latestStep = summary.currentStep;
        } else if (
          sUpper.includes('WAITING') ||
          sUpper.includes('APPROVAL') ||
          sUpper.includes('INPUT') ||
          sUpper.includes('PAUSED')
        ) {
          approvalCount++;
        }
        this.processTrajectorySummary(id, summary);
      }
      const agentStateChanged =
        this.activeAgentTaskCount !== runningCount || this.agentNeedsApprovalCount !== approvalCount;
      this.activeAgentTaskCount = runningCount;
      this.agentNeedsApprovalCount = approvalCount;
      this.latestAgentStepSummary = latestStep;
      if (agentStateChanged) this.emitStatus();
    } catch {} finally {
      this.isCheckingTrajectories = false;
    }
  }

  private formatResetTimeRemaining(resetTimeStr?: string): string {
    if (!resetTimeStr) return '';
    try {
      const diffMs = new Date(resetTimeStr).getTime() - Date.now();
      if (Number.isNaN(diffMs) || diffMs <= 0) return '';
      const totalMins = Math.floor(diffMs / 60000);
      const days = Math.floor(totalMins / (60 * 24));
      const hours = Math.floor((totalMins % (60 * 24)) / 60);
      const mins = totalMins % 60;
      if (days > 0) return `${days}d ${hours}h`;
      if (hours > 0) return `${hours}h ${mins}m`;
      if (mins > 0) return `${mins}m`;
      return `${Math.floor(diffMs / 1000)}s`;
    } catch {
      return '';
    }
  }

  async checkQuotaThresholds(): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      const quotaData = await this.hubClient.getUserQuota();
      if (!quotaData || !Array.isArray(quotaData.groups)) return;
      for (const group of quotaData.groups) {
        const groupName = String(group.displayName || 'Model Quota');
        const buckets = Array.isArray(group.buckets) ? group.buckets : [];
        for (const bucket of buckets) {
          const is5h = String(bucket.window || '').toLowerCase().includes('5');
          const bucketName = String(bucket.displayName || (is5h ? '5-Hour Limit' : 'Weekly Limit'));
          const bucketKey = `${groupName}::${bucketName}`;
          const rawFrac = typeof bucket.remainingFraction === 'number' ? bucket.remainingFraction : 1.0;
          const frac = Math.max(0, Math.min(1, rawFrac));
          const pct = Math.round(frac * 100);
          let newState = 'normal';
          if (frac <= 0.001) newState = 'exhausted';
          else if (frac <= 0.2) newState = 'low';

          const prevState = this.lastQuotaStates.get(bucketKey);
          this.lastQuotaStates.set(bucketKey, newState);
          if (prevState !== undefined && prevState !== newState) {
            const resetIn = this.formatResetTimeRemaining(bucket.resetTime);
            let alertType: string | null = null;
            let notifyTitle = '';
            let notifyBody = '';
            if (newState === 'exhausted') {
              alertType = 'exhausted';
              notifyTitle = `Quota Exhausted: ${groupName}`;
              notifyBody = `${bucketName} reached 0%.${resetIn ? ` Resets in ${resetIn}.` : ''}`;
            } else if (newState === 'low' && prevState === 'normal') {
              alertType = 'low';
              notifyTitle = `Quota Low: ${groupName}`;
              notifyBody = `${bucketName} is at ${pct}% remaining${resetIn ? ` (resets in ${resetIn})` : ''}.`;
            } else if (newState === 'normal' && (prevState === 'low' || prevState === 'exhausted')) {
              alertType = 'restored';
              notifyTitle = `Quota Restored: ${groupName}`;
              notifyBody = `${bucketName} restored (${pct}% available).`;
            }

            if (alertType && this.roomCode) {
              const alertData = { type: 'quota', alertType, groupName, bucketName, percentage: pct, resetIn };
              void this.sendEncrypted({ type: 'event', event: 'quota_alert', data: alertData });
              this.sendPushNotification(
                this.pushPrivacyMode === 'detailed' ? notifyTitle : 'AGY Mobile: Quota Update',
                this.pushPrivacyMode === 'detailed' ? notifyBody : 'Open AGY Mobile to inspect your model quota.',
                alertData
              );
            }
          }
        }
      }
    } catch {}
  }

  private async handleRawMessage(msg: Record<string, unknown>): Promise<void> {
    if (msg.type === 'pong') return;

    if (msg.type === 'system_status') {
      if (typeof msg.mobileClientsCount === 'number') {
        const prevCount = this.lastConnectedMobileCount;
        this.lastConnectedMobileCount = msg.mobileClientsCount;
        if (msg.mobileClientsCount === 0) {
          this.connectedClients.clear();
        } else {
          this.lastMobileActivityTime = Date.now();
          this.lastActivityTime = Date.now();
        }
        const nextStatus = msg.mobileClientsCount > 0 ? 'paired' : 'online';
        if (this.status !== nextStatus) {
          this.setStatus(nextStatus);
        } else if (prevCount !== msg.mobileClientsCount) {
          this.emitStatus();
        }
      }
      return;
    }

    if (msg.type === 'peer_joined') {
      this.lastConnectedMobileCount++;
      this.lastMobileActivityTime = Date.now();
      this.lastActivityTime = Date.now();
      this.scheduleTrajectoryCheck(100);
      void this.sendDeviceInfo();
      if (this.status !== 'paired') {
        this.setStatus('paired');
      } else {
        this.emitStatus();
      }
      return;
    }

    if (msg.type === 'peer_left') {
      this.lastConnectedMobileCount = Math.max(0, this.lastConnectedMobileCount - 1);
      if (typeof msg.cid === 'string' && msg.cid) {
        this.connectedClients.delete(msg.cid);
        for (const [sid, mappedCid] of this.sessionCidMap.entries()) {
          if (mappedCid === msg.cid) {
            this.sessionKeys.delete(sid);
            this.sessionCidMap.delete(sid);
          }
        }
      }
      if (this.lastConnectedMobileCount === 0) {
        this.lastActivityTime = Date.now();
        this.connectedClients.clear();
        this.sessionKeys.clear();
        this.sessionCidMap.clear();
      }
      const nextStatus = this.lastConnectedMobileCount > 0 ? 'paired' : 'online';
      if (this.status !== nextStatus) {
        this.setStatus(nextStatus);
      } else {
        this.emitStatus();
      }
      return;
    }

    if (msg.type === 'e2ee_hello' && typeof msg.sid === 'string' && msg.pub && typeof msg.pub === 'object') {
      try {
        const sid = msg.sid;
        const cid = typeof msg.cid === 'string' ? msg.cid.trim().slice(0, 64) : '';
        const label = String(msg.label || 'Mobile Browser').slice(0, 60);

        if (!cid || !this.deviceKeys.has(cid)) {
          let approved = false;
          if (this.ecdhApprovalHandler) {
            const approvalKey = cid || sid;
            let pending = this.pendingEcdhApprovals.get(approvalKey);
            if (!pending) {
              pending = this.ecdhApprovalHandler({ cid, label }).finally(() => {
                this.pendingEcdhApprovals.delete(approvalKey);
              });
              this.pendingEcdhApprovals.set(approvalKey, pending);
            }
            approved = await pending;
          }
          if (!approved) {
            this.sendControl({
              type: 'e2ee_rejected',
              sid,
              message: 'Connection denied on desktop IDE.',
            });
            return;
          }
        }

        const { privateKey, publicJwk } = await generateEcdhKeyPair();
        const sharedKey = await deriveEcdhSharedKey(privateKey, msg.pub as EcdhPublicJwk);
        if (this.sessionKeys.size >= 16) {
          const oldest = this.sessionKeys.keys().next().value;
          if (oldest) {
            this.sessionKeys.delete(oldest);
            this.sessionCidMap.delete(oldest);
          }
        }
        this.sessionKeys.set(sid, sharedKey);
        if (cid) this.sessionCidMap.set(sid, cid);
        this.sendControl({ type: 'e2ee_welcome', sid, pub: publicJwk });

        if (cid) {
          const deviceKey = this.provisionDeviceKey(cid, label);
          this.connectedClients.set(cid, {
            cid,
            label,
            connectedAt: new Date().toISOString(),
            online: true,
          });
          await this.sendEncrypted({ type: 'provision_key', cid, deviceKey }, sid);
          this.emitStatus();
        }
        void this.sendDeviceInfo(sid);
      } catch {}
      return;
    }

    if (isEncryptedEnvelope(msg)) {
      const sid = typeof msg.sid === 'string' ? msg.sid : undefined;
      const key = this.resolveKeyForSid(sid);
      if (!key) {
        if (sid && sid.startsWith('dev:')) {
          const revokedCid = sid.slice(4);
          if (revokedCid) this.sendControl({ type: 'kick_mobile', cid: revokedCid });
        } else if (sid) {
          this.sendControl({ type: 'e2ee_rekey', sid });
        }
        return;
      }

      let inner: InnerMessage;
      try {
        inner = await decryptJson<InnerMessage>(msg, key);
      } catch {
        return;
      }
      if (inner.type === 'rpc_request') {
        await this.handleRpcRequest(inner, sid);
      } else if (inner.type === 'client_hello' && inner.cid) {
        const label = String(inner.label || 'Mobile Browser').slice(0, 60);
        if (this.connectedClients.size >= 32 && !this.connectedClients.has(inner.cid)) {
          const oldest = this.connectedClients.keys().next().value;
          if (oldest) this.connectedClients.delete(oldest);
        }
        this.connectedClients.set(inner.cid, {
          cid: inner.cid,
          label,
          isPwa: Boolean(inner.isPwa),
          connectedAt: new Date().toISOString(),
          online: true,
        });
        if (!sid) {
          const deviceKey = this.provisionDeviceKey(inner.cid, label, Boolean(inner.isPwa));
          await this.sendEncrypted({ type: 'provision_key', cid: inner.cid, deviceKey }, undefined, true);
          void this.sendDeviceInfo(undefined, true);
        } else {
          if (sid.startsWith('dev:') && this.deviceKeys.has(inner.cid)) {
            this.provisionDeviceKey(inner.cid, label, Boolean(inner.isPwa));
          }
          void this.sendDeviceInfo(sid);
        }
        this.emitStatus();
      }
    }
  }

  private async handleRpcRequest(req: RpcRequestMessage, targetSid?: string): Promise<void> {
    this.lastMobileActivityTime = Date.now();
    this.lastActivityTime = Date.now();
    this.setStatus('paired');
    const { id, method } = req;
    const params: Record<string, any> = req.params || {};

    try {
      let result: unknown;
      switch (method) {
        case 'getAllTrajectories':
        case 'GetAllCascadeTrajectories':
          result = await this.hubClient.getAllTrajectories();
          break;
        case 'getTrajectory':
        case 'GetCascadeTrajectory':
          result = await this.hubClient.getTrajectory(params.cascadeId || params.id);
          break;
        case 'getHubDiagnostics':
          result = await this.hubClient.getHubDiagnostics();
          break;
        case 'listWorkspaces':
          result = await this.hubClient.listWorkspaces();
          break;
        case 'deleteQueuedMessage':
        case 'DeleteQueuedUserInputStep':
          result = await this.hubClient.deleteQueuedMessage(
            params.cascadeId || params.id,
            Number(params.stepIndex ?? params.index)
          );
          break;
        case 'sendUserMessage':
        case 'SendUserCascadeMessage':
          result = await this.hubClient.sendUserMessage(
            params.cascadeId,
            params.text,
            params.images,
            params.model,
            undefined,
            params.audio,
            params.mode
          );
          break;
        case 'startCascade':
        case 'StartCascade':
          result = await this.hubClient.startCascade(
            params.workspaceFolderUri,
            params.prompt,
            params.images,
            params.model,
            params.mode
          );
          break;
        case 'cancelCascade':
        case 'CancelCascade':
          result = await this.hubClient.cancelCascade(params.cascadeId || params.id, params.conversationId);
          break;
        case 'getDiff':
          result = await this.hubClient.getDiff(params.workspacePath, params.cascadeId);
          break;
        case 'getArtifacts':
          result = await this.hubClient.getArtifacts(params.cascadeId);
          break;
        case 'getArtifactMedia':
          result = await this.hubClient.getArtifactMedia(params.path);
          break;
        case 'handleUserInteraction':
        case 'HandleUserInteraction':
          result = await this.hubClient.handleUserInteraction(params);
          break;
        case 'getModels':
          result = await this.hubClient.getModels();
          break;
        case 'getImage':
          result = await this.hubClient.getImage(params.path);
          break;
        case 'getUserQuota':
        case 'RetrieveUserQuotaSummary':
        case 'getUserStatus':
          result = await this.hubClient.getUserQuota();
          break;
        case 'updateConversation':
          result = await this.hubClient.updateConversation(params.conversationId || params.cascadeId, params.annotations || {});
          break;
        case 'deleteConversation':
          result = await this.hubClient.deleteConversation(params.conversationId || params.cascadeId);
          break;
        case 'searchConversations':
          result = await this.hubClient.searchConversations(params.query, params.pageSize);
          break;
        case 'getSlashCatalog':
          result = await this.hubClient.getSlashCatalog();
          break;
        case 'searchWorkspaceFiles':
          result = await this.hubClient.searchWorkspaceFiles(params.query, params.workspacePath, params.limit);
          break;
        case 'readWorkspaceFile':
          result = await this.hubClient.readWorkspaceFile(params.path, params.workspacePath);
          break;
        case 'revertToStep':
          result = await this.hubClient.revertToStep(params.cascadeId, Number(params.stepIndex));
          break;
        case 'sendTerminalInput':
          result = await this.hubClient.sendTerminalInput(params.terminalId, String(params.input ?? ''));
          break;
        case 'gitStage':
          result = await this.hubClient.gitStage(params.workspacePath, params.cascadeId, params.files);
          break;
        case 'gitUnstage':
          result = await this.hubClient.gitUnstage(params.workspacePath, params.cascadeId, params.files);
          break;
        case 'gitDiscard':
          result = await this.hubClient.gitDiscard(params.workspacePath, params.cascadeId, params.file, Boolean(params.untracked));
          break;
        case 'gitCommit':
          result = await this.hubClient.gitCommit(params.workspacePath, params.cascadeId, params.message);
          break;
        case 'gitListBranches':
          result = await this.hubClient.gitListBranches(params.workspacePath, params.cascadeId);
          break;
        case 'gitCheckout':
          result = await this.hubClient.gitCheckout(params.workspacePath, params.cascadeId, params.branch);
          break;
        case 'generateCommitMessage':
          result = await this.hubClient.generateCommitMessage(params.workspacePath, params.cascadeId);
          break;
        case 'getEcosystemState':
          result = await this.hubClient.getEcosystemState();
          break;
        case 'toggleMcpServer':
          result = await this.hubClient.toggleMcpServer(params.serverName, Boolean(params.enabled));
          break;
        case 'refreshMcpServers':
          result = await this.hubClient.refreshMcpServers();
          break;
        default:
          throw new Error(`Unsupported RPC method: ${String(method)}`);
      }

      await this.sendEncrypted({ type: 'rpc_response', id, result }, targetSid);
    } catch (err: any) {
      await this.sendEncrypted(
        {
          type: 'rpc_response',
          id,
          error: {
            code: 'RPC_ERROR',
            message: err?.message || 'RPC invocation failed',
          },
        },
        targetSid
      );
    }
  }

  private sendControl(obj: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  private async sendEncrypted(msg: InnerMessage, targetSid?: string, sharedOnly = false): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    if (sharedOnly) {
      try {
        const envelope = await encryptJson(msg, this.e2eeKey);
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify(envelope));
        }
      } catch {}
      return;
    }

    if (targetSid) {
      const key = this.resolveKeyForSid(targetSid);
      if (!key) return;
      try {
        const envelope = await encryptJson(msg, key, targetSid);
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify(envelope));
        }
      } catch {}
      return;
    }

    const targets = new Map<string, string>();
    let needsShared = this.connectedClients.size === 0;
    for (const cid of this.connectedClients.keys()) {
      const dev = this.deviceKeys.get(cid);
      if (dev) {
        targets.set(`dev:${cid}`, dev.key);
      } else {
        needsShared = true;
      }
    }
    for (const [sid, sessionKey] of this.sessionKeys.entries()) {
      targets.set(sid, sessionKey);
    }

    if (needsShared) {
      try {
        const envelope = await encryptJson(msg, this.e2eeKey);
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify(envelope));
        }
      } catch {}
    }

    for (const [sid, key] of targets.entries()) {
      try {
        const envelope = await encryptJson(msg, key, sid);
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify(envelope));
        }
      } catch {}
    }
  }
}
