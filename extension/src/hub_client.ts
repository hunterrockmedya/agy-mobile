import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as http from 'node:http';
import * as cp from 'node:child_process';
import * as zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import type {
  ArtifactItem,
  ChatExecutionMode,
  ConversationAnnotationsPatch,
  ConversationSearchResult,
  DiffFileItem,
  DiffResult,
  EcosystemStateResult,
  FilePreviewResult,
  GitActionResult,
  GitBranchesResult,
  HubDiagnostics,
  ImageAttachmentRef,
  McpServerState,
  ModelsResult,
  PluginItem,
  RuleItem,
  SlashCatalogItem,
  SlashCatalogResult,
  StepErrorInfo,
  TrajectoryDetail,
  TrajectoryStep,
  TrajectorySummary,
  UserQuotaResult,
  WorkspaceFileItem,
  WorkspaceOption,
} from '@agy-mobile/shared';

interface HubInfo {
  httpPort: number;
  csrfToken?: string;
  lsVersion?: string;
  pid?: number;
  file?: string;
}

interface RpcSpec {
  method: string;
  required: boolean;
}

interface ProbeResult {
  method: string;
  required: boolean;
  support: 'supported' | 'missing' | 'unauthorized' | 'deprecated' | 'error' | 'unreachable';
  status?: number;
  requestType?: string;
  ms: number;
  detail?: string;
}

interface QueuedEntry {
  stepIndex?: number;
  text: string;
  createdAt?: string;
  images?: ImageAttachmentRef[];
}

const RPC_METHODS: RpcSpec[] = [
  { method: 'GetAllCascadeTrajectories', required: true },
  { method: 'GetCascadeTrajectory', required: true },
  { method: 'SendUserCascadeMessage', required: true },
  { method: 'StartCascade', required: true },
  { method: 'GetUserStatus', required: false },
  { method: 'RetrieveUserQuotaSummary', required: false },
  { method: 'ForceStopCascadeTree', required: false },
  { method: 'CancelCascadeInvocation', required: false },
  { method: 'CancelCascadeSteps', required: false },
  { method: 'HandleCascadeUserInteraction', required: false },
  { method: 'DeleteQueuedUserInputStep', required: false },
];

const SAFE_EMPTY_PROBE_METHODS = new Set(['DeleteQueuedUserInputStep']);

const QUEUED_PAYLOAD_ARRAY_KEYS = [
  'steps',
  'queuedSteps',
  'queuedUserInputSteps',
  'items',
  'messages',
  'pendingMessages',
  'agentMessages',
  'queuedMessages',
];

export function extractQueuedEntries(payload: unknown): QueuedEntry[] {
  const candidates: Array<Record<string, unknown>> = [];
  const pushItems = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object') candidates.push(item as Record<string, unknown>);
      }
    } else if (value && typeof value === 'object') {
      candidates.push(value as Record<string, unknown>);
    }
  };

  if (Array.isArray(payload)) {
    pushItems(payload);
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    for (const key of QUEUED_PAYLOAD_ARRAY_KEYS) pushItems(obj[key]);
    if (
      candidates.length === 0 &&
      (obj.userInput || obj.userCascadeMessage || obj.text || obj.query || obj.stepIndex !== undefined)
    ) {
      candidates.push(obj);
    }
  }

  const entries: QueuedEntry[] = [];
  for (const candidate of candidates) {
    const message = (candidate.userInput ||
      candidate.userCascadeMessage ||
      candidate.message ||
      candidate) as Record<string, unknown>;
    const items = Array.isArray(message.items)
      ? message.items
      : Array.isArray(candidate.items)
        ? candidate.items
        : [];
    let text = String(message.userResponse || message.text || candidate.text || candidate.query || '');
    if (!text && items.length > 0) {
      text = items
        .map((item) =>
          item && typeof item === 'object' ? String((item as Record<string, unknown>).text || '') : String(item || '')
        )
        .filter(Boolean)
        .join('\n');
    }
    text = text.trim();
    if (!text) continue;

    const rawIndex = candidate.stepIndex ?? candidate.step_index ?? candidate.index;
    const stepIndex =
      rawIndex !== undefined && rawIndex !== null && Number.isFinite(Number(rawIndex))
        ? Number(rawIndex)
        : undefined;
    const createdAt =
      ((candidate.metadata as Record<string, unknown> | undefined)?.createdAt as string | undefined) ||
      (candidate.createdAt as string | undefined) ||
      (message.createdAt as string | undefined);
    const images = Array.isArray(message.images) ? (message.images as ImageAttachmentRef[]) : undefined;
    entries.push({ stepIndex, text, createdAt, images });
  }
  return entries;
}

export function mergeQueuedSteps(steps: TrajectoryStep[], queued: QueuedEntry[]): TrajectoryStep[] {
  if (queued.length === 0) return steps;
  const seen = new Set<string>();
  for (const step of steps) {
    const text = String(step?.userInput?.userResponse || '').trim();
    if (text) seen.add(text);
  }
  const merged = steps.slice();
  for (const entry of queued) {
    if (!entry.text || seen.has(entry.text)) continue;
    seen.add(entry.text);
    const userInput: TrajectoryStep['userInput'] = { userResponse: entry.text };
    if (entry.images && entry.images.length > 0) userInput.images = entry.images;
    merged.push({
      stepIndex: entry.stepIndex,
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'QUEUED',
      userInput,
      metadata: { createdAt: entry.createdAt || new Date().toISOString() },
    });
  }
  return merged;
}

export class HubClient {
  private hubInfo: HubInfo | null = null;
  private readonly appDataDir: string;
  private readonly conversationIdMap = new Map<string, string>();
  private readonly pendingToolSince = new Map<string, number>();
  private readonly waitingSticky = new Map<string, number>();
  private readonly streamState = new Map<string, { trajectoryId?: string; maxIdx?: number }>();
  private readonly streamPending = new Map<string, { step: Record<string, unknown>; stepIndex: number; at: number }>();
  private readonly cascadeStatuses = new Map<string, string>();
  private readonly cancelledTimestamps = new Map<string, number>();
  private readonly queuedSteps = new Map<string, QueuedEntry[]>();
  private readonly capabilityCache = new Map<string, Record<string, unknown>>();
  private readonly modelLabelCache = new Map<string, string>();
  private modelCatalogCache: { at: number; models: ModelsResult['models'] } | null = null;
  private dbCache: { mtimeMs: number; rows: Array<Record<string, any>> } | null = null;
  private readonly imageThumbCache = new Map<string, { mtimeMs: number; mimeType: string; base64: string }>();
  private readonly conversationHubs = new Map<string, string>();
  private liveHubsCache: { at: number; data: Array<{ hub: HubInfo; summaries: Record<string, any> }> } | null = null;
  private hubFilesCache: { dirMtimeMs: number; fileCount: number; parsed: HubInfo[] } | null = null;
  private readonly taskIdToSummary = new Map<string, string>();
  private readonly contextWindowUsages = new Map<string, { usedTokens: number }>();
  private readonly stateStreams = new Map<
    string,
    { req: http.ClientRequest; startedAt: number; lastEventAt: number; frames: number }
  >();
  private stateStreamSweeper: NodeJS.Timeout | null = null;
  private workspaceProvider: (() => WorkspaceOption[]) | null = null;
  private workspaceFileFinder: ((query: string, limit: number) => Promise<WorkspaceFileItem[]>) | null = null;
  private slashCatalogCache: { at: number; result: SlashCatalogResult } | null = null;
  private rawSlashCommandsCache: {
    at: number;
    commands: Array<{ info: Record<string, any>; title: string; description: string }>;
  } | null = null;

  constructor(appDataDir?: string) {
    this.appDataDir =
      appDataDir && appDataDir.trim().length > 0
        ? appDataDir
        : path.join(os.homedir(), '.gemini', 'antigravity');
  }

  setWorkspaceProvider(
    provider: () => WorkspaceOption[],
    fileFinder?: (query: string, limit: number) => Promise<WorkspaceFileItem[]>
  ): void {
    this.workspaceProvider = provider;
    if (fileFinder) this.workspaceFileFinder = fileFinder;
  }

  getAppDataDir(): string {
    return this.appDataDir;
  }

  async listWorkspaces(): Promise<{ workspaces: WorkspaceOption[] }> {
    const map = new Map<string, WorkspaceOption>();
    if (this.workspaceProvider) {
      for (const ws of this.workspaceProvider()) {
        if (ws.uri) map.set(ws.uri, ws);
      }
    }
    try {
      const all = await this.getAllTrajectories();
      for (const s of Object.values(all.trajectorySummaries)) {
        const uri = s.workspaces?.[0]?.workspaceFolderAbsoluteUri;
        if (uri && !map.has(uri)) {
          const decoded = decodeURIComponent(uri).replace(/^file:\/\/\/?/, '');
          const name = path.basename(decoded) || decoded;
          map.set(uri, { name, uri });
        }
      }
    } catch {}
    return { workspaces: Array.from(map.values()) };
  }

  private isSystemTranscriptEntry(p: any): boolean {
    if (!p || typeof p !== 'object') return false;
    if (p.source === 'SYSTEM' || p.type === 'SYSTEM' || p.type === 'SYSTEM_MESSAGE' || p.type === 'EPHEMERAL_MESSAGE') {
      return true;
    }
    const c = typeof p.content === 'string' ? p.content : '';
    return (
      c.includes('<SYSTEM_MESSAGE') ||
      c.includes('</SYSTEM_MESSAGE>') ||
      c.includes('<system-message>') ||
      c.includes('</system-message>') ||
      c.includes('The following is a <SYSTEM_MESSAGE') ||
      c.includes('not actually sent by the user')
    );
  }

