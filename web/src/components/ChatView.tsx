import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowDown,
  ArrowUp,
  Square,
  Plus,
  ChevronDown,
  ChevronRight,
  Terminal,
  Wrench,
  FilePen,
  FileSearch,
  Bot,
  Check,
  X,
  Trash2,
  Lightbulb,
  ShieldAlert,
  HelpCircle,
  GitBranch,
  FileText,
  Copy,
  Mic,
  RefreshCw,
  Layers,
  RotateCcw,
  AtSign,
  Slash,
  Zap,
  Compass,
  FileCode2,
  Circle,
  Loader2,
  MinusCircle,
  CheckCircle2,
  XCircle,
  ListChecks,
  AlertTriangle,
  Gauge,
} from 'lucide-react';
import type {
  AskQuestionItem,
  ChatExecutionMode,
  DiffResult,
  ImageAttachmentRef,
  ModelInfo,
  TrajectoryDetail,
  TrajectoryStep,
  TrajectorySummary,
} from '@agy-mobile/shared';
import type { AgyBridgeClient } from '../lib/bridgeClient';
import { renderSafeMarkdown } from '../lib/markdown';
import { groupModelsByFamily, loadPreferredModel, savePreferredModel } from '../lib/models';
import { useI18n } from '../lib/i18n';
import { AgyLogo } from './AgyLogo';
import { BottomSheet } from './BottomSheet';
import { DiffView } from './DiffView';
import { ArtifactsView } from './ArtifactsView';
import { ComposerPickers, type ComposerPickersHandle } from './ComposerPickers';
import { ContextMeter } from './ContextMeter';
import { FilePreviewSheet } from './FilePreviewSheet';

interface ChatViewProps {
  client: AgyBridgeClient;
  cascadeId: string;
  summary?: TrajectorySummary;
  onBack: () => void;
  onOpenSession?: (cascadeId: string) => void;
  onOpenQuota?: () => void;
}

interface PendingAudio {
  base64: string;
  fileName: string;
  mimeType: string;
  durationMs: number;
}

function getWorkspaceName(summary?: TrajectorySummary): string {
  const uri = summary?.workspaces?.[0]?.workspaceFolderAbsoluteUri || '';
  if (!uri) return '';
  try {
    const clean = decodeURIComponent(uri).replace(/^file:\/\/\/?/, '');
    const parts = clean.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || clean;
  } catch {
    return uri;
  }
}

function formatTime(iso?: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

const COMPACT_TOOLS_KEY = 'agy_mobile_compact_tools';
const EXEC_MODE_KEY = 'agy_mobile_exec_mode';

const META_NOISE_TOOLS = new Set(['update_focus', 'update_steps', 'todo_write', 'notify_user']);

function normalizeToolName(raw?: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/^default_api:/, '');
}

function isMetaNoiseTool(toolName: string): boolean {
  const n = normalizeToolName(toolName);
  return META_NOISE_TOOLS.has(n) || Array.from(META_NOISE_TOOLS).some((m) => n.endsWith(`/${m}`) || n.includes(m));
}

function getBaseName(rawPath: string): string {
  const clean = rawPath.replace(/^["']|["']$/g, '').trim();
  if (!clean) return '';
  const parts = clean.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || clean;
}

type ToolKind = 'edit' | 'read' | 'cmd' | 'subagent' | 'other';

function summarizeToolStep(step: TrajectoryStep): {
  title: string;
  detailCommand?: string;
  filePath?: string;
  kind: ToolKind;
  isError: boolean;
  isRunning: boolean;
} {
  const toolCalls = step.toolCalls || step.plannerResponse?.toolCalls || [];
  const primary = toolCalls[0];
  const toolName = normalizeToolName(primary?.name || primary?.toolName);
  let args: Record<string, any> = (primary?.args as Record<string, any>) || {};
  if (!Object.keys(args).length && primary?.argumentsJson) {
    try {
      args = JSON.parse(primary.argumentsJson);
    } catch { }
  }

  const stUpper = String(step.status || '').toUpperCase();
  const isError = stUpper.includes('ERROR') || stUpper.includes('FAIL');
  const isRunning = stUpper.includes('RUNNING') || stUpper.includes('PENDING') || stUpper.includes('WAITING');

  const rawPath = String(args.Path || args.path || args.filePath || step.editFile?.path || step.viewFile?.path || '').trim();
  const fileName = getBaseName(rawPath);
  const filePath = rawPath && rawPath !== 'null' ? rawPath : undefined;
  const resultStr = typeof step.toolResult === 'string' ? step.toolResult : '';
  const diffMatch = resultStr.match(/\(\+(\d+)\/-(\d+)/);
  const diffSuffix = diffMatch ? ` (+${diffMatch[1]}/-${diffMatch[2]})` : '';

  if (step.runCommand || toolName.includes('run_command') || toolName.includes('terminal') || toolName.includes('exec')) {
    const cmdLine = String(step.runCommand?.commandLine || args.CommandLine || args.command || '').trim();
    const sum = String(args.toolSummary || args.summary || '').trim();
    return {
      title: sum || cmdLine || step.stepTitle || 'Run command',
      detailCommand: cmdLine || undefined,
      kind: 'cmd',
      isError,
      isRunning,
    };
  }

  if (toolName.includes('edit') || toolName.includes('write') || toolName.includes('patch') || step.editFile) {
    return {
      title: `${fileName || step.stepTitle || toolName}${diffSuffix}`,
      filePath,
      kind: 'edit',
      isError,
      isRunning,
    };
  }

  if (toolName.includes('read') || toolName.includes('view') || toolName.includes('search') || toolName.includes('grep') || step.viewFile) {
    const q = String(args.query || args.Query || args.Pattern || '').trim();
    return {
      title: fileName || q || step.stepTitle || toolName || 'Inspect',
      filePath,
      kind: 'read',
      isError,
      isRunning,
    };
  }

  if (toolName.includes('manage_task')) {
    const taskSum = String(args.taskSummary || args.Action || args.action || 'Task').trim();
    return { title: taskSum, kind: 'subagent', isError, isRunning };
  }

  if (toolName.includes('subagent') || toolName.includes('send_message')) {
    const role = String(args.Role || args.TypeName || 'Subagent').trim();
    return { title: role, kind: 'subagent', isError, isRunning };
  }

  return {
    title:
      step.stepTitle ||
      String(args.toolSummary || '').trim() ||
      (toolName ? toolName.replace(/_/g, ' ') : 'Working...'),
    kind: 'other',
    isError,
    isRunning,
  };
}

type ChecklistStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

interface StepChecklistItem {
  title: string;
  status: ChecklistStatus;
}

function parseStepArgs(step: TrajectoryStep): Record<string, any> {
  const toolCalls = step.toolCalls || step.plannerResponse?.toolCalls || [];
  const primary = toolCalls[0];
  let args: Record<string, any> = (primary?.args as Record<string, any>) || {};
  if (!Object.keys(args).length && primary?.argumentsJson) {
    try {
      args = JSON.parse(primary.argumentsJson);
    } catch { }
  }
  return args;
}

function parseTimestampMs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

const LiveElapsed: React.FC<{ startMs: number }> = ({ startMs }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startMs]);
  return <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0">{formatElapsed(now - startMs)}</span>;
};

type TimelineBlock =
  | { kind: 'user'; step: TrajectoryStep; origIdx: number }
  | { kind: 'assistant'; step: TrajectoryStep; origIdx: number; embeddedThinking?: string }
  | { kind: 'error'; step: TrajectoryStep; origIdx: number }
  | {
      kind: 'tool_group';
      id: string;
      items: Array<{ step: TrajectoryStep; origIdx: number }>;
      focusText?: string;
      checklist?: StepChecklistItem[];
      startedAtMs?: number;
      endedAtMs?: number;
      isActiveGroup?: boolean;
    };

function buildTimelineBlocks(
  steps: TrajectoryStep[],
  compactMode: boolean,
  isConversationRunning: boolean
): TimelineBlock[] {
  const blocks: TimelineBlock[] = [];
  let currentGroup: Array<{ step: TrajectoryStep; origIdx: number }> = [];
  let groupFocusText: string | undefined;
  let groupStartMs: number | undefined;
  let groupEndMs: number | undefined;
  let groupHasChecklistUpdate = false;
  let latestTurnChecklist: StepChecklistItem[] | undefined;
  let lastChecklistBlockIdx = -1;
  let pendingThinking = '';

  const recordGroupTimestamp = (step: TrajectoryStep) => {
    const ms = parseTimestampMs(step.metadata?.createdAt);
    if (ms === undefined) return;
    if (groupStartMs === undefined || ms < groupStartMs) groupStartMs = ms;
    if (groupEndMs === undefined || ms > groupEndMs) groupEndMs = ms;
  };

  const flushGroup = (isFinalFlush = false) => {
    if (currentGroup.length > 0 || groupFocusText || groupHasChecklistUpdate) {
      const id =
        currentGroup.length > 0
          ? `grp-${currentGroup[0].origIdx}`
          : `grp-meta-${blocks.length}`;
      const newBlock: TimelineBlock = {
        kind: 'tool_group',
        id,
        items: currentGroup,
        ...(groupFocusText ? { focusText: groupFocusText } : {}),
        ...(groupStartMs !== undefined ? { startedAtMs: groupStartMs } : {}),
        ...(groupEndMs !== undefined ? { endedAtMs: groupEndMs } : {}),
        ...(isFinalFlush && isConversationRunning ? { isActiveGroup: true } : {}),
      };
      if (groupHasChecklistUpdate && latestTurnChecklist && latestTurnChecklist.length > 0) {
        if (lastChecklistBlockIdx >= 0) {
          const prev = blocks[lastChecklistBlockIdx];
          if (prev && prev.kind === 'tool_group') {
            delete prev.checklist;
          }
        }
        newBlock.checklist = latestTurnChecklist;
        lastChecklistBlockIdx = blocks.length;
      }
      blocks.push(newBlock);
      currentGroup = [];
      groupFocusText = undefined;
      groupStartMs = undefined;
      groupEndMs = undefined;
      groupHasChecklistUpdate = false;
    }
  };

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const isUser = step.type === 'CORTEX_STEP_TYPE_USER_INPUT' || Boolean(step.userInput);
    if (isUser) {
      flushGroup(false);
      pendingThinking = '';
      latestTurnChecklist = undefined;
      lastChecklistBlockIdx = -1;
      blocks.push({ kind: 'user', step, origIdx: i });
      continue;
    }

    const content = (step.plannerResponse?.content || '').trim();
    const thinking = (step.plannerResponse?.thinking || '').trim();
    const toolCalls = step.toolCalls || step.plannerResponse?.toolCalls || [];
    const hasTool = toolCalls.length > 0 || Boolean(step.runCommand) || Boolean(step.stepTitle);
    const primaryName = String(toolCalls[0]?.name || toolCalls[0]?.toolName || '');
    const normTool = normalizeToolName(primaryName);
    const stUpper = String(step.status || '').toUpperCase();
    const isErrBlock =
      Boolean(step.errorInfo) || String(step.type || '').toUpperCase().includes('ERROR_MESSAGE');
    if (isErrBlock) {
      flushGroup(false);
      blocks.push({ kind: 'error', step, origIdx: i });
      continue;
    }

    const isImportant =
      Boolean(step.isWaitingApproval) ||
      Boolean(step.requestedInteraction) ||
      stUpper.includes('ERROR') ||
      stUpper.includes('FAIL') ||
      stUpper.includes('WAITING');
    const isLast = i === steps.length - 1;

    if (hasTool && !content && !isImportant) {
      if (normTool === 'update_focus' || normTool.endsWith('/update_focus')) {
        recordGroupTimestamp(step);
        const args = parseStepArgs(step);
        const focus = String(args.focus || '').trim();
        if (focus) groupFocusText = focus;
        if (thinking) pendingThinking = pendingThinking ? `${pendingThinking}\n\n${thinking}` : thinking;
        continue;
      }
      if (normTool === 'update_steps' || normTool.endsWith('/update_steps')) {
        recordGroupTimestamp(step);
        const args = parseStepArgs(step);
        if (Array.isArray(args.steps) && args.steps.length > 0) {
          const parsedSteps: StepChecklistItem[] = args.steps
            .filter((s: any) => s && typeof s.title === 'string' && s.title.trim())
            .map((s: any) => {
              const st = String(s.status || 'pending').toLowerCase();
              const valid: ChecklistStatus =
                st === 'in_progress' || st === 'done' || st === 'skipped' || st === 'failed'
                  ? st
                  : 'pending';
              return { title: String(s.title).trim(), status: valid };
            });
          if (parsedSteps.length > 0) {
            latestTurnChecklist = parsedSteps;
            groupHasChecklistUpdate = true;
          }
        }
        if (thinking) pendingThinking = pendingThinking ? `${pendingThinking}\n\n${thinking}` : thinking;
        continue;
      }
    }

    if (compactMode && hasTool && !content && !isImportant && isMetaNoiseTool(primaryName)) {
      recordGroupTimestamp(step);
      if (!(isLast && isConversationRunning)) {
        if (thinking) pendingThinking = pendingThinking ? `${pendingThinking}\n\n${thinking}` : thinking;
        continue;
      }
    }

    if (hasTool && !content) {
      recordGroupTimestamp(step);
      if (thinking) pendingThinking = pendingThinking ? `${pendingThinking}\n\n${thinking}` : thinking;
      currentGroup.push({ step, origIdx: i });
      continue;
    }

    if (hasTool && content) {
      recordGroupTimestamp(step);
      currentGroup.push({ step, origIdx: i });
      flushGroup(false);
      const combinedThinking = [pendingThinking, thinking].filter(Boolean).join('\n\n') || undefined;
      pendingThinking = '';
      blocks.push({ kind: 'assistant', step, origIdx: i, embeddedThinking: combinedThinking });
      continue;
    }

    if (!hasTool && !content && thinking) {
      if (compactMode) {
        pendingThinking = pendingThinking ? `${pendingThinking}\n\n${thinking}` : thinking;
        continue;
      }
      flushGroup(false);
      blocks.push({ kind: 'assistant', step, origIdx: i, embeddedThinking: thinking });
      continue;
    }

    if (content) {
      flushGroup(false);
      const combinedThinking = [pendingThinking, thinking].filter(Boolean).join('\n\n') || undefined;
      pendingThinking = '';
      blocks.push({ kind: 'assistant', step, origIdx: i, embeddedThinking: combinedThinking });
    }
  }

  flushGroup(true);
  return blocks;
}

