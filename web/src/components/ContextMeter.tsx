import React, { useState } from 'react';
import { Minimize2, Check } from 'lucide-react';
import { useI18n } from '../lib/i18n';

interface ContextMeterProps {
  usedTokens?: number;
  maxTokens?: number;
  disabled?: boolean;
  onCompact: () => Promise<void> | void;
}

function formatTokens(n: number): string {
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

export const ContextMeter: React.FC<ContextMeterProps> = ({
  usedTokens = 0,
  maxTokens = 200000,
  disabled = false,
  onCompact,
}) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [sent, setSent] = useState(false);

  if (!usedTokens || usedTokens <= 0) return null;

  const pct = Math.min(100, Math.max(1, Math.round((usedTokens / maxTokens) * 100)));
  const colorCls =
    pct >= 80
      ? 'text-red-300 border-red-500/40 bg-red-500/15'
      : pct >= 60
        ? 'text-amber-300 border-amber-500/40 bg-amber-500/15'
        : 'text-emerald-300 border-emerald-500/35 bg-emerald-500/10';
  const barCls = pct >= 80 ? 'bg-red-500' : pct >= 60 ? 'bg-amber-400' : 'bg-emerald-400';

  const handleCompact = async () => {
    if (compacting || disabled) return;
    setCompacting(true);
    try {
      await onCompact();
      setSent(true);
      window.setTimeout(() => {
        setSent(false);
        setOpen(false);
      }, 1400);
    } finally {
      setCompacting(false);
    }
  };

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex items-center gap-1 px-2 py-1 rounded-full border text-[11px] font-mono font-medium transition ${colorCls}`}
        title={t('contextUsage')}
      >
        <span>{formatTokens(usedTokens)}</span>
        <span className="opacity-70">{pct}%</span>
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-10 z-40 w-60 rounded-2xl bg-[#141518] border border-white/15 p-3.5 shadow-2xl space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-200">{t('contextUsage')}</span>
              <span className="font-mono text-slate-400">
                {formatTokens(usedTokens)} / {formatTokens(maxTokens)}
              </span>
            </div>
            <div className="h-1.5 rounded-full bg-[#0B0C0E] overflow-hidden">
              <div className={`h-full rounded-full transition-all ${barCls}`} style={{ width: `${pct}%` }} />
            </div>
            <button
              type="button"
              disabled={compacting || disabled}
              onClick={() => void handleCompact()}
              className="w-full py-2 px-3 rounded-full bg-[#2563EB] hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-medium flex items-center justify-center gap-1.5 transition"
            >
              {sent ? <Check className="w-3.5 h-3.5" /> : <Minimize2 className="w-3.5 h-3.5" />}
              <span>{sent ? t('compactingSent') : t('compactContext')}</span>
            </button>
          </div>
        </>
      )}
    </div>
  );
};
