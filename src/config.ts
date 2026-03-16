import path from "node:path";
import type { AppConfig, CliPresetConfig, McpServerConfig } from "./types.ts";

function readBoolean(name: string, fallback: boolean): boolean {
  const raw = process.env[name];

  if (!raw) {
    return fallback;
  }

  return raw.toLowerCase() !== "false";
}

function readNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  const parsed = raw ? Number(raw) : Number.NaN;

  return Number.isFinite(parsed) ? parsed : fallback;
}

function readList(name: string): string[] {
  const raw = process.env[name]?.trim();

  if (!raw) {
    return [];
  }

  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function readJson<T>(name: string): T | null {
  const raw = process.env[name]?.trim();

  if (!raw) {
    return null;
  }

  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function readOptionalResolvedPath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }

  return path.resolve(process.cwd(), value.trim());
}

function readStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const entries = Object.entries(value).filter((entry): entry is [string, string] => {
    return typeof entry[0] === "string" && typeof entry[1] === "string";
  });

  if (entries.length === 0) {
    return undefined;
  }

  return Object.fromEntries(entries);
}

function readCliPresets(): CliPresetConfig[] {
  const rawPresets = process.env.SMOLBRO_CLI_PRESETS?.trim();

  if (rawPresets) {
    try {
      const parsed = JSON.parse(rawPresets);

      if (!Array.isArray(parsed)) {
        return [];
      }

      const seen = new Set<string>();
      const presets: CliPresetConfig[] = [];

      for (const candidate of parsed) {
        if (!candidate || typeof candidate !== "object") {
          continue;
        }

        const id =
          typeof candidate.id === "string" && candidate.id.trim().length > 0
            ? candidate.id.trim()
            : "";
        const label =
          typeof candidate.label === "string" && candidate.label.trim().length > 0
            ? candidate.label.trim()
            : id;
        const command =
          typeof candidate.command === "string" && candidate.command.trim().length > 0
            ? candidate.command.trim()
            : "";
        const description =
          typeof candidate.description === "string" && candidate.description.trim().length > 0
            ? candidate.description.trim()
            : undefined;

        if (!id || !command || seen.has(id)) {
          continue;
        }

        seen.add(id);
        presets.push({
          id,
          label,
          command,
          description
        });
      }

      if (presets.length > 0) {
        return presets;
      }
    } catch {
      return [];
    }
  }

  const legacyCommand = process.env.SMOLBRO_CLI_MODEL_COMMAND?.trim();

  if (!legacyCommand) {
    return [];
  }

  return [
    {
      id: "cli",
      label: "CLI",
      command: legacyCommand,
      description: "Legacy single CLI escalation command"
    }
  ];
}

function readMcpServers(): McpServerConfig[] {
  const parsed = readJson<unknown[]>("SMOLBRO_MCP_SERVERS");

  if (!Array.isArray(parsed)) {
    return [];
  }

  const seen = new Set<string>();
  const servers: McpServerConfig[] = [];

  for (const candidate of parsed) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      continue;
    }

    const id =
      typeof candidate.id === "string" && candidate.id.trim().length > 0
        ? candidate.id.trim()
        : "";
    const command =
      typeof candidate.command === "string" && candidate.command.trim().length > 0
        ? candidate.command.trim()
        : "";
    const args = Array.isArray(candidate.args)
      ? candidate.args.filter((value): value is string => typeof value === "string")
      : [];
    const cwd = readOptionalResolvedPath(candidate.cwd);
    const env = readStringRecord(candidate.env);
    const description =
      typeof candidate.description === "string" && candidate.description.trim().length > 0
        ? candidate.description.trim()
        : undefined;

    if (!id || !command || seen.has(id)) {
      continue;
    }

    seen.add(id);
    servers.push({
      id,
      command,
      args,
      cwd,
      env,
      description
    });
  }

  return servers;
}

function readSkillDirectories(): string[] {
  const configured = readList("SMOLBRO_SKILLS_DIRS");

  if (configured.length > 0) {
    return configured.map((entry) => path.resolve(process.cwd(), entry));
  }

  const legacy = process.env.SMOLBRO_SKILLS_DIR?.trim();

  if (legacy) {
    return [path.resolve(process.cwd(), legacy)];
  }

  return [path.resolve(process.cwd(), "./skills")];
}

