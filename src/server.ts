import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { getConfig, modelStrategy } from "./config.ts";
import { createDebugLogger } from "./debug.ts";
import { Orchestrator } from "./orchestrator.ts";
import { TelegramBot } from "./telegram-bot.ts";
import type { ChatRequest, CreateJobRequest, CreateMemoryRequest } from "./types.ts";

const config = getConfig();
const logger = createDebugLogger("server");
const orchestrator = new Orchestrator();
const telegramBot = new TelegramBot(orchestrator, config.telegram);
const frontendDistDir = path.resolve(process.cwd(), "frontend", "dist");

const staticContentTypes = new Map<string, string>([
  [".css", "text/css; charset=utf-8"],
  [".gif", "image/gif"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "application/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".ttf", "font/ttf"],
  [".txt", "text/plain; charset=utf-8"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"]
]);

function sendJson(response: import("node:http").ServerResponse, statusCode: number, payload: unknown) {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8"
  });
  response.end(JSON.stringify(payload, null, 2));
}

function sendNdjsonEvent(
  response: import("node:http").ServerResponse,
  payload: Record<string, unknown>
) {
  response.write(`${JSON.stringify(payload)}\n`);
}

function parseUrl(requestUrl: string): URL {
  return new URL(requestUrl, "http://127.0.0.1");
}

function getContentType(filePath: string): string {
  return staticContentTypes.get(path.extname(filePath).toLowerCase()) ?? "application/octet-stream";
}

async function resolveFrontendAsset(
  pathname: string
): Promise<{ filePath: string; contentType: string } | null> {
  const normalizedPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = path.resolve(frontendDistDir, normalizedPath);

  if (!candidate.startsWith(frontendDistDir)) {
    return null;
  }

  try {
    const candidateStat = await stat(candidate);

    if (candidateStat.isFile()) {
      return {
        filePath: candidate,
        contentType: getContentType(candidate)
      };
    }
  } catch {
    // Fall through to SPA fallback below.
  }

  if (path.extname(normalizedPath)) {
    return null;
  }

  const indexPath = path.join(frontendDistDir, "index.html");

  try {
    const indexStat = await stat(indexPath);

    if (!indexStat.isFile()) {
      return null;
    }

    return {
      filePath: indexPath,
      contentType: "text/html; charset=utf-8"
    };
  } catch {
    return null;
  }
}

