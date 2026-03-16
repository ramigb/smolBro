import { buildGenerationStats, extractModelOutput } from "./provider-output.ts";
import type {
  GenerateOptions,
  ModelProvider,
  ProviderResult,
  ProviderStatus,
  StreamGenerateCallbacks
} from "../types.ts";

interface OpenAICompatibleResponse {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string;
      reasoning_content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

interface OpenAICompatibleStreamChunk {
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

export class RemoteApiProvider implements ModelProvider {
  public readonly name = "remote-api";

  public constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string
  ) {}

  public isConfigured(): boolean {
    return this.baseUrl.length > 0 && this.apiKey.length > 0 && this.model.length > 0;
  }

  private formatProbeError(error: unknown): string {
    if (!(error instanceof Error)) {
      return "unknown remote API probe error";
    }

    if (error.name === "TimeoutError") {
      return `remote API probe timed out for ${this.baseUrl}`;
    }

    return error.message;
  }

  public async getStatus(): Promise<ProviderStatus> {
    if (!this.isConfigured()) {
      return {
        name: this.name,
        model: this.model,
        configured: false,
        reachable: false,
        modelAvailable: false,
        details: ["set remote API base URL, API key, and model to enable remote escalation"]
      };
    }

    const endpoint = `${this.baseUrl.replace(/\/$/, "")}/models`;

    try {
      const response = await fetch(endpoint, {
        method: "GET",
        headers: {
          authorization: `Bearer ${this.apiKey}`
        },
        signal: AbortSignal.timeout(5000)
      });

      if (!response.ok) {
        return {
          name: this.name,
          model: this.model,
          configured: true,
          reachable: false,
          modelAvailable: false,
          details: [`remote API probe failed with status ${response.status}`]
        };
      }

      return {
        name: this.name,
        model: this.model,
        configured: true,
        reachable: true,
        modelAvailable: true,
        details: ["remote API responded to model probe"]
      };
    } catch (error) {
      return {
        name: this.name,
        model: this.model,
        configured: true,
        reachable: false,
        modelAvailable: false,
        details: [this.formatProbeError(error)]
      };
    }
  }

  public async generate(options: GenerateOptions): Promise<ProviderResult> {
    const endpoint = `${this.baseUrl.replace(/\/$/, "")}/chat/completions`;
    const startedAt = Date.now();

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`
        },
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify({
          model: this.model,
          messages: [
            {
              role: "system",
              content: options.systemPrompt
            },
            {
              role: "user",
              content: options.prompt
            }
          ]
        })
      });

      if (!response.ok) {
        return {
          ok: false,
          provider: this.name,
          model: this.model,
          output: "",
          error: `remote api request failed with status ${response.status}`
        };
      }

      const payload = (await response.json()) as OpenAICompatibleResponse;
      const content = payload.choices?.[0]?.message?.content?.trim() ?? "";
      const reasoning = payload.choices?.[0]?.message?.reasoning_content?.trim() ?? "";
      const extracted = extractModelOutput(content);
      const thinking = [reasoning, extracted.thinking].filter(Boolean).join("\n\n").trim();
      const completedAt = Date.now();

      return {
        ok: true,
        provider: this.name,
        model: this.model,
        output: extracted.answer,
        thinking,
        capabilities: {
          streaming: true,
          thinking: Boolean(thinking)
        },
        stats: buildGenerationStats({
          streamMode: "none",
          startedAt,
          completedAt,
          characters: extracted.answer.length,
          usage: payload.usage,
          finishReason: payload.choices?.[0]?.finish_reason ?? undefined
        })
      };
    } catch (error) {
      return {
        ok: false,
        provider: this.name,
        model: this.model,
        output: "",
        error: error instanceof Error ? error.message : "unknown remote api error"
      };
    }
  }

  public async streamGenerate(
    options: GenerateOptions,
    callbacks: StreamGenerateCallbacks
  ): Promise<ProviderResult> {
    const endpoint = `${this.baseUrl.replace(/\/$/, "")}/chat/completions`;
    const startedAt = Date.now();

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`
        },
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify({
          stream: true,
          stream_options: {
            include_usage: true
          },
          model: this.model,
          messages: [
            {
              role: "system",
              content: options.systemPrompt
            },
            {
              role: "user",
              content: options.prompt
            }
          ]
        })
      });

      if (!response.ok) {
        const errorBody = await response.text();
        throw new Error(errorBody.trim() || `remote api request failed with status ${response.status}`);
      }

      if (!response.body) {
        throw new Error("remote API returned an empty streaming body");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let output = "";
      let thinking = "";
      let firstTokenAt: number | null = null;
      let chunkCount = 0;
      let finishReason = "";
      let usage: OpenAICompatibleStreamChunk["usage"];

      const flushEvent = async (eventPayload: string) => {
        const trimmed = eventPayload.trim();

        if (!trimmed || trimmed === "[DONE]") {
          return;
        }

        const chunk = JSON.parse(trimmed) as OpenAICompatibleStreamChunk;
        const choice = chunk.choices?.[0];
        const content = choice?.delta?.content ?? "";
        const reasoningChunk = this.readReasoningDelta(choice?.delta);

        if (content || reasoningChunk) {
          chunkCount += 1;

          if (firstTokenAt === null) {
            firstTokenAt = Date.now();
          }
        }

        if (reasoningChunk) {
          thinking += reasoningChunk;
          await callbacks.onThinking?.(reasoningChunk);
        }

        if (content) {
          output += content;
          await callbacks.onText?.(content);
        }

        if (chunk.usage) {
          usage = chunk.usage;
        }

        if (choice?.finish_reason) {
          finishReason = choice.finish_reason;
        }

        await callbacks.onStats?.({
          elapsedMs: Date.now() - startedAt,
          chunks: chunkCount,
          characters: output.length
        });
      };

      while (true) {
        const { done, value } = await reader.read();

        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });

        while (buffer.includes("\n\n")) {
          const boundary = buffer.indexOf("\n\n");
          const rawEvent = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLines = rawEvent
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart());

          if (dataLines.length > 0) {
            await flushEvent(dataLines.join("\n"));
          }
        }
      }

      buffer += decoder.decode();

      if (buffer.trim()) {
        const dataLines = buffer
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart());

        if (dataLines.length > 0) {
          await flushEvent(dataLines.join("\n"));
        }
      }

      const extracted = extractModelOutput(output);
      const completedAt = Date.now();
      const finalThinking = [thinking, extracted.thinking].filter(Boolean).join("\n\n").trim();

      return {
        ok: true,
        provider: this.name,
        model: this.model,
        output: extracted.answer,
        thinking: finalThinking,
        capabilities: {
          streaming: true,
          thinking: Boolean(finalThinking)
        },
        stats: buildGenerationStats({
          streamMode: "live",
          startedAt,
          firstTokenAt,
          completedAt,
          chunks: chunkCount,
          characters: extracted.answer.length,
          usage,
          finishReason: finishReason || undefined
        })
      };
    } catch (error) {
      return {
        ok: false,
        provider: this.name,
        model: this.model,
        output: "",
        error: error instanceof Error ? error.message : "unknown remote api error"
      };
    }
  }

  private readReasoningDelta(
    delta:
      | {
          reasoning?: string | null;
          reasoning_content?: string | null;
        }
      | undefined
  ): string {
    if (!delta) {
      return "";
    }

    if (typeof delta.reasoning_content === "string") {
      return delta.reasoning_content;
    }

    if (typeof delta.reasoning === "string") {
      return delta.reasoning;
    }

    return "";
  }
}
