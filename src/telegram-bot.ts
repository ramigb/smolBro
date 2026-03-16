import { createDebugLogger } from "./debug.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { AppConfig, ChatRequest, EscalationState } from "./types.ts";

interface TelegramChat {
  id: number | string;
  type: string;
  username?: string;
  first_name?: string;
  last_name?: string;
  title?: string;
}

interface TelegramMessage {
  message_id: number;
  chat: TelegramChat;
  text?: string;
  from?: {
    is_bot?: boolean;
    username?: string;
    first_name?: string;
    last_name?: string;
  };
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

interface TelegramApiResponse<T> {
  ok: boolean;
  result: T;
  description?: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, maxLength - 3)}...`;
}

export class TelegramBot {
  private readonly logger = createDebugLogger("telegram");

  private readonly enabled: boolean;

  private readonly apiRoot: string;

  private readonly pollIntervalMs: number;

  private readonly allowedChatIds: Set<string>;

  private readonly chatEscalations = new Map<string, EscalationState>();

  private started = false;

  private active = false;

  private lastUpdateId = 0;

  private lastPollAt: string | null = null;

  private lastError: string | null = null;

  public constructor(
    private readonly orchestrator: Orchestrator,
    config: AppConfig["telegram"]
  ) {
    this.enabled = config.botToken.length > 0;
    this.apiRoot = `${config.apiBaseUrl.replace(/\/+$/, "")}/bot${config.botToken}`;
    this.pollIntervalMs = Math.max(1000, config.pollIntervalMs);
    this.allowedChatIds = new Set(config.allowedChatIds);
  }

  public start(): void {
    if (this.started || !this.enabled) {
      this.logger.log("start_skipped", {
        started: this.started,
        enabled: this.enabled
      });
      return;
    }

    this.started = true;
    this.active = true;
    this.logger.log("started", {
      pollIntervalMs: this.pollIntervalMs,
      allowedChatIds: [...this.allowedChatIds]
    });
    void this.runLoop();
  }

  public getStatus() {
    return {
      enabled: this.enabled,
      active: this.active,
      configured: this.enabled,
      pollIntervalMs: this.pollIntervalMs,
      allowedChatIds: [...this.allowedChatIds],
      pendingEscalations: this.chatEscalations.size,
      lastUpdateId: this.lastUpdateId,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError
    };
  }

  private async runLoop(): Promise<void> {
    while (this.active) {
      try {
        await this.pollOnce();
        this.lastError = null;
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : "unknown telegram polling error";
        this.logger.log("poll_failed", {
          error: this.lastError
        });
      }

      await delay(this.pollIntervalMs);
    }
  }

  private async pollOnce(): Promise<void> {
    this.lastPollAt = new Date().toISOString();
    const updates = await this.request<TelegramUpdate[]>("getUpdates", {
      offset: this.lastUpdateId + 1,
      timeout: 20,
      allowed_updates: ["message"]
    });
    this.logger.log("poll_completed", {
      updates: updates.length,
      lastUpdateId: this.lastUpdateId
    });

    for (const update of updates) {
      this.lastUpdateId = Math.max(this.lastUpdateId, update.update_id);
      await this.handleUpdate(update);
    }
  }

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    const message = update.message;

    if (!message || message.from?.is_bot) {
      this.logger.log("update_ignored", {
        reason: !message ? "no message" : "bot message",
        updateId: update.update_id
      });
      return;
    }

    const chatId = String(message.chat.id);

    if (this.allowedChatIds.size > 0 && !this.allowedChatIds.has(chatId)) {
      this.logger.log("message_denied", {
        chatId
      });
      return;
    }

    const text = message.text?.trim();

    if (!text) {
      this.logger.log("message_non_text", {
        chatId
      });
      await this.reply(
        message.chat.id,
        "I can only process text messages right now.",
        message.message_id
      );
      return;
    }

    if (text === "/start" || text === "/help") {
      this.logger.log("message_help", {
        chatId
      });
      await this.reply(
        message.chat.id,
        "Send a message and I'll route it through smolBro. If a bigger model is needed, I'll ask before escalating.",
        message.message_id
      );
      return;
    }

    const escalation = this.chatEscalations.get(chatId);
    const request: ChatRequest = escalation
      ? {
          message: text,
          escalation: {
            stage: escalation.stage,
            originalPrompt: escalation.originalPrompt
          }
        }
      : {
          message: text
        };

    try {
      this.logger.log("message_received", {
        chatId,
        textLength: text.length,
        escalationStage: escalation?.stage ?? null
      });
      const response = await this.orchestrator.chat(request, {
        logMessage: this.formatLogMessage(message),
        messageTags: ["user", "interactive", "integration", "telegram"],
        replyTags: ["assistant", "interactive", "integration", "telegram"]
      });

      if (response.escalation) {
        this.chatEscalations.set(chatId, response.escalation);
      } else {
        this.chatEscalations.delete(chatId);
      }
      this.logger.log("message_handled", {
        chatId,
        provider: response.provider,
        model: response.model,
        escalationStage: response.escalation?.stage ?? null
      });

      await this.reply(message.chat.id, response.reply, message.message_id);
    } catch (error) {
      this.logger.log("message_failed", {
        chatId,
        error: error instanceof Error ? error.message : "unknown error"
      });
      await this.reply(
        message.chat.id,
        `smolBro hit an error while processing that message: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
        message.message_id
      );
    }
  }

  private formatLogMessage(message: TelegramMessage): string {
    const identity = [
      message.chat.username ? `@${message.chat.username}` : "",
      message.from?.username ? `from @${message.from.username}` : "",
      message.chat.title || message.chat.first_name || ""
    ]
      .filter(Boolean)
      .join(" ");

    const prefix = identity
      ? `[telegram:${String(message.chat.id)} ${identity}]`
      : `[telegram:${String(message.chat.id)}]`;

    return `${prefix} ${message.text?.trim() ?? ""}`;
  }

  private async reply(
    chatId: number | string,
    text: string,
    replyToMessageId?: number
  ): Promise<void> {
    const chunks = this.chunkMessage(text);
    this.logger.log("reply_sending", {
      chatId: String(chatId),
      chunks: chunks.length
    });

    for (const chunk of chunks) {
      await this.request("sendMessage", {
        chat_id: chatId,
        text: chunk,
        reply_to_message_id: replyToMessageId
      });
    }
  }

  private chunkMessage(text: string): string[] {
    const normalized = text.trim();

    if (!normalized) {
      return ["(empty response)"];
    }

    const maxLength = 4000;

    if (normalized.length <= maxLength) {
      return [normalized];
    }

    const chunks: string[] = [];
    let remaining = normalized;

    while (remaining.length > 0) {
      const slice = remaining.slice(0, maxLength);
      const boundary = Math.max(slice.lastIndexOf("\n\n"), slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
      const splitAt = boundary > maxLength * 0.6 ? boundary : maxLength;
      const chunk = remaining.slice(0, splitAt).trim();

      chunks.push(truncate(chunk, maxLength));
      remaining = remaining.slice(splitAt).trim();
    }

    return chunks;
  }

  private async request<T = unknown>(
    method: string,
    body: Record<string, unknown>
  ): Promise<T> {
    const response = await fetch(`${this.apiRoot}/${method}`, {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      throw new Error(`telegram API ${method} failed with HTTP ${response.status}`);
    }

    const payload = (await response.json()) as TelegramApiResponse<T>;

    if (!payload.ok) {
      throw new Error(payload.description || `telegram API ${method} returned an error`);
    }

    return payload.result;
  }
}
