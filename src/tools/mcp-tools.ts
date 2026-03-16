import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { createDebugLogger } from "../debug.ts";
import type {
  AppConfig,
  McpServerConfig,
  McpServerStatus,
  ToolDefinition,
  ToolExecutionRecord,
  ToolExecutionResult
} from "../types.ts";

interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcResponseMessage {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: JsonRpcError;
  method?: string;
  params?: unknown;
}

interface McpToolDescriptor {
  serverId: string;
  serverToolName: string;
  mappedName: string;
  description: string;
  inputSchema: ToolDefinition["function"]["parameters"];
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const CLIENT_PROTOCOL_VERSION = "2024-11-05";
const MAX_MCP_SUMMARY_CHARS = 320;

function sanitizeToolSegment(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "tool";
}

function buildMappedToolName(serverId: string, toolName: string): string {
  const prefix = `mcp_${sanitizeToolSegment(serverId)}_${sanitizeToolSegment(toolName)}`;

  if (prefix.length <= 64) {
    return prefix;
  }

  const hash = createHash("sha1").update(`${serverId}:${toolName}`).digest("hex").slice(0, 8);
  return `${prefix.slice(0, 55)}_${hash}`;
}

function summarizeText(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();

  if (normalized.length <= MAX_MCP_SUMMARY_CHARS) {
    return normalized;
  }

  return `${normalized.slice(0, MAX_MCP_SUMMARY_CHARS - 1).trimEnd()}…`;
}

class McpStdioClient {
  private readonly logger: ReturnType<typeof createDebugLogger>;

  private child: ChildProcessWithoutNullStreams | null = null;

  private buffer = "";

  private nextId = 1;

  private readonly pending = new Map<number, PendingRequest>();

  private tools: McpToolDescriptor[] = [];

  private status: McpServerStatus;

  public constructor(
    private readonly server: McpServerConfig,
    private readonly requestTimeoutMs: number
  ) {
    this.logger = createDebugLogger(`mcp:${server.id}`);
    this.status = {
      id: server.id,
      configured: true,
      connected: false,
      toolCount: 0,
      details: server.description ? [server.description] : []
    };
    process.once("exit", () => {
      void this.close();
    });
  }

  public async initialize(): Promise<void> {
    this.child = spawn(this.server.command, this.server.args, {
      cwd: this.server.cwd,
      env: {
        ...process.env,
        ...this.server.env
      },
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      this.flushBuffer();
    });
    this.child.stderr.on("data", (chunk: string) => {
      const message = chunk.trim();

      if (message) {
        this.logger.log("stderr", {
          message
        });
      }
    });
    this.child.on("error", (error) => {
      this.rejectAllPending(error instanceof Error ? error : new Error("unknown MCP process error"));
      this.status = {
        ...this.status,
        connected: false,
        details: [error instanceof Error ? error.message : "unknown MCP process error"]
      };
    });
    this.child.on("exit", (code, signal) => {
      const reason = `MCP server exited${typeof code === "number" ? ` with code ${code}` : ""}${
        signal ? ` via ${signal}` : ""
      }`;
      this.rejectAllPending(new Error(reason));
      this.status = {
        ...this.status,
        connected: false,
        toolCount: this.tools.length,
        details: [reason]
      };
    });

    try {
      const initializeResult = (await this.sendRequest("initialize", {
        protocolVersion: CLIENT_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: {
          name: "smolBro",
          version: "0.1.0"
        }
      })) as {
        protocolVersion?: string;
        serverInfo?: {
          name?: string;
          version?: string;
        };
      };
      await this.sendNotification("notifications/initialized");
      this.status.compatibilityMode = "standard";
      this.status.protocolVersion = initializeResult.protocolVersion;
      this.status.serverName = initializeResult.serverInfo?.name;
      this.status.serverVersion = initializeResult.serverInfo?.version;
    } catch (error) {
      this.logger.log("initialize_failed", {
        error: error instanceof Error ? error.message : "unknown MCP initialize error"
      });
      this.status.compatibilityMode = "legacy-no-initialize";
    }

    try {
      await this.refreshTools();
      this.status.connected = true;
    } catch (error) {
      this.status = {
        ...this.status,
        connected: false,
        toolCount: 0,
        details: [
          error instanceof Error ? error.message : "failed to list tools from MCP server"
        ]
      };
    }
  }

  public getStatus(): McpServerStatus {
    return {
      ...this.status,
      toolCount: this.tools.length
    };
  }

