import { getConfig } from "./config.ts";
import { ContextManager } from "./context/context-manager.ts";
import { createDebugLogger } from "./debug.ts";
import { MemoryStore } from "./memory/store.ts";
import { randomUUID } from "node:crypto";
import { CliProvider } from "./providers/cli-provider.ts";
import { LlamaCppProvider } from "./providers/llama-cpp-provider.ts";
import { MockProvider } from "./providers/mock-provider.ts";
import { RemoteApiProvider } from "./providers/remote-api-provider.ts";
import { analyzeRequest } from "./request-analysis.ts";
import { decideRoute } from "./router.ts";
import { Scheduler } from "./scheduler.ts";
import {
  buildSlashCommandResponse,
  parseSlashCommand,
  type ParsedSlashCommand
} from "./slash-commands.ts";
import { buildGenerationStats } from "./providers/provider-output.ts";
import { MemoryTools } from "./tools/memory-tools.ts";
import { McpTools } from "./tools/mcp-tools.ts";
import { SkillsTools } from "./tools/skills-tools.ts";
import type {
  ChatResponse,
  ChatMessage,
  ChatRequest,
  CliEscalationOption,
  CreateJobRequest,
  CreateMemoryRequest,
  JobRecord,
  ModelProvider,
  ProviderStatus,
  AsyncOperationStatus,
  ToolDefinition,
  ToolExecutionRecord
} from "./types.ts";

interface ChatTagOptions {
  messageTags?: string[];
  replyTags?: string[];
}

interface OperationRecord extends AsyncOperationStatus {
  logMessage: string;
  messageTags: string[];
  replyTags: string[];
}

interface ChatStreamCallbacks {
  onStatus?: (message: string) => void | Promise<void>;
  onText?: (text: string) => void | Promise<void>;
  onThinking?: (text: string) => void | Promise<void>;
  onStats?: (stats: Record<string, unknown>) => void | Promise<void>;
  onFinal?: (response: ChatResponse) => void | Promise<void>;
}

interface ToolRequirement {
  requiredToolNames: string[];
  missingToolMessage: string;
  retryMessage?: string;
}

export class Orchestrator {
  private static readonly MAX_TOOL_ROUNDS = 6;

  private static readonly ACTIVE_LOCAL_MODEL_STATE_KEY = "active_local_model";

  private readonly logger = createDebugLogger("orchestrator");

  private readonly config = getConfig();

  private readonly memoryStore = new MemoryStore(this.config.dataDir);

  private readonly contextManager = new ContextManager(this.memoryStore, this.config);

  private readonly primarySmallProvider = new LlamaCppProvider(
    this.config.localRuntime,
    this.config.models.primarySmall,
    this.config.localRuntime.primaryPort
  );

  private readonly remoteLargeProvider = new RemoteApiProvider(
    this.config.remoteApi.baseUrl,
    this.config.remoteApi.apiKey,
    this.config.models.remoteLarge
  );

  private readonly cliLargeProviders = this.config.cli.presets.map(
    (preset) => new CliProvider(preset)
  );

  private readonly mockProvider = new MockProvider("smolbro-mock");

  private readonly memoryTools = new MemoryTools(this.memoryStore);

  private readonly mcpTools = new McpTools(this.config.mcp);

  private readonly skillsTools = new SkillsTools(this.config.skills);

  private memoryReflectionQueue: Promise<void> = Promise.resolve();

  private readonly operations = new Map<string, OperationRecord>();

  private readonly scheduler = new Scheduler(
    this.config.scheduler.pollIntervalMs,
    async (nowIso) => this.memoryStore.listDueJobs(nowIso),
    async (job) => this.runScheduledJob(job)
  );

  public async initialize(): Promise<void> {
    await this.memoryStore.initialize();
    const configuredPrimaryModel = this.config.models.primarySmall.trim();
    let persistedActiveModel = await this.memoryStore.getAppState(
      Orchestrator.ACTIVE_LOCAL_MODEL_STATE_KEY
    );

    if (persistedActiveModel?.trim()) {
      this.primarySmallProvider.setModel(persistedActiveModel.trim());
    }

    const runtimeModelIds = await this.primarySmallProvider.getRuntimeModelIds();
    const runtimeMatchesConfiguredDefault =
      runtimeModelIds.length > 0 &&
      Boolean(
        this.primarySmallProvider.resolveInstalledModel(configuredPrimaryModel, runtimeModelIds)
      );
    const runtimeMatchesPersistedModel =
      runtimeModelIds.length > 0 &&
      Boolean(
        persistedActiveModel?.trim() &&
          this.primarySmallProvider.resolveInstalledModel(persistedActiveModel.trim(), runtimeModelIds)
      );

    if (
      persistedActiveModel?.trim() &&
      runtimeMatchesConfiguredDefault &&
      !runtimeMatchesPersistedModel
    ) {
      const previousPersistedModel = persistedActiveModel.trim();
      this.primarySmallProvider.setModel(configuredPrimaryModel);
      await this.memoryStore.setAppState(
        Orchestrator.ACTIVE_LOCAL_MODEL_STATE_KEY,
        configuredPrimaryModel
      );
      persistedActiveModel = configuredPrimaryModel;
      this.logger.log("local_model_realigned", {
        configuredPrimaryModel,
        previousPersistedModel,
        runtimeModelIds
      });
    }

    await this.skillsTools.initialize();
    await this.mcpTools.initialize();
    this.scheduler.start();
    this.logger.log("initialized", {
      dataDir: this.config.dataDir,
      primarySmall: this.primarySmallProvider.getModel(),
      mcpServers: this.config.mcp.servers.length,
      skillsEnabled: this.config.skills.enabled,
      persistedActiveModel: persistedActiveModel?.trim() || null
    });
  }

  public async getStatus() {
    const providerStatuses = await this.getProviderStatuses();

    return {
      port: this.config.port,
      enableMock: this.config.enableMock,
      models: {
        ...this.config.models,
        activeLocal: this.primarySmallProvider.getModel()
      },
      scheduler: this.scheduler.getStatus(),
      providers: {
        configured: {
          primarySmall: providerStatuses.primarySmall.configured,
          cliLarge: providerStatuses.cliLarge.configured,
          remoteLarge: providerStatuses.remoteLarge.configured
        },
        status: providerStatuses
      },
      integrations: {
        mcp: this.getMcpStatuses(),
        skills: this.getSkillStatus()
      }
    };
  }

  public async getProviderStatuses(): Promise<Record<string, ProviderStatus>> {
    const [primarySmall, remoteLarge, mock] = await Promise.all([
      this.primarySmallProvider.getStatus(),
      this.remoteLargeProvider.getStatus(),
      this.mockProvider.getStatus()
    ]);
    const cliLarge = this.getCliProviderStatus();

    return {
      primarySmall,
      cliLarge,
      remoteLarge,
      mock
    };
  }

  private getCliProviderStatus(): ProviderStatus {
    const configured = this.cliLargeProviders.length > 0;
    const configuredIds = this.cliLargeProviders.map((provider) => provider.id);

    return {
      name: "cli",
      model: configured ? configuredIds.join(", ") : "none",
      configured,
      reachable: configured,
      modelAvailable: configured,
      details: configured
        ? [
            `${configuredIds.length} CLI preset${configuredIds.length === 1 ? "" : "s"} configured`,
            ...this.cliLargeProviders.map(
              (provider) => `${provider.id}: ${provider.description}`
            )
          ]
        : ["set SMOLBRO_CLI_PRESETS or SMOLBRO_CLI_MODEL_COMMAND to enable CLI escalation"]
    };
  }

  public async listChatLogs(limit = 20) {
    return this.memoryStore.listChatLogs(limit);
  }

  public getMcpStatuses() {
    return this.mcpTools.getStatuses();
  }

  public getSkillStatus() {
    return this.skillsTools.getStatus();
  }

  public async listSkills() {
    const execution = await this.skillsTools.execute("list_skills", {}, "api-list-skills");
    return execution.result.data;
  }

  public getOperationStatus(operationId: string): AsyncOperationStatus | null {
    const operation = this.operations.get(operationId);

    if (!operation) {
      return null;
    }

    return {
      id: operation.id,
      kind: operation.kind,
      target: operation.target,
      status: operation.status,
      message: operation.message,
      startedAt: operation.startedAt,
      updatedAt: operation.updatedAt,
      completedAt: operation.completedAt
    };
  }

