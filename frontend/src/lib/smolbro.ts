export const CHAT_PAGE_SIZE = 20
export const CHAT_FILTER_STORAGE_KEY = "smolbro.chat.hiddenTags"

export const SLASH_COMMANDS = [
  {
    label: "/model",
    insertText: "/model ",
    description: "List installed local models or switch to one by name.",
  },
  {
    label: "/model list",
    insertText: "/model list",
    description: "Show the installed local model set.",
  },
  {
    label: "/model install",
    insertText: "/model install ",
    description: "Download a model from the built-in catalog or Hugging Face.",
  },
  {
    label: "/model install qwen3:1.7b",
    insertText: "/model install qwen3:1.7b",
    description: "Install the larger built-in Qwen3 local model.",
  },
  {
    label: "/model install qwen3:0.6b",
    insertText: "/model install qwen3:0.6b",
    description: "Install the smaller built-in Qwen3 local model.",
  },
] as const

export const CHAT_FILTER_DEFINITIONS = [
  {
    id: "background",
    label: "Background",
    description: "Hide scheduled jobs and automation chatter.",
    defaultVisible: false,
  },
  {
    id: "integration",
    label: "Integrations",
    description: "Hide messages mirrored from Telegram and other external channels.",
    defaultVisible: false,
  },
  {
    id: "control",
    label: "Control",
    description: "Hide escalation prompts and other control-flow messages.",
    defaultVisible: true,
  },
] as const

export type RouteTarget =
  | "local-small"
  | "remote-large"
  | "mock"

export interface RouteDecision {
  target: RouteTarget
  shouldEscalate: boolean
  reasons: string[]
}

export interface ContextUsage {
  memoryIds: number[]
  memoryCount: number
  pinnedCount: number
  recentTurns: number
  promptChars: number
}

export interface AsyncOperationStatus {
  id: string
  kind: "model-install"
  target: string
  status: "running" | "succeeded" | "failed"
  message: string
  startedAt: string
  updatedAt: string
  completedAt?: string
}

export interface CliEscalationOption {
  id: string
  label: string
  description: string
}

export interface EscalationState {
  stage: "confirm" | "select-cli"
  originalPrompt: string
  options?: CliEscalationOption[]
}

export interface GenerationStats {
  streamMode: "live" | "synthetic" | "none"
  startedAt: string
  completedAt: string
  elapsedMs: number
  ttftMs?: number
  chunks?: number
  characters?: number
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  tokensPerSecond?: number
  charactersPerSecond?: number
  finishReason?: string
}

export interface ModelCapabilities {
  streaming: boolean
  thinking: boolean
}

export interface ToolExecutionRecord {
  id: string
  name: string
  arguments: Record<string, unknown>
  resultSummary: string
}

export interface ChatResponse {
  reply: string
  route: RouteDecision
  provider: string
  model: string
  timestamp: string
  messageTags: string[]
  replyTags: string[]
  context?: ContextUsage
  statusMessage?: string
  operation?: AsyncOperationStatus
  toolCalls?: ToolExecutionRecord[]
  escalation?: EscalationState
  thinking?: string
  stats?: GenerationStats
  capabilities?: ModelCapabilities
}

export interface ProviderStatus {
  name: string
  model: string
  configured: boolean
  reachable: boolean
  modelAvailable: boolean
  details: string[]
}

export interface ChatLogEntry {
  timestamp: string
  message: string
  reply: string
  messageTags: string[]
  replyTags: string[]
  route: RouteDecision
  provider: string
  model: string
}

export interface MemoryEntry {
  id: number
  kind: string
  content: string
  tags: string[]
  pinned: boolean
  priority: number
  source: string
  accessCount: number
  lastAccessedAt: string | null
  retrievalScore?: number
  createdAt: string
  updatedAt: string
}

