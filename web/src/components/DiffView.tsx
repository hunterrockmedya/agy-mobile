import React, { useState } from 'react';
import { useEffect } from 'react';
import { CheckCircle2, Plus, Minus, Trash2 } from 'lucide-react';
import type { DiffFileItem, DiffResult } from '@agy-mobile/shared';
import type { AgyBridgeClient } from '../lib/bridgeClient';
import { useI18n } from '../lib/i18n';
import { GitActionBar } from './GitActionBar';
import { FilePreviewSheet } from './FilePreviewSheet';
import { BottomSheet } from './BottomSheet';

interface DiffViewProps {
  client: AgyBridgeClient;
  cascadeId: string;
  workspacePath?: string;
  reloadTrigger?: number;
  onLoaded?: (diff: DiffResult | null) => void;
}

export const DiffView: React.FC<DiffViewProps> = ({
  client,
  cascadeId,
  workspacePath,
  reloadTrigger = 0,
  onLoaded,
}) => {
  const { t } = useI18n();
  const [diff, setDiff] = useState<DiffResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyFile, setBusyFile] = useState<string | null>(null);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [discardTarget, setDiscardTarget] = useState<DiffFileItem | null>(null);

  const loadDiff = async () => {
    setLoading(true);
    try {
      const res = await client.rpc<DiffResult>('getDiff', { cascadeId, workspacePath });
      setDiff(res);
      onLoaded?.(res);
    } catch {
      setDiff(null);
      onLoaded?.(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadDiff();
  }, [cascadeId, workspacePath, reloadTrigger]);

  const toggleStage = async (item: DiffFileItem) => {
    setBusyFile(item.path);
    try {
      await client.rpc(item.staged ? 'gitUnstage' : 'gitStage', {
        workspacePath,
        cascadeId,
        files: [item.path],
      });
      await loadDiff();
    } catch {
    } finally {
      setBusyFile(null);
    }
  };

  const confirmDiscard = async () => {
    if (!discardTarget) return;
    const target = discardTarget;
    setDiscardTarget(null);
    setBusyFile(target.path);
    try {
      await client.rpc('gitDiscard', {
        workspacePath,
        cascadeId,
        file: target.path,
        untracked: target.status === 'U',
      });
      await loadDiff();
    } catch {
    } finally {
      setBusyFile(null);
    }
  };

  const hasChanges = Boolean(diff && (diff.fileItems.length > 0 || diff.diffText));

  return (
    <div className="flex flex-col">
      <GitActionBar
        client={client}
        cascadeId={cascadeId}
        workspacePath={workspacePath}
        currentBranch={diff?.branch}
        hasChanges={hasChanges}
        onMutated={() => void loadDiff()}
      />

      {loading && !diff ? (
        <div className="p-8 text-center text-sm text-slate-400">{t('loading')}</div>
      ) : !hasChanges ? (
        <div className="px-6 py-12 text-center flex flex-col items-center space-y-2.5">
          <div className="w-12 h-12 rounded-full bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center">
            <CheckCircle2 className="w-6 h-6 text-emerald-400" />
          </div>
          <div className="text-base font-semibold text-white">{t('workingTreeClean')}</div>
          <p className="text-xs text-slate-400 max-w-xs">{t('workingTreeCleanDesc')}</p>
        </div>
      ) : (
        <div className="p-4 space-y-3">
          <div className="space-y-1.5">
            {diff!.fileItems.map((item) => (
              <div
                key={item.path}
                className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-[#0B0C0E] border border-white/[0.08] text-xs"
              >
                <button
                  type="button"
                  onClick={() => setPreviewPath(item.path)}
                  className="flex items-center gap-2 min-w-0 flex-1 text-left hover:opacity-90"
                >
                  <span
                    className={`font-mono font-bold px-1.5 py-0.5 rounded text-[10px] shrink-0 ${
                      item.status === 'A' || item.status === 'U'
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : item.status === 'D'
                          ? 'bg-red-500/20 text-red-300'
                          : 'bg-amber-500/20 text-amber-300'
                    }`}
                  >
                    {item.status}
                  </span>
                  {item.staged && (
                    <span className="text-[9px] uppercase px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-300 shrink-0">
                      S
                    </span>
                  )}
                  <span className="font-mono text-slate-200 truncate underline decoration-white/20 underline-offset-2">
                    {item.path}
                  </span>
                </button>

                <div className="flex items-center gap-1.5 shrink-0">
                  <div className="font-mono text-[11px] mr-1">
                    <span className="text-emerald-400">+{item.additions}</span>{' '}
                    <span className="text-red-400">-{item.deletions}</span>
                  </div>
                  <button
                    type="button"
                    disabled={busyFile === item.path}
                    onClick={() => void toggleStage(item)}
                    className="w-7 h-7 rounded-full bg-[#1C1E22] hover:bg-white/10 border border-white/[0.08] text-slate-200 flex items-center justify-center disabled:opacity-40"
                    title={item.staged ? t('unstageFile') : t('stageFile')}
                  >
                    {item.staged ? <Minus className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
                  </button>
                  <button
                    type="button"
                    disabled={busyFile === item.path}
                    onClick={() => setDiscardTarget(item)}
                    className="w-7 h-7 rounded-full bg-[#1C1E22] hover:bg-red-500/20 border border-white/[0.08] text-red-300 flex items-center justify-center disabled:opacity-40"
                    title={t('discardFile')}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>

          {diff!.diffText && (
            <pre className="rounded-xl bg-[#0B0C0E] border border-white/[0.08] p-3 text-[11px] font-mono overflow-x-auto leading-relaxed">
              {diff!.diffText.split('\n').map((line, i) => {
                let cls = 'text-slate-300';
                if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) {
                  cls = 'text-sky-300 font-semibold';
                } else if (line.startsWith('@@')) {
                  cls = 'text-purple-300';
                } else if (line.startsWith('+')) {
                  cls = 'text-emerald-300 bg-emerald-500/10 block';
                } else if (line.startsWith('-')) {
                  cls = 'text-red-300 bg-red-500/10 block';
                }
                return (
                  <span key={i} className={cls}>
                    {line}
                    {'\n'}
                  </span>
                );
              })}
            </pre>
          )}
        </div>
      )}

      <FilePreviewSheet
        open={Boolean(previewPath)}
        filePath={previewPath}
        workspacePath={workspacePath}
        client={client}
        onClose={() => setPreviewPath(null)}
      />

      <BottomSheet
        open={Boolean(discardTarget)}
        onClose={() => setDiscardTarget(null)}
        title={t('discardConfirmTitle')}
      >
        <div className="p-4 space-y-4">
          <p className="text-xs text-slate-300">
            {t('discardConfirmDesc')} <span className="font-mono text-white">{discardTarget?.path}</span>
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setDiscardTarget(null)}
              className="flex-1 py-2.5 rounded-full bg-[#1C1E22] border border-white/10 text-xs text-slate-200"
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              onClick={() => void confirmDiscard()}
              className="flex-1 py-2.5 rounded-full bg-red-600 hover:bg-red-500 text-xs font-semibold text-white"
            >
              {t('discardFile')}
            </button>
          </div>
        </div>
      </BottomSheet>
    </div>
  );
};
