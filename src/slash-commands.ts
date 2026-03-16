import type { ChatResponse, RouteDecision, RouteTarget } from "./types.ts";

export interface ParsedSlashCommand {
  name: string;
  args: string;
}

interface BuildSlashCommandResponseOptions {
  commandName: string;
  message: string;
  reply: string;
  logMessage?: string;
  routeTarget?: RouteTarget;
  statusMessage?: string;
  messageTags?: string[];
  replyTags?: string[];
  error?: boolean;
}

const slashCommandPattern = /^\/([a-z][a-z0-9-]*)(?:\s+(.*))?$/i;

export function parseSlashCommand(message: string): ParsedSlashCommand | null {
  const match = message.trim().match(slashCommandPattern);

  if (!match) {
    return null;
  }

  return {
    name: match[1].toLowerCase(),
    args: match[2]?.trim() ?? ""
  };
}

export function buildSlashCommandResponse(
  options: BuildSlashCommandResponseOptions
): { response: ChatResponse; logMessage: string } {
  const route: RouteDecision = {
    target: options.routeTarget ?? "local-small",
    shouldEscalate: false,
    reasons: [`handled by slash command /${options.commandName}`]
  };
  const timestamp = new Date().toISOString();
  const messageTags = buildTags(options.messageTags ?? ["user", "interactive", "web"], [
    "command",
    "slash-command"
  ]);
  const replyTags = buildTags(options.replyTags ?? ["assistant", "interactive", "web"], [
    "system",
    "control",
    "command",
    "slash-command"
  ]);
  const logMessage = options.logMessage ?? options.message;

  return {
    logMessage,
    response: {
      reply: options.reply,
      route,
      provider: "system",
      model: "slash-command",
      timestamp,
      messageTags,
      replyTags: buildTags(replyTags, options.error ? ["error"] : []),
      statusMessage: options.statusMessage?.trim() || undefined
    }
  };
}

function buildTags(...tagSets: Array<string[] | undefined>): string[] {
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
