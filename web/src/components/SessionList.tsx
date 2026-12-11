import React, { useEffect, useMemo, useState } from 'react';
import {
  Plus,
  Search,
  AlertCircle,
  Loader2,
  FolderGit2,
  ChevronRight,
  ChevronDown,
  RefreshCw,
  Pin,
  Star,
  Archive,
  MoreVertical,
  Pencil,
  Trash2,
  GitBranch,
} from 'lucide-react';
import type {
  ConversationSearchResult,
  ModelInfo,
  TrajectorySummary,
  WorkspaceOption,
} from '@agy-mobile/shared';
import type { AgyBridgeClient } from '../lib/bridgeClient';
import { useI18n } from '../lib/i18n';
import { groupModelsByFamily, loadPreferredModel, savePreferredModel } from '../lib/models';
import { BottomSheet } from './BottomSheet';

interface SessionListProps {
  client: AgyBridgeClient;
  sessions: TrajectorySummary[];
  loading: boolean;
  connecting?: boolean;
  selectedSessionId?: string | null;
  onSelectSession: (id: string) => void;
  onRefresh: () => void;
  onSessionUpdated?: (id: string, patch: Partial<TrajectorySummary>) => void;
  onSessionDeleted?: (id: string) => void;
}

type StatusFilterTab = 'ALL' | 'PINNED' | 'STARRED' | 'ARCHIVED';

const PINNED_OPEN_KEY = 'agy_mobile_pinned_open';

