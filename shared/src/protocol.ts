export type BridgeStatus =
  | 'disconnected'
  | 'connecting'
  | 'online'
  | 'paired'
  | 'sleeping';

export type PushPrivacyMode = 'private' | 'detailed';

export type EcdhPublicJwk = Record<string, unknown>;

export interface EncryptedEnvelope {
  type: 'e2ee';
  v: 1;
  iv: string;
  ct: string;
  sid?: string;
}

export interface NotifyPayload {
  type: 'notify';
  roomCode: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

export type RelayControlMessage =
  | { type: 'ping' }
  | { type: 'pong' }
  | { type: 'system_status'; desktopConnected: boolean; mobileClientsCount: number }
  | { type: 'peer_joined'; role: 'desktop' | 'mobile'; cid?: string }
  | { type: 'peer_left'; role: 'desktop' | 'mobile'; cid?: string }
  | { type: 'e2ee_hello'; sid: string; pub: EcdhPublicJwk }
  | { type: 'e2ee_welcome'; sid: string; pub: EcdhPublicJwk }
  | { type: 'e2ee_rekey'; sid: string }
  | NotifyPayload
  | { type: 'error'; code: string; message: string };

export interface ConnectedMobileClient {
  cid: string;
  label: string;
  isPwa?: boolean;
  connectedAt: string;
  online?: boolean;
}

export interface ClientHelloMessage {
  type: 'client_hello';
  cid: string;
  label: string;
  isPwa?: boolean;
}

export interface BatteryInfo {
  percent: number;
  isCharging: boolean;
}

export interface DeviceInfo {
  desktopName: string;
  platform: string;
  battery: BatteryInfo | null;
}

export interface RpcRequestMessage {
  type: 'rpc_request';
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcResponseMessage {
  type: 'rpc_response';
  id: string;
  result?: unknown;
  error?: {
    code: string;
    message: string;
  };
}

export interface BridgeEventMessage {
  type: 'event';
  event: string;
  data: Record<string, unknown>;
}

export interface DeviceInfoMessage extends DeviceInfo {
  type: 'device_info';
}

export interface ProvisionKeyMessage {
  type: 'provision_key';
  cid: string;
  deviceKey: string;
}

export type InnerMessage =
  | RpcRequestMessage
  | RpcResponseMessage
  | BridgeEventMessage
  | DeviceInfoMessage
  | ClientHelloMessage
  | ProvisionKeyMessage;

export interface TrajectoryWorkspace {
  workspaceFolderAbsoluteUri?: string;
  repository?: string;
}

export interface TrajectorySummary {
  trajectoryId: string;
  conversationId: string;
  summary: string;
  status: string;
  stepCount: number;
  createdTime?: string;
  lastModifiedTime?: string;
  currentStep?: string;
  lastUserMessage?: string;
  lastAssistantMessage?: string;
  isLastStepUser?: boolean;
  isWaitingInput?: boolean;
  isWaitingApproval?: boolean;
  isCompacting?: boolean;
  workspaces?: TrajectoryWorkspace[];
  annotations?: {
    title?: string;
    pinned?: boolean;
    starred?: boolean;
    archived?: boolean;
    tags?: string[];
    conversationGroupId?: string;
  };
  pinned?: boolean;
  starred?: boolean;
  archived?: boolean;
  tags?: string[];
  conversationGroupId?: string;
  parentConversationId?: string;
  nestingDepth?: number;
  trajectoryMetadata?: { rootConversationId?: string; parentConversationId?: string };
}

export interface ImageAttachmentRef {
  path?: string;
  mimeType?: string;
  base64?: string;
  fileName?: string;
}

export interface ToolCallEntry {
  name?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  argumentsJson?: string;
}

export interface AskQuestionOption {
  id?: string;
  text?: string;
  label?: string;
  description?: string;
}

export interface AskQuestionItem {
  id?: string;
  question: string;
  isMultiSelect?: boolean;
  is_multi_select?: boolean;
  options?: AskQuestionOption[];
}

export interface StepErrorInfo {
  shortError: string;
  userMessage?: string;
  errorId?: string;
  isQuota?: boolean;
}

export interface TrajectoryStep {
  stepIndex?: number;
  type: string;
  status: string;
  isWaitingApproval?: boolean;
  errorInfo?: StepErrorInfo;
  requestedInteraction?: Record<string, unknown> & {
    askQuestion?: { questions?: AskQuestionItem[] };
    runCommand?: { proposedCommandLine?: string; commandLine?: string };
    artifactReview?: Record<string, unknown>;
    planApproval?: Record<string, unknown>;
  };
  sourceTrajectoryStepInfo?: {
    stepIndex?: number;
    trajectoryId?: string;
    cascadeId?: string;
  };
  userInput?: {
    userResponse?: string;
    text?: string;
    images?: ImageAttachmentRef[];
  };
  plannerResponse?: {
    content?: string;
    thinking?: string;
    toolCalls?: ToolCallEntry[];
    toolCall?: ToolCallEntry;
    toolResult?: string;
  };
  toolCalls?: ToolCallEntry[];
  toolResult?: unknown;
  runCommand?: {
    commandLine?: string;
    proposedCommandLine?: string;
    cwd?: string;
    terminalId?: string;
    commandId?: string;
    combinedOutput?: { full?: string };
  };
  viewFile?: { path?: string; content?: string };
  editFile?: { path?: string };
  stepTitle?: string;
  stepTitlePrefix?: string;
  metadata?: {
    createdAt?: string;
    sourceTrajectoryStepInfo?: {
      stepIndex?: number;
      trajectoryId?: string;
      cascadeId?: string;
    };
    toolCall?: ToolCallEntry;
    permissionSpec?: Record<string, unknown>;
  };
}

export interface TrajectoryDetail {
  trajectory: {
    cascadeId: string;
    trajectoryId?: string;
    status?: string;
    model?: { model: string; label?: string };
    contextWindowUsage?: { usedTokens: number };
    steps: TrajectoryStep[];
  };
}

export interface ModelInfo {
  label: string;
  model: string;
  modelId?: string;
  supportsImages?: boolean;
  remainingFraction?: number;
  available: boolean;
  isDefault?: boolean;
}

export interface ModelsResult {
  models: ModelInfo[];
  defaultModel: { model: string; label?: string } | null;
  error?: string;
}

export interface QuotaBucket {
  displayName?: string;
  window?: string;
  remainingFraction?: number;
  resetTime?: string;
}

export interface QuotaGroup {
  displayName?: string;
  buckets?: QuotaBucket[];
}

export interface UserQuotaResult {
  groups: QuotaGroup[];
  description?: string;
  userStatus?: Record<string, unknown>;
  error?: string;
}

export interface DiffFileItem {
  path: string;
  status: string;
  rawStatus: string;
  staged: boolean;
  additions: number;
  deletions: number;
}

export interface DiffResult {
  branch: string;
  files: string[];
  fileItems: DiffFileItem[];
  diffText: string;
  statusText: string;
}

export interface ArtifactItem {
  name: string;
  title: string;
  content: string;
  mtime: string;
  kind?: 'markdown' | 'html' | 'image' | 'browser_recording';
  mimeType?: string;
  requestFeedback?: boolean;
  path?: string;
  frames?: string[];
}

export type ChatExecutionMode = 'plan' | 'fast';

export interface ConversationAnnotationsPatch {
  title?: string;
  pinned?: boolean;
  starred?: boolean;
  archived?: boolean;
  tags?: string[];
  conversationGroupId?: string;
}

export interface ConversationSearchResult {
  cascadeId: string;
  title: string;
  workspaceName?: string;
  snippet: string;
  lastModifiedTime?: string;
  snippetMatchRanges?: Array<{ start?: number; end?: number }>;
}

export interface SlashCatalogItem {
  name: string;
  description: string;
  kind: 'builtin' | 'skill' | 'workflow';
  path?: string;
}

export interface SlashCatalogResult {
  items: SlashCatalogItem[];
}

export interface RuleItem {
  name: string;
  path?: string;
  description?: string;
  scope?: 'global' | 'workspace';
  enabled?: boolean;
}

export interface PluginItem {
  name: string;
  path?: string;
  isGlobal?: boolean;
  description?: string;
  enabled?: boolean;
}

export interface McpServerState {
  name: string;
  status: string;
  enabled: boolean;
  toolCount?: number;
  error?: string;
}

export interface EcosystemStateResult {
  mcpServers: McpServerState[];
  skills: SlashCatalogItem[];
  workflows: SlashCatalogItem[];
  rules: RuleItem[];
  plugins: PluginItem[];
}

export interface WorkspaceFileItem {
  relativePath: string;
  fullPath: string;
  workspaceName?: string;
}

export interface FilePreviewResult {
  path: string;
  relativePath: string;
  content: string;
  language: string;
  truncated: boolean;
  sizeBytes: number;
  error?: string;
}

export interface GitActionResult {
  ok: boolean;
  message?: string;
  branch?: string;
  error?: string;
}

export interface GitBranchesResult {
  current: string;
  branches: string[];
}

export interface WorkspaceOption {
  name: string;
  uri: string;
}

export interface HubDiagnostics {
  appDataDir: string;
  activeHubPort: number | null;
  activeLanguageServerVersion: string | null;
  totalHubFiles: number;
  liveHubCount: number;
  liveHubPorts: number[];
  hubReachable: boolean;
  compatible: boolean | null;
  missingRequiredMethods: string[];
  unsupportedMethods: string[];
  capabilities: {
    probedAt: string;
    methods: Record<string, unknown>;
  } | null;
  probes: Array<Record<string, unknown>>;
}

export interface PairingPayload {
  code: string;
  pin: string;
  key?: string;
  server?: string;
  token?: string;
  name?: string;
}

export interface SavedDevice {
  id: string;
  name: string;
  serverUrl: string;
  roomCode: string;
  roomPin: string;
  e2eeKey: string;
  keyMode?: 'shared' | 'device';
  accessToken?: string;
  addedAt: number;
  lastConnectedAt?: number;
}
