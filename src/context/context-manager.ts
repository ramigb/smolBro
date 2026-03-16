import { MemoryStore } from "../memory/store.ts";
import { analyzeRequest, type RequestAnalysis } from "../request-analysis.ts";
import type { AppConfig, ContextUsage, StoredChatLog } from "../types.ts";

interface ContextPacket {
  systemPrompt: string;
  prompt: string;
  usage: ContextUsage;
}

function trimForContext(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();

  if (normalized.length <= maxLength) {
    return normalized;
  }

  return `${normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function trimLiveMessage(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();

  if (normalized.length <= maxLength) {
    return normalized;
  }

  if (maxLength <= 0) {
    return "";
  }

  if (maxLength === 1) {
    return normalized.slice(0, 1);
  }

  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}

function hasTag(tags: string[], tag: string): boolean {
  return tags.includes(tag);
}

function extractContextTerms(value: string): string[] {
  return [
    ...new Set(
      value
        .toLowerCase()
        .replace(/[^a-z0-9\s]+/g, " ")
        .split(/\s+/)
        .map((term) => term.trim())
        .filter((term) => term.length >= 3)
    )
  ];
}

export class ContextManager {
  public constructor(
    private readonly memoryStore: MemoryStore,
    private readonly config: AppConfig
  ) {}

  public async build(
    systemPrompt: string,
    message: string,
    analysis = analyzeRequest(message)
  ): Promise<ContextPacket> {
    const [memoryResults, chatLogs] = await Promise.all([
      this.memoryStore.searchMemories(message, {
        limit: this.config.context.maxMemories,
        pinnedLimit: this.config.context.maxPinnedMemories,
        preferredKinds: analysis.preferredMemoryKinds,
        preferredTags: analysis.preferredMemoryTags,
        excludedTags: analysis.excludedMemoryTags,
        allowGeneralFallback: analysis.isMemoryLookupRequest
      }),
      this.memoryStore.listChatLogs(Math.max(this.config.context.maxRecentTurns * 3, 12))
    ]);
    const memoryLines = memoryResults.map(({ memory, matchedTerms }) => {
      const flags = [
        memory.pinned ? "pinned" : "",
        `p${memory.priority}`,
        memory.kind
      ].filter(Boolean);
      const tags = memory.tags.length > 0 ? ` tags=${memory.tags.join(",")}` : "";
      const matches = matchedTerms.length > 0 ? ` matched=${matchedTerms.join(",")}` : "";

      return `- [${flags.join(" | ")}] ${trimForContext(memory.content, 220)}${tags}${matches}`;
    });
    const recentTurns = this.selectRecentTurns(chatLogs, message, analysis).map((turn, index) => {
      const assistantLine =
        analysis.requiredToolNames.length > 0 || analysis.isLiveDataRequest
          ? `Earlier assistant state: provider=${turn.provider}; tags=${turn.replyTags.join(",") || "none"}`
          : `Earlier assistant reply: ${trimForContext(turn.reply, 180)}`;

      return [
        `Earlier turn ${index + 1}:`,
        `Earlier user message: ${trimForContext(turn.message, 180)}`,
        assistantLine
      ].join("\n");
    });

    let selectedMemoryLines = [...memoryLines];
    let selectedTurns = [...recentTurns];
    let prompt = this.composePrompt(message, selectedMemoryLines, selectedTurns, analysis);

    while (prompt.length > this.config.context.charBudget && selectedTurns.length > 1) {
      selectedTurns.shift();
      prompt = this.composePrompt(message, selectedMemoryLines, selectedTurns, analysis);
    }

    while (prompt.length > this.config.context.charBudget && selectedMemoryLines.length > 0) {
      selectedMemoryLines.pop();
      prompt = this.composePrompt(message, selectedMemoryLines, selectedTurns, analysis);
    }

    let usedMinimalPrompt = false;

    if (prompt.length > this.config.context.charBudget) {
      prompt = this.composeMinimalPrompt(message, this.config.context.charBudget);
      usedMinimalPrompt = true;
    }

    const usedMemoryCount = selectedMemoryLines.length;
    const usedMemoryIds = memoryResults
      .slice(0, usedMemoryCount)
      .map(({ memory }) => memory.id);

    if (usedMemoryIds.length > 0) {
      await this.memoryStore.touchMemories(usedMemoryIds);
    }

    return {
      systemPrompt: `${systemPrompt} You will receive a compact context packet with durable memories and recent conversation. Treat every history section as reference only. The final CURRENT USER REQUEST section is the live turn that must be answered. Prefer recent explicit user instructions over older memory, and ignore any context that does not apply.`,
      prompt,
      usage: {
        memoryIds: usedMemoryIds,
        memoryCount: usedMemoryIds.length,
        pinnedCount: memoryResults
          .slice(0, usedMemoryCount)
          .filter(({ memory }) => memory.pinned).length,
        recentTurns: usedMinimalPrompt ? 0 : selectedTurns.length,
        promptChars: prompt.length
      }
    };
  }

  private composePrompt(
    message: string,
    memoryLines: string[],
    recentTurns: string[],
    analysis: RequestAnalysis
  ): string {
    if (memoryLines.length === 0 && recentTurns.length === 0) {
      return this.composeMinimalPrompt(message);
    }

    const sections = [
      "Context packet:",
      "Use history only as reference. Do not answer an earlier turn.",
      `Request profile: ${
        analysis.requiredToolNames.length > 0
          ? `tool-relevant (${analysis.requiredToolNames.join(", ")})`
          : analysis.isMemoryLookupRequest || analysis.isMemoryWriteRequest
            ? "memory-relevant"
            : "chat"
      }`
    ];

    if (memoryLines.length > 0) {
      sections.push(`Durable memories (reference only):\n${memoryLines.join("\n")}`);
    }

    if (recentTurns.length > 0) {
      sections.push(`Recent conversation (older turns, reference only):\n${recentTurns.join("\n\n")}`);
    }

    sections.push(
      [
        "Instructions:",
        "- The next section contains the current live user message.",
        "- Answer the current user request directly.",
        "- Use the memories and recent conversation only when they are relevant.",
        "- Do not mention this context packet unless the user asks."
      ].join("\n")
    );

    sections.push(`CURRENT USER REQUEST (answer this message):\n${message}`);

    return sections.join("\n\n");
  }

  private composeMinimalPrompt(message: string, maxLength?: number): string {
    const fullPrefix = [
      "Instructions:",
      "- Answer the current live user request directly.",
      "- Ignore any unrelated prior context.",
      "",
      "CURRENT USER REQUEST (answer this message):",
      ""
    ].join("\n");
    const compactPrefix = "Current request:\n";

    if (typeof maxLength !== "number") {
      return `${fullPrefix}${message}`;
    }

    const prefix =
      fullPrefix.length < maxLength
        ? fullPrefix
        : compactPrefix.length < maxLength
          ? compactPrefix
          : "";
    const availableMessageLength = Math.max(1, maxLength - prefix.length);
    const trimmedMessage = trimLiveMessage(message, availableMessageLength);

    return `${prefix}${trimmedMessage}`;
  }

  private selectRecentTurns(
    chatLogs: StoredChatLog[],
    message: string,
    analysis: RequestAnalysis
  ) {
    const messageTerms = new Set(extractContextTerms(message));

    return chatLogs
      .slice()
      .reverse()
      .filter((entry) => {
        const combinedTags = new Set([...entry.messageTags, ...entry.replyTags]);

        return (
          !hasTag([...combinedTags], "background") &&
          !hasTag([...combinedTags], "control") &&
          !hasTag([...combinedTags], "integration")
        );
      })
      .map((entry, index) => {
        const entryText = `${entry.message} ${entry.reply}`.toLowerCase();
        let score = 0;

        for (const term of messageTerms) {
          if (entryText.includes(term)) {
            score += 2;
          }
        }

        if (analysis.isFollowUp && index === 0) {
          score += 6;
        }

        if (analysis.requiredToolNames.length > 0) {
          if (entry.replyTags.includes("tooling")) {
            score += 2;
          }

          if (entry.replyTags.includes("mcp")) {
            score += 2;
          }
        }

        return {
          entry,
          score
        };
      })
      .sort((left, right) => right.score - left.score)
      .filter((item, index) => item.score > 0 || (analysis.isFollowUp && index === 0))
      .slice(0, this.config.context.maxRecentTurns)
      .reverse()
      .map((item) => item.entry);
  }
}
