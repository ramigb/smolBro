import { spawn, type ChildProcess } from "node:child_process";
import {
  access,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { createDebugLogger } from "../debug.ts";
import { buildGenerationStats, extractModelOutput } from "./provider-output.ts";
import type {
  AppConfig,
  ChatMessage,
  GenerateOptions,
  ModelProvider,
  ProviderResult,
  ProviderStatus,
  StreamGenerateCallbacks,
  ToolCapableChatOptions,
  ToolCapableChatResult,
  ToolCallRequest
} from "../types.ts";

interface BuiltInModel {
  id: string;
  label: string;
  aliases: string[];
  huggingFaceRepo: string;
  huggingFaceFile: string;
}

interface LocalModelManifestEntry {
  id: string;
  label: string;
  aliases: string[];
  source: "catalog" | "custom";
  huggingFaceRepo: string;
  huggingFaceFile: string;
  path: string;
  installedAt: string;
  sizeBytes?: number;
}

interface OpenAIModelsResponse {
  data?: Array<{
    id?: string;
  }>;
}

interface HuggingFaceModelInfoResponse {
  siblings?: Array<{
    rfilename?: string;
  }>;
}

interface OpenAIChatCompletionResponse {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | Array<{ type?: string; text?: string }> | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: {
          name?: string;
          arguments?: string | Record<string, unknown>;
        };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: {
    message?: string;
  };
}

interface OpenAIStreamChunk {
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

interface ProbeResult {
  ok: boolean;
  modelIds: string[];
  error?: string;
}

const BUILTIN_MODELS: BuiltInModel[] = [
  {
    id: "qwen3:1.7b",
    label: "Qwen3 1.7B",
    aliases: ["qwen3:1.7b", "qwen3-1.7b", "qwen3-1.7b-q8_0", "Qwen3-1.7B-Q8_0.gguf"],
    huggingFaceRepo: "Qwen/Qwen3-1.7B-GGUF",
    huggingFaceFile: "Qwen3-1.7B-Q8_0.gguf"
  },
  {
    id: "qwen3:0.6b",
    label: "Qwen3 0.6B",
    aliases: ["qwen3:0.6b", "qwen3-0.6b", "qwen3-0.6b-q8_0", "Qwen3-0.6B-Q8_0.gguf"],
    huggingFaceRepo: "Qwen/Qwen3-0.6B-GGUF",
    huggingFaceFile: "Qwen3-0.6B-Q8_0.gguf"
  }
];

export class LlamaCppProvider implements ModelProvider {
  public readonly name = "llama.cpp";

  private readonly logger: ReturnType<typeof createDebugLogger>;

  private childProcess: ChildProcess | null = null;

  private startPromise: Promise<void> | null = null;

  private pendingRestart = false;

  private activeModelId = "";

  private activeModelPath = "";

  private lastRuntimeError = "";

  private readonly runtimeLogTail: string[] = [];

  private readonly intentionalExitPids = new Set<number>();

  public constructor(
    private readonly runtime: AppConfig["localRuntime"],
    private model: string,
    private readonly port: number
  ) {
    this.logger = createDebugLogger(`provider:llama.cpp:${port}`);
    process.once("exit", () => {
      if (this.childProcess?.pid) {
        this.childProcess.kill("SIGTERM");
      }
    });
  }

  public isConfigured(): boolean {
    return this.runtime.host.length > 0 && this.port > 0 && this.model.trim().length > 0;
  }

  public getModel(): string {
    return this.model;
  }

  public async getRuntimeModelIds(): Promise<string[]> {
    const probeResult = await this.probeRuntime();
    return probeResult.ok ? probeResult.modelIds : [];
  }

  public setModel(model: string): void {
    const nextModel = model.trim();

    if (nextModel && nextModel !== this.model) {
      this.pendingRestart = true;
    }

    this.model = nextModel;
  }

  public async getStatus(): Promise<ProviderStatus> {
    if (!this.isConfigured()) {
      return {
        name: this.name,
        model: this.model,
        configured: false,
        reachable: false,
        modelAvailable: false,
        details: ["set a local model name and llama.cpp runtime settings to enable the local provider"]
      };
    }

    const installedResult = await this.listInstalledModels();
    const resolvedModel = this.resolveInstalledModel(this.model, installedResult.models);

    if (!resolvedModel) {
      return {
        name: this.name,
        model: this.model,
        configured: true,
        reachable: false,
        modelAvailable: false,
        details: [
          `model "${this.model}" is not installed locally`,
          "use /model install <name> to download it from Hugging Face"
        ]
      };
    }

    if (!(await this.binaryExists())) {
      return {
        name: this.name,
        model: this.model,
        configured: true,
        reachable: false,
        modelAvailable: true,
        details: [`llama.cpp binary not found at ${this.getBinaryPath()}`, "run npm run llama:build"]
      };
    }

    try {
      const runtimeReady = await this.ensureRuntimeStarted();

      if (runtimeReady) {
        return {
          name: this.name,
          model: this.model,
          configured: true,
          reachable: true,
          modelAvailable: true,
          details: [
            `model "${resolvedModel}" is installed locally`,
            `runtime available at ${this.getBaseUrl()}`
          ]
        };
      }

      return {
        name: this.name,
        model: this.model,
        configured: true,
        reachable: false,
        modelAvailable: true,
        details: [
          `model "${resolvedModel}" is installed locally`,
          `runtime is starting at ${this.getBaseUrl()}`
        ]
      };
    } catch (error) {
      return {
        name: this.name,
        model: this.model,
        configured: true,
        reachable: false,
        modelAvailable: true,
        details: [this.formatRuntimeError(error)]
      };
    }
  }

  public async listInstalledModels(): Promise<{
    ok: boolean;
    models: string[];
    error?: string;
  }> {
    try {
      const entries = await this.listInstalledEntries();

      return {
        ok: true,
        models: entries.map((entry) => entry.id).sort((left, right) => left.localeCompare(right))
      };
    } catch (error) {
      return {
        ok: false,
        models: [],
        error: this.formatRuntimeError(error)
      };
    }
  }

  public async installModel(
    requestedModel: string,
    onProgress?: (message: string) => void | Promise<void>
  ): Promise<{
    ok: boolean;
    status: string;
    error?: string;
  }> {
    let target: LocalModelManifestEntry | null;

    try {
      target = await this.resolveInstallTarget(requestedModel);
    } catch (error) {
      return {
        ok: false,
        status: "",
        error: this.formatRuntimeError(error)
      };
    }

    if (!target) {
      return {
        ok: false,
        status: "",
        error:
          'unsupported model spec. Use a known alias like "qwen3:1.7b" or a Hugging Face spec like "owner/repo:filename.gguf"'
      };
    }

    await mkdir(path.dirname(target.path), { recursive: true });

    if (await this.fileExists(target.path)) {
      await this.persistManifestEntry(target);

      return {
        ok: true,
        status: `Model "${target.id}" is already installed.`
      };
    }

    const downloadUrl = this.buildHuggingFaceDownloadUrl(target.huggingFaceRepo, target.huggingFaceFile);
    const temporaryPath = `${target.path}.part`;
    const headers = new Headers();

    if (this.runtime.huggingFaceToken) {
      headers.set("authorization", `Bearer ${this.runtime.huggingFaceToken}`);
    }

    try {
      await onProgress?.(`Downloading "${target.id}" from Hugging Face...`);
      const response = await fetch(downloadUrl, {
        headers
      });

      if (!response.ok || !response.body) {
        const bodyText = await response.text().catch(() => "");

        return {
          ok: false,
          status: "",
          error: bodyText.trim() || `download failed with status ${response.status}`
        };
      }

      const totalBytes = Number(response.headers.get("content-length") ?? "0");
      const fileHandle = await open(temporaryPath, "w");
      const reader = response.body.getReader();
      let downloadedBytes = 0;
      let lastProgressAt = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();

          if (done) {
            break;
          }

          if (!value || value.byteLength === 0) {
            continue;
          }

          await fileHandle.write(value);
          downloadedBytes += value.byteLength;

          const now = Date.now();

          if (now - lastProgressAt >= 400) {
            lastProgressAt = now;
            await onProgress?.(
              this.formatDownloadProgress(target.id, downloadedBytes, totalBytes)
            );
          }
        }
      } finally {
        await fileHandle.close();
      }

      await rename(temporaryPath, target.path);

      const downloadedStat = await stat(target.path);
      const entry: LocalModelManifestEntry = {
        ...target,
        installedAt: new Date().toISOString(),
        sizeBytes: downloadedStat.size
      };

      await this.persistManifestEntry(entry);
      await onProgress?.(`Installed "${target.id}" successfully from Hugging Face.`);

      return {
        ok: true,
        status: `Installed "${target.id}" from Hugging Face.`
      };
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);

      return {
        ok: false,
        status: "",
        error: this.formatRuntimeError(error)
      };
    }
  }

  public async generate(options: GenerateOptions): Promise<ProviderResult> {
    const startedAt = Date.now();

    try {
      const runtimeReady = await this.ensureRuntimeStarted();

      if (!runtimeReady) {
        return {
          ok: false,
          provider: this.name,
          model: this.model,
          output: "",
          error: `local model "${this.model}" is still loading`
        };
      }

      const payload = await this.requestChatCompletion({
        model: this.activeModelId || this.model,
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
      });
      const content = this.readMessageContent(payload.choices?.[0]?.message?.content);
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
        error: this.formatRuntimeError(error)
      };
    }
  }

  public async streamGenerate(
    options: GenerateOptions,
    callbacks: StreamGenerateCallbacks
  ): Promise<ProviderResult> {
    const startedAt = Date.now();

    try {
      const runtimeReady = await this.ensureRuntimeStarted();

      if (!runtimeReady) {
        return {
          ok: false,
          provider: this.name,
          model: this.model,
          output: "",
          error: `local model "${this.model}" is still loading`
        };
      }

      const response = await fetch(`${this.getBaseUrl()}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        signal: AbortSignal.timeout(this.runtime.timeoutMs),
        body: JSON.stringify({
          stream: true,
          stream_options: {
            include_usage: true
          },
          model: this.activeModelId || this.model,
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
        throw new Error(errorBody.trim() || `llama.cpp request failed with status ${response.status}`);
      }

      if (!response.body) {
        throw new Error("llama.cpp returned an empty streaming body");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let output = "";
      let thinking = "";
      let firstTokenAt: number | null = null;
      let chunkCount = 0;
      let finishReason = "";
      let usage: OpenAIStreamChunk["usage"];

      const flushEvent = async (eventPayload: string) => {
        const trimmed = eventPayload.trim();

        if (!trimmed || trimmed === "[DONE]") {
          return;
        }

        const chunk = JSON.parse(trimmed) as OpenAIStreamChunk;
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
        error: this.formatRuntimeError(error)
      };
    }
  }

  public async chatWithTools(options: ToolCapableChatOptions): Promise<ToolCapableChatResult> {
    try {
      const runtimeReady = await this.ensureRuntimeStarted();

      if (!runtimeReady) {
        return {
          ok: false,
          provider: this.name,
          model: this.model,
          content: "",
          toolCalls: [],
          error: `local model "${this.model}" is still loading`
        };
      }

      const payload = await this.requestChatCompletion({
        model: this.activeModelId || this.model,
        messages: options.messages.map((message) => this.mapMessage(message)),
        tools: options.tools,
        tool_choice: "auto"
      });
      const choice = payload.choices?.[0]?.message;
      const parsedContent = this.readMessageContent(choice?.content);
      const mappedToolCalls = this.mapOpenAiToolCalls(choice?.tool_calls ?? []);
      const parsedToolCalls =
        mappedToolCalls.length > 0 ? mappedToolCalls : this.extractToolCallsFromContent(parsedContent);

      return {
        ok: true,
        provider: this.name,
        model: this.model,
        content:
          mappedToolCalls.length > 0
            ? parsedContent
            : this.stripToolCallBlocks(parsedContent),
        toolCalls: parsedToolCalls
      };
    } catch (error) {
      return {
        ok: false,
        provider: this.name,
        model: this.model,
        content: "",
        toolCalls: [],
        error: this.formatRuntimeError(error)
      };
    }
  }

  public resolveInstalledModel(requestedModel: string, installedModels: string[]): string | null {
    const requestedAliases = this.buildRequestedAliases(requestedModel);

    if (requestedAliases.size === 0) {
      return null;
    }

    return (
      installedModels.find((candidate) => {
        const candidateAliases = this.buildRequestedAliases(candidate);
        return [...requestedAliases].some((alias) => candidateAliases.has(alias));
      }) ?? null
    );
  }

  private async ensureRuntimeStarted(): Promise<boolean> {
    const installedEntries = await this.listInstalledEntries();
    const resolvedModelId = this.resolveInstalledModel(
      this.model,
      installedEntries.map((item) => item.id)
    );
    const entry = installedEntries.find((candidate) => candidate.id === resolvedModelId);

    if (!entry) {
      throw new Error(`model "${this.model}" is not installed locally`);
    }

    if (!(await this.binaryExists())) {
      throw new Error(`llama.cpp binary not found at ${this.getBinaryPath()}; run npm run llama:build`);
    }

    const probeResult = await this.probeRuntime();
    const runtimeAlreadyServing =
      probeResult.ok &&
      probeResult.modelIds.some((modelId) =>
        this.buildRequestedAliases(modelId).has(entry.id.toLowerCase())
      );

    if (runtimeAlreadyServing) {
      this.pendingRestart = false;
      this.activeModelId = entry.id;
      this.activeModelPath = entry.path;
      return true;
    }

    if (
      this.childProcess &&
      this.activeModelId === entry.id &&
      this.activeModelPath === entry.path &&
      probeResult.ok
    ) {
      this.pendingRestart = false;
      return true;
    }

    const conflictingService = await this.detectConflictingService(entry.id, probeResult);

    if (conflictingService) {
      throw new Error(conflictingService);
    }

    if (!this.startPromise) {
      this.startPromise = (async () => {
        if (this.childProcess) {
          await this.stopRuntime();
        }

        await this.startRuntime(entry);
      })()
        .catch((error) => {
          this.lastRuntimeError = this.formatRuntimeError(error);
          this.logger.log("runtime_start_failed", {
            model: entry.id,
            error: this.lastRuntimeError
          });
          throw error;
        })
        .finally(() => {
          this.startPromise = null;
        });
    }

    await this.startPromise;

    const readyProbe = await this.probeRuntime();
    const runtimeReady =
      readyProbe.ok &&
      readyProbe.modelIds.some((modelId) =>
        this.buildRequestedAliases(modelId).has(entry.id.toLowerCase())
      );

    if (runtimeReady) {
      this.pendingRestart = false;
      this.activeModelId = entry.id;
      this.activeModelPath = entry.path;
      return true;
    }

    throw new Error(this.lastRuntimeError || `llama.cpp runtime is unavailable at ${this.getBaseUrl()}`);
  }

  private async startRuntime(entry: LocalModelManifestEntry): Promise<void> {
    const binaryPath = this.getBinaryPath();
    const args = [
      "--host",
      this.runtime.host,
      "--port",
      String(this.port),
      "--model",
      entry.path,
      "--alias",
      entry.id,
      "--ctx-size",
      String(this.runtime.contextSize),
      "--jinja"
    ];

    if (this.runtime.gpuLayers > 0) {
      args.push("--gpu-layers", String(this.runtime.gpuLayers));
    }

    if (this.runtime.threads > 0) {
      args.push("--threads", String(this.runtime.threads));
    }

    this.logger.log("runtime_start", {
      model: entry.id,
      port: this.port,
      binaryPath
    });

    this.lastRuntimeError = "";
    this.runtimeLogTail.length = 0;

    const child = spawn(binaryPath, args, {
      cwd: this.runtime.llamaCppDir,
      stdio: ["ignore", "pipe", "pipe"]
    });

    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.appendRuntimeLog(chunk.toString());
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.appendRuntimeLog(chunk.toString());
    });
    child.once("error", (error) => {
      this.lastRuntimeError = error.message;
    });
    child.once("exit", (code, signal) => {
      const exitDetail = `llama.cpp runtime exited${code !== null ? ` with code ${code}` : ""}${signal ? ` via ${signal}` : ""}`;
      const wasIntentional = typeof child.pid === "number" && this.intentionalExitPids.delete(child.pid);

      if (!wasIntentional) {
        this.lastRuntimeError = [exitDetail, ...this.runtimeLogTail.slice(-6)].join(" | ");
      }

      if (this.childProcess === child) {
        this.childProcess = null;
        this.activeModelId = "";
        this.activeModelPath = "";
      }
    });

    this.childProcess = child;

    const startedAt = Date.now();

    while (Date.now() - startedAt < this.runtime.startupTimeoutMs) {
      const probeResult = await this.probeRuntime();

      if (
        probeResult.ok &&
        probeResult.modelIds.some((modelId) =>
          this.buildRequestedAliases(modelId).has(entry.id.toLowerCase())
        )
      ) {
        this.pendingRestart = false;
        this.activeModelId = entry.id;
        this.activeModelPath = entry.path;
        return;
      }

      if (child.exitCode !== null) {
        throw new Error(this.lastRuntimeError || "llama.cpp runtime exited before it became ready");
      }

      await this.sleep(500);
    }

    await this.stopRuntime();
    throw new Error(
      this.lastRuntimeError ||
        `llama.cpp runtime timed out while starting at ${this.getBaseUrl()}`
    );
  }

  private async stopRuntime(): Promise<void> {
    const child = this.childProcess;

    if (!child) {
      return;
    }

    this.childProcess = null;

    if (child.exitCode !== null) {
      return;
    }

    if (typeof child.pid === "number") {
      this.intentionalExitPids.add(child.pid);
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }

        settled = true;
        resolve();
      };

      const forceTimer = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }, 5000);

      child.once("exit", () => {
        clearTimeout(forceTimer);
        finish();
      });

      child.kill("SIGTERM");

      setTimeout(() => {
        clearTimeout(forceTimer);
        finish();
      }, 6000);
    });
  }

  private async requestChatCompletion(body: Record<string, unknown>): Promise<OpenAIChatCompletionResponse> {
    const response = await fetch(`${this.getBaseUrl()}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      signal: AbortSignal.timeout(this.runtime.timeoutMs),
      body: JSON.stringify({
        stream: false,
        ...body
      })
    });
    const rawBody = await response.text();
    let payload: OpenAIChatCompletionResponse = {};

    if (rawBody.trim()) {
      try {
        payload = JSON.parse(rawBody) as OpenAIChatCompletionResponse;
      } catch {
        payload = {
          error: {
            message: rawBody
          }
        };
      }
    }

    if (!response.ok) {
      throw new Error(
        payload.error?.message?.trim() ||
          `llama.cpp request failed with status ${response.status}`
      );
    }

    return payload;
  }

  private mapMessage(message: ChatMessage): Record<string, unknown> {
    if (message.role === "tool") {
      return {
        role: "tool",
        content: message.content,
        tool_call_id: message.toolCallId ?? `${message.toolName ?? "tool"}-call`
      };
    }

    if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
      return {
        role: "assistant",
        content: message.content,
        tool_calls: message.toolCalls.map((toolCall) => ({
          id: toolCall.id,
          type: "function",
          function: {
            name: toolCall.name,
            arguments: JSON.stringify(toolCall.arguments ?? {})
          }
        }))
      };
    }

    return {
      role: message.role,
      content: message.content
    };
  }

  private mapOpenAiToolCalls(
    toolCalls: Array<{
      id?: string;
      function?: {
        name?: string;
        arguments?: string | Record<string, unknown>;
      };
    }>
  ): ToolCallRequest[] {
    return toolCalls
      .map((toolCall, index) => {
        const name = toolCall.function?.name?.trim();

        if (!name) {
          return null;
        }

        const parsedArguments = this.parseToolArguments(toolCall.function?.arguments);

        return {
          id: toolCall.id?.trim() || `${name}-${index}`,
          name,
          arguments: parsedArguments
        };
      })
      .filter((toolCall): toolCall is ToolCallRequest => toolCall !== null);
  }

  private extractToolCallsFromContent(content: string): ToolCallRequest[] {
    const calls: ToolCallRequest[] = [];
    const pattern = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
    let index = 0;

    for (const match of content.matchAll(pattern)) {
      const payload = match[1]?.trim();

      if (!payload) {
        continue;
      }

      try {
        const parsed = JSON.parse(payload) as {
          name?: string;
          arguments?: Record<string, unknown>;
        };
        const name = typeof parsed.name === "string" ? parsed.name.trim() : "";

        if (!name) {
          continue;
        }

        calls.push({
          id: `${name}-${index}`,
          name,
          arguments:
            parsed.arguments && typeof parsed.arguments === "object"
              ? parsed.arguments
              : {}
        });
        index += 1;
      } catch {
        continue;
      }
    }

    return calls;
  }

  private stripToolCallBlocks(content: string): string {
    return content.replace(/<tool_call>\s*[\s\S]*?\s*<\/tool_call>/g, "").trim();
  }

  private parseToolArguments(
    value: string | Record<string, unknown> | undefined
  ): Record<string, unknown> {
    if (!value) {
      return {};
    }

    if (typeof value === "string") {
      try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" ? parsed : {};
      } catch {
        return {};
      }
    }

    return value;
  }

  private readMessageContent(content: string | Array<{ type?: string; text?: string }> | null | undefined): string {
    if (typeof content === "string") {
      return content.trim();
    }

    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("")
        .trim();
    }

    return "";
  }

  private async probeRuntime(): Promise<ProbeResult> {
    try {
      const response = await fetch(`${this.getBaseUrl()}/v1/models`, {
        signal: AbortSignal.timeout(2000)
      });

      if (!response.ok) {
        return {
          ok: false,
          modelIds: [],
          error: `probe failed with status ${response.status}`
        };
      }

      const payload = (await response.json()) as OpenAIModelsResponse;

      return {
        ok: true,
        modelIds: (payload.data ?? [])
          .map((entry) => (typeof entry.id === "string" ? entry.id.trim() : ""))
          .filter(Boolean)
      };
    } catch (error) {
      return {
        ok: false,
        modelIds: [],
        error: this.formatRuntimeError(error)
      };
    }
  }

  private async detectConflictingService(
    expectedModelId: string,
    probeResult: ProbeResult
  ): Promise<string | null> {
    if (
      !this.childProcess &&
      probeResult.ok &&
      probeResult.modelIds.length > 0 &&
      !probeResult.modelIds.some((modelId) =>
        this.buildRequestedAliases(modelId).has(expectedModelId.toLowerCase())
      )
    ) {
      return `port ${this.port} is already serving ${probeResult.modelIds.join(", ")} instead of "${expectedModelId}"; stop the existing runtime or switch smolBro to that model`;
    }

    try {
      const response = await fetch(this.getBaseUrl(), {
        signal: AbortSignal.timeout(1500)
      });
      const body = (await response.text()).trim();

      if (body === "Ollama is running") {
        const envName = "SMOLBRO_LOCAL_RUNTIME_PRIMARY_PORT";

        return `port ${this.port} is occupied by an external Ollama process; stop Ollama or change ${envName}`;
      }
    } catch {
      return null;
    }

    return null;
  }

  private async resolveInstallTarget(
    requestedModel: string
  ): Promise<LocalModelManifestEntry | null> {
    const normalized = requestedModel.trim();

    if (!normalized) {
      return null;
    }

    const builtIn = BUILTIN_MODELS.find((candidate) => {
      return this.buildRequestedAliases(candidate.id).has(normalized.toLowerCase()) ||
        candidate.aliases.some((alias) => alias.toLowerCase() === normalized.toLowerCase());
    });

    if (builtIn) {
      return {
        id: builtIn.id,
        label: builtIn.label,
        aliases: builtIn.aliases,
        source: "catalog",
        huggingFaceRepo: builtIn.huggingFaceRepo,
        huggingFaceFile: builtIn.huggingFaceFile,
        path: this.buildModelPath(builtIn.huggingFaceRepo, builtIn.huggingFaceFile),
        installedAt: new Date().toISOString()
      };
    }

    const customMatch = normalized.match(/^(?:hf:)?([^:#\s]+\/[^:#\s]+)[:#](\S+)$/i);

    if (!customMatch) {
      return null;
    }

    const repo = customMatch[1].trim();
    const requestedFile = customMatch[2].trim();
    const file = await this.resolveHuggingFaceFile(repo, requestedFile);

    return {
      id: `hf:${repo}:${file}`,
      label: file,
      aliases: this.buildCustomModelAliases(repo, file, requestedFile),
      source: "custom",
      huggingFaceRepo: repo,
      huggingFaceFile: file,
      path: this.buildModelPath(repo, file),
      installedAt: new Date().toISOString()
    };
  }

  private async listInstalledEntries(): Promise<LocalModelManifestEntry[]> {
    await mkdir(this.runtime.modelsDir, { recursive: true });

    const discoveredEntries = new Map<string, LocalModelManifestEntry>();

    for (const builtIn of BUILTIN_MODELS) {
      const modelPath = this.buildModelPath(builtIn.huggingFaceRepo, builtIn.huggingFaceFile);

      if (!(await this.fileExists(modelPath))) {
        continue;
      }

      const modelStat = await stat(modelPath);
      discoveredEntries.set(builtIn.id, {
        id: builtIn.id,
        label: builtIn.label,
        aliases: builtIn.aliases,
        source: "catalog",
        huggingFaceRepo: builtIn.huggingFaceRepo,
        huggingFaceFile: builtIn.huggingFaceFile,
        path: modelPath,
        installedAt: modelStat.mtime.toISOString(),
        sizeBytes: modelStat.size
      });
    }

    for (const entry of await this.readManifestEntries()) {
      if (!(await this.fileExists(entry.path))) {
        continue;
      }

      discoveredEntries.set(entry.id, entry);
    }

    return [...discoveredEntries.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  private async readManifestEntries(): Promise<LocalModelManifestEntry[]> {
    const manifestPath = this.getManifestPath();

    if (!(await this.fileExists(manifestPath))) {
      return [];
    }

    try {
      const raw = await readFile(manifestPath, "utf8");
      const parsed = JSON.parse(raw);

      if (!Array.isArray(parsed)) {
        return [];
      }

      return parsed
        .map((entry) => this.normalizeManifestEntry(entry))
        .filter((entry): entry is LocalModelManifestEntry => entry !== null);
    } catch {
      return [];
    }
  }

  private async persistManifestEntry(entry: LocalModelManifestEntry): Promise<void> {
    const existingEntries = await this.readManifestEntries();
    const filteredEntries = existingEntries.filter((candidate) => candidate.id !== entry.id);

    filteredEntries.push(entry);
    await mkdir(path.dirname(this.getManifestPath()), { recursive: true });
    await writeFile(this.getManifestPath(), JSON.stringify(filteredEntries, null, 2), "utf8");
  }

  private normalizeManifestEntry(entry: unknown): LocalModelManifestEntry | null {
    if (!entry || typeof entry !== "object") {
      return null;
    }

    const candidate = entry as Record<string, unknown>;
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    const pathValue = typeof candidate.path === "string" ? candidate.path.trim() : "";
    const repo = typeof candidate.huggingFaceRepo === "string" ? candidate.huggingFaceRepo.trim() : "";
    const file = typeof candidate.huggingFaceFile === "string" ? candidate.huggingFaceFile.trim() : "";

    if (!id || !pathValue || !repo || !file) {
      return null;
    }

    return {
      id,
      label: typeof candidate.label === "string" && candidate.label.trim() ? candidate.label.trim() : id,
      aliases: Array.isArray(candidate.aliases)
        ? candidate.aliases.filter((alias): alias is string => typeof alias === "string" && alias.trim().length > 0)
        : [],
      source: candidate.source === "custom" ? "custom" : "catalog",
      huggingFaceRepo: repo,
      huggingFaceFile: file,
      path: pathValue,
      installedAt:
        typeof candidate.installedAt === "string" && candidate.installedAt.trim()
          ? candidate.installedAt.trim()
          : new Date().toISOString(),
      sizeBytes: typeof candidate.sizeBytes === "number" ? candidate.sizeBytes : undefined
    };
  }

  private buildRequestedAliases(value: string): Set<string> {
    const normalized = value.trim().toLowerCase();
    const aliases = new Set<string>();

    if (!normalized) {
      return aliases;
    }

    aliases.add(normalized);
    aliases.add(path.basename(normalized, ".gguf"));

    const customMatch = normalized.match(/^(?:hf:)?([^:#\s]+\/[^:#\s]+)[:#](\S+)$/i);

    if (customMatch) {
      const repo = customMatch[1];
      const requestedFile = customMatch[2];

      for (const alias of this.buildCustomModelAliases(repo, requestedFile, requestedFile)) {
        aliases.add(alias.toLowerCase());
      }
    }

    const builtIn = BUILTIN_MODELS.find((candidate) => {
      return candidate.id.toLowerCase() === normalized ||
        candidate.aliases.some((alias) => alias.toLowerCase() === normalized);
    });

    if (builtIn) {
      for (const alias of [builtIn.id, ...builtIn.aliases]) {
        aliases.add(alias.toLowerCase());
      }
    }

    return aliases;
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

  private buildCustomModelAliases(
    repo: string,
    resolvedFile: string,
    requestedFile: string
  ): string[] {
    const aliases = new Set<string>();
    const normalizedRepo = repo.trim();
    const fileCandidates = [
      resolvedFile.trim(),
      requestedFile.trim(),
      requestedFile.trim().toLowerCase().endsWith(".gguf")
        ? requestedFile.trim()
        : `${requestedFile.trim()}.gguf`
    ].filter(Boolean);

    for (const file of fileCandidates) {
      const basename = path.basename(file, ".gguf");

      aliases.add(file);
      aliases.add(basename);
      aliases.add(`${normalizedRepo}:${file}`);
      aliases.add(`${normalizedRepo}:${basename}`);
      aliases.add(`hf:${normalizedRepo}:${file}`);
      aliases.add(`hf:${normalizedRepo}:${basename}`);

      const suffixMatch = basename.match(/(?:^|[._-])([a-z0-9]+(?:_[a-z0-9]+)*)$/i);

      if (suffixMatch?.[1]) {
        aliases.add(suffixMatch[1]);
        aliases.add(`${normalizedRepo}:${suffixMatch[1]}`);
        aliases.add(`hf:${normalizedRepo}:${suffixMatch[1]}`);
      }
    }

    return [...aliases];
  }

  private async resolveHuggingFaceFile(repo: string, requestedFile: string): Promise<string> {
    const normalizedRequest = requestedFile.trim().replace(/^\/+/, "");

    if (!normalizedRequest) {
      throw new Error("missing Hugging Face file name");
    }

    const repoFiles = await this.listHuggingFaceRepoFiles(repo);
    const matchingFile = this.matchHuggingFaceFile(repoFiles, normalizedRequest);

    if (matchingFile) {
      return matchingFile;
    }

    if (normalizedRequest.toLowerCase().endsWith(".gguf")) {
      return normalizedRequest;
    }

    throw new Error(
      `could not resolve a GGUF file in ${repo} from "${requestedFile}"`
    );
  }

  private async listHuggingFaceRepoFiles(repo: string): Promise<string[]> {
    const headers = new Headers();

    if (this.runtime.huggingFaceToken) {
      headers.set("authorization", `Bearer ${this.runtime.huggingFaceToken}`);
    }

    const [owner, name] = repo.split("/");
    const response = await fetch(
      `https://huggingface.co/api/models/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      {
        headers
      }
    );

    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new Error(
        bodyText.trim() || `failed to inspect Hugging Face repo "${repo}" (${response.status})`
      );
    }

    const payload = (await response.json()) as HuggingFaceModelInfoResponse;
    return (payload.siblings ?? [])
      .map((entry) => entry.rfilename?.trim() ?? "")
      .filter(Boolean);
  }

  private matchHuggingFaceFile(files: string[], requestedFile: string): string | null {
    const requested = requestedFile.toLowerCase();
    const requestedWithExtension = requested.endsWith(".gguf") ? requested : `${requested}.gguf`;
    const ggufFiles = files.filter((file) => file.toLowerCase().endsWith(".gguf"));
    const rankers = [
      (file: string) => file.toLowerCase() === requested,
      (file: string) => path.basename(file).toLowerCase() === requested,
      (file: string) => file.toLowerCase() === requestedWithExtension,
      (file: string) => path.basename(file).toLowerCase() === requestedWithExtension,
      (file: string) => path.basename(file).toLowerCase().endsWith(`.${requestedWithExtension}`),
      (file: string) => path.basename(file).toLowerCase().endsWith(`-${requestedWithExtension}`),
      (file: string) => path.basename(file).toLowerCase().endsWith(`_${requestedWithExtension}`),
      (file: string) => path.basename(file).toLowerCase().includes(requestedWithExtension)
    ];

    for (const rank of rankers) {
      const matches = ggufFiles.filter(rank).sort((left, right) => left.length - right.length);

      if (matches.length > 0) {
        return matches[0];
      }
    }

    return null;
  }

  private buildHuggingFaceDownloadUrl(repo: string, file: string): string {
    const [owner, name] = repo.split("/");
    const encodedFile = file
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");

    return `https://huggingface.co/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/resolve/main/${encodedFile}?download=true`;
  }

  private buildModelPath(repo: string, file: string): string {
    return path.join(this.runtime.modelsDir, repo.replace(/\//g, "--"), file);
  }

  private getManifestPath(): string {
    return path.join(this.runtime.modelsDir, "manifest.json");
  }

  private getBaseUrl(): string {
    return `http://${this.runtime.host}:${this.port}`;
  }

  private getBinaryPath(): string {
    return path.join(
      this.runtime.llamaCppDir,
      "build",
      "bin",
      process.platform === "win32" ? "llama-server.exe" : "llama-server"
    );
  }

  private async binaryExists(): Promise<boolean> {
    return this.fileExists(this.getBinaryPath());
  }

  private async fileExists(targetPath: string): Promise<boolean> {
    try {
      await access(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  private appendRuntimeLog(chunk: string): void {
    for (const line of chunk.split(/\r?\n/)) {
      const normalized = line.trim();

      if (!normalized) {
        continue;
      }

      this.runtimeLogTail.push(normalized);

      if (this.runtimeLogTail.length > 20) {
        this.runtimeLogTail.shift();
      }
    }
  }

  private formatRuntimeError(error: unknown): string {
    if (!(error instanceof Error)) {
      return "unknown llama.cpp runtime error";
    }

    return error.message;
  }

  private formatDownloadProgress(model: string, downloadedBytes: number, totalBytes: number): string {
    if (Number.isFinite(totalBytes) && totalBytes > 0) {
      const percent = Math.max(0, Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)));
      return `Downloading "${model}" from Hugging Face: ${percent}% (${this.formatBytes(downloadedBytes)} / ${this.formatBytes(totalBytes)})`;
    }

    return `Downloading "${model}" from Hugging Face: ${this.formatBytes(downloadedBytes)}`;
  }

  private formatBytes(value: number): string {
    const units = ["B", "KB", "MB", "GB"];
    let size = value;
    let unitIndex = 0;

    while (size >= 1024 && unitIndex < units.length - 1) {
      size /= 1024;
      unitIndex += 1;
    }

    return `${size.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }
}