export function getConfig(): AppConfig {
  return {
    port: readNumber("PORT", 3000),
    dataDir: path.resolve(process.cwd(), process.env.SMOLBRO_DATA_DIR ?? "./data"),
    enableMock: readBoolean("SMOLBRO_ENABLE_MOCK", true),
    debugMode: readBoolean("SMOLBRO_DEBUG_MODE", false),
    personality:
      process.env.SMOLBRO_PERSONALITY ??
      "You are smolBro: helpful, cute, witty, kind, concise, and operationally reliable.",
    models: {
      primarySmall: process.env.SMOLBRO_SMALL_MODEL ?? "qwen3:1.7b",
      remoteLarge: process.env.SMOLBRO_REMOTE_API_MODEL ?? "remote-large"
    },
    localRuntime: {
      host: process.env.SMOLBRO_LOCAL_RUNTIME_HOST?.trim() || "127.0.0.1",
      primaryPort: readNumber("SMOLBRO_LOCAL_RUNTIME_PRIMARY_PORT", 12434),
      timeoutMs: readNumber("SMOLBRO_LOCAL_RUNTIME_TIMEOUT_MS", 120000),
      startupTimeoutMs: readNumber("SMOLBRO_LOCAL_RUNTIME_STARTUP_TIMEOUT_MS", 120000),
      contextSize: readNumber("SMOLBRO_LOCAL_RUNTIME_CONTEXT_SIZE", 8192),
      gpuLayers: readNumber("SMOLBRO_LOCAL_RUNTIME_GPU_LAYERS", 0),
      threads: readNumber("SMOLBRO_LOCAL_RUNTIME_THREADS", 0),
      llamaCppDir: path.resolve(
        process.cwd(),
        process.env.SMOLBRO_LLAMA_CPP_DIR ?? "./.tools/llama.cpp"
      ),
      modelsDir: path.resolve(
        process.cwd(),
        process.env.SMOLBRO_LOCAL_MODELS_DIR ?? "./.models"
      ),
      huggingFaceToken: process.env.SMOLBRO_HUGGING_FACE_TOKEN?.trim() ?? ""
    },
    remoteApi: {
      baseUrl: process.env.SMOLBRO_REMOTE_API_BASE_URL ?? "",
      apiKey: process.env.SMOLBRO_REMOTE_API_KEY ?? ""
    },
    cli: {
      presets: readCliPresets()
    },
    mcp: {
      servers: readMcpServers(),
      requestTimeoutMs: readNumber("SMOLBRO_MCP_REQUEST_TIMEOUT_MS", 30000)
    },
    skills: {
      enabled: readBoolean("SMOLBRO_ENABLE_SKILLS", true),
      directories: readSkillDirectories(),
      maxCatalogChars: readNumber("SMOLBRO_SKILLS_MAX_CATALOG_CHARS", 2000)
    },
    telegram: {
      botToken: process.env.SMOLBRO_TELEGRAM_BOT_TOKEN?.trim() ?? "",
      apiBaseUrl: process.env.SMOLBRO_TELEGRAM_API_BASE_URL?.trim() ?? "https://api.telegram.org",
      pollIntervalMs: readNumber("SMOLBRO_TELEGRAM_POLL_INTERVAL_MS", 3000),
      allowedChatIds: readList("SMOLBRO_TELEGRAM_ALLOWED_CHAT_IDS")
    },
    scheduler: {
      pollIntervalMs: readNumber("SMOLBRO_SCHEDULER_POLL_MS", 5000)
    },
    context: {
      maxRecentTurns: readNumber("SMOLBRO_CONTEXT_MAX_RECENT_TURNS", 4),
      maxMemories: readNumber("SMOLBRO_CONTEXT_MAX_MEMORIES", 5),
      maxPinnedMemories: readNumber("SMOLBRO_CONTEXT_MAX_PINNED_MEMORIES", 2),
      charBudget: readNumber("SMOLBRO_CONTEXT_CHAR_BUDGET", 2200)
    }
  };
}

export function isDebugModeEnabled(): boolean {
  return readBoolean("SMOLBRO_DEBUG_MODE", false);
}

export const modelStrategy = {
  date: "2026-03-14",
  primaryModel: "Qwen3-1.7B",
  primaryQuantization: "Q8_0",
  runtime: "llama.cpp + Hugging Face",
  reasoning: [
    "Official Qwen GGUF builds on Hugging Face keep local installs straightforward",
    "llama.cpp gives a direct local runtime without an extra model-serving dependency layer",
    "A single local-primary path keeps routing and failure handling predictable"
  ]
};