export interface JobRecord {
  id: number
  name: string
  prompt: string
  intervalSeconds: number
  active: boolean
  nextRunAt: string
  lastRunAt: string | null
  lastStatus: "success" | "failed" | "running" | null
  lastError: string | null
  lastResultPreview: string | null
  createdAt: string
  updatedAt: string
}

export interface JobRunRecord {
  id: number
  jobId: number
  startedAt: string
  completedAt: string | null
  status: "success" | "failed" | "running"
  resultPreview: string | null
  error: string | null
}

export interface StrategyPayload {
  modelStrategy: {
    primaryModel: string
    primaryQuantization: string
    runtime: string
    reasoning: string[]
  }
}

export interface HealthPayload {
  ok: boolean
  status: {
    providers: {
      status: {
        primarySmall: {
          configured: boolean
          reachable: boolean
          modelAvailable: boolean
          details: string[]
        }
      }
    }
    integrations?: {
      mcp?: Array<{
        id: string
        connected: boolean
        toolCount: number
        details: string[]
      }>
      skills?: {
        enabled: boolean
        loaded: number
        directories: string[]
        details: string[]
      }
    }
  }
  integrations: Record<string, unknown>
}

export interface ChatRequestPayload {
  message: string
  escalation?: {
    stage: "confirm" | "select-cli"
    originalPrompt: string
  }
}

export interface UiMessage {
  id: string
  role: "user" | "assistant"
  text: string
  meta?: string
  tags: string[]
}

export function formatStatValue(key: string, value: unknown) {
  if (value === undefined || value === null || value === "") {
    return ""
  }

  if (typeof value === "number") {
    if (key.toLowerCase().includes("ms")) {
      return `${Math.round(value)}ms`
    }

    if (key.toLowerCase().includes("persecond")) {
      return `${value.toFixed(2)}/s`
    }

    return Number.isInteger(value) ? String(value) : value.toFixed(2)
  }

  return String(value)
}

export function buildAssistantMeta(payload: ChatResponse) {
  const toolMeta =
    Array.isArray(payload.toolCalls) && payload.toolCalls.length > 0
      ? ` / tools: ${payload.toolCalls.map((toolCall) => toolCall.name).join(", ")}`
      : ""
  const contextMeta = payload.context
    ? ` / ctx: ${payload.context.memoryCount}m ${payload.context.recentTurns}t`
    : ""

  return `${payload.provider} / ${payload.model} / ${payload.route.target}${toolMeta}${contextMeta}`
}

export function formatMemoryMeta(memory: MemoryEntry) {
  const badges = [
    memory.pinned ? "Pinned" : "",
    Number.isFinite(memory.priority) ? `Priority ${memory.priority}` : "",
    Array.isArray(memory.tags) && memory.tags.length > 0
      ? `Tags: ${memory.tags.join(", ")}`
      : "",
    memory.accessCount > 0 ? `Used ${memory.accessCount}x` : "",
    memory.lastAccessedAt
      ? `Last used ${new Date(memory.lastAccessedAt).toLocaleString()}`
      : "",
  ].filter(Boolean)

  return badges.length > 0 ? badges.join(" • ") : "Not used in retrieval yet."
}

export function loadHiddenChatTags() {
  const defaults = CHAT_FILTER_DEFINITIONS.filter((tag) => !tag.defaultVisible).map(
    (tag) => tag.id
  )

  try {
    const raw = window.localStorage.getItem(CHAT_FILTER_STORAGE_KEY)

    if (!raw) {
      return defaults
    }

    const parsed = JSON.parse(raw)

    if (!Array.isArray(parsed)) {
      return defaults
    }

    const knownTags = new Set<string>(CHAT_FILTER_DEFINITIONS.map((tag) => tag.id))
    return parsed.filter((tag) => typeof tag === "string" && knownTags.has(tag))
  } catch {
    return defaults
  }
}

export function isHiddenByTags(tags: string[] = [], hiddenChatTags: string[]) {
  return tags.some((tag) => hiddenChatTags.includes(tag))
}

export function createMessageId(prefix: string) {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`
  }

  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`
}
