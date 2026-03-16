import { isDebugModeEnabled } from "./config.ts";

function safeSerialize(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({
      note: "failed to serialize debug payload"
    });
  }
}

export class DebugLogger {
  public constructor(private readonly scope: string) {}

  public log(event: string, payload?: unknown): void {
    if (!isDebugModeEnabled()) {
      return;
    }

    const prefix = `[smolBro][${new Date().toISOString()}][${this.scope}] ${event}`;

    if (typeof payload === "undefined") {
      console.log(prefix);
      return;
    }

    console.log(`${prefix} ${safeSerialize(payload)}`);
  }
}

export function createDebugLogger(scope: string): DebugLogger {
  return new DebugLogger(scope);
}