function getToolCategory(toolName: string, hasCmd: boolean): {
  label: string;
  icon: React.ReactNode;
  accent: string;
  badgeBg: string;
} {
  const n = toolName.toLowerCase();
  if (hasCmd || n.includes('run_command') || n.includes('terminal') || n.includes('exec')) {
    return {
      label: 'TERMINAL COMMAND',
      icon: <Terminal className="w-4 h-4 text-sky-400" />,
      accent: 'text-sky-400',
      badgeBg: 'bg-sky-500/15',
    };
  }
  if (n.includes('edit') || n.includes('write') || n.includes('patch')) {
    return {
      label: 'FILE EDIT',
      icon: <FilePen className="w-4 h-4 text-violet-400" />,
      accent: 'text-violet-400',
      badgeBg: 'bg-violet-500/15',
    };
  }
  if (n.includes('read') || n.includes('view') || n.includes('search') || n.includes('grep')) {
    return {
      label: 'CODE INSPECTION',
      icon: <FileSearch className="w-4 h-4 text-cyan-400" />,
      accent: 'text-cyan-400',
      badgeBg: 'bg-cyan-500/15',
    };
  }
  if (n.includes('subagent') || n.includes('message') || n.includes('task')) {
    return {
      label: n.toUpperCase().replace(/_/g, ' '),
      icon: <Bot className="w-4 h-4 text-teal-400" />,
      accent: 'text-teal-400',
      badgeBg: 'bg-teal-500/15',
    };
  }
  return {
    label: (toolName || 'TOOL CALL').toUpperCase().replace(/_/g, ' '),
    icon: <Wrench className="w-4 h-4 text-blue-400" />,
    accent: 'text-blue-400',
    badgeBg: 'bg-blue-500/15',
  };
}

const LazyImage: React.FC<{ client: AgyBridgeClient; imgPath: string }> = ({ client, imgPath }) => {
  const [src, setSrc] = useState<string>('');
  useEffect(() => {
    let active = true;
    void client
      .rpc<{ mimeType?: string; base64?: string }>('getImage', { path: imgPath })
      .then((res) => {
        if (active && res?.base64 && res?.mimeType) {
          setSrc(`data:${res.mimeType};base64,${res.base64}`);
        }
      })
      .catch(() => { });


    return () => {
      active = false;
    };
  }, [imgPath]);

  if (!src) return null;
  return <img src={src} alt="attachment" className="mt-2 max-h-56 rounded-xl border border-white/10" />;
};

async function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

