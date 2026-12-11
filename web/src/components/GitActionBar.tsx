import React, { useEffect, useState } from 'react';
import { GitBranch, Loader2, Sparkles, Check } from 'lucide-react';
import type { GitActionResult, GitBranchesResult } from '@agy-mobile/shared';
import type { AgyBridgeClient } from '../lib/bridgeClient';
import { useI18n } from '../lib/i18n';

interface GitActionBarProps {
  client: AgyBridgeClient;
  cascadeId: string;
  workspacePath?: string;
  currentBranch?: string;
  hasChanges: boolean;
  onMutated: () => void;
}

export const GitActionBar: React.FC<GitActionBarProps> = ({
  client,
  cascadeId,
  workspacePath,
  currentBranch,
  hasChanges,
  onMutated,
}) => {
  const { t } = useI18n();
  const [branches, setBranches] = useState<string[]>([]);
  const [activeBranch, setActiveBranch] = useState(currentBranch || '');
  const [commitMsg, setCommitMsg] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    setActiveBranch(currentBranch || '');
  }, [currentBranch]);

  useEffect(() => {
    let cancelled = false;
    client
      .rpc<GitBranchesResult>('gitListBranches', { workspacePath, cascadeId })
      .then((res) => {
        if (cancelled || !res) return;
        setBranches(Array.isArray(res.branches) ? res.branches : []);
        if (res.current) setActiveBranch(res.current);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [client, cascadeId, workspacePath]);

  const showMsg = (kind: 'ok' | 'err', text: string) => {
    setFeedback({ kind, text });
    window.setTimeout(() => setFeedback(null), 3200);
  };

  const runAction = async (label: string, fn: () => Promise<GitActionResult>) => {
    if (busy) return;
    setBusy(label);
    setFeedback(null);
    try {
      const res = await fn();
      if (res?.ok) {
        if (res.message) showMsg('ok', res.message.split('\n')[0]);
        onMutated();
      } else if (res?.error) {
        showMsg('err', res.error);
      }
    } catch (err: any) {
      showMsg('err', err?.message || 'Git action failed');
    } finally {
      setBusy(null);
    }
  };

  const handleCheckout = async (nextBranch: string) => {
    if (!nextBranch || nextBranch === activeBranch) return;
    await runAction('checkout', async () => {
      const r = await client.rpc<GitActionResult>('gitCheckout', {
        workspacePath,
        cascadeId,
        branch: nextBranch,
      });
      if (r.ok) setActiveBranch(nextBranch);
      return r;
    });
  };

  const handleAiMessage = async () => {
    if (busy) return;
    setBusy('ai');
    setFeedback(null);
    try {
      const res = await client.rpc<{ message: string }>('generateCommitMessage', {
        workspacePath,
        cascadeId,
      });
      if (res?.message) setCommitMsg(res.message);
    } catch (err: any) {
      showMsg('err', err?.message || 'Failed to generate commit message');
    } finally {
      setBusy(null);
    }
  };

  const handleCommit = async (e: React.FormEvent) => {
    e.preventDefault();
    const msg = commitMsg.trim();
    if (!msg) return;
    await runAction('commit', async () => {
      const r = await client.rpc<GitActionResult>('gitCommit', {
        workspacePath,
        cascadeId,
        message: msg,
      });
      if (r.ok) setCommitMsg('');
      return r;
    });
  };

  return (
    <div className="px-4 pt-3 pb-2 border-b border-white/[0.08] bg-[#101216] space-y-2.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-1.5">
          <GitBranch className="w-3.5 h-3.5 text-blue-400 shrink-0" />
          <select
            value={activeBranch}
            disabled={Boolean(busy) || branches.length === 0}
            onChange={(e) => void handleCheckout(e.target.value)}
            aria-label={t('gitBranches')}
            className="rounded-full bg-[#1C1E22] border border-white/10 px-2.5 py-1 text-xs text-slate-200 max-w-[160px] truncate focus:outline-none"
          >
            {branches.length === 0 ? (
              <option value={activeBranch}>{activeBranch || 'main'}</option>
            ) : (
              branches.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))
            )}
          </select>
        </div>

        {hasChanges && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() => void runAction('stageAll', () => client.rpc('gitStage', { workspacePath, cascadeId }))}
              className="px-2.5 py-1 rounded-full bg-[#1C1E22] hover:bg-white/10 border border-white/10 text-[11px] text-slate-200 disabled:opacity-50"
            >
              {t('stageAll')}
            </button>
            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() => void runAction('unstageAll', () => client.rpc('gitUnstage', { workspacePath, cascadeId }))}
              className="px-2.5 py-1 rounded-full bg-[#1C1E22] hover:bg-white/10 border border-white/10 text-[11px] text-slate-300 disabled:opacity-50"
            >
              {t('unstageAll')}
            </button>
          </div>
        )}
      </div>

      {hasChanges && (
        <form onSubmit={handleCommit} className="flex items-center gap-1.5">
          <input
            value={commitMsg}
            onChange={(e) => setCommitMsg(e.target.value)}
            placeholder={t('commitPlaceholder')}
            className="flex-1 min-w-0 rounded-full bg-[#0B0C0E] border border-white/10 px-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-blue-500"
          />
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => void handleAiMessage()}
            className="px-2.5 py-1.5 rounded-full bg-[#1C1E22] hover:bg-white/10 border border-white/10 text-[11px] text-amber-300 flex items-center gap-1 shrink-0 disabled:opacity-50"
            title={t('aiCommitBtn')}
          >
            {busy === 'ai' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
            <span>AI</span>
          </button>
          <button
            type="submit"
            disabled={Boolean(busy) || !commitMsg.trim()}
            className="px-3 py-1.5 rounded-full bg-[#2563EB] hover:bg-blue-500 disabled:opacity-45 text-white text-[11px] font-semibold flex items-center gap-1 shrink-0"
          >
            {busy === 'commit' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
            <span>{t('commitBtn')}</span>
          </button>
        </form>
      )}

      {feedback && (
        <div
          className={`text-[11px] px-2.5 py-1.5 rounded-xl border ${
            feedback.kind === 'err'
              ? 'bg-red-500/15 border-red-500/35 text-red-200'
              : 'bg-emerald-500/15 border-emerald-500/35 text-emerald-200'
          }`}
        >
          {feedback.text}
        </div>
      )}
    </div>
  );
};
