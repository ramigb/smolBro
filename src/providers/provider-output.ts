import type { GenerationStats, ModelCapabilities } from "../types.ts";

interface UsagePayload {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface ExtractedModelOutput {
  answer: string;
  thinking: string;
  capabilities: ModelCapabilities;
}

export function extractModelOutput(rawContent: string): ExtractedModelOutput {
  const normalized = rawContent.trim();
  const thinkingBlocks = [...normalized.matchAll(/<think>([\s\S]*?)<\/think>/gi)]
    .map((match) => match[1]?.trim() ?? "")
    .filter(Boolean);
  const answer = normalized.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

  return {
    answer,
    thinking: thinkingBlocks.join("\n\n").trim(),
    capabilities: {
      streaming: false,
      thinking: thinkingBlocks.length > 0
    }
  };
}

export function buildGenerationStats(options: {
  streamMode: GenerationStats["streamMode"];
  startedAt: number;
  firstTokenAt?: number | null;
  completedAt?: number;
  chunks?: number;
  characters?: number;
  usage?: UsagePayload;
  finishReason?: string;
}): GenerationStats {
  const completedAt = options.completedAt ?? Date.now();
  const elapsedMs = Math.max(0, completedAt - options.startedAt);
  const completionTokens = options.usage?.completion_tokens;
  const characters = options.characters ?? 0;

  return {
    streamMode: options.streamMode,
    startedAt: new Date(options.startedAt).toISOString(),
    completedAt: new Date(completedAt).toISOString(),
    elapsedMs,
    ttftMs:
      typeof options.firstTokenAt === "number"
        ? Math.max(0, options.firstTokenAt - options.startedAt)
        : undefined,
    chunks: options.chunks,
    characters,
    promptTokens: options.usage?.prompt_tokens,
    completionTokens,
    totalTokens: options.usage?.total_tokens,
    tokensPerSecond:
      completionTokens && elapsedMs > 0 ? Number(((completionTokens * 1000) / elapsedMs).toFixed(2)) : undefined,
    charactersPerSecond:
      characters > 0 && elapsedMs > 0 ? Number(((characters * 1000) / elapsedMs).toFixed(2)) : undefined,
    finishReason: options.finishReason
  };
}
