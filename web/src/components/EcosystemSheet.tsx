import React, { useEffect, useState } from 'react';
import { Loader2, Plug, Puzzle, RefreshCw, ScrollText, Sparkles } from 'lucide-react';
import type { EcosystemStateResult } from '@agy-mobile/shared';
import type { AgyBridgeClient } from '../lib/bridgeClient';
import { useI18n } from '../lib/i18n';
import { BottomSheet } from './BottomSheet';

interface EcosystemSheetProps {
  open: boolean;
  onClose: () => void;
  client: AgyBridgeClient;
}

type EcoTab = 'mcp' | 'skills' | 'rules' | 'plugins';

export const EcosystemSheet: React.FC<EcosystemSheetProps> = ({ open, onClose, client }) => {
  const { t } = useI18n();
  const [tab, setTab] = useState<EcoTab>('mcp');
  const [state, setState] = useState<EcosystemStateResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [toggling, setToggling] = useState<string | null>(null);
  const [error, setError] = useState('');

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await client.rpc<EcosystemStateResult>('getEcosystemState');
      setState(res);
    } catch (err: any) {
      setError(err?.message || 'Failed to load ecosystem state');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) void load();
  }, [open]);

  const handleRefreshAll = async () => {
    setRefreshing(true);
    setError('');
    try {
      await client.rpc('refreshMcpServers').catch(() => {});
      await load();
    } finally {
      setRefreshing(false);
    }
  };

  const handleToggleMcp = async (serverName: string, nextEnabled: boolean) => {
    setToggling(serverName);
    setError('');
    try {
      await client.rpc('toggleMcpServer', { serverName, enabled: nextEnabled });
      await load();
    } catch (err: any) {
      setError(err?.message || 'Failed to toggle MCP server');
    } finally {
      setToggling(null);
    }
  };

  const tabs: Array<{ id: EcoTab; label: string; count: number; icon: React.ReactNode }> = [
    { id: 'mcp', label: t('tabMcp'), count: state?.mcpServers.length || 0, icon: <Plug className="w-3.5 h-3.5" /> },
    {
      id: 'skills',
      label: t('tabSkills'),
      count: (state?.skills.length || 0) + (state?.workflows.length || 0),
      icon: <Sparkles className="w-3.5 h-3.5" />,
    },
    { id: 'rules', label: t('tabRules'), count: state?.rules.length || 0, icon: <ScrollText className="w-3.5 h-3.5" /> },
    { id: 'plugins', label: t('tabPlugins'), count: state?.plugins.length || 0, icon: <Puzzle className="w-3.5 h-3.5" /> },
  ];

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={t('ecosystemTitle')}
      headerRight={
        <button
          type="button"
          onClick={() => void handleRefreshAll()}
          disabled={loading || refreshing}
          className="w-8 h-8 rounded-full bg-[#1C1E22] border border-white/[0.08] text-slate-300 hover:text-white flex items-center justify-center"
          title={t('refreshMcp')}
        >
          <RefreshCw className={`w-4 h-4 ${loading || refreshing ? 'animate-spin' : ''}`} />
        </button>
      }
    >
      <div className="px-4 py-2.5 border-b border-white/[0.08] flex items-center gap-1.5 overflow-x-auto no-scrollbar">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs whitespace-nowrap border transition ${
              tab === item.id
                ? 'bg-[#2563EB] border-[#2563EB] text-white font-medium'
                : 'bg-[#0B0C0E] border-white/10 text-slate-400 hover:text-slate-200'
            }`}
          >
            {item.icon}
            <span>{item.label}</span>
            <span className="text-[10px] opacity-80">{item.count}</span>
          </button>
        ))}
      </div>

      <div className="p-4 space-y-2.5">
        {error && (
          <div className="px-3 py-2 rounded-xl bg-red-500/15 border border-red-500/35 text-xs text-red-200">
            {error}
          </div>
        )}

        {loading && !state ? (
          <div className="py-10 flex items-center justify-center gap-2 text-sm text-slate-400">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{t('loading')}</span>
          </div>
        ) : tab === 'mcp' ? (
          !state?.mcpServers.length ? (
            <div className="py-8 text-center text-xs text-slate-500">{t('noEcosystemItems')}</div>
          ) : (
            state.mcpServers.map((srv) => (
              <div
                key={srv.name}
                className="p-3 rounded-2xl bg-[#0B0C0E] border border-white/[0.08] flex items-center justify-between gap-3"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        srv.enabled ? 'bg-emerald-400' : 'bg-slate-500'
                      }`}
                    />
                    <span className="text-xs font-semibold text-white truncate">{srv.name}</span>
                    {typeof srv.toolCount === 'number' && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/[0.06] text-slate-400">
                        {srv.toolCount} {t('toolsCount')}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-slate-400 truncate">
                    {srv.error || srv.status}
                  </div>
                </div>

                <button
                  type="button"
                  disabled={toggling === srv.name}
                  onClick={() => void handleToggleMcp(srv.name, !srv.enabled)}
                  className={`px-3 py-1.5 rounded-full text-[11px] font-medium border transition shrink-0 ${
                    srv.enabled
                      ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                      : 'bg-[#1C1E22] border-white/10 text-slate-400'
                  }`}
                >
                  {toggling === srv.name ? '...' : srv.enabled ? 'ON' : 'OFF'}
                </button>
              </div>
            ))
          )
        ) : tab === 'skills' ? (
          !(state?.skills.length || state?.workflows.length) ? (
            <div className="py-8 text-center text-xs text-slate-500">{t('noEcosystemItems')}</div>
          ) : (
            [...(state?.skills || []), ...(state?.workflows || [])].map((sk) => (
              <div
                key={`${sk.kind}:${sk.name}`}
                className="p-3 rounded-2xl bg-[#0B0C0E] border border-white/[0.08] space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-mono font-semibold text-white truncate">/{sk.name}</span>
                  <span className="text-[10px] uppercase px-1.5 py-0.5 rounded bg-white/[0.06] text-slate-400 shrink-0">
                    {sk.kind}
                  </span>
                </div>
                {sk.description && <p className="text-[11px] text-slate-400">{sk.description}</p>}
              </div>
            ))
          )
        ) : tab === 'rules' ? (
          !state?.rules.length ? (
            <div className="py-8 text-center text-xs text-slate-500">{t('noEcosystemItems')}</div>
          ) : (
            state.rules.map((r, idx) => (
              <div key={`${r.name}:${idx}`} className="p-3 rounded-2xl bg-[#0B0C0E] border border-white/[0.08] space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-white truncate">{r.name}</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/[0.06] text-slate-400 shrink-0">
                    {r.scope === 'global' ? t('globalScope') : t('workspaceScope')}
                  </span>
                </div>
                {r.description && <p className="text-[11px] text-slate-400">{r.description}</p>}
                {r.path && <div className="text-[10px] font-mono text-slate-500 truncate">{r.path}</div>}
              </div>
            ))
          )
        ) : !state?.plugins.length ? (
          <div className="py-8 text-center text-xs text-slate-500">{t('noEcosystemItems')}</div>
        ) : (
          state.plugins.map((p, idx) => (
            <div key={`${p.name}:${idx}`} className="p-3 rounded-2xl bg-[#0B0C0E] border border-white/[0.08] space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-white truncate">{p.name}</span>
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/[0.06] text-slate-400 shrink-0">
                  {p.isGlobal ? t('globalScope') : t('workspaceScope')}
                </span>
              </div>
              {p.description && <p className="text-[11px] text-slate-400">{p.description}</p>}
            </div>
          ))
        )}
      </div>
    </BottomSheet>
  );
};