  public async listMemories(limit = 50, query?: string) {
    if (query?.trim()) {
      const results = await this.memoryStore.searchMemories(query.trim(), {
        limit,
        pinnedLimit: this.config.context.maxPinnedMemories
      });
      return results.map((result) => ({
        ...result.memory,
        retrievalScore: result.score
      }));
    }

    return this.memoryStore.listMemories(limit);
  }

  public async addMemory(input: CreateMemoryRequest) {
    this.logger.log("memory_add", {
      kind: input.kind,
      contentLength: input.content.length,
      pinned: input.pinned ?? false,
      priority: input.priority ?? 1
    });
    return this.memoryStore.addMemory({
      kind: input.kind?.trim() || "note",
      content: input.content.trim(),
      tags: input.tags,
      pinned: input.pinned,
      priority: input.priority,
      source: input.source
    });
  }

  public async listJobs() {
    return this.memoryStore.listJobs();
  }

  public async listJobRuns(limit = 50) {
    return this.memoryStore.listJobRuns(limit);
  }

  public async createJob(input: CreateJobRequest) {
    this.logger.log("job_create", {
      name: input.name,
      intervalSeconds: input.intervalSeconds
    });
    return this.memoryStore.createJob(input);
  }

  public async stopJob(jobId: number): Promise<JobRecord> {
    this.logger.log("job_stop_requested", {
      jobId
    });
    const job = await this.memoryStore.setJobActive(jobId, false);

    if (!job) {
      throw new Error(`job ${jobId} was not found`);
    }

    return job;
  }

  public async startJob(jobId: number): Promise<JobRecord> {
    this.logger.log("job_start_requested", {
      jobId
    });
    const job = await this.memoryStore.setJobActive(jobId, true);

    if (!job) {
      throw new Error(`job ${jobId} was not found`);
    }

    return job;
  }

  public async deleteJob(jobId: number): Promise<void> {
    this.logger.log("job_delete_requested", {
      jobId
    });
    const deleted = await this.memoryStore.deleteJob(jobId);

    if (!deleted) {
      throw new Error(`job ${jobId} was not found`);
    }
  }

  public async runJobNow(jobId: number): Promise<JobRecord> {
    this.logger.log("job_run_now_requested", {
      jobId
    });
    const jobs = await this.memoryStore.listJobs();
    const job = jobs.find((candidate) => candidate.id === jobId);

    if (!job) {
      throw new Error(`job ${jobId} was not found`);
    }

    await this.runScheduledJob(job);

    const updatedJobs = await this.memoryStore.listJobs();
    const updatedJob = updatedJobs.find((candidate) => candidate.id === jobId);

    if (!updatedJob) {
      throw new Error(`job ${jobId} disappeared after execution`);
    }

    return updatedJob;
  }

  public async chat(
    input: ChatRequest,
    options?: {
      logMessage?: string;
      messageTags?: string[];
      replyTags?: string[];
    }
  ): Promise<ChatResponse> {
    const trimmedMessage = input.message.trim();

    this.logger.log("chat_received", {
      messageLength: trimmedMessage.length,
      escalationStage: input.escalation?.stage ?? null,
      logMessage: options?.logMessage ?? null
    });

    if (!input.escalation) {
      const slashCommand = parseSlashCommand(trimmedMessage);

      if (slashCommand) {
        return this.handleSlashCommand(slashCommand, trimmedMessage, options);
      }
    }

    if (input.escalation) {
      return this.handleEscalationTurn(input, options);
    }

    return this.runPrompt(trimmedMessage, {
      logMessage: options?.logMessage,
      messageTags: options?.messageTags,
      replyTags: options?.replyTags
    });
  }

  public async chatStream(
    input: ChatRequest,
    callbacks: ChatStreamCallbacks,
    options?: {
      logMessage?: string;
      messageTags?: string[];
      replyTags?: string[];
    }
  ): Promise<ChatResponse> {
    const trimmedMessage = input.message.trim();

    if (!trimmedMessage) {
      throw new Error("message is required");
    }

    if (!input.escalation) {
      const slashCommand = parseSlashCommand(trimmedMessage);

      if (slashCommand) {
        const response = await this.handleSlashCommand(slashCommand, trimmedMessage, options);
        await callbacks.onFinal?.(response);
        return response;
      }
    }

    if (input.escalation) {
      const response = await this.handleEscalationTurn(input, options);
      await callbacks.onFinal?.(response);
      return response;
    }

    return this.runPromptStream(trimmedMessage, callbacks, {
      logMessage: options?.logMessage,
      messageTags: options?.messageTags,
      replyTags: options?.replyTags
    });
  }

  private async handleSlashCommand(
    command: ParsedSlashCommand,
    message: string,
    options?: {
      logMessage?: string;
      messageTags?: string[];
      replyTags?: string[];
    }
  ): Promise<ChatResponse> {
    if (command.name !== "model") {
      return this.persistSlashCommandResponse(
        buildSlashCommandResponse({
          commandName: command.name,
          message,
          logMessage: options?.logMessage,
          reply: `Unknown slash command: /${command.name}`,
          statusMessage: `Unknown slash command: /${command.name}`,
          messageTags: options?.messageTags,
          replyTags: options?.replyTags,
          error: true
        })
      );
    }

    const rawArgs = command.args.trim();

    if (!rawArgs || rawArgs.toLowerCase() === "list") {
      return this.listLocalModels(message, options);
    }

    if (rawArgs.toLowerCase() === "install") {
      return this.installLocalModel("", message, options);
    }

    const installMatch = rawArgs.match(/^install\s+(.+)$/i);

    if (installMatch) {
      return this.installLocalModel(installMatch[1].trim(), message, options);
    }

    return this.switchLocalModel(rawArgs, message, options);
  }

  private async listLocalModels(
    message: string,
    options?: {
      logMessage?: string;
      messageTags?: string[];
      replyTags?: string[];
    }
  ): Promise<ChatResponse> {
    const installedResult = await this.primarySmallProvider.listInstalledModels();
    const currentModel = this.primarySmallProvider.getModel();
    const lines = installedResult.ok
      ? installedResult.models.map((model) => {
          const resolvedCurrentModel = this.primarySmallProvider.resolveInstalledModel(
            currentModel,
            installedResult.models
          );
          const suffix = model === resolvedCurrentModel ? " (current)" : "";
          return `- ${model}${suffix}`;
        })
      : [];
    const availabilityNote = installedResult.ok
      ? installedResult.models.length > 0
        ? "Use /model <name> to switch. Use /model install <name> to download a GGUF from Hugging Face."
        : "No local GGUF models are installed yet. Use /model install <name> to download one."
      : `Could not verify installed local models: ${installedResult.error ?? "unknown error"}`;

    return this.persistSlashCommandResponse(
      buildSlashCommandResponse({
        commandName: "model",
        message,
        logMessage: options?.logMessage,
        reply: [`Installed local models:`, ...lines, availabilityNote].join("\n"),
        statusMessage: `Current local model: ${currentModel}`,
        messageTags: options?.messageTags,
        replyTags: options?.replyTags
      })
    );
  }

  private async switchLocalModel(
    requestedModel: string,
    message: string,
    options?: {
      logMessage?: string;
      messageTags?: string[];
      replyTags?: string[];
    }
  ): Promise<ChatResponse> {
    const model = requestedModel.trim();

    const installedResult = await this.primarySmallProvider.listInstalledModels();

    if (!installedResult.ok) {
      return this.persistSlashCommandResponse(
        buildSlashCommandResponse({
          commandName: "model",
          message,
          logMessage: options?.logMessage,
          reply: `Could not switch to "${model}" because local model availability could not be checked: ${installedResult.error ?? "unknown error"}`,
          statusMessage: `Model switch failed: ${installedResult.error ?? "local model availability check failed."}`,
          messageTags: options?.messageTags,
          replyTags: options?.replyTags,
          error: true
        })
      );
    }

    const resolvedModel = this.primarySmallProvider.resolveInstalledModel(model, installedResult.models);

    if (!resolvedModel) {
      return this.persistSlashCommandResponse(
        buildSlashCommandResponse({
          commandName: "model",
          message,
          logMessage: options?.logMessage,
          reply: `Model "${model}" is not installed locally. Run /model install ${model} first.`,
          statusMessage: `Model "${model}" is not installed.`,
          messageTags: options?.messageTags,
          replyTags: options?.replyTags,
          error: true
        })
      );
    }

    if (
      this.primarySmallProvider.resolveInstalledModel(
        this.primarySmallProvider.getModel(),
        installedResult.models
      ) === resolvedModel
    ) {
      return this.persistSlashCommandResponse(
        buildSlashCommandResponse({
          commandName: "model",
          message,
          logMessage: options?.logMessage,
          reply: `Local model "${resolvedModel}" is already active.`,
          statusMessage: `Local model unchanged: ${resolvedModel}`,
          messageTags: options?.messageTags,
          replyTags: options?.replyTags
        })
      );
    }

    this.primarySmallProvider.setModel(resolvedModel);
    await this.memoryStore.setAppState(
      Orchestrator.ACTIVE_LOCAL_MODEL_STATE_KEY,
      resolvedModel
    );
    this.logger.log("local_model_switched", {
      requestedModel: model,
      resolvedModel
    });

    return this.persistSlashCommandResponse(
      buildSlashCommandResponse({
        commandName: "model",
        message,
        logMessage: options?.logMessage,
        reply: `Switched the active local model to "${resolvedModel}".`,
        statusMessage: `Active local model changed to ${resolvedModel}.`,
        messageTags: options?.messageTags,
        replyTags: options?.replyTags
      })
    );
  }

