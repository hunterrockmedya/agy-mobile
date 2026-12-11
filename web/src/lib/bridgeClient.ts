import {
  decryptJson,
  deriveEcdhSharedKey,
  encryptJson,
  generateEcdhKeyPair,
  isEncryptedEnvelope,
  toWsUrl,
  type BridgeEventMessage,
  type DeviceInfo,
  type EcdhPublicJwk,
  type InnerMessage,
  type SavedDevice,
} from '@agy-mobile/shared';

export type ClientConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'awaiting_approval'
  | 'desktop_offline'
  | 'paired'
  | 'kicked'
  | 'error';

const APPROVAL_TIMEOUT_MS = 45000;

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: number;
}

function detectClientInfo(): { label: string; isPwa: boolean } {
  if (typeof navigator === 'undefined') {
    return { label: 'Mobile Browser', isPwa: false };
  }
  const ua = navigator.userAgent || '';
  let device = 'Browser';
  if (/iPhone/i.test(ua)) device = 'iPhone';
  else if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) device = 'iPad';
  else if (/Android/i.test(ua)) device = 'Android';
  else if (/Windows/i.test(ua)) device = 'Windows';
  else if (/Macintosh|Mac OS X/i.test(ua)) device = 'macOS';
  else if (/Linux/i.test(ua)) device = 'Linux';

  let browser = '';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/Firefox|FxiOS/i.test(ua)) browser = 'Firefox';
  else if (/CriOS/i.test(ua)) browser = 'Chrome';
  else if (/Chrome/i.test(ua) && !/Edg/i.test(ua)) browser = 'Chrome';
  else if (/Safari/i.test(ua) && !/Chrome|Chromium|CriOS/i.test(ua)) browser = 'Safari';

  const label = browser ? `${device} · ${browser}` : device;
  const isPwa = Boolean(
    (typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches) ||
      (navigator as unknown as { standalone?: boolean }).standalone === true
  );
  return { label, isPwa };
}

export class AgyBridgeClient {
  private ws: WebSocket | null = null;
  private device: SavedDevice | null = null;
  private state: ClientConnectionState = 'disconnected';
  private errorMessage = '';
  private deviceInfo: DeviceInfo | null = null;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private reconnectAttempt = 0;
  private manualClose = false;
  private readonly clientId: string;
  private clientHelloSent = false;
  private ecdhSid: string | null = null;
  private ecdhPrivateKey: CryptoKey | null = null;
  private ecdhSessionKey = '';
  private ecdhRetryTimer: number | null = null;
  private ecdhTimeoutTimer: number | null = null;
  private approvalDeadlineMs: number | null = null;
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly stateListeners = new Set<(state: ClientConnectionState, err: string) => void>();
  private readonly eventListeners = new Set<(ev: BridgeEventMessage) => void>();
  private readonly deviceInfoListeners = new Set<(info: DeviceInfo | null) => void>();
  private readonly keyProvisionedListeners = new Set<(deviceId: string, deviceKey: string) => void>();