async function readJsonBody<T>(request: import("node:http").IncomingMessage): Promise<T | null> {
  const chunks: Uint8Array[] = [];

  for await (const chunk of request) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }

  if (chunks.length === 0) {
    return null;
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

await orchestrator.initialize();
telegramBot.start();
logger.log("startup", {
  port: config.port,
  debugMode: config.debugMode,
  telegramEnabled: config.telegram.botToken.length > 0
});

const server = createServer(async (request, response) => {
  if (!request.url || !request.method) {
    sendJson(response, 400, { error: "invalid request" });
    return;
  }

  const startedAt = Date.now();
  const url = parseUrl(request.url);
  logger.log("request_received", {
    method: request.method,
    path: url.pathname,
    query: url.search
  });
  response.on("finish", () => {
    logger.log("request_completed", {
      method: request.method,
      path: url.pathname,
      statusCode: response.statusCode,
      durationMs: Date.now() - startedAt
    });
  });

  if (
    request.method === "GET" &&
    url.pathname !== "/health" &&
    !url.pathname.startsWith("/api/")
  ) {
    const frontendAsset = await resolveFrontendAsset(url.pathname);

    if (frontendAsset) {
      try {
        const file = await readFile(frontendAsset.filePath);
        response.writeHead(200, {
          "content-type": frontendAsset.contentType
        });
        response.end(file);
        return;
      } catch (error) {
        sendJson(response, 500, {
          error: error instanceof Error ? error.message : "failed to read frontend asset"
        });
        return;
      }
    }

    if (path.extname(url.pathname)) {
      sendJson(response, 404, {
        error: `frontend asset not found: ${url.pathname}`
      });
      return;
    }

    sendJson(response, 503, {
      error: "frontend build not found",
      hint: "run `npm --prefix frontend run build` to generate frontend/dist"
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/health") {
    const status = await orchestrator.getStatus();

    sendJson(response, 200, {
      ok: true,
      status,
      integrations: {
        telegram: telegramBot.getStatus(),
        mcp: orchestrator.getMcpStatuses(),
        skills: orchestrator.getSkillStatus()
      }
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/providers") {
    sendJson(response, 200, {
      providers: await orchestrator.getProviderStatuses()
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/mcp") {
    sendJson(response, 200, {
      servers: orchestrator.getMcpStatuses()
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/skills") {
    sendJson(response, 200, {
      status: orchestrator.getSkillStatus(),
      catalog: await orchestrator.listSkills()
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/strategy") {
    sendJson(response, 200, {
      product: "smolBro",
      modelStrategy
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/chat-logs") {
    const limit = Number(url.searchParams.get("limit") ?? "20");
    sendJson(response, 200, {
      chatLogs: await orchestrator.listChatLogs(limit)
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/memories") {
    const limit = Number(url.searchParams.get("limit") ?? "50");
    const query = url.searchParams.get("query")?.trim() ?? "";
    sendJson(response, 200, {
      memories: await orchestrator.listMemories(limit, query)
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/memories") {
    const payload = await readJsonBody<CreateMemoryRequest>(request);
    logger.log("memory_create_requested", {
      kind: payload?.kind?.trim() || "note",
      contentLength: payload?.content?.trim().length ?? 0,
      pinned: payload?.pinned ?? false,
      priority: payload?.priority ?? 1
    });

    if (!payload?.content?.trim()) {
      sendJson(response, 400, { error: "memory content is required" });
      return;
    }

    sendJson(response, 201, {
      memory: await orchestrator.addMemory({
        kind: payload.kind?.trim() || "note",
        content: payload.content.trim(),
        tags: payload.tags,
        pinned: payload.pinned,
        priority: payload.priority,
        source: payload.source
      })
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/jobs") {
    sendJson(response, 200, {
      jobs: await orchestrator.listJobs()
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/jobs") {
    const payload = await readJsonBody<CreateJobRequest>(request);
    logger.log("job_create_requested", {
      name: payload?.name?.trim() ?? "",
      promptLength: payload?.prompt?.trim().length ?? 0,
      intervalSeconds: payload?.intervalSeconds
    });

    if (!payload?.name?.trim() || !payload?.prompt?.trim()) {
      sendJson(response, 400, { error: "job name and prompt are required" });
      return;
    }

    if (!Number.isFinite(payload.intervalSeconds) || payload.intervalSeconds <= 0) {
      sendJson(response, 400, { error: "intervalSeconds must be a positive number" });
      return;
    }

    sendJson(response, 201, {
      job: await orchestrator.createJob({
        name: payload.name.trim(),
        prompt: payload.prompt.trim(),
        intervalSeconds: payload.intervalSeconds,
        active: payload.active ?? true
      })
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/job-runs") {
    const limit = Number(url.searchParams.get("limit") ?? "50");
    sendJson(response, 200, {
      jobRuns: await orchestrator.listJobRuns(limit)
    });
    return;
  }

  const runNowMatch = url.pathname.match(/^\/api\/jobs\/(\d+)\/run$/);
  const startMatch = url.pathname.match(/^\/api\/jobs\/(\d+)\/start$/);
  const stopMatch = url.pathname.match(/^\/api\/jobs\/(\d+)\/stop$/);
  const deleteMatch = url.pathname.match(/^\/api\/jobs\/(\d+)$/);
  const operationMatch = url.pathname.match(/^\/api\/operations\/([a-f0-9-]+)$/i);

  if (request.method === "POST" && runNowMatch) {
    try {
      const jobId = Number(runNowMatch[1]);
      sendJson(response, 200, {
        job: await orchestrator.runJobNow(jobId)
      });
      return;
    } catch (error) {
      sendJson(response, 404, {
        error: error instanceof Error ? error.message : "failed to run job"
      });
      return;
    }
  }

  if (request.method === "POST" && startMatch) {
    try {
      const jobId = Number(startMatch[1]);
      sendJson(response, 200, {
        job: await orchestrator.startJob(jobId)
      });
      return;
    } catch (error) {
      sendJson(response, 404, {
        error: error instanceof Error ? error.message : "failed to start job"
      });
      return;
    }
  }

  if (request.method === "POST" && stopMatch) {
    try {
      const jobId = Number(stopMatch[1]);
      sendJson(response, 200, {
        job: await orchestrator.stopJob(jobId)
      });
      return;
    } catch (error) {
      sendJson(response, 404, {
        error: error instanceof Error ? error.message : "failed to stop job"
      });
      return;
    }
  }

  if (request.method === "DELETE" && deleteMatch) {
    try {
      const jobId = Number(deleteMatch[1]);
      await orchestrator.deleteJob(jobId);
      sendJson(response, 200, { ok: true });
      return;
    } catch (error) {
      sendJson(response, 404, {
        error: error instanceof Error ? error.message : "failed to delete job"
      });
      return;
    }
  }

  if (request.method === "GET" && operationMatch) {
    const operation = orchestrator.getOperationStatus(operationMatch[1]);

    if (!operation) {
      sendJson(response, 404, { error: "operation not found" });
      return;
    }

    sendJson(response, 200, {
      operation
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/chat") {
    try {
      const payload = await readJsonBody<ChatRequest>(request);
      logger.log("chat_requested", {
        messageLength: payload?.message?.trim().length ?? 0,
        escalationStage: payload?.escalation?.stage ?? null
      });

      if (!payload?.message?.trim()) {
        sendJson(response, 400, { error: "message is required" });
        return;
      }

      const result = await orchestrator.chat({
        message: payload.message.trim(),
        escalation:
          payload.escalation?.originalPrompt?.trim() && payload.escalation?.stage
            ? {
                stage: payload.escalation.stage,
                originalPrompt: payload.escalation.originalPrompt.trim()
              }
            : undefined
      });
      sendJson(response, 200, result);
      return;
    } catch (error) {
      sendJson(response, 500, {
        error: error instanceof Error ? error.message : "unknown server error"
      });
      return;
    }
  }

  if (request.method === "POST" && url.pathname === "/api/chat/stream") {
    response.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive"
    });

    try {
      const payload = await readJsonBody<ChatRequest>(request);
      logger.log("chat_stream_requested", {
        messageLength: payload?.message?.trim().length ?? 0,
        escalationStage: payload?.escalation?.stage ?? null
      });

      if (!payload?.message?.trim()) {
        sendNdjsonEvent(response, { type: "error", error: "message is required" });
        response.end();
        return;
      }

      await orchestrator.chatStream(
        {
          message: payload.message.trim(),
          escalation:
            payload.escalation?.originalPrompt?.trim() && payload.escalation?.stage
              ? {
                  stage: payload.escalation.stage,
                  originalPrompt: payload.escalation.originalPrompt.trim()
                }
              : undefined
        },
        {
          onStatus: async (message) => {
            sendNdjsonEvent(response, { type: "status", message });
          },
          onText: async (text) => {
            sendNdjsonEvent(response, { type: "assistant_delta", text });
          },
          onThinking: async (text) => {
            sendNdjsonEvent(response, { type: "assistant_thinking", text });
          },
          onStats: async (stats) => {
            sendNdjsonEvent(response, { type: "stats", stats });
          },
          onFinal: async (result) => {
            sendNdjsonEvent(response, { type: "final", payload: result });
          }
        }
      );
      response.end();
      return;
    } catch (error) {
      sendNdjsonEvent(response, {
        type: "error",
        error: error instanceof Error ? error.message : "unknown server error"
      });
      response.end();
      return;
    }
  }

  sendJson(response, 404, {
    error: "not found",
    availableRoutes: [
      "GET /",
      "GET /health",
      "GET /api/strategy",
      "GET /api/providers",
      "GET /api/chat-logs",
      "GET /api/memories",
      "POST /api/memories",
      "GET /api/jobs",
      "POST /api/jobs",
      "GET /api/job-runs",
      "POST /api/jobs/:id/run",
      "POST /api/jobs/:id/start",
      "POST /api/jobs/:id/stop",
      "DELETE /api/jobs/:id",
      "GET /api/operations/:id",
      "POST /api/chat",
      "POST /api/chat/stream"
    ]
  });
});

server.listen(config.port, "127.0.0.1", () => {
  console.log(`smolBro server listening on http://127.0.0.1:${config.port}`);
});