  private async installLocalModel(
    requestedModel: string,
    message: string,
    options?: {
      logMessage?: string;
      messageTags?: string[];
      replyTags?: string[];
    }
  ): Promise<ChatResponse> {
    const model = requestedModel.trim();

    if (!model) {
      return this.persistSlashCommandResponse(
        buildSlashCommandResponse({
          commandName: "model",
          message,
          logMessage: options?.logMessage,
          reply: "Usage: /model install <model_name>",
          statusMessage: "Model install command is missing a model name.",
          messageTags: options?.messageTags,
          replyTags: options?.replyTags,
          error: true
        })
      );
    }

    const existingOperation = this.findRunningInstallOperation(model);

    if (existingOperation) {
      return {
        ...buildSlashCommandResponse({
          commandName: "model",
          message,
          logMessage: options?.logMessage,
          reply: `An install for "${model}" is already running. I’ll keep updating the status bar with its progress.`,
          statusMessage: existingOperation.message,
          messageTags: options?.messageTags,
          replyTags: options?.replyTags
        }).response,
        operation: this.toOperationStatus(existingOperation)
      };
    }

    const installedResult = await this.primarySmallProvider.listInstalledModels();

    if (
      installedResult.ok &&
      this.primarySmallProvider.resolveInstalledModel(model, installedResult.models)
    ) {
      return this.persistSlashCommandResponse(
        buildSlashCommandResponse({
          commandName: "model",
          message,
          logMessage: options?.logMessage,
          reply: `Model "${model}" is already installed. Run /model ${model} to switch to it.`,
          statusMessage: `Model "${model}" is already installed.`,
          messageTags: options?.messageTags,
          replyTags: options?.replyTags
        })
      );
    }

    const operation = this.startModelInstallOperation(model, message, options);

    return {
      ...buildSlashCommandResponse({
        commandName: "model",
        message,
        logMessage: options?.logMessage,
        reply: `Starting install for "${model}". I’ll update the status bar with progress while Hugging Face downloads it.`,
        statusMessage: operation.message,
        messageTags: options?.messageTags,
        replyTags: options?.replyTags
      }).response,
      operation: this.toOperationStatus(operation)
    };
  }

  private async persistSlashCommandResponse(input: {
    response: ChatResponse;
    logMessage: string;
  }): Promise<ChatResponse> {
    await this.memoryStore.appendChatLog({
      timestamp: input.response.timestamp,
      message: input.logMessage,
      reply: input.response.reply,
      messageTags: input.response.messageTags,
      replyTags: input.response.replyTags,
      route: input.response.route,
      provider: input.response.provider,
      model: input.response.model
    });

    return input.response;
  }

  private startModelInstallOperation(
    model: string,
    message: string,
    options?: {
      logMessage?: string;
      messageTags?: string[];
      replyTags?: string[];
    }
  ): OperationRecord {
    const timestamp = new Date().toISOString();
    const operation: OperationRecord = {
      id: randomUUID(),
      kind: "model-install",
      target: model,
      status: "running",
      message: `Starting install for "${model}"...`,
      startedAt: timestamp,
      updatedAt: timestamp,
      logMessage: options?.logMessage ?? message,
      messageTags: this.buildTags(options?.messageTags ?? ["user", "interactive", "web"], [
        "command",
        "slash-command"
      ]),
      replyTags: this.buildTags(options?.replyTags ?? ["assistant", "interactive", "web"], [
        "system",
        "control",
        "command",
        "slash-command"
      ])
    };

    this.operations.set(operation.id, operation);
    void this.runModelInstallOperation(operation);
    return operation;
  }

  private async runModelInstallOperation(operation: OperationRecord): Promise<void> {
    const updateProgress = async (message: string) => {
      operation.message = message;
      operation.updatedAt = new Date().toISOString();
    };

    const installResult = await this.primarySmallProvider.installModel(operation.target, updateProgress);
    const completedAt = new Date().toISOString();
    operation.updatedAt = completedAt;
    operation.completedAt = completedAt;

    if (!installResult.ok) {
      operation.status = "failed";
      operation.message = installResult.error
        ? `Install failed for "${operation.target}": ${installResult.error}`
        : `Install failed for "${operation.target}".`;

      await this.memoryStore.appendChatLog({
        timestamp: completedAt,
        message: operation.logMessage,
        reply: operation.message,
        messageTags: operation.messageTags,
        replyTags: this.buildTags(operation.replyTags, ["error"]),
        route: {
          target: "local-small",
          shouldEscalate: false,
          reasons: ["model install operation failed"]
        },
        provider: "system",
        model: "slash-command"
      });

      this.logger.log("local_model_install_failed", {
        model: operation.target,
        error: installResult.error ?? "unknown error"
      });
      return;
    }

    operation.status = "succeeded";
    operation.message = `Installed "${operation.target}" successfully. Run /model ${operation.target} to switch to it.`;

    await this.memoryStore.appendChatLog({
      timestamp: completedAt,
      message: operation.logMessage,
      reply: operation.message,
      messageTags: operation.messageTags,
      replyTags: operation.replyTags,
      route: {
        target: "local-small",
        shouldEscalate: false,
        reasons: ["model install operation completed"]
      },
      provider: "system",
      model: "slash-command"
    });

    this.logger.log("local_model_installed", {
      model: operation.target,
      status: installResult.status
    });
  }

  private findRunningInstallOperation(model: string): OperationRecord | undefined {
    return [...this.operations.values()].find((operation) => {
      return operation.kind === "model-install" && operation.target === model && operation.status === "running";
    });
  }

  private toOperationStatus(operation: OperationRecord): AsyncOperationStatus {
    return {
      id: operation.id,
      kind: operation.kind,
      target: operation.target,
      status: operation.status,
      message: operation.message,
      startedAt: operation.startedAt,
      updatedAt: operation.updatedAt,
      completedAt: operation.completedAt
    };
  }

  private buildBaseSystemPrompt(): string {
    const skillCatalog = this.skillsTools.getCatalogPrompt();

    return [
      this.config.personality,
      "Prefer the small model unless deeper work is needed.",
      "Use available tools whenever a user asks about files, workspace contents, live web data, durable memory, configured MCP tools, or local skills.",
      "Never claim you cannot inspect the workspace, load a skill, or use an MCP tool if a suitable tool exists.",
      "Memory tools can search, create, and update durable memories for stable user preferences, identity details, recurring tasks, and lasting project facts. Do not create memories for one-off requests or short-lived context. Search memories before creating a new one when duplication is possible, and update an existing memory by ID when newer information supersedes it.",
      "Skills are local SKILL.md files containing reusable workflows. If a user names a skill, asks what skills are available, or the task clearly matches a listed skill, inspect the relevant skill before answering.",
      "MCP tools come from configured external servers. Treat their results as authoritative for the operations they perform, and answer strictly from returned data.",
      "When a tool returns structured data, answer strictly from that data. Do not invent file locations, page details, links, memory records, skill contents, or MCP results that were not returned by a tool.",
      skillCatalog
    ]
      .filter(Boolean)
      .join(" ");
  }