async function compressImageFile(file: File): Promise<ImageAttachmentRef | null> {
  const MAX_RAW_BYTES = 350 * 1024;
  const MAX_DIM = 1600;
  try {
    const originalDataUrl = await readFileAsDataUrl(file);
    const origComma = originalDataUrl.indexOf(',');
    if (origComma < 0) return null;
    const origBase64 = originalDataUrl.slice(origComma + 1);

    if (
      !file.type.startsWith('image/') ||
      file.type === 'image/gif' ||
      file.size <= MAX_RAW_BYTES
    ) {
      return {
        fileName: file.name,
        mimeType: file.type || 'image/png',
        base64: origBase64,
      };
    }

    let width = 0;
    let height = 0;
    let drawSource: CanvasImageSource | null = null;
    let cleanup: (() => void) | null = null;

    if (typeof createImageBitmap === 'function') {
      const bmp = await createImageBitmap(file);
      width = bmp.width;
      height = bmp.height;
      drawSource = bmp;
      cleanup = () => bmp.close();
    } else {
      const objUrl = URL.createObjectURL(file);
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image load failed'));
        el.src = objUrl;
      });
      width = img.naturalWidth || img.width;
      height = img.naturalHeight || img.height;
      drawSource = img;
      cleanup = () => URL.revokeObjectURL(objUrl);
    }

    try {
      const scale = Math.min(1, MAX_DIM / Math.max(width || 1, height || 1));
      const targetW = Math.max(1, Math.round(width * scale));
      const targetH = Math.max(1, Math.round(height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx || !drawSource) {
        return { fileName: file.name, mimeType: file.type || 'image/png', base64: origBase64 };
      }
      ctx.drawImage(drawSource, 0, 0, targetW, targetH);
      const compressedUrl = canvas.toDataURL('image/jpeg', 0.82);
      const compComma = compressedUrl.indexOf(',');
      if (compComma >= 0) {
        const compBase64 = compressedUrl.slice(compComma + 1);
        if (compBase64.length < origBase64.length) {
          const jpgName = file.name.replace(/\.[^.]+$/, '') + '.jpg';
          return {
            fileName: jpgName,
            mimeType: 'image/jpeg',
            base64: compBase64,
          };
        }
      }
      return { fileName: file.name, mimeType: file.type || 'image/png', base64: origBase64 };
    } finally {
      cleanup?.();
    }
  } catch {
    return null;
  }
}

interface ChatTimelineProps {
  client: AgyBridgeClient;
  timelineBlocks: TimelineBlock[];
  compactMode: boolean;
  isConversationRunning: boolean;
  expandedThinking: Record<number, boolean>;
  expandedTools: Record<number, boolean>;
  expandedGroups: Record<string, boolean>;
  copiedIdx: number | null;
  onDeleteQueued: (stepIndex?: number) => Promise<void>;
  onCopyContent: (idx: number, raw: string) => Promise<void>;
  onToggleThinking: (origIdx: number) => void;
  onToggleTool: (origIdx: number) => void;
  onToggleGroup: (groupId: string) => void;
  onPreviewFile: (path: string) => void;
  onRequestRevert: (stepIndex: number) => void;
  onSendTerminalInput: (terminalId: string, input: string) => Promise<void>;
  onOpenQuota?: () => void;
}

const TerminalStdinBar: React.FC<{
  terminalId: string;
  onSend: (terminalId: string, input: string) => Promise<void>;
}> = ({ terminalId, onSend }) => {
  const { t } = useI18n();
  const [val, setVal] = useState('');
  const [busy, setBusy] = useState(false);

  const sendRaw = async (data: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await onSend(terminalId, data);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-2 pt-2 border-t border-white/[0.08] space-y-1.5">
      <div className="flex items-center gap-1.5 flex-wrap">
        {[
          { label: 'y', data: 'y\n' },
          { label: 'n', data: 'n\n' },
          { label: 'Enter', data: '\n' },
          { label: t('sendCtrlC'), data: '\x03' },
        ].map((chip) => (
          <button
            key={chip.label}
            type="button"
            disabled={busy}
            onClick={() => void sendRaw(chip.data)}
            className="px-2 py-0.5 rounded-full bg-[#1C1E22] hover:bg-white/10 border border-white/10 text-[10px] font-mono text-slate-200 disabled:opacity-40"
          >
            {chip.label}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-1.5">
        <input
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              const payload = `${val}\n`;
              setVal('');
              void sendRaw(payload);
            }
          }}
          placeholder={t('terminalInputPlaceholder')}
          className="flex-1 min-w-0 rounded-full bg-[#0B0C0E] border border-white/10 px-2.5 py-1 text-[11px] font-mono text-slate-100 placeholder-slate-500 focus:outline-none focus:border-blue-500"
        />
        <button
          type="button"
          disabled={busy || !val}
          onClick={() => {
            const payload = `${val}\n`;
            setVal('');
            void sendRaw(payload);
          }}
          className="px-2.5 py-1 rounded-full bg-[#2563EB] text-[10px] font-semibold text-white disabled:opacity-40"
        >
          {t('send')}
        </button>
      </div>
    </div>
  );
};

