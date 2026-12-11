import React, { useEffect, useState } from 'react';
import { Check, Copy, AlertTriangle, Loader2 } from 'lucide-react';
import type { FilePreviewResult } from '@agy-mobile/shared';
import type { AgyBridgeClient } from '../lib/bridgeClient';
import { useI18n } from '../lib/i18n';
import { BottomSheet } from './BottomSheet';

interface FilePreviewSheetProps {
  open: boolean;
  filePath: string | null;
  workspacePath?: string;
  client: AgyBridgeClient;
  onClose: () => void;
}

export const FilePreviewSheet: React.FC<FilePreviewSheetProps> = ({
  open,
  filePath,
  workspacePath,
  client,
  onClose,
}) => {
  const { t } = useI18n();
  const [result, setResult] = useState<FilePreviewResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open || !filePath) {
      setResult(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    client
      .rpc<FilePreviewResult>('readWorkspaceFile', { path: filePath, workspacePath })
      .then((res) => {
        if (!cancelled) setResult(res);
      })
      .catch((err: any) => {
        if (!cancelled) {
          setResult({
            path: filePath,
            relativePath: filePath,
            content: '',
            language: 'text',
            truncated: false,
            sizeBytes: 0,
            error: err?.message || 'Failed to read file',
          });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, filePath, workspacePath, client]);

  const handleCopy = async () => {
    if (!result?.content) return;
    try {
      await navigator.clipboard.writeText(result.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {}
  };

  const title = result?.relativePath ? result.relativePath.split('/').pop() || t('filePreview') : t('filePreview');
  const lines = result?.content ? result.content.split('\n') : [];

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={title}
      subtitle={result?.relativePath || filePath || undefined}
      headerRight={
        result?.content ? (
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="w-8 h-8 rounded-full bg-[#1C1E22] border border-white/[0.08] text-slate-300 hover:text-white flex items-center justify-center"
            title={t('copied')}
          >
            {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
          </button>
        ) : undefined
      }
    >
      {loading ? (
        <div className="p-10 flex items-center justify-center gap-2 text-sm text-slate-400">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>{t('loading')}</span>
        </div>
      ) : result?.error ? (
        <div className="p-6 flex flex-col items-center text-center gap-2.5 text-sm text-amber-300">
          <AlertTriangle className="w-6 h-6" />
          <span>{result.error}</span>
        </div>
      ) : (
        <div className="p-3 space-y-2">
          {result?.truncated && (
            <div className="px-3 py-2 rounded-xl bg-amber-500/15 border border-amber-500/35 text-xs text-amber-200">
              {t('fileTooLargeTruncated')}
            </div>
          )}
          <div className="rounded-xl bg-[#0B0C0E] border border-white/[0.08] overflow-x-auto">
            <table className="w-full border-collapse font-mono text-[11px] leading-relaxed">
              <tbody>
                {lines.map((line, i) => (
                  <tr key={i} className="hover:bg-white/[0.03]">
                    <td className="select-none text-right pr-3 pl-2.5 py-0 text-slate-600 border-r border-white/[0.06] w-10 align-top">
                      {i + 1}
                    </td>
                    <td className="pl-3 pr-3 py-0 text-slate-200 whitespace-pre">{line}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </BottomSheet>
  );
};
