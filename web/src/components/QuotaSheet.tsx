import React, { useEffect, useState } from 'react';
import { RefreshCw, Battery, BatteryCharging, Gauge, Mail, Clock } from 'lucide-react';
import type { DeviceInfo, UserQuotaResult } from '@agy-mobile/shared';
import type { AgyBridgeClient } from '../lib/bridgeClient';
import { useI18n } from '../lib/i18n';
import { formatQuotaReset } from '../lib/quota';
import { BottomSheet } from './BottomSheet';

interface QuotaSheetProps {
  open: boolean;
  onClose: () => void;
  client: AgyBridgeClient;
  deviceInfo: DeviceInfo | null;
}

export const QuotaSheet: React.FC<QuotaSheetProps> = ({ open, onClose, client, deviceInfo }) => {
  const { locale, t } = useI18n();
  const [quota, setQuota] = useState<UserQuotaResult | null>(null);
  const [loading, setLoading] = useState(false);

  const loadQuota = async () => {
    if (client.getState().state !== 'paired') return;
    setLoading(true);
    try {
      const res = await client.rpc<UserQuotaResult>('getUserQuota');
      setQuota(res);
    } catch {
      setQuota(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) void loadQuota();
  }, [open]);

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={
        <>
          <Gauge className="w-4 h-4 text-blue-400" />
          <span>{t('quota')}</span>
        </>
      }
      subtitle={deviceInfo ? `${deviceInfo.desktopName} (${deviceInfo.platform})` : undefined}
      headerRight={
        <button
          type="button"
          onClick={() => void loadQuota()}
          className="w-8 h-8 rounded-full bg-[#1C1E22] border border-white/[0.08] text-slate-300 hover:text-white flex items-center justify-center"
          title={t('refresh')}
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      }
    >
      <div className="p-4 space-y-4">
        {(() => {
          const us = (quota?.userStatus || {}) as Record<string, any>;
          const accountEmail = typeof us.email === 'string' ? us.email : '';
          const accountName = typeof us.name === 'string' ? us.name : '';
          const accountTier = typeof us.userTier?.name === 'string' ? us.userTier.name : '';
          if (!accountEmail && !accountName) return null;
          return (
            <div className="flex items-center justify-between gap-2.5 px-3.5 py-2.5 rounded-xl bg-[#0B0C0E] border border-white/[0.08] text-xs">
              <div className="flex items-center gap-2.5 min-w-0">
                <Mail className="w-4 h-4 text-blue-400 shrink-0" />
                <div className="min-w-0">
                  <div className="font-medium text-slate-100 truncate">
                    {accountEmail || accountName}
                  </div>
                  {accountEmail && accountName && accountName !== accountEmail && (
                    <div className="text-[11px] text-slate-400 truncate">{accountName}</div>
                  )}
                </div>
              </div>
              {accountTier && (
                <span className="px-2 py-0.5 rounded-full bg-blue-500/15 border border-blue-500/30 text-[10px] font-medium text-blue-300 shrink-0">
                  {accountTier}
                </span>
              )}
            </div>
          );
        })()}

        {deviceInfo?.battery && (
          <div className="flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-[#0B0C0E] border border-white/[0.08] text-xs">
            <span className="text-slate-400">{t('battery')}</span>
            <span className="inline-flex items-center gap-1.5 font-medium text-slate-100">
              {deviceInfo.battery.isCharging ? (
                <BatteryCharging className="w-4 h-4 text-emerald-400" />
              ) : (
                <Battery className="w-4 h-4 text-slate-300" />
              )}
              {deviceInfo.battery.percent}%{deviceInfo.battery.isCharging ? ` · ${t('charging')}` : ''}
            </span>
          </div>
        )}

        {loading && !quota ? (
          <div className="py-8 text-center text-sm text-slate-400">{t('loading')}</div>
        ) : quota?.groups?.length ? (
          <div className="space-y-4">
            {quota.groups.map((g, gi) => (
              <div key={gi} className="p-3.5 rounded-2xl bg-[#0B0C0E] border border-white/[0.08] space-y-3">
                <div className="text-xs font-semibold text-white">{g.displayName || 'Model Quota'}</div>
                {(g.buckets || []).map((b, bi) => {
                  const pct = Math.round(Math.max(0, Math.min(1, b.remainingFraction ?? 1)) * 100);
                  const resetIn = formatQuotaReset(b.resetTime, locale);
                  return (
                    <div key={bi} className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-slate-300">{b.displayName || b.window || 'Limit'}</span>
                        <span className="font-mono text-slate-200">{pct}%</span>
                      </div>
                      <div className="h-2 rounded-full bg-[#1C1E22] overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${
                            pct <= 10 ? 'bg-red-500' : pct <= 25 ? 'bg-amber-400' : 'bg-[#2563EB]'
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      {resetIn && (
                        <div className="flex items-center gap-1 text-[11px] text-slate-400">
                          <Clock className="w-3 h-3 text-slate-500 shrink-0" />
                          <span>
                            {t('resetsIn')} {resetIn}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        ) : (
          <div className="py-8 text-center text-sm text-slate-500">—</div>
        )}
      </div>
    </BottomSheet>
  );
};
