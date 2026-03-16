import {
  BrainCircuit,
  CalendarClock,
  Cpu,
  MessageSquareText,
  RefreshCw,
  Send,
  ShieldAlert,
  Waypoints,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import {
  buildAssistantMeta,
  CHAT_FILTER_DEFINITIONS,
  CHAT_FILTER_STORAGE_KEY,
  CHAT_PAGE_SIZE,
  type ChatLogEntry,
  type ChatResponse,
  createMessageId,
  type EscalationState,
  formatMemoryMeta,
  formatStatValue,
  type HealthPayload,
  isHiddenByTags,
  type JobRecord,
  type JobRunRecord,
  loadHiddenChatTags,
  type MemoryEntry,
  type ProviderStatus,
  SLASH_COMMANDS,
  type StrategyPayload,
  type UiMessage,
} from "@/lib/smolbro"

interface HistoryState {
  canLoadMore: boolean
  remaining: number
  filteredCount: number
}

interface LiveStatsState {
  provider?: string
  model?: string
  route?: string
  streamMode?: string
  elapsedMs?: number
  ttftMs?: number
  chunks?: number
  characters?: number
  completionTokens?: number
  tokensPerSecond?: number
  charactersPerSecond?: number
}

interface ComposerMenuPosition {
  top: number
  left: number
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max)
}

function setTextareaCaretToEnd(textarea: HTMLTextAreaElement | null) {
  if (!textarea) {
    return
  }

  const nextPosition = textarea.value.length
  textarea.focus()
  textarea.setSelectionRange(nextPosition, nextPosition)
}

function getTextareaCaretPosition(textarea: HTMLTextAreaElement) {
  const computedStyle = window.getComputedStyle(textarea)
  const mirror = document.createElement("div")
  const marker = document.createElement("span")
  const properties = [
    "boxSizing",
    "width",
    "paddingTop",
    "paddingRight",
    "paddingBottom",
    "paddingLeft",
    "borderTopWidth",
    "borderRightWidth",
    "borderBottomWidth",
    "borderLeftWidth",
    "fontFamily",
    "fontSize",
    "fontStretch",
    "fontStyle",
    "fontVariant",
    "fontWeight",
    "letterSpacing",
    "lineHeight",
    "textIndent",
    "textTransform",
    "whiteSpace",
    "wordBreak",
    "wordSpacing",
  ] as const

  mirror.setAttribute("aria-hidden", "true")
  mirror.style.position = "absolute"
  mirror.style.visibility = "hidden"
  mirror.style.pointerEvents = "none"
  mirror.style.inset = "0 auto auto 0"
  mirror.style.whiteSpace = "pre-wrap"
  mirror.style.wordBreak = "break-word"
  mirror.style.overflowWrap = "anywhere"

  for (const property of properties) {
    mirror.style[property] = computedStyle[property]
  }

  mirror.textContent = textarea.value.slice(0, textarea.selectionStart)
  marker.textContent = textarea.value.slice(textarea.selectionStart, textarea.selectionStart + 1) || " "
  mirror.append(marker)
  document.body.append(mirror)

  const left = marker.offsetLeft - textarea.scrollLeft
  const top = marker.offsetTop - textarea.scrollTop

  mirror.remove()

  return {
    left,
    top,
    lineHeight: Number.parseFloat(computedStyle.lineHeight) || 24,
  }
}

function getSlashQuery(value: string) {
  const start = value.lastIndexOf("/")

  if (start === -1) {
    return null
  }

  const prefix = value.slice(0, start)

  if (/\S/.test(prefix.slice(prefix.lastIndexOf("\n") + 1))) {
    return null
  }

  return {
    query: value.slice(start).trimStart(),
    start,
  }
}

async function fetchJson<T>(input: RequestInfo, init?: RequestInit) {
  const response = await fetch(input, init)

  if (!response.ok) {
    throw new Error(`request failed with status ${response.status}`)
  }

  return (await response.json()) as T
}

