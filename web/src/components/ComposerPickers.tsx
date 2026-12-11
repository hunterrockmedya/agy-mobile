import React, { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { FileCode2, Loader2, Sparkles, Terminal, Workflow, X } from 'lucide-react';
import type { SlashCatalogItem, SlashCatalogResult, WorkspaceFileItem } from '@agy-mobile/shared';
import type { AgyBridgeClient } from '../lib/bridgeClient';
import { useI18n } from '../lib/i18n';

export interface ComposerPickersHandle {
  handleKeyDown: (e: React.KeyboardEvent) => boolean;
}

interface ComposerPickersProps {
  client: AgyBridgeClient;
  mode: 'slash' | 'file' | null;
  query: string;
  workspacePath?: string;
  onSelectSlash: (name: string) => void;
  onSelectFile: (relativePath: string) => void;
  onClose: () => void;
}

export const ComposerPickers = forwardRef<ComposerPickersHandle, ComposerPickersProps>(
  ({ client, mode, query, workspacePath, onSelectSlash, onSelectFile, onClose }, ref) => {
    const { t } = useI18n();
    const [slashItems, setSlashItems] = useState<SlashCatalogItem[]>([]);
    const [slashLoaded, setSlashLoaded] = useState(false);
    const [slashLoading, setSlashLoading] = useState(false);

    const [fileItems, setFileItems] = useState<WorkspaceFileItem[]>([]);
    const [fileLoading, setFileLoading] = useState(false);

    const [activeIdx, setActiveIdx] = useState(0);
    const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

    useEffect(() => {
      if (mode !== 'slash' || slashLoaded) return;
      let cancelled = false;
      setSlashLoading(true);
      client
        .rpc<SlashCatalogResult>('getSlashCatalog')
        .then((res) => {
          if (cancelled) return;
          setSlashItems(Array.isArray(res?.items) ? res.items : []);
          setSlashLoaded(true);
        })
        .catch(() => {
          if (!cancelled) setSlashItems([]);
        })
        .finally(() => {
          if (!cancelled) setSlashLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }, [mode, slashLoaded, client]);

    useEffect(() => {
      if (mode !== 'file') return;
      let cancelled = false;
      setFileLoading(true);
      const timer = window.setTimeout(() => {
        client
          .rpc<WorkspaceFileItem[]>('searchWorkspaceFiles', {
            query,
            workspacePath,
            limit: 30,
          })
          .then((res) => {
            if (!cancelled) setFileItems(Array.isArray(res) ? res : []);
          })
          .catch(() => {
            if (!cancelled) setFileItems([]);
          })
          .finally(() => {
            if (!cancelled) setFileLoading(false);
          });
      }, 200);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }, [mode, query, workspacePath, client]);

    const filteredSlash = useMemo(() => {
      const q = query.trim().toLowerCase();
      if (!q) return slashItems;
      return slashItems.filter(
        (item) => item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q)
      );
    }, [slashItems, query]);

    const activeLen = mode === 'slash' ? filteredSlash.length : mode === 'file' ? fileItems.length : 0;

    useEffect(() => {
      setActiveIdx(0);
    }, [mode, query]);

    useEffect(() => {
      if (activeLen > 0 && activeIdx >= activeLen) {
        setActiveIdx(activeLen - 1);
      }
    }, [activeLen, activeIdx]);

    useEffect(() => {
      if (!mode || activeLen === 0) return;
      itemRefs.current[activeIdx]?.scrollIntoView({ block: 'nearest' });
    }, [activeIdx, mode, activeLen]);

    useImperativeHandle(
      ref,
      () => ({
        handleKeyDown: (e: React.KeyboardEvent): boolean => {
          if (!mode) return false;
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
            return true;
          }
          if (activeLen <= 0) return false;

          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActiveIdx((i) => (i + 1) % activeLen);
            return true;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActiveIdx((i) => (i - 1 + activeLen) % activeLen);
            return true;
          }
          if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
            e.preventDefault();
            const safeIdx = Math.min(activeIdx, activeLen - 1);
            if (mode === 'slash' && filteredSlash[safeIdx]) {
              onSelectSlash(filteredSlash[safeIdx].name);
              return true;
            }
            if (mode === 'file' && fileItems[safeIdx]) {
              onSelectFile(fileItems[safeIdx].relativePath);
              return true;
            }
          }
          return false;
        },
      }),
      [mode, activeLen, activeIdx, filteredSlash, fileItems, onSelectSlash, onSelectFile, onClose]
    );

    if (!mode) return null;

    itemRefs.current = [];

    return (
      <div className="mb-2 rounded-2xl bg-[#141518] border border-white/15 shadow-2xl overflow-hidden max-h-64 flex flex-col">
        <div className="flex items-center justify-between px-3.5 py-2 border-b border-white/[0.08] bg-[#101216] shrink-0">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-300">
            {mode === 'slash' ? t('slashCommands') : t('workspaceFiles')}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-full text-slate-400 hover:text-white"
            aria-label={t('close')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-white/[0.05]">
          {mode === 'slash' ? (
            slashLoading ? (
              <div className="p-4 flex items-center justify-center gap-2 text-xs text-slate-400">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>{t('loading')}</span>
              </div>
            ) : filteredSlash.length === 0 ? (
              <div className="p-4 text-center text-xs text-slate-500">{t('noSlashMatches')}</div>
            ) : (
              filteredSlash.map((item, idx) => {
                const isActive = idx === activeIdx;
                return (
                  <button
                    key={`${item.kind}:${item.name}`}
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    type="button"
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => onSelectSlash(item.name)}
                    className={`w-full text-left px-3.5 py-2.5 flex items-start gap-2.5 transition ${
                      isActive
                        ? 'bg-blue-500/20 border-l-2 border-blue-400'
                        : 'hover:bg-white/[0.05] border-l-2 border-transparent'
                    }`}
                  >
                    <span className="mt-0.5 shrink-0">
                      {item.kind === 'skill' ? (
                        <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                      ) : item.kind === 'workflow' ? (
                        <Workflow className="w-3.5 h-3.5 text-violet-400" />
                      ) : (
                        <Terminal className="w-3.5 h-3.5 text-blue-400" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-mono font-semibold text-white">/{item.name}</span>
                        <span className="text-[10px] uppercase px-1.5 py-0.5 rounded bg-white/[0.06] text-slate-400">
                          {item.kind}
                        </span>
                      </div>
                      {item.description && (
                        <div className="text-[11px] text-slate-400 truncate mt-0.5">{item.description}</div>
                      )}
                    </div>
                  </button>
                );
              })
            )
          ) : fileLoading ? (
            <div className="p-4 flex items-center justify-center gap-2 text-xs text-slate-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>{t('loading')}</span>
            </div>
          ) : fileItems.length === 0 ? (
            <div className="p-4 text-center text-xs text-slate-500">{t('noFileMatches')}</div>
          ) : (
            fileItems.map((file, idx) => {
              const isActive = idx === activeIdx;
              return (
                <button
                  key={file.fullPath || file.relativePath}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => onSelectFile(file.relativePath)}
                  className={`w-full text-left px-3.5 py-2 flex items-center gap-2.5 transition ${
                    isActive
                      ? 'bg-blue-500/20 border-l-2 border-blue-400'
                      : 'hover:bg-white/[0.05] border-l-2 border-transparent'
                  }`}
                >
                  <FileCode2 className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-mono text-slate-100 truncate">@{file.relativePath}</div>
                    {file.workspaceName && (
                      <div className="text-[10px] text-slate-500 truncate">{file.workspaceName}</div>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    );
  }
);
