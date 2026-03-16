export type RouteTarget = "local-small" | "remote-large" | "mock";

export interface RouteDecision {
  target: RouteTarget;
  shouldEscalate: boolean;
  reasons: string[];
}

export interface ChatRequest {
  message: string;
  escalation?: {
    stage: "confirm" | "select-cli";
    originalPrompt: string;
  };
}

export interface CreateMemoryRequest {
  kind?: string;
  content: string;
  tags?: string[];
  pinned?: boolean;
  priority?: number;
  source?: string;
}

export interface CreateJobRequest {
  name: string;
  prompt: string;
  intervalSeconds: number;
  active?: boolean;
}

export interface ChatResponse {
  reply: string;
  route: RouteDecision;
  provider: string;
  model: string;
  timestamp: string;
  messageTags: string[];
  replyTags: string[];
  context?: ContextUsage;
  statusMessage?: string;
  operation?: AsyncOperationStatus;
  toolCalls?: ToolExecutionRecord[];
  escalation?: EscalationState;
  thinking?: string;
  stats?: GenerationStats;
  capabilities?: ModelCapabilities;
}

export interface ContextUsage {
  memoryIds: number[];
  memoryCount: number;
  pinnedCount: number;
  recentTurns: number;
  promptChars: number;
}

export interface AsyncOperationStatus {
  id: string;
  kind: "model-install";
  target: string;
  status: "running" | "succeeded" | "failed";
  message: string;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface CliPresetConfig {
  id: string;
  label: string;
  command: string;
  description?: string;
}

export interface McpServerConfig {
  id: string;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  description?: string;
}

export interface McpServerStatus {
  id: string;
  configured: boolean;
  connected: boolean;
  toolCount: number;
  details: string[];
  serverName?: string;
  serverVersion?: string;
  protocolVersion?: string;
  compatibilityMode?: "standard" | "legacy-no-initialize";
}

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
  directory: string;
}

export interface SkillStatus {
  enabled: boolean;
  loaded: number;
  directories: string[];
  details: string[];
}

export interface CliEscalationOption {
  id: string;
  label: string;
  description: string;
}

export interface EscalationState {
  stage: "confirm" | "select-cli";
  originalPrompt: string;
  options?: CliEscalationOption[];
}

export interface ProviderResult {
  ok: boolean;
  provider: string;
  model: string;
  output: string;
  error?: string;
  thinking?: string;
  stats?: GenerationStats;
  capabilities?: ModelCapabilities;
}

export interface GenerationStats {
  streamMode: "live" | "synthetic" | "none";
  startedAt: string;
  completedAt: string;
  elapsedMs: number;
  ttftMs?: number;
  chunks?: number;
  characters?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  tokensPerSecond?: number;
  charactersPerSecond?: number;
  finishReason?: string;
}

export interface ModelCapabilities {
  streaming: boolean;
  thinking: boolean;
}

export interface ProviderStatus {
  name: string;
  model: string;
  configured: boolean;
  reachable: boolean;
  modelAvailable: boolean;
  details: string[];
}

export interface GenerateOptions {
  systemPrompt: string;
  prompt: string;
}

export interface StreamGenerateCallbacks {
  onText?: (text: string) => void | Promise<void>;
  onThinking?: (text: string) => void | Promise<void>;
  onStats?: (stats: Partial<GenerationStats>) => void | Promise<void>;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolName?: string;
  toolCallId?: string;
  toolCalls?: ToolCallRequest[];
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, unknown>;
      required?: string[];
    };
  };
}

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolCapableChatOptions {
  messages: ChatMessage[];
  tools: ToolDefinition[];
}

export interface ToolCapableChatResult {
  ok: boolean;
  provider: string;
  model: string;
  content: string;
  toolCalls: ToolCallRequest[];
  error?: string;
}

export interface ToolExecutionRecord {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  resultSummary: string;
}

export interface ToolExecutionResult {
  ok: boolean;
  summary: string;
  data: unknown;
}

export interface ModelProvider {
  name: string;
  isConfigured(): boolean;
  getStatus(): Promise<ProviderStatus>;
  generate(options: GenerateOptions): Promise<ProviderResult>;
  streamGenerate?(
    options: GenerateOptions,
    callbacks: StreamGenerateCallbacks
  ): Promise<ProviderResult>;
  chatWithTools?(options: ToolCapableChatOptions): Promise<ToolCapableChatResult>;
}

export interface AppConfig {
  port: number;
  dataDir: string;
  enableMock: boolean;
  debugMode: boolean;
  personality: string;
  models: {
    primarySmall: string;
    remoteLarge: string;
  };
  localRuntime: {
    host: string;
    primaryPort: number;
    timeoutMs: number;
    startupTimeoutMs: number;
    contextSize: number;
    gpuLayers: number;
    threads: number;
    llamaCppDir: string;
    modelsDir: string;
    huggingFaceToken: string;
  };
  remoteApi: {
    baseUrl: string;
    apiKey: string;
  };
  cli: {
    presets: CliPresetConfig[];
  };
  mcp: {
    servers: McpServerConfig[];
    requestTimeoutMs: number;
  };
  skills: {
    enabled: boolean;
    directories: string[];
    maxCatalogChars: number;
  };
  telegram: {
    botToken: string;
    apiBaseUrl: string;
    pollIntervalMs: number;
    allowedChatIds: string[];
  };
  scheduler: {
    pollIntervalMs: number;
  };
  context: {
    maxRecentTurns: number;
    maxMemories: number;
    maxPinnedMemories: number;
    charBudget: number;
  };
}

export interface ChatLogEntry {
  timestamp: string;
  message: string;
  reply: string;
  messageTags: string[];
  replyTags: string[];
  route: RouteDecision;
  provider: string;
  model: string;
}

export interface StoredChatLog extends ChatLogEntry {
  id: number;
}

export interface MemoryEntry {
  id: number;
  kind: string;
  content: string;
  tags: string[];
  pinned: boolean;
  priority: number;
  source: string;
  accessCount: number;
  lastAccessedAt: string | null;
  retrievalScore?: number;
  createdAt: string;
  updatedAt: string;
}

export interface MemorySearchResult {
  memory: MemoryEntry;
  score: number;
  matchedTerms: string[];
}

export interface JobRecord {
  id: number;
  name: string;
  prompt: string;
  intervalSeconds: number;
  active: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  lastStatus: "success" | "failed" | "running" | null;
  lastError: string | null;
  lastResultPreview: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface JobRunRecord {
  id: number;
  jobId: number;
  startedAt: string;
  completedAt: string | null;
  status: "success" | "failed" | "running";
  resultPreview: string | null;
  error: string | null;
}

export interface SchedulerStatus {
  active: boolean;
  pollIntervalMs: number;
  tickInProgress: boolean;
  lastTickAt: string | null;
}