  private extractCleanUserText(rawContent: string): string {
    if (!rawContent || typeof rawContent !== 'string') return '';
    const match = rawContent.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
    let text = match ? match[1].trim() : rawContent.trim();
    if (text.includes('<voice_instructions>') || text.includes('<talker_agent_context>')) {
      const spokenLines: string[] = [];
      const ctxMatch = text.match(/<talker_agent_context>([\s\S]*?)<\/talker_agent_context>/);
      const ctxBody = ctxMatch ? ctxMatch[1] : text;
      const userLineRegex = /\[[^\]]*\]\s*user:\s*"([^"]*)"/gi;
      let m: RegExpExecArray | null;
      while ((m = userLineRegex.exec(ctxBody)) !== null) {
        const line = (m[1] || '').trim();
        if (line) spokenLines.push(line);
      }
      if (spokenLines.length === 0) {
        const unquotedRegex = /\[[^\]]*\]\s*user:\s*([^\n]+)/gi;
        while ((m = unquotedRegex.exec(ctxBody)) !== null) {
          const line = (m[1] || '').trim().replace(/^["']|["']$/g, '');
          if (line) spokenLines.push(line);
        }
      }
      text = text
        .replace(/<voice_instructions>[\s\S]*?<\/voice_instructions>/gi, '')
        .replace(/<talker_agent_context>[\s\S]*?<\/talker_agent_context>/gi, '')
        .trim();
      if (spokenLines.length > 0) {
        const latestSpoken = spokenLines[spokenLines.length - 1];
        text = text ? `[Voice] ${latestSpoken}\n\n${text}` : `[Voice] ${latestSpoken}`;
      }
    }
    return text.trim();
  }

  discoverHub(): HubInfo {
    const candidates = this.listHubCandidates();
    if (candidates.length > 0) {
      this.hubInfo = candidates[0];
      return candidates[0];
    }
    const daemonDir = path.join(this.appDataDir, 'daemon');
    throw new Error(
      fs.existsSync(daemonDir)
        ? `No active hub_*.json files found in ${daemonDir}. Is Antigravity IDE running?`
        : `Daemon directory not found at ${daemonDir}. Is Antigravity IDE running?`
    );
  }

  private isPidAlive(pid?: number): boolean {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err: any) {
      return err?.code === 'EPERM';
    }
  }

  private loadAllHubDescriptors(): HubInfo[] {
    const daemonDir = path.join(this.appDataDir, 'daemon');
    if (!fs.existsSync(daemonDir)) return [];
    let dirMtimeMs = 0;
    let hubFileNames: string[] = [];
    try {
      dirMtimeMs = fs.statSync(daemonDir).mtimeMs;
      hubFileNames = fs
        .readdirSync(daemonDir)
        .filter((file) => file.startsWith('hub_') && file.endsWith('.json'));
      if (
        this.hubFilesCache &&
        this.hubFilesCache.dirMtimeMs === dirMtimeMs &&
        this.hubFilesCache.fileCount === hubFileNames.length
      ) {
        return this.hubFilesCache.parsed;
      }
    } catch {
      return [];
    }

    const sorted = hubFileNames
      .map((file) => {
        try {
          return { file, mtime: fs.statSync(path.join(daemonDir, file)).mtimeMs };
        } catch {
          return { file, mtime: 0 };
        }
      })
      .sort((a, b) => b.mtime - a.mtime);

    const parsed: HubInfo[] = [];
    for (const { file } of sorted) {
      try {
        const info = JSON.parse(fs.readFileSync(path.join(daemonDir, file), 'utf8')) as Partial<HubInfo>;
        if (info && Number.isFinite(Number(info.httpPort))) {
          parsed.push({ ...info, httpPort: Number(info.httpPort), file });
        }
      } catch {}
    }

    this.hubFilesCache = { dirMtimeMs, fileCount: hubFileNames.length, parsed };
    return parsed;
  }

  listHubCandidates(): HubInfo[] {
    const all = this.loadAllHubDescriptors();
    const live = all.filter((h) => this.isPidAlive(h.pid));
    if (live.length > 0) return live.slice(0, 12);
    return all.slice(0, 5);
  }

  private hubKey(hub: HubInfo): string {
    return `${hub.httpPort}:${hub.csrfToken || ''}`;
  }

  private rememberOwners(hub: HubInfo, summaries: Record<string, any>): void {
    const key = this.hubKey(hub);
    for (const [id, summary] of Object.entries(summaries || {})) {
      this.conversationHubs.set(String(id), key);
      if (summary?.trajectoryId) this.conversationHubs.set(String(summary.trajectoryId), key);
      if (summary?.conversationId) this.conversationHubs.set(String(summary.conversationId), key);
      const root = summary?.trajectoryMetadata?.rootConversationId;
      if (root) this.conversationHubs.set(String(root), key);
    }
  }

  private hubFor(conversationId: string): HubInfo | null {
    if (!conversationId) return null;
    const key = this.conversationHubs.get(String(conversationId));
    if (!key) return null;
    return this.listHubCandidates().find((hub) => this.hubKey(hub) === key) || null;
  }

  async listLiveHubs(force = false): Promise<Array<{ hub: HubInfo; summaries: Record<string, any> }>> {
    const now = Date.now();
    if (!force && this.liveHubsCache && now - this.liveHubsCache.at < 2000) {
      return this.liveHubsCache.data;
    }
    const candidates = this.listHubCandidates().slice(0, 12);
    const settled = await Promise.allSettled(
      candidates.map(async (hub) => {
        const result = await this.rawRpc(hub, 'GetAllCascadeTrajectories', {}, 1200);
        if (!result || typeof result !== 'object') throw new Error('Not an Antigravity hub');
        return { hub, summaries: (result.trajectorySummaries || {}) as Record<string, any> };
      })
    );
    const data: Array<{ hub: HubInfo; summaries: Record<string, any> }> = [];
    for (const entry of settled) {
      if (entry.status === 'fulfilled') data.push(entry.value);
    }
    for (const { hub, summaries } of data) this.rememberOwners(hub, summaries);
    this.liveHubsCache = { at: now, data };
    if (data.length > 0) {
      const known = this.hubInfo
        ? data.find((entry) => this.hubKey(entry.hub) === this.hubKey(this.hubInfo!))
        : undefined;
      if (!known) this.hubInfo = data[0].hub;
    }
    return data;
  }

  private async collectHubSummaries(force = false): Promise<Map<string, any>> {
    const merged = new Map<string, any>();
    const live = await this.listLiveHubs(force);
    for (const { summaries } of live) {
      for (const [id, summary] of Object.entries(summaries)) {
        if (!merged.has(id)) merged.set(id, summary);
      }
    }
    return merged;
  }

  getHubInfo(): HubInfo {
    if (!this.hubInfo) return this.discoverHub();
    return this.hubInfo;
  }

  async callRpc(method: string, payload: Record<string, any> = {}, timeoutMs = 10000): Promise<any> {
    if (method === 'StartCascade') {
      payload.source = payload.source ?? 1;
      payload.trajectoryType = payload.trajectoryType ?? 1;
      if (payload.workspaceFolderUri && !payload.workspaces && !payload.workspaceUris) {
        payload.workspaces = [{ workspaceFolderAbsoluteUri: payload.workspaceFolderUri }];
        payload.workspaceUris = [payload.workspaceFolderUri];
      }
    }

    const candidates = this.listHubCandidates();
    if (candidates.length === 0) {
      const daemonDir = path.join(this.appDataDir, 'daemon');
      throw new Error(
        fs.existsSync(daemonDir)
          ? `No Antigravity hub descriptors found in ${daemonDir}. Is Antigravity IDE running?`
          : `Daemon directory not found at ${daemonDir}. Is Antigravity IDE running?`
      );
    }

    if (this.hubInfo) {
      const index = candidates.findIndex(
        (c) => c.httpPort === this.hubInfo!.httpPort && c.csrfToken === this.hubInfo!.csrfToken
      );
      if (index > 0) candidates.unshift(...candidates.splice(index, 1));
    }

    const requestedId = payload?.cascadeId || payload?.conversationId;
    if (requestedId) {
      const ownerKey = this.conversationHubs.get(String(requestedId));
      const ownerIndex = ownerKey ? candidates.findIndex((c) => this.hubKey(c) === ownerKey) : -1;
      if (ownerIndex > 0) candidates.unshift(...candidates.splice(ownerIndex, 1));
    }

    let httpFailure: { error: any; hub: HubInfo } | null = null;
    let transportFailure: { error: any; hub: HubInfo } | null = null;

    for (const candidate of candidates.slice(0, 12)) {
      try {
        const result = await this.rawRpc(candidate, method, payload, timeoutMs);
        this.hubInfo = candidate;
        return result;
      } catch (err: any) {
        if (!this.hubInfo || this.hubInfo.httpPort === candidate.httpPort) this.hubInfo = null;
        if (err?.statusCode) {
          if (!httpFailure) httpFailure = { error: err, hub: candidate };
        } else if (!transportFailure) {
          transportFailure = { error: err, hub: candidate };
        }
        const retryable = err?.transport === true || err?.statusCode === 404 || err?.statusCode === 401;
        if (!retryable) throw this.describeHubFailure(err, method, candidate);
      }
    }

    const failure = httpFailure || transportFailure;
    const error = failure?.error || new Error(`RPC ${method} failed against every Antigravity hub`);
    throw this.describeHubFailure(error, method, failure?.hub);
  }

  private describeHubFailure(err: any, _method: string, hub?: HubInfo): Error & { statusCode?: number } {
    const message = err?.message || String(err);
    const location = hub
      ? ` (hub port ${hub.httpPort}${hub.lsVersion ? `, language server ${hub.lsVersion}` : ''})`
      : '';
    const wrapped = new Error(`${message}${location}`) as Error & { statusCode?: number };
    if (err?.statusCode) wrapped.statusCode = err.statusCode;
    return wrapped;
  }

  private rawRequest(
    info: HubInfo,
    method: string,
    postData: string,
    contentType: string,
    timeoutMs: number,
    servicePath = '/exa.language_server_pb.LanguageServerService'
  ): Promise<{ statusCode: number; body: string }> {
    const options: http.RequestOptions = {
      hostname: '127.0.0.1',
      port: info.httpPort,
      path: `${servicePath}/${method}`,
      method: 'POST',
      headers: {
        'Content-Type': contentType,
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': info.csrfToken || '',
        'x-codeium-csrf-token': info.csrfToken || '',
        'Content-Length': Buffer.byteLength(postData),
      },
      timeout: timeoutMs,
    };
    return new Promise((resolve, reject) => {
      const req = http.request(options, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ statusCode: res.statusCode || 0, body }));
      });
      req.on('error', (err: NodeJS.ErrnoException & { transport?: boolean }) => {
        err.transport = true;
        reject(err);
      });
      req.on('timeout', () => {
        req.destroy();
        reject(new Error(`RPC ${method} timed out after ${timeoutMs}ms`));
      });
      req.write(postData);
      req.end();
    });
  }

  private rawRpc(
    info: HubInfo,
    method: string,
    payload: Record<string, any>,
    timeoutMs: number,
    servicePath = '/exa.language_server_pb.LanguageServerService'
  ): Promise<any> {
    const postData = JSON.stringify(payload);
    return this.rawRequest(info, method, postData, 'application/json', timeoutMs, servicePath).then(
      ({ statusCode, body }) => {
        if (statusCode >= 200 && statusCode < 300) {
          try {
            return body ? JSON.parse(body) : {};
          } catch {
            return body;
          }
        }
        const error = new Error(`RPC ${method} failed with status ${statusCode}: ${body}`) as Error & {
          statusCode?: number;
          body?: string;
        };
        error.statusCode = statusCode;
        error.body = body;
        throw error;
      }
    );
  }

  private async callConversationRpc(method: string, payload: Record<string, any> = {}, timeoutMs = 6000): Promise<any> {
    const servicePath = '/product.v1.ConversationService';
    const candidates = this.listHubCandidates();
    if (candidates.length === 0) throw new Error('No live Antigravity hub found');
    if (this.hubInfo) {
      const index = candidates.findIndex(
        (c) => c.httpPort === this.hubInfo!.httpPort && c.csrfToken === this.hubInfo!.csrfToken
      );
      if (index > 0) candidates.unshift(...candidates.splice(index, 1));
    }
    let lastErr: any = null;
    for (const candidate of candidates.slice(0, 6)) {
      try {
        const res = await this.rawRpc(candidate, method, payload, timeoutMs, servicePath);
        this.hubInfo = candidate;
        return res;
      } catch (err: any) {
        lastErr = err;
        const retryable = err?.transport === true || err?.statusCode === 404 || err?.statusCode === 401;
        if (!retryable) throw this.describeHubFailure(err, method, candidate);
      }
    }
    throw this.describeHubFailure(lastErr || new Error(`ConversationService/${method} failed`), method);
  }

  async probeMethod(hub: HubInfo, spec: RpcSpec, timeoutMs = 2000): Promise<ProbeResult> {
    const startedAt = Date.now();
    const base = { method: spec.method, required: spec.required };
    let probe: ProbeResult;
    try {
      const res = await this.rawRequest(hub, spec.method, '{', 'application/json', timeoutMs);
      const body = res.body || '';
      const requestType = body.match(/unmarshal into \*[.\w]*?([A-Za-z0-9_]+Request)/)?.[1];
      if (res.statusCode === 404) {
        probe = { ...base, support: 'missing', status: 404, ms: Date.now() - startedAt, detail: 'route not registered' };
      } else if (res.statusCode === 401 || res.statusCode === 403) {
        probe = { ...base, support: 'unauthorized', status: res.statusCode, ms: Date.now() - startedAt, detail: body.slice(0, 200) };
      } else if (res.statusCode >= 200 && res.statusCode < 300 && /^<!doctype|^<html/i.test(body.trim())) {
        probe = { ...base, support: 'error', status: res.statusCode, ms: Date.now() - startedAt, detail: 'unexpected HTML response' };
      } else if (res.statusCode === 400 || (res.statusCode >= 200 && res.statusCode < 300)) {
        probe = { ...base, support: 'supported', status: res.statusCode, requestType, ms: Date.now() - startedAt };
      } else {
        probe = { ...base, support: 'error', status: res.statusCode, ms: Date.now() - startedAt, detail: body.slice(0, 200) };
      }
    } catch (err: any) {
      return {
        ...base,
        support: 'unreachable',
        ms: Date.now() - startedAt,
        detail: err?.code || err?.message || String(err),
      };
    }

    if (probe.support === 'supported' && SAFE_EMPTY_PROBE_METHODS.has(spec.method)) {
      try {
        const empty = await this.rawRequest(hub, spec.method, '{}', 'application/json', timeoutMs);
        if (empty.statusCode === 500 && /deprecated/i.test(empty.body || '')) {
          probe = {
            ...probe,
            support: 'deprecated',
            status: 500,
            detail: 'method is deprecated on this build',
            ms: Date.now() - startedAt,
          };
        }
      } catch {}
    }
    return probe;
  }

  async probeCapabilities(hub?: HubInfo, force = false): Promise<any> {
    const target = hub || this.getHubInfo();
    const key = `${target.httpPort}|${target.csrfToken || ''}|${target.lsVersion || ''}`;
    if (!force) {
      const cached = this.capabilityCache.get(key);
      if (cached) return cached;
    }
    const probes = await Promise.all(RPC_METHODS.map((spec) => this.probeMethod(target, spec)));
    const methods: Record<string, ProbeResult> = {};
    for (const probe of probes) methods[probe.method] = probe;
    const missingRequired = probes.filter((p) => p.required && p.support !== 'supported').map((p) => p.method);
    const unsupported = probes.filter((p) => p.support !== 'supported').map((p) => p.method);
    const capabilities = {
      lsVersion: target.lsVersion,
      httpPort: target.httpPort,
      probedAt: new Date().toISOString(),
      compatible: missingRequired.length === 0,
      methods,
      missingRequired,
      unsupported,
    };
    this.capabilityCache.set(key, capabilities);
    return capabilities;
  }

  async getMethodSupport(method: string): Promise<string | null> {
    try {
      const capabilities = await this.probeCapabilities();
      return capabilities.methods[method]?.support ?? null;
    } catch {
      return null;
    }
  }

  async getHubDiagnostics(): Promise<HubDiagnostics> {
    const allHubs = this.loadAllHubDescriptors();
    const candidates = this.listHubCandidates();
    const probes: Array<Record<string, unknown>> = [];
    for (const candidate of candidates) {
      const startedAt = Date.now();
      const probe = await this.probeMethod(candidate, { method: 'GetAllCascadeTrajectories', required: true }, 1500);
      if (probe.support === 'unreachable') {
        probes.push({
          file: candidate.file,
          pid: candidate.pid,
          httpPort: candidate.httpPort,
          lsVersion: candidate.lsVersion,
          alive: false,
          ms: Date.now() - startedAt,
          error: probe.detail || 'unreachable',
        });
        continue;
      }
      let sessions: number | null = null;
      if (probe.support === 'supported') {
        try {
          const result = await this.rawRpc(candidate, 'GetAllCascadeTrajectories', {}, 1500);
          sessions = Object.keys(result?.trajectorySummaries || {}).length;
        } catch {}
      }
      probes.push({
        file: candidate.file,
        pid: candidate.pid,
        httpPort: candidate.httpPort,
        lsVersion: candidate.lsVersion,
        alive: true,
        ms: Date.now() - startedAt,
        methodSupport: probe.support,
        sessions,
        ...(probe.detail ? { error: probe.detail } : {}),
      });
    }

    const responsive = probes.find((p) => p.alive);
    const activeHub = responsive ? candidates.find((c) => c.file === responsive.file) : undefined;
    if (activeHub) this.hubInfo = activeHub;

    let capabilities: any = null;
    if (activeHub) {
      try {
        capabilities = await this.probeCapabilities(activeHub);
      } catch {}
    }

    return {
      appDataDir: this.appDataDir,
      activeHubPort: activeHub?.httpPort ?? this.hubInfo?.httpPort ?? null,
      activeLanguageServerVersion: activeHub?.lsVersion ?? null,
      totalHubFiles: allHubs.length,
      liveHubCount: probes.filter((p) => p.alive).length,
      liveHubPorts: probes.filter((p) => p.alive).map((p) => Number(p.httpPort)),
      hubReachable: Boolean(activeHub),
      compatible: capabilities?.compatible ?? null,
      missingRequiredMethods: capabilities?.missingRequired ?? [],
      unsupportedMethods: capabilities?.unsupported ?? [],
      capabilities: capabilities ? { probedAt: capabilities.probedAt, methods: capabilities.methods } : null,
      probes,
    };
  }

  private getConversationsFromDb(): Promise<Array<Record<string, any>>> {
    const dbPath = path.join(this.appDataDir, 'conversation_summaries.db');
    if (!fs.existsSync(dbPath)) return Promise.resolve([]);
    let combinedMtime = 0;
    try {
      combinedMtime = fs.statSync(dbPath).mtimeMs;
      const walPath = `${dbPath}-wal`;
      if (fs.existsSync(walPath)) {
        combinedMtime = Math.max(combinedMtime, fs.statSync(walPath).mtimeMs);
      }
      if (this.dbCache && this.dbCache.mtimeMs === combinedMtime) {
        return Promise.resolve(this.dbCache.rows);
      }
    } catch {}

    const sql = `SELECT json_group_array(json_object('conversation_id', conversation_id, 'title', title, 'preview', preview, 'step_count', step_count, 'last_modified_time', last_modified_time, 'workspace_uris', workspace_uris, 'status', status, 'parent_conversation_id', parent_conversation_id, 'nesting_depth', nesting_depth)) FROM (SELECT * FROM conversation_summaries WHERE (title IS NOT NULL AND title != '') OR (preview IS NOT NULL AND preview != '') ORDER BY last_modified_time DESC LIMIT 80);`;
    const pyScript = `import sqlite3, json, sys; conn = sqlite3.connect(sys.argv[1]); c = conn.cursor(); c.execute("SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, parent_conversation_id, nesting_depth FROM conversation_summaries WHERE (title IS NOT NULL AND title != '') OR (preview IS NOT NULL AND preview != '') ORDER BY last_modified_time DESC LIMIT 80"); rows = c.fetchall(); res = [{'conversation_id': r[0], 'title': r[1], 'preview': r[2], 'step_count': r[3], 'last_modified_time': r[4], 'workspace_uris': r[5], 'status': r[6], 'parent_conversation_id': r[7], 'nesting_depth': r[8]} for r in rows]; print(json.dumps(res)); conn.close()`;
    const pyBins = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
    const tryParseRows = (stdout: string | undefined): Array<Record<string, any>> | null => {
      const trimmed = String(stdout || '').trim();
      if (!trimmed.startsWith('[')) return null;
      try {
        const rows = JSON.parse(trimmed) as Array<Record<string, any>>;
        this.dbCache = { mtimeMs: combinedMtime, rows };
        return rows;
      } catch {
        return null;
      }
    };

    return new Promise((resolve) => {
      cp.execFile('sqlite3', [dbPath, sql], { timeout: 3000 }, (err, stdout) => {
        const fastRows = !err ? tryParseRows(stdout) : null;
        if (fastRows) return resolve(fastRows);

        const tryPython = (idx: number) => {
          if (idx >= pyBins.length) return resolve([]);
          cp.execFile(pyBins[idx], ['-c', pyScript, dbPath], { timeout: 4000 }, (pyErr, pyStdout) => {
            const pyRows = !pyErr ? tryParseRows(pyStdout) : null;
            if (pyRows) return resolve(pyRows);
            tryPython(idx + 1);
          });
        };
        tryPython(0);
      });
    });
  }

  private hasPendingBackgroundTask(entries: any[]): boolean {
    if (!entries || entries.length === 0) return false;
    const tail = entries.slice(-60);
    let startIdx = 0;
    const parsedTail: any[] = [];
    for (const item of tail) {
      try {
        parsedTail.push(typeof item === 'string' ? JSON.parse(item) : item);
      } catch {}
    }
    for (let i = parsedTail.length - 1; i >= 0; i--) {
      const p = parsedTail[i];
      if (p?.type === 'USER_INPUT' || p?.source === 'USER_EXPLICIT') {
        startIdx = i + 1;
        break;
      }
    }
    const pending = new Map<string, number>();
    let lastCommandWasDaemon = false;
    const now = Date.now();
    for (let i = startIdx; i < parsedTail.length; i++) {
      const p = parsedTail[i];
      if (!p) continue;
      const toolCalls = p.tool_calls || p.toolCalls;
      if (Array.isArray(toolCalls) && toolCalls.length > 0) {
        lastCommandWasDaemon = toolCalls.some((tc: any) => {
          const name = String(tc?.name || tc?.toolName || '').toLowerCase();
          if (!name.includes('run_command')) return false;
          const args = tc?.args || tc?.arguments || {};
          return args.IsDaemon === true || args.isDaemon === true;
        });
      }
      const content = typeof p.content === 'string' ? p.content : '';
      if (!content) continue;
      const bgMatch = content.match(/Tool is running as a background task with task id:\s*([^\s\n]+)/i);
      if (bgMatch?.[1]) {
        if (!lastCommandWasDaemon) {
          const ts = p.created_at ? Date.parse(p.created_at) : now;
          pending.set(bgMatch[1].trim(), Number.isFinite(ts) ? ts : now);
        }
        lastCommandWasDaemon = false;
      }
      if (p.type === 'SYSTEM_MESSAGE' || p.source === 'SYSTEM') {
        if (content.includes('All your subagents and background tasks have been stopped')) {
          pending.clear();
        } else {
          const senderMatch = content.match(/sender=([^\s\n]+)/);
          if (senderMatch?.[1] && (content.includes('finished with result:') || content.includes('was canceled'))) {
            pending.delete(senderMatch[1].trim());
          }
        }
      }
    }
    for (const startedMs of pending.values()) {
      if (now - startedMs < 5 * 60 * 1000) return true;
    }
    return false;
  }

  async getAllTrajectories(
    force = false
  ): Promise<{ trajectorySummaries: Record<string, TrajectorySummary>; desktopName: string }> {
    const result: { trajectorySummaries: Record<string, any>; desktopName: string } = {
      trajectorySummaries: {},
      desktopName: os.hostname(),
    };
    const liveHubStatuses = new Map<string, string>();
    try {
      const summaries = await this.collectHubSummaries(force);
      for (const [id, s] of summaries) {
        const parentId =
          s.parentConversationId ||
          s.parentTrajectoryId ||
          s.trajectoryMetadata?.parentConversationId ||
          '';
        const depth = Number(s.nestingDepth || (parentId ? 1 : 0));
        const copy = {
          ...s,
          ...(parentId ? { parentConversationId: parentId } : {}),
          ...(depth > 0 ? { nestingDepth: depth } : {}),
        };
        result.trajectorySummaries[id] = copy;
        if (s.status) {
          liveHubStatuses.set(id, s.status);
          if (s.trajectoryId) liveHubStatuses.set(s.trajectoryId, s.status);
          this.cascadeStatuses.set(id, s.status);
        }
        if (s.trajectoryId) {
          this.conversationIdMap.set(s.trajectoryId, id);
          this.conversationIdMap.set(id, s.trajectoryId);
        }
      }
    } catch {}

    try {
      const dbConversations = await this.getConversationsFromDb();
      for (const conv of dbConversations) {
        const id = conv.conversation_id;
        if (!id) continue;
        let workspaceUri = `file:///${process.cwd().replace(/\\/g, '/')}`;
        if (conv.workspace_uris) {
          try {
            const parsedUris =
              typeof conv.workspace_uris === 'string' ? JSON.parse(conv.workspace_uris) : conv.workspace_uris;
            if (Array.isArray(parsedUris) && parsedUris.length > 0 && parsedUris[0]) {
              workspaceUri = decodeURIComponent(parsedUris[0]);
            }
          } catch {}
        }
        let existing = result.trajectorySummaries[id];
        if (!existing) {
          for (const [, s] of Object.entries(result.trajectorySummaries)) {
            if (
              s.trajectoryId === id ||
              s.conversationId === id ||
              s.trajectoryMetadata?.rootConversationId === id ||
              (conv.trajectory_id && (s.trajectoryId === conv.trajectory_id || s.conversationId === conv.trajectory_id))
            ) {
              existing = s;
              break;
            }
          }
        }
        const dbParent = conv.parent_conversation_id ? String(conv.parent_conversation_id).trim() : '';
        const dbDepth = Number(conv.nesting_depth || 0);
        const displayTitle = String(conv.title || conv.preview || '').trim();
        if (existing) {
          if (!existing.summary && displayTitle) existing.summary = displayTitle;
          if (existing.annotations) existing.annotations.title = existing.summary || displayTitle;
          if (dbParent && !existing.parentConversationId) existing.parentConversationId = dbParent;
          if (dbDepth > 0 && !existing.nestingDepth) existing.nestingDepth = dbDepth;
        } else {
          result.trajectorySummaries[id] = {
            trajectoryId: id,
            conversationId: id,
            summary: displayTitle || `Session ${id.substring(0, 8)}`,
            status: conv.status || 'CASCADE_RUN_STATUS_DONE',
            stepCount: conv.step_count || 1,
            createdTime: conv.last_modified_time || new Date().toISOString(),
            lastModifiedTime: conv.last_modified_time || new Date().toISOString(),
            workspaces: [{ workspaceFolderAbsoluteUri: workspaceUri, repository: '' }],
            annotations: { title: displayTitle || `Session ${id.substring(0, 8)}` },
            ...(dbParent ? { parentConversationId: dbParent } : {}),
            ...(dbDepth > 0 ? { nestingDepth: dbDepth } : {}),
          };
        }
      }
    } catch {}

    // Merge annotations (pinned, starred, archived, tags, custom title, parentConversationId) from ConversationService
    try {
      const convList = await this.callConversationRpc(
        'ListConversations',
        { pageSize: 100, includeArchived: true },
        2500
      );
      const convs = Array.isArray(convList?.conversations) ? convList.conversations : [];
      for (const c of convs) {
        const cid = String(c?.id || '').trim();
        if (!cid) continue;
        const ann = c.annotations || {};
        const meta = c.metadata || {};
        const st = c.state || {};
        const parentId = String(meta.parentConversationId || '').trim();
        let target = result.trajectorySummaries[cid];
        if (!target) {
          for (const s of Object.values(result.trajectorySummaries)) {
            if (s.conversationId === cid || s.trajectoryId === cid || s.trajectoryMetadata?.rootConversationId === cid) {
              target = s;
              break;
            }
          }
        }
        if (target) {
          target.annotations = { ...(target.annotations || {}), ...ann };
          if (ann.title) target.summary = ann.title;
          if (ann.pinned !== undefined) target.pinned = Boolean(ann.pinned);
          if (ann.starred !== undefined) target.starred = Boolean(ann.starred);
          if (ann.archived !== undefined) target.archived = Boolean(ann.archived);
          if (Array.isArray(ann.tags)) target.tags = ann.tags;
          if (ann.conversationGroupId) target.conversationGroupId = ann.conversationGroupId;
          if (parentId && !target.parentConversationId) target.parentConversationId = parentId;
        } else {
          const title = ann.title || (typeof st.summary === 'string' ? st.summary.slice(0, 120) : '') || `Session ${cid.slice(0, 8)}`;
          result.trajectorySummaries[cid] = {
            trajectoryId: cid,
            conversationId: cid,
            summary: title,
            status: 'CASCADE_RUN_STATUS_IDLE',
            stepCount: 1,
            createdTime: meta.createTime || st.updateTime || new Date().toISOString(),
            lastModifiedTime: st.updateTime || meta.createTime || new Date().toISOString(),
            annotations: { ...ann, title },
            pinned: Boolean(ann.pinned),
            starred: Boolean(ann.starred),
            archived: Boolean(ann.archived),
            tags: Array.isArray(ann.tags) ? ann.tags : undefined,
            conversationGroupId: ann.conversationGroupId,
            ...(parentId ? { parentConversationId: parentId, nestingDepth: 1 } : {}),
          };
        }
      }
    } catch {}

    for (const [key, summary] of Object.entries(result.trajectorySummaries)) {
      const origTrajId = summary.trajectoryId;
      const rootConvId = summary.trajectoryMetadata?.rootConversationId;
      summary.trajectoryId = key;
      summary.conversationId = rootConvId || key;
      this.conversationIdMap.set(key, summary.conversationId);
      if (origTrajId) this.conversationIdMap.set(origTrajId, key);
      if (rootConvId) {
        this.conversationIdMap.set(rootConvId, key);
        this.conversationIdMap.set(key, rootConvId);
      }

      const candidateIds = [key, summary.conversationId, origTrajId].filter(Boolean);
      for (const tId of candidateIds) {
        const transcriptPath = path.join(this.appDataDir, 'brain', tId, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(transcriptPath)) continue;
        try {
          const stat = fs.statSync(transcriptPath);
          summary.lastModifiedTime = stat.mtime.toISOString();
          const isRecentlyActive = Date.now() - stat.mtimeMs < 60000;
          if (Date.now() - stat.mtimeMs < 30 * 60 * 1000) {
            const readSize = Math.min(stat.size, 524288);
            const buffer = Buffer.alloc(readSize);
            const fd = fs.openSync(transcriptPath, 'r');
            fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, stat.size - buffer.length));
            fs.closeSync(fd);
            const lines = buffer
              .toString('utf8')
              .split('\n')
              .filter((l) => l.trim().length > 0);
            if (stat.size > readSize && lines.length > 1) lines.shift();
            if (lines.length > 0) {
              const taskScanState = { lastRunCommandSummary: '' };
              for (const line of lines) {
                try {
                  this.extractTaskIdsFromParsedLine(JSON.parse(line), taskScanState);
                } catch {}
              }
              for (let i = lines.length - 1; i >= 0; i--) {
                try {
                  const p = JSON.parse(lines[i]);
                  if (!summary.lastUserMessage && (p.type === 'USER_INPUT' || p.source === 'USER_EXPLICIT')) {
                    const uText = this.extractCleanUserText(p.content);
                    if (uText) summary.lastUserMessage = uText;
                  }
                  if (!summary.lastAssistantMessage && p.type === 'PLANNER_RESPONSE' && p.content && !p.tool_calls?.length) {
                    summary.lastAssistantMessage = String(p.content).substring(0, 300);
                  }
                  if (summary.lastUserMessage && summary.lastAssistantMessage) break;
                } catch {}
              }

              let latestStep: any = null;
              let latestToolStep: any = null;
              let latestToolLineIdx = -1;
              for (let i = lines.length - 1; i >= 0; i--) {
                try {
                  const p = JSON.parse(lines[i]);
                  if (this.isSystemTranscriptEntry(p)) continue;
                  if (!latestStep) latestStep = p;
                  if (p.type === 'USER_INPUT' || p.source === 'USER_EXPLICIT') break;
                  const tcs = p.tool_calls || p.toolCalls;
                  if (Array.isArray(tcs) && tcs.length > 0) {
                    if (!latestToolStep) {
                      latestToolStep = p;
                      latestToolLineIdx = i;
                    }
                    break;
                  }
                } catch {}
              }

              let hasToolOutputStep = false;
              if (latestToolStep && latestToolLineIdx >= 0) {
                let outputText = '';
                for (let j = latestToolLineIdx + 1; j < lines.length; j++) {
                  try {
                    const next = JSON.parse(lines[j]);
                    if (next.type === 'USER_INPUT' || next.source === 'USER_EXPLICIT') break;
                    if (next.type === 'GENERIC' || next.type === 'TOOL_OUTPUT') hasToolOutputStep = true;
                    if (next.content) outputText += (outputText ? '\n' : '') + String(next.content);
                  } catch {}
                }
                if (outputText) {
                  latestToolStep.toolResult =
                    (latestToolStep.toolResult ? `${latestToolStep.toolResult}\n` : '') + outputText;
                }
              }

              if (latestStep) {
                const sIdx = latestStep.step_index ?? latestStep.stepIndex;
                if (typeof sIdx === 'number' && sIdx >= 0) summary.stepCount = sIdx + 1;
              }

              const latestHasTools = Boolean(
                latestStep &&
                  ((latestStep.tool_calls && latestStep.tool_calls.length > 0) ||
                    (latestStep.toolCalls && latestStep.toolCalls.length > 0))
              );
              const isLatestDonePlanner = Boolean(
                latestStep && latestStep.type === 'PLANNER_RESPONSE' && !latestHasTools
              );
              const parsed = isLatestDonePlanner ? latestStep : latestToolStep || latestStep;
              if (!parsed) {
                if (Date.now() - stat.mtimeMs < 30000) {
                  summary.status = 'CASCADE_RUN_STATUS_RUNNING';
                  this.cascadeStatuses.set(key, 'CASCADE_RUN_STATUS_RUNNING');
                  this.cascadeStatuses.set(summary.conversationId, 'CASCADE_RUN_STATUS_RUNNING');
                }
                break;
              }

              const isUser = parsed.type === 'USER_INPUT' || parsed.source === 'USER_EXPLICIT';
              const hasTool =
                !isLatestDonePlanner &&
                (Boolean(parsed.tool_calls?.length) || parsed.type === 'GENERIC' || parsed.type === 'TOOL_OUTPUT');
              const contentStr = String(parsed.content || '').toLowerCase();
              const isCompacting =
                contentStr.includes('resuming from a compaction') || contentStr.includes('compacting');
              const parsedStatusUpper = String(parsed.status || '').toUpperCase();
              const isCancelled =
                parsedStatusUpper.includes('CANCEL') ||
                parsedStatusUpper.includes('ABORT') ||
                parsedStatusUpper.includes('INTERRUPT') ||
                parsedStatusUpper === 'STOPPED';
              const isError = parsedStatusUpper.includes('ERROR') || parsedStatusUpper.includes('FAIL');
              const isDoneAssistant =
                isLatestDonePlanner ||
                (!isUser &&
                  !hasTool &&
                  (parsedStatusUpper === 'DONE' || parsedStatusUpper === 'SUCCESS') &&
                  parsed.type === 'PLANNER_RESPONSE');
              summary.isLastStepUser = Boolean(
                latestStep && (latestStep.type === 'USER_INPUT' || latestStep.source === 'USER_EXPLICIT')
              );
              if (!isUser && parsed.content) summary.lastAssistantMessage = String(parsed.content).substring(0, 300);

              const cancelledAt =
                this.cancelledTimestamps.get(key) ||
                this.cancelledTimestamps.get(summary.conversationId) ||
                (origTrajId ? this.cancelledTimestamps.get(origTrajId) : undefined);
              if (cancelledAt && isUser && stat.mtimeMs > cancelledAt + 1500) {
                this.cancelledTimestamps.delete(key);
                this.cancelledTimestamps.delete(summary.conversationId);
                if (origTrajId) this.cancelledTimestamps.delete(origTrajId);
              }
              const activeCancelTimestamp =
                this.cancelledTimestamps.get(key) ||
                this.cancelledTimestamps.get(summary.conversationId) ||
                (origTrajId ? this.cancelledTimestamps.get(origTrajId) : undefined);

              const liveHubStatus = (
                liveHubStatuses.get(key) ||
                liveHubStatuses.get(summary.conversationId) ||
                (origTrajId ? liveHubStatuses.get(origTrajId) : '') ||
                ''
              ).toUpperCase();
              const isHubCancelledOrError =
                liveHubStatus.includes('CANCEL') || liveHubStatus.includes('STOP') || liveHubStatus.includes('ERROR');
              const isHubTerminal =
                isHubCancelledOrError ||
                (!(summary.isLastStepUser && isRecentlyActive) &&
                  (liveHubStatus.includes('IDLE') || liveHubStatus.includes('DONE')));
              const cachedHubStatus =
                this.cascadeStatuses.get(key) || this.cascadeStatuses.get(summary.conversationId);
              const isToolUnresolved = Boolean(
                parsed === latestStep && !hasToolOutputStep && parsed.toolResult === undefined
              );
              const isPendingToolCall =
                isToolUnresolved && Boolean(parsed.tool_calls?.length) && parsed.type === 'PLANNER_RESPONSE';
              const firstTcName = isPendingToolCall
                ? parsed.tool_calls[0].name || parsed.tool_calls[0].toolName
                : undefined;
              const firstTcNameLower = String(firstTcName || '').toLowerCase();
              const isQuestionTool =
                firstTcNameLower === 'ask_question' ||
                firstTcNameLower === 'request_confirmation' ||
                firstTcNameLower.includes('question') ||
                firstTcNameLower.includes('confirm');
              const isApprovalOrQuestionTool =
                isQuestionTool ||
                firstTcNameLower.includes('run_command') ||
                firstTcNameLower.includes('command') ||
                firstTcNameLower.includes('terminal') ||
                firstTcNameLower.includes('exec') ||
                firstTcNameLower.includes('edit_file') ||
                firstTcNameLower.includes('write_file') ||
                firstTcNameLower.includes('edit') ||
                firstTcNameLower.includes('write') ||
                firstTcNameLower.includes('delete') ||
                firstTcNameLower.includes('remove') ||
                firstTcNameLower.includes('patch');
              const hubExplicitlyWaiting = liveHubStatus.includes('WAITING') || liveHubStatus.includes('APPROVAL');
              const isWaitingTool =
                !isHubTerminal &&
                !activeCancelTimestamp &&
                ((isPendingToolCall &&
                  (isQuestionTool ||
                    hubExplicitlyWaiting ||
                    cachedHubStatus === 'CASCADE_RUN_STATUS_WAITING_INPUT')) ||
                  Boolean(parsed.isWaitingApproval) ||
                  parsedStatusUpper.includes('WAITING') ||
                  parsedStatusUpper.includes('APPROVAL') ||
                  hubExplicitlyWaiting);

              const hasBgTask = this.hasPendingBackgroundTask(lines);
              const isLiveHubRunning =
                liveHubStatus.includes('RUNNING') ||
                liveHubStatus.includes('BUSY') ||
                liveHubStatus.includes('IN_PROGRESS') ||
                liveHubStatus.includes('GENERATING') ||
                hasBgTask;

              if (
                activeCancelTimestamp &&
                (Date.now() - activeCancelTimestamp < 15000 || stat.mtimeMs <= activeCancelTimestamp + 1500)
              ) {
                summary.status = 'CASCADE_RUN_STATUS_CANCELLED';
                summary.isWaitingInput = false;
              } else if (isCancelled || liveHubStatus.includes('CANCEL') || liveHubStatus.includes('STOP')) {
                summary.status = 'CASCADE_RUN_STATUS_CANCELLED';
                summary.isWaitingInput = false;
              } else if (isError || liveHubStatus.includes('ERROR')) {
                summary.status = 'CASCADE_RUN_STATUS_ERROR';
                summary.isWaitingInput = false;
                const errInfo = this.extractStepError(parsed);
                summary.currentStep = errInfo?.isQuota
                  ? 'Quota reached'
                  : errInfo?.shortError
                    ? errInfo.shortError.slice(0, 80)
                    : 'Error';
              } else if (isCompacting && isRecentlyActive) {
                summary.status = 'CASCADE_RUN_STATUS_RUNNING';
                summary.isCompacting = true;
              } else if (isWaitingTool) {
                summary.status = 'CASCADE_RUN_STATUS_WAITING_INPUT';
                summary.isWaitingInput = true;
                summary.isWaitingApproval =
                  isPendingToolCall && isApprovalOrQuestionTool && !firstTcNameLower.includes('question');
                if (firstTcNameLower.includes('run_command') || firstTcNameLower.includes('command')) {
                  summary.currentStep = 'Waiting for command approval...';
                } else if (firstTcNameLower.includes('edit') || firstTcNameLower.includes('write')) {
                  summary.currentStep = 'Waiting for file modification approval...';
                } else if (firstTcNameLower.includes('question')) {
                  summary.currentStep = 'Waiting for user answer...';
                } else {
                  summary.currentStep = 'Waiting for approval...';
                }
              } else if (isLiveHubRunning) {
                summary.status = 'CASCADE_RUN_STATUS_RUNNING';
                summary.currentStep = summary.isCompacting
                  ? 'Compacting context...'
                  : latestToolStep && !isUser
                    ? this.formatActiveStep(latestToolStep, false, true)
                    : isUser
                      ? 'Thinking...'
                      : 'Working...';
              } else if (isDoneAssistant) {
                summary.status = 'CASCADE_RUN_STATUS_IDLE';
                summary.currentStep = '';
                summary.isWaitingInput = false;
              } else if (
                !isHubTerminal &&
                (isUser || (hasTool && !isDoneAssistant) || parsedStatusUpper === 'RUNNING' || parsedStatusUpper === 'IN_PROGRESS') &&
                (isRecentlyActive || liveHubStatus.includes('RUNNING'))
              ) {
                summary.status = 'CASCADE_RUN_STATUS_RUNNING';
                summary.currentStep = summary.isCompacting
                  ? 'Compacting context...'
                  : latestToolStep && !isUser
                    ? this.formatActiveStep(latestToolStep, false, true)
                    : isUser
                      ? 'Thinking...'
                      : 'Working...';
              } else {
                summary.status = 'CASCADE_RUN_STATUS_IDLE';
                summary.isWaitingInput = false;
              }
              this.cascadeStatuses.set(key, summary.status);
              this.cascadeStatuses.set(summary.conversationId, summary.status);
            }
          }
        } catch {}
        break;
      }
      const cachedStatus = this.cascadeStatuses.get(key) || this.cascadeStatuses.get(summary.conversationId);
      if (cachedStatus) summary.status = cachedStatus;
    }

    return result;
  }

  private extractTaskIdsFromParsedLine(p: any, state: { lastRunCommandSummary: string }): void {
    if (!p || typeof p !== 'object') return;
    const tcs = p.tool_calls || p.toolCalls || p.plannerResponse?.toolCalls;
    if (Array.isArray(tcs)) {
      for (const tc of tcs) {
        const name = String(tc?.name || tc?.toolName || '').toLowerCase();
        if (name.includes('run_command')) {
          let args = tc?.args || tc?.arguments;
          if (typeof args === 'string') {
            try {
              args = JSON.parse(args);
            } catch {}
          }
          const sum = args?.toolSummary || args?.summary;
          if (typeof sum === 'string' && sum.trim()) {
            state.lastRunCommandSummary = sum.replace(/^["']|["']$/g, '').trim();
          }
        }
      }
    }
    const rawText = `${typeof p.content === 'string' ? p.content : ''}\n${typeof p.toolResult === 'string' ? p.toolResult : ''}`;
    if (rawText.includes('task id:') || rawText.includes('Task:')) {
      const taskMatch = rawText.match(/(?:task id:|Task:)\s*([a-zA-Z0-9_\-\/]+)/i);
      if (taskMatch?.[1]) {
        const fullId = taskMatch[1].trim();
        const shortId = fullId.includes('/') ? fullId.split('/').pop()! : fullId;
        const descMatch = rawText.match(/Task Description:\s*([^\n\r]+)/i);
        const desc = descMatch ? descMatch[1].trim() : '';
        const summary = state.lastRunCommandSummary || desc;
        if (summary) {
          if (!this.taskIdToSummary.has(fullId)) this.taskIdToSummary.set(fullId, summary);
          if (!this.taskIdToSummary.has(shortId)) this.taskIdToSummary.set(shortId, summary);
        }
      }
    }
  }

  inspectSingleTranscript(convId: string): {
    id: string;
    conversationId: string;
    status: string;
    stepCount: number;
    currentStep: string;
    lastUserMessage?: string;
    lastAssistantMessage?: string;
    isCompacting: boolean;
    isLastStepUser: boolean;
  } | null {
    const transcriptPath = path.join(this.appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(transcriptPath)) return null;
    try {
      const stat = fs.statSync(transcriptPath);
      const readSize = Math.min(stat.size, 524288);
      const buffer = Buffer.alloc(readSize);
      const fd = fs.openSync(transcriptPath, 'r');
      fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, stat.size - buffer.length));
      fs.closeSync(fd);
      const rawLines = buffer
        .toString('utf8')
        .split('\n')
        .filter((l) => l.trim().length > 0);
      if (stat.size > readSize && rawLines.length > 1) rawLines.shift();
      if (rawLines.length === 0) return null;

      const taskScanState = { lastRunCommandSummary: '' };
      const parsedLines: any[] = [];
      for (const line of rawLines) {
        try {
          const p = JSON.parse(line);
          this.extractTaskIdsFromParsedLine(p, taskScanState);
          parsedLines.push(p);
        } catch {}
      }
      if (parsedLines.length === 0) return null;

      let lastUserMessage: string | undefined;
      let lastAssistantMessage: string | undefined;
      for (let i = parsedLines.length - 1; i >= 0; i--) {
        const p = parsedLines[i];
        if (!lastUserMessage && (p.type === 'USER_INPUT' || p.source === 'USER_EXPLICIT') && typeof p.content === 'string') {
          const uText = this.extractCleanUserText(p.content);
          if (uText) lastUserMessage = uText;
        }
        if (!lastAssistantMessage && p.type === 'PLANNER_RESPONSE' && p.content && !p.tool_calls?.length) {
          lastAssistantMessage = String(p.content).substring(0, 300);
        }
        if (lastUserMessage && lastAssistantMessage) break;
      }

      let latestStep: any = null;
      let latestToolStep: any = null;
      let latestToolLineIdx = -1;
      let latestFocusText = '';
      for (let i = parsedLines.length - 1; i >= 0; i--) {
        const p = parsedLines[i];
        if (this.isSystemTranscriptEntry(p)) continue;
        if (!latestStep) latestStep = p;
        if (p.type === 'USER_INPUT' || p.source === 'USER_EXPLICIT') break;
        const tcs = p.tool_calls || p.toolCalls;
        if (Array.isArray(tcs) && tcs.length > 0) {
          if (!latestToolStep) {
            latestToolStep = p;
            latestToolLineIdx = i;
          }
          if (!latestFocusText) {
            for (const tc of tcs) {
              const tcName = String(tc?.name || tc?.toolName || '').toLowerCase();
              if (tcName.includes('update_focus')) {
                let tcArgs = tc.args || tc.arguments || {};
                if (typeof tcArgs === 'string') {
                  try {
                    tcArgs = JSON.parse(tcArgs);
                  } catch {}
                } else if (!Object.keys(tcArgs).length && tc.argumentsJson) {
                  try {
                    tcArgs = JSON.parse(tc.argumentsJson);
                  } catch {}
                }
                const focusStr = String(tcArgs?.focus || '').trim();
                if (focusStr) {
                  latestFocusText = focusStr;
                  break;
                }
              }
            }
          }
          if (latestToolStep && latestFocusText) break;
        }
      }

      let hasToolOutputStep = false;
      if (latestToolStep && latestToolLineIdx >= 0) {
        let outputText = '';
        for (let j = latestToolLineIdx + 1; j < parsedLines.length; j++) {
          const next = parsedLines[j];
          if (next.type === 'USER_INPUT' || next.source === 'USER_EXPLICIT') break;
          if (next.type === 'GENERIC' || next.type === 'TOOL_OUTPUT') hasToolOutputStep = true;
          if (next.content) outputText += (outputText ? '\n' : '') + String(next.content);
        }
        if (outputText) {
          latestToolStep.toolResult = (latestToolStep.toolResult ? `${latestToolStep.toolResult}\n` : '') + outputText;
        }
      }
      if (!latestStep) return null;

      const sIdx = latestStep.step_index ?? latestStep.stepIndex;
      const stepCount = typeof sIdx === 'number' && sIdx >= 0 ? sIdx + 1 : parsedLines.length;
      const isLastStepUser = Boolean(latestStep.type === 'USER_INPUT' || latestStep.source === 'USER_EXPLICIT');
      const latestHasTools = Boolean(latestStep.tool_calls?.length || latestStep.toolCalls?.length);
      const isLatestDonePlanner = Boolean(latestStep.type === 'PLANNER_RESPONSE' && !latestHasTools);
      const parsed = isLatestDonePlanner ? latestStep : latestToolStep || latestStep;
      const isUser = parsed.type === 'USER_INPUT' || parsed.source === 'USER_EXPLICIT';
      const hasTool =
        !isLatestDonePlanner &&
        (Boolean(parsed.tool_calls?.length) || parsed.type === 'GENERIC' || parsed.type === 'TOOL_OUTPUT');
      const contentStr = String(parsed.content || '').toLowerCase();
      const isCompacting = contentStr.includes('resuming from a compaction') || contentStr.includes('compacting');
      const parsedStatusUpper = String(parsed.status || '').toUpperCase();
      const isCancelled =
        parsedStatusUpper.includes('CANCEL') ||
        parsedStatusUpper.includes('ABORT') ||
        parsedStatusUpper.includes('INTERRUPT') ||
        parsedStatusUpper === 'STOPPED';
      const isError = parsedStatusUpper.includes('ERROR') || parsedStatusUpper.includes('FAIL');
      const isDoneAssistant =
        isLatestDonePlanner ||
        (!isUser &&
          !hasTool &&
          (parsedStatusUpper === 'DONE' || parsedStatusUpper === 'SUCCESS') &&
          parsed.type === 'PLANNER_RESPONSE');
      if (!lastAssistantMessage && !isUser && parsed.content) {
        lastAssistantMessage = String(parsed.content).substring(0, 300);
      }

      const mappedId = this.conversationIdMap.get(convId) || convId;
      const isToolUnresolved = Boolean(parsed === latestStep && !hasToolOutputStep && parsed.toolResult === undefined);
      const isPendingToolCall =
        isToolUnresolved && Boolean(parsed.tool_calls?.length) && parsed.type === 'PLANNER_RESPONSE';
      const firstTcName = isPendingToolCall ? parsed.tool_calls[0].name || parsed.tool_calls[0].toolName : undefined;
      const firstTcNameLower = String(firstTcName || '').toLowerCase();
      const isQuestionTool =
        firstTcNameLower === 'ask_question' ||
        firstTcNameLower === 'request_confirmation' ||
        firstTcNameLower.includes('question') ||
        firstTcNameLower.includes('confirm');
      const cachedStatus = this.cascadeStatuses.get(convId) || this.cascadeStatuses.get(mappedId);
      const isWaitingTool =
        (isPendingToolCall && (isQuestionTool || cachedStatus === 'CASCADE_RUN_STATUS_WAITING_INPUT')) ||
        Boolean(parsed.isWaitingApproval) ||
        parsedStatusUpper.includes('WAITING') ||
        parsedStatusUpper.includes('APPROVAL');

      let status = 'CASCADE_RUN_STATUS_RUNNING';
      let currentStep = '';
      if (isCancelled) {
        status = 'CASCADE_RUN_STATUS_CANCELLED';
      } else if (isError) {
        status = 'CASCADE_RUN_STATUS_ERROR';
        const errInfo = this.extractStepError(parsed);
        currentStep = errInfo?.isQuota
          ? 'Quota reached'
          : errInfo?.shortError
            ? errInfo.shortError.slice(0, 80)
            : 'Error';
      } else if (isCompacting) {
        status = 'CASCADE_RUN_STATUS_RUNNING';
        currentStep = 'Compacting context...';
      } else if (isWaitingTool && latestStep === latestToolStep) {
        status = 'CASCADE_RUN_STATUS_WAITING_INPUT';
        if (firstTcNameLower.includes('run_command') || firstTcNameLower.includes('command')) {
          currentStep = 'Waiting for command approval...';
        } else if (firstTcNameLower.includes('edit') || firstTcNameLower.includes('write')) {
          currentStep = 'Waiting for file modification approval...';
        } else if (firstTcNameLower.includes('question')) {
          currentStep = 'Waiting for user answer...';
        } else {
          currentStep = 'Waiting for approval...';
        }
      } else if (this.hasPendingBackgroundTask(parsedLines)) {
        status = 'CASCADE_RUN_STATUS_RUNNING';
        currentStep = latestFocusText || 'Working...';
      } else if (isDoneAssistant) {
        status = 'CASCADE_RUN_STATUS_IDLE';
      } else if (isLastStepUser) {
        status = 'CASCADE_RUN_STATUS_RUNNING';
        currentStep = 'Thinking...';
      } else {
        const prevKnown = this.cascadeStatuses.get(convId) || this.cascadeStatuses.get(mappedId);
        if (prevKnown && (prevKnown.includes('IDLE') || prevKnown.includes('DONE')) && !isUser && !hasTool) {
          status = prevKnown;
        } else {
          status = 'CASCADE_RUN_STATUS_RUNNING';
          currentStep =
            latestFocusText ||
            (latestToolStep && !isUser
              ? this.formatActiveStep(latestToolStep, false, true)
              : isUser
                ? 'Thinking...'
                : 'Working...');
        }
      }

      this.cascadeStatuses.set(convId, status);
      this.cascadeStatuses.set(mappedId, status);
      return {
        id: mappedId,
        conversationId: convId,
        status,
        stepCount,
        currentStep,
        lastUserMessage,
        lastAssistantMessage,
        isCompacting,
        isLastStepUser,
      };
    } catch {
      return null;
    }
  }

  private extractStepError(s: any): StepErrorInfo | undefined {
    if (!s || typeof s !== 'object') return undefined;
    const rawErrObj =
      (s.errorMessage && typeof s.errorMessage === 'object' ? s.errorMessage.error || s.errorMessage : undefined) ||
      (s.plannerResponse?.error && typeof s.plannerResponse.error === 'object' ? s.plannerResponse.error : undefined) ||
      (s.metadata?.error && typeof s.metadata.error === 'object' ? s.metadata.error : undefined) ||
      (s.error && typeof s.error === 'object' ? s.error : undefined);

    let shortError = '';
    let userMessage = '';
    let errorId = '';

    if (rawErrObj && typeof rawErrObj === 'object') {
      shortError = String(rawErrObj.shortError || rawErrObj.short_error || rawErrObj.title || '').trim();
      userMessage = String(
        rawErrObj.userErrorMessage ||
          rawErrObj.user_error_message ||
          rawErrObj.fullError ||
          rawErrObj.message ||
          rawErrObj.detail ||
          ''
      ).trim();
      errorId = String(rawErrObj.errorId || rawErrObj.error_id || rawErrObj.id || '').trim();
    }

    const strErr =
      typeof s.errorMessage === 'string'
        ? s.errorMessage.trim()
        : typeof s.error === 'string'
          ? s.error.trim()
          : typeof s.plannerResponse?.error === 'string'
            ? s.plannerResponse.error.trim()
            : '';

    if (strErr) {
      if (!shortError) {
        const lines = strErr.split(/\r?\n/).map((l: string) => l.trim()).filter(Boolean);
        shortError = lines[0] || strErr;
        if (!userMessage && lines.length > 1) userMessage = strErr;
      } else if (!userMessage) {
        userMessage = strErr;
      }
    }

    const typeUpper = String(s.type || '').toUpperCase();
    const statusUpper = String(s.status || '').toUpperCase();
    const isErrStep = typeUpper.includes('ERROR') || statusUpper === 'ERROR';

    if (!shortError && !userMessage) {
      if (!isErrStep) return undefined;
      const fallbackText = String(s.content || s.plannerResponse?.content || '').trim();
      if (!fallbackText && !typeUpper.includes('ERROR_MESSAGE')) return undefined;
      shortError = fallbackText ? fallbackText.split(/\r?\n/)[0].trim() : 'An error occurred';
      if (fallbackText && fallbackText !== shortError) userMessage = fallbackText;
    }

    if (!shortError) shortError = userMessage.split(/\r?\n/)[0].trim() || 'Error';
    const combined = `${shortError} ${userMessage}`;
    const isQuota = /quota|overage|credit|rate.?limit|limit reached|exhausted|refresh on/i.test(combined);
    return {
      shortError,
      ...(userMessage && userMessage !== shortError ? { userMessage } : {}),
      ...(errorId ? { errorId } : {}),
      ...(isQuota ? { isQuota: true } : {}),
    };
  }

  private extractDiffStats(parsed: any, args: any): string {
    const textToSearch = `${parsed?.toolResult || ''} ${parsed?.content || ''}`;
    const m =
      textToSearch.match(/\(\+(\d+)\/-(\d+)\s*(?:lines?)?\)/i) ||
      textToSearch.match(/\+(\d+)\s*,?\s*-(\d+)\s*(?:lines?)?/i);
    if (m) return ` (+${m[1]}/-${m[2]})`;

    const rawTarget = args?.Target ?? args?.target;
    const rawReplacement = args?.Replacement ?? args?.replacement;
    if (rawTarget !== undefined && rawReplacement !== undefined) {
      let target = String(rawTarget).replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n');
      let replacement = String(rawReplacement).replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n');
      const tLines = target.length === 0 ? [] : target.split('\n');
      const rLines = replacement.length === 0 ? [] : replacement.split('\n');
      let prefix = 0;
      while (prefix < tLines.length && prefix < rLines.length && tLines[prefix] === rLines[prefix]) prefix++;
      let suffix = 0;
      while (
        suffix < tLines.length - prefix &&
        suffix < rLines.length - prefix &&
        tLines[tLines.length - 1 - suffix] === rLines[rLines.length - 1 - suffix]
      ) {
        suffix++;
      }
      return ` (+${rLines.length - prefix - suffix}/-${tLines.length - prefix - suffix})`;
    }
    return '';
  }

  private formatActiveStep(parsed: any, isCompacting: boolean, isDone: boolean): string {
    if (isCompacting) return 'Compacting context...';
    if (!parsed) return 'Working...';
    if (parsed.type === 'USER_INPUT' || parsed.source === 'USER_EXPLICIT') return 'Working...';
    const toolCalls = parsed.tool_calls || parsed.toolCalls;
    if (Array.isArray(toolCalls) && toolCalls.length > 0) {
      const tc = toolCalls[0];
      const name = String(tc.name || tc.toolName || '').toLowerCase();
      let args = tc.args || tc.arguments || {};
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {}
      }
      const rawPath = String(args.Path || args.path || args.filePath || '').replace(/^["']|["']$/g, '').trim();
      const fileName = rawPath ? path.basename(rawPath.replace(/\\/g, '/')) : '';
      if (name.includes('update_focus')) {
        const focus = String(args.focus || '').trim();
        if (focus) return focus;
      }
      if (name.includes('update_steps') && Array.isArray(args.steps)) {
        const active = args.steps.find((s: any) => s && s.status === 'in_progress' && s.title);
        if (active) return String(active.title).trim();
      }
      if (name.includes('edit_file') || name === 'edit') {
        const diffText = this.extractDiffStats(parsed, args);
        const target = fileName ? `${fileName}${diffText}` : `file${diffText}`;
        return isDone ? `Edited ${target}` : `Editing ${target}...`;
      }
      if (name.includes('write_file') || name === 'write') {
        return isDone ? (fileName ? `Wrote ${fileName}` : 'Wrote file') : fileName ? `Writing ${fileName}...` : 'Writing file...';
      }
      if (name.includes('read_file') || name === 'read' || name.includes('view_file')) {
        return isDone ? `Analyzed ${fileName || 'file'}` : `Analyzing ${fileName || 'file'}...`;
      }
      if (name.includes('run_command')) {
        const summary = String(args.toolSummary || args.summary || '').replace(/^["']|["']$/g, '').trim();
        if (summary) return isDone ? `Ran ${summary}` : `Running ${summary}...`;
        const cmd = String(args.CommandLine || args.command || '').replace(/^["']|["']$/g, '').trim();
        const firstPart = cmd.split(' ')[0] || 'command';
        return isDone ? `Ran ${firstPart}` : cmd ? `Running ${cmd.substring(0, 24)}...` : 'Running command...';
      }
      if (name.includes('search_web')) return isDone ? 'Searched web' : 'Searching web...';
      if (args.toolSummary) {
        const s = String(args.toolSummary).replace(/^["']|["']$/g, '').trim();
        if (s) return isDone ? s : `${s}...`;
      }
      if (tc.name) return isDone ? tc.name : `${tc.name}...`;
    }
    if (parsed.thinking || parsed.thought) return 'Working...';
    if (parsed.content) return 'Responding...';
    return 'Working...';
  }

  sanitizeSteps(steps: any[]): TrajectoryStep[] {
    const cleanedList: TrajectoryStep[] = [];
    let lastKnownFilePath = '';
    const taskIdToSummary = this.taskIdToSummary;
    let lastRunCommandSummary = '';

    for (const s of steps) {
      if (!s || typeof s !== 'object') continue;
      if (s.taskDetails && typeof s.taskDetails === 'object') {
        const tid = String(s.taskDetails.id || '').trim();
        const title = String(s.taskDetails.title || s.taskDetails.description || '').trim();
        if (tid && title) {
          taskIdToSummary.set(tid, title);
          taskIdToSummary.set(tid.includes('/') ? tid.split('/').pop()! : tid, title);
        }
      }
      const presp = s.plannerResponse;
      const tcs = Array.isArray(presp?.toolCalls) && presp.toolCalls.length > 0
        ? presp.toolCalls
        : presp?.toolCall
          ? [presp.toolCall]
          : Array.isArray(s.toolCalls)
            ? s.toolCalls
            : Array.isArray(s.tool_calls)
              ? s.tool_calls
              : [];
      for (const tc of tcs) {
        let args = tc.args || tc.arguments;
        if (typeof args === 'string') {
          try {
            args = JSON.parse(args);
          } catch {}
        } else if (!args && tc.argumentsJson) {
          try {
            args = JSON.parse(tc.argumentsJson);
          } catch {}
        }
        const name = String(tc.name || tc.toolName || '').toLowerCase();
        if (name.includes('run_command')) {
          const sum = s.runCommand?.toolSummary || args?.toolSummary || args?.summary;
          if (typeof sum === 'string' && sum.trim()) {
            lastRunCommandSummary = sum.replace(/^["']|["']$/g, '').trim();
          }
        }
      }
      const content = presp ? presp.content || presp.response || presp.message || '' : s.content || '';
      const toolRes = `${typeof s.toolResult === 'string' ? s.toolResult : ''} ${typeof presp?.toolResult === 'string' ? presp.toolResult : ''}`;
      const stepText = `${typeof content === 'string' ? content : ''} ${typeof s.content === 'string' ? s.content : ''} ${toolRes}`;
      if (stepText.includes('task id:') || stepText.includes('Task:')) {
        const taskMatch = stepText.match(/(?:task id:|Task:)\s*([a-zA-Z0-9_\-\/]+)/i);
        if (taskMatch?.[1]) {
          const fullId = taskMatch[1].trim();
          const shortId = fullId.includes('/') ? fullId.split('/').pop()! : fullId;
          const descMatch = stepText.match(/Task Description:\s*([^\n\r]+)/i);
          const summary = lastRunCommandSummary || (descMatch ? descMatch[1].trim() : '');
          if (summary) {
            if (!taskIdToSummary.has(fullId)) taskIdToSummary.set(fullId, summary);
            if (!taskIdToSummary.has(shortId)) taskIdToSummary.set(shortId, summary);
          }
        }
      }
    }

    const expandedSteps: any[] = [];
    for (const rawStep of steps) {
      if (!rawStep || typeof rawStep !== 'object') continue;
      const isUserStep =
        rawStep.type === 'CORTEX_STEP_TYPE_USER_INPUT' ||
        rawStep.type === 'USER_INPUT' ||
        Boolean(rawStep.userInput) ||
        Boolean(rawStep.userCascadeMessage);
      const tcs = rawStep.plannerResponse?.toolCalls || rawStep.toolCalls || rawStep.tool_calls;
      if (!isUserStep && Array.isArray(tcs) && tcs.length > 1) {
        const presp = rawStep.plannerResponse || {};
        const stepContent = presp.content || presp.response || presp.message || presp.text || rawStep.content || '';
        const stepThinking = presp.thinking || presp.thought || rawStep.thinking || '';
        for (let idx = 0; idx < tcs.length; idx++) {
          const tc = tcs[idx];
          let rawArgs = tc.args || tc.arguments;
          if (!rawArgs && tc.argumentsJson) {
            try {
              rawArgs = JSON.parse(tc.argumentsJson);
            } catch {}
          }
          const parsedArgs =
            typeof rawArgs === 'string'
              ? (() => {
                  try {
                    return JSON.parse(rawArgs);
                  } catch {
                    return {};
                  }
                })()
              : rawArgs || {};
          const enrichedArgs = { ...parsedArgs, _toolCallIndex: idx };
          const singleTc = {
            ...tc,
            name: tc.name || tc.toolName,
            args: enrichedArgs,
            argumentsJson: JSON.stringify(enrichedArgs),
          };
          expandedSteps.push({
            ...rawStep,
            content: idx === tcs.length - 1 ? stepContent : '',
            thinking: idx === 0 ? stepThinking : '',
            toolCalls: [singleTc],
            tool_calls: undefined,
            plannerResponse: {
              ...presp,
              content: idx === tcs.length - 1 ? stepContent : '',
              thinking: idx === 0 ? stepThinking : '',
              toolCall: singleTc,
              toolCalls: [singleTc],
            },
            metadata: { ...(rawStep.metadata || {}), toolCall: singleTc },
          });
        }
      } else {
        expandedSteps.push(rawStep);
      }
    }

    for (const s of expandedSteps) {
      if (!s || typeof s !== 'object') continue;
      const isUser =
        s.type === 'CORTEX_STEP_TYPE_USER_INPUT' ||
        s.type === 'USER_INPUT' ||
        Boolean(s.userInput) ||
        Boolean(s.userCascadeMessage);
      const presp = s.plannerResponse;
      const content = presp ? presp.content || presp.response || presp.message || presp.text || '' : s.content || '';
      const thinking = presp ? presp.thinking || presp.thought || '' : s.thinking || '';
      const userText =
        s.userInput?.userResponse || s.userInput?.text || (typeof s.userInput === 'string' ? s.userInput : '');
      const fullText = `${content} ${thinking} ${userText} ${s.content || ''}`.trim();

      if (
        s.type === 'SYSTEM' ||
        s.source === 'SYSTEM' ||
        fullText.includes('<SYSTEM_MESSAGE') ||
        fullText.includes('</SYSTEM_MESSAGE>') ||
        fullText.includes('<system-message>') ||
        fullText.includes('</system-message>') ||
        fullText.includes('The following is a <SYSTEM_MESSAGE') ||
        fullText.includes('not actually sent by the user')
      ) {
        continue;
      }

      const hasTool = Boolean(
        s.runCommand ||
          s.viewFile ||
          s.editFile ||
          s.codeAction ||
          s.generic ||
          presp?.toolCall ||
          presp?.toolCalls ||
          s.metadata?.toolCall ||
          s.toolCalls?.length
      );
      const isRunning =
        typeof s.status === 'string' &&
        (s.status.includes('RUNNING') ||
          s.status.includes('GENERATING') ||
          s.status.includes('PENDING') ||
          s.status.includes('WAITING') ||
          s.status.includes('QUEUED') ||
          s.status.includes('BUSY'));
      const stepError = !hasTool && !isUser ? this.extractStepError(s) : undefined;
      if (!isUser && !content && !thinking && !hasTool && !isRunning && !stepError) continue;

      let stepPath = s.viewFile?.path || s.viewFile?.absoluteUri || s.editFile?.path || s.editFile?.absoluteUri;
      if (!stepPath && presp?.toolCall?.args) stepPath = presp.toolCall.args.Path || presp.toolCall.args.path;
      if (stepPath && typeof stepPath === 'string' && stepPath.trim() && stepPath !== 'null') {
        lastKnownFilePath = stepPath.trim();
      }

      const serverIdx =
        s.stepIndex !== undefined
          ? s.stepIndex
          : s.step_index !== undefined
            ? s.step_index
            : s.metadata?.sourceTrajectoryStepInfo?.stepIndex;
      const stUpper = String(s.status || '').toUpperCase();
      const isStepAwaitingApproval =
        Boolean(s.isWaitingApproval) ||
        stUpper.includes('WAITING') ||
        stUpper.includes('APPROVAL') ||
        Boolean(s.requestedInteraction);

      const cleaned: TrajectoryStep = {
        stepIndex: serverIdx,
        type:
          s.type ||
          (stepError
            ? 'CORTEX_STEP_TYPE_ERROR_MESSAGE'
            : isUser
              ? 'CORTEX_STEP_TYPE_USER_INPUT'
              : 'CORTEX_STEP_TYPE_PLANNER_RESPONSE'),
        status: s.status || (isStepAwaitingApproval ? 'CASCADE_RUN_STATUS_WAITING_INPUT' : 'DONE'),
      };
      if (stepError) cleaned.errorInfo = stepError;
      if (isStepAwaitingApproval) cleaned.isWaitingApproval = true;
      if (s.requestedInteraction) cleaned.requestedInteraction = s.requestedInteraction;
      if (s.sourceTrajectoryStepInfo || s.metadata?.sourceTrajectoryStepInfo) {
        cleaned.sourceTrajectoryStepInfo = s.sourceTrajectoryStepInfo || s.metadata.sourceTrajectoryStepInfo;
      }
      if (s.userInput) cleaned.userInput = s.userInput;

      const rawResult = s.toolResult !== undefined && s.toolResult !== null ? s.toolResult : s.plannerResponse?.toolResult;
      const hasDiffSummaryInResult = typeof rawResult === 'string' && /\(\+\d+\/-\d+/.test(rawResult);
      const enrichToolCall = (tc: any) => {
        let parsedArgs = tc.args || tc.arguments;
        if (typeof parsedArgs === 'string') {
          try {
            parsedArgs = JSON.parse(parsedArgs);
          } catch {
            parsedArgs = {};
          }
        } else if (!parsedArgs && tc.argumentsJson) {
          try {
            parsedArgs = JSON.parse(tc.argumentsJson);
          } catch {
            parsedArgs = {};
          }
        }
        const tcArgs = { ...(parsedArgs || {}) };
        const toolName = String(tc.name || tc.toolName || '').toLowerCase();
        if ((toolName.includes('read') || toolName.includes('view') || toolName.includes('edit')) && !tcArgs.Path && !tcArgs.path) {
          if (lastKnownFilePath) tcArgs.Path = lastKnownFilePath;
        }
        if (toolName.includes('manage_task')) {
          const rawId = String(tcArgs.TaskId || tcArgs.taskId || '').replace(/['"]/g, '').trim();
          const shortId = rawId.includes('/') ? rawId.split('/').pop()! : rawId;
          const summary = taskIdToSummary.get(rawId) || taskIdToSummary.get(shortId);
          if (summary) tcArgs.taskSummary = summary;
        }
        if (toolName.includes('write_file') && typeof tcArgs.Content === 'string' && tcArgs.Content.length > 400) {
          tcArgs.Content = `${tcArgs.Content.slice(0, 400)}...`;
        }
        if (toolName.includes('edit_file') && hasDiffSummaryInResult) {
          if (typeof tcArgs.Target === 'string' && tcArgs.Target.length > 300) tcArgs.Target = `${tcArgs.Target.slice(0, 300)}...`;
          if (typeof tcArgs.Replacement === 'string' && tcArgs.Replacement.length > 300) {
            tcArgs.Replacement = `${tcArgs.Replacement.slice(0, 300)}...`;
          }
        }
        return { name: tc.name || tc.toolName, args: tcArgs };
      };

      let normalizedToolCalls: any[] | undefined;
      if (Array.isArray(presp?.toolCalls) && presp.toolCalls.length > 0) normalizedToolCalls = presp.toolCalls.map(enrichToolCall);
      else if (presp?.toolCall) normalizedToolCalls = [enrichToolCall(presp.toolCall)];
      else if (Array.isArray(s.toolCalls) && s.toolCalls.length > 0) normalizedToolCalls = s.toolCalls.map(enrichToolCall);
      else if (Array.isArray(s.tool_calls) && s.tool_calls.length > 0) normalizedToolCalls = s.tool_calls.map(enrichToolCall);
      else if (s.metadata?.toolCall) normalizedToolCalls = [enrichToolCall(s.metadata.toolCall)];

      if (presp || content || thinking) {
        cleaned.plannerResponse = {
          content: typeof content === 'string' ? content : JSON.stringify(content),
          thinking: typeof thinking === 'string' ? (thinking.length > 12000 ? thinking.slice(-12000) : thinking) : '',
        };
      }
      if (s.runCommand) {
        let output = s.runCommand.combinedOutput ? s.runCommand.combinedOutput.full || s.runCommand.combinedOutput : '';
        if (typeof output === 'string' && output.length > 6000) output = output.slice(-6000);
        const terminalId = s.runCommand.terminalId || s.runCommand.commandId || s.metadata?.terminalId;
        cleaned.runCommand = {
          commandLine: s.runCommand.commandLine || s.runCommand.proposedCommandLine,
          cwd: s.runCommand.cwd,
          ...(terminalId ? { terminalId: String(terminalId) } : {}),
          ...(s.runCommand.commandId ? { commandId: String(s.runCommand.commandId) } : {}),
          combinedOutput: { full: output },
        };
        cleaned.toolResult = output;
      }
      if (s.viewFile) {
        let fileContent = typeof s.viewFile.content === 'string' ? s.viewFile.content : '';
        if (fileContent.length > 1200) fileContent = `${fileContent.slice(0, 1200)}... [truncated]`;
        const p = s.viewFile.path || s.viewFile.absoluteUri || lastKnownFilePath;
        if (p) lastKnownFilePath = p;
        cleaned.viewFile = { path: p, content: fileContent };
        cleaned.toolResult = fileContent;
      }
      if (s.editFile) {
        const p = s.editFile.path || s.editFile.absoluteUri || lastKnownFilePath;
        if (p) lastKnownFilePath = p;
        cleaned.editFile = { path: p };
        if (s.toolResult) cleaned.toolResult = s.toolResult;
      }
      const sri = s.generic?.result?.stepRenderInfo || s.stepRenderInfo;
      if (sri) {
        if (sri.titlePrefix) cleaned.stepTitlePrefix = sri.titlePrefix;
        if (Array.isArray(sri.titleParts)) {
          cleaned.stepTitle = sri.titleParts.map((p: any) => p?.text || '').join('').trim();
        }
      }
      if (rawResult !== undefined && rawResult !== null) {
        const firstToolName = String(normalizedToolCalls?.[0]?.name || '').toLowerCase();
        const isReadTool = firstToolName.includes('read_file') || firstToolName.includes('view_file');
        const maxLen = isReadTool ? 1200 : 6000;
        cleaned.toolResult =
          typeof rawResult === 'string' && rawResult.length > maxLen
            ? isReadTool
              ? `${rawResult.slice(0, maxLen)}\n... [truncated]`
              : rawResult.slice(-maxLen)
            : rawResult;
      }
      if (normalizedToolCalls && normalizedToolCalls.length > 0) cleaned.toolCalls = normalizedToolCalls;
      if (s.metadata) {
        cleaned.metadata = {
          createdAt: s.metadata.createdAt || s.created_at,
          sourceTrajectoryStepInfo: s.metadata.sourceTrajectoryStepInfo,
          permissionSpec: s.metadata.permissionSpec,
        };
      }
      cleanedList.push(cleaned);
    }

    let finalSteps = cleanedList.length > 60 ? cleanedList.slice(-60) : cleanedList;
    while (finalSteps.length > 15 && JSON.stringify(finalSteps).length > 350 * 1024) {
      finalSteps = finalSteps.slice(5);
    }
    return finalSteps;
  }

  private ensureAgentStateStream(conversationId: string): void {
    if (!conversationId) return;
    const existing = this.stateStreams.get(conversationId);
    if (existing) {
      existing.lastEventAt = Date.now();
      return;
    }
    try {
      this.openAgentStateStream(conversationId);
    } catch {}
  }

  private stopAgentStateStream(conversationId: string): void {
    const entry = this.stateStreams.get(conversationId);
    if (!entry) return;
    this.stateStreams.delete(conversationId);
    try {
      entry.req.destroy();
    } catch {}
  }

  private openAgentStateStream(conversationId: string): void {
    if (this.stateStreams.has(conversationId)) return;
    const info = this.hubFor(conversationId) || this.getHubInfo();
    const payload = JSON.stringify({ conversationId });
    const payloadBytes = Buffer.byteLength(payload);
    const envelope = Buffer.alloc(5 + payloadBytes);
    envelope.writeUInt8(0, 0);
    envelope.writeUInt32BE(payloadBytes, 1);
    envelope.write(payload, 5);

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: info.httpPort,
        path: '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates',
        method: 'POST',
        headers: {
          'Content-Type': 'application/connect+json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': info.csrfToken || '',
          'Content-Length': envelope.length,
        },
      },
      (res) => {
        if (res.statusCode && res.statusCode !== 200) {
          this.stopAgentStateStream(conversationId);
          return;
        }
        let buffer = Buffer.alloc(0);
        res.on('data', (chunk: Buffer) => {
          const entry = this.stateStreams.get(conversationId);
          if (entry) entry.lastEventAt = Date.now();
          buffer = Buffer.concat([buffer, chunk]);
          while (buffer.length >= 5) {
            const flags = buffer.readUInt8(0);
            const length = buffer.readUInt32BE(1);
            if (buffer.length < 5 + length) break;
            const body = buffer.subarray(5, 5 + length);
            buffer = buffer.subarray(5 + length);
            if (flags & 0x02) {
              this.stopAgentStateStream(conversationId);
              return;
            }
            this.handleAgentStateFrame(conversationId, flags, body);
          }
        });
        res.on('end', () => this.stopAgentStateStream(conversationId));
        res.on('error', () => this.stopAgentStateStream(conversationId));
      }
    );

    this.stateStreams.set(conversationId, { req, startedAt: Date.now(), lastEventAt: Date.now(), frames: 0 });
    if (!this.stateStreamSweeper) {
      this.stateStreamSweeper = setInterval(() => {
        const now = Date.now();
        for (const [cid, entry] of this.stateStreams) {
          if (now - entry.lastEventAt > 90000) this.stopAgentStateStream(cid);
        }
      }, 30000);
      if (typeof this.stateStreamSweeper.unref === 'function') this.stateStreamSweeper.unref();
    }

    req.on('error', () => this.stopAgentStateStream(conversationId));
    req.on('close', () => this.stopAgentStateStream(conversationId));
    req.write(envelope);
    req.end();
  }

  private findInteractionInFrame(
    node: any,
    hint: number | undefined,
    depth: number
  ): { step: Record<string, unknown>; stepIndex: number } | null {
    if (!node || typeof node !== 'object' || depth > 8) return null;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        const r = this.findInteractionInFrame(node[i], hint, depth + 1);
        if (r) return r;
      }
      return null;
    }
    if (Array.isArray(node.steps) && Array.isArray(node.indices)) {
      for (let i = node.steps.length - 1; i >= 0; i--) {
        const s = node.steps[i];
        const st = String(s?.status || '').toUpperCase();
        if (s?.requestedInteraction && !/DONE|CANCEL|ERROR/.test(st) && node.indices[i] !== undefined) {
          return { step: s, stepIndex: Number(node.indices[i]) };
        }
      }
    }
    const own = node.stepIndex ?? node.index ?? node.metadata?.sourceTrajectoryStepInfo?.stepIndex;
    const ownStatus = String(node.status || '').toUpperCase();
    if (node.requestedInteraction && !/DONE|CANCEL|ERROR/.test(ownStatus)) {
      const idx = own ?? hint;
      if (idx !== undefined && !Number.isNaN(Number(idx))) return { step: node, stepIndex: Number(idx) };
    }
    for (const [k, v] of Object.entries(node)) {
      const h = /^\d+$/.test(k) ? Number(k) : own !== undefined ? Number(own) : hint;
      const r = this.findInteractionInFrame(v, h, depth + 1);
      if (r) return r;
    }
    return null;
  }

  private handleAgentStateFrame(conversationId: string, flags: number, body: Buffer): void {
    let jsonBuffer = body;
    if (flags & 0x01) {
      try {
        jsonBuffer = zlib.gunzipSync(body);
      } catch {
        return;
      }
    }
    let update: any;
    try {
      update = JSON.parse(jsonBuffer.toString('utf8'));
    } catch {
      return;
    }
    const state = update?.update || update;
    if (!state || typeof state !== 'object' || Array.isArray(state)) return;

    try {
      const idxList = state.mainTrajectoryUpdate?.stepsUpdate?.indices;
      const frameMax = Array.isArray(idxList) && idxList.length > 0 ? Math.max(...idxList.map(Number)) : undefined;
      if (state.trajectoryId || frameMax !== undefined) {
        const prev = this.streamState.get(conversationId);
        const next = {
          trajectoryId: state.trajectoryId || prev?.trajectoryId,
          maxIdx: frameMax !== undefined ? Math.max(prev?.maxIdx ?? -1, frameMax) : prev?.maxIdx,
        };
        this.streamState.set(conversationId, next);
        const mappedId = this.conversationIdMap.get(conversationId);
        if (mappedId) this.streamState.set(mappedId, next);
      }
    } catch {}

    try {
      const rawText = jsonBuffer.toString('utf8');
      if (rawText.includes('requestedInteraction')) {
        const found = this.findInteractionInFrame(state, undefined, 0);
        if (found) {
          this.streamPending.set(conversationId, { ...found, at: Date.now() });
          const mapped = this.conversationIdMap.get(conversationId);
          if (mapped) this.streamPending.set(mapped, { ...found, at: Date.now() });
        }
      }
    } catch {}

    const stream = this.stateStreams.get(conversationId);
    if (stream) stream.frames += 1;

    const trajectoryUpdate = state.mainTrajectoryUpdate || state.trajectoryUpdate;
    const queuedUpdate = trajectoryUpdate?.queuedStepsUpdate ?? state.queuedStepsUpdate;
    if (queuedUpdate !== undefined) this.applyQueuedSteps(conversationId, queuedUpdate);
    if (state.queuedSteps !== undefined) this.applyQueuedSteps(conversationId, state.queuedSteps);
    if (state.trajectory?.queuedSteps !== undefined) this.applyQueuedSteps(conversationId, state.trajectory.queuedSteps);
    if (state.contextWindowUsage && typeof state.contextWindowUsage === 'object') {
      this.contextWindowUsages.set(conversationId, state.contextWindowUsage);
      const mapped = this.conversationIdMap.get(conversationId);
      if (mapped) this.contextWindowUsages.set(mapped, state.contextWindowUsage);
    }
  }

  private applyQueuedSteps(conversationId: string, payload: any): void {
    const entries = extractQueuedEntries(payload);
    const removed = Array.isArray(payload?.indices)
      ? payload.indices.map((v: any) => Number(v)).filter((v: number) => Number.isFinite(v))
      : [];
    const current = this.queuedSteps.get(conversationId) || [];
    const byIndex = new Map<number, QueuedEntry>();
    const withoutIndex: QueuedEntry[] = [];
    for (const entry of current) {
      if (entry.stepIndex !== undefined) byIndex.set(entry.stepIndex, entry);
      else withoutIndex.push(entry);
    }
    for (const index of removed) byIndex.delete(index);
    for (const entry of entries) {
      if (entry.stepIndex !== undefined) byIndex.set(entry.stepIndex, entry);
      else if (!withoutIndex.some((existing) => existing.text === entry.text)) withoutIndex.push(entry);
    }
    const hasExplicitList =
      Boolean(payload) && typeof payload === 'object' && QUEUED_PAYLOAD_ARRAY_KEYS.some((k) => Array.isArray(payload[k]));
    if (entries.length === 0 && removed.length === 0 && hasExplicitList) {
      this.queuedSteps.delete(conversationId);
      return;
    }
    const merged = [...byIndex.values(), ...withoutIndex];
    if (merged.length === 0) this.queuedSteps.delete(conversationId);
    else this.queuedSteps.set(conversationId, merged);
  }

  private syncQueuedSteps(conversationId: string, status: string, steps: TrajectoryStep[]): void {
    const isRunning = typeof status === 'string' && (status.includes('RUNNING') || status.includes('BUSY'));
    if (!isRunning) {
      this.queuedSteps.delete(conversationId);
      this.stopAgentStateStream(conversationId);
      return;
    }
    this.ensureAgentStateStream(conversationId);
    const queued = this.queuedSteps.get(conversationId) || [];
    if (queued.length === 0) return;
    const before = steps.length;
    const merged = mergeQueuedSteps(steps, queued);
    if (merged.length === before) {
      this.queuedSteps.delete(conversationId);
      return;
    }
    steps.splice(0, steps.length, ...merged);
  }

  async deleteQueuedMessage(cascadeId: string, stepIndex: number): Promise<{ success: boolean }> {
    if (!cascadeId) throw new Error('cascadeId is required');
    if (!Number.isFinite(Number(stepIndex))) throw new Error('stepIndex is required');

    const support = await this.getMethodSupport('DeleteQueuedUserInputStep');
    if (support !== null && support !== 'supported') {
      throw new Error(`Queued-message delete RPC is unavailable (${support}) on this Antigravity build.`);
    }

    const resolvedId = this.conversationIdMap.get(cascadeId) || cascadeId;
    const candidates = Array.from(new Set([resolvedId, cascadeId].filter(Boolean)));
    let lastError: any = null;
    for (const id of candidates) {
      try {
        await this.callRpc('DeleteQueuedUserInputStep', { cascadeId: id, stepIndex: Number(stepIndex) }, 5000);
        const remaining = (this.queuedSteps.get(id) || []).filter((e) => e.stepIndex !== Number(stepIndex));
        if (remaining.length > 0) this.queuedSteps.set(id, remaining);
        else this.queuedSteps.delete(id);
        return { success: true };
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error('Failed to delete queued message');
  }

  async getTrajectory(cascadeId: string): Promise<TrajectoryDetail> {
    const resolvedId = this.conversationIdMap.get(cascadeId) || cascadeId;
    for (const testId of [cascadeId, resolvedId]) {
      const transcriptPath = path.join(this.appDataDir, 'brain', testId, '.system_generated', 'logs', 'transcript.jsonl');
      if (!fs.existsSync(transcriptPath)) continue;
      try {
        const stat = fs.statSync(transcriptPath);
        const readSize = Math.min(stat.size, 1048576);
        const buffer = Buffer.alloc(readSize);
        const fd = fs.openSync(transcriptPath, 'r');
        fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, stat.size - buffer.length));
        fs.closeSync(fd);
        const lines = buffer
          .toString('utf8')
          .split('\n')
          .filter((l) => l.trim().length > 0);
        if (stat.size > readSize && lines.length > 1) lines.shift();

        const steps: any[] = [];
        const recentLines = lines.slice(-150);
        const taskScanState = { lastRunCommandSummary: '' };
        for (const line of recentLines) {
          try {
            const parsed = JSON.parse(line);
            this.extractTaskIdsFromParsedLine(parsed, taskScanState);
            const rawContentStr = typeof parsed.content === 'string' ? parsed.content : '';
            if (
              parsed.source === 'SYSTEM' ||
              parsed.type === 'SYSTEM' ||
              rawContentStr.includes('<SYSTEM_MESSAGE') ||
              rawContentStr.includes('</SYSTEM_MESSAGE>') ||
              rawContentStr.includes('<system-message>') ||
              rawContentStr.includes('</system-message>') ||
              rawContentStr.includes('The following is a <SYSTEM_MESSAGE') ||
              rawContentStr.includes('not actually sent by the user')
            ) {
              continue;
            }
            const isUser = parsed.type === 'USER_INPUT' || parsed.source === 'USER_EXPLICIT';
            let userText = '';
            if (parsed.content && typeof parsed.content === 'string') {
              userText = isUser ? this.extractCleanUserText(parsed.content) : parsed.content.trim();
            }
            const toolCalls = parsed.tool_calls || parsed.toolCalls;
            const firstTc = Array.isArray(toolCalls) && toolCalls.length > 0 ? toolCalls[0] : undefined;

            if (parsed.type === 'GENERIC' || parsed.type === 'TOOL_OUTPUT') {
              if (steps.length > 0) {
                let targetStep: any = null;
                for (let i = steps.length - 1; i >= 0; i--) {
                  if (steps[i].type === 'CORTEX_STEP_TYPE_USER_INPUT' || steps[i].userInput) break;
                  const s = steps[i];
                  const hasTc = Boolean(s.toolCalls?.length) || Boolean(s.metadata?.toolCall);
                  if (hasTc && s.toolResult === undefined) {
                    targetStep = s;
                    break;
                  }
                }
                if (!targetStep) {
                  for (let i = steps.length - 1; i >= 0; i--) {
                    if (steps[i].type === 'CORTEX_STEP_TYPE_USER_INPUT' || steps[i].userInput) break;
                    const s = steps[i];
                    if (s.toolCalls?.length || s.metadata?.toolCall) {
                      targetStep = s;
                      break;
                    }
                  }
                }
                if (!targetStep) targetStep = steps[steps.length - 1];
                if (targetStep) {
                  const rawContent = parsed.content !== undefined ? parsed.content : parsed.output || parsed.result || '';
                  const outputStr = typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent);
                  targetStep.toolResult = outputStr;
                  if (targetStep.plannerResponse) targetStep.plannerResponse.toolResult = outputStr;
                  continue;
                }
              }
            }

            const imageRefs: ImageAttachmentRef[] = [];
            if (isUser) {
              if (Array.isArray(parsed.media)) {
                for (const m of parsed.media) {
                  const p = m?.uri || m?.path;
                  const mime = String(m?.mime_type || m?.mimeType || '').toLowerCase();
                  const ext = typeof p === 'string' ? path.extname(p).toLowerCase() : '';
                  const isImage =
                    mime.startsWith('image/') ||
                    (!mime && ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'].includes(ext));
                  if (typeof p === 'string' && p && isImage) imageRefs.push({ path: p, mimeType: mime || 'image/png' });
                }
              }
              const mdImg = /!\[[^\]]*\]\((file:\/\/\/[^)]+)\)/g;
              userText = userText
                .replace(mdImg, (_m, uri) => {
                  const p = decodeURIComponent(uri.replace(/^file:\/\/\//, ''));
                  if (!imageRefs.some((r) => (r.path || '').replace(/\\/g, '/') === p.replace(/\\/g, '/'))) {
                    imageRefs.push({ path: p, mimeType: 'image/jpeg' });
                  }
                  return '';
                })
                .trim();
            }

            const stepIdx = parsed.step_index !== undefined ? parsed.step_index : parsed.stepIndex;
            const stepText = userText || (typeof parsed.content === 'string' && !isUser ? parsed.content : '') || '';
            const stepThinking = parsed.thinking || '';
            const createdAt = parsed.created_at || new Date().toISOString();

            if (!isUser && Array.isArray(toolCalls) && toolCalls.length > 1) {
              for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx++) {
                const tc = toolCalls[tcIdx];
                const rawArgs = tc.args || tc.arguments || {};
                const parsedArgs =
                  typeof rawArgs === 'string'
                    ? (() => {
                        try {
                          return JSON.parse(rawArgs);
                        } catch {
                          return {};
                        }
                      })()
                    : rawArgs;
                const enrichedArgs = { ...parsedArgs, _toolCallIndex: tcIdx };
                const singleTc = {
                  ...tc,
                  name: tc.name || tc.toolName,
                  args: enrichedArgs,
                  argumentsJson: JSON.stringify(enrichedArgs),
                };
                steps.push({
                  stepIndex: stepIdx,
                  sourceTrajectoryStepInfo: { stepIndex: stepIdx, trajectoryId: testId, cascadeId: testId },
                  type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                  status: parsed.status || 'DONE',
                  plannerResponse: {
                    content: tcIdx === toolCalls.length - 1 ? stepText : '',
                    thinking: tcIdx === 0 ? stepThinking : '',
                    toolCalls: [singleTc],
                    toolCall: singleTc,
                  },
                  toolCalls: [singleTc],
                  metadata: {
                    createdAt,
                    sourceTrajectoryStepInfo: { stepIndex: stepIdx, trajectoryId: testId, cascadeId: testId },
                    toolCall: {
                      name: singleTc.name,
                      args: enrichedArgs,
                      argumentsJson: singleTc.argumentsJson,
                    },
                  },
                });
              }
              continue;
            }

            const stepError = !isUser && (!toolCalls || toolCalls.length === 0) ? this.extractStepError(parsed) : undefined;
            steps.push({
              stepIndex: stepIdx,
              sourceTrajectoryStepInfo: { stepIndex: stepIdx, trajectoryId: testId, cascadeId: testId },
              type: stepError
                ? 'CORTEX_STEP_TYPE_ERROR_MESSAGE'
                : isUser
                  ? 'CORTEX_STEP_TYPE_USER_INPUT'
                  : 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: parsed.status || 'DONE',
              ...(stepError ? { errorInfo: stepError } : {}),
              userInput: isUser
                ? { userResponse: userText, ...(imageRefs.length ? { images: imageRefs } : {}) }
                : undefined,
              plannerResponse: !isUser
                ? { content: stepText, thinking: stepThinking, toolCalls }
                : undefined,
              toolCalls,
              metadata: {
                createdAt,
                sourceTrajectoryStepInfo: { stepIndex: stepIdx, trajectoryId: testId, cascadeId: testId },
                toolCall: firstTc
                  ? {
                      name: firstTc.name || firstTc.toolName,
                      args: firstTc.args || firstTc.arguments,
                      argumentsJson: typeof firstTc.args === 'string' ? firstTc.args : JSON.stringify(firstTc.args || {}),
                    }
                  : undefined,
              },
            });
          } catch {}
        }

        if (steps.length > 0) {
          const lastStep = steps[steps.length - 1];
          let status = 'CASCADE_RUN_STATUS_RUNNING';
          const isUser = lastStep.type === 'CORTEX_STEP_TYPE_USER_INPUT' || Boolean(lastStep.userInput);
          const isDone = lastStep.status === 'DONE' || lastStep.status === 'SUCCESS';
          const isCancelled =
            lastStep.status === 'CANCELLED' ||
            lastStep.status === 'STOPPED' ||
            lastStep.status === 'ABORTED' ||
            lastStep.status === 'ERROR';
          const hasTool =
            Boolean(lastStep.toolCalls?.length) ||
            Boolean(lastStep.metadata?.toolCall) ||
            Boolean(lastStep.runCommand || lastStep.viewFile || lastStep.editFile);
          const hasContent = Boolean(lastStep.plannerResponse?.content && lastStep.plannerResponse.content.trim().length > 0);
          const toolCompleted = Boolean(lastStep.toolResult !== undefined && lastStep.toolResult !== null);

          let isRecentlyActive = true;
          let statMtimeMs = Date.now();
          try {
            const st = fs.statSync(transcriptPath);
            statMtimeMs = st.mtimeMs;
            isRecentlyActive = Date.now() - st.mtimeMs < 15000;
          } catch {}

          const toolPending = hasTool && !toolCompleted;
          const cancelledAt =
            this.cancelledTimestamps.get(cascadeId) || (resolvedId ? this.cancelledTimestamps.get(resolvedId) : undefined);
          const isRecentlyCancelled = Boolean(
            cancelledAt && (Date.now() - cancelledAt < 15000 || statMtimeMs <= cancelledAt + 1500)
          );

          let liveStatus: string | undefined;
          if (!isRecentlyCancelled && this.liveHubsCache) {
            for (const { summaries } of this.liveHubsCache.data) {
              for (const [id, s] of Object.entries(summaries)) {
                if ((id === cascadeId || id === resolvedId) && s.status) liveStatus = s.status;
              }
            }
          }

          const tcName = String(
            lastStep.metadata?.toolCall?.name || lastStep.toolCalls?.[0]?.name || lastStep.toolCalls?.[0]?.toolName || ''
          ).toLowerCase();
          const isQuestionTool =
            tcName === 'ask_question' ||
            tcName === 'request_confirmation' ||
            tcName.includes('question') ||
            tcName.includes('confirm');
          const cachedStatus =
            this.cascadeStatuses.get(cascadeId) || (resolvedId ? this.cascadeStatuses.get(resolvedId) : undefined);
          const hubExplicitlyWaiting = Boolean(liveStatus && (liveStatus.includes('WAITING') || liveStatus.includes('APPROVAL')));

          let waitingInfo: any = null;
          if (
            !isRecentlyCancelled &&
            !isCancelled &&
            (toolPending || hubExplicitlyWaiting || cachedStatus === 'CASCADE_RUN_STATUS_WAITING_INPUT')
          ) {
            waitingInfo = await this.findActiveWaitingStep(resolvedId, 1200);
          }

          const isCommandApprovalTool = tcName.includes('run_command') || tcName.includes('terminal') || tcName.includes('exec');
          let heuristicWaiting = false;
          const pendKey = `${cascadeId}:${steps.length}`;
          if (toolPending && isCommandApprovalTool && !waitingInfo?.step && !isRecentlyCancelled && !isCancelled) {
            const since = this.pendingToolSince.get(pendKey) ?? Date.now();
            this.pendingToolSince.set(pendKey, since);
            heuristicWaiting = Date.now() - since >= 800;
          } else if (!toolPending) {
            this.pendingToolSince.delete(pendKey);
          }

          let isWaitingInput =
            Boolean(waitingInfo?.step) ||
            heuristicWaiting ||
            (waitingInfo === null
              ? toolPending &&
                (isQuestionTool || hubExplicitlyWaiting || cachedStatus === 'CASCADE_RUN_STATUS_WAITING_INPUT')
              : hubExplicitlyWaiting);

          const stickyKey = `${cascadeId}:${steps.length}`;
          if (isWaitingInput) {
            this.waitingSticky.set(stickyKey, Date.now());
          } else if (toolPending && isCommandApprovalTool && !isRecentlyCancelled && !isCancelled) {
            const at = this.waitingSticky.get(stickyKey);
            if (at && Date.now() - at < 15000) isWaitingInput = true;
          }
          if (!toolPending) this.waitingSticky.delete(stickyKey);

          const liveStatusUpper = (liveStatus || '').toUpperCase();
          const isLiveHubRunning =
            liveStatusUpper.includes('RUNNING') ||
            liveStatusUpper.includes('BUSY') ||
            liveStatusUpper.includes('IN_PROGRESS') ||
            liveStatusUpper.includes('GENERATING') ||
            this.hasPendingBackgroundTask(recentLines);

          if (isRecentlyCancelled || isCancelled || cachedStatus === 'CASCADE_RUN_STATUS_CANCELLED') {
            status = 'CASCADE_RUN_STATUS_IDLE';
          } else if (isWaitingInput || (liveStatus && (liveStatus.includes('WAITING') || liveStatus.includes('APPROVAL')))) {
            status = 'CASCADE_RUN_STATUS_WAITING_INPUT';
          } else if (isLiveHubRunning) {
            status = 'CASCADE_RUN_STATUS_RUNNING';
          } else if (!isUser && isDone && !hasTool && hasContent) {
            status = 'CASCADE_RUN_STATUS_IDLE';
          } else if (isRecentlyActive && (isUser || hasTool || !hasContent)) {
            status = 'CASCADE_RUN_STATUS_RUNNING';
          } else if (liveStatus) {
            status = liveStatus;
          } else if (!isRecentlyActive) {
            status = 'CASCADE_RUN_STATUS_IDLE';
          } else {
            status = 'CASCADE_RUN_STATUS_RUNNING';
          }

          if (status === 'CASCADE_RUN_STATUS_WAITING_INPUT') {
            const isWaitingAskQuestion =
              Boolean(waitingInfo?.step?.askQuestion || waitingInfo?.step?.requestedInteraction?.askQuestion) ||
              isQuestionTool;
            lastStep.status = 'CASCADE_RUN_STATUS_WAITING_INPUT';
            lastStep.isWaitingApproval = !isWaitingAskQuestion;
            if (waitingInfo?.step?.requestedInteraction) {
              lastStep.requestedInteraction = waitingInfo.step.requestedInteraction;
            }
            if (waitingInfo?.step) {
              lastStep.stepIndex = waitingInfo.stepIndex;
              lastStep.sourceTrajectoryStepInfo = {
                ...(lastStep.sourceTrajectoryStepInfo || {}),
                stepIndex: waitingInfo.stepIndex,
                trajectoryId: waitingInfo.trajectoryId || resolvedId,
                cascadeId: resolvedId,
              };
              if (lastStep.metadata) lastStep.metadata.sourceTrajectoryStepInfo = lastStep.sourceTrajectoryStepInfo;
            } else if (lastStep.stepIndex !== undefined) {
              lastStep.stepIndex = Number(lastStep.stepIndex) + 1;
            }
          } else {
            lastStep.isWaitingApproval = false;
          }

          this.cascadeStatuses.set(cascadeId, status);
          if (resolvedId) this.cascadeStatuses.set(resolvedId, status);
          this.syncQueuedSteps(resolvedId || cascadeId, status, steps);

          let activeModel: { model: string; label?: string } | undefined;
          for (let i = steps.length - 1; i >= 0; i--) {
            const gm = steps[i]?.generatorModel || steps[i]?.metadata?.generatorModel || steps[i]?.metadata?.modelUsage?.model;
            if (gm && typeof gm === 'string') {
              activeModel = { model: gm, label: this.modelLabelCache.get(gm) || gm };
              break;
            }
          }

          let contextWindowUsage =
            this.contextWindowUsages.get(cascadeId) || (resolvedId ? this.contextWindowUsages.get(resolvedId) : undefined);
          if (!contextWindowUsage) {
            for (let i = recentLines.length - 1; i >= 0; i--) {
              try {
                const p = JSON.parse(recentLines[i]);
                if (typeof p.input_tokens === 'number' || typeof p.cache_read_tokens === 'number') {
                  const used = (Number(p.input_tokens) || 0) + (Number(p.cache_read_tokens) || 0) + (Number(p.output_tokens) || 0);
                  if (used > 0) {
                    contextWindowUsage = { usedTokens: used };
                    break;
                  }
                }
              } catch {}
            }
          }

          return {
            trajectory: {
              cascadeId,
              trajectoryId: cascadeId,
              status,
              model: activeModel,
              contextWindowUsage,
              steps: this.sanitizeSteps(steps),
            },
          };
        }
      } catch {}
    }

    try {
      const res = await this.callRpc('GetCascadeTrajectory', { cascadeId }, 2500);
      if (res?.trajectory && Array.isArray(res.trajectory.steps) && res.trajectory.steps.length > 0) {
        const sanitized = this.sanitizeSteps(res.trajectory.steps);
        const status =
          this.cascadeStatuses.get(cascadeId) ||
          this.cascadeStatuses.get(resolvedId) ||
          res.trajectory.status ||
          '';
        let activeModel: { model: string; label?: string } | undefined;
        const genMetas = res.trajectory.generatorMetadata;
        if (Array.isArray(genMetas) && genMetas.length > 0) {
          const lastGm = genMetas[genMetas.length - 1];
          if (lastGm?.chatModel?.model) {
            const rawModel = lastGm.chatModel.model;
            const dispName = lastGm.chatModel.modelDisplayName || this.modelLabelCache.get(rawModel);
            activeModel = { model: rawModel, label: dispName || rawModel };
          }
        }
        return {
          trajectory: {
            cascadeId,
            trajectoryId: cascadeId,
            status,
            model: activeModel,
            contextWindowUsage:
              this.contextWindowUsages.get(cascadeId) ||
              (resolvedId ? this.contextWindowUsages.get(resolvedId) : undefined),
            steps: sanitized,
          },
        };
      }
    } catch {}
    return { trajectory: { cascadeId, steps: [] } };
  }

  async cancelCascade(cascadeId: string, conversationId?: string): Promise<{ success: boolean }> {
    const candidateIds = new Set<string>();
    if (cascadeId) candidateIds.add(cascadeId);
    if (conversationId) candidateIds.add(conversationId);
    const mapped = this.conversationIdMap.get(cascadeId);
    if (mapped) candidateIds.add(mapped);
    if (conversationId) {
      const mappedConv = this.conversationIdMap.get(conversationId);
      if (mappedConv) candidateIds.add(mappedConv);
    }
    try {
      const summaries = await this.collectHubSummaries(true);
      for (const [convId, s] of summaries) {
        if (convId === cascadeId || convId === conversationId || s.trajectoryId === cascadeId || s.trajectoryId === conversationId) {
          candidateIds.add(convId);
          if (s.trajectoryId) {
            candidateIds.add(s.trajectoryId);
            this.conversationIdMap.set(s.trajectoryId, convId);
            this.conversationIdMap.set(convId, s.trajectoryId);
          }
        }
      }
    } catch {}

    const now = Date.now();
    for (const id of candidateIds) {
      this.cancelledTimestamps.set(id, now);
      this.cascadeStatuses.set(id, 'CASCADE_RUN_STATUS_CANCELLED');
    }

    let success = false;
    let lastError: any = null;
    for (const id of candidateIds) {
      try {
        const stopRes = await this.callRpc('ForceStopCascadeTree', { conversationId: id }, 3000);
        if (stopRes && (stopRes.stoppedConversationIds || stopRes.success !== false)) success = true;
      } catch (err) {
        lastError = err;
      }
      try {
        await this.callRpc('CancelCascadeInvocation', { cascadeId: id, killBackgroundTasks: true }, 3000);
        success = true;
      } catch (err) {
        if (!lastError) lastError = err;
      }
      try {
        await this.callRpc('CancelCascadeSteps', { cascadeId: id }, 2000);
        success = true;
      } catch {}
    }

    if (!success && lastError) throw lastError;
    return { success: true };
  }

  private execGit(args: string[], cwd: string, timeout: number, maxBuffer: number): Promise<string> {
    return new Promise((resolve) => {
      cp.execFile('git', args, { cwd, timeout, maxBuffer }, (_err, stdout) => {
        resolve(stdout || '');
      });
    });
  }

  private execFileAsync(cmd: string, args: string[], timeout: number): Promise<void> {
    return new Promise((resolve, reject) => {
      cp.execFile(cmd, args, { timeout }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  private execGitStrict(args: string[], cwd: string, timeout = 10000): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      cp.execFile('git', args, { cwd, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || err.message || 'Git command failed').trim();
          reject(new Error(msg));
        } else {
          resolve({ stdout: stdout || '', stderr: stderr || '' });
        }
      });
    });
  }

  private normalizeFsPath(raw: string): string {
    let p = raw.trim();
    try {
      p = decodeURIComponent(p);
    } catch {}
    p = p.replace(/^file:\/\/\/?/i, '');
    if (/^\/[a-zA-Z]:/.test(p)) p = p.substring(1);
    return path.resolve(p);
  }

  private isSameOrInside(childPath: string, parentDir: string): boolean {
    const norm = (v: string) => (process.platform === 'win32' ? v.toLowerCase() : v);
    try {
      const realParent = fs.realpathSync(path.resolve(parentDir));
      const realChild = fs.realpathSync(path.resolve(childPath));
      const nParent = norm(realParent);
      const nChild = norm(realChild);
      return nChild === nParent || nChild.startsWith(nParent + path.sep);
    } catch {
      return false;
    }
  }

  private async getAllowedWorkspaceRoots(cascadeId?: string): Promise<string[]> {
    const roots = new Set<string>();
    const addRoot = (raw?: string) => {
      if (!raw || !raw.trim()) return;
      const p = this.normalizeFsPath(raw);
      if (fs.existsSync(p)) {
        try {
          roots.add(fs.realpathSync(p));
        } catch {
          roots.add(p);
        }
      }
    };

    if (this.workspaceProvider) {
      for (const ws of this.workspaceProvider()) {
        addRoot(ws.uri);
      }
    }

    try {
      const all = await this.getAllTrajectories();
      const summaries = all?.trajectorySummaries || {};
      if (cascadeId) {
        const match =
          summaries[cascadeId] ||
          Object.values(summaries).find((s) => s.trajectoryId === cascadeId || s.conversationId === cascadeId);
        for (const w of match?.workspaces || []) {
          addRoot(w.workspaceFolderAbsoluteUri);
        }
      } else {
        for (const s of Object.values(summaries)) {
          for (const w of s?.workspaces || []) {
            addRoot(w.workspaceFolderAbsoluteUri);
          }
        }
      }
    } catch {}

    return Array.from(roots);
  }

  private async resolveWorkspaceDirSafe(workspacePath?: string, cascadeId?: string): Promise<string> {
    const allowedRoots = await this.getAllowedWorkspaceRoots(cascadeId);
    if (allowedRoots.length === 0) {
      throw new Error('No authorized IDE workspace available');
    }

    if (workspacePath && workspacePath.trim().length > 0) {
      const candidate = this.normalizeFsPath(workspacePath);
      if (!fs.existsSync(candidate)) {
        throw new Error('Workspace path does not exist');
      }
      if (!allowedRoots.some((r) => this.isSameOrInside(candidate, r))) {
        throw new Error('Workspace path outside authorized IDE workspaces is not allowed');
      }
      try {
        return fs.realpathSync(candidate);
      } catch {
        return candidate;
      }
    }

    if (cascadeId) {
      try {
        const all = await this.getAllTrajectories();
        const summaries = all?.trajectorySummaries || {};
        const match =
          summaries[cascadeId] ||
          Object.values(summaries).find((s) => s.trajectoryId === cascadeId || s.conversationId === cascadeId);
        const wsUri = match?.workspaces?.[0]?.workspaceFolderAbsoluteUri;
        if (wsUri) {
          const resolved = this.normalizeFsPath(wsUri);
          if (fs.existsSync(resolved) && allowedRoots.some((r) => this.isSameOrInside(resolved, r))) {
            try {
              return fs.realpathSync(resolved);
            } catch {
              return resolved;
            }
          }
        }
      } catch {}
    }

    return allowedRoots[0];
  }

  async getDiff(workspacePath?: string, cascadeId?: string): Promise<DiffResult> {
    const cwd = await this.resolveWorkspaceDirSafe(workspacePath, cascadeId);

    const [statusOut, numOut, diffOut] = await Promise.all([
      this.execGit(['status', '--porcelain=v1', '-b', '-uall'], cwd, 6000, 4 * 1024 * 1024),
      this.execGit(['diff', 'HEAD', '--numstat'], cwd, 6000, 4 * 1024 * 1024),
      this.execGit(['diff', 'HEAD', '-U3'], cwd, 8000, 6 * 1024 * 1024),
    ]);

    const lines = statusOut.replace(/\r\n/g, '\n').split('\n').filter((l) => l.length > 0);
    let branch = 'main';
    const files: string[] = [];
    const statusLines: string[] = [];
    const fileItemsMap = new Map<string, DiffFileItem>();

    for (const line of lines) {
      if (line.startsWith('## ')) {
        const cleanBranch = line.substring(3).trim().split('...')[0].split(' ')[0].trim();
        if (cleanBranch) branch = cleanBranch;
        continue;
      }
      if (line.length < 3) continue;
      statusLines.push(line);
      const rawStatus = line.substring(0, 2);
      let filePath = line.substring(3).trim();
      if (filePath.includes(' -> ')) filePath = filePath.split(' -> ').pop()!.trim();
      if (filePath.startsWith('"') && filePath.endsWith('"')) filePath = filePath.slice(1, -1);
      if (!filePath) continue;
      const x = rawStatus[0];
      const y = rawStatus[1];
      const staged = x !== ' ' && x !== '?' && x !== '!';
      let status = 'M';
      if (rawStatus === '??') status = 'U';
      else if (x === 'D' || y === 'D') status = 'D';
      else if (x === 'A' || y === 'A') status = 'A';
      else if (x === 'R' || y === 'R') status = 'R';
      else if (x === 'U' || y === 'U') status = 'C';

      let additions = 0;
      if (status === 'U') {
        try {
          const fullPath = path.join(cwd, filePath);
          const st = fs.statSync(fullPath);
          if (st.isFile() && st.size < 256 * 1024) {
            additions = fs.readFileSync(fullPath, 'utf8').split('\n').length;
          }
        } catch {}
      }
      if (!files.includes(filePath)) files.push(filePath);
      fileItemsMap.set(filePath, { path: filePath, status, rawStatus, staged, additions, deletions: 0 });
    }

    if (numOut) {
      for (const nLine of numOut.replace(/\r\n/g, '\n').split('\n')) {
        const parts = nLine.trim().split(/\t+/);
        if (parts.length >= 3) {
          const add = parseInt(parts[0], 10) || 0;
          const del = parseInt(parts[1], 10) || 0;
          let fPath = parts.slice(2).join('\t').trim();
          if (fPath.includes(' => ')) {
            fPath = fPath.replace(/\{[^}]* => ([^}]*)\}/g, '$1').split(' => ').pop()!.trim();
          }
          const existing = fileItemsMap.get(fPath);
          if (existing) {
            existing.additions = add;
            existing.deletions = del;
          }
        }
      }
    }

    return {
      branch,
      files,
      fileItems: Array.from(fileItemsMap.values()),
      diffText: diffOut.trim(),
      statusText: statusLines.join('\n'),
    };
  }

  private isPathInside(childPath: string, parentDir: string): boolean {
    const norm = (v: string) => (process.platform === 'win32' ? v.toLowerCase() : v);
    const parent = path.resolve(parentDir);
    const child = path.resolve(childPath);
    if (!norm(child).startsWith(norm(parent) + path.sep)) return false;
    try {
      const realParent = fs.realpathSync(parent);
      const realChild = fs.realpathSync(child);
      return norm(realChild).startsWith(norm(realParent) + path.sep);
    } catch {
      return false;
    }
  }

  private resolveBrainDirSafe(id?: string): string | null {
    const clean = String(id || '').trim();
    if (!clean || clean === '.' || clean === '..' || /[\\/\0]/.test(clean) || clean.includes('..')) {
      return null;
    }
    const brainRoot = path.resolve(this.appDataDir, 'brain');
    const candidate = path.resolve(brainRoot, clean);
    if (!fs.existsSync(candidate)) return null;
    return this.isPathInside(candidate, brainRoot) ? candidate : null;
  }

  private async resolveArtifactRootIds(cascadeId: string): Promise<string[]> {
    const ids = new Set<string>();
    const addSafe = (v?: string) => {
      const clean = String(v || '').trim();
      if (clean && clean !== '.' && clean !== '..' && !/[\\/\0]/.test(clean) && !clean.includes('..')) {
        ids.add(clean);
      }
    };
    addSafe(cascadeId);
    addSafe(this.conversationIdMap.get(cascadeId));
    try {
      const trajectories = await this.getAllTrajectories();
      for (const [key, s] of Object.entries(trajectories.trajectorySummaries || {})) {
        if (key === cascadeId || s.trajectoryId === cascadeId || s.conversationId === cascadeId) {
          addSafe(s.trajectoryMetadata?.rootConversationId);
          addSafe(s.conversationId);
          addSafe(key);
        }
      }
    } catch {}
    return Array.from(ids);
  }

  async getArtifacts(cascadeId: string): Promise<ArtifactItem[]> {
    const artifacts: ArtifactItem[] = [];
    const seenPaths = new Set<string>();
    const rootIds = await this.resolveArtifactRootIds(cascadeId);
    let targetDir: string | null = null;
    for (const id of rootIds) {
      const dir = this.resolveBrainDirSafe(id);
      if (dir) {
        targetDir = dir;
        break;
      }
    }

    const IMAGE_MIME: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
    };

    if (targetDir && fs.existsSync(targetDir)) {
      try {
        const files = fs.readdirSync(targetDir).filter((f) => !f.startsWith('.'));
        for (const file of files) {
          try {
            const filePath = path.join(targetDir, file);
            if (!this.isPathInside(filePath, targetDir)) continue;
            const stat = fs.statSync(filePath);
            if (!stat.isFile()) continue;
            const ext = path.extname(file).toLowerCase();
            if (ext === '.md') {
              const content = fs.readFileSync(filePath, 'utf8');
              const headingMatch = content.match(/^#\s+(.+)$/m);
              artifacts.push({
                name: file,
                title: headingMatch?.[1]?.trim() || file,
                content,
                mtime: stat.mtime.toISOString(),
                kind: 'markdown',
                mimeType: 'text/markdown',
                path: filePath,
              });
              seenPaths.add(filePath);
            } else if (ext === '.html' || ext === '.htm') {
              const content = stat.size <= 512 * 1024 ? fs.readFileSync(filePath, 'utf8') : '';
              artifacts.push({
                name: file,
                title: file,
                content,
                mtime: stat.mtime.toISOString(),
                kind: 'html',
                mimeType: 'text/html',
                path: filePath,
              });
              seenPaths.add(filePath);
            } else if (IMAGE_MIME[ext]) {
              artifacts.push({
                name: file,
                title: file,
                content: '',
                mtime: stat.mtime.toISOString(),
                kind: 'image',
                mimeType: IMAGE_MIME[ext],
                path: filePath,
              });
              seenPaths.add(filePath);
            }
          } catch {}
        }
      } catch {}
    }

    // Also scan html_artifacts/<id> or matching html files
    const htmlArtifactsRoot = path.resolve(this.appDataDir, 'html_artifacts');
    if (fs.existsSync(htmlArtifactsRoot)) {
      for (const id of rootIds) {
        const candidateDir = path.resolve(htmlArtifactsRoot, id);
        if (fs.existsSync(candidateDir) && this.isPathInside(candidateDir, htmlArtifactsRoot)) {
          try {
            for (const f of fs.readdirSync(candidateDir)) {
              const ext = path.extname(f).toLowerCase();
              if (ext !== '.html' && ext !== '.htm') continue;
              const fp = path.join(candidateDir, f);
              if (!this.isPathInside(fp, htmlArtifactsRoot) || seenPaths.has(fp)) continue;
              const st = fs.statSync(fp);
              if (!st.isFile()) continue;
              artifacts.push({
                name: f,
                title: f,
                content: st.size <= 512 * 1024 ? fs.readFileSync(fp, 'utf8') : '',
                mtime: st.mtime.toISOString(),
                kind: 'html',
                mimeType: 'text/html',
                path: fp,
              });
              seenPaths.add(fp);
            }
          } catch {}
        }
      }
    }

    // Also scan browser_recordings/<id> frames
    const brRoot = path.resolve(this.appDataDir, 'browser_recordings');
    if (fs.existsSync(brRoot)) {
      for (const id of rootIds) {
        const recDir = path.resolve(brRoot, id);
        if (!fs.existsSync(recDir) || !this.isPathInside(recDir, brRoot)) continue;
        try {
          const frames = fs
            .readdirSync(recDir)
            .filter((f) => Boolean(IMAGE_MIME[path.extname(f).toLowerCase()]))
            .sort()
            .map((f) => path.join(recDir, f))
            .filter((fp) => this.isPathInside(fp, recDir));
          if (frames.length > 0) {
            const lastSt = fs.statSync(frames[frames.length - 1]);
            artifacts.push({
              name: `recording-${id.slice(0, 6)}`,
              title: `Browser Recording (${frames.length} frames)`,
              content: '',
              mtime: lastSt.mtime.toISOString(),
              kind: 'browser_recording',
              mimeType: 'image/jpeg',
              path: recDir,
              frames,
            });
            break;
          }
        } catch {}
      }
    }

    return artifacts;
  }

  async getArtifactMedia(filePath: string): Promise<{ mimeType?: string; base64?: string; content?: string; error?: string }> {
    const clean = String(filePath || '').replace(/^file:\/\/\/?/, '').trim();
    if (!clean) return { error: 'Path required' };
    const normalized = path.normalize(clean);
    const allowedRoots = [
      path.resolve(this.appDataDir, 'brain'),
      path.resolve(this.appDataDir, 'html_artifacts'),
      path.resolve(this.appDataDir, 'browser_recordings'),
    ];
    const inside = allowedRoots.some((root) => fs.existsSync(root) && this.isPathInside(normalized, root));
    if (!inside || !fs.existsSync(normalized)) return { error: 'Artifact media path not allowed' };

    const ext = path.extname(normalized).toLowerCase();
    if (ext === '.html' || ext === '.htm') {
      const st = await fs.promises.stat(normalized);
      if (st.size > 512 * 1024) return { error: 'HTML artifact too large (>512 KB)' };
      const content = await fs.promises.readFile(normalized, 'utf8');
      return { mimeType: 'text/html', content };
    }
    return this.getImage(normalized);
  }

  async findActiveWaitingStep(cascadeId: string, timeoutMs = 1200): Promise<any> {
    try {
      const trajRes = await this.callRpc('GetCascadeTrajectory', { cascadeId }, timeoutMs);
      const traj = trajRes?.trajectory;
      const stepsInTraj = traj?.steps || [];
      for (let i = stepsInTraj.length - 1; i >= 0; i--) {
        const s = stepsInTraj[i];
        const st = String(s?.status || '').toUpperCase();
        const isDone = st === 'DONE' || st === 'CORTEX_STEP_STATUS_DONE' || st.includes('ERROR') || st.includes('CANCEL');
        if (isDone) continue;
        if (
          s?.requestedInteraction ||
          s?.metadata?.requestedInteraction ||
          st === 'CORTEX_STEP_STATUS_WAITING' ||
          st === 'WAITING' ||
          st.includes('WAITING') ||
          st.includes('APPROVAL')
        ) {
          const exactIdx =
            s?.metadata?.sourceTrajectoryStepInfo?.stepIndex !== undefined
              ? Number(s.metadata.sourceTrajectoryStepInfo.stepIndex)
              : i;
          const exactTrajId = s?.metadata?.sourceTrajectoryStepInfo?.trajectoryId || traj?.trajectoryId || cascadeId;
          return { step: s, stepIndex: exactIdx, trajectoryId: exactTrajId, status: traj?.status };
        }
      }
      const fromStream = this.streamPending.get(cascadeId);
      if (fromStream && Date.now() - fromStream.at < 120000) {
        return {
          step: fromStream.step,
          stepIndex: fromStream.stepIndex,
          trajectoryId: traj?.trajectoryId || cascadeId,
          status: traj?.status,
        };
      }
      return { step: null, stepIndex: -1, trajectoryId: traj?.trajectoryId, status: traj?.status };
    } catch {
      return null;
    }
  }

  async handleUserInteraction(params: Record<string, any>): Promise<any> {
    const cascadeId = params.cascadeId;
    const resolvedId = (cascadeId ? this.conversationIdMap.get(cascadeId) : undefined) || cascadeId;
    let trajectoryId =
      params.serverTrajectoryId || params.trajectoryId || params.sourceTrajectoryStepInfo?.trajectoryId || resolvedId;
    let stepIndex =
      params.serverStepIndex !== undefined
        ? Number(params.serverStepIndex)
        : params.stepIndex !== undefined
          ? Number(params.stepIndex)
          : params.sourceTrajectoryStepInfo?.stepIndex !== undefined
            ? Number(params.sourceTrajectoryStepInfo.stepIndex)
            : 0;
    const interaction = params.interaction !== undefined ? params.interaction : params;

    const waitingInfo = await this.findActiveWaitingStep(resolvedId, 1500);
    const waiting = waitingInfo?.step || null;
    if (waitingInfo?.step) {
      stepIndex = waitingInfo.stepIndex;
      if (waitingInfo.trajectoryId) trajectoryId = waitingInfo.trajectoryId;
    }

    let interactionCase = '';
    let interactionValue: any = null;
    if (interaction?.case && interaction.value !== undefined) {
      interactionCase = interaction.case;
      interactionValue = interaction.value;
    } else if (interaction?.permission) {
      interactionCase = 'permission';
      interactionValue = interaction.permission;
    } else if (interaction?.askQuestion || interaction?.ask_question) {
      interactionCase = 'askQuestion';
      const aq = interaction.askQuestion || interaction.ask_question;
      const responses = aq.responses || [
        {
          selectedOptionIds: aq.selectedOptionIds || (aq.selectedOption ? [String(aq.selectedOption)] : []),
          writeInResponse: aq.writeInResponse || aq.answer || '',
          skipped: aq.skipped || false,
        },
      ];
      try {
        const waitingQuestions = waiting?.askQuestion?.questions || [];
        for (const r of responses) {
          if (r.selectedOptionIds?.length) {
            r.selectedOptionIds = r.selectedOptionIds.map((sId: string) => {
              for (const q of waitingQuestions) {
                for (const opt of q.options || []) {
                  if (opt.id === sId || opt.text === sId || opt.text?.trim() === sId?.trim()) {
                    return opt.id || sId;
                  }
                }
              }
              return sId;
            });
          }
        }
      } catch {}
      interactionValue = { cancelled: aq.cancelled || false, responses };
    }

    const interactionPayload: Record<string, any> = { trajectoryId, stepIndex };
    if (interactionCase) interactionPayload[interactionCase] = interactionValue;
    else if (interaction) Object.assign(interactionPayload, interaction);

    const payload = { cascadeId: cascadeId || resolvedId, interaction: interactionPayload };

    try {
      return await this.callRpc('HandleCascadeUserInteraction', payload);
    } catch (err: any) {
      const msg = err?.message || String(err);
      if (stepIndex !== undefined && (interactionCase === 'permission' || msg.includes('input not registered') || msg.includes('run state not found'))) {
        const sState = this.streamState.get(resolvedId) || this.streamState.get(cascadeId);
        const cascadeCandidates = Array.from(new Set([cascadeId, resolvedId].filter(Boolean)));
        const trajCandidates = Array.from(new Set([sState?.trajectoryId, trajectoryId, resolvedId, cascadeId].filter(Boolean)));
        const baseIdx = Array.from(
          new Set([stepIndex, sState?.maxIdx, sState?.maxIdx !== undefined ? sState.maxIdx + 1 : undefined].filter((v) => v !== undefined))
        ) as number[];
        const tried = new Set<string>();
        for (const cid of cascadeCandidates) {
          for (const traj of trajCandidates) {
            for (const base of baseIdx) {
              for (const off of [0, 1, -1, 2, -2, 3, -3]) {
                const idx = base + off;
                const key = `${cid}:${traj}:${idx}`;
                if (idx < 0 || tried.has(key)) continue;
                tried.add(key);
                try {
                  return await this.callRpc('HandleCascadeUserInteraction', {
                    cascadeId: cid,
                    interaction: { ...interactionPayload, trajectoryId: traj, stepIndex: idx },
                  });
                } catch {}
              }
            }
          }
        }
      }
      if (interactionCase === 'permission' && waiting?.requestedInteraction?.runCommand) {
        try {
          return await this.callRpc('HandleCascadeUserInteraction', {
            cascadeId: cascadeId || resolvedId,
            interaction: {
              trajectoryId,
              stepIndex,
              runCommand: {
                confirm: Boolean(interactionValue?.allow),
                proposedCommandLine: waiting.runCommand?.proposedCommandLine || waiting.runCommand?.commandLine || '',
              },
            },
          });
        } catch {}
      }
      if (interactionCase === 'askQuestion') {
        const textAnswer =
          interactionValue?.responses?.[0]?.writeInResponse ||
          (interactionValue?.responses?.[0]?.selectedOptionIds || []).join(', ') ||
          (interactionValue?.responses?.[0]?.skipped ? 'User Skipped' : '');
        if (textAnswer) return await this.sendUserMessage(cascadeId, textAnswer);
      }
      throw err;
    }
  }

  private async assertModelSendable(model?: string): Promise<void> {
    if (!model) return;
    const now = Date.now();
    if (!this.modelCatalogCache || now - this.modelCatalogCache.at > 30000) {
      const catalog = await this.getModels();
      if (catalog?.error) return;
      this.modelCatalogCache = { at: now, models: catalog?.models || [] };
    }
    const entry = this.modelCatalogCache.models.find((m) => m.model === model);
    if (!entry) throw new Error('The selected model is no longer available on this account.');
    if (entry.available === false) {
      throw new Error(`${entry.label ? `"${entry.label}"` : 'The selected model'} is not included in your current plan.`);
    }
  }

  private async fetchRawSlashCommands(
    preferredModel?: string
  ): Promise<Array<{ info: Record<string, any>; title: string; description: string }>> {
    const now = Date.now();
    if (this.rawSlashCommandsCache && now - this.rawSlashCommandsCache.at < 60000) {
      return this.rawSlashCommandsCache.commands;
    }

    let planModel = preferredModel;
    if (!planModel) {
      try {
        const modelsRes = await this.getModels();
        planModel =
          modelsRes.defaultModel?.model ||
          modelsRes.models.find((m) => m.available !== false)?.model ||
          modelsRes.models[0]?.model;
      } catch {}
    }

    const payload: Record<string, any> = planModel
      ? { cascadeConfig: { plannerConfig: { planModel } } }
      : {};
    const res = await this.callRpc('GetSlashCommands', payload, 5000);
    const rawList = Array.isArray(res?.commands) ? res.commands : [];
    const commands = rawList
      .filter((c: any) => c?.info?.name)
      .map((c: any) => ({
        info: c.info as Record<string, any>,
        title: String(c.title || c.info.name),
        description: String(c.description || ''),
      }));
    if (commands.length > 0) {
      this.rawSlashCommandsCache = { at: now, commands };
    }
    return commands;
  }

  private async resolveWorkspaceCandidateFile(
    rawToken: string,
    cascadeId?: string
  ): Promise<{ fullPath: string; isDirectory: boolean } | null> {
    const clean = String(rawToken || '').replace(/^file:\/\/\/?/, '').trim();
    if (!clean || this.isSensitiveFile(clean)) return null;

    const candidateRoots = new Set<string>();
    if (this.workspaceProvider) {
      for (const ws of this.workspaceProvider()) {
        if (!ws.uri) continue;
        let p = decodeURIComponent(ws.uri).replace(/^file:\/\/\/?/, '');
        if (/^\/[a-zA-Z]:/.test(p)) p = p.substring(1);
        if (fs.existsSync(p)) candidateRoots.add(path.resolve(p));
      }
    }
    const resolvedWs = await this.resolveWorkspaceDirSafe(undefined, cascadeId);
    if (fs.existsSync(resolvedWs)) candidateRoots.add(resolvedWs);
    candidateRoots.add(path.resolve(process.cwd()));
    const roots = Array.from(candidateRoots);

    for (const root of roots) {
      const candidate = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(root, clean);
      if (!fs.existsSync(candidate)) continue;
      if (!this.isPathInside(candidate, root) && path.resolve(candidate) !== root) continue;
      if (this.isSensitiveFile(candidate)) return null;
      try {
        const st = fs.statSync(candidate);
        if (st.isFile() || st.isDirectory()) {
          return { fullPath: candidate, isDirectory: st.isDirectory() };
        }
      } catch {}
    }
    return null;
  }

  async buildStructuredMessageItems(rawText: string, model?: string, cascadeId?: string): Promise<any[]> {
    const text = String(rawText || '');
    if (!text) return [];

    const slashMap = new Map<string, Record<string, any>>();
    try {
      const rawCommands = await this.fetchRawSlashCommands(model);
      for (const cmd of rawCommands) {
        const name = String(cmd.info?.name || '').trim().toLowerCase();
        if (name) slashMap.set(name, cmd.info);
      }
    } catch {}

    const items: any[] = [];
    const tokenRegex = /(?:^|\s)(\/[a-zA-Z0-9_-]+(?=\s|$)|@[^\s]+)/g;
    let lastEmitIdx = 0;
    let match: RegExpExecArray | null;

    while ((match = tokenRegex.exec(text)) !== null) {
      const token = match[1];
      const tokenStart = match.index + (match[0].length - token.length);
      const tokenEnd = tokenStart + token.length;

      if (token.startsWith('/')) {
        const cmdInfo = slashMap.get(token.slice(1).toLowerCase());
        if (cmdInfo) {
          const before = text.slice(lastEmitIdx, tokenStart);
          if (before) items.push({ text: before });
          items.push({ item: { slashCommand: { info: cmdInfo } } });
          lastEmitIdx = tokenEnd;
        }
      } else if (token.startsWith('@')) {
        const rawPath = token.slice(1);
        const resolved =
          (await this.resolveWorkspaceCandidateFile(rawPath, cascadeId)) ||
          (await this.resolveWorkspaceCandidateFile(rawPath.replace(/[,.;:!?)]+$/, ''), cascadeId));
        if (resolved) {
          const before = text.slice(lastEmitIdx, tokenStart);
          if (before) items.push({ text: before });
          const uri = pathToFileURL(resolved.fullPath).toString();
          items.push({
            item: resolved.isDirectory
              ? { directory: { absoluteUri: uri } }
              : { file: { absoluteUri: uri } },
          });
          lastEmitIdx = tokenEnd;
        }
      }
    }

    const tail = text.slice(lastEmitIdx);
    if (tail) items.push({ text: tail });
    if (items.length === 0 && text) items.push({ text });
    return items;
  }

  async sendUserMessage(
    cascadeId: string,
    text?: string,
    images?: ImageAttachmentRef[],
    model?: string,
    cascadeConfig?: Record<string, any>,
    audio?: { base64?: string; fileName?: string; mimeType?: string; durationMs?: number },
    mode?: ChatExecutionMode
  ): Promise<any> {
    await this.assertModelSendable(model);
    this.cancelledTimestamps.delete(cascadeId);
    const mappedCascadeId = this.conversationIdMap.get(cascadeId);
    if (mappedCascadeId) this.cancelledTimestamps.delete(mappedCascadeId);

    const rawTrimmed = String(text || '').trim();
    const btwMatch = rawTrimmed.match(/^\/btw(?:\s+([\s\S]*))?$/i);
    if (btwMatch) {
      const sidePrompt = (btwMatch[1] || '').trim();
      if (!sidePrompt) {
        throw new Error('Usage: /btw <question>');
      }

      try {
        const forkRes = await this.callRpc('ForkConversation', { sourceCascadeId: cascadeId }, 10000);
        const forkedId = forkRes?.cascadeId || forkRes?.conversationId || forkRes?.newCascadeId || forkRes?.trajectoryId;
        if (forkedId) {
          const idStr = String(forkedId);
          if (this.hubInfo) {
            this.conversationHubs.set(idStr, this.hubKey(this.hubInfo));
          }
          await this.sendUserMessage(idStr, sidePrompt, images, model);
          return { ...forkRes, cascadeId: idStr, sideQuestionCascadeId: idStr };
        }
      } catch {}

      let wsUri: string | undefined;
      try {
        const all = await this.getAllTrajectories();
        const s =
          all.trajectorySummaries[cascadeId] ||
          Object.values(all.trajectorySummaries).find(
            (x) => x.trajectoryId === cascadeId || x.conversationId === cascadeId
          );
        wsUri = s?.workspaces?.[0]?.workspaceFolderAbsoluteUri;
      } catch {}
      if (!wsUri && this.workspaceProvider) {
        wsUri = this.workspaceProvider()[0]?.uri;
      }
      const startRes = await this.startCascade(wsUri, sidePrompt, images, model);
      const newId = startRes?.cascadeId || startRes?.trajectoryId;
      return { ...startRes, sideQuestionCascadeId: newId };
    }

    this.cascadeStatuses.set(cascadeId, 'CASCADE_RUN_STATUS_RUNNING');

    let messageText = text || '';
    if (mode === 'plan' && messageText.trim().length > 0 && !messageText.trimStart().startsWith('/')) {
      messageText = `/plan ${messageText.trimStart()}`;
    }
    const items: any[] = [];
    const uploadDir = path.join(this.appDataDir, 'temp', 'uploads');

    if (images && images.length > 0) {
      fs.mkdirSync(uploadDir, { recursive: true });
      for (const img of images) {
        if (!img.base64) continue;
        try {
          const safeName = `${Date.now()}_${(img.fileName || 'image.png').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
          const filePath = path.join(uploadDir, safeName);
          fs.writeFileSync(filePath, Buffer.from(img.base64, 'base64'));
          const fileUri = `file:///${filePath.replace(/\\/g, '/')}`;
          messageText += `\n\n![${img.fileName || safeName}](${fileUri})`;
          items.push({ media: { mimeType: img.mimeType || 'image/png', data: img.base64 } });
        } catch {}
      }
    }

    if (audio?.base64) {
      fs.mkdirSync(uploadDir, { recursive: true });
      try {
        const safeName = `${Date.now()}_${(audio.fileName || 'voicenote.m4a').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        const filePath = path.join(uploadDir, safeName);
        fs.writeFileSync(filePath, Buffer.from(audio.base64, 'base64'));
        const fileUri = `file:///${filePath.replace(/\\/g, '/')}`;
        const durSec = audio.durationMs ? Math.round(audio.durationMs / 1000) : null;
        const audioTag = `[Voice Note${durSec ? ` (${durSec}s)` : ''}](${fileUri})`;
        messageText = messageText.trim() ? `${audioTag}\n\n${messageText.trim()}` : audioTag;
        items.push({ media: { mimeType: audio.mimeType || 'audio/m4a', data: audio.base64 } });
      } catch {}
    }

    const structuredTextItems = await this.buildStructuredMessageItems(messageText, model, cascadeId);
    items.unshift(...structuredTextItems);
    const rpcPayload: Record<string, any> = { cascadeId, items };

    let effectiveConfig = cascadeConfig;
    if (model) {
      effectiveConfig = {
        ...(cascadeConfig || {}),
        plannerConfig: { ...((cascadeConfig && cascadeConfig.plannerConfig) || {}), planModel: model },
      };
    }
    if (effectiveConfig) rpcPayload.cascadeConfig = effectiveConfig;
    return this.callRpc('SendUserCascadeMessage', rpcPayload);
  }

  async getModels(): Promise<ModelsResult> {
    try {
      const res = await this.callRpc('GetUserStatus', {}, 6000);
      const status = res?.userStatus || res;
      const configs = (status?.cascadeModelConfigData?.clientModelConfigs || []) as any[];
      const models = configs
        .filter((c) => c?.modelOrAlias?.model)
        .map((c) => {
          if (c.modelOrAlias.model && c.label) this.modelLabelCache.set(c.modelOrAlias.model, c.label);
          return {
            label: c.label,
            model: c.modelOrAlias.model,
            modelId: c.modelId,
            supportsImages: Boolean(c.supportsImages),
            remainingFraction: c.quotaInfo?.remainingFraction,
            available: typeof c.quotaInfo?.remainingFraction === 'number',
            isDefault: Boolean(c.isDefault),
          };
        });
      const defaultEnum = status?.cascadeModelConfigData?.defaultOverrideModelConfig?.modelOrAlias?.model;
      const defaultEntry = defaultEnum ? models.find((m) => m.model === defaultEnum) : undefined;
      return {
        models,
        defaultModel: defaultEntry || (defaultEnum ? { model: defaultEnum } : null),
      };
    } catch (e: any) {
      return { models: [], defaultModel: null, error: e?.message || String(e) };
    }
  }

  async getImage(filePath: string): Promise<{ mimeType?: string; base64?: string; error?: string }> {
    try {
      let p = String(filePath || '').replace(/^file:\/\/\//, '');
      p = path.normalize(p);
      const root = path.normalize(this.appDataDir);
      if (!p.toLowerCase().startsWith(root.toLowerCase() + path.sep)) return { error: 'Path not allowed' };

      const ext = path.extname(p).toLowerCase();
      const mimes: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.m4a': 'audio/m4a',
        '.mp3': 'audio/mp3',
        '.wav': 'audio/wav',
        '.aac': 'audio/aac',
        '.ogg': 'audio/ogg',
      };
      if (!mimes[ext] || !fs.existsSync(p) || !this.isPathInside(p, root)) return { error: 'Path not allowed' };
      const stat = await fs.promises.stat(p);
      const cached = this.imageThumbCache.get(p);
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        return { mimeType: cached.mimeType, base64: cached.base64 };
      }

      let buf: Buffer = await fs.promises.readFile(p);
      let mimeType = mimes[ext];
      const LIMIT = 450 * 1024;
      if (buf.length > LIMIT && mimeType.startsWith('image/')) {
        const out = path.join(os.tmpdir(), `agy_thumb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`);
        try {
          if (process.platform === 'win32') {
            const ps = `Add-Type -AssemblyName System.Drawing; $i=[System.Drawing.Image]::FromFile('${p.replace(/'/g, "''")}'); $s=[Math]::Min(1.0,1024/[Math]::Max($i.Width,$i.Height)); $w=[int]($i.Width*$s); $h=[int]($i.Height*$s); $b=New-Object System.Drawing.Bitmap $w,$h; $g=[System.Drawing.Graphics]::FromImage($b); $g.InterpolationMode='HighQualityBicubic'; $g.DrawImage($i,0,0,$w,$h); $b.Save('${out.replace(/'/g, "''")}',[System.Drawing.Imaging.ImageFormat]::Jpeg); $g.Dispose(); $b.Dispose(); $i.Dispose()`;
            await this.execFileAsync('powershell', ['-NoProfile', '-Command', ps], 15000);
          } else if (process.platform === 'darwin') {
            await this.execFileAsync('sips', ['-Z', '1024', '-s', 'format', 'jpeg', p, '--out', out], 15000);
          } else {
            await this.execFileAsync('convert', [p, '-resize', '1024x1024>', out], 15000);
          }
          buf = await fs.promises.readFile(out);
          mimeType = 'image/jpeg';
          await fs.promises.unlink(out).catch(() => {});
        } catch {
          return { error: 'Image too large to preview' };
        }
        if (buf.length > 700 * 1024) return { error: 'Image too large to preview' };
      }
      const base64 = buf.toString('base64');
      if (this.imageThumbCache.size >= 50) {
        const oldest = this.imageThumbCache.keys().next().value;
        if (oldest) this.imageThumbCache.delete(oldest);
      }
      this.imageThumbCache.set(p, { mtimeMs: stat.mtimeMs, mimeType, base64 });
      return { mimeType, base64 };
    } catch (e: any) {
      return { error: e?.message || String(e) };
    }
  }

  async startCascade(
    workspaceFolderUri?: string,
    prompt?: string,
    images?: ImageAttachmentRef[],
    model?: string,
    mode?: ChatExecutionMode,
    parentConversationId?: string
  ): Promise<any> {
    await this.assertModelSendable(model);
    const defaultWorkspace = workspaceFolderUri || `file:///${process.cwd().replace(/\\/g, '/')}`;
    const clientCascadeId = crypto.randomUUID();
    const payload: Record<string, any> = {
      cascadeId: clientCascadeId,
      source: 1,
      workspaceUris: [defaultWorkspace],
    };
    if (model) payload.requestedModel = model;
    if (parentConversationId) payload.parentConversationId = parentConversationId;
    const startRes = await this.callRpc('StartCascade', payload);
    const newCascadeId = startRes?.cascadeId || startRes?.trajectoryId || clientCascadeId;
    if (newCascadeId && this.hubInfo) {
      const key = this.hubKey(this.hubInfo);
      this.conversationHubs.set(String(newCascadeId), key);
      if (startRes?.trajectoryId) this.conversationHubs.set(String(startRes.trajectoryId), key);
    }
    if (newCascadeId && ((prompt && prompt.trim().length > 0) || (images && images.length > 0))) {
      await this.sendUserMessage(
        newCascadeId,
        prompt || '',
        images,
        model,
        {
          plannerConfig: {
            planModel: model || 1007,
            plannerTypeConfig: { conversational: { plannerMode: 1, agenticMode: true } },
          },
        },
        undefined,
        mode
      );
    }
    return startRes;
  }

  async getUserQuota(): Promise<UserQuotaResult> {
    try {
      const quota = await this.callRpc('RetrieveUserQuotaSummary', {});
      const userStatus = await this.callRpc('GetUserStatus', {});
      return {
        groups: quota?.response?.groups || quota?.groups || [],
        description: quota?.response?.description || '',
        userStatus: userStatus?.userStatus || userStatus,
      };
    } catch (e: any) {
      return { groups: [], error: e.message || String(e) };
    }
  }

  // --- v0.3.0 Conversation Management & Search ---

  async updateConversation(conversationId: string, annotations: ConversationAnnotationsPatch): Promise<any> {
    const cid = String(conversationId || '').trim();
    if (!cid) throw new Error('conversationId is required');
    const clean: ConversationAnnotationsPatch = {};
    if (annotations.title !== undefined) clean.title = String(annotations.title).trim().slice(0, 200);
    if (annotations.pinned !== undefined) clean.pinned = Boolean(annotations.pinned);
    if (annotations.starred !== undefined) clean.starred = Boolean(annotations.starred);
    if (annotations.archived !== undefined) clean.archived = Boolean(annotations.archived);
    if (Array.isArray(annotations.tags)) clean.tags = annotations.tags.map((t) => String(t).slice(0, 40)).slice(0, 12);
    if (annotations.conversationGroupId !== undefined) clean.conversationGroupId = String(annotations.conversationGroupId);
    return this.callConversationRpc('UpdateConversation', { conversationId: cid, annotations: clean }, 8000);
  }

  async deleteConversation(conversationId: string): Promise<{ success: boolean }> {
    const cid = String(conversationId || '').trim();
    if (!cid) throw new Error('conversationId is required');
    try {
      await this.callConversationRpc('DeleteConversation', { conversationId: cid }, 8000);
      return { success: true };
    } catch {
      await this.callRpc('DeleteCascadeTrajectory', { cascadeId: cid }, 8000);
      return { success: true };
    }
  }

  async searchConversations(query: string, pageSize = 20): Promise<ConversationSearchResult[]> {
    const q = String(query || '').trim();
    if (!q) return [];
    const res = await this.callRpc(
      'SearchConversations',
      { query: q, pageSize: Math.max(1, Math.min(50, Number(pageSize) || 20)) },
      6000
    );
    const results = Array.isArray(res?.results) ? res.results : [];
    return results.map((r: any) => ({
      cascadeId: String(r.cascadeId || r.conversationId || ''),
      title: String(r.title || `Session ${String(r.cascadeId || '').slice(0, 8)}`),
      workspaceName: r.workspaceName ? String(r.workspaceName) : undefined,
      snippet: String(r.snippet || ''),
      lastModifiedTime: r.lastModifiedTime ? String(r.lastModifiedTime) : undefined,
      snippetMatchRanges: Array.isArray(r.snippetMatchRanges) ? r.snippetMatchRanges : undefined,
    }));
  }

  // --- v0.3.0 Slash Commands, Skills, Workflows & Workspace Files ---

  async getSlashCatalog(): Promise<SlashCatalogResult> {
    const now = Date.now();
    if (this.slashCatalogCache && now - this.slashCatalogCache.at < 30000) {
      return this.slashCatalogCache.result;
    }

    const items: SlashCatalogItem[] = [
      { name: 'btw', description: 'Ask a quick side question in a linked child chat', kind: 'builtin' },
    ];
    const seen = new Set<string>(['btw']);

    try {
      const rawCommands = await this.fetchRawSlashCommands();
      for (const cmd of rawCommands) {
        const name = String(cmd.info?.name || '').trim();
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        const t = String(cmd.info?.type || '');
        const kind: SlashCatalogItem['kind'] =
          t === 'SLASH_COMMAND_TYPE_SKILL'
            ? 'skill'
            : t.includes('WORKFLOW')
              ? 'workflow'
              : 'builtin';
        items.push({
          name,
          description: String(cmd.description || '').slice(0, 180),
          kind,
          path: cmd.info?.definitionPath ? String(cmd.info.definitionPath) : undefined,
        });
      }
      if (items.length > 1) {
        const result = { items };
        this.slashCatalogCache = { at: now, result };
        return result;
      }
    } catch {}

    const builtins: SlashCatalogItem[] = [
      { name: 'plan', description: 'Enter careful step-by-step planning mode', kind: 'builtin' },
      { name: 'compact', description: 'Compact and summarize conversation context', kind: 'builtin' },
      { name: 'goal', description: 'Run autonomous loop until goal is achieved', kind: 'builtin' },
      { name: 'grill-me', description: 'Interview interactively to resolve design decisions', kind: 'builtin' },
      { name: 'learn', description: 'Persist conventions or fixes as skills/rules', kind: 'builtin' },
      { name: 'boost', description: 'Deep thinking and rigorous verification mode', kind: 'builtin' },
      { name: 'teamwork', description: 'Coordinate multiple subagents on complex work', kind: 'builtin' },
      { name: 'schedule', description: 'Create recurring or one-shot scheduled task', kind: 'builtin' },
      { name: 'browser', description: 'Interact with or inspect live web pages', kind: 'builtin' },
      { name: 'plugin', description: 'Manage installed Antigravity plugins', kind: 'builtin' },
      { name: 'automation', description: 'Design or troubleshoot background automations', kind: 'builtin' },
    ];
    for (const b of builtins) {
      if (!seen.has(b.name)) {
        seen.add(b.name);
        items.push(b);
      }
    }

    const [skillsRes, workflowsRes] = await Promise.allSettled([
      this.callRpc('GetAllSkills', {}, 4000),
      this.callRpc('GetAllWorkflows', {}, 4000),
    ]);

    if (skillsRes.status === 'fulfilled') {
      const rawSkills = Array.isArray(skillsRes.value?.skills) ? skillsRes.value.skills : [];
      for (const s of rawSkills) {
        const name = String(s?.name || '').trim();
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        items.push({
          name,
          description: String(s?.description || 'Skill').slice(0, 180),
          kind: 'skill',
          path: s?.path ? String(s.path) : undefined,
        });
      }
    }
    if (workflowsRes.status === 'fulfilled') {
      const rawWf = Array.isArray(workflowsRes.value?.workflows) ? workflowsRes.value.workflows : [];
      for (const w of rawWf) {
        const name = String(w?.name || '').trim();
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        items.push({
          name,
          description: String(w?.description || 'Workflow').slice(0, 180),
          kind: 'workflow',
          path: w?.path ? String(w.path) : undefined,
        });
      }
    }

    const result = { items };
    this.slashCatalogCache = { at: now, result };
    return result;
  }

  private isSensitiveFile(filePath: string): boolean {
    const base = path.basename(filePath);
    return (
      /^(\.env($|\.)|id_rsa|id_ed25519|id_ecdsa|credentials\.json|secrets\.|\.npmrc$|\.netrc$)/i.test(base) ||
      /\.(pem|key|p12|pfx|jks)$/i.test(base)
    );
  }

  async searchWorkspaceFiles(query = '', workspacePath?: string, limit = 40): Promise<WorkspaceFileItem[]> {
    const capped = Math.max(1, Math.min(100, Number(limit) || 40));
    if (this.workspaceFileFinder) {
      try {
        const found = await this.workspaceFileFinder(String(query || ''), capped);
        if (found.length > 0 || !workspacePath) return found;
      } catch {}
    }

    const root = await this.resolveWorkspaceDirSafe(workspacePath);
    const ignoreDirs = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'out', '__pycache__', '.venv']);
    const q = String(query || '').trim().toLowerCase();
    const collected: WorkspaceFileItem[] = [];

    const walk = (dir: string, depth: number) => {
      if (depth > 6 || collected.length >= 1500) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (collected.length >= 1500) break;
        if (ent.isDirectory()) {
          if (!ignoreDirs.has(ent.name)) walk(path.join(dir, ent.name), depth + 1);
        } else if (ent.isFile()) {
          const fullPath = path.join(dir, ent.name);
          if (this.isSensitiveFile(fullPath)) continue;
          const rel = path.relative(root, fullPath).replace(/\\/g, '/');
          if (!q || rel.toLowerCase().includes(q)) {
            collected.push({ relativePath: rel, fullPath, workspaceName: path.basename(root) });
          }
        }
      }
    };
    walk(root, 0);
    return collected.slice(0, capped);
  }

  async readWorkspaceFile(filePath: string, workspacePath?: string): Promise<FilePreviewResult> {
    const raw = String(filePath || '').replace(/^file:\/\/\/?/, '').trim();
    const emptyErr = (error: string): FilePreviewResult => ({
      path: raw,
      relativePath: raw,
      content: '',
      language: 'text',
      truncated: false,
      sizeBytes: 0,
      error,
    });
    if (!raw) return emptyErr('File path is required');
    if (this.isSensitiveFile(raw)) return emptyErr('Sensitive file access blocked');

    const roots = await this.getAllowedWorkspaceRoots();
    if (roots.length === 0) return emptyErr('No authorized IDE workspace available');

    let resolvedWs = roots[0];
    if (workspacePath && workspacePath.trim().length > 0) {
      try {
        resolvedWs = await this.resolveWorkspaceDirSafe(workspacePath);
      } catch {
        return emptyErr('Path outside workspace is not allowed');
      }
    }

    let targetPath = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(resolvedWs, raw);
    if (!fs.existsSync(targetPath)) {
      for (const r of roots) {
        const alt = path.resolve(r, raw);
        if (fs.existsSync(alt)) {
          targetPath = alt;
          break;
        }
      }
    }

    if (!fs.existsSync(targetPath)) return emptyErr('File not found');
    const matchedRoot = roots.find((r) => this.isPathInside(targetPath, r));
    if (!matchedRoot) return emptyErr('Path outside workspace is not allowed');
    if (this.isSensitiveFile(targetPath)) return emptyErr('Sensitive file access blocked');

    const stat = await fs.promises.stat(targetPath);
    if (!stat.isFile()) return emptyErr('Not a regular file');

    const MAX_BYTES = 256 * 1024;
    const readBytes = Math.min(stat.size, MAX_BYTES);
    const buf = Buffer.alloc(readBytes);
    const fd = await fs.promises.open(targetPath, 'r');
    try {
      await fd.read(buf, 0, readBytes, 0);
    } finally {
      await fd.close();
    }

    // Reject binary files if null byte present in first 8KB
    const checkLen = Math.min(buf.length, 8192);
    for (let i = 0; i < checkLen; i++) {
      if (buf[i] === 0) return emptyErr('Binary file preview is not supported');
    }

    const ext = path.extname(targetPath).toLowerCase().replace(/^\./, '');
    const langMap: Record<string, string> = {
      ts: 'typescript',
      tsx: 'tsx',
      js: 'javascript',
      jsx: 'jsx',
      go: 'go',
      py: 'python',
      json: 'json',
      md: 'markdown',
      css: 'css',
      html: 'html',
      yml: 'yaml',
      yaml: 'yaml',
      sh: 'bash',
      ps1: 'powershell',
      sql: 'sql',
    };

    return {
      path: targetPath,
      relativePath: path.relative(matchedRoot, targetPath).replace(/\\/g, '/'),
      content: buf.toString('utf8'),
      language: langMap[ext] || ext || 'text',
      truncated: stat.size > MAX_BYTES,
      sizeBytes: stat.size,
    };
  }

  // --- v0.3.0 Revert Step & Interactive Terminal Input ---

  async revertToStep(cascadeId: string, stepIndex: number): Promise<any> {
    const cid = String(cascadeId || '').trim();
    if (!cid) throw new Error('cascadeId is required');
    const idx = Number(stepIndex);
    if (!Number.isInteger(idx) || idx < 0) throw new Error('Valid stepIndex is required');
    return this.callRpc('RevertToCascadeStep', { cascadeId: cid, stepIndex: idx }, 10000);
  }

  async sendTerminalInput(terminalId: string, input: string): Promise<any> {
    const tid = String(terminalId || '').trim();
    if (!tid) throw new Error('terminalId is required');
    const encoded = Buffer.from(String(input ?? ''), 'utf8').toString('base64');
    return this.callRpc('SendTerminalInput', { terminalId: tid, input: encoded }, 5000);
  }

  // --- v0.3.0 Git Actions & AI Commit Message ---

  private assertRelativeRepoPaths(cwd: string, files: string[]): string[] {
    const safe: string[] = [];
    for (const raw of files) {
      const f = String(raw || '').trim();
      if (!f || path.isAbsolute(f) || f.includes('\0') || f.startsWith('-')) {
        throw new Error(`Invalid file path: ${f}`);
      }
      const norm = f.replace(/\\/g, '/');
      if (norm === '..' || norm.startsWith('../') || norm.includes('/../')) {
        throw new Error(`Path traversal rejected: ${f}`);
      }
      const full = path.resolve(cwd, f);
      const normFn = (v: string) => (process.platform === 'win32' ? v.toLowerCase() : v);
      if (!normFn(full).startsWith(normFn(cwd) + path.sep)) {
        throw new Error(`Path outside repository: ${f}`);
      }
      safe.push(f);
    }
    return safe;
  }

  async gitStage(workspacePath?: string, cascadeId?: string, files?: string[]): Promise<GitActionResult> {
    const cwd = await this.resolveWorkspaceDirSafe(workspacePath, cascadeId);
    const args =
      Array.isArray(files) && files.length > 0
        ? ['add', '--', ...this.assertRelativeRepoPaths(cwd, files)]
        : ['add', '-A'];
    await this.execGitStrict(args, cwd);
    return { ok: true };
  }

  async gitUnstage(workspacePath?: string, cascadeId?: string, files?: string[]): Promise<GitActionResult> {
    const cwd = await this.resolveWorkspaceDirSafe(workspacePath, cascadeId);
    const args =
      Array.isArray(files) && files.length > 0
        ? ['reset', 'HEAD', '--', ...this.assertRelativeRepoPaths(cwd, files)]
        : ['reset', 'HEAD'];
    await this.execGitStrict(args, cwd);
    return { ok: true };
  }

  async gitDiscard(workspacePath?: string, cascadeId?: string, file?: string, untracked = false): Promise<GitActionResult> {
    const cwd = await this.resolveWorkspaceDirSafe(workspacePath, cascadeId);
    const [safeFile] = this.assertRelativeRepoPaths(cwd, [String(file || '')]);
    if (untracked) {
      const full = path.resolve(cwd, safeFile);
      if (!this.isPathInside(full, cwd)) throw new Error('Path outside repository');
      await fs.promises.unlink(full);
    } else {
      await this.execGitStrict(['checkout', '--', safeFile], cwd);
    }
    return { ok: true };
  }

  async gitCommit(workspacePath?: string, cascadeId?: string, message?: string): Promise<GitActionResult> {
    const cwd = await this.resolveWorkspaceDirSafe(workspacePath, cascadeId);
    const msg = String(message || '').trim();
    if (!msg) throw new Error('Commit message is required');
    const { stdout } = await this.execGitStrict(['commit', '-m', msg], cwd, 15000);
    return { ok: true, message: stdout.trim() };
  }

  async gitListBranches(workspacePath?: string, cascadeId?: string): Promise<GitBranchesResult> {
    const cwd = await this.resolveWorkspaceDirSafe(workspacePath, cascadeId);
    const { stdout } = await this.execGitStrict(['branch', '--format=%(HEAD)|%(refname:short)'], cwd);
    let current = '';
    const branches: string[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [head, name] = line.split('|');
      if (!name) continue;
      branches.push(name.trim());
      if (head.trim() === '*') current = name.trim();
    }
    return { current, branches };
  }

  async gitCheckout(workspacePath?: string, cascadeId?: string, branch?: string): Promise<GitActionResult> {
    const cwd = await this.resolveWorkspaceDirSafe(workspacePath, cascadeId);
    const b = String(branch || '').trim();
    if (!b || b.startsWith('-') || !/^[A-Za-z0-9._\/-]+$/.test(b)) {
      throw new Error('Invalid branch name');
    }
    await this.execGitStrict(['checkout', b], cwd, 15000);
    return { ok: true, branch: b };
  }

  async generateCommitMessage(workspacePath?: string, cascadeId?: string): Promise<{ message: string }> {
    const cwd = await this.resolveWorkspaceDirSafe(workspacePath, cascadeId);
    const wsUri = `file:///${cwd.replace(/\\/g, '/')}`;
    try {
      const res = await this.callRpc('GenerateCommitMessage', { workspaceUri: wsUri }, 12000);
      const summary = String(res?.commitMessage?.commitMessageSummary || '').trim();
      if (summary && !/no changes provided|empty file list/i.test(summary)) {
        return { message: summary };
      }
    } catch {}

    // Fallback: concise conventional commit summary from staged/working file names
    const staged = await this.execGit(['diff', '--cached', '--name-status'], cwd, 5000, 1024 * 1024);
    const rawList = staged.trim()
      ? staged
      : await this.execGit(['status', '--porcelain=v1'], cwd, 5000, 1024 * 1024);
    const changedFiles = rawList
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/).pop() || '')
      .filter(Boolean)
      .slice(0, 4)
      .map((f) => path.basename(f));
    if (changedFiles.length === 0) return { message: 'chore: update workspace files' };
    return { message: `chore: update ${changedFiles.join(', ')}` };
  }

  // --- v0.3.0 Ecosystem Panel (MCP, Skills, Workflows, Rules, Plugins) ---

  async getEcosystemState(): Promise<EcosystemStateResult> {
    const [mcpRes, skillsRes, wfRes, rulesRes, pluginsRes] = await Promise.allSettled([
      this.callRpc('GetMcpServerStates', {}, 4000),
      this.callRpc('GetAllSkills', {}, 4000),
      this.callRpc('GetAllWorkflows', {}, 4000),
      this.callRpc('GetAllRules', {}, 4000),
      this.callRpc('GetAllPlugins', {}, 4000),
    ]);

    const mcpMap = new Map<string, McpServerState>();
    if (mcpRes.status === 'fulfilled') {
      const rawList =
        (Array.isArray(mcpRes.value?.states) && mcpRes.value.states) ||
        (Array.isArray(mcpRes.value?.mcpServerStates) && mcpRes.value.mcpServerStates) ||
        (Array.isArray(mcpRes.value?.servers) && mcpRes.value.servers) ||
        [];
      for (const s of rawList) {
        const name = String(s?.serverName || s?.name || s?.id || '').trim();
        if (!name) continue;
        mcpMap.set(name, {
          name,
          status: String(s?.status || (s?.disabled ? 'disabled' : 'connected')),
          enabled: s?.enabled !== undefined ? Boolean(s.enabled) : !Boolean(s?.disabled),
          toolCount: typeof s?.toolCount === 'number' ? s.toolCount : Array.isArray(s?.tools) ? s.tools.length : undefined,
          error: s?.error ? String(s.error) : undefined,
        });
      }
    }

    // Fallback / enrichment from mcp_config.json so configured servers are always shown
    try {
      const mcpCfgPath = path.join(this.appDataDir, 'mcp_config.json');
      if (fs.existsSync(mcpCfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8'));
        const servers = cfg?.mcpServers && typeof cfg.mcpServers === 'object' ? cfg.mcpServers : {};
        for (const [name, entry] of Object.entries<any>(servers)) {
          if (!mcpMap.has(name)) {
            const disabled = Boolean(entry?.disabled);
            mcpMap.set(name, {
              name,
              status: disabled ? 'disabled' : 'configured',
              enabled: !disabled,
            });
          }
        }
      }
    } catch {}

    const skills: SlashCatalogItem[] =
      skillsRes.status === 'fulfilled' && Array.isArray(skillsRes.value?.skills)
        ? skillsRes.value.skills
            .filter((s: any) => s?.name)
            .map((s: any) => ({
              name: String(s.name),
              description: String(s.description || ''),
              kind: 'skill' as const,
              path: s.path ? String(s.path) : undefined,
            }))
        : [];

    const workflows: SlashCatalogItem[] =
      wfRes.status === 'fulfilled' && Array.isArray(wfRes.value?.workflows)
        ? wfRes.value.workflows
            .filter((w: any) => w?.name)
            .map((w: any) => ({
              name: String(w.name),
              description: String(w.description || ''),
              kind: 'workflow' as const,
              path: w.path ? String(w.path) : undefined,
            }))
        : [];

    const rules: RuleItem[] =
      rulesRes.status === 'fulfilled' && Array.isArray(rulesRes.value?.rules)
        ? rulesRes.value.rules
            .filter((r: any) => r?.name || r?.path)
            .map((r: any) => ({
              name: String(r.name || path.basename(String(r.path || 'rule'))),
              path: r.path ? String(r.path) : undefined,
              description: r.description ? String(r.description) : undefined,
              scope: r.isGlobal ? 'global' : 'workspace',
              enabled: r.enabled !== undefined ? Boolean(r.enabled) : true,
            }))
        : [];

    const plugins: PluginItem[] =
      pluginsRes.status === 'fulfilled' && Array.isArray(pluginsRes.value?.plugins)
        ? pluginsRes.value.plugins
            .filter((p: any) => p?.name)
            .map((p: any) => ({
              name: String(p.name),
              path: p.path ? String(p.path) : undefined,
              isGlobal: Boolean(p.isGlobal),
              description: p.description ? String(p.description) : undefined,
              enabled: p.enabled !== undefined ? Boolean(p.enabled) : true,
            }))
        : [];

    return {
      mcpServers: Array.from(mcpMap.values()),
      skills,
      workflows,
      rules,
      plugins,
    };
  }

  async toggleMcpServer(serverName: string, enabled: boolean): Promise<{ ok: boolean }> {
    const name = String(serverName || '').trim();
    if (!name) throw new Error('serverName is required');
    await this.callRpc('ToggleMcpServer', { serverName: name, enabled: Boolean(enabled) }, 8000);
    return { ok: true };
  }

  async refreshMcpServers(): Promise<{ ok: boolean }> {
    await this.callRpc('RefreshMcpServers', {}, 12000);
    return { ok: true };
  }
}