async function parseNdjsonStream(
  response: Response,
  onEvent: (event: Record<string, unknown>) => Promise<void> | void
) {
  if (!response.body) {
    throw new Error("streaming response body missing")
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""

  while (true) {
    const { done, value } = await reader.read()

    if (done) {
      break
    }

    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""

    for (const line of lines) {
      const trimmed = line.trim()

      if (!trimmed) {
        continue
      }

      await onEvent(JSON.parse(trimmed) as Record<string, unknown>)
    }
  }

  if (buffer.trim()) {
    await onEvent(JSON.parse(buffer) as Record<string, unknown>)
  }
}

function SectionLabel({
  children,
  className,
}: {
  children: string
  className?: string
}) {
  return (
    <p
      className={cn(
        "text-[0.68rem] font-semibold tracking-[0.28em] text-amber-300 uppercase",
        className
      )}
    >
      {children}
    </p>
  )
}

function MessageBubble({ message }: { message: UiMessage }) {
  const isUser = message.role === "user"

  return (
    <div className={cn("flex", isUser ? "justify-end" : "justify-start")}>
      <Card
        className={cn(
          "max-w-[92%] gap-3 border-white/10 bg-white/5 py-3 backdrop-blur-sm md:max-w-[78%]",
          isUser
            ? "bg-linear-to-br from-amber-300/18 via-amber-200/10 to-transparent"
            : "bg-linear-to-br from-white/10 via-white/5 to-transparent"
        )}
        size="sm"
      >
        <CardHeader className="gap-2 pb-0">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Badge variant={isUser ? "secondary" : "outline"}>
                {isUser ? "You" : "smolBro"}
              </Badge>
              {message.tags.includes("control") ? (
                <Badge variant="outline">Control</Badge>
              ) : null}
            </div>
            {message.meta ? (
              <p className="text-right text-[0.7rem] text-zinc-400">{message.meta}</p>
            ) : null}
          </div>
        </CardHeader>
        <CardContent className="space-y-2 pt-0">
          {isUser ? (
            <p className="whitespace-pre-wrap text-sm leading-6 text-zinc-100">
              {message.text}
            </p>
          ) : (
            <div className="markdown-content text-sm leading-6 text-zinc-100">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  a: ({ node: _node, ...props }) => (
                    <a
                      {...props}
                      target="_blank"
                      rel="noreferrer"
                      className="text-amber-200 underline decoration-amber-300/50 underline-offset-4 transition-colors hover:text-amber-100"
                    />
                  ),
                }}
              >
                {message.text}
              </ReactMarkdown>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

function ProviderCard({
  providerKey,
  provider,
}: {
  providerKey: string
  provider: ProviderStatus
}) {
  return (
    <Card className="border-white/10 bg-white/[0.06] py-3">
      <CardHeader className="space-y-2">
        <CardTitle>{providerKey}</CardTitle>
        <CardDescription>
          {provider.name} / {provider.model}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <Badge variant={provider.configured ? "secondary" : "outline"}>
            {provider.configured ? "Configured" : "Not configured"}
          </Badge>
          <Badge variant={provider.reachable ? "secondary" : "destructive"}>
            {provider.reachable ? "Reachable" : "Unreachable"}
          </Badge>
          <Badge variant={provider.modelAvailable ? "secondary" : "outline"}>
            {provider.modelAvailable ? "Model ready" : "Model missing"}
          </Badge>
        </div>
        <ul className="space-y-1 text-sm text-zinc-400">
          {provider.details.map((detail) => (
            <li key={detail}>{detail}</li>
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}

function App() {
  const [strategy, setStrategy] = useState<StrategyPayload["modelStrategy"] | null>(null)
  const [healthText, setHealthText] = useState("Loading...")
  const [runtimeWarning, setRuntimeWarning] = useState("")
  const [providers, setProviders] = useState<Record<string, ProviderStatus>>({})
  const [memories, setMemories] = useState<MemoryEntry[]>([])
  const [jobs, setJobs] = useState<JobRecord[]>([])
  const [jobRuns, setJobRuns] = useState<JobRunRecord[]>([])
  const [chatMessages, setChatMessages] = useState<UiMessage[]>([
    {
      id: "intro",
      role: "assistant",
      text: "Ask a short question to stay local, or ask something complex to trigger escalation logic.",
      tags: ["assistant", "interactive", "web"],
    },
  ])
  const [historyState, setHistoryState] = useState<HistoryState>({
    canLoadMore: false,
    remaining: 0,
    filteredCount: 0,
  })
  const [visibleChatCount, setVisibleChatCount] = useState(CHAT_PAGE_SIZE)
  const [hiddenChatTags, setHiddenChatTags] = useState<string[]>(() => loadHiddenChatTags())
  const [messageValue, setMessageValue] = useState("")
  const [slashIndex, setSlashIndex] = useState(0)
  const [requestState, setRequestState] = useState(
    "Enter sends. Shift+Enter adds a new line."
  )
  const [thinkingText, setThinkingText] = useState("")
  const [thinkingState, setThinkingState] = useState(
    "Visible when the provider emits reasoning."
  )
  const [liveStats, setLiveStats] = useState<LiveStatsState>({})
  const [pendingEscalation, setPendingEscalation] = useState<EscalationState | null>(null)
  const [memoryKind, setMemoryKind] = useState("")
  const [memoryTags, setMemoryTags] = useState("")
  const [memoryPriority, setMemoryPriority] = useState("1")
  const [memoryPinned, setMemoryPinned] = useState(false)
  const [memoryContent, setMemoryContent] = useState("")
  const [memoryState, setMemoryState] = useState("SQLite-backed memory is active.")
  const [jobName, setJobName] = useState("")
  const [jobPrompt, setJobPrompt] = useState("")
  const [jobInterval, setJobInterval] = useState("300")
  const [jobState, setJobState] = useState("The scheduler polls automatically.")
  const [deleteTarget, setDeleteTarget] = useState<JobRecord | null>(null)
  const [messageHistory, setMessageHistory] = useState<string[]>([])
  const [messageHistoryIndex, setMessageHistoryIndex] = useState<number | null>(null)
  const [slashMenuPosition, setSlashMenuPosition] = useState<ComposerMenuPosition | null>(null)

  const chatLogRef = useRef<HTMLDivElement | null>(null)
  const messageInputRef = useRef<HTMLTextAreaElement | null>(null)
  const thinkingLogRef = useRef<HTMLDivElement | null>(null)
  const activeAssistantIdRef = useRef<string | null>(null)
  const activeAssistantTextRef = useRef("")
  const activeOperationIdRef = useRef<string | null>(null)
  const streamTagStateRef = useRef({
    insideThinking: false,
    buffer: "",
  })

  const slashQuery = useMemo(() => getSlashQuery(messageValue), [messageValue])
  const slashSuggestions = useMemo(() => {
    if (!slashQuery || !slashQuery.query.startsWith("/")) {
      return []
    }

    const normalized = slashQuery.query.toLowerCase()
    return SLASH_COMMANDS.filter((command) => {
      return (
        command.label.toLowerCase().startsWith(normalized) ||
        command.insertText.toLowerCase().startsWith(normalized)
      )
    })
  }, [slashQuery])

  const statChips = useMemo(() => {
    const statsMap = new Map<string, unknown>([
      ["provider", liveStats.provider],
      ["model", liveStats.model],
      ["route", liveStats.route],
      ["stream", liveStats.streamMode],
      ["elapsed", liveStats.elapsedMs],
      ["ttft", liveStats.ttftMs],
      ["chunks", liveStats.chunks],
      ["chars", liveStats.characters],
      ["tokens", liveStats.completionTokens],
      ["tok/s", liveStats.tokensPerSecond],
      ["char/s", liveStats.charactersPerSecond],
    ])

    return [...statsMap.entries()].filter(([, value]) => {
      return value !== undefined && value !== null && value !== ""
    })
  }, [liveStats])

  const hiddenLabels = useMemo(() => {
    return CHAT_FILTER_DEFINITIONS.filter((filter) => hiddenChatTags.includes(filter.id)).map(
      (filter) => filter.label.toLowerCase()
    )
  }, [hiddenChatTags])

  const scrollChatToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      const node = chatLogRef.current

      if (!node) {
        return
      }

      node.scrollTop = node.scrollHeight
    })
  }, [])

  const scrollThinkingToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      const node = thinkingLogRef.current

      if (!node) {
        return
      }

      node.scrollTop = node.scrollHeight
    })
  }, [])

  const isChatNearBottom = useCallback(() => {
    const node = chatLogRef.current

    if (!node) {
      return true
    }

    return node.scrollHeight - node.scrollTop - node.clientHeight < 64
  }, [])

  const replaceMessagesFromLogs = useCallback(
    (
      logs: ChatLogEntry[],
      hiddenTagsOverride: string[],
      options?: {
        preserveOffset?: boolean
        previousScrollHeight?: number
        previousScrollTop?: number
      }
    ) => {
      const filteredLogs = [...logs]
        .reverse()
        .filter((log) => {
          return !(
            isHiddenByTags(log.messageTags ?? [], hiddenTagsOverride) &&
            isHiddenByTags(log.replyTags ?? [], hiddenTagsOverride)
          )
        })
      const visibleLogs = filteredLogs.slice(-visibleChatCount)
      const nextMessages: UiMessage[] = []

      if (logs.length === 0) {
        nextMessages.push({
          id: "empty-chat",
          role: "assistant",
          text: "Ask a short question to stay local, or ask something complex to trigger escalation logic.",
          tags: ["assistant", "interactive", "web"],
        })
      } else if (filteredLogs.length === 0) {
        nextMessages.push({
          id: "filtered-chat",
          role: "assistant",
          text: "All loaded chat entries are hidden by the current filters. Toggle a filter above to show them again.",
          tags: ["assistant", "interactive", "web"],
        })
      } else {
        for (const log of visibleLogs) {
          nextMessages.push({
            id: createMessageId("user"),
            role: "user",
            text: log.message,
            tags: log.messageTags ?? [],
          })
          nextMessages.push({
            id: createMessageId("assistant"),
            role: "assistant",
            text: log.reply,
            meta: `${log.provider} / ${log.model} / ${log.route.target}`,
            tags: log.replyTags ?? [],
          })
        }
      }

      setHistoryState({
        canLoadMore: filteredLogs.length > visibleChatCount,
        remaining: Math.min(CHAT_PAGE_SIZE, filteredLogs.length - visibleChatCount),
        filteredCount: logs.length - filteredLogs.length,
      })
      setChatMessages(nextMessages)

      requestAnimationFrame(() => {
        const node = chatLogRef.current

        if (!node) {
          return
        }

        if (
          options?.preserveOffset &&
          typeof options.previousScrollHeight === "number" &&
          typeof options.previousScrollTop === "number"
        ) {
          node.scrollTop =
            node.scrollHeight - options.previousScrollHeight + options.previousScrollTop
          return
        }

        if (isChatNearBottom()) {
          node.scrollTop = node.scrollHeight
        }
      })
    },
    [isChatNearBottom, visibleChatCount]
  )

  const loadChatLogs = useCallback(
    async (
      options?: {
        preserveOffset?: boolean
        previousScrollHeight?: number
        previousScrollTop?: number
      },
      hiddenTagsOverride = hiddenChatTags
    ) => {
      const payload = await fetchJson<{ chatLogs: ChatLogEntry[] }>("/api/chat-logs")
      replaceMessagesFromLogs(payload.chatLogs, hiddenTagsOverride, options)
    },
    [hiddenChatTags, replaceMessagesFromLogs]
  )

  const loadStrategy = useCallback(async () => {
    const payload = await fetchJson<StrategyPayload>("/api/strategy")
    setStrategy(payload.modelStrategy)
  }, [])

  const loadHealth = useCallback(async () => {
    const payload = await fetchJson<HealthPayload>("/health")
    setHealthText(JSON.stringify(payload, null, 2))

    const warningLines: string[] = []
    const primarySmall = payload.status.providers.status.primarySmall

    if (primarySmall.configured && (!primarySmall.reachable || !primarySmall.modelAvailable)) {
      warningLines.push(`Primary local model unavailable: ${primarySmall.details.join(" ")}`)
    }

    setRuntimeWarning(warningLines.join(" "))
  }, [])

  const loadProviders = useCallback(async () => {
    const payload = await fetchJson<{ providers: Record<string, ProviderStatus> }>(
      "/api/providers"
    )
    setProviders(payload.providers)
  }, [])

  const loadMemories = useCallback(async () => {
    const payload = await fetchJson<{ memories: MemoryEntry[] }>("/api/memories")
    setMemories(payload.memories)
  }, [])

  const loadJobs = useCallback(async () => {
    const payload = await fetchJson<{ jobs: JobRecord[] }>("/api/jobs")
    setJobs(payload.jobs)
  }, [])

  const loadJobRuns = useCallback(async () => {
    const payload = await fetchJson<{ jobRuns: JobRunRecord[] }>("/api/job-runs")
    setJobRuns(payload.jobRuns)
  }, [])

  const refreshAll = useCallback(async () => {
    await Promise.all([
      loadHealth(),
      loadStrategy(),
      loadProviders(),
      loadMemories(),
      loadJobs(),
      loadJobRuns(),
      loadChatLogs(),
    ])
  }, [
    loadChatLogs,
    loadHealth,
    loadJobRuns,
    loadJobs,
    loadMemories,
    loadProviders,
    loadStrategy,
  ])

  const resetLivePanels = useCallback(() => {
    activeAssistantIdRef.current = null
    activeAssistantTextRef.current = ""
    activeOperationIdRef.current = null
    streamTagStateRef.current = {
      insideThinking: false,
      buffer: "",
    }
    setThinkingText("")
    setThinkingState("Visible when the provider emits reasoning.")
    setLiveStats({})
  }, [])

  const updateLiveStats = useCallback((patch: Partial<LiveStatsState>) => {
    setLiveStats((current) => ({ ...current, ...patch }))
  }, [])

  const appendThinkingChunk = useCallback((chunk: string) => {
    if (!chunk) {
      return
    }

    setThinkingText((current) => `${current}${chunk}`)
    setThinkingState("Reasoning stream from the active provider.")
    scrollThinkingToBottom()
  }, [scrollThinkingToBottom])

  const updateMessageById = useCallback(
    (messageId: string, patch: Partial<UiMessage>) => {
      setChatMessages((current) => {
        return current.map((message) => {
          if (message.id !== messageId) {
            return message
          }

          return { ...message, ...patch }
        })
      })
    },
    []
  )

  const ensureStreamingAssistantMessage = useCallback(() => {
    if (activeAssistantIdRef.current) {
      return activeAssistantIdRef.current
    }

    const messageId = createMessageId("stream")
    activeAssistantIdRef.current = messageId
    setChatMessages((current) => [
      ...current,
      {
        id: messageId,
        role: "assistant",
        text: "",
        meta: "Streaming...",
        tags: ["assistant", "interactive", "web"],
      },
    ])
    scrollChatToBottom()
    return messageId
  }, [scrollChatToBottom])

  const appendAssistantText = useCallback(
    (chunk: string) => {
      if (!chunk) {
        return
      }

      const messageId = ensureStreamingAssistantMessage()
      activeAssistantTextRef.current += chunk
      updateMessageById(messageId, {
        text: activeAssistantTextRef.current,
        meta: "Streaming...",
      })
      scrollChatToBottom()
    },
    [ensureStreamingAssistantMessage, scrollChatToBottom, updateMessageById]
  )

  const consumeTaggedAssistantChunk = useCallback(
    (chunk: string) => {
      let value = streamTagStateRef.current.buffer + chunk
      streamTagStateRef.current.buffer = ""

      while (value) {
        if (streamTagStateRef.current.insideThinking) {
          const closingIndex = value.indexOf("</think>")

          if (closingIndex === -1) {
            const safeLength = Math.max(0, value.length - 8)
            appendThinkingChunk(value.slice(0, safeLength))
            streamTagStateRef.current.buffer = value.slice(safeLength)
            return
          }

          appendThinkingChunk(value.slice(0, closingIndex))
          value = value.slice(closingIndex + "</think>".length)
          streamTagStateRef.current.insideThinking = false
          continue
        }

        const openingIndex = value.indexOf("<think>")

        if (openingIndex === -1) {
          const safeLength = Math.max(0, value.length - 7)
          appendAssistantText(value.slice(0, safeLength))
          streamTagStateRef.current.buffer = value.slice(safeLength)
          return
        }

        appendAssistantText(value.slice(0, openingIndex))
        value = value.slice(openingIndex + "<think>".length)
        streamTagStateRef.current.insideThinking = true
      }
    },
    [appendAssistantText, appendThinkingChunk]
  )

  const flushTaggedAssistantBuffer = useCallback(() => {
    const { buffer, insideThinking } = streamTagStateRef.current

    if (!buffer) {
      return
    }

    if (insideThinking) {
      appendThinkingChunk(buffer)
    } else {
      appendAssistantText(buffer)
    }

    streamTagStateRef.current.buffer = ""
  }, [appendAssistantText, appendThinkingChunk])

  const finalizeAssistantMessage = useCallback(
    (payload: ChatResponse) => {
      const meta = buildAssistantMeta(payload)

      if (activeAssistantIdRef.current) {
        updateMessageById(activeAssistantIdRef.current, {
          text: payload.reply,
          meta,
          tags: payload.replyTags ?? [],
        })
      } else {
        setChatMessages((current) => [
          ...current,
          {
            id: createMessageId("assistant"),
            role: "assistant",
            text: payload.reply,
            meta,
            tags: payload.replyTags ?? [],
          },
        ])
      }

      activeAssistantTextRef.current = payload.reply

      if (payload.thinking) {
        setThinkingText(payload.thinking)
        setThinkingState(
          payload.capabilities?.thinking
            ? "Reasoning stream from the active provider."
            : "Reasoning extracted from the completed response."
        )
      } else if (!payload.capabilities?.thinking) {
        setThinkingText("")
      }

      updateLiveStats({
        provider: payload.provider,
        model: payload.model,
        route: payload.route.target,
        ...(payload.stats ?? {}),
      })
    },
    [updateLiveStats, updateMessageById]
  )

  const monitorOperation = useCallback(
    async (operation: { id: string }) => {
      activeOperationIdRef.current = operation.id

      try {
        while (activeOperationIdRef.current === operation.id) {
          const payload = await fetchJson<{
            operation: { status: string; message: string }
          }>(`/api/operations/${operation.id}`)

          setRequestState(payload.operation.message)

          if (payload.operation.status !== "running") {
            activeOperationIdRef.current = null
            await Promise.all([loadHealth(), loadProviders(), loadChatLogs()])
            setRequestState(payload.operation.message)
            return
          }

          await new Promise((resolve) => window.setTimeout(resolve, 1000))
        }
      } catch (error) {
        if (activeOperationIdRef.current === operation.id) {
          activeOperationIdRef.current = null
          setRequestState(
            error instanceof Error
              ? error.message
              : "operation progress update failed"
          )
        }
      }
    },
    [loadChatLogs, loadHealth, loadProviders]
  )

  const streamMessage = useCallback(
    async (message: string): Promise<ChatResponse> => {
      const payload = pendingEscalation
        ? {
            message,
            escalation: {
              stage: pendingEscalation.stage,
              originalPrompt: pendingEscalation.originalPrompt,
            },
          }
        : { message }

      const response = await fetch("/api/chat/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      })

      if (!response.ok) {
        throw new Error(`chat request failed with status ${response.status}`)
      }

      let finalPayload: ChatResponse | null = null

      await parseNdjsonStream(response, async (event) => {
        if (event.type === "status" && typeof event.message === "string") {
          setRequestState(event.message)
          return
        }

        if (event.type === "assistant_delta" && typeof event.text === "string") {
          consumeTaggedAssistantChunk(event.text)
          return
        }

        if (event.type === "assistant_thinking" && typeof event.text === "string") {
          appendThinkingChunk(event.text)
          return
        }

        if (event.type === "stats" && event.stats && typeof event.stats === "object") {
          updateLiveStats(event.stats as Partial<LiveStatsState>)
          return
        }

        if (event.type === "final" && event.payload && typeof event.payload === "object") {
          finalPayload = event.payload as ChatResponse
          return
        }

        if (event.type === "error") {
          throw new Error(
            typeof event.error === "string"
              ? event.error
              : "streaming request failed"
          )
        }
      })

      flushTaggedAssistantBuffer()

      if (!finalPayload) {
        throw new Error("streaming response ended before the final payload arrived")
      }

      return finalPayload
    },
    [
      appendThinkingChunk,
      consumeTaggedAssistantChunk,
      flushTaggedAssistantBuffer,
      pendingEscalation,
      updateLiveStats,
    ]
  )

  useEffect(() => {
    window.localStorage.setItem(
      CHAT_FILTER_STORAGE_KEY,
      JSON.stringify(hiddenChatTags)
    )
  }, [hiddenChatTags])

  useEffect(() => {
    void refreshAll().catch((error) => {
      setRequestState(error instanceof Error ? error.message : "initial load failed")
    })
  }, [refreshAll])

  useEffect(() => {
    setSlashIndex((current) => Math.min(current, Math.max(0, slashSuggestions.length - 1)))
  }, [slashSuggestions.length])

  useEffect(() => {
    if (!thinkingText) {
      return
    }

    scrollThinkingToBottom()
  }, [scrollThinkingToBottom, thinkingText])

  useEffect(() => {
    if (!slashSuggestions.length) {
      setSlashMenuPosition(null)
      return
    }

    const textarea = messageInputRef.current

    if (!textarea) {
      return
    }

    const { left, top, lineHeight } = getTextareaCaretPosition(textarea)
    const horizontalPadding = 12
    const menuWidth = Math.min(360, Math.max(240, textarea.clientWidth - horizontalPadding * 2))
    const maxLeft = Math.max(horizontalPadding, textarea.clientWidth - menuWidth - horizontalPadding)

    setSlashMenuPosition({
      left: clamp(left + horizontalPadding, horizontalPadding, maxLeft),
      top: Math.max(horizontalPadding, top + lineHeight + 10),
    })
  }, [messageValue, slashSuggestions.length])

  const applySlashSuggestion = useCallback(
    (index = slashIndex) => {
      const suggestion = slashSuggestions[index]

      if (!suggestion || !slashQuery) {
        return
      }

      const before = messageValue.slice(0, slashQuery.start)
      setMessageValue(`${before}${suggestion.insertText}`)
      setMessageHistoryIndex(null)
      requestAnimationFrame(() => {
        setTextareaCaretToEnd(messageInputRef.current)
      })
    },
    [messageValue, slashIndex, slashQuery, slashSuggestions]
  )

  const handleChatFilterToggle = useCallback(
    (filterId: string) => {
      setHiddenChatTags((current) => {
        const next = current.includes(filterId)
          ? current.filter((entry) => entry !== filterId)
          : [...current, filterId]

        window.localStorage.setItem(CHAT_FILTER_STORAGE_KEY, JSON.stringify(next))
        void loadChatLogs(undefined, next)
        return next
      })
    },
    [loadChatLogs]
  )

  const handleRefresh = useCallback(async () => {
    setRequestState("Refreshing status...")

    try {
      await refreshAll()
      setRequestState("Status refreshed.")
    } catch (error) {
      setRequestState(error instanceof Error ? error.message : "refresh failed")
    }
  }, [refreshAll])

  const handleLoadMoreHistory = useCallback(async () => {
    const node = chatLogRef.current

    if (!node) {
      return
    }

    setVisibleChatCount((current) => current + CHAT_PAGE_SIZE)
    const previousScrollTop = node.scrollTop
    const previousScrollHeight = node.scrollHeight

    window.setTimeout(() => {
      void loadChatLogs(
        {
          preserveOffset: true,
          previousScrollTop,
          previousScrollHeight,
        },
        hiddenChatTags
      )
    }, 0)
  }, [hiddenChatTags, loadChatLogs])

  const handleMemorySubmit = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      const content = memoryContent.trim()
      const tags = memoryTags
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean)

      if (!content) {
        return
      }

      setMemoryState("Saving memory...")

      try {
        await fetchJson("/api/memories", {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify({
            kind: memoryKind.trim() || "note",
            content,
            tags,
            priority: Number(memoryPriority),
            pinned: memoryPinned,
          }),
        })

        setMemoryKind("")
        setMemoryTags("")
        setMemoryPriority("1")
        setMemoryPinned(false)
        setMemoryContent("")
        await loadMemories()
        setMemoryState("Memory saved.")
      } catch (error) {
        setMemoryState(error instanceof Error ? error.message : "memory save failed")
      }
    },
    [
      loadMemories,
      memoryContent,
      memoryKind,
      memoryPinned,
      memoryPriority,
      memoryTags,
    ]
  )

  const handleJobSubmit = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      const name = jobName.trim()
      const prompt = jobPrompt.trim()
      const intervalSeconds = Number(jobInterval)

      if (!name || !prompt || !Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
        return
      }

      setJobState("Creating job...")

      try {
        await fetchJson("/api/jobs", {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name,
            prompt,
            intervalSeconds,
          }),
        })

        setJobName("")
        setJobPrompt("")
        setJobInterval("300")
        await Promise.all([loadJobs(), loadJobRuns()])
        setJobState("Job created.")
      } catch (error) {
        setJobState(error instanceof Error ? error.message : "job creation failed")
      }
    },
    [jobInterval, jobName, jobPrompt, loadJobRuns, loadJobs]
  )

  const handleRunJob = useCallback(
    async (job: JobRecord) => {
      setJobState(`Running job ${job.name}...`)

      try {
        await fetchJson(`/api/jobs/${job.id}/run`, {
          method: "POST",
        })
        await Promise.all([loadJobs(), loadJobRuns(), loadChatLogs()])
        setJobState(`Ran job ${job.name}.`)
      } catch (error) {
        setJobState(error instanceof Error ? error.message : "job run failed")
      }
    },
    [loadChatLogs, loadJobRuns, loadJobs]
  )

  const handleToggleJob = useCallback(
    async (job: JobRecord) => {
      setJobState(job.active ? `Stopping job ${job.name}...` : `Starting job ${job.name}...`)

      try {
        await fetchJson(`/api/jobs/${job.id}/${job.active ? "stop" : "start"}`, {
          method: "POST",
        })
        await Promise.all([loadJobs(), loadJobRuns()])
        setJobState(job.active ? `Stopped job ${job.name}.` : `Started job ${job.name}.`)
      } catch (error) {
        setJobState(
          error instanceof Error ? error.message : "job state update failed"
        )
      }
    },
    [loadJobRuns, loadJobs]
  )

  const handleDeleteJob = useCallback(
    async (job: JobRecord) => {
      setDeleteTarget(null)
      setJobState(`Deleting job ${job.name}...`)

      try {
        await fetchJson(`/api/jobs/${job.id}`, {
          method: "DELETE",
        })
        await Promise.all([loadJobs(), loadJobRuns()])
        setJobState(`Deleted job ${job.name}.`)
      } catch (error) {
        setJobState(error instanceof Error ? error.message : "job delete failed")
      }
    },
    [loadJobRuns, loadJobs]
  )

  const handleMessageSubmit = useCallback(
    async (event?: React.FormEvent<HTMLFormElement>) => {
      event?.preventDefault()
      const message = messageValue.trim()

      if (!message) {
        return
      }

      setChatMessages((current) => [
        ...current,
        {
          id: createMessageId("user"),
          role: "user",
          text: message,
          tags: pendingEscalation
            ? ["user", "interactive", "web", "control", "escalation"]
            : ["user", "interactive", "web"],
        },
      ])
      setMessageHistory((current) => [...current, message])
      setMessageHistoryIndex(null)
      setMessageValue("")
      resetLivePanels()
      setRequestState("Connecting to stream...")
      scrollChatToBottom()

      try {
        const payload = await streamMessage(message)
        setPendingEscalation(payload.escalation ?? null)
        finalizeAssistantMessage(payload)
        const operationRunning = payload.operation?.status === "running"

        setRequestState(
          payload.statusMessage
            ? payload.statusMessage
            : payload.escalation?.stage === "confirm"
              ? "Waiting for approval before asking a bigger model."
              : payload.escalation?.stage === "select-cli"
                ? "Waiting for CLI selection."
                : payload.provider === "mock"
                  ? "Warning: reply came from the mock provider."
                  : payload.provider === "system"
                    ? "Warning: real model path failed."
                    : Array.isArray(payload.toolCalls) && payload.toolCalls.length > 0
                      ? "Reply used sandboxed workspace tools."
                      : payload.route.shouldEscalate
                        ? "Escalation path selected."
                        : "Handled on the local-first path."
        )

        if (operationRunning && payload.operation) {
          void monitorOperation(payload.operation)
          await Promise.all([loadHealth(), loadProviders()])
          return
        }

        await Promise.all([loadHealth(), loadProviders(), loadChatLogs()])
      } catch (error) {
        setChatMessages((current) => [
          ...current,
          {
            id: createMessageId("assistant"),
            role: "assistant",
            text: "smolBro hit an error before a provider responded.",
            tags: ["assistant", "interactive", "web"],
          },
        ])
        setRequestState(error instanceof Error ? error.message : "unknown request error")
      }
    },
    [
      finalizeAssistantMessage,
      loadChatLogs,
      loadHealth,
      loadProviders,
      messageValue,
      monitorOperation,
      pendingEscalation,
      resetLivePanels,
      scrollChatToBottom,
      streamMessage,
    ]
  )

  const handleMessageKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (
        event.key === "ArrowUp" &&
        !event.shiftKey &&
        !event.nativeEvent.isComposing &&
        messageHistory.length > 0 &&
        (messageHistoryIndex !== null || messageValue.length === 0)
      ) {
        event.preventDefault()
        const nextIndex =
          messageHistoryIndex === null
            ? messageHistory.length - 1
            : Math.max(0, messageHistoryIndex - 1)
        const nextMessage = messageHistory[nextIndex]

        setMessageHistoryIndex(nextIndex)
        setMessageValue(nextMessage)
        requestAnimationFrame(() => {
          setTextareaCaretToEnd(messageInputRef.current)
        })
        return
      }

      if (
        event.key === "ArrowDown" &&
        !event.shiftKey &&
        !event.nativeEvent.isComposing &&
        messageHistoryIndex !== null
      ) {
        event.preventDefault()

        if (messageHistoryIndex >= messageHistory.length - 1) {
          setMessageHistoryIndex(null)
          setMessageValue("")
          return
        }

        const nextIndex = messageHistoryIndex + 1
        const nextMessage = messageHistory[nextIndex]

        setMessageHistoryIndex(nextIndex)
        setMessageValue(nextMessage)
        requestAnimationFrame(() => {
          setTextareaCaretToEnd(messageInputRef.current)
        })
        return
      }

      if (slashSuggestions.length > 0) {
        if (event.key === "ArrowDown") {
          event.preventDefault()
          setSlashIndex((current) => (current + 1) % slashSuggestions.length)
          return
        }

        if (event.key === "ArrowUp") {
          event.preventDefault()
          setSlashIndex((current) => {
            return (current - 1 + slashSuggestions.length) % slashSuggestions.length
          })
          return
        }

        if (event.key === "Tab") {
          event.preventDefault()
          applySlashSuggestion()
          return
        }

        if (
          event.key === "Enter" &&
          !event.shiftKey &&
          !event.nativeEvent.isComposing &&
          slashQuery?.query !== slashSuggestions[slashIndex]?.insertText.trim()
        ) {
          event.preventDefault()
          applySlashSuggestion()
          return
        }
      }

      if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
        return
      }

      event.preventDefault()
      void handleMessageSubmit()
    },
    [
      applySlashSuggestion,
      handleMessageSubmit,
      messageHistory,
      messageHistoryIndex,
      messageValue.length,
      slashIndex,
      slashQuery?.query,
      slashSuggestions,
    ]
  )

  return (
    <div className="dark min-h-dvh bg-[radial-gradient(circle_at_top_left,rgba(252,211,77,0.18),transparent_24%),radial-gradient(circle_at_top_right,rgba(45,212,191,0.12),transparent_28%),linear-gradient(180deg,#09090b_0%,#0f1115_40%,#151821_100%)] text-zinc-100">
      <main className="flex h-dvh w-full flex-col gap-4 p-4">
        <header className="flex flex-col gap-4 rounded-[28px] border border-white/10 bg-black/20 p-4 shadow-[0_24px_100px_rgba(0,0,0,0.35)] backdrop-blur-xl md:flex-row md:items-end md:justify-between">
          <div className="space-y-2">
            <SectionLabel>Local-First Agent</SectionLabel>
            <h1 className="text-3xl font-semibold tracking-tight text-white md:text-4xl">
              smolBro
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">80 / 20 layout</Badge>
            <Badge variant="outline">Auto-scroll</Badge>
            <Button variant="outline" onClick={() => void handleRefresh()}>
              <RefreshCw />
              Refresh status
            </Button>
          </div>
        </header>

        <section className="grid min-h-0 flex-1 gap-4 xl:grid-cols-[minmax(0,4fr)_minmax(22rem,1fr)]">
          <Card className="flex h-full min-h-0 flex-col border-white/10 bg-black/25 shadow-[0_24px_80px_rgba(0,0,0,0.28)] backdrop-blur-xl">
            <CardHeader className="gap-4 border-b border-white/[0.08]">
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/[0.08] bg-white/5 px-3 py-3">
                  <div className="flex flex-wrap gap-2">
                    {CHAT_FILTER_DEFINITIONS.map((filter) => {
                      const visible = !hiddenChatTags.includes(filter.id)

                      return (
                        <Button
                          key={filter.id}
                          type="button"
                          variant={visible ? "default" : "outline"}
                          size="sm"
                          onClick={() => handleChatFilterToggle(filter.id)}
                          title={filter.description}
                        >
                          {filter.label}
                        </Button>
                      )
                    })}
                  </div>
                  <p className="max-w-xl text-xs leading-5 text-zinc-400">
                    {hiddenLabels.length > 0
                      ? `Hidden: ${hiddenLabels.join(", ")}.`
                      : "All tagged traffic is visible."}{" "}
                    {historyState.filteredCount > 0
                      ? `Filtered ${historyState.filteredCount} noisy log ${
                          historyState.filteredCount === 1 ? "entry" : "entries"
                        }.`
                      : ""}
                  </p>
                </div>
              </div>
            </CardHeader>

            <CardContent className="flex min-h-0 flex-1 flex-col gap-4">
              <div
                ref={chatLogRef}
                className="min-h-0 flex-1 space-y-4 overflow-y-auto rounded-[24px] border border-white/[0.08] bg-black/15 p-3"
              >
                {historyState.canLoadMore ? (
                  <div className="flex justify-center">
                    <Button variant="outline" onClick={() => void handleLoadMoreHistory()}>
                      Load {historyState.remaining} older messages
                    </Button>
                  </div>
                ) : null}

                {chatMessages.map((message) => (
                  <MessageBubble key={message.id} message={message} />
                ))}
              </div>

              <form onSubmit={(event) => void handleMessageSubmit(event)} className="relative">
                <Card className="border-white/10 bg-white/[0.06] py-3">
                  <CardHeader className="space-y-2">
                    <div className="flex items-center justify-between gap-3">
                      <div className="space-y-1">
                        <SectionLabel className="text-orange-200">Composer</SectionLabel>
                        <CardTitle className="text-base">Send a prompt</CardTitle>
                      </div>
                      <MessageSquareText className="size-4 text-orange-200" />
                    </div>
                    <CardDescription>
                      Enter sends. Shift+Enter adds a new line. Slash commands autocomplete.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <div className="relative">
                      <Textarea
                        ref={messageInputRef}
                        value={messageValue}
                        onChange={(event) => {
                          setSlashIndex(0)
                          setMessageHistoryIndex(null)
                          setMessageValue(event.target.value)
                        }}
                        onKeyDown={handleMessageKeyDown}
                        rows={6}
                        placeholder="What should smolBro help with?"
                        className="min-h-36 resize-none border-white/10 bg-black/25 text-sm text-zinc-100 placeholder:text-zinc-500"
                      />
                      {slashSuggestions.length > 0 && slashMenuPosition ? (
                        <Card
                          className="absolute z-10 w-[min(22rem,calc(100%-1.5rem))] border-white/10 bg-zinc-950/90 py-2 shadow-xl"
                          style={{
                            left: `${slashMenuPosition.left}px`,
                            top: `${slashMenuPosition.top}px`,
                          }}
                        >
                          <CardContent className="space-y-1">
                            {slashSuggestions.map((command, index) => (
                              <button
                                key={command.label}
                                type="button"
                                onMouseDown={(event) => {
                                  event.preventDefault()
                                  applySlashSuggestion(index)
                                }}
                                className={cn(
                                  "flex w-full flex-col items-start rounded-xl px-3 py-2 text-left transition-colors",
                                  index === slashIndex
                                    ? "bg-amber-300/15 text-white"
                                    : "hover:bg-white/5"
                                )}
                              >
                                <span className="text-sm font-medium text-zinc-100">
                                  {command.label}
                                </span>
                                <span className="text-xs leading-5 text-zinc-400">
                                  {command.description}
                                </span>
                              </button>
                            ))}
                          </CardContent>
                        </Card>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap gap-2">
                        {pendingEscalation ? (
                          <Badge variant="secondary">
                            {pendingEscalation.stage === "confirm"
                              ? "Waiting for escalation approval"
                              : "Waiting for CLI selection"}
                          </Badge>
                        ) : (
                          <Badge variant="outline">Local-first ready</Badge>
                        )}
                        <Badge variant="outline">Auto-scroll active</Badge>
                      </div>
                      <Button type="submit">
                        <Send />
                        Send
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              </form>
            </CardContent>
          </Card>

          <aside className="min-h-0 overflow-y-auto pr-1">
            <div className="space-y-4">
              <Card className="border-white/10 bg-black/25 backdrop-blur-xl">
                <CardHeader className="space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <div className="space-y-1">
                      <SectionLabel className="text-teal-200">Live stats</SectionLabel>
                      <CardTitle className="text-base">Current request</CardTitle>
                    </div>
                    <Waypoints className="size-4 text-teal-200" />
                  </div>
                  <CardDescription>{requestState}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="flex flex-wrap gap-2">
                    {statChips.length === 0 ? (
                      <Badge variant="secondary">Idle</Badge>
                    ) : (
                      statChips.map(([label, value]) => (
                        <Badge key={label} variant="outline" className="gap-1.5 px-2.5">
                          <span className="text-zinc-400">{label}:</span>
                          <span className="text-zinc-100">{formatStatValue(label, value)}</span>
                        </Badge>
                      ))
                    )}
                  </div>
                  {pendingEscalation ? (
                    <Badge variant="secondary">
                      {pendingEscalation.stage === "confirm"
                        ? "Escalation approval pending"
                        : "CLI selection pending"}
                    </Badge>
                  ) : null}
                </CardContent>
              </Card>

              <Card className="border-white/10 bg-black/25 backdrop-blur-xl">
                <CardHeader className="space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <div className="space-y-1">
                      <SectionLabel className="text-emerald-200">Thinking</SectionLabel>
                      <CardTitle className="text-base">Reasoning feed</CardTitle>
                    </div>
                    <BrainCircuit className="size-4 text-emerald-200" />
                  </div>
                  <CardDescription>{thinkingState}</CardDescription>
                </CardHeader>
                <CardContent>
                  <div
                    ref={thinkingLogRef}
                    className="max-h-72 min-h-32 overflow-y-auto overflow-x-hidden rounded-2xl border border-white/[0.08] bg-black/25 p-3 font-mono text-xs leading-6 text-emerald-100/90"
                  >
                    {thinkingText.trim() ? (
                      <pre className="whitespace-pre-wrap break-words">{thinkingText}</pre>
                    ) : (
                      <p className="text-zinc-500">
                        Reasoning appears here when the provider exposes a thinking
                        stream or when it can be extracted from the final reply.
                      </p>
                    )}
                  </div>
                </CardContent>
              </Card>

              {runtimeWarning ? (
                <Alert variant="destructive" className="border-red-500/40 bg-red-950/30">
                  <ShieldAlert />
                  <AlertTitle>Runtime warning</AlertTitle>
                  <AlertDescription>{runtimeWarning}</AlertDescription>
                </Alert>
              ) : null}

              <Card className="border-white/10 bg-black/25 backdrop-blur-xl">
                <CardHeader className="space-y-2">
                  <SectionLabel>Model strategy</SectionLabel>
                  <CardTitle>{strategy?.primaryModel ?? "Loading..."}</CardTitle>
                  <CardDescription>
                    {strategy
                      ? `${strategy.primaryQuantization} via ${strategy.runtime}`
                      : "Fetching strategy..."}
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-2">
                  {(strategy?.reasoning ?? []).map((reason) => (
                    <div
                      key={reason}
                      className="rounded-2xl border border-white/[0.08] bg-white/5 px-4 py-3 text-sm text-zinc-300"
                    >
                      {reason}
                    </div>
                  ))}
                </CardContent>
              </Card>

              <Card className="border-white/10 bg-black/25 backdrop-blur-xl">
                <CardHeader className="space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <div className="space-y-1">
                      <SectionLabel>Workspace snapshot</SectionLabel>
                      <CardTitle className="text-base">Backend state</CardTitle>
                    </div>
                    <Cpu className="size-4 text-teal-200" />
                  </div>
                </CardHeader>
                <CardContent className="grid gap-3 sm:grid-cols-2 xl:grid-cols-1">
                  <div className="rounded-2xl border border-white/[0.08] bg-white/5 p-4">
                    <p className="text-xs uppercase tracking-[0.24em] text-zinc-500">Providers</p>
                    <p className="mt-2 text-3xl font-semibold text-white">
                      {Object.keys(providers).length}
                    </p>
                  </div>
                  <div className="rounded-2xl border border-white/[0.08] bg-white/5 p-4">
                    <p className="text-xs uppercase tracking-[0.24em] text-zinc-500">Memories</p>
                    <p className="mt-2 text-3xl font-semibold text-white">{memories.length}</p>
                  </div>
                  <div className="rounded-2xl border border-white/[0.08] bg-white/5 p-4">
                    <p className="text-xs uppercase tracking-[0.24em] text-zinc-500">Jobs</p>
                    <p className="mt-2 text-3xl font-semibold text-white">{jobs.length}</p>
                  </div>
                  <div className="rounded-2xl border border-white/[0.08] bg-white/5 p-4">
                    <p className="text-xs uppercase tracking-[0.24em] text-zinc-500">
                      Recent runs
                    </p>
                    <p className="mt-2 text-3xl font-semibold text-white">{jobRuns.length}</p>
                  </div>
                </CardContent>
              </Card>

              <Card className="border-white/10 bg-black/25 backdrop-blur-xl">
                <CardHeader className="space-y-2">
                  <SectionLabel>Providers</SectionLabel>
                  <CardTitle className="text-base">Reachability</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  {Object.entries(providers).length === 0 ? (
                    <p className="text-sm text-zinc-400">
                      Provider statuses will appear here after the refresh cycle completes.
                    </p>
                  ) : (
                    Object.entries(providers).map(([key, provider]) => (
                      <ProviderCard key={key} providerKey={key} provider={provider} />
                    ))
                  )}
                </CardContent>
              </Card>

              <Card className="border-white/10 bg-black/25 backdrop-blur-xl">
                <CardHeader className="space-y-2">
                  <SectionLabel>Runtime status</SectionLabel>
                  <CardTitle className="text-base">Server</CardTitle>
                  <CardDescription>Current `/health` payload.</CardDescription>
                </CardHeader>
                <CardContent>
                  <pre className="overflow-x-auto rounded-2xl border border-white/[0.08] bg-black/25 p-4 text-xs leading-6 text-zinc-300">
                    {healthText}
                  </pre>
                </CardContent>
              </Card>

              <Card className="border-white/10 bg-black/25 backdrop-blur-xl">
                <CardHeader className="space-y-2">
                  <SectionLabel>Memories</SectionLabel>
                  <CardTitle className="text-base">Store a durable note</CardTitle>
                  <CardDescription>{memoryState}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <form className="space-y-4" onSubmit={(event) => void handleMemorySubmit(event)}>
                    <div className="grid gap-3">
                      <Input
                        value={memoryKind}
                        onChange={(event) => setMemoryKind(event.target.value)}
                        placeholder="kind (default: note)"
                        className="border-white/10 bg-black/25"
                      />
                      <Input
                        value={memoryTags}
                        onChange={(event) => setMemoryTags(event.target.value)}
                        placeholder="optional tags, comma separated"
                        className="border-white/10 bg-black/25"
                      />
                    </div>

                    <div className="grid gap-3">
                      <div className="space-y-2">
                        <p className="text-xs font-medium tracking-[0.2em] text-zinc-500 uppercase">
                          Priority
                        </p>
                        <Select value={memoryPriority} onValueChange={setMemoryPriority}>
                          <SelectTrigger className="w-full border-white/10 bg-black/25">
                            <SelectValue placeholder="Priority" />
                          </SelectTrigger>
                          <SelectContent>
                            {["0", "1", "2", "3", "4", "5"].map((value) => (
                              <SelectItem key={value} value={value}>
                                {value}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <label className="flex items-center gap-3 rounded-2xl border border-white/[0.08] bg-black/15 px-4 py-3 text-sm text-zinc-300">
                        <Checkbox
                          checked={memoryPinned}
                          onCheckedChange={(checked) => setMemoryPinned(checked === true)}
                        />
                        Pin this memory for context retrieval
                      </label>
                    </div>

                    <Textarea
                      value={memoryContent}
                      onChange={(event) => setMemoryContent(event.target.value)}
                      rows={4}
                      placeholder="Add a durable memory or preference."
                      className="border-white/10 bg-black/25"
                    />

                    <Button type="submit">Save memory</Button>
                  </form>

                  <div className="space-y-3">
                    {memories.length === 0 ? (
                      <Card className="border-white/10 bg-white/5 py-3">
                        <CardContent className="text-sm text-zinc-400">
                          No memories yet. Store a note or preference to make the layer visible.
                        </CardContent>
                      </Card>
                    ) : (
                      memories.map((memory) => (
                        <Card key={memory.id} className="border-white/10 bg-white/5 py-3">
                          <CardHeader className="space-y-2">
                            <div className="flex items-center justify-between gap-3">
                              <CardTitle>{memory.kind}</CardTitle>
                              {memory.pinned ? <Badge variant="secondary">Pinned</Badge> : null}
                            </div>
                            <CardDescription>{formatMemoryMeta(memory)}</CardDescription>
                          </CardHeader>
                          <CardContent className="space-y-2">
                            <p className="whitespace-pre-wrap text-sm leading-6 text-zinc-200">
                              {memory.content}
                            </p>
                            <p className="text-xs text-zinc-500">
                              Updated {new Date(memory.updatedAt).toLocaleString()}
                            </p>
                          </CardContent>
                        </Card>
                      ))
                    )}
                  </div>
                </CardContent>
              </Card>

              <Card className="border-white/10 bg-black/25 backdrop-blur-xl">
                <CardHeader className="space-y-2">
                  <SectionLabel>Scheduler</SectionLabel>
                  <CardTitle className="text-base">Create a job</CardTitle>
                  <CardDescription>{jobState}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <form className="space-y-4" onSubmit={(event) => void handleJobSubmit(event)}>
                    <Input
                      value={jobName}
                      onChange={(event) => setJobName(event.target.value)}
                      placeholder="job name"
                      className="border-white/10 bg-black/25"
                    />
                    <Textarea
                      value={jobPrompt}
                      onChange={(event) => setJobPrompt(event.target.value)}
                      rows={4}
                      placeholder="Prompt to run on every scheduled execution."
                      className="border-white/10 bg-black/25"
                    />
                    <Input
                      value={jobInterval}
                      onChange={(event) => setJobInterval(event.target.value)}
                      type="number"
                      min="1"
                      step="1"
                      className="border-white/10 bg-black/25"
                    />
                    <Button type="submit">Create job</Button>
                  </form>

                  <div className="space-y-3">
                    {jobs.length === 0 ? (
                      <Card className="border-white/10 bg-white/5 py-3">
                        <CardContent className="text-sm text-zinc-400">
                          No jobs yet. Create one to start the scheduler loop.
                        </CardContent>
                      </Card>
                    ) : (
                      jobs.map((job) => (
                        <Card key={job.id} className="border-white/10 bg-white/5 py-3">
                          <CardHeader className="space-y-2">
                            <div className="flex items-center justify-between gap-3">
                              <CardTitle>{job.name}</CardTitle>
                              <Badge variant={job.active ? "secondary" : "outline"}>
                                {job.active ? "Active" : "Stopped"}
                              </Badge>
                            </div>
                            <CardDescription>
                              {job.intervalSeconds}s interval • Next run{" "}
                              {new Date(job.nextRunAt).toLocaleString()}
                            </CardDescription>
                          </CardHeader>
                          <CardContent className="space-y-3">
                            <p className="whitespace-pre-wrap text-sm leading-6 text-zinc-200">
                              {job.prompt}
                            </p>
                            <p className="text-xs text-zinc-500">
                              {job.lastStatus
                                ? `Last status: ${job.lastStatus}`
                                : "Never run"}
                            </p>
                            <div className="flex flex-wrap gap-2">
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => void handleRunJob(job)}
                              >
                                Run now
                              </Button>
                              <Button
                                variant="secondary"
                                size="sm"
                                onClick={() => void handleToggleJob(job)}
                              >
                                {job.active ? "Stop" : "Start"}
                              </Button>
                              <Button
                                variant="destructive"
                                size="sm"
                                onClick={() => setDeleteTarget(job)}
                              >
                                Delete
                              </Button>
                            </div>
                          </CardContent>
                        </Card>
                      ))
                    )}
                  </div>

                  <div className="space-y-3">
                    <div className="flex items-center gap-2">
                      <CalendarClock className="size-4 text-zinc-400" />
                      <p className="text-sm font-medium text-zinc-300">Recent runs</p>
                    </div>
                    {jobRuns.slice(0, 5).length === 0 ? (
                      <Card className="border-white/10 bg-white/5 py-3">
                        <CardContent className="text-sm text-zinc-400">
                          No job runs yet. Completed runs will appear here.
                        </CardContent>
                      </Card>
                    ) : (
                      jobRuns.slice(0, 5).map((jobRun) => (
                        <Card key={jobRun.id} className="border-white/10 bg-white/5 py-3">
                          <CardHeader className="space-y-2">
                            <div className="flex items-center justify-between gap-3">
                              <CardTitle>Run #{jobRun.id}</CardTitle>
                              <Badge variant="outline">{jobRun.status}</Badge>
                            </div>
                            <CardDescription>Job {jobRun.jobId}</CardDescription>
                          </CardHeader>
                          <CardContent className="text-sm text-zinc-300">
                            {jobRun.resultPreview || jobRun.error || "No output"}
                          </CardContent>
                        </Card>
                      ))
                    )}
                  </div>
                </CardContent>
              </Card>
            </div>
          </aside>
        </section>
      </main>

      <Sheet open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <SheetContent
          side="bottom"
          className="border-white/10 bg-[#111318]/[0.98] text-zinc-100 sm:max-w-none"
        >
          <SheetHeader>
            <SheetTitle>Delete scheduled job?</SheetTitle>
            <SheetDescription>
              {deleteTarget
                ? `Delete "${deleteTarget.name}" and its run history?`
                : "Delete this job and its run history?"}
            </SheetDescription>
          </SheetHeader>
          <div className="flex flex-wrap justify-end gap-2 p-4 pt-0">
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => deleteTarget && void handleDeleteJob(deleteTarget)}
            >
              Delete job
            </Button>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  )
}

export default App