const ChatTimeline: React.FC<ChatTimelineProps> = React.memo(
  ({
    client,
    timelineBlocks,
    compactMode,
    isConversationRunning,
    expandedThinking,
    expandedTools,
    expandedGroups,
    copiedIdx,
    onDeleteQueued,
    onCopyContent,
    onToggleThinking,
    onToggleTool,
    onToggleGroup,
    onPreviewFile,
    onRequestRevert,
    onSendTerminalInput,
    onOpenQuota,
  }) => {
    const { t } = useI18n();
    const [checklistOpenOverrides, setChecklistOpenOverrides] = useState<Record<string, boolean>>({});
    const [expandedErrors, setExpandedErrors] = useState<Record<number, boolean>>({});

    const renderSlimToolRow = (item: { step: TrajectoryStep; origIdx: number }, nested = false) => {
      const { step, origIdx } = item;
      const toolCalls = step.toolCalls || step.plannerResponse?.toolCalls || [];
      const primaryToolName = String(toolCalls[0]?.name || toolCalls[0]?.toolName || '');
      const cat = getToolCategory(primaryToolName, Boolean(step.runCommand));
      const info = summarizeToolStep(step);
      const toolResultStr =
        typeof step.toolResult === 'string'
          ? step.toolResult
          : step.toolResult
            ? JSON.stringify(step.toolResult, null, 2)
            : '';
      const hasDetails = Boolean(toolResultStr || info.detailCommand);
      const isOpen = Boolean(expandedTools[origIdx]);
      const terminalId = step.runCommand?.terminalId || step.runCommand?.commandId;
      const showTerminalInput = Boolean(info.kind === 'cmd' && info.isRunning && terminalId);

      return (
        <div
          key={`t-${origIdx}`}
          className={
            nested
              ? 'py-2 px-3'
              : 'rounded-xl bg-[#141518] border border-white/[0.07] px-3 py-2'
          }
        >
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              disabled={!hasDetails}
              onClick={() => hasDetails && onToggleTool(origIdx)}
              className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left"
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="shrink-0 opacity-90">{cat.icon}</span>
                <span className="text-xs text-slate-200 truncate">{info.title}</span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {info.isError ? (
                  <span className="w-2 h-2 rounded-full bg-red-400" />
                ) : info.isRunning ? (
                  <span className="w-2 h-2 rounded-full bg-blue-400 animate-pulse" />
                ) : (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                )}
                {hasDetails &&
                  (isOpen ? (
                    <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                  ))}
              </div>
            </button>
            {info.filePath && (
              <button
                type="button"
                onClick={() => onPreviewFile(info.filePath!)}
                className="p-1 rounded-lg hover:bg-white/10 text-sky-400 hover:text-sky-300 shrink-0"
                title={t('filePreview')}
              >
                <FileCode2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {isOpen && hasDetails && (
            <div className="mt-2 rounded-lg bg-[#0B0C0E] border border-white/[0.06] p-2.5 space-y-1.5">
              {info.detailCommand && (
                <div className="text-[11px] font-mono text-sky-300 break-all">$ {info.detailCommand}</div>
              )}
              {toolResultStr && (
                <pre className="text-[11px] font-mono text-slate-300 overflow-x-auto max-h-56 whitespace-pre-wrap break-words">
                  {toolResultStr}
                </pre>
              )}
            </div>
          )}

          {showTerminalInput && terminalId && (
            <TerminalStdinBar terminalId={terminalId} onSend={onSendTerminalInput} />
          )}
        </div>
      );
    };



    return (
      <>
        {timelineBlocks.map((block) => {
          if (block.kind === 'user') {
            const { step, origIdx } = block;
            const isQueued = step.status === 'QUEUED';
            const timeStr = formatTime(step.metadata?.createdAt);
            const userText = step.userInput?.userResponse || step.userInput?.text || '';


            return (
              <div key={`u-${origIdx}`} className="flex justify-end">
                <div
                  className={`max-w-[85%] rounded-2xl rounded-br-md px-3.5 py-2.5 text-sm ${isQueued
                      ? 'bg-[#172136] border border-blue-500/45 text-blue-50'
                      : 'bg-[#1C1E22] border border-white/[0.08] text-slate-100'
                    }`}
                >
                  {isQueued && (
                    <div className="flex items-center justify-between gap-3 text-[10px] uppercase tracking-wider text-blue-300 mb-1">
                      <span>{t('queued')}</span>
                      {step.stepIndex !== undefined && (
                        <button
                          type="button"
                          onClick={() => void onDeleteQueued(step.stepIndex)}
                          className="text-red-300 hover:text-red-200"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  )}
                  <div className="whitespace-pre-wrap break-words leading-relaxed">{userText}</div>
                  {step.userInput?.images?.map((img, i) =>
                    img.path ? <LazyImage key={i} client={client} imgPath={img.path} /> : null
                  )}
                  <div className="flex items-center justify-between gap-3 mt-1.5">
                    {timeStr ? <span className="text-[11px] text-slate-500">{timeStr}</span> : <span />}
                    {!isQueued && step.stepIndex !== undefined && (
                      <button
                        type="button"
                        onClick={() => onRequestRevert(step.stepIndex!)}
                        className="p-0.5 rounded text-slate-500 hover:text-slate-200 transition"
                        title={t('revertToStep')}
                      >
                        <RotateCcw className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          }

          if (block.kind === 'error') {
            const { step, origIdx } = block;
            const err = step.errorInfo || {
              shortError:
                (step.plannerResponse?.content || '').trim() || t('errorStatus'),
            };
            const isQuota = Boolean(err.isQuota);
            const isLatestBlock = block === timelineBlocks[timelineBlocks.length - 1];
            const isOpen = expandedErrors[origIdx] ?? isLatestBlock;
            const hasBody = Boolean(err.errorId || err.userMessage || (isQuota && onOpenQuota));

            return (
              <div
                key={`err-${origIdx}`}
                className={`rounded-2xl border overflow-hidden ${
                  isQuota
                    ? 'bg-[#1A1512] border-amber-500/35'
                    : 'bg-[#191215] border-red-500/35'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    if (hasBody) setExpandedErrors((prev) => ({ ...prev, [origIdx]: !isOpen }));
                  }}
                  className={`w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs ${
                    hasBody ? 'cursor-pointer hover:bg-white/[0.03]' : 'cursor-default'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {isQuota ? (
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                    ) : (
                      <XCircle className="w-4 h-4 text-red-400 shrink-0" />
                    )}
                    <span
                      className={`font-medium truncate ${
                        isQuota ? 'text-amber-200' : 'text-red-200'
                      }`}
                    >
                      {t('errorBannerLabel')} {err.shortError}
                    </span>
                  </div>
                  {hasBody &&
                    (isOpen ? (
                      <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    ))}
                </button>
                {isOpen && hasBody && (
                  <div className="px-3.5 pb-3 pt-2 border-t border-white/[0.06] space-y-2 text-xs">
                    {err.errorId && (
                      <div className="font-mono text-[11px] text-slate-400 break-all">
                        Error ID: {err.errorId}
                      </div>
                    )}
                    {err.userMessage && (
                      <div className="text-slate-300 leading-relaxed whitespace-pre-wrap">
                        {err.userMessage}
                      </div>
                    )}
                    {isQuota && onOpenQuota && (
                      <button
                        type="button"
                        onClick={onOpenQuota}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/30 text-[11px] font-medium text-amber-200 transition"
                      >
                        <Gauge className="w-3.5 h-3.5" />
                        {t('viewQuotaBtn')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          }

          if (block.kind === 'assistant') {
            const { step, origIdx, embeddedThinking } = block;
            const content = step.plannerResponse?.content || '';
            const thinking = embeddedThinking ?? (step.plannerResponse?.thinking || '');
            const timeStr = formatTime(step.metadata?.createdAt);
            const isThinkOpen = Boolean(expandedThinking[origIdx]);


            return (
              <div key={`a-${origIdx}`} className="rounded-2xl bg-[#121317] border border-white/25 p-3.5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <AgyLogo size={18} />
                    <span className="text-sm font-semibold text-white">{t('appName')}</span>
                  </div>
                  <div className="flex items-center gap-2 text-xs text-slate-400">
                    {content && (
                      <button
                        type="button"
                        onClick={() => void onCopyContent(origIdx, content)}
                        className="p-1 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white"
                        title="Copy"
                      >
                        {copiedIdx === origIdx ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}
                    {timeStr && <span>{timeStr}</span>}
                  </div>
                </div>

                {thinking && (
                  <div className="rounded-xl bg-[#0B0C0E] border border-white/[0.09] overflow-hidden">
                    <button
                      type="button"
                      onClick={() => onToggleThinking(origIdx)}
                      className="w-full flex items-center gap-2 px-3 py-2.5 text-xs text-slate-300 hover:text-white"
                    >
                      <Lightbulb className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <span className="font-medium">{t('thoughtProcess')}</span>
                      {isThinkOpen ? (
                        <ChevronDown className="w-3.5 h-3.5 ml-auto text-slate-400" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 ml-auto text-slate-400" />
                      )}
                    </button>
                    {isThinkOpen && (
                      <div className="px-3 pb-3 pt-2 text-xs text-slate-400 whitespace-pre-wrap border-t border-white/[0.06] leading-relaxed">
                        {thinking}
                      </div>
                    )}
                  </div>
                )}

                {content && (
                  <div
                    className="agy-md"
                    dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(content) }}
                  />
                )}
              </div>
            );
          }

          const checklistEl = (() => {
            if (!block.checklist || block.checklist.length === 0) return null;
            const list = block.checklist;
            const doneCount = list.filter((s) => s.status === 'done').length;
            const allDone =
              doneCount === list.length && !list.some((s) => s.status === 'in_progress');
            const isChecklistOpen = checklistOpenOverrides[block.id] ?? !allDone;
            return (
              <div className="rounded-xl bg-[#13151A] border border-white/[0.09] overflow-hidden">
                <button
                  type="button"
                  onClick={() =>
                    setChecklistOpenOverrides((prev) => ({
                      ...prev,
                      [block.id]: !isChecklistOpen,
                    }))
                  }
                  className="w-full flex items-center justify-between gap-2 px-3 py-2 text-xs text-slate-200 hover:text-white"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <ListChecks className="w-3.5 h-3.5 text-blue-400 shrink-0" />
                    <span className="font-medium truncate">{t('stepsProgress')}</span>
                    <span className="px-1.5 py-0.5 rounded-full bg-white/[0.06] text-[10px] font-mono text-slate-300 tabular-nums shrink-0">
                      {doneCount}/{list.length}
                    </span>
                  </div>
                  {isChecklistOpen ? (
                    <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                  )}
                </button>
                {isChecklistOpen && (
                  <div className="border-t border-white/[0.06] px-3 py-2 space-y-1.5 bg-[#0E1014]">
                    {list.map((st, idx) => (
                      <div key={idx} className="flex items-start gap-2 text-xs">
                        {st.status === 'done' ? (
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                        ) : st.status === 'in_progress' ? (
                          <Loader2 className="w-3.5 h-3.5 text-blue-400 animate-spin shrink-0 mt-0.5" />
                        ) : st.status === 'failed' ? (
                          <XCircle className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
                        ) : st.status === 'skipped' ? (
                          <MinusCircle className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-0.5" />
                        ) : (
                          <Circle className="w-3.5 h-3.5 text-slate-600 shrink-0 mt-0.5" />
                        )}
                        <span
                          className={
                            st.status === 'in_progress'
                              ? 'text-[#7DD3FC] font-medium leading-snug'
                              : st.status === 'done' || st.status === 'skipped'
                                ? 'text-slate-400 leading-snug'
                                : st.status === 'failed'
                                  ? 'text-red-300 leading-snug'
                                  : 'text-slate-300 leading-snug'
                          }
                        >
                          {st.title}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })();

          if (!compactMode) {
            return (
              <div key={block.id} className="space-y-2">
                {checklistEl}
                {block.isActiveGroup && isConversationRunning && block.focusText && (
                  <div className="rounded-xl bg-[#141518] border border-blue-500/30 px-3 py-2 flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-2 h-2 rounded-full bg-blue-400 animate-pulse shrink-0" />
                      <span className="truncate text-[#7DD3FC]">{block.focusText}</span>
                    </div>
                    <LiveElapsed startMs={block.startedAtMs || Date.now()} />
                  </div>
                )}
                {block.items.map((item) => renderSlimToolRow(item, false))}
              </div>
            );
          }

          const durationMs =
            block.startedAtMs && block.endedAtMs && block.endedAtMs > block.startedAtMs
              ? block.endedAtMs - block.startedAtMs
              : 0;

          if (
            block.items.length === 1 &&
            !checklistEl &&
            !block.focusText &&
            !block.isActiveGroup &&
            durationMs < 1000
          ) {
            return renderSlimToolRow(block.items[0], false);
          }

          const summaries = block.items.map((it) => summarizeToolStep(it.step));
          const editCount = summaries.filter((s) => s.kind === 'edit').length;
          const cmdCount = summaries.filter((s) => s.kind === 'cmd').length;
          const readCount = summaries.filter((s) => s.kind === 'read').length;
          const activeItem = [...summaries].reverse().find((s) => s.isRunning);
          const hasError = summaries.some((s) => s.isError);
          const isGroupOpen = Boolean(expandedGroups[block.id]) || hasError;
          const isLiveGroup = Boolean(block.isActiveGroup && isConversationRunning);

          const parts: string[] = [];
          if (editCount) parts.push(`${editCount} ${t('filesEdited')}`);
          if (cmdCount) parts.push(`${cmdCount} ${t('commandsRun')}`);
          if (readCount) parts.push(`${readCount} ${t('filesRead')}`);

          const liveLabel = block.focusText || activeItem?.title || t('workingStatus');
          const doneLabel =
            durationMs >= 1000
              ? `${t('workedFor')} ${formatElapsed(durationMs)}${
                  block.items.length > 0
                    ? ` · ${block.items.length} ${t('stepsCompleted')}${parts.length ? ` (${parts.join(', ')})` : ''}`
                    : ''
                }`
              : `${block.items.length} ${t('stepsCompleted')}${parts.length ? ` · ${parts.join(', ')}` : ''}`;

          const showGroupRow = block.items.length > 0 || (isLiveGroup && Boolean(block.focusText)) || durationMs >= 1000;

          return (
            <div key={block.id} className="space-y-2">
              {checklistEl}
              {showGroupRow && (
                <div className="rounded-xl bg-[#141518] border border-white/[0.08] overflow-hidden">
                  <button
                    type="button"
                    onClick={() => {
                      if (block.items.length > 0) onToggleGroup(block.id);
                    }}
                    className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-xs text-slate-300 ${
                      block.items.length > 0 ? 'hover:text-white cursor-pointer' : 'cursor-default'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {hasError ? (
                        <span className="w-2 h-2 rounded-full bg-red-400 shrink-0" />
                      ) : isLiveGroup ? (
                        <span className="w-2 h-2 rounded-full bg-blue-400 animate-pulse shrink-0" />
                      ) : (
                        <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      )}
                      <span className={`truncate ${isLiveGroup ? 'text-[#7DD3FC]' : 'text-slate-300'}`}>
                        {isLiveGroup ? liveLabel : doneLabel}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {isLiveGroup && <LiveElapsed startMs={block.startedAtMs || Date.now()} />}
                      {block.items.length > 0 &&
                        (isGroupOpen ? (
                          <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                        ))}
                    </div>
                  </button>

                  {isGroupOpen && block.items.length > 0 && (
                    <div className="border-t border-white/[0.06] divide-y divide-white/[0.05] bg-[#101115]">
                      {block.items.map((item) => renderSlimToolRow(item, true))}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </>
    );
  }
);

export const ChatView: React.FC<ChatViewProps> = ({
  client,
  cascadeId,
  summary,
  onBack,
  onOpenSession,
  onOpenQuota,
}) => {
  const { t } = useI18n();
  const [detail, setDetail] = useState<TrajectoryDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [text, setText] = useState('');
  const [images, setImages] = useState<ImageAttachmentRef[]>([]);
  const [audioNote, setAudioNote] = useState<PendingAudio | null>(null);
  const [recording, setRecording] = useState(false);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [selectedModel, setSelectedModel] = useState(() => loadPreferredModel() ?? '');
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState('');
  const [expandedThinking, setExpandedThinking] = useState<Record<number, boolean>>({});
  const [expandedTools, setExpandedTools] = useState<Record<number, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [compactMode, setCompactMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem(COMPACT_TOOLS_KEY) !== 'false';
    } catch {
      return true;
    }
  });
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [questionSelections, setQuestionSelections] = useState<Record<number, string[]>>({});
  const [questionText, setQuestionText] = useState('');

  const [diffOpen, setDiffOpen] = useState(false);
  const [diffMeta, setDiffMeta] = useState<DiffResult | null>(null);
  const [diffReloadKey, setDiffReloadKey] = useState(0);
  const [artifactsOpen, setArtifactsOpen] = useState(false);

  const [execMode, setExecMode] = useState<ChatExecutionMode>(() => {
    try {
      return localStorage.getItem(EXEC_MODE_KEY) === 'plan' ? 'plan' : 'fast';
    } catch {
      return 'fast';
    }
  });
  const [pickerMode, setPickerMode] = useState<'slash' | 'file' | null>(null);
  const [pickerQuery, setPickerQuery] = useState('');
  const [previewFilePath, setPreviewFilePath] = useState<string | null>(null);
  const [revertStepIndex, setRevertStepIndex] = useState<number | null>(null);
  const [reverting, setReverting] = useState(false);

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const timelineContentRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const forceScrollNextRef = useRef(true);
  const programmaticScrollUntilRef = useRef<number>(0);
  const inFlightRef = useRef(false);
  const pendingReloadRef = useRef(false);
  const debounceTimerRef = useRef<number | null>(null);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pickerRef = useRef<ComposerPickersHandle | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordStartRef = useRef<number>(0);

  const supportsMic =
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined';

  const loadTrajectory = useCallback(async () => {
    if (inFlightRef.current) {
      pendingReloadRef.current = true;
      return;
    }
    inFlightRef.current = true;
    try {
      const res = await client.rpc<TrajectoryDetail>('getTrajectory', { cascadeId });
      setDetail(res);
      if (res?.trajectory?.model?.model && loadPreferredModel() === null) {
        setSelectedModel((prev) => prev || res.trajectory?.model?.model || '');
      }
    } catch {
    } finally {
      inFlightRef.current = false;
      setLoading(false);
      if (pendingReloadRef.current) {
        pendingReloadRef.current = false;
        void loadTrajectory();
      }
    }
  }, [client, cascadeId]);

  const scheduleLoad = useCallback(
    (delayMs = 250) => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        void loadTrajectory();
      }, delayMs);
    },
    [loadTrajectory]
  );

  const handleUserScrollIntent = useCallback(() => {
    programmaticScrollUntilRef.current = 0;
  }, []);

  const handleScroll = useCallback(() => {
    if (Date.now() < programmaticScrollUntilRef.current) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    isNearBottomRef.current = nearBottom;
    setShowScrollBtn(!nearBottom);
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = scrollContainerRef.current;
    programmaticScrollUntilRef.current = Date.now() + (behavior === 'smooth' ? 500 : 120);
    isNearBottomRef.current = true;
    setShowScrollBtn(false);
    if (!el) return;
    if (behavior === 'smooth') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    forceScrollNextRef.current = true;
    isNearBottomRef.current = true;
    setShowScrollBtn(false);
    void loadTrajectory();
    void client
      .rpc<{ models: ModelInfo[]; defaultModel: { model: string } | null }>('getModels')
      .then((res) => {
        const available = (res?.models || []).filter((m) => m.available !== false);
        setModels(available);
        const saved = loadPreferredModel();
        if (saved !== null) {
          if (saved && !available.some((m) => m.model === saved)) {
            const fallback = res?.defaultModel?.model || '';
            setSelectedModel(fallback);
            savePreferredModel(fallback);
          }
          return;
        }
        if (res?.defaultModel?.model) {
          setSelectedModel((prev) => prev || res.defaultModel?.model || '');
        }
      })
      .catch(() => { });

    const unsub = client.onEvent((ev) => {
      if (
        (ev.event === 'trajectory_updated' || ev.event === 'trajectory_status_changed') &&
        (ev.data.cascadeId === cascadeId || ev.data.conversationId === cascadeId)
      ) {
        scheduleLoad(250);
      }
    });

    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void loadTrajectory();
      }
    };
    document.addEventListener('visibilitychange', onVis);



    return () => {
      unsub();
      document.removeEventListener('visibilitychange', onVis);
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [client, cascadeId, loadTrajectory, scheduleLoad]);

  const statusUpper = String(detail?.trajectory?.status || summary?.status || '').toUpperCase();
  const isRunning = statusUpper.includes('RUNNING') || statusUpper.includes('BUSY') || statusUpper.includes('IN_PROGRESS');
  const isWaiting = statusUpper.includes('WAITING') || statusUpper.includes('APPROVAL') || statusUpper.includes('INPUT');

  useEffect(() => {
    const contentEl = timelineContentRef.current;
    if (!contentEl || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (forceScrollNextRef.current || isNearBottomRef.current) {
        forceScrollNextRef.current = false;
        scrollToBottom('auto');
      }
    });
    ro.observe(contentEl);
    return () => ro.disconnect();
  }, [cascadeId, scrollToBottom]);

  useEffect(() => {
    if (!forceScrollNextRef.current && !isNearBottomRef.current) return;
    const rafId = window.requestAnimationFrame(() => {
      forceScrollNextRef.current = false;
      scrollToBottom('auto');
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [cascadeId, detail, isWaiting, scrollToBottom]);

  useEffect(() => {
    if (!isRunning && !isWaiting) return;
    const interval = window.setInterval(() => {
      void loadTrajectory();
    }, 5000);


    return () => {
      window.clearInterval(interval);
    };
  }, [isRunning, isWaiting, loadTrajectory]);
  const steps = detail?.trajectory?.steps || [];
  const waitingStep = [...steps]
    .reverse()
    .find(
      (s) =>
        s.isWaitingApproval ||
        String(s.status || '').toUpperCase().includes('WAITING') ||
        Boolean(s.requestedInteraction)
    );

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    const processed = await Promise.all(files.map((file) => compressImageFile(file)));
    const valid = processed.filter((item): item is ImageAttachmentRef => item !== null);
    if (valid.length > 0) {
      setImages((prev) => [...prev, ...valid]);
    }
  };

  const toggleVoiceRecording = async () => {
    if (recording && recorderRef.current) {
      recorderRef.current.stop();
      setRecording(false);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const candidates = ['audio/webm', 'audio/mp4', 'audio/ogg'];
      const chosenType =
        typeof MediaRecorder.isTypeSupported === 'function'
          ? candidates.find((t) => MediaRecorder.isTypeSupported(t))
          : undefined;
      const rec = chosenType
        ? new MediaRecorder(stream, { mimeType: chosenType })
        : new MediaRecorder(stream);
      const chunks: BlobPart[] = [];
      recordStartRef.current = Date.now();
      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };
      rec.onstop = () => {
        stream.getTracks().forEach((tr) => tr.stop());
        const resolvedMime = rec.mimeType || chosenType || 'audio/webm';
        const blob = new Blob(chunks, { type: resolvedMime });
        const reader = new FileReader();
        reader.onload = () => {
          const str = String(reader.result || '');
          const idx = str.indexOf(',');
          if (idx >= 0) {
            const ext = resolvedMime.includes('webm')
              ? 'webm'
              : resolvedMime.includes('ogg')
                ? 'ogg'
                : 'm4a';
            setAudioNote({
              base64: str.slice(idx + 1),
              fileName: `voicenote.${ext}`,
              mimeType: resolvedMime,
              durationMs: Date.now() - recordStartRef.current,
            });
          }
        };
        reader.readAsDataURL(blob);
      };
      recorderRef.current = rec;
      rec.start();
      setRecording(true);
    } catch {
      setActionError('Microphone permission denied.');
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if ((!text.trim() && images.length === 0 && !audioNote) || sending) return;
    setSending(true);
    setActionError('');
    setPickerMode(null);
    try {
      const res = await client.rpc<{ sideQuestionCascadeId?: string }>('sendUserMessage', {
        cascadeId,
        text: text.trim(),
        images: images.length > 0 ? images : undefined,
        audio: audioNote || undefined,
        model: selectedModel || undefined,
        mode: execMode,
      });
      setText('');
      setImages([]);
      setAudioNote(null);
      if (res?.sideQuestionCascadeId) {
        onOpenSession?.(res.sideQuestionCascadeId);
        return;
      }
      forceScrollNextRef.current = true;
      await loadTrajectory();
    } catch (err: any) {
      setActionError(err?.message || 'Failed to send');
    } finally {
      setSending(false);
    }
  };

  const handleCompact = useCallback(async () => {
    setActionError('');
    await client.rpc('sendUserMessage', {
      cascadeId,
      text: '/compact',
      model: selectedModel || undefined,
    });
    forceScrollNextRef.current = true;
    await loadTrajectory();
  }, [client, cascadeId, selectedModel, loadTrajectory]);

  const handleConfirmRevert = async () => {
    if (revertStepIndex === null || reverting) return;
    setReverting(true);
    setActionError('');
    try {
      await client.rpc('revertToStep', { cascadeId, stepIndex: revertStepIndex });
      setRevertStepIndex(null);
      await loadTrajectory();
    } catch (err: any) {
      setActionError(err?.message || 'Revert failed');
    } finally {
      setReverting(false);
    }
  };

  const handleSendTerminalInput = useCallback(
    async (terminalId: string, input: string) => {
      setActionError('');
      try {
        await client.rpc('sendTerminalInput', { terminalId, input });
      } catch (err: any) {
        setActionError(err?.message || 'Terminal input failed');
      }
    },
    [client]
  );

  const toggleExecMode = () => {
    setExecMode((prev) => {
      const next: ChatExecutionMode = prev === 'plan' ? 'fast' : 'plan';
      try {
        localStorage.setItem(EXEC_MODE_KEY, next);
      } catch { }
      return next;
    });
  };

  const handleComposerTextChange = (nextText: string) => {
    setText(nextText);
    const slashMatch = nextText.match(/^\/([^\s]*)$/);
    if (slashMatch) {
      setPickerMode('slash');
      setPickerQuery(slashMatch[1] || '');
      return;
    }
    const atMatch = nextText.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch) {
      setPickerMode('file');
      setPickerQuery(atMatch[1] || '');
      return;
    }
    if (pickerMode) {
      setPickerMode(null);
      setPickerQuery('');
    }
  };

  const insertSlashCommand = (name: string) => {
    const next = text.match(/^\/([^\s]*)$/) ? `/${name} ` : `${text.trimEnd()}${text.trim() ? ' ' : ''}/${name} `;
    setText(next);
    setPickerMode(null);
    setPickerQuery('');
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const insertFileMention = (relPath: string) => {
    const replaced = text.replace(/(?:^|\s)@([^\s]*)$/, (m) => {
      const lead = m.startsWith(' ') || m.startsWith('\n') ? m[0] : '';
      return `${lead}@${relPath} `;
    });
    const next = replaced !== text ? replaced : `${text}${text && !text.endsWith(' ') ? ' ' : ''}@${relPath} `;
    setText(next);
    setPickerMode(null);
    setPickerQuery('');
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const handleCancel = async () => {
    setActionError('');
    try {
      await client.rpc('cancelCascade', { cascadeId, conversationId: summary?.conversationId });
      await loadTrajectory();
    } catch (err: any) {
      setActionError(err?.message || 'Failed to stop');
    }
  };

  const handleDeleteQueued = useCallback(
    async (stepIndex?: number) => {
      if (stepIndex === undefined) return;
      try {
        await client.rpc('deleteQueuedMessage', { cascadeId, stepIndex });
        await loadTrajectory();
      } catch (err: any) {
        setActionError(err?.message || 'Failed to remove queued message');
      }
    },
    [client, cascadeId, loadTrajectory]
  );

  const handleApproval = async (step: TrajectoryStep, allow: boolean) => {
    setActionError('');
    try {
      await client.rpc('handleUserInteraction', {
        cascadeId,
        stepIndex: step.stepIndex,
        sourceTrajectoryStepInfo: step.sourceTrajectoryStepInfo || step.metadata?.sourceTrajectoryStepInfo,
        interaction: { case: 'permission', value: { allow } },
      });
      await loadTrajectory();
    } catch (err: any) {
      setActionError(err?.message || 'Interaction failed');
    }
  };

  const handleAskQuestionSubmit = async (step: TrajectoryStep, questions: AskQuestionItem[], skipped = false) => {
    setActionError('');
    try {
      const responses = questions.map((_, idx) => ({
        selectedOptionIds: questionSelections[idx] || [],
        writeInResponse: idx === 0 ? questionText.trim() : '',
        skipped,
      }));
      await client.rpc('handleUserInteraction', {
        cascadeId,
        stepIndex: step.stepIndex,
        sourceTrajectoryStepInfo: step.sourceTrajectoryStepInfo || step.metadata?.sourceTrajectoryStepInfo,
        interaction: { askQuestion: { responses } },
      });
      setQuestionText('');
      setQuestionSelections({});
      await loadTrajectory();
    } catch (err: any) {
      setActionError(err?.message || 'Failed to submit answer');
    }
  };

  const copyContent = useCallback(async (idx: number, raw: string) => {
    try {
      await navigator.clipboard.writeText(raw);
      setCopiedIdx(idx);
      window.setTimeout(() => setCopiedIdx((cur) => (cur === idx ? null : cur)), 1500);
    } catch { }
  }, []);

  const toggleThinking = useCallback((origIdx: number) => {
    setExpandedThinking((p) => ({ ...p, [origIdx]: !p[origIdx] }));
  }, []);

  const toggleTool = useCallback((origIdx: number) => {
    setExpandedTools((p) => ({ ...p, [origIdx]: !p[origIdx] }));
  }, []);

  const toggleGroup = useCallback((groupId: string) => {
    setExpandedGroups((p) => ({ ...p, [groupId]: !p[groupId] }));
  }, []);

  const toggleCompactMode = () => {
    setCompactMode((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(COMPACT_TOOLS_KEY, String(next));
      } catch { }
      return next;
    });
  };

  const title = summary?.summary || summary?.annotations?.title || cascadeId.slice(0, 10);
  const wsPath = summary?.workspaces?.[0]?.workspaceFolderAbsoluteUri;
  const wsName = getWorkspaceName(summary);
  const canSend = Boolean(text.trim() || images.length > 0 || audioNote);
  const timelineBlocks = useMemo(
    () => buildTimelineBlocks(steps, compactMode, isRunning),
    [steps, compactMode, isRunning]
  );
  const lastBlock = timelineBlocks[timelineBlocks.length - 1];
  const lastErrorBlock = lastBlock?.kind === 'error' ? lastBlock : undefined;
  const isErrorState = statusUpper.includes('ERROR') || Boolean(lastErrorBlock);
  const isQuotaErrorState = Boolean(lastErrorBlock?.step.errorInfo?.isQuota);
  const modelGroups = useMemo(() => groupModelsByFamily(models), [models]);



  return (
    <div className="flex flex-col h-full bg-[#0A0B0D] overflow-hidden">
      {/* Header */}
      <header className="shrink-0 bg-[#0A0B0D] border-b border-white/[0.06] px-3.5 py-2.5 flex items-center justify-between gap-2.5 safe-top">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <button
            type="button"
            onClick={onBack}
            className="lg:hidden w-9 h-9 rounded-full bg-[#1C1E22] border border-white/[0.08] text-slate-200 hover:text-white flex items-center justify-center shrink-0"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <div className="min-w-0">
            <h1 className="text-[15px] font-semibold text-white truncate">{title}</h1>
            <div className="text-xs text-slate-400 flex items-center gap-1.5 truncate">
              {wsName && <span className="truncate">{wsName}</span>}
              {wsName && <span>·</span>}
              <span
                className={
                  isQuotaErrorState
                    ? 'text-amber-300'
                    : isErrorState
                      ? 'text-red-300'
                      : isWaiting
                        ? 'text-amber-300'
                        : isRunning
                          ? 'text-[#7DD3FC]'
                          : 'text-emerald-400'
                }
              >
                {isQuotaErrorState
                  ? t('quotaReached')
                  : isErrorState
                    ? t('errorStatus')
                    : isWaiting
                      ? t('approvalNeeded')
                      : isRunning
                        ? t('running')
                        : 'Idle'}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <ContextMeter
            usedTokens={detail?.trajectory?.contextWindowUsage?.usedTokens}
            disabled={sending}
            onCompact={handleCompact}
          />
          <button
            type="button"
            onClick={toggleCompactMode}
            className={`w-9 h-9 rounded-full border flex items-center justify-center transition ${compactMode
                ? 'bg-blue-600/20 border-blue-500/40 text-blue-300'
                : 'bg-[#1C1E22] border-white/[0.08] text-slate-300 hover:text-white'
              }`}
            title={compactMode ? t('compactView') : t('detailedView')}
          >
            <Layers className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setDiffOpen(true)}
            className="w-9 h-9 rounded-full bg-[#1C1E22] border border-white/[0.08] text-slate-200 hover:text-white flex items-center justify-center"
            title={t('gitWorkingTree')}
          >
            <GitBranch className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setArtifactsOpen(true)}
            className="w-9 h-9 rounded-full bg-[#1C1E22] border border-white/[0.08] text-slate-200 hover:text-white flex items-center justify-center"
            title={t('artifactsTab')}
          >
            <FileText className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Timeline */}
      <div className="flex-1 relative min-h-0 overflow-hidden">
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          onWheel={handleUserScrollIntent}
          onTouchStart={handleUserScrollIntent}
          style={{ overflowAnchor: 'none' }}
          className="h-full overflow-y-auto px-3.5 py-3.5"
        >
          <div ref={timelineContentRef} className="space-y-3">
            {loading && steps.length === 0 && (
              <div className="py-12 text-center text-sm text-slate-400">{t('loading')}</div>
            )}

          <ChatTimeline
            client={client}
            timelineBlocks={timelineBlocks}
            compactMode={compactMode}
            isConversationRunning={isRunning}
            expandedThinking={expandedThinking}
            expandedTools={expandedTools}
            expandedGroups={expandedGroups}
            copiedIdx={copiedIdx}
            onDeleteQueued={handleDeleteQueued}
            onCopyContent={copyContent}
            onToggleThinking={toggleThinking}
            onToggleTool={toggleTool}
            onToggleGroup={toggleGroup}
            onPreviewFile={setPreviewFilePath}
            onRequestRevert={setRevertStepIndex}
            onSendTerminalInput={handleSendTerminalInput}
            onOpenQuota={onOpenQuota}
          />

          {/* Pending Approval or Ask Question Card */}
          {isWaiting && waitingStep && (() => {
            const questions = waitingStep.requestedInteraction?.askQuestion?.questions;
            if (Array.isArray(questions) && questions.length > 0) {


              return (
                <div className="rounded-2xl bg-[#141518] border border-amber-500/45 p-4 space-y-3">
                  <div className="flex items-center gap-2 text-amber-300 font-semibold text-xs">
                    <HelpCircle className="w-4 h-4" />
                    <span>{t('questionTitle')}</span>
                  </div>
                  {questions.map((q, qi) => (
                    <div key={qi} className="space-y-2">
                      <div className="text-sm text-white font-medium">{q.question}</div>
                      <div className="space-y-1.5">
                        {(q.options || []).map((opt, oi) => {
                          const optId = opt.id || opt.label || opt.text || String(oi);
                          const optLabel = opt.label || opt.text || optId;
                          const multi = Boolean(q.isMultiSelect || q.is_multi_select);
                          const current = questionSelections[qi] || [];
                          const checked = current.includes(optId);


                          return (
                            <button
                              key={optId}
                              type="button"
                              onClick={() => {
                                setQuestionSelections((prev) => {
                                  const arr = prev[qi] || [];
                                  if (multi) {
                                    return {
                                      ...prev,
                                      [qi]: checked ? arr.filter((x) => x !== optId) : [...arr, optId],
                                    };
                                  }
                                  return { ...prev, [qi]: [optId] };
                                });
                              }}
                              className={`w-full text-left px-3 py-2.5 rounded-xl border text-xs transition ${checked
                                  ? 'bg-blue-600/20 border-blue-500 text-white'
                                  : 'bg-[#0B0C0E] border-white/10 text-slate-200'
                                }`}
                            >
                              <div className="font-medium">{optLabel}</div>
                              {opt.description && (
                                <div className="text-[11px] text-slate-400 mt-0.5">{opt.description}</div>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                  <input
                    value={questionText}
                    onChange={(e) => setQuestionText(e.target.value)}
                    placeholder={t('customAnswerPlaceholder')}
                    className="w-full rounded-xl bg-[#0B0C0E] border border-white/10 px-3 py-2.5 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
                  />
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => void handleAskQuestionSubmit(waitingStep, questions, false)}
                      className="flex-1 py-2.5 rounded-full bg-[#2563EB] text-white text-xs font-semibold"
                    >
                      {t('submit')}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleAskQuestionSubmit(waitingStep, questions, true)}
                      className="px-4 py-2.5 rounded-full bg-[#1C1E22] border border-white/10 text-slate-300 text-xs"
                    >
                      {t('skip')}
                    </button>
                  </div>
                </div>
              );
            }

            const isPlanReview = Boolean(
              waitingStep.requestedInteraction?.artifactReview || waitingStep.requestedInteraction?.planApproval
            );

            const cmdPreview =
              waitingStep.requestedInteraction?.runCommand?.proposedCommandLine ||
              waitingStep.runCommand?.commandLine ||
              waitingStep.toolCalls?.[0]?.name ||
              '';

            return (
              <div className="rounded-2xl bg-[#141518] border border-amber-500/45 p-4 space-y-3">
                <div className="flex items-center gap-2 text-amber-300 font-semibold text-xs">
                  <ShieldAlert className="w-4 h-4" />
                  <span>{isPlanReview ? t('planReadyTitle') : t('approvalNeeded')}</span>
                </div>
                {cmdPreview && !isPlanReview && (
                  <pre className="p-2.5 rounded-xl bg-[#0B0C0E] border border-white/[0.08] text-xs font-mono text-slate-200 overflow-x-auto">
                    {cmdPreview}
                  </pre>
                )}
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void handleApproval(waitingStep, true)}
                    className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-full bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold"
                  >
                    <Check className="w-4 h-4" />
                    {isPlanReview ? t('proceed') : t('approve')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleApproval(waitingStep, false)}
                    className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-full bg-red-600/85 hover:bg-red-600 text-white text-xs font-semibold"
                  >
                    <X className="w-4 h-4" />
                    {t('deny')}
                  </button>
                </div>
              </div>
            );
          })()}

          <div ref={bottomRef} />
          </div>
        </div>

        {showScrollBtn && (
          <button
            type="button"
            onClick={() => scrollToBottom('smooth')}
            className="absolute right-4 bottom-3 w-9 h-9 rounded-full bg-[#1C1E22]/95 border border-white/15 shadow-lg text-slate-200 hover:text-white flex items-center justify-center transition"
            aria-label="Scroll to bottom"
          >
            <ArrowDown className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Floating Unified Pill Composer */}
      <div className="shrink-0 px-3 pt-1.5 pb-2 bg-[#0A0B0D] safe-bottom">
        {isRunning && (
          <div className="px-2 pb-1.5 text-xs text-slate-400 flex items-center gap-2">
            <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse" />
            <span>{t('working')}</span>
          </div>
        )}

        {actionError && <div className="text-xs text-red-400 px-2 pb-1.5">{actionError}</div>}

        {recording && (
          <div className="mb-1.5 px-3 py-1.5 rounded-full bg-red-500/15 border border-red-500/35 text-xs text-red-200 inline-flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-red-400 animate-pulse" />
            <span>{t('voiceRecording')}</span>
          </div>
        )}

        {audioNote && !recording && (
          <div className="mb-1.5 px-3 py-1.5 rounded-full bg-blue-500/15 border border-blue-500/35 text-xs text-blue-200 inline-flex items-center gap-2">
            <Mic className="w-3.5 h-3.5" />
            <span>
              {t('voiceReady')} ({Math.max(1, Math.round(audioNote.durationMs / 1000))}s)
            </span>
            <button type="button" onClick={() => setAudioNote(null)} className="text-slate-300 hover:text-white">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <ComposerPickers
          ref={pickerRef}
          client={client}
          mode={pickerMode}
          query={pickerQuery}
          workspacePath={wsPath}
          onSelectSlash={insertSlashCommand}
          onSelectFile={insertFileMention}
          onClose={() => {
            setPickerMode(null);
            setPickerQuery('');
          }}
        />

        <form
          onSubmit={handleSend}
          className="rounded-[26px] bg-[#16171B] border border-white/[0.12] px-3.5 pt-2.5 pb-2 space-y-2"
        >
          {images.length > 0 && (
            <div className="flex gap-2 overflow-x-auto pb-1">
              {images.map((img, i) => (
                <div key={i} className="relative shrink-0">
                  <img
                    src={`data:${img.mimeType};base64,${img.base64}`}
                    alt={img.fileName}
                    className="h-14 w-14 object-cover rounded-xl border border-white/15"
                  />
                  <button
                    type="button"
                    onClick={() => setImages((prev) => prev.filter((_, idx) => idx !== i))}
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-red-600 text-white flex items-center justify-center"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            rows={1}
            value={text}
            onChange={(e) => handleComposerTextChange(e.target.value)}
            onKeyDown={(e) => {
              if (pickerMode && pickerRef.current?.handleKeyDown(e)) {
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSend(e);
              }
            }}
            placeholder={isRunning ? t('queuePlaceholder') : t('replyPlaceholder')}
            className="w-full bg-transparent text-sm text-slate-100 placeholder-slate-500 resize-none max-h-32 focus:outline-none px-0.5"
          />

          <div className="flex flex-wrap sm:flex-nowrap items-center gap-x-1.5 gap-y-1.5 pt-0.5">
            <div className="order-1 sm:order-2 basis-full sm:basis-auto sm:flex-1 flex items-center gap-1.5 min-w-0 overflow-hidden">
              <button
                type="button"
                onClick={toggleExecMode}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-full border text-[11px] font-medium shrink-0 transition ${execMode === 'plan'
                    ? 'bg-violet-500/20 border-violet-500/40 text-violet-200'
                    : 'bg-[#1F2127] border-white/10 text-slate-300 hover:text-white'
                  }`}
                title={execMode === 'plan' ? t('planMode') : t('fastMode')}
              >
                {execMode === 'plan' ? <Compass className="w-3 h-3" /> : <Zap className="w-3 h-3 text-amber-400" />}
                <span>{execMode === 'plan' ? t('planMode') : t('fastMode')}</span>
              </button>

              {models.length > 0 && (
                <select
                  value={selectedModel}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSelectedModel(next);
                    savePreferredModel(next);
                  }}
                  className="min-w-0 flex-1 max-w-full sm:max-w-[200px] truncate rounded-full bg-[#1F2127] border border-white/10 px-2.5 py-1 text-xs text-slate-200 focus:outline-none"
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
              )}
            </div>

            <div className="order-2 sm:order-1 flex items-center gap-1 shrink-0">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                onChange={handleFileChange}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-8 h-8 rounded-full hover:bg-white/10 text-slate-300 hover:text-white flex items-center justify-center shrink-0"
                title="Attach image"
              >
                <Plus className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setPickerMode((m) => (m === 'slash' ? null : 'slash'));
                  setPickerQuery('');
                }}
                className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 transition ${pickerMode === 'slash'
                    ? 'bg-blue-500/20 text-blue-300'
                    : 'hover:bg-white/10 text-slate-400 hover:text-white'
                  }`}
                title={t('slashCommands')}
              >
                <Slash className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setPickerMode((m) => (m === 'file' ? null : 'file'));
                  setPickerQuery('');
                }}
                className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 transition ${pickerMode === 'file'
                    ? 'bg-sky-500/20 text-sky-300'
                    : 'hover:bg-white/10 text-slate-400 hover:text-white'
                  }`}
                title={t('workspaceFiles')}
              >
                <AtSign className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="order-3 ml-auto flex items-center gap-1.5 shrink-0">
              {supportsMic && (
                <button
                  type="button"
                  onClick={() => void toggleVoiceRecording()}
                  className={`w-8 h-8 rounded-full flex items-center justify-center transition ${recording
                      ? 'bg-red-500/20 text-red-400 animate-pulse'
                      : 'text-slate-300 hover:text-white hover:bg-white/10'
                    }`}
                  title="Voice note"
                >
                  <Mic className="w-4 h-4" />
                </button>
              )}

              {isRunning && !canSend ? (
                <button
                  type="button"
                  onClick={() => void handleCancel()}
                  className="w-8 h-8 rounded-full bg-red-600 hover:bg-red-500 text-white flex items-center justify-center"
                  title={t('stop')}
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={sending || !canSend}
                  className={`w-8 h-8 rounded-full flex items-center justify-center transition ${canSend && !sending
                      ? 'bg-[#2563EB] hover:bg-blue-500 text-white'
                      : 'bg-[#24262D] text-slate-500'
                    }`}
                  title={t('send')}
                >
                  <ArrowUp className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </form>
      </div>

      {/* Git Working Tree Bottom Sheet */}
      <BottomSheet
        open={diffOpen}
        onClose={() => setDiffOpen(false)}
        title={
          <>
            <span>{t('gitWorkingTree')}</span>
            {diffMeta?.branch && (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-[#1C1E22] border border-white/10 text-xs font-medium text-slate-200">
                <GitBranch className="w-3 h-3 text-blue-400" />
                <span>{diffMeta.branch}</span>
              </span>
            )}
          </>
        }
        subtitle={
          diffMeta
            ? diffMeta.fileItems.length === 0
              ? t('workingTreeClean')
              : `${diffMeta.fileItems.length} file(s) changed`
            : undefined
        }
        headerRight={
          <button
            type="button"
            onClick={() => setDiffReloadKey((k) => k + 1)}
            className="w-8 h-8 rounded-full bg-[#1C1E22] border border-white/[0.08] text-slate-300 hover:text-white flex items-center justify-center"
            title={t('refresh')}
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        }
      >
        <DiffView
          client={client}
          cascadeId={cascadeId}
          workspacePath={wsPath}
          reloadTrigger={diffReloadKey}
          onLoaded={setDiffMeta}
        />
      </BottomSheet>

      {/* Artifacts Bottom Sheet */}
      <BottomSheet
        open={artifactsOpen}
        onClose={() => setArtifactsOpen(false)}
        title={t('artifactsTab')}
        subtitle={title}
      >
        <ArtifactsView client={client} cascadeId={cascadeId} />
      </BottomSheet>

      {/* File Preview Sheet */}
      <FilePreviewSheet
        open={Boolean(previewFilePath)}
        filePath={previewFilePath}
        workspacePath={wsPath}
        client={client}
        onClose={() => setPreviewFilePath(null)}
      />

      {/* Revert Confirmation Sheet */}
      <BottomSheet
        open={revertStepIndex !== null}
        onClose={() => setRevertStepIndex(null)}
        title={t('revertConfirmTitle')}
      >
        <div className="p-4 space-y-4">
          <p className="text-xs text-slate-300">{t('revertConfirmDesc')}</p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setRevertStepIndex(null)}
              className="flex-1 py-2.5 rounded-full bg-[#1C1E22] border border-white/10 text-xs text-slate-200"
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              disabled={reverting}
              onClick={() => void handleConfirmRevert()}
              className="flex-1 py-2.5 rounded-full bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-xs font-semibold text-white"
            >
              {reverting ? t('loading') : t('revertConfirmBtn')}
            </button>
          </div>
        </div>
      </BottomSheet>
    </div>
  );
};