  constructor() {
    let persistedId = '';
    try {
      persistedId = localStorage.getItem('agy_mobile_client_id_v1') || '';
    } catch {}
    if (/^[a-f0-9]{8,32}$/i.test(persistedId)) {
      this.clientId = persistedId;
    } else {
      const idBytes = new Uint8Array(8);
      if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
        globalThis.crypto.getRandomValues(idBytes);
      }
      this.clientId = Array.from(idBytes)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      try {
        localStorage.setItem('agy_mobile_client_id_v1', this.clientId);
      } catch {}
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && this.device && !this.manualClose) {
          if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            this.reconnectAttempt = 0;
            this.openSocket();
          }
        }
      });
    }
  }

  getState(): { state: ClientConnectionState; error: string } {
    return { state: this.state, error: this.errorMessage };
  }

  getDeviceInfo(): DeviceInfo | null {
    return this.deviceInfo;
  }

  getApprovalDeadline(): number | null {
    return this.approvalDeadlineMs;
  }

  getActiveE2EEKey(): string {
    return this.device?.e2eeKey || this.ecdhSessionKey;
  }

  private getActiveSid(): string | undefined {
    if (this.device?.keyMode === 'device' && this.device.e2eeKey) {
      return `dev:${this.clientId}`;
    }
    if (this.device?.e2eeKey) return undefined;
    return this.ecdhSid || undefined;
  }

  onKeyProvisioned(fn: (deviceId: string, deviceKey: string) => void): () => void {
    this.keyProvisionedListeners.add(fn);
    return () => this.keyProvisionedListeners.delete(fn);
  }

  onStateChange(fn: (state: ClientConnectionState, err: string) => void): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  onEvent(fn: (ev: BridgeEventMessage) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onDeviceInfo(fn: (info: DeviceInfo | null) => void): () => void {
    this.deviceInfoListeners.add(fn);
    return () => this.deviceInfoListeners.delete(fn);
  }

  private setState(state: ClientConnectionState, err = ''): void {
    this.state = state;
    this.errorMessage = err;
    this.stateListeners.forEach((fn) => fn(state, err));
  }

  private clearEcdhTimers(): void {
    this.approvalDeadlineMs = null;
    if (this.ecdhRetryTimer !== null) {
      window.clearTimeout(this.ecdhRetryTimer);
      this.ecdhRetryTimer = null;
    }
    if (this.ecdhTimeoutTimer !== null) {
      window.clearTimeout(this.ecdhTimeoutTimer);
      this.ecdhTimeoutTimer = null;
    }
  }

  private resetEcdh(): void {
    this.clearEcdhTimers();
    this.ecdhSid = null;
    this.ecdhPrivateKey = null;
    this.ecdhSessionKey = '';
    this.clientHelloSent = false;
  }

  private async sendClientHello(ws: WebSocket): Promise<void> {
    if (this.clientHelloSent || this.ws !== ws || ws.readyState !== WebSocket.OPEN || !this.device) {
      return;
    }
    const activeKey = this.getActiveE2EEKey();
    if (!activeKey) return;
    this.clientHelloSent = true;
    try {
      const { label, isPwa } = detectClientInfo();
      const sid = this.getActiveSid();
      const env = await encryptJson(
        { type: 'client_hello', cid: this.clientId, label, isPwa },
        activeKey,
        sid
      );
      if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(env));
      }
    } catch {
      this.clientHelloSent = false;
    }
  }

  private async startEcdhHandshake(ws: WebSocket): Promise<void> {
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
    this.clearEcdhTimers();
    const rand = new Uint8Array(8);
    globalThis.crypto.getRandomValues(rand);
    const sid = Array.from(rand)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    this.ecdhSid = sid;
    this.ecdhSessionKey = '';
    try {
      const { privateKey, publicJwk } = await generateEcdhKeyPair();
      if (this.ws !== ws || this.ecdhSid !== sid || ws.readyState !== WebSocket.OPEN) return;
      this.ecdhPrivateKey = privateKey;
      const { label } = detectClientInfo();
      const helloJson = JSON.stringify({
        type: 'e2ee_hello',
        sid,
        cid: this.clientId,
        label,
        pub: publicJwk,
      });
      ws.send(helloJson);
      this.approvalDeadlineMs = Date.now() + APPROVAL_TIMEOUT_MS;
      this.setState('awaiting_approval');

      this.ecdhRetryTimer = window.setTimeout(() => {
        if (this.ws === ws && this.ecdhSid === sid && !this.ecdhSessionKey && ws.readyState === WebSocket.OPEN) {
          ws.send(helloJson);
        }
      }, 15000);

      this.ecdhTimeoutTimer = window.setTimeout(() => {
        if (this.ws === ws && this.ecdhSid === sid && !this.ecdhSessionKey) {
          this.clearEcdhTimers();
          this.setState(
            'error',
            'Desktop approval timed out. Click Allow in Antigravity IDE or pair via QR.'
          );
        }
      }, APPROVAL_TIMEOUT_MS);
    } catch {
      this.resetEcdh();
      this.setState('error', 'Failed to initialize E2EE key exchange.');
    }
  }

  connect(device: SavedDevice): void {
    if (
      !this.manualClose &&
      this.device &&
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) &&
      this.device.id === device.id &&
      this.device.roomCode === device.roomCode &&
      this.device.roomPin === device.roomPin &&
      this.device.serverUrl === device.serverUrl &&
      this.device.e2eeKey === device.e2eeKey &&
      this.device.keyMode === device.keyMode &&
      (this.device.accessToken || '') === (device.accessToken || '')
    ) {
      return;
    }
    this.disconnect();
    this.device = device;
    this.manualClose = false;
    this.reconnectAttempt = 0;
    this.deviceInfo = null;
    this.deviceInfoListeners.forEach((fn) => fn(null));
    this.openSocket();
  }

  reconnect(): void {
    if (!this.device) return;
    const dev = this.device;
    this.disconnect();
    this.connect(dev);
  }

  private rejectPendingRpcs(message: string): void {
    for (const [id, p] of this.pendingRpcs) {
      window.clearTimeout(p.timer);
      p.reject(new Error(message));
      this.pendingRpcs.delete(id);
    }
  }

  disconnect(): void {
    this.manualClose = true;
    this.clearTimers();
    this.resetEcdh();
    this.rejectPendingRpcs('Disconnected');
    if (this.ws) {
      const s = this.ws;
      this.ws = null;
      try {
        s.close(1000, 'Client switch');
      } catch {}
    }
    this.setState('disconnected');
  }

  private clearTimers(): void {
    this.clearEcdhTimers();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private openSocket(): void {
    if (!this.device || this.manualClose) return;
    this.clearTimers();
    this.resetEcdh();
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.setState('connecting');
    const wsBase = toWsUrl(this.device.serverUrl);
    const ws = new WebSocket(`${wsBase}/ws`);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws || !this.device) return;
      ws.send(
        JSON.stringify({
          type: 'auth',
          role: 'mobile',
          room: this.device.roomCode,
          pin: this.device.roomPin,
          ...(this.device.accessToken ? { token: this.device.accessToken } : {}),
          cid: this.clientId,
        })
      );
      this.reconnectAttempt = 0;
      this.pingTimer = window.setInterval(() => {
        if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 30000);
    };

    ws.onmessage = async (event) => {
      if (this.ws !== ws || !this.device) return;
      let msg: any;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (msg.type === 'pong') return;
      if (msg.type === 'system_status') {
        if (!msg.desktopConnected) {
          this.resetEcdh();
          this.setState('desktop_offline');
        } else if (this.device.e2eeKey) {
          this.setState('paired');
          void this.sendClientHello(ws);
        } else if (this.ecdhSessionKey) {
          this.setState('paired');
          void this.sendClientHello(ws);
        } else if (!this.ecdhSid) {
          void this.startEcdhHandshake(ws);
        }
        return;
      }
      if (msg.type === 'peer_left' && msg.role === 'desktop') {
        this.resetEcdh();
        this.setState('desktop_offline');
        return;
      }
      if (msg.type === 'error') {
        this.setState('error', msg.message || 'Relay error');
        return;
      }

      if (msg.type === 'e2ee_rekey') {
        if (!this.device.e2eeKey && msg.sid === this.ecdhSid) {
          void this.startEcdhHandshake(ws);
        }
        return;
      }

      if (msg.type === 'e2ee_rejected') {
        if (!this.device.e2eeKey && msg.sid === this.ecdhSid) {
          this.clearEcdhTimers();
          this.manualClose = true;
          try {
            ws.close(1000, 'ECDH denied');
          } catch {}
          this.setState('error', msg.message || 'Connection denied on desktop IDE.');
        }
        return;
      }

      if (msg.type === 'e2ee_welcome') {
        if (
          !this.device.e2eeKey &&
          msg.sid === this.ecdhSid &&
          this.ecdhPrivateKey &&
          msg.pub &&
          typeof msg.pub === 'object'
        ) {
          try {
            this.ecdhSessionKey = await deriveEcdhSharedKey(
              this.ecdhPrivateKey,
              msg.pub as EcdhPublicJwk
            );
            this.clearEcdhTimers();
            this.setState('paired');
            void this.sendClientHello(ws);
          } catch {
            this.resetEcdh();
            this.setState('error', 'E2EE key agreement failed.');
          }
        }
        return;
      }

      if (isEncryptedEnvelope(msg)) {
        const expectedDevSid = `dev:${this.clientId}`;
        let activeKey = '';
        if (msg.sid === expectedDevSid && this.device.keyMode === 'device' && this.device.e2eeKey) {
          activeKey = this.device.e2eeKey;
        } else if (!msg.sid && this.device.e2eeKey && this.device.keyMode !== 'device') {
          activeKey = this.device.e2eeKey;
        } else if (msg.sid && this.ecdhSid && msg.sid === this.ecdhSid && this.ecdhSessionKey) {
          activeKey = this.ecdhSessionKey;
        } else {
          return;
        }

        let inner: InnerMessage;
        try {
          inner = await decryptJson<InnerMessage>(msg, activeKey);
        } catch {
          this.setState('error', 'E2EE decryption failed. Check your pairing key.');
          return;
        }

        if (inner.type === 'provision_key') {
          if (inner.cid === this.clientId && typeof inner.deviceKey === 'string' && inner.deviceKey.length >= 40) {
            this.device = { ...this.device, e2eeKey: inner.deviceKey, keyMode: 'device' };
            const devId = this.device.id;
            const devKey = inner.deviceKey;
            this.keyProvisionedListeners.forEach((fn) => fn(devId, devKey));
          }
        } else if (inner.type === 'device_info') {
          this.deviceInfo = {
            desktopName: inner.desktopName,
            platform: inner.platform,
            battery: inner.battery,
          };
          this.deviceInfoListeners.forEach((fn) => fn(this.deviceInfo));
        } else if (inner.type === 'event') {
          this.eventListeners.forEach((fn) => fn(inner));
        } else if (inner.type === 'rpc_response') {
          const pending = this.pendingRpcs.get(inner.id);
          if (pending) {
            window.clearTimeout(pending.timer);
            this.pendingRpcs.delete(inner.id);
            if (inner.error) pending.reject(new Error(inner.error.message || 'RPC error'));
            else pending.resolve(inner.result);
          }
        }
      }
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearTimers();
      this.resetEcdh();
      this.rejectPendingRpcs('Connection reset');
      if (this.manualClose) return;

      if (ev.code === 4008) {
        this.manualClose = true;
        this.setState('kicked', ev.reason || 'Disconnected by desktop IDE.');
        return;
      }
      if (ev.code === 4001 || ev.code === 4003 || ev.code === 4029) {
        this.setState('error', ev.reason || `Auth error (${ev.code})`);
        return;
      }
      if (ev.code === 4004) {
        this.setState('desktop_offline', ev.reason || 'Desktop offline');
      } else {
        this.setState('disconnected', ev.reason || '');
      }

      const delay = Math.min(15000, 1500 * Math.pow(1.4, Math.min(this.reconnectAttempt, 6)));
      this.reconnectAttempt++;
      this.reconnectTimer = window.setTimeout(() => this.openSocket(), delay);
    };

    ws.onerror = () => {
      // onclose handles reconnection
    };
  }

  async rpc<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<T> {
    const activeKey = this.getActiveE2EEKey();
    if (!this.device || !this.ws || this.ws.readyState !== WebSocket.OPEN || !activeKey) {
      throw new Error('Not connected to desktop IDE');
    }
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    const sid = this.getActiveSid();
    const envelope = await encryptJson({ type: 'rpc_request', id, method, params }, activeKey, sid);

    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`RPC ${method} timed out`));
      }, timeoutMs);

      this.pendingRpcs.set(id, { resolve, reject, timer });
      this.ws!.send(JSON.stringify(envelope));
    });
  }
}