  private async runPrompt(
    message: string,
    overrides?: {
      systemPrompt?: string;
      logMessage?: string;
      interactiveEscalation?: boolean;
      forceLocalOnly?: boolean;
      messageTags?: string[];
      replyTags?: string[];
    }
  ): Promise<ChatResponse> {
    const requestAnalysis = analyzeRequest(message);
    const route = decideRoute(message);
    const effectiveRoute = overrides?.forceLocalOnly
      ? {
          target: "local-small" as const,
          shouldEscalate: false,
          reasons: [...route.reasons, "user declined CLI escalation"]
        }
      : route;
    const systemPrompt = overrides?.systemPrompt ?? this.buildBaseSystemPrompt();
    const messageTags = this.buildMessageTags(overrides);
    const baseReplyTags = this.buildReplyTags(overrides);
    this.logger.log("route_selected", {
      messagePreview: message.slice(0, 120),
      target: effectiveRoute.target,
      shouldEscalate: effectiveRoute.shouldEscalate,
      reasons: effectiveRoute.reasons
    });

    if (
      route.shouldEscalate &&
      !overrides?.forceLocalOnly &&
      overrides?.interactiveEscalation !== false &&
      this.cliLargeProviders.length > 0
    ) {
      return this.buildEscalationConfirmation(message, route, overrides?.logMessage, undefined, {
        messageTags,
        replyTags: baseReplyTags
      });
    }

    const contextPacket = await this.contextManager.build(systemPrompt, message, requestAnalysis);
    const toolRequirement = this.getToolRequirement(message, contextPacket.prompt, requestAnalysis);

    const providerChain = this.selectProviders(effectiveRoute.target, {
      includeLargeProviders: !overrides?.forceLocalOnly,
      requiresTools: Boolean(toolRequirement)
    });
    this.logger.log("provider_chain", {
      routeTarget: effectiveRoute.target,
      providers: providerChain.map((provider) => provider.name)
    });

    for (const provider of providerChain) {
      this.logger.log("provider_attempt", {
        provider: provider.name,
        routeTarget: effectiveRoute.target
      });
      const result =
        provider.chatWithTools &&
        this.shouldUseTools(message, contextPacket.prompt, requestAnalysis)
        ? await this.runPromptWithTools(
            provider,
            contextPacket.systemPrompt,
            contextPacket.prompt,
            undefined,
            toolRequirement
          )
        : await provider.generate({
            systemPrompt: contextPacket.systemPrompt,
            prompt: contextPacket.prompt
          });

      if (!result.ok || !result.output) {
        this.logger.log("provider_failed", {
          provider: result.provider,
          model: result.model,
          error: result.error ?? "empty output"
        });
        continue;
      }

      const toolCalls = "toolCalls" in result ? result.toolCalls : [];
      const memoryToolUsed = toolCalls.some((toolCall) =>
        ["search_memories", "create_memory", "update_memory"].includes(toolCall.name)
      );
      const skillToolUsed = toolCalls.some((toolCall) =>
        ["list_skills", "read_skill"].includes(toolCall.name)
      );
      const mcpToolUsed = toolCalls.some((toolCall) => this.mcpTools.hasTool(toolCall.name));
      const response: ChatResponse = {
        reply: result.output,
        route: effectiveRoute,
        provider: result.provider,
        model: result.model,
        timestamp: new Date().toISOString(),
        messageTags,
        replyTags: this.buildTags(
          baseReplyTags,
          toolCalls.length > 0 ? ["tooling"] : [],
          memoryToolUsed ? ["memory"] : [],
          skillToolUsed ? ["skills"] : [],
          mcpToolUsed ? ["mcp"] : []
        ),
        context: contextPacket.usage,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        thinking: "thinking" in result ? result.thinking : undefined,
        stats: "stats" in result ? result.stats : undefined,
        capabilities: "capabilities" in result ? result.capabilities : undefined
      };

      await this.memoryStore.appendChatLog({
        timestamp: response.timestamp,
        message: overrides?.logMessage ?? message,
        reply: response.reply,
        messageTags: response.messageTags,
        replyTags: response.replyTags,
        route: response.route,
        provider: response.provider,
        model: response.model
      });
      this.logger.log("provider_succeeded", {
        provider: response.provider,
        model: response.model,
        toolCalls: response.toolCalls?.map((toolCall) => toolCall.name) ?? [],
        replyLength: response.reply.length
      });
      this.scheduleMemoryReflection(message, response);

      return response;
    }

    const providerStatuses = await this.getProviderStatuses();
    const realProviderConfigured = this.hasRealProviderForRoute(
      effectiveRoute.target,
      providerStatuses,
      Boolean(toolRequirement)
    );
    const fallbackReply = toolRequirement
      ? toolRequirement.missingToolMessage
      : realProviderConfigured
        ? this.buildUnavailableProviderMessage(effectiveRoute.target, providerStatuses)
        : "smolBro could not reach any configured model provider. Check local runtime or remote API configuration.";

    const timestamp = new Date().toISOString();
    const fallback: ChatResponse = {
      reply: fallbackReply,
      route: {
        target: realProviderConfigured ? effectiveRoute.target : "mock",
        shouldEscalate: effectiveRoute.shouldEscalate,
        reasons: [
          ...effectiveRoute.reasons,
          realProviderConfigured
            ? "configured real providers were unavailable"
            : "all configured providers failed"
        ]
      },
      provider: "system",
      model: "none",
      timestamp,
      messageTags,
      replyTags: this.buildTags(
        baseReplyTags,
        ["system", "warning"],
        realProviderConfigured ? ["provider-unavailable"] : ["mock"]
      ),
      context: contextPacket.usage
    };

    await this.memoryStore.appendChatLog({
      timestamp,
      message: overrides?.logMessage ?? message,
      reply: fallback.reply,
      messageTags: fallback.messageTags,
      replyTags: fallback.replyTags,
      route: fallback.route,
      provider: fallback.provider,
      model: fallback.model
    });
    this.logger.log("fallback_response", {
      provider: fallback.provider,
      model: fallback.model,
      routeTarget: fallback.route.target,
      reasons: fallback.route.reasons
    });

    return fallback;
  }

