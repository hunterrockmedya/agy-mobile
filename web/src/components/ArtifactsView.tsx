import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Code2, FileText, Film, Image as ImageIcon, Loader2, RefreshCw } from 'lucide-react';
import type { ArtifactItem } from '@agy-mobile/shared';
import type { AgyBridgeClient } from '../lib/bridgeClient';
import { renderSafeMarkdown } from '../lib/markdown';
import { useI18n } from '../lib/i18n';

interface ArtifactsViewProps {
  client: AgyBridgeClient;
  cascadeId: string;
}

const ArtifactMediaImage: React.FC<{ client: AgyBridgeClient; path: string; alt: string }> = ({
  client,
  path,
  alt,
}) => {
  const { t } = useI18n();
  const [src, setSrc] = useState<string>('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setSrc('');
    client
      .rpc<{ mimeType?: string; base64?: string }>('getArtifactMedia', { path })
      .then((res) => {
        if (active && res?.base64 && res?.mimeType) {
          setSrc(`data:${res.mimeType};base64,${res.base64}`);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [client, path]);

  if (loading) {
    return (
      <div className="py-10 flex items-center justify-center gap-2 text-xs text-slate-400">
        <Loader2 className="w-4 h-4 animate-spin" />
        <span>{t('loadingMedia')}</span>
      </div>
    );
  }
  if (!src) return null;
  return <img src={src} alt={alt} className="w-full max-h-[65vh] object-contain rounded-xl border border-white/10 bg-[#0B0C0E]" />;
};

export const ArtifactsView: React.FC<ArtifactsViewProps> = ({ client, cascadeId }) => {
  const { t } = useI18n();
  const [items, setItems] = useState<ArtifactItem[]>([]);
  const [selected, setSelected] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [frameIdx, setFrameIdx] = useState(0);
  const mdContainerRef = useRef<HTMLDivElement | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await client.rpc<ArtifactItem[]>('getArtifacts', { cascadeId });
      const list = Array.isArray(res) ? res : [];
      setItems(list);
      if (list.length > 0 && !list.some((a) => a.name === selected)) {
        setSelected(list[0].name);
      }
    } catch {
      setItems([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [cascadeId]);

  const active = items.find((a) => a.name === selected) || items[0];

  useEffect(() => {
    setFrameIdx(0);
  }, [active?.name]);

  // Lazy-render Mermaid diagrams in markdown artifacts
  useEffect(() => {
    if (!active || (active.kind && active.kind !== 'markdown')) return;
    const container = mdContainerRef.current;
    if (!container) return;
    const codeBlocks = Array.from(container.querySelectorAll('pre > code.language-mermaid'));
    if (codeBlocks.length === 0) return;

    let cancelled = false;
    void import('mermaid')
      .then(async (mod) => {
        if (cancelled) return;
        const mermaid = mod.default;
        mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'strict' });
        for (let i = 0; i < codeBlocks.length; i++) {
          if (cancelled) break;
          const codeEl = codeBlocks[i];
          const raw = codeEl.textContent || '';
          const pre = codeEl.parentElement;
          if (!raw.trim() || !pre) continue;
          try {
            const { svg } = await mermaid.render(`agy-mermaid-${Date.now()}-${i}`, raw);
            if (cancelled) break;
            const wrapper = document.createElement('div');
            wrapper.className = 'my-3 p-3 rounded-xl bg-[#0B0C0E] border border-white/[0.08] overflow-x-auto';
            wrapper.innerHTML = svg;
            pre.replaceWith(wrapper);
          } catch {}
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [active?.name, active?.content, active?.kind]);

  if (loading && items.length === 0) {
    return <div className="p-8 text-center text-sm text-slate-400">{t('loading')}</div>;
  }

  if (items.length === 0) {
    return <div className="p-10 text-center text-sm text-slate-400">{t('noArtifacts')}</div>;
  }

  const getIcon = (kind?: ArtifactItem['kind']) => {
    if (kind === 'html') return <Code2 className="w-3.5 h-3.5 text-amber-400" />;
    if (kind === 'image') return <ImageIcon className="w-3.5 h-3.5 text-emerald-400" />;
    if (kind === 'browser_recording') return <Film className="w-3.5 h-3.5 text-violet-400" />;
    return <FileText className="w-3.5 h-3.5" />;
  };

  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-2 px-4 py-2.5 border-b border-white/[0.08] overflow-x-auto no-scrollbar">
        {items.map((item) => (
          <button
            key={item.name}
            type="button"
            onClick={() => setSelected(item.name)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs whitespace-nowrap border transition ${
              active.name === item.name
                ? 'bg-[#2563EB]/20 border-[#2563EB] text-blue-200'
                : 'bg-[#0B0C0E] border-white/10 text-slate-400'
            }`}
          >
            {getIcon(item.kind)}
            {item.name}
          </button>
        ))}
        <button
          type="button"
          onClick={() => void load()}
          className="ml-auto p-1.5 rounded-full text-slate-400 hover:text-white"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      <div className="p-4">
        {active.kind === 'html' ? (
          <iframe
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            title={active.title}
            srcDoc={active.content || '<p style="color:#94a3b8;font-family:sans-serif;padding:16px">Empty HTML artifact</p>'}
            className="w-full min-h-[65vh] rounded-xl border border-white/10 bg-[#0B0C0E]"
          />
        ) : active.kind === 'image' && active.path ? (
          <ArtifactMediaImage client={client} path={active.path} alt={active.title} />
        ) : active.kind === 'browser_recording' && active.frames && active.frames.length > 0 ? (
          <div className="space-y-3">
            <ArtifactMediaImage
              client={client}
              path={active.frames[Math.min(frameIdx, active.frames.length - 1)]}
              alt={`${active.title} #${frameIdx + 1}`}
            />
            <div className="flex items-center gap-2.5 bg-[#0B0C0E] border border-white/[0.08] rounded-2xl px-3 py-2">
              <button
                type="button"
                disabled={frameIdx <= 0}
                onClick={() => setFrameIdx((i) => Math.max(0, i - 1))}
                className="w-8 h-8 rounded-full bg-[#1C1E22] text-slate-200 disabled:opacity-40 flex items-center justify-center"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <input
                type="range"
                min={0}
                max={active.frames.length - 1}
                value={Math.min(frameIdx, active.frames.length - 1)}
                onChange={(e) => setFrameIdx(Number(e.target.value))}
                className="flex-1 accent-blue-500"
              />
              <span className="text-[11px] font-mono text-slate-300 shrink-0">
                {t('recordingFrame')} {frameIdx + 1}/{active.frames.length}
              </span>
              <button
                type="button"
                disabled={frameIdx >= active.frames.length - 1}
                onClick={() => setFrameIdx((i) => Math.min(active.frames!.length - 1, i + 1))}
                className="w-8 h-8 rounded-full bg-[#1C1E22] text-slate-200 disabled:opacity-40 flex items-center justify-center"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        ) : (
          <div
            ref={mdContainerRef}
            className="agy-md"
            dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(active.content) }}
          />
        )}
      </div>
    </div>
  );
};