function getWorkspaceLabel(s: TrajectorySummary): string {
  const uri = s.workspaces?.[0]?.workspaceFolderAbsoluteUri || '';
  if (!uri) return '';
  try {
    const clean = decodeURIComponent(uri).replace(/^file:\/\/\/?/, '');
    const parts = clean.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || clean;
  } catch {
    return uri;
  }
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diff) || diff < 0) return '';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export const SessionList: React.FC<SessionListProps> = ({
  client,
  sessions,
  loading,
  connecting = false,
  selectedSessionId,
  onSelectSession,
  onRefresh,
  onSessionUpdated,
  onSessionDeleted,
}) => {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [wsFilter, setWsFilter] = useState<string>('ALL');
  const [statusTab, setStatusTab] = useState<StatusFilterTab>('ALL');
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({});
  const [pinnedOpen, setPinnedOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(PINNED_OPEN_KEY) === 'true';
    } catch {
      return false;
    }
  });

  const togglePinnedOpen = () => {
    setPinnedOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(PINNED_OPEN_KEY, String(next));
      } catch {}
      return next;
    });
  };

  // Full-text search state
  const [ftsResults, setFtsResults] = useState<ConversationSearchResult[]>([]);
  const [ftsLoading, setFtsLoading] = useState(false);

  // New chat modal
  const [newOpen, setNewOpen] = useState(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceOption[]>([]);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [selectedWs, setSelectedWs] = useState('');
  const [selectedModel, setSelectedModel] = useState(() => loadPreferredModel() ?? '');
  const [prompt, setPrompt] = useState('');
  const [creating, setCreating] = useState(false);
  const [createErr, setCreateErr] = useState('');

  // Context menu, rename & double-confirm delete
  const [menuSession, setMenuSession] = useState<TrajectorySummary | null>(null);
  const [renameTarget, setRenameTarget] = useState<TrajectorySummary | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<TrajectorySummary | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const modelGroups = useMemo(() => groupModelsByFamily(models), [models]);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setFtsResults([]);
      setFtsLoading(false);
      return;
    }
    let cancelled = false;
    setFtsLoading(true);
    const timer = window.setTimeout(() => {
      client
        .rpc<ConversationSearchResult[]>('searchConversations', { query: q, pageSize: 15 })
        .then((res) => {
          if (!cancelled) setFtsResults(Array.isArray(res) ? res : []);
        })
        .catch(() => {
          if (!cancelled) setFtsResults([]);
        })
        .finally(() => {
          if (!cancelled) setFtsLoading(false);
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, client]);

  const workspaceNames = useMemo(() => {
    const set = new Set<string>();
    for (const s of sessions) {
      const name = getWorkspaceLabel(s);
      if (name) set.add(name);
    }
    return Array.from(set);
  }, [sessions]);

  // Partition into root conversations and child/subagent/side-question tree
  const { rootSessions, childrenByParent } = useMemo(() => {
    const byId = new Map<string, TrajectorySummary>();
    for (const s of sessions) {
      const id = s.trajectoryId || s.conversationId;
      if (id) byId.set(id, s);
      if (s.conversationId) byId.set(s.conversationId, s);
    }

    const roots: TrajectorySummary[] = [];
    const childMap = new Map<string, TrajectorySummary[]>();

    for (const s of sessions) {
      const parentId = s.parentConversationId || s.trajectoryMetadata?.parentConversationId;
      if (parentId && byId.has(parentId)) {
        const parentKey = byId.get(parentId)!.trajectoryId || parentId;
        const arr = childMap.get(parentKey) || [];
        arr.push(s);
        childMap.set(parentKey, arr);
      } else {
        roots.push(s);
      }
    }

    for (const arr of childMap.values()) {
      arr.sort((a, b) => new Date(b.lastModifiedTime || 0).getTime() - new Date(a.lastModifiedTime || 0).getTime());
    }

    return { rootSessions: roots, childrenByParent: childMap };
  }, [sessions]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rootSessions
      .filter((s) => {
        const isPinned = Boolean(s.pinned ?? s.annotations?.pinned);
        const isStarred = Boolean(s.starred ?? s.annotations?.starred);
        const isArchived = Boolean(s.archived ?? s.annotations?.archived);

        if (statusTab === 'ALL' && isArchived) return false;
        if (statusTab === 'PINNED' && (!isPinned || isArchived)) return false;
        if (statusTab === 'STARRED' && (!isStarred || isArchived)) return false;
        if (statusTab === 'ARCHIVED' && !isArchived) return false;

        if (wsFilter !== 'ALL' && getWorkspaceLabel(s) !== wsFilter) return false;
        if (!q) return true;
        const title = (s.summary || s.annotations?.title || '').toLowerCase();
        const ws = getWorkspaceLabel(s).toLowerCase();
        const last = (s.currentStep || s.lastUserMessage || s.lastAssistantMessage || '').toLowerCase();
        return title.includes(q) || ws.includes(q) || last.includes(q);
      })
      .sort((a, b) => {
        const ap = Boolean(a.pinned ?? a.annotations?.pinned) ? 1 : 0;
        const bp = Boolean(b.pinned ?? b.annotations?.pinned) ? 1 : 0;
        if (ap !== bp) return bp - ap;
        const ta = new Date(a.lastModifiedTime || 0).getTime();
        const tb = new Date(b.lastModifiedTime || 0).getTime();
        return tb - ta;
      });
  }, [rootSessions, query, wsFilter, statusTab]);

  const openNewModal = async () => {
    setNewOpen(true);
    setCreateErr('');
    try {
      const [wsRes, modRes] = await Promise.all([
        client.rpc<{ workspaces: WorkspaceOption[] }>('listWorkspaces').catch(() => ({ workspaces: [] })),
        client.rpc<{ models: ModelInfo[]; defaultModel: { model: string } | null }>('getModels').catch(() => ({
          models: [],
          defaultModel: null,
        })),
      ]);
      const wsList = wsRes.workspaces || [];
      setWorkspaces(wsList);
      if (wsList.length > 0 && !selectedWs) setSelectedWs(wsList[0].uri);
      const availModels = (modRes.models || []).filter((m) => m.available !== false);
      setModels(availModels);
      const saved = loadPreferredModel();
      if (saved !== null) {
        if (saved && !availModels.some((m) => m.model === saved)) {
          const fallback = modRes.defaultModel?.model || '';
          setSelectedModel(fallback);
          savePreferredModel(fallback);
        }
      } else if (modRes.defaultModel?.model) {
        setSelectedModel(modRes.defaultModel.model);
      }
    } catch {}
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim() || creating) return;
    setCreating(true);
    setCreateErr('');
    try {
      const res = await client.rpc<{ cascadeId?: string; trajectoryId?: string }>('startCascade', {
        workspaceFolderUri: selectedWs || undefined,
        prompt: prompt.trim(),
        model: selectedModel || undefined,
      });
      setNewOpen(false);
      setPrompt('');
      onRefresh();
      const id = res?.cascadeId || res?.trajectoryId;
      if (id) onSelectSession(id);
    } catch (err: any) {
      setCreateErr(err?.message || 'Failed to start session');
    } finally {
      setCreating(false);
    }
  };

  const applyAnnotation = async (
    s: TrajectorySummary,
    patch: { title?: string; pinned?: boolean; starred?: boolean; archived?: boolean }
  ) => {
    const id = s.conversationId || s.trajectoryId;
    setActionBusy(true);
    try {
      await client.rpc('updateConversation', { conversationId: id, annotations: patch });
      onSessionUpdated?.(id, {
        ...(patch.title !== undefined ? { summary: patch.title } : {}),
        ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
        ...(patch.starred !== undefined ? { starred: patch.starred } : {}),
        ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
        annotations: { ...(s.annotations || {}), ...patch },
      });
      onRefresh();
    } catch {
    } finally {
      setActionBusy(false);
      setMenuSession(null);
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget || !renameValue.trim() || actionBusy) return;
    const nextTitle = renameValue.trim();
    const target = renameTarget;
    setRenameTarget(null);
    await applyAnnotation(target, { title: nextTitle });
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || actionBusy) return;
    const id = deleteTarget.conversationId || deleteTarget.trajectoryId;
    setActionBusy(true);
    try {
      await client.rpc('deleteConversation', { conversationId: id });
      setDeleteTarget(null);
      setMenuSession(null);
      onSessionDeleted?.(id);
      onRefresh();
    } catch {
    } finally {
      setActionBusy(false);
    }
  };

  const renderSessionCard = (s: TrajectorySummary) => {
    const id = s.trajectoryId || s.conversationId;
    const title = s.summary || s.annotations?.title || id.slice(0, 8);
    const ws = getWorkspaceLabel(s);
    const upper = (s.status || '').toUpperCase();
    const isRunning = upper.includes('RUNNING') || upper.includes('BUSY') || upper.includes('IN_PROGRESS');
    const isWaiting = upper.includes('WAITING') || upper.includes('APPROVAL') || upper.includes('INPUT');
    const isError = upper.includes('ERROR') || upper.includes('FAIL');
    const isSelected = selectedSessionId === id;
    const isPinned = Boolean(s.pinned ?? s.annotations?.pinned);
    const isStarred = Boolean(s.starred ?? s.annotations?.starred);
    const timeLabel = isRunning ? 'Just now' : formatRelativeTime(s.lastModifiedTime);
    const metaLine = ws && timeLabel ? `${ws} · ${timeLabel}` : ws || timeLabel;
    const children = childrenByParent.get(id) || [];
    const childrenOpen = Boolean(expandedParents[id]);

    return (
      <div key={id} className="space-y-1">
        <div
          className={`rounded-2xl border transition flex items-center gap-1 pr-1.5 ${
            isSelected
              ? 'bg-[#1A1D24] border-blue-500/50'
              : 'bg-[#141518] hover:bg-[#191B20] border-white/[0.06]'
          }`}
        >
          <button
            type="button"
            onClick={() => onSelectSession(id)}
            className="flex-1 min-w-0 text-left px-4 py-3.5 flex items-center justify-between gap-3"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-1.5">
                {isPinned && <Pin className="w-3 h-3 text-blue-400 shrink-0" />}
                {isStarred && <Star className="w-3 h-3 text-amber-400 fill-amber-400 shrink-0" />}
                <span className="font-semibold text-[15px] text-white truncate">{title}</span>
              </div>

              {isWaiting && (
                <div className="text-xs text-amber-300 flex items-center gap-1.5 truncate">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{s.currentStep || t('approvalNeeded')}</span>
                </div>
              )}

              {isRunning && !isWaiting && s.currentStep && (
                <div className="text-xs text-[#7DD3FC] truncate">{s.currentStep}</div>
              )}

              {isError && !isWaiting && !isRunning && (
                <div className="text-xs text-red-300 flex items-center gap-1.5 truncate">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{s.currentStep || t('errorStatus')}</span>
                </div>
              )}

              <div className="text-xs text-slate-500 flex items-center gap-1.5 truncate">
                {ws && <FolderGit2 className="w-3 h-3 text-slate-600 shrink-0" />}
                <span className="truncate">{metaLine}</span>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {isWaiting ? (
                <span className="w-2.5 h-2.5 rounded-full bg-amber-400 animate-pulse" />
              ) : isRunning ? (
                <span
                  className="agy-diamond-spin w-3 h-3 rounded-[2px] bg-gradient-to-tr from-blue-400 to-cyan-300 inline-block"
                  aria-label={t('running')}
                />
              ) : isError ? (
                <span className="w-2.5 h-2.5 rounded-full bg-red-400" />
              ) : null}
              <ChevronRight className="w-4 h-4 text-slate-500" />
            </div>
          </button>

          <button
            type="button"
            onClick={() => setMenuSession(s)}
            className="w-8 h-8 rounded-full hover:bg-white/10 text-slate-400 hover:text-white flex items-center justify-center shrink-0"
            aria-label="Conversation actions"
          >
            <MoreVertical className="w-4 h-4" />
          </button>
        </div>

        {children.length > 0 && (
          <div className="pl-4 space-y-1">
            <button
              type="button"
              onClick={() => setExpandedParents((p) => ({ ...p, [id]: !p[id] }))}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#121318] border border-white/[0.06] text-[11px] text-slate-400 hover:text-slate-200"
            >
              <GitBranch className="w-3 h-3 text-teal-400" />
              <span>
                ↳ {children.length} {t('subagentsLabel')}
              </span>
              {childrenOpen ? (
                <ChevronDown className="w-3 h-3" />
              ) : (
                <ChevronRight className="w-3 h-3" />
              )}
            </button>

            {childrenOpen &&
              children.map((ch) => {
                const cid = ch.trajectoryId || ch.conversationId;
                const cTitle = ch.summary || ch.annotations?.title || cid.slice(0, 8);
                return (
                  <button
                    key={cid}
                    type="button"
                    onClick={() => onSelectSession(cid)}
                    className={`w-full text-left px-3 py-2 rounded-xl border text-xs flex items-center justify-between gap-2 transition ${
                      selectedSessionId === cid
                        ? 'bg-[#1A1D24] border-blue-500/50 text-white'
                        : 'bg-[#101115] hover:bg-[#17191F] border-white/[0.06] text-slate-300'
                    }`}
                  >
                    <span className="truncate">{cTitle}</span>
                    <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                  </button>
                );
              })}
          </div>
        )}
      </div>
    );
  };

  const statusTabs: Array<{ id: StatusFilterTab; label: string }> = [
    { id: 'ALL', label: t('filterAll') },
    { id: 'PINNED', label: t('filterPinned') },
    { id: 'STARRED', label: t('filterStarred') },
    { id: 'ARCHIVED', label: t('filterArchived') },
  ];

  return (
    <div className="relative flex flex-col h-full overflow-hidden bg-[#0A0B0D]">
      <div className="px-4 pt-2 pb-2.5 space-y-2 shrink-0">
        <div className="relative">
          <Search className="w-4 h-4 text-slate-400 absolute left-4 top-1/2 -translate-y-1/2" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('searchThreads')}
            className="w-full rounded-full bg-[#0A0B0D] border border-white/15 pl-10 pr-4 py-2.5 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-blue-500 transition"
          />
        </div>

        {/* Status filter tabs */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar">
          {statusTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setStatusTab(tab.id)}
              className={`px-3 py-1 rounded-full text-xs whitespace-nowrap border transition ${
                statusTab === tab.id
                  ? 'bg-[#2563EB] border-[#2563EB] text-white font-medium'
                  : 'bg-[#141518] border-white/[0.08] text-slate-400 hover:text-slate-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {workspaceNames.length > 1 && (
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar">
            <button
              type="button"
              onClick={() => setWsFilter('ALL')}
              className={`px-3 py-1 rounded-full text-xs whitespace-nowrap border transition ${
                wsFilter === 'ALL'
                  ? 'bg-white/15 border-white/25 text-white'
                  : 'bg-[#141518] border-white/[0.08] text-slate-400 hover:text-slate-200'
              }`}
            >
              {t('allWorkspaces')}
            </button>
            {workspaceNames.map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => setWsFilter(name)}
                className={`px-3 py-1 rounded-full text-xs whitespace-nowrap border transition ${
                  wsFilter === name
                    ? 'bg-white/15 border-white/25 text-white'
                    : 'bg-[#141518] border-white/[0.08] text-slate-400 hover:text-slate-200'
                }`}
              >
                {name}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-4 pb-24 space-y-2.5">
        {query.trim().length >= 2 && (ftsLoading || ftsResults.length > 0) && (
          <div className="space-y-1.5 pb-1">
            <div className="flex items-center justify-between px-0.5">
              <span className="text-[11px] font-medium uppercase tracking-wider text-blue-300">
                {t('searchContentMatches')}
              </span>
              {ftsLoading && <Loader2 className="w-3 h-3 animate-spin text-blue-400" />}
            </div>
            {ftsResults.map((res) => (
              <button
                key={`fts-${res.cascadeId}`}
                type="button"
                onClick={() => onSelectSession(res.cascadeId)}
                className="w-full text-left px-3.5 py-2.5 rounded-2xl bg-[#111622] border border-blue-500/25 hover:border-blue-500/50 space-y-1 transition"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-white truncate">{res.title}</span>
                  {res.workspaceName && (
                    <span className="text-[10px] text-slate-400 shrink-0">{res.workspaceName}</span>
                  )}
                </div>
                {res.snippet && <p className="text-[11px] text-slate-300 line-clamp-2">{res.snippet}</p>}
              </button>
            ))}
          </div>
        )}

        <div className="flex items-center justify-between px-0.5 pt-0.5">
          <span className="text-xs font-medium text-slate-400">{t('conversations')}</span>
          <button
            type="button"
            onClick={onRefresh}
            className="p-1 rounded-full text-slate-400 hover:text-white"
            title={t('refresh')}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {(loading || connecting) && sessions.length === 0 ? (
          <div className="py-14 text-center text-sm text-slate-400 flex items-center justify-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" />
            {connecting ? t('statusConnecting') : t('loading')}
          </div>
        ) : filtered.length === 0 ? (
          <div className="py-14 text-center text-sm text-slate-500">{t('emptySessions')}</div>
        ) : statusTab === 'ALL' && query.trim().length === 0 ? (() => {
          const pinnedList = filtered.filter((s) => Boolean(s.pinned ?? s.annotations?.pinned));
          const regularList = filtered.filter((s) => !Boolean(s.pinned ?? s.annotations?.pinned));
          return (
            <>
              {pinnedList.length > 0 && (
                <div className="rounded-2xl bg-[#111319] border border-blue-500/25 overflow-hidden">
                  <button
                    type="button"
                    onClick={togglePinnedOpen}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs font-medium text-slate-200 hover:bg-white/[0.04] transition"
                  >
                    <div className="flex items-center gap-2">
                      <Pin className="w-3.5 h-3.5 text-blue-400" />
                      <span>{t('pinnedSection')}</span>
                      <span className="px-1.5 py-0.5 rounded-full bg-blue-500/20 text-blue-300 text-[10px] font-semibold">
                        {pinnedList.length}
                      </span>
                    </div>
                    {pinnedOpen ? (
                      <ChevronDown className="w-4 h-4 text-slate-400" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-slate-400" />
                    )}
                  </button>

                  {pinnedOpen && (
                    <div className="p-2 space-y-2 border-t border-white/[0.06]">
                      {pinnedList.map(renderSessionCard)}
                    </div>
                  )}
                </div>
              )}

              {regularList.map(renderSessionCard)}
            </>
          );
        })() : (
          filtered.map(renderSessionCard)
        )}
      </div>

      <button
        type="button"
        onClick={() => void openNewModal()}
        className="agy-rainbow-fab fixed lg:absolute bottom-[max(1.25rem,env(safe-area-inset-bottom))] right-5 z-20"
        title={t('newChat')}
        aria-label={t('newChat')}
      >
        <span className="agy-rainbow-fab-inner text-white">
          <Plus className="w-6 h-6" />
        </span>
      </button>

      {/* New Chat Sheet */}
      <BottomSheet open={newOpen} onClose={() => setNewOpen(false)} title={t('newChat')}>
        <form onSubmit={handleCreate} className="p-4 space-y-3">
          {createErr && (
            <div className="p-2.5 rounded-xl bg-red-500/15 border border-red-500/35 text-red-200 text-xs">
              {createErr}
            </div>
          )}
          {workspaces.length > 0 && (
            <div>
              <label className="block text-xs text-slate-400 mb-1">{t('workspace')}</label>
              <select
                value={selectedWs}
                onChange={(e) => setSelectedWs(e.target.value)}
                className="w-full rounded-xl bg-[#1C1E22] border border-white/10 px-3 py-2.5 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
              >
                {workspaces.map((w) => (
                  <option key={w.uri} value={w.uri}>
                    {w.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          {models.length > 0 && (
            <div>
              <label className="block text-xs text-slate-400 mb-1">{t('model')}</label>
              <select
                value={selectedModel}
                onChange={(e) => {
                  const next = e.target.value;
                  setSelectedModel(next);
                  savePreferredModel(next);
                }}
                className="w-full rounded-xl bg-[#1C1E22] border border-white/10 px-3 py-2.5 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
              >
                <option value="">{t('defaultModel')}</option>
                {modelGroups.map((grp) => (
                  <optgroup key={grp.family} label={grp.family}>
                    {grp.items.map((m) => (
                      <option key={m.model} value={m.model}>
                        {m.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </div>
          )}
          <textarea
            rows={4}
            required
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={t('promptPlaceholder')}
            className="w-full rounded-2xl bg-[#1C1E22] border border-white/10 px-3.5 py-3 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-blue-500"
          />
          <button
            type="submit"
            disabled={creating}
            className="w-full h-11 rounded-full bg-[#2563EB] hover:bg-blue-500 disabled:opacity-50 text-white font-semibold text-sm"
          >
            {creating ? t('loading') : t('startChat')}
          </button>
        </form>
      </BottomSheet>

      {/* Conversation Actions Sheet */}
      <BottomSheet
        open={Boolean(menuSession)}
        onClose={() => setMenuSession(null)}
        title={menuSession ? menuSession.summary || menuSession.annotations?.title || 'Chat' : ''}
      >
        {menuSession && (() => {
          const isPinned = Boolean(menuSession.pinned ?? menuSession.annotations?.pinned);
          const isStarred = Boolean(menuSession.starred ?? menuSession.annotations?.starred);
          const isArchived = Boolean(menuSession.archived ?? menuSession.annotations?.archived);
          return (
            <div className="p-4 space-y-2">
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => {
                  setRenameTarget(menuSession);
                  setRenameValue(menuSession.summary || menuSession.annotations?.title || '');
                  setMenuSession(null);
                }}
                className="w-full px-4 py-3 rounded-2xl bg-[#141518] border border-white/[0.08] text-left text-sm text-slate-100 flex items-center gap-3 hover:bg-white/[0.05]"
              >
                <Pencil className="w-4 h-4 text-blue-400" />
                <span>{t('rename')}</span>
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void applyAnnotation(menuSession, { pinned: !isPinned })}
                className="w-full px-4 py-3 rounded-2xl bg-[#141518] border border-white/[0.08] text-left text-sm text-slate-100 flex items-center gap-3 hover:bg-white/[0.05]"
              >
                <Pin className="w-4 h-4 text-blue-400" />
                <span>{isPinned ? t('unpin') : t('pin')}</span>
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void applyAnnotation(menuSession, { starred: !isStarred })}
                className="w-full px-4 py-3 rounded-2xl bg-[#141518] border border-white/[0.08] text-left text-sm text-slate-100 flex items-center gap-3 hover:bg-white/[0.05]"
              >
                <Star className="w-4 h-4 text-amber-400" />
                <span>{isStarred ? t('unstar') : t('star')}</span>
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void applyAnnotation(menuSession, { archived: !isArchived })}
                className="w-full px-4 py-3 rounded-2xl bg-[#141518] border border-white/[0.08] text-left text-sm text-slate-100 flex items-center gap-3 hover:bg-white/[0.05]"
              >
                <Archive className="w-4 h-4 text-slate-300" />
                <span>{isArchived ? t('unarchive') : t('archive')}</span>
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => {
                  setDeleteTarget(menuSession);
                  setMenuSession(null);
                }}
                className="w-full px-4 py-3 rounded-2xl bg-red-500/10 border border-red-500/30 text-left text-sm text-red-300 flex items-center gap-3 hover:bg-red-500/20"
              >
                <Trash2 className="w-4 h-4 text-red-400" />
                <span>{t('deleteConversation')}</span>
              </button>
            </div>
          );
        })()}
      </BottomSheet>

      {/* Rename Modal */}
      <BottomSheet
        open={Boolean(renameTarget)}
        onClose={() => setRenameTarget(null)}
        title={t('rename')}
      >
        <form onSubmit={handleRenameSubmit} className="p-4 space-y-3">
          <input
            autoFocus
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            placeholder={t('renamePrompt')}
            className="w-full rounded-2xl bg-[#1C1E22] border border-white/10 px-3.5 py-2.5 text-sm text-slate-100 focus:outline-none focus:border-blue-500"
          />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setRenameTarget(null)}
              className="flex-1 py-2.5 rounded-full bg-[#1C1E22] border border-white/10 text-xs text-slate-200"
            >
              {t('cancel')}
            </button>
            <button
              type="submit"
              disabled={actionBusy || !renameValue.trim()}
              className="flex-1 py-2.5 rounded-full bg-[#2563EB] hover:bg-blue-500 disabled:opacity-45 text-xs font-semibold text-white"
            >
              {t('save')}
            </button>
          </div>
        </form>
      </BottomSheet>

      {/* Double-Confirm Delete Modal */}
      <BottomSheet
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title={t('deleteConfirmTitle')}
      >
        <div className="p-4 space-y-4">
          <p className="text-xs text-slate-300">
            {t('deleteConfirmDesc')}
          </p>
          <div className="px-3 py-2 rounded-xl bg-[#0B0C0E] border border-white/[0.08] text-xs font-semibold text-white truncate">
            {deleteTarget?.summary || deleteTarget?.annotations?.title}
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setDeleteTarget(null)}
              className="flex-1 py-2.5 rounded-full bg-[#1C1E22] border border-white/10 text-xs text-slate-200"
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => void handleConfirmDelete()}
              className="flex-1 py-2.5 rounded-full bg-red-600 hover:bg-red-500 disabled:opacity-50 text-xs font-semibold text-white"
            >
              {actionBusy ? t('loading') : t('deleteConfirmBtn')}
            </button>
          </div>
        </div>
      </BottomSheet>
    </div>
  );
};