  private async runPromptStream(
    message: string,
    callbacks: ChatStreamCallbacks,
    overrides?: {
      systemPrompt?: string;
      logMessage?: string;
      interactiveEscalation?: boolean;
      forceLocalOnly?: boolean;
      messageTags?: string[];
      replyTags?: string[];
    }
  ): Promise<ChatResponse> {
    const requestAnalysis = analyzeRequest(message);
    const route = decideRoute(message);
    const effectiveRoute = overrides?.forceLocalOnly
      ? {
          target: "local-small" as const,
          shouldEscalate: false,
          reasons: [...route.reasons, "user declined CLI escalation"]
        }
      : route;
    const systemPrompt = overrides?.systemPrompt ?? this.buildBaseSystemPrompt();
    const messageTags = this.buildMessageTags(overrides);
    const baseReplyTags = this.buildReplyTags(overrides);

    if (
      route.shouldEscalate &&
      !overrides?.forceLocalOnly &&
      overrides?.interactiveEscalation !== false &&
      this.cliLargeProviders.length > 0
    ) {
      const response = await this.buildEscalationConfirmation(
        message,
        route,
        overrides?.logMessage,
        undefined,
        {
          messageTags,
          replyTags: baseReplyTags
        }
      );
      await callbacks.onFinal?.(response);
      return response;
    }

    await callbacks.onStatus?.("Building prompt context...");
    const contextPacket = await this.contextManager.build(systemPrompt, message, requestAnalysis);
    const toolRequirement = this.getToolRequirement(message, contextPacket.prompt, requestAnalysis);
    const providerChain = this.selectProviders(effectiveRoute.target, {
      includeLargeProviders: !overrides?.forceLocalOnly,
      requiresTools: Boolean(toolRequirement)
    });

    this.logger.log("provider_chain", {
      routeTarget: effectiveRoute.target,
      providers: providerChain.map((provider) => provider.name),
      mode: "stream"
    });

    for (const provider of providerChain) {
      this.logger.log("provider_attempt", {
        provider: provider.name,
        routeTarget: effectiveRoute.target,
        mode: "stream"
      });
      await callbacks.onStatus?.(`Streaming from ${provider.name}...`);
      const usesToolingPath = Boolean(
        provider.chatWithTools &&
          this.shouldUseTools(message, contextPacket.prompt, requestAnalysis)
      );

      const result =
        usesToolingPath
          ? await this.runPromptWithTools(
              provider,
              contextPacket.systemPrompt,
              contextPacket.prompt,
              undefined,
              toolRequirement
            )
          : provider.streamGenerate
            ? await provider.streamGenerate(
                {
                  systemPrompt: contextPacket.systemPrompt,
                  prompt: contextPacket.prompt
                },
                {
                  onText: callbacks.onText,
                  onThinking: callbacks.onThinking,
                  onStats: async (stats) => {
                    await callbacks.onStats?.({
                      provider: provider.name,
                      route: effectiveRoute.target,
                      streamMode: "live",
                      ...stats
                    });
                    const meta = [provider.name, "live", `${stats.elapsedMs ?? 0}ms`].filter(Boolean);
                    await callbacks.onStatus?.(meta.join(" • "));
                  }
                }
              )
            : await provider.generate({
                systemPrompt: contextPacket.systemPrompt,
                prompt: contextPacket.prompt
              });

      if (!result.ok || !result.output) {
        this.logger.log("provider_failed", {
          provider: result.provider,
          model: result.model,
          error: result.error ?? "empty output"
        });
        continue;
      }

      const toolCalls = "toolCalls" in result ? result.toolCalls : [];

      const usedLiveStream = Boolean(provider.streamGenerate && !usesToolingPath);

      if (!usedLiveStream) {
        await this.emitSyntheticReply(result.output, callbacks.onText);
      }

      if (!usedLiveStream && "thinking" in result && result.thinking) {
        await callbacks.onThinking?.(result.thinking);
      }

      const memoryToolUsed = toolCalls.some((toolCall) =>
        ["search_memories", "create_memory", "update_memory"].includes(toolCall.name)
      );
      const skillToolUsed = toolCalls.some((toolCall) =>
        ["list_skills", "read_skill"].includes(toolCall.name)
      );
      const mcpToolUsed = toolCalls.some((toolCall) => this.mcpTools.hasTool(toolCall.name));
      const response: ChatResponse = {
        reply: result.output,
        route: effectiveRoute,
        provider: result.provider,
        model: result.model,
        timestamp: new Date().toISOString(),
        messageTags,
        replyTags: this.buildTags(
          baseReplyTags,
          toolCalls.length > 0 ? ["tooling"] : [],
          memoryToolUsed ? ["memory"] : [],
          skillToolUsed ? ["skills"] : [],
          mcpToolUsed ? ["mcp"] : []
        ),
        context: contextPacket.usage,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        thinking: "thinking" in result ? result.thinking : undefined,
        stats:
          "stats" in result && result.stats
            ? usedLiveStream
              ? result.stats
              : {
                  ...result.stats,
                  streamMode: "synthetic"
                }
            : buildGenerationStats({
                streamMode: "synthetic",
                startedAt: Date.now(),
                completedAt: Date.now(),
                characters: result.output.length
              }),
        capabilities: "capabilities" in result ? result.capabilities : undefined
      };

      await this.memoryStore.appendChatLog({
        timestamp: response.timestamp,
        message: overrides?.logMessage ?? message,
        reply: response.reply,
        messageTags: response.messageTags,
        replyTags: response.replyTags,
        route: response.route,
        provider: response.provider,
        model: response.model
      });
      this.logger.log("provider_succeeded", {
        provider: response.provider,
        model: response.model,
        toolCalls: response.toolCalls?.map((toolCall) => toolCall.name) ?? [],
        replyLength: response.reply.length,
        mode: "stream"
      });

      await callbacks.onFinal?.(response);
      this.scheduleMemoryReflection(message, response);
      return response;
    }

    const providerStatuses = await this.getProviderStatuses();
    const realProviderConfigured = this.hasRealProviderForRoute(
      effectiveRoute.target,
      providerStatuses,
      Boolean(toolRequirement)
    );
    const fallbackReply = toolRequirement
      ? toolRequirement.missingToolMessage
      : realProviderConfigured
        ? this.buildUnavailableProviderMessage(effectiveRoute.target, providerStatuses)
        : "smolBro could not reach any configured model provider. Check local runtime or remote API configuration.";
    const timestamp = new Date().toISOString();
    const fallback: ChatResponse = {
      reply: fallbackReply,
      route: {
        target: realProviderConfigured ? effectiveRoute.target : "mock",
        shouldEscalate: effectiveRoute.shouldEscalate,
        reasons: [
          ...effectiveRoute.reasons,
          realProviderConfigured
            ? "configured real providers were unavailable"
            : "all configured providers failed"
        ]
      },
      provider: "system",
      model: "none",
      timestamp,
      messageTags,
      replyTags: this.buildTags(
        baseReplyTags,
        ["system", "warning"],
        realProviderConfigured ? ["provider-unavailable"] : ["mock"]
      ),
      context: contextPacket.usage,
      stats: buildGenerationStats({
        streamMode: "synthetic",
        startedAt: Date.now(),
        completedAt: Date.now(),
        characters: fallbackReply.length
      }),
      capabilities: {
        streaming: false,
        thinking: false
      }
    };

    await this.emitSyntheticReply(fallback.reply, callbacks.onText);
    await this.memoryStore.appendChatLog({
      timestamp,
      message: overrides?.logMessage ?? message,
      reply: fallback.reply,
      messageTags: fallback.messageTags,
      replyTags: fallback.replyTags,
      route: fallback.route,
      provider: fallback.provider,
      model: fallback.model
    });

    await callbacks.onFinal?.(fallback);
    return fallback;
  }

  private async handleEscalationTurn(
    input: ChatRequest,
    options?: {
      logMessage?: string;
      messageTags?: string[];
      replyTags?: string[];
    }
  ): Promise<ChatResponse> {
    const message = input.message.trim();
    const originalPrompt = input.escalation?.originalPrompt?.trim() ?? "";
    const logMessage = options?.logMessage ?? message;
    const baseTags = {
      messageTags: this.buildMessageTags(options),
      replyTags: this.buildReplyTags(options)
    };
    const controlMessageTags = this.buildTags(baseTags.messageTags, ["control", "escalation"]);
    this.logger.log("escalation_turn", {
      stage: input.escalation?.stage,
      messagePreview: message.slice(0, 120),
      originalPromptPreview: originalPrompt.slice(0, 120)
    });

    if (!message || !originalPrompt) {
      return this.runPrompt(input.message, {
        logMessage: options?.logMessage,
        messageTags: options?.messageTags,
        replyTags: options?.replyTags
      });
    }

    if (input.escalation?.stage === "confirm") {
      if (this.isAffirmative(message)) {
        return this.buildCliSelectionPrompt(logMessage, originalPrompt, undefined, {
          messageTags: controlMessageTags,
          replyTags: baseTags.replyTags
        });
      }

      if (this.isNegative(message)) {
        return this.runPrompt(originalPrompt, {
          logMessage,
          interactiveEscalation: false,
          forceLocalOnly: true,
          messageTags: controlMessageTags,
          replyTags: baseTags.replyTags
        });
      }

      return this.buildEscalationConfirmation(
        originalPrompt,
        decideRoute(originalPrompt),
        logMessage,
        'Reply "yes" to choose a configured CLI, or "no" to keep it local.',
        {
          messageTags: controlMessageTags,
          replyTags: baseTags.replyTags
        }
      );
    }

    if (input.escalation?.stage === "select-cli") {
      if (this.isNegative(message)) {
        return this.runPrompt(originalPrompt, {
          logMessage,
          interactiveEscalation: false,
          forceLocalOnly: true,
          messageTags: controlMessageTags,
          replyTags: baseTags.replyTags
        });
      }

      const selectedProvider = this.selectCliProvider(message);

      if (!selectedProvider) {
        return this.buildCliSelectionPrompt(
          logMessage,
          originalPrompt,
          "Choose a configured CLI by name or number, or reply \"no\" to keep it local.",
          {
            messageTags: controlMessageTags,
            replyTags: baseTags.replyTags
          }
        );
      }

      return this.runCliEscalation(selectedProvider, originalPrompt, logMessage, {
        messageTags: controlMessageTags,
        replyTags: baseTags.replyTags
      });
    }

    return this.runPrompt(input.message, {
      logMessage: options?.logMessage,
      messageTags: options?.messageTags,
      replyTags: options?.replyTags
    });
  }

