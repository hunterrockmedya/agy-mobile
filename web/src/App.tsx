import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Menu, Monitor, Gauge, X, ShieldCheck, Clock, RotateCw } from 'lucide-react';
import type { DeviceInfo, PairingPayload, SavedDevice, TrajectorySummary } from '@agy-mobile/shared';
import { AgyBridgeClient, type ClientConnectionState } from './lib/bridgeClient';
import {
  getActiveDeviceId,
  importPairingFromCurrentUrl,
  loadDevices,
  removeDevice,
  setActiveDeviceId,
  updateDeviceKey,
  upsertDeviceFromPairing,
} from './lib/devices';
import { useI18n } from './lib/i18n';
import { AgyLogo } from './components/AgyLogo';
import { PairingModal } from './components/PairingModal';
import { DeviceSwitcher } from './components/DeviceSwitcher';
import { DrawerMenu } from './components/DrawerMenu';
import { QuotaSheet } from './components/QuotaSheet';
import { SessionList } from './components/SessionList';
import { ChatView } from './components/ChatView';
import { SettingsView } from './components/SettingsView';
import { EcosystemSheet } from './components/EcosystemSheet';

export function App() {
  const { t } = useI18n();
  const clientRef = useRef<AgyBridgeClient | null>(null);
  if (!clientRef.current) clientRef.current = new AgyBridgeClient();
  const client = clientRef.current;

  const [devices, setDevices] = useState<SavedDevice[]>(() => loadDevices());
  const [activeId, setActiveId] = useState<string | null>(() => getActiveDeviceId(loadDevices()));
  const [connState, setConnState] = useState<ClientConnectionState>('disconnected');
  const [connError, setConnError] = useState('');
  const [deviceInfo, setDeviceInfo] = useState<DeviceInfo | null>(null);

  const [sessions, setSessions] = useState<TrajectorySummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(() => {
    const sp = new URLSearchParams(window.location.search);
    return sp.get('session');
  });

  const [pairingOpen, setPairingOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [quotaOpen, setQuotaOpen] = useState(false);
  const [ecosystemOpen, setEcosystemOpen] = useState(false);
  const [revokedNotice, setRevokedNotice] = useState('');
  const [approvalSecLeft, setApprovalSecLeft] = useState(45);

  const activeDevice = useMemo(
    () => devices.find((d) => d.id === activeId) || null,
    [devices, activeId]
  );

  useEffect(() => {
    const imported = importPairingFromCurrentUrl();
    if (imported) {
      const { devices: next, active } = upsertDeviceFromPairing(loadDevices(), imported);
      setDevices(next);
      setActiveId(active.id);
    }

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
      navigator.serviceWorker.addEventListener('message', (ev) => {
        if (ev.data?.type === 'OPEN_SESSION' && ev.data?.data?.trajectoryId) {
          setSelectedSessionId(String(ev.data.data.trajectoryId));
        }
      });
    }
  }, []);

  const fetchSessions = async () => {
    if (client.getState().state !== 'paired') return;
    setLoadingSessions(true);
    try {
      const res = await client.rpc<{ trajectorySummaries?: Record<string, TrajectorySummary> }>(
        'getAllTrajectories'
      );
      setConnError('');
      setSessions(Object.values(res?.trajectorySummaries || {}));
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg !== 'Connection reset' && msg !== 'Disconnected') {
        setConnError(msg || 'Failed to load sessions.');
      }
    } finally {
      setLoadingSessions(false);
    }
  };

  useEffect(() => {
    const unsubState = client.onStateChange((st, err) => {
      setConnState(st);
      setConnError(err);
      if (st === 'paired') {
        void fetchSessions();
      }
    });
    const unsubInfo = client.onDeviceInfo(setDeviceInfo);
    const unsubEvent = client.onEvent((ev) => {
      if (ev.event === 'trajectory_updated' || ev.event === 'trajectory_status_changed') {
        setSessions((prev) => {
          const cid = String(ev.data.cascadeId || '');
          const idx = prev.findIndex((s) => s.trajectoryId === cid || s.conversationId === cid);
          if (idx < 0) {
            void fetchSessions();
            return prev;
          }
          const next = prev.slice();
          next[idx] = {
            ...next[idx],
            status: String(ev.data.status || next[idx].status),
            stepCount: Number(ev.data.stepCount ?? next[idx].stepCount),
            currentStep: String(ev.data.currentStep ?? ''),
            lastModifiedTime: new Date().toISOString(),
          };
          return next;
        });
      }
    });
    const unsubKey = client.onKeyProvisioned((deviceId, deviceKey) => {
      setDevices((prev) => updateDeviceKey(prev, deviceId, deviceKey));
    });
    return () => {
      unsubState();
      unsubInfo();
      unsubEvent();
      unsubKey();
    };
  }, []);

  useEffect(() => {
    if (!activeDevice) {
      client.disconnect();
      setSessions([]);
      return;
    }
    client.connect(activeDevice);
    return () => {
      client.disconnect();
    };
  }, [
    activeDevice?.id,
    activeDevice?.roomCode,
    activeDevice?.roomPin,
    activeDevice?.serverUrl,
    activeDevice?.accessToken,
  ]);

  useEffect(() => {
    if (connState !== 'kicked' || !activeId) return;
    const kickedDevice = devices.find((d) => d.id === activeId);
    const label = deviceInfo?.desktopName || kickedDevice?.name;
    setRevokedNotice(label ? `${label} — ${t('deviceRevokedNotice')}` : t('deviceRevokedNotice'));
    const { devices: next, nextActiveId } = removeDevice(devices, activeId);
    setDevices(next);
    setActiveId(nextActiveId);
    setSelectedSessionId(null);
  }, [connState, activeId]);

  useEffect(() => {
    if (connState !== 'awaiting_approval') return;
    const update = () => {
      const deadline = client.getApprovalDeadline();
      const ms = deadline ? Math.max(0, deadline - Date.now()) : 0;
      setApprovalSecLeft(Math.ceil(ms / 1000));
    };
    update();
    const id = window.setInterval(update, 250);
    return () => window.clearInterval(id);
  }, [connState, client]);

  const handlePaired = (payload: PairingPayload) => {
    setRevokedNotice('');
    const { devices: next, active } = upsertDeviceFromPairing(devices, payload);
    setDevices(next);
    setActiveId(active.id);
    setPairingOpen(false);
    client.connect(active);
  };

  const handleSelectDevice = (id: string) => {
    setActiveDeviceId(id);
    setActiveId(id);
    setSelectedSessionId(null);
  };

  const handleRemoveDevice = (id: string) => {
    const { devices: next, nextActiveId } = removeDevice(devices, id);
    setDevices(next);
    setActiveId(nextActiveId);
    setSelectedSessionId(null);
  };

  const statusDotClass = (() => {
    switch (connState) {
      case 'paired':
        return 'bg-emerald-400';
      case 'connecting':
      case 'awaiting_approval':
        return 'bg-amber-400 animate-pulse';
      case 'desktop_offline':
        return 'bg-slate-400';
      default:
        return 'bg-red-400';
    }
  })();

  if (!activeDevice) {
    return (
      <PairingModal
        open={true}
        canDismiss={false}
        notice={revokedNotice}
        onDismissNotice={() => setRevokedNotice('')}
        onPaired={handlePaired}
      />
    );
  }

  const selectedSummary = selectedSessionId
    ? sessions.find((s) => s.trajectoryId === selectedSessionId || s.conversationId === selectedSessionId)
    : undefined;

  const hostLabel = deviceInfo?.desktopName || activeDevice.name;

  return (
    <div className="h-full bg-[#0A0B0D] text-slate-100 overflow-hidden lg:grid lg:grid-cols-[380px_1fr]">
      {revokedNotice && (
        <div className="fixed top-3 left-1/2 -translate-x-1/2 z-50 w-[min(92vw,420px)] px-3.5 py-2.5 rounded-2xl bg-[#1A1612]/95 border border-amber-500/45 shadow-xl text-amber-200 text-xs flex items-center justify-between gap-2 backdrop-blur">
          <span>{revokedNotice}</span>
          <button
            type="button"
            onClick={() => setRevokedNotice('')}
            className="text-amber-300/80 hover:text-amber-100 shrink-0"
            aria-label="Dismiss"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      {/* Left Column (Home / Session List) */}
      <div
        className={`flex flex-col h-full overflow-hidden lg:border-r lg:border-white/[0.08] ${
          selectedSessionId ? 'hidden lg:flex' : 'flex'
        }`}
      >
        <header className="shrink-0 bg-[#0A0B0D] px-4 py-2.5 flex items-center justify-between gap-2 safe-top">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="w-10 h-10 rounded-full bg-[#1C1E22] border border-white/[0.06] text-slate-200 hover:text-white flex items-center justify-center"
              aria-label={t('settings')}
            >
              <Menu className="w-4 h-4" />
            </button>
            <AgyLogo size={24} />
          </div>

          <button
            type="button"
            onClick={() => setSwitcherOpen(true)}
            className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#16181C] border border-white/10 hover:border-white/20 text-xs font-medium text-white max-w-[190px] transition"
            title={t('switchPc')}
          >
            <span className={`w-2 h-2 rounded-full shrink-0 ${statusDotClass}`} />
            <Monitor className="w-3.5 h-3.5 text-slate-300 shrink-0" />
            <span className="truncate">{hostLabel}</span>
          </button>

          <button
            type="button"
            onClick={() => setQuotaOpen(true)}
            className="w-10 h-10 rounded-full bg-[#1C1E22] border border-white/[0.06] text-slate-200 hover:text-white flex items-center justify-center"
            aria-label={t('quota')}
            title={t('quota')}
          >
            <Gauge className="w-4 h-4" />
          </button>
        </header>

        {connError && (
          <div className="mx-4 mb-1 px-3 py-2 rounded-xl bg-red-500/15 border border-red-500/30 text-xs text-red-200 space-y-2">
            <div>{connError}</div>
            {!activeDevice.e2eeKey && connState === 'error' && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => client.reconnect()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/30 border border-red-400/30 text-[11px] font-medium text-red-100 transition"
                >
                  <RotateCw className="w-3 h-3" />
                  {t('retryConnect')}
                </button>
                <button
                  type="button"
                  onClick={() => handleRemoveDevice(activeDevice.id)}
                  className="inline-flex items-center px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] border border-white/10 text-[11px] font-medium text-slate-200 transition"
                >
                  {t('cancel')}
                </button>
              </div>
            )}
          </div>
        )}

        <div className="flex-1 overflow-hidden">
          {connState === 'awaiting_approval' ? (
            <div className="p-5 h-full flex items-center justify-center">
              <div className="w-full max-w-sm rounded-2xl bg-[#16181C] border border-amber-500/30 p-5 text-center space-y-4 shadow-xl">
                <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-300">
                  <ShieldCheck className="w-6 h-6 animate-pulse" />
                </div>
                <div className="space-y-1.5">
                  <h2 className="text-base font-semibold text-white">{t('awaitingApprovalTitle')}</h2>
                  <p className="text-xs text-slate-300 leading-relaxed">{t('awaitingApprovalDesc')}</p>
                </div>
                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="inline-flex items-center gap-1.5 text-slate-300">
                      <Clock className="w-3.5 h-3.5 text-amber-300" />
                      {t('awaitingApprovalTimer')}
                    </span>
                    <span className="font-mono font-semibold text-amber-200 tabular-nums">
                      {approvalSecLeft}s
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
                    <div
                      className="h-full bg-amber-400 transition-all duration-300"
                      style={{ width: `${Math.min(100, Math.max(0, (approvalSecLeft / 45) * 100))}%` }}
                    />
                  </div>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">{t('awaitingApprovalOnceHint')}</p>
                <button
                  type="button"
                  onClick={() => handleRemoveDevice(activeDevice.id)}
                  className="w-full py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] border border-white/10 text-xs font-medium text-slate-200 transition"
                >
                  {t('cancel')}
                </button>
              </div>
            </div>
          ) : (
            <SessionList
              client={client}
              sessions={sessions}
              loading={loadingSessions}
              connecting={connState === 'connecting'}
              selectedSessionId={selectedSessionId}
              onSelectSession={setSelectedSessionId}
              onRefresh={() => void fetchSessions()}
              onSessionUpdated={(id, patch) => {
                setSessions((prev) =>
                  prev.map((s) =>
                    s.trajectoryId === id || s.conversationId === id ? { ...s, ...patch } : s
                  )
                );
              }}
              onSessionDeleted={(id) => {
                setSessions((prev) =>
                  prev.filter((s) => s.trajectoryId !== id && s.conversationId !== id)
                );
                if (selectedSessionId === id) setSelectedSessionId(null);
              }}
            />
          )}
        </div>
      </div>

      {/* Right Column (Active Chat on Mobile or Desktop Split-Pane) */}
      <div className={`h-full overflow-hidden ${selectedSessionId ? 'flex flex-col' : 'hidden lg:flex lg:flex-col'}`}>
        {selectedSessionId ? (
          <ChatView
            client={client}
            cascadeId={selectedSessionId}
            summary={selectedSummary}
            onBack={() => setSelectedSessionId(null)}
            onOpenSession={(id) => {
              setSelectedSessionId(id);
              void fetchSessions();
            }}
            onOpenQuota={() => setQuotaOpen(true)}
          />
        ) : (
          <div className="h-full flex flex-col items-center justify-center p-8 text-center space-y-3 bg-[#0A0B0D]">
            <AgyLogo size={48} className="opacity-80" />
            <p className="text-sm text-slate-400 max-w-xs">{t('selectConversationHint')}</p>
          </div>
        )}
      </div>

      <DrawerMenu open={drawerOpen} onClose={() => setDrawerOpen(false)}>
        <SettingsView
          client={client}
          activeDevice={activeDevice}
          devices={devices}
          deviceInfo={deviceInfo}
          onSelectDevice={(id) => {
            handleSelectDevice(id);
            setDrawerOpen(false);
          }}
          onRemoveDevice={handleRemoveDevice}
          onOpenPairing={() => {
            setDrawerOpen(false);
            setPairingOpen(true);
          }}
          onOpenEcosystem={() => {
            setDrawerOpen(false);
            setEcosystemOpen(true);
          }}
        />
      </DrawerMenu>

      <EcosystemSheet
        open={ecosystemOpen}
        onClose={() => setEcosystemOpen(false)}
        client={client}
      />

      <QuotaSheet
        open={quotaOpen}
        onClose={() => setQuotaOpen(false)}
        client={client}
        deviceInfo={deviceInfo}
      />

      <PairingModal
        open={pairingOpen}
        canDismiss={true}
        onClose={() => setPairingOpen(false)}
        onPaired={handlePaired}
      />

      <DeviceSwitcher
        open={switcherOpen}
        devices={devices}
        activeDeviceId={activeId}
        onClose={() => setSwitcherOpen(false)}
        onSelect={handleSelectDevice}
        onRemove={handleRemoveDevice}
        onAddNew={() => setPairingOpen(true)}
      />
    </div>
  );
}

export default App;