  public getToolDefinitions(): ToolDefinition[] {
    return this.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.mappedName,
        description: `[MCP ${tool.serverId}] ${tool.description}`.trim(),
        parameters: tool.inputSchema
      }
    }));
  }

  public hasTool(mappedName: string): boolean {
    return this.tools.some((tool) => tool.mappedName === mappedName);
  }

  public async execute(
    mappedName: string,
    args: Record<string, unknown>,
    callId: string
  ): Promise<{ result: ToolExecutionResult; record: ToolExecutionRecord; modelContent: string }> {
    const tool = this.tools.find((candidate) => candidate.mappedName === mappedName);

    if (!tool) {
      const result = this.errorResult(`tool "${mappedName}" is not available`);
      return {
        result,
        record: {
          id: callId,
          name: mappedName,
          arguments: args,
          resultSummary: result.summary
        },
        modelContent: this.formatResultForModel(mappedName, result)
      };
    }

    try {
      const payload = (await this.sendRequest("tools/call", {
        name: tool.serverToolName,
        arguments: args
      })) as {
        content?: Array<{ type?: string; text?: string }>;
        structuredContent?: unknown;
        isError?: boolean;
      };
      const textContent = Array.isArray(payload.content)
        ? payload.content
            .map((entry) => (entry.type === "text" ? entry.text?.trim() ?? "" : ""))
            .filter(Boolean)
            .join("\n\n")
        : "";
      const result: ToolExecutionResult = payload.isError
        ? this.errorResult(
            summarizeText(textContent || `MCP tool ${tool.serverToolName} reported an error`)
          )
        : {
            ok: true,
            summary: `called ${tool.serverToolName} on MCP server ${tool.serverId}`,
            data: {
              serverId: tool.serverId,
              toolName: tool.serverToolName,
              content: payload.content ?? [],
              structuredContent: payload.structuredContent ?? null
            }
          };

      return {
        result,
        record: {
          id: callId,
          name: mappedName,
          arguments: args,
          resultSummary: result.summary
        },
        modelContent: this.formatResultForModel(mappedName, result)
      };
    } catch (error) {
      const result = this.errorResult(
        error instanceof Error ? error.message : `failed to call MCP tool ${tool.serverToolName}`
      );
      return {
        result,
        record: {
          id: callId,
          name: mappedName,
          arguments: args,
          resultSummary: result.summary
        },
        modelContent: this.formatResultForModel(mappedName, result)
      };
    }
  }

  public async close(): Promise<void> {
    this.rejectAllPending(new Error("MCP server closed"));

    if (!this.child) {
      return;
    }

    this.child.stdin.end();
    this.child.kill("SIGTERM");
    this.child = null;
  }

  private async refreshTools(): Promise<void> {
    const payload = (await this.sendRequest("tools/list", {})) as {
      tools?: Array<{
        name?: string;
        description?: string;
        inputSchema?: {
          type?: string;
          properties?: Record<string, unknown>;
          required?: string[];
        };
      }>;
      protocolVersion?: string;
      serverInfo?: {
        name?: string;
        version?: string;
      };
    };
    const tools = Array.isArray(payload.tools) ? payload.tools : [];
    this.tools = tools
      .map((tool) => {
        const toolName = typeof tool.name === "string" ? tool.name.trim() : "";

        if (!toolName) {
          return null;
        }

        return {
          serverId: this.server.id,
          serverToolName: toolName,
          mappedName: buildMappedToolName(this.server.id, toolName),
          description:
            typeof tool.description === "string" && tool.description.trim().length > 0
              ? tool.description.trim()
              : `MCP tool ${toolName}`,
          inputSchema:
            tool.inputSchema?.type === "object"
              ? {
                  type: "object",
                  properties: tool.inputSchema.properties ?? {},
                  required: tool.inputSchema.required
                }
              : {
                  type: "object",
                  properties: {}
                }
        } satisfies McpToolDescriptor;
      })
      .filter((tool): tool is McpToolDescriptor => tool !== null);

    this.status = {
      ...this.status,
      connected: true,
      toolCount: this.tools.length,
      details: [
        this.server.description ? this.server.description : `spawned ${this.server.command}`,
        `exposed ${this.tools.length} MCP tool${this.tools.length === 1 ? "" : "s"}`
      ]
    };
  }

  private flushBuffer(): void {
    while (true) {
      const newlineIndex = this.buffer.indexOf("\n");

      if (newlineIndex === -1) {
        return;
      }

      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);

      if (!line) {
        continue;
      }

      try {
        const message = JSON.parse(line) as JsonRpcResponseMessage;
        this.handleMessage(message);
      } catch (error) {
        this.logger.log("parse_failed", {
          line,
          error: error instanceof Error ? error.message : "unknown parse error"
        });
      }
    }
  }

  private handleMessage(message: JsonRpcResponseMessage): void {
    if (typeof message.id === "number") {
      const pending = this.pending.get(message.id);

      if (!pending) {
        return;
      }

      clearTimeout(pending.timer);
      this.pending.delete(message.id);

      if (message.error) {
        pending.reject(new Error(message.error.message));
        return;
      }

      pending.resolve(message.result);
      return;
    }

    if (message.method === "notifications/tools/list_changed") {
      void this.refreshTools().catch((error) => {
        this.logger.log("refresh_tools_failed", {
          error: error instanceof Error ? error.message : "unknown tool refresh error"
        });
      });
    }
  }

  private sendNotification(method: string, params?: unknown): Promise<void> {
    if (!this.child) {
      return Promise.reject(new Error("MCP server is not running"));
    }

    this.child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method,
        params
      })}\n`
    );

    return Promise.resolve();
  }

  private sendRequest(method: string, params?: unknown): Promise<unknown> {
    if (!this.child) {
      return Promise.reject(new Error("MCP server is not running"));
    }

    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params
    });

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out for ${this.server.id}:${method}`));
      }, this.requestTimeoutMs);

      this.pending.set(id, {
        resolve,
        reject,
        timer
      });

      this.child?.stdin.write(`${payload}\n`, (error) => {
        if (!error) {
          return;
        }

        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private errorResult(message: string): ToolExecutionResult {
    return {
      ok: false,
      summary: message,
      data: {
        error: message
      }
    };
  }

  private formatResultForModel(name: string, result: ToolExecutionResult): string {
    return JSON.stringify(
      {
        tool: name,
        ok: result.ok,
        summary: result.summary,
        data: result.data
      },
      null,
      2
    );
  }
}

export class McpTools {
  private readonly logger = createDebugLogger("mcp-tools");

  private readonly clients: McpStdioClient[] = [];

  public constructor(private readonly config: AppConfig["mcp"]) {}

  public get definitions(): ToolDefinition[] {
    const listTool: ToolDefinition = {
      type: "function",
      function: {
        name: "list_mcp_tools",
        description:
          "List configured MCP servers and their exposed tools. Use this when the user asks what MCP tools or MCP servers are available.",
        parameters: {
          type: "object",
          properties: {}
        }
      }
    };

    return [
      listTool,
      ...this.clients.flatMap((client) => client.getToolDefinitions())
    ];
  }

  public async initialize(): Promise<void> {
    for (const server of this.config.servers) {
      const client = new McpStdioClient(server, this.config.requestTimeoutMs);
      this.clients.push(client);

      try {
        await client.initialize();
      } catch (error) {
        this.logger.log("client_initialize_failed", {
          serverId: server.id,
          error: error instanceof Error ? error.message : "unknown MCP initialization error"
        });
      }
    }
  }

  public getStatuses(): McpServerStatus[] {
    return this.clients.map((client) => client.getStatus());
  }

  public hasTool(name: string): boolean {
    if (name === "list_mcp_tools") {
      return true;
    }

    return this.clients.some((client) => client.hasTool(name));
  }

  public async execute(
    name: string,
    args: Record<string, unknown>,
    callId: string
  ): Promise<{ result: ToolExecutionResult; record: ToolExecutionRecord; modelContent: string }> {
    if (name === "list_mcp_tools") {
      const result: ToolExecutionResult = {
        ok: true,
        summary: `listed ${this.clients.length} MCP server${this.clients.length === 1 ? "" : "s"}`,
        data: {
          servers: this.clients.map((client) => {
            const status = client.getStatus();
            const tools = client.getToolDefinitions().map((definition) => ({
              name: definition.function.name,
              description: definition.function.description
            }));

            return {
              ...status,
              tools
            };
          })
        }
      };

      return {
        result,
        record: {
          id: callId,
          name,
          arguments: args,
          resultSummary: result.summary
        },
        modelContent: JSON.stringify(
          {
            tool: name,
            ok: result.ok,
            summary: result.summary,
            data: result.data
          },
          null,
          2
        )
      };
    }

    const client = this.clients.find((candidate) => candidate.hasTool(name));

    if (!client) {
      const result: ToolExecutionResult = {
        ok: false,
        summary: `tool "${name}" is not available`,
        data: {
          error: `unknown tool "${name}"`
        }
      };

      return {
        result,
        record: {
          id: callId,
          name,
          arguments: args,
          resultSummary: result.summary
        },
        modelContent: JSON.stringify(
          {
            tool: name,
            ok: result.ok,
            summary: result.summary,
            data: result.data
          },
          null,
          2
        )
      };
    }

    return client.execute(name, args, callId);
  }

  public async close(): Promise<void> {
    await Promise.all(this.clients.map((client) => client.close()));
  }
}