  private async runPromptWithTools(
    provider: ModelProvider,
    systemPrompt: string,
    message: string,
    tools?: ToolDefinition[],
    toolRequirement?: ToolRequirement
  ): Promise<{
    ok: boolean;
    provider: string;
    model: string;
    output: string;
    error?: string;
    toolCalls: ToolExecutionRecord[];
  }> {
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: systemPrompt
      },
      {
        role: "user",
        content: message
      }
    ];
    const toolCalls: ToolExecutionRecord[] = [];
    const requiredToolNames = new Set(toolRequirement?.requiredToolNames ?? []);

    for (let round = 0; round < Orchestrator.MAX_TOOL_ROUNDS; round += 1) {
      this.logger.log("tool_round_started", {
        round: round + 1,
        provider: provider.name
      });

      if (!provider.chatWithTools) {
        return {
          ok: false,
          provider: provider.name,
          model: this.config.models.primarySmall,
          output: "",
          error: "provider does not support tool calls",
          toolCalls
        };
      }

      const result = await provider.chatWithTools({
        messages,
        tools:
          tools ??
          [
            ...this.memoryTools.definitions,
            ...this.skillsTools.definitions,
            ...this.mcpTools.definitions
          ]
      });

      if (!result.ok) {
        this.logger.log("tool_round_failed", {
          round: round + 1,
          provider: result.provider,
          model: result.model,
          error: result.error
        });
        return {
          ok: false,
          provider: result.provider,
          model: result.model,
          output: "",
          error: result.error,
          toolCalls
        };
      }

      const assistantContent = result.content.trim();

      if (assistantContent || result.toolCalls.length > 0) {
        messages.push({
          role: "assistant",
          content: assistantContent || "Using tools to inspect the workspace.",
          toolCalls: result.toolCalls.length > 0 ? result.toolCalls : undefined
        });
      }

      if (result.toolCalls.length === 0) {
        if (
          requiredToolNames.size > 0 &&
          !this.hasSatisfiedToolRequirement(toolCalls, requiredToolNames)
        ) {
          if (toolCalls.length === 0 && round + 1 < Orchestrator.MAX_TOOL_ROUNDS) {
            messages.push({
              role: "user",
              content:
                toolRequirement?.retryMessage ??
                `Use one of these tools before answering: ${[...requiredToolNames].join(", ")}.`
            });
            continue;
          }

          this.logger.log("tool_requirement_not_met", {
            round: round + 1,
            provider: result.provider,
            requiredToolNames: [...requiredToolNames]
          });
          return {
            ok: false,
            provider: result.provider,
            model: result.model,
            output: "",
            error: toolRequirement?.missingToolMessage ?? "required tool was not used",
            toolCalls
          };
        }

        this.logger.log("tool_round_completed", {
          round: round + 1,
          provider: result.provider,
          assistantContentLength: assistantContent.length
        });
        return {
          ok: true,
          provider: result.provider,
          model: result.model,
          output: assistantContent,
          toolCalls
        };
      }

      let attemptedRequiredTool = false;
      let successfulRequiredTool = false;

      for (const toolCall of result.toolCalls) {
        const execution = await this.executeTool(toolCall.name, toolCall.arguments, toolCall.id);

        if (requiredToolNames.has(toolCall.name)) {
          attemptedRequiredTool = true;
          successfulRequiredTool = successfulRequiredTool || execution.result.ok;
        }

        toolCalls.push(execution.record);
        messages.push({
          role: "tool",
          toolName: toolCall.name,
          toolCallId: toolCall.id,
          content: execution.modelContent
        });
      }

      if (
        requiredToolNames.size > 0 &&
        attemptedRequiredTool &&
        !successfulRequiredTool &&
        !this.hasSatisfiedToolRequirement(toolCalls, requiredToolNames)
      ) {
        return {
          ok: false,
          provider: result.provider,
          model: result.model,
          output: "",
          error: toolRequirement?.missingToolMessage ?? "required tool failed",
          toolCalls
        };
      }
    }

    return {
      ok: false,
      provider: provider.name,
      model: this.config.models.primarySmall,
      output: "",
      error: `tool loop exceeded ${Orchestrator.MAX_TOOL_ROUNDS} rounds`,
      toolCalls
    };
  }

  private shouldUseTools(
    message: string,
    contextPrompt?: string,
    analysis = analyzeRequest(message)
  ): boolean {
    if (analysis.requiredToolNames.length > 0) {
      return true;
    }

    if (this.hasDirectToolIntent(message)) {
      return true;
    }

    if (this.skillsTools.shouldUseTools(message)) {
      return true;
    }

    if (/\bmcp\b/i.test(message) && this.mcpTools.getStatuses().length > 0) {
      return true;
    }

    if (!this.isToolContinuation(message)) {
      return false;
    }

    return (
      this.hasDirectToolIntent(contextPrompt ?? "") ||
      this.hasLiveWebLookupIntent(contextPrompt ?? "")
    );
  }

  private hasDirectToolIntent(message: string): boolean {
    return (
      /(file|files|folder|directory|repo|repository|workspace|codebase|project|read|open|list|browse|page|website|url|link|visit|check|inspect|extract|fetch|summarize)\b|https?:\/\/|(?:^|[\s(])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s)]*)?/i.test(
        message
      ) ||
      /(remember\b|don'?t forget|for future reference|my name is|call me\b|i prefer\b|i'd prefer|my preference|from now on|always answer|never answer|i like\b|i dislike\b|i hate\b|my favorite|important about me|you should remember|please remember)/i.test(
        message
      )
    );
  }

  private getToolRequirement(
    message: string,
    contextPrompt?: string,
    analysis = analyzeRequest(message)
  ): ToolRequirement | undefined {
    const skillToolRequirement = this.skillsTools.getToolRequirement(message);

    if (skillToolRequirement) {
      return skillToolRequirement;
    }

    if (/\bmcp\b/i.test(message) && this.mcpTools.getStatuses().length > 0) {
      return {
        requiredToolNames: ["list_mcp_tools"],
        missingToolMessage: "smolBro did not inspect the configured MCP tools before answering.",
        retryMessage: "Use list_mcp_tools before answering this MCP capabilities question."
      };
    }

    if (analysis.isLiveDataRequest) {
      return {
        requiredToolNames: ["list_mcp_tools"],
        missingToolMessage: this.buildMcpCapabilityMessage(
          "live web lookup",
          "This bot no longer has built-in browser tools."
        ),
        retryMessage:
          "Use list_mcp_tools first. If a suitable MCP web or browser tool exists, use it before answering."
      };
    }

    if (analysis.isWorkspaceRequest) {
      return {
        requiredToolNames: ["list_mcp_tools"],
        missingToolMessage:
          this.buildMcpCapabilityMessage(
            "workspace inspection",
            "This bot no longer has built-in filesystem tools."
          ),
        retryMessage:
          "Use list_mcp_tools first. If a suitable MCP filesystem or repo tool exists, use it before answering this repo question."
      };
    }

    if (analysis.isMemoryWriteRequest || analysis.isMemoryLookupRequest) {
      return {
        requiredToolNames: ["search_memories", "create_memory", "update_memory"],
        missingToolMessage:
          "smolBro did not verify this memory-related request against durable memory tools.",
        retryMessage:
          "Use a memory tool before answering. Search first when duplication is possible."
      };
    }

    if (!this.requiresMcpTool(message, contextPrompt, analysis)) {
      return undefined;
    }

    return {
      requiredToolNames: ["list_mcp_tools"],
      missingToolMessage: this.buildMcpCapabilityMessage(
        "external verification",
        "This bot no longer has built-in browser tools."
      ),
      retryMessage:
        "Use list_mcp_tools first. If a suitable MCP tool exists, use it before answering."
    };
  }

  private requiresMcpTool(
    message: string,
    contextPrompt?: string,
    analysis = analyzeRequest(message)
  ): boolean {
    if (analysis.isLiveDataRequest) {
      return true;
    }

    if (!this.isToolContinuation(message)) {
      return false;
    }

    return this.hasLiveWebLookupIntent(contextPrompt ?? "");
  }

  private hasLiveWebLookupIntent(message: string): boolean {
    return analyzeRequest(message).isLiveDataRequest;
  }

  private buildMcpCapabilityMessage(capability: string, prefix?: string): string {
    if (this.mcpTools.getStatuses().length === 0) {
      return `${prefix ?? "No relevant tool is configured."} Configure an MCP server that can handle ${capability}.`;
    }

    return `${prefix ?? "smolBro could not satisfy this request."} It checked MCP availability first and is refusing to answer from guesswork.`;
  }

  private hasSatisfiedToolRequirement(
    toolCalls: ToolExecutionRecord[],
    requiredToolNames: Set<string>
  ): boolean {
    return toolCalls.some((toolCall) => requiredToolNames.has(toolCall.name));
  }

  private isToolContinuation(message: string): boolean {
    const normalized = message.trim();

    if (!normalized || normalized.length > 80) {
      return false;
    }

    return /^(y|yes|ok|okay|sure|please do|do it|go ahead|continue|yes please|open it|check it|read it|extract it|show me|do that|that one)\b/i.test(
      normalized
    );
  }

  private scheduleMemoryReflection(message: string, response: ChatResponse): void {
    if (!this.shouldRunMemoryReflection(message, response)) {
      return;
    }

    this.memoryReflectionQueue = this.memoryReflectionQueue
      .catch(() => undefined)
      .then(async () => {
        await this.runMemoryReflection(message, response);
      })
      .catch((error) => {
        this.logger.log("memory_reflection_failed", {
          error: error instanceof Error ? error.message : "unknown memory reflection error"
        });
      });
  }

  private shouldRunMemoryReflection(message: string, response: ChatResponse): boolean {
    if (!message.trim()) {
      return false;
    }

    if (response.provider === "system" || response.model === "none") {
      return false;
    }

    const combinedTags = new Set([...response.messageTags, ...response.replyTags]);

    if (
      combinedTags.has("background") ||
      combinedTags.has("control") ||
      combinedTags.has("integration")
    ) {
      return false;
    }

    if (
      response.toolCalls?.some((toolCall) =>
        ["search_memories", "create_memory", "update_memory"].includes(toolCall.name)
      )
    ) {
      return false;
    }

    return this.shouldReflectOnMemory(message);
  }

  private shouldReflectOnMemory(message: string): boolean {
    return /(remember\b|don'?t forget|for future reference|my name is|call me\b|i am\b|i'm\b|i live in\b|i work at\b|my pronouns are\b|my timezone is\b|i prefer\b|i'd prefer\b|my preference|from now on|always answer|never answer|i like\b|i dislike\b|i hate\b|my favorite|important about me|you should remember|please remember)/i.test(
      message
    );
  }

  private async runMemoryReflection(message: string, response: ChatResponse): Promise<void> {
    const providers = [this.primarySmallProvider].filter((provider) => provider.isConfigured());

    if (providers.length === 0) {
      return;
    }

    const systemPrompt = `${this.config.personality} You are running a background durable-memory reflection pass after a completed assistant reply. You are not answering the user. Decide whether the completed exchange warrants a durable memory update. Only use memory tools. Store only stable user preferences, identity details, recurring workflow instructions, and lasting project facts. Never store temporary requests, one-off tasks, transient moods, secrets, credentials, or speculative facts. Search memories before creating a new one when duplication is possible. Update an existing memory by id when newer information supersedes it. If nothing should be stored, do not call any tool and reply exactly "memory_action: none". If you do use tools, finish with a short line starting with "memory_action:" that summarizes the change.`;
    const prompt = [
      "Completed exchange:",
      `User message:\n${message}`,
      `Assistant reply:\n${response.reply}`
    ].join("\n\n");

    for (const provider of providers) {
      const result = await this.runPromptWithTools(
        provider,
        systemPrompt,
        prompt,
        [...this.memoryTools.definitions]
      );

      if (!result.ok) {
        this.logger.log("memory_reflection_provider_failed", {
          provider: result.provider,
          model: result.model,
          error: result.error ?? "unknown reflection failure"
        });
        continue;
      }

      if (result.toolCalls.length === 0) {
        this.logger.log("memory_reflection_skipped", {
          provider: result.provider,
          model: result.model,
          output: result.output
        });
        return;
      }

      const timestamp = new Date().toISOString();
      const summary = result.output.trim() || this.summarizeMemoryToolCalls(result.toolCalls);

      await this.memoryStore.appendChatLog({
        timestamp,
        message: `[memory-reflection] ${this.summarizeForLog(message, 180)}`,
        reply: summary,
        messageTags: this.buildTags(["user", "background", "control", "memory", "reflection"]),
        replyTags: this.buildTags([
          "assistant",
          "background",
          "control",
          "memory",
          "reflection",
          "tooling"
        ]),
        route: {
          target: "local-small",
          shouldEscalate: false,
          reasons: ["post-reply memory reflection"]
        },
        provider: result.provider,
        model: result.model
      });
      this.logger.log("memory_reflection_succeeded", {
        provider: result.provider,
        model: result.model,
        toolCalls: result.toolCalls.map((toolCall) => toolCall.name),
        summary
      });
      return;
    }
  }

  private summarizeMemoryToolCalls(toolCalls: ToolExecutionRecord[]): string {
    return `memory_action: ${toolCalls.map((toolCall) => toolCall.resultSummary).join("; ")}`;
  }

  private summarizeForLog(value: string, maxLength: number): string {
    const normalized = value.replace(/\s+/g, " ").trim();

    if (normalized.length <= maxLength) {
      return normalized;
    }

    return `${normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
  }

  private async emitSyntheticReply(
    reply: string,
    onText?: (text: string) => void | Promise<void>
  ): Promise<void> {
    if (!onText || !reply) {
      return;
    }

    const chunkSize = 48;

    for (let index = 0; index < reply.length; index += chunkSize) {
      await onText(reply.slice(index, index + chunkSize));
    }
  }

  private async runScheduledJob(job: JobRecord): Promise<void> {
    const startedAt = new Date().toISOString();
    const jobRunId = await this.memoryStore.markJobRunning(job.id, startedAt);
    this.logger.log("job_run_started", {
      jobId: job.id,
      name: job.name,
      startedAt
    });

    try {
      const response = await this.runPrompt(job.prompt, {
        systemPrompt: `${this.config.personality} You are executing a scheduled background task. Be concise, reliable, and action-oriented.`,
        logMessage: `[job:${job.id}:${job.name}] ${job.prompt}`,
        interactiveEscalation: false,
        messageTags: ["user", "background", "job"],
        replyTags: ["assistant", "background", "job"]
      });

      await this.memoryStore.completeJobRun({
        jobId: job.id,
        jobRunId,
        completedAt: new Date().toISOString(),
        success: true,
        resultPreview: response.reply.slice(0, 280),
        error: null
      });
      this.logger.log("job_run_succeeded", {
        jobId: job.id,
        jobRunId,
        replyLength: response.reply.length
      });
    } catch (error) {
      await this.memoryStore.completeJobRun({
        jobId: job.id,
        jobRunId,
        completedAt: new Date().toISOString(),
        success: false,
        resultPreview: null,
        error: error instanceof Error ? error.message : "unknown scheduled job error"
      });
      this.logger.log("job_run_failed", {
        jobId: job.id,
        jobRunId,
        error: error instanceof Error ? error.message : "unknown scheduled job error"
      });
    }
  }

  private selectProviders(
    routeTarget: string,
    options?: { includeLargeProviders?: boolean; requiresTools?: boolean }
  ): ModelProvider[] {
    const providers: ModelProvider[] = [];
    const includeLargeProviders = options?.includeLargeProviders ?? true;
    const requiresTools = options?.requiresTools ?? false;

    if (includeLargeProviders && routeTarget === "remote-large" && !requiresTools) {
      if (this.cliLargeProviders[0]?.isConfigured()) {
        providers.push(this.cliLargeProviders[0]);
      }

      if (this.remoteLargeProvider.isConfigured()) {
        providers.push(this.remoteLargeProvider);
      }
    }

    if (this.primarySmallProvider.isConfigured()) {
      providers.push(this.primarySmallProvider);
    }

    if (
      this.config.enableMock &&
      !requiresTools &&
      !this.hasRealProviderForRoute(routeTarget, undefined, requiresTools)
    ) {
      providers.push(this.mockProvider);
    }

    return providers;
  }

  private hasRealProviderForRoute(
    routeTarget: string,
    providerStatuses?: Record<string, ProviderStatus>,
    requiresTools = false
  ): boolean {
    const primarySmallConfigured = providerStatuses
      ? providerStatuses.primarySmall.configured
      : this.primarySmallProvider.isConfigured();
    const cliConfigured = providerStatuses
      ? providerStatuses.cliLarge.configured
      : this.cliLargeProviders.some((provider) => provider.isConfigured());
    const remoteConfigured = providerStatuses
      ? providerStatuses.remoteLarge.configured
      : this.remoteLargeProvider.isConfigured();

    if (requiresTools) {
      return primarySmallConfigured;
    }

    if (routeTarget === "remote-large") {
      return cliConfigured || remoteConfigured || primarySmallConfigured;
    }

    return primarySmallConfigured;
  }

  private buildUnavailableProviderMessage(
    routeTarget: string,
    providerStatuses: Record<string, ProviderStatus>
  ): string {
    const relevantStatuses =
      routeTarget === "remote-large"
        ? [
            providerStatuses.cliLarge,
            providerStatuses.remoteLarge,
            providerStatuses.primarySmall
          ]
        : [providerStatuses.primarySmall];

    const details = relevantStatuses
      .filter((status) => status.configured)
      .map((status) => `${status.model}: ${status.details.join("; ")}`);

    const allLoading =
      relevantStatuses.filter((status) => status.configured).length > 0 &&
      relevantStatuses
        .filter((status) => status.configured)
        .every((status) =>
          status.details.some((detail) => detail.toLowerCase().includes("runtime is starting"))
        );

    if (allLoading) {
      return "smolBro is warming up the local models. Try the same message again in a few seconds.";
    }

    return `smolBro expected a real model provider but could not use one. ${details.join(" | ")}`;
  }

  private async buildEscalationConfirmation(
    originalPrompt: string,
    route = decideRoute(originalPrompt),
    logMessage = originalPrompt,
    suffix = 'Should I ask a bigger model for help? Reply "yes" or "no".',
    tags?: ChatTagOptions
  ): Promise<ChatResponse> {
    const reasonSummary = route.reasons.join("; ");
    const reply = `This looks like it may need a bigger model because ${reasonSummary}. ${suffix}`;
    const timestamp = new Date().toISOString();
    const messageTags = this.buildMessageTags(tags);
    const replyTags = this.buildTags(
      this.buildReplyTags(tags),
      ["system", "control", "escalation"]
    );
    const response: ChatResponse = {
      reply,
      route,
      provider: "system",
      model: "escalation-gate",
      timestamp,
      messageTags,
      replyTags,
      escalation: {
        stage: "confirm",
        originalPrompt
      }
    };

    await this.memoryStore.appendChatLog({
      timestamp,
      message: logMessage,
      reply,
      messageTags,
      replyTags,
      route,
      provider: response.provider,
      model: response.model
    });

    return response;
  }

  private async buildCliSelectionPrompt(
    logMessage: string,
    originalPrompt: string,
    prefix = "Available preconfigured CLIs:",
    tags?: ChatTagOptions
  ): Promise<ChatResponse> {
    const route = decideRoute(originalPrompt);
    const options = this.getCliEscalationOptions();
    const optionText = options
      .map((option, index) => `${index + 1}. ${option.label} (${option.id})`)
      .join(" ");
    const reply = `${prefix} ${optionText} Reply with a name or number to use one.`;
    const timestamp = new Date().toISOString();
    const messageTags = this.buildMessageTags(tags);
    const replyTags = this.buildTags(
      this.buildReplyTags(tags),
      ["system", "control", "escalation"]
    );
    const response: ChatResponse = {
      reply,
      route,
      provider: "system",
      model: "escalation-gate",
      timestamp,
      messageTags,
      replyTags,
      escalation: {
        stage: "select-cli",
        originalPrompt,
        options
      }
    };

    await this.memoryStore.appendChatLog({
      timestamp,
      message: logMessage,
      reply,
      messageTags,
      replyTags,
      route,
      provider: response.provider,
      model: response.model
    });

    return response;
  }

  private async runCliEscalation(
    provider: CliProvider,
    originalPrompt: string,
    logMessage: string,
    tags?: ChatTagOptions
  ): Promise<ChatResponse> {
    const route = decideRoute(originalPrompt);
    const systemPrompt = `${this.config.personality} You are the larger-model helper selected by the user after the local model asked for assistance. Answer the user's original prompt directly and clearly.`;
    const contextPacket = await this.contextManager.build(systemPrompt, originalPrompt);
    const result = await provider.generate({
      systemPrompt: contextPacket.systemPrompt,
      prompt: contextPacket.prompt
    });

    const timestamp = new Date().toISOString();
    const messageTags = this.buildMessageTags(tags);
    const replyTags = this.buildTags(this.buildReplyTags(tags), ["escalated", "cli"]);

    if (!result.ok || !result.output) {
      const reply = result.error
        ? `The selected CLI helper failed: ${result.error}`
        : "The selected CLI helper did not return any output.";
      const failure: ChatResponse = {
        reply,
        route,
        provider: result.provider,
        model: result.model,
        timestamp,
        messageTags,
        replyTags: this.buildTags(replyTags, ["system", "error", "control", "escalation"]),
        context: contextPacket.usage,
        escalation: {
          stage: "select-cli",
          originalPrompt,
          options: this.getCliEscalationOptions()
        }
      };

      await this.memoryStore.appendChatLog({
        timestamp,
        message: logMessage,
        reply,
        messageTags,
        replyTags: failure.replyTags,
        route,
        provider: failure.provider,
        model: failure.model
      });

      return failure;
    }

    const response: ChatResponse = {
      reply: result.output,
      route: {
        ...route,
        shouldEscalate: true,
        reasons: [...route.reasons, `user approved CLI escalation via ${provider.id}`]
      },
      provider: result.provider,
      model: result.model,
      timestamp,
      messageTags,
      replyTags,
      context: contextPacket.usage
    };

    await this.memoryStore.appendChatLog({
      timestamp,
      message: logMessage,
      reply: response.reply,
      messageTags: response.messageTags,
      replyTags: response.replyTags,
      route: response.route,
      provider: response.provider,
      model: response.model
    });

    return response;
  }

  private getCliEscalationOptions(): CliEscalationOption[] {
    return this.cliLargeProviders.map((provider) => ({
      id: provider.id,
      label: provider.label,
      description: provider.description
    }));
  }

  private selectCliProvider(selection: string): CliProvider | undefined {
    const normalized = selection.trim().toLowerCase();
    const numericSelection = Number.parseInt(normalized, 10);

    if (Number.isInteger(numericSelection) && numericSelection >= 1) {
      return this.cliLargeProviders[numericSelection - 1];
    }

    return this.cliLargeProviders.find((provider) => {
      return (
        normalized === provider.id.toLowerCase() ||
        normalized === provider.label.toLowerCase() ||
        normalized.includes(provider.id.toLowerCase()) ||
        normalized.includes(provider.label.toLowerCase())
      );
    });
  }

  private isAffirmative(message: string): boolean {
    return /^(y|yes|ok|okay|sure|do it|use a bigger model|ask|go ahead)\b/i.test(message.trim());
  }

  private isNegative(message: string): boolean {
    return /^(n|no|nah|nope|keep it local|stay local|local only|cancel)\b/i.test(message.trim());
  }

  private buildMessageTags(tags?: ChatTagOptions): string[] {
    return this.buildTags(tags?.messageTags ?? ["user", "interactive", "web"]);
  }

  private buildReplyTags(tags?: ChatTagOptions): string[] {
    return this.buildTags(tags?.replyTags ?? ["assistant", "interactive", "web"]);
  }

  private buildTags(...tagSets: Array<string[] | undefined>): string[] {
    const normalized = new Set<string>();

    for (const tagSet of tagSets) {
      for (const tag of tagSet ?? []) {
        const value = tag.trim().toLowerCase();

        if (value) {
          normalized.add(value);
        }
      }
    }

    return [...normalized];
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    callId: string
  ): Promise<{
    result: { ok: boolean; summary: string; data: unknown };
    record: ToolExecutionRecord;
    modelContent: string;
  }> {
    this.logger.log("tool_execute_requested", {
      name,
      callId,
      args
    });
    const memoryToolNames = new Set(
      this.memoryTools.definitions.map((definition) => definition.function.name)
    );
    const skillToolNames = new Set(
      this.skillsTools.definitions.map((definition) => definition.function.name)
    );

    const execution =
      memoryToolNames.has(name)
        ? await this.memoryTools.execute(name, args, callId)
        : skillToolNames.has(name)
          ? await this.skillsTools.execute(name, args, callId)
          : this.mcpTools.hasTool(name)
            ? await this.mcpTools.execute(name, args, callId)
            : {
                result: {
                  ok: false,
                  summary: `tool "${name}" is not available`,
                  data: {
                    error: `unknown tool "${name}"`
                  }
                },
                record: {
                  id: callId,
                  name,
                  arguments: args,
                  resultSummary: `tool "${name}" is not available`
                },
                modelContent: JSON.stringify(
                  {
                    tool: name,
                    ok: false,
                    summary: `tool "${name}" is not available`,
                    data: {
                      error: `unknown tool "${name}"`
                    }
                  },
                  null,
                  2
                )
              };
    this.logger.log("tool_execute_completed", {
      name,
      callId,
      ok: execution.result.ok,
      summary: execution.result.summary
    });

    return execution;
  }
}
