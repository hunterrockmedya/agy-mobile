import React, { useEffect, useState } from 'react';
import { Bell, BatteryCharging, Battery, Cpu, ShieldCheck, RefreshCw, Plus, Globe, Blocks, ChevronRight, Mail } from 'lucide-react';
import {
  keyFingerprint,
  type DeviceInfo,
  type HubDiagnostics,
  type SavedDevice,
  type UserQuotaResult,
} from '@agy-mobile/shared';
import type { AgyBridgeClient } from '../lib/bridgeClient';
import { useI18n } from '../lib/i18n';
import { formatQuotaReset } from '../lib/quota';
import {
  getPushStatus,
  isIosNonStandalone,
  isPushSupported,
  subscribeToPush,
  unsubscribeFromPush,
} from '../lib/push';

interface SettingsViewProps {
  client: AgyBridgeClient;
  activeDevice: SavedDevice | null;
  devices: SavedDevice[];
  deviceInfo: DeviceInfo | null;
  onSelectDevice: (id: string) => void;
  onRemoveDevice: (id: string) => void;
  onOpenPairing: () => void;
  onOpenEcosystem?: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  client,
  activeDevice,
  devices,
  deviceInfo,
  onSelectDevice,
  onRemoveDevice,
  onOpenPairing,
  onOpenEcosystem,
}) => {
  const { locale, setLocale, t } = useI18n();
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushError, setPushError] = useState('');
  const [quota, setQuota] = useState<UserQuotaResult | null>(null);
  const [loadingQuota, setLoadingQuota] = useState(false);
  const [diag, setDiag] = useState<HubDiagnostics | null>(null);
  const [fingerprint, setFingerprint] = useState('--------');

  useEffect(() => {
    void getPushStatus().then(setPushEnabled);
  }, [activeDevice?.id]);

  useEffect(() => {
    const refreshFingerprint = () => {
      const k = activeDevice?.e2eeKey || client.getActiveE2EEKey();
      if (!k) {
        setFingerprint('--------');
        return;
      }
      void keyFingerprint(k).then(setFingerprint).catch(() => setFingerprint('--------'));
    };
    refreshFingerprint();
    return client.onStateChange(() => refreshFingerprint());
  }, [activeDevice?.e2eeKey, activeDevice?.id]);

  const loadQuota = async () => {
    if (!activeDevice) return;
    setLoadingQuota(true);
    try {
      const res = await client.rpc<UserQuotaResult>('getUserQuota');
      setQuota(res);
    } catch {
      setQuota(null);
    } finally {
      setLoadingQuota(false);
    }
  };

  useEffect(() => {
    if (client.getState().state === 'paired') {
      void loadQuota();
    }
  }, [activeDevice?.id]);

  const togglePush = async () => {
    if (!activeDevice) return;
    setPushBusy(true);
    setPushError('');
    try {
      if (pushEnabled) {
        await unsubscribeFromPush(activeDevice);
        setPushEnabled(false);
      } else {
        await subscribeToPush(activeDevice);
        setPushEnabled(true);
      }
    } catch (err: any) {
      setPushError(err?.message || 'Push error');
    } finally {
      setPushBusy(false);
    }
  };

  const runDiagnostics = async () => {
    try {
      const res = await client.rpc<HubDiagnostics>('getHubDiagnostics');
      setDiag(res);
    } catch {}
  };

  return (
    <div className="p-4 space-y-3.5 overflow-y-auto h-full safe-bottom">
      {/* Language */}
      <div className="bg-[#141518] border border-white/[0.08] rounded-2xl p-3.5 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <Globe className="w-4 h-4 text-blue-400" />
          <span className="text-sm font-medium text-white">{t('language')}</span>
        </div>
        <div className="flex gap-1 bg-[#0B0C0E] p-1 rounded-full border border-white/[0.08]">
          <button
            type="button"
            onClick={() => setLocale('tr')}
            className={`px-3 py-1 rounded-full text-xs font-medium ${
              locale === 'tr' ? 'bg-[#2563EB] text-white' : 'text-slate-400'
            }`}
          >
            TR
          </button>
          <button
            type="button"
            onClick={() => setLocale('en')}
            className={`px-3 py-1 rounded-full text-xs font-medium ${
              locale === 'en' ? 'bg-[#2563EB] text-white' : 'text-slate-400'
            }`}
          >
            EN
          </button>
        </div>
      </div>

      {/* Web Push */}
      <div className="bg-[#141518] border border-white/[0.08] rounded-2xl p-3.5 space-y-2.5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <Bell className="w-4 h-4 text-blue-400 shrink-0 mt-0.5" />
            <div>
              <div className="text-sm font-medium text-white">{t('pushNotifications')}</div>
              <div className="text-xs text-slate-400">{t('pushDesc')}</div>
            </div>
          </div>
          {isPushSupported() && activeDevice && (
            <button
              type="button"
              disabled={pushBusy}
              onClick={() => void togglePush()}
              className={`px-3 py-1.5 rounded-full text-xs font-medium shrink-0 ${
                pushEnabled
                  ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/35'
                  : 'bg-[#2563EB] text-white'
              }`}
            >
              {pushEnabled ? t('pushEnabled') : t('pushDisabled')}
            </button>
          )}
        </div>
        {!isPushSupported() && <p className="text-xs text-amber-300">{t('pushUnsupported')}</p>}
        {isIosNonStandalone() && <p className="text-xs text-sky-300">{t('pushIosHint')}</p>}
        {pushError && <p className="text-xs text-red-400">{pushError}</p>}
      </div>

      {/* PC Device Info & E2EE */}
      {activeDevice && (
        <div className="bg-[#141518] border border-white/[0.08] rounded-2xl p-3.5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              <span className="text-xs font-semibold text-emerald-300">{t('e2eeBadge')}</span>
            </div>
            <span className="text-xs font-mono text-slate-400">{fingerprint}</span>
          </div>

          {deviceInfo && (
            <div className="flex items-center justify-between text-xs text-slate-300 pt-2 border-t border-white/[0.08]">
              <span>
                {deviceInfo.desktopName} ({deviceInfo.platform})
              </span>
              {deviceInfo.battery && (
                <span className="inline-flex items-center gap-1 text-slate-200">
                  {deviceInfo.battery.isCharging ? (
                    <BatteryCharging className="w-4 h-4 text-emerald-400" />
                  ) : (
                    <Battery className="w-4 h-4 text-slate-400" />
                  )}
                  {deviceInfo.battery.percent}%
                </span>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={() => void runDiagnostics()}
            className="w-full py-2 rounded-full bg-[#1C1E22] border border-white/[0.08] text-xs text-slate-200 flex items-center justify-center gap-1.5"
          >
            <Cpu className="w-3.5 h-3.5" />
            {t('diagnostics')}
          </button>

          {diag && (
            <pre className="p-2.5 rounded-xl bg-[#0B0C0E] border border-white/[0.06] text-[11px] font-mono text-slate-300 overflow-x-auto">
              {JSON.stringify(
                {
                  hubPort: diag.activeHubPort,
                  lsVersion: diag.activeLanguageServerVersion,
                  compatible: diag.compatible,
                  liveWindows: diag.liveHubCount,
                  unsupported: diag.unsupportedMethods,
                },
                null,
                2
              )}
            </pre>
          )}
        </div>
      )}

      {/* Model Quotas */}
      {activeDevice && (
        <div className="bg-[#141518] border border-white/[0.08] rounded-2xl p-3.5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <span className="text-sm font-medium text-white block">{t('quota')}</span>
              {(() => {
                const us = (quota?.userStatus || {}) as Record<string, any>;
                const email = typeof us.email === 'string' ? us.email : '';
                const tier = typeof us.userTier?.name === 'string' ? us.userTier.name : '';
                if (!email) return null;
                return (
                  <div className="flex items-center gap-1.5 mt-1 text-[11px] text-slate-400 min-w-0">
                    <Mail className="w-3 h-3 text-blue-400 shrink-0" />
                    <span className="truncate">{email}</span>
                    {tier && (
                      <span className="px-1.5 py-0.5 rounded-full bg-blue-500/15 text-blue-300 text-[10px] shrink-0">
                        {tier}
                      </span>
                    )}
                  </div>
                );
              })()}
            </div>
            <button
              type="button"
              onClick={() => void loadQuota()}
              className="p-1.5 rounded-full text-slate-400 hover:text-white shrink-0"
            >
              <RefreshCw className={`w-4 h-4 ${loadingQuota ? 'animate-spin' : ''}`} />
            </button>
          </div>
          {quota?.groups?.length ? (
            <div className="space-y-3">
              {quota.groups.map((g, gi) => (
                <div key={gi} className="space-y-1.5">
                  <div className="text-xs font-medium text-slate-300">{g.displayName || 'Quota'}</div>
                  {(g.buckets || []).map((b, bi) => {
                    const pct = Math.round(Math.max(0, Math.min(1, b.remainingFraction ?? 1)) * 100);
                    const resetIn = formatQuotaReset(b.resetTime, locale);
                    return (
                      <div key={bi} className="space-y-1">
                        <div className="flex justify-between text-[11px] text-slate-400">
                          <span>{b.displayName || b.window || 'Limit'}</span>
                          <span>{pct}%</span>
                        </div>
                        <div className="h-1.5 rounded-full bg-[#0B0C0E] overflow-hidden">
                          <div
                            className={`h-full rounded-full ${
                              pct <= 10 ? 'bg-red-500' : pct <= 25 ? 'bg-amber-400' : 'bg-[#2563EB]'
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        {resetIn && (
                          <div className="text-[10px] text-slate-500">
                            {t('resetsIn')} {resetIn}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          ) : (
            <div className="text-xs text-slate-500">—</div>
          )}
        </div>
      )}

      {/* Ecosystem (MCP / Skills / Rules / Plugins) */}
      {activeDevice && onOpenEcosystem && (
        <button
          type="button"
          onClick={onOpenEcosystem}
          className="w-full bg-[#141518] hover:bg-[#191B20] border border-white/[0.08] rounded-2xl p-3.5 flex items-center justify-between transition"
        >
          <div className="flex items-center gap-2.5">
            <Blocks className="w-4 h-4 text-violet-400" />
            <span className="text-sm font-medium text-white">{t('ecosystemTitle')}</span>
          </div>
          <ChevronRight className="w-4 h-4 text-slate-500" />
        </button>
      )}

      {/* Multi-PC List */}
      <div className="bg-[#141518] border border-white/[0.08] rounded-2xl p-3.5 space-y-2.5">
        <div className="flex items-center justify-between">
          <span className="text-sm font-medium text-white">{t('devices')}</span>
          <button
            type="button"
            onClick={onOpenPairing}
            className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-[#2563EB] text-xs text-white font-medium"
          >
            <Plus className="w-3.5 h-3.5" />
            {t('addPc')}
          </button>
        </div>
        <div className="space-y-2">
          {devices.map((d) => (
            <div
              key={d.id}
              className="flex items-center justify-between p-2.5 rounded-xl bg-[#0B0C0E] border border-white/[0.08]"
            >
              <button
                type="button"
                onClick={() => onSelectDevice(d.id)}
                className="text-left flex-1 min-w-0"
              >
                <div className="text-xs font-medium text-white truncate">
                  {d.name}{' '}
                  {d.id === activeDevice?.id && (
                    <span className="text-emerald-400 ml-1">({t('active')})</span>
                  )}
                </div>
                <div className="text-[11px] font-mono text-slate-400 truncate">{d.roomCode}</div>
              </button>
              <button
                type="button"
                onClick={() => onRemoveDevice(d.id)}
                className="text-xs text-red-400 px-2 py-1"
              >
                {t('deletePc')}
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
