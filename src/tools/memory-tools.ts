import { MemoryStore } from "../memory/store.ts";
import type {
  ToolDefinition,
  ToolExecutionRecord,
  ToolExecutionResult
} from "../types.ts";

const DEFAULT_SEARCH_LIMIT = 5;
const MAX_SEARCH_LIMIT = 10;
const MAX_MEMORY_CONTENT_CHARS = 600;
const MAX_TAGS = 8;

export class MemoryTools {
  public readonly definitions: ToolDefinition[] = [
    {
      type: "function",
      function: {
        name: "search_memories",
        description:
          "Search stored durable memories before creating or updating one. Use this to find an existing memory ID or check whether something is already known.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Keywords describing the memory to look up."
            },
            limit: {
              type: "integer",
              description: `Maximum number of results to return. Defaults to ${DEFAULT_SEARCH_LIMIT}.`
            }
          },
          required: ["query"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "create_memory",
        description:
          "Create a durable memory for stable user preferences, identity, recurring tasks, or lasting project facts. Do not store one-off requests or short-lived context.",
        parameters: {
          type: "object",
          properties: {
            kind: {
              type: "string",
              description: "Short memory category such as preference, profile, project, or note."
            },
            content: {
              type: "string",
              description: "The durable fact to remember, written clearly and compactly."
            },
            tags: {
              type: "array",
              items: { type: "string" },
              description: "Optional short tags for retrieval."
            },
            pinned: {
              type: "boolean",
              description: "Pin only if this memory should be strongly prioritized in retrieval."
            },
            priority: {
              type: "integer",
              description: "Priority from 0 to 5. Use higher values only for important durable facts."
            }
          },
          required: ["kind", "content"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "update_memory",
        description:
          "Update an existing memory by ID when new information supersedes or refines it. Search first if you do not know the correct memory ID.",
        parameters: {
          type: "object",
          properties: {
            id: {
              type: "integer",
              description: "Memory ID to update."
            },
            kind: {
              type: "string",
              description: "Optional replacement memory category."
            },
            content: {
              type: "string",
              description: "Optional replacement memory content."
            },
            tags: {
              type: "array",
              items: { type: "string" },
              description: "Optional replacement tag list."
            },
            pinned: {
              type: "boolean",
              description: "Optional replacement pinned value."
            },
            priority: {
              type: "integer",
              description: "Optional replacement priority from 0 to 5."
            }
          },
          required: ["id"]
        }
      }
    }
  ];

  public constructor(private readonly memoryStore: MemoryStore) {}

  public async execute(
    name: string,
    args: Record<string, unknown>,
    callId: string
  ): Promise<{ result: ToolExecutionResult; record: ToolExecutionRecord; modelContent: string }> {
    let result: ToolExecutionResult;

    switch (name) {
      case "search_memories":
        result = await this.searchMemories(args);
        break;
      case "create_memory":
        result = await this.createMemory(args);
        break;
      case "update_memory":
        result = await this.updateMemory(args);
        break;
      default:
        result = this.errorResult(`tool "${name}" is not available`);
        break;
    }

    return {
      result,
      record: {
        id: callId,
        name,
        arguments: args,
        resultSummary: result.summary
      },
      modelContent: this.formatResultForModel(name, result)
    };
  }

  private async searchMemories(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    const query = this.readString(args.query);
    const limit = Math.max(
      1,
      Math.min(MAX_SEARCH_LIMIT, this.readInteger(args.limit, DEFAULT_SEARCH_LIMIT))
    );

    if (!query) {
      return this.errorResult('"query" is required for search_memories');
    }

    const results = await this.memoryStore.searchMemories(query, {
      limit,
      pinnedLimit: 2
    });
    const selected = results.slice(0, limit);

    if (selected.length > 0) {
      await this.memoryStore.touchMemories(selected.map((result) => result.memory.id));
    }

    return {
      ok: true,
      summary: `found ${selected.length} memories for "${query}"`,
      data: {
        query,
        results: selected.map((result) => ({
          id: result.memory.id,
          kind: result.memory.kind,
          content: result.memory.content,
          tags: result.memory.tags,
          pinned: result.memory.pinned,
          priority: result.memory.priority,
          source: result.memory.source,
          score: result.score,
          matchedTerms: result.matchedTerms
        }))
      }
    };
  }

  private async createMemory(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    const kind = this.readString(args.kind);
    const content = this.readBoundedContent(args.content);

    if (!kind) {
      return this.errorResult('"kind" is required for create_memory');
    }

    if (!content) {
      return this.errorResult('"content" is required for create_memory');
    }

    const memory = await this.memoryStore.addMemory({
      kind,
      content,
      tags: this.readTags(args.tags),
      pinned: this.readOptionalBoolean(args.pinned),
      priority: this.readOptionalInteger(args.priority),
      source: "model-tool"
    });

    return {
      ok: true,
      summary: `created memory ${memory.id}`,
      data: {
        memory
      }
    };
  }

  private async updateMemory(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    const id = this.readOptionalInteger(args.id);

    if (!Number.isInteger(id) || Number(id) <= 0) {
      return this.errorResult('"id" is required for update_memory');
    }

    const patch = {
      kind: this.readString(args.kind) || undefined,
      content: this.readBoundedContent(args.content) || undefined,
      tags: Array.isArray(args.tags) ? this.readTags(args.tags) : undefined,
      pinned: this.readOptionalBoolean(args.pinned),
      priority: this.readOptionalInteger(args.priority)
    };
    const hasPatch =
      typeof patch.kind === "string" ||
      typeof patch.content === "string" ||
      Array.isArray(patch.tags) ||
      typeof patch.pinned === "boolean" ||
      typeof patch.priority === "number";

    if (!hasPatch) {
      return this.errorResult("update_memory requires at least one field to change");
    }

    const memory = await this.memoryStore.updateMemory(id, patch);

    if (!memory) {
      return this.errorResult(`memory ${id} was not found`);
    }

    return {
      ok: true,
      summary: `updated memory ${memory.id}`,
      data: {
        memory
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

  private errorResult(message: string): ToolExecutionResult {
    return {
      ok: false,
      summary: message,
      data: {
        error: message
      }
    };
  }

  private readString(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
  }

  private readBoundedContent(value: unknown): string {
    const content = this.readString(value);

    if (!content) {
      return "";
    }

    return content.slice(0, MAX_MEMORY_CONTENT_CHARS).trim();
  }

  private readTags(value: unknown): string[] {
    if (!Array.isArray(value)) {
      return [];
    }

    return [...new Set(value)]
      .filter((tag): tag is string => typeof tag === "string")
      .map((tag) => tag.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, MAX_TAGS);
  }

  private readInteger(value: unknown, fallback: number): number {
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.round(value);
    }

    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);

      if (Number.isFinite(parsed)) {
        return Math.round(parsed);
      }
    }

    return fallback;
  }

  private readOptionalInteger(value: unknown): number | undefined {
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.round(value);
    }

    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);

      if (Number.isFinite(parsed)) {
        return Math.round(parsed);
      }
    }

    return undefined;
  }

  private readOptionalBoolean(value: unknown): boolean | undefined {
    return typeof value === "boolean" ? value : undefined;
  }
}
