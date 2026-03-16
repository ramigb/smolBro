import { mkdir } from "node:fs/promises";
import path from "node:path";
import { Database } from "bun:sqlite";
import type {
  ChatLogEntry,
  CreateJobRequest,
  JobRecord,
  JobRunRecord,
  MemoryEntry,
  MemorySearchResult,
  StoredChatLog
} from "../types.ts";

interface ChatLogRow {
  id: number;
  timestamp: string;
  message: string;
  reply: string;
  message_tags: string;
  reply_tags: string;
  route_target: string;
  route_should_escalate: number;
  route_reasons: string;
  provider: string;
  model: string;
}

interface MemoryRow {
  id: number;
  kind: string;
  content: string;
  tags: string;
  pinned: number;
  priority: number;
  source: string;
  access_count: number;
  last_accessed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface JobRow {
  id: number;
  name: string;
  prompt: string;
  interval_seconds: number;
  active: number;
  next_run_at: string;
  last_run_at: string | null;
  last_status: "success" | "failed" | "running" | null;
  last_error: string | null;
  last_result_preview: string | null;
  created_at: string;
  updated_at: string;
}

interface JobRunRow {
  id: number;
  job_id: number;
  started_at: string;
  completed_at: string | null;
  status: "success" | "failed" | "running";
  result_preview: string | null;
  error: string | null;
}

interface AppStateRow {
  key: string;
  value: string;
  updated_at: string;
}

interface MemorySearchOptions {
  limit?: number;
  pinnedLimit?: number;
  preferredKinds?: string[];
  preferredTags?: string[];
  excludedTags?: string[];
  allowGeneralFallback?: boolean;
}

const MEMORY_SEARCH_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "has",
  "have",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "me",
  "my",
  "of",
  "on",
  "or",
  "our",
  "that",
  "the",
  "their",
  "them",
  "there",
  "they",
  "this",
  "to",
  "us",
  "use",
  "want",
  "was",
  "we",
  "with",
  "you",
  "your"
]);

function toIsoDate(date: Date): string {
  return date.toISOString();
}

function addSeconds(date: Date, seconds: number): Date {
  return new Date(date.getTime() + seconds * 1000);
}

function normalizeSearchText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractSearchTerms(value: string): string[] {
  const normalized = normalizeSearchText(value);

  if (!normalized) {
    return [];
  }

  return [
    ...new Set(
      normalized
        .split(" ")
        .map((term) => term.trim())
        .filter((term) => term.length >= 3 && !MEMORY_SEARCH_STOP_WORDS.has(term))
    )
  ];
}

function sanitizeMemoryTags(tags: string[] | undefined): string[] {
  return [
    ...new Set(
      (tags ?? [])
        .filter((tag): tag is string => typeof tag === "string")
        .map((tag) => normalizeSearchText(tag))
        .filter(Boolean)
    )
  ];
}

function normalizeMemoryPriority(priority: number | undefined): number {
  if (!Number.isFinite(priority)) {
    return 0;
  }

  return Math.max(0, Math.min(5, Math.round(priority ?? 0)));
}

function normalizeKind(value: string): string {
  return normalizeSearchText(value);
}

function hasAnyTag(memory: MemoryEntry, tags: string[]): boolean {
  const normalizedTags = new Set(memory.tags.map((tag) => normalizeSearchText(tag)));

  return tags.some((tag) => normalizedTags.has(normalizeSearchText(tag)));
}

function calculateRecencyBoost(updatedAt: string): number {
  const updatedTime = Date.parse(updatedAt);

  if (!Number.isFinite(updatedTime)) {
    return 0;
  }

  const ageInDays = Math.max(0, (Date.now() - updatedTime) / 86_400_000);
  return Math.max(0, 2.5 - ageInDays / 10);
}

function isIdentityOrPreferenceQuery(normalizedQuery: string): boolean {
  return (
    normalizedQuery.includes("who am i") ||
    normalizedQuery.includes("what is my name") ||
    normalizedQuery.includes("what s my name") ||
    normalizedQuery.includes("tell me about me") ||
    normalizedQuery.includes("what do you know about me") ||
    normalizedQuery.includes("what do i like") ||
    normalizedQuery.includes("what are my preferences") ||
    normalizedQuery.includes("what is my preference") ||
    normalizedQuery.includes("what s my preference")
  );
}

export class MemoryStore {
  private readonly databasePath: string;
  private database: Database | null = null;

  public constructor(private readonly dataDir: string) {
    this.databasePath = path.join(this.dataDir, "smolbro.sqlite");
  }

  public async initialize(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    this.database = new Database(this.databasePath);
    this.database.exec(`
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS chat_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        message TEXT NOT NULL,
        reply TEXT NOT NULL,
        message_tags TEXT NOT NULL DEFAULT '[]',
        reply_tags TEXT NOT NULL DEFAULT '[]',
        route_target TEXT NOT NULL,
        route_should_escalate INTEGER NOT NULL,
        route_reasons TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        priority INTEGER NOT NULL DEFAULT 1,
        source TEXT NOT NULL DEFAULT 'manual',
        access_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        interval_seconds INTEGER NOT NULL,
        active INTEGER NOT NULL,
        next_run_at TEXT NOT NULL,
        last_run_at TEXT,
        last_status TEXT,
        last_error TEXT,
        last_result_preview TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS job_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        status TEXT NOT NULL,
        result_preview TEXT,
        error TEXT,
        FOREIGN KEY (job_id) REFERENCES jobs(id)
      );

      CREATE TABLE IF NOT EXISTS app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    this.ensureChatLogTagColumns();
    this.ensureMemoryMetadataColumns();
    this.ensureMemoryIndexes();
  }

  public async appendChatLog(entry: ChatLogEntry): Promise<void> {
    const database = this.requireDatabase();
    const statement = database.prepare(`
      INSERT INTO chat_logs (
        timestamp,
        message,
        reply,
        message_tags,
        reply_tags,
        route_target,
        route_should_escalate,
        route_reasons,
        provider,
        model
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    statement.run(
      entry.timestamp,
      entry.message,
      entry.reply,
      JSON.stringify(entry.messageTags),
      JSON.stringify(entry.replyTags),
      entry.route.target,
      entry.route.shouldEscalate ? 1 : 0,
      JSON.stringify(entry.route.reasons),
      entry.provider,
      entry.model
    );
  }

  public async getAppState(key: string): Promise<string | null> {
    const database = this.requireDatabase();
    const row = database
      .prepare(`
        SELECT key, value, updated_at
        FROM app_state
        WHERE key = ?
      `)
      .get(key) as AppStateRow | null;

    return row?.value ?? null;
  }

  public async setAppState(key: string, value: string): Promise<void> {
    const database = this.requireDatabase();
    const updatedAt = toIsoDate(new Date());

    database
      .prepare(`
        INSERT INTO app_state (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at
      `)
      .run(key, value, updatedAt);
  }

  public async listChatLogs(limit = 20): Promise<StoredChatLog[]> {
    const database = this.requireDatabase();
    const rows = database
      .prepare(`
        SELECT *
        FROM chat_logs
        ORDER BY id DESC
        LIMIT ?
      `)
      .all(limit) as ChatLogRow[];

    return rows.map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      message: row.message,
      reply: row.reply,
      messageTags: this.parseTags(row.message_tags, row.message, row.provider, row.model, "message"),
      replyTags: this.parseTags(row.reply_tags, row.message, row.provider, row.model, "reply"),
      route: {
        target: row.route_target as ChatLogEntry["route"]["target"],
        shouldEscalate: row.route_should_escalate === 1,
        reasons: JSON.parse(row.route_reasons) as string[]
      },
      provider: row.provider,
      model: row.model
    }));
  }

  public async addMemory(input: {
    kind: string;
    content: string;
    tags?: string[];
    pinned?: boolean;
    priority?: number;
    source?: string;
  }): Promise<MemoryEntry> {
    const database = this.requireDatabase();
    const timestamp = toIsoDate(new Date());
    const tags = sanitizeMemoryTags(input.tags);
    const pinned = input.pinned ?? false;
    const source = input.source?.trim() || "manual";
    const priority = normalizeMemoryPriority(input.priority ?? (source === "manual" ? 1 : 0));
    const result = database
      .prepare(`
        INSERT INTO memories (
          kind,
          content,
          tags,
          pinned,
          priority,
          source,
          created_at,
          updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.kind,
        input.content,
        JSON.stringify(tags),
        pinned ? 1 : 0,
        priority,
        source,
        timestamp,
        timestamp
      );

    return {
      id: Number(result.lastInsertRowid),
      kind: input.kind,
      content: input.content,
      tags,
      pinned,
      priority,
      source,
      accessCount: 0,
      lastAccessedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp
    };
  }

  public async updateMemory(
    memoryId: number,
    input: {
      kind?: string;
      content?: string;
      tags?: string[];
      pinned?: boolean;
      priority?: number;
      source?: string;
    }
  ): Promise<MemoryEntry | null> {
    const database = this.requireDatabase();
    const existingRow = database
      .prepare(`
        SELECT *
        FROM memories
        WHERE id = ?
      `)
      .get(memoryId) as MemoryRow | null;

    if (!existingRow) {
      return null;
    }

    const existing = this.mapMemory(existingRow);
    const updatedAt = toIsoDate(new Date());
    const nextKind = input.kind?.trim() || existing.kind;
    const nextContent = input.content?.trim() || existing.content;
    const nextTags = input.tags ? sanitizeMemoryTags(input.tags) : existing.tags;
    const nextPinned = typeof input.pinned === "boolean" ? input.pinned : existing.pinned;
    const nextPriority =
      typeof input.priority === "number"
        ? normalizeMemoryPriority(input.priority)
        : existing.priority;
    const nextSource = input.source?.trim() || existing.source;

    database
      .prepare(`
        UPDATE memories
        SET kind = ?,
            content = ?,
            tags = ?,
            pinned = ?,
            priority = ?,
            source = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(
        nextKind,
        nextContent,
        JSON.stringify(nextTags),
        nextPinned ? 1 : 0,
        nextPriority,
        nextSource,
        updatedAt,
        memoryId
      );

    const updatedRow = database
      .prepare(`
        SELECT *
        FROM memories
        WHERE id = ?
      `)
      .get(memoryId) as MemoryRow | null;

    return updatedRow ? this.mapMemory(updatedRow) : null;
  }

  public async listMemories(limit = 50): Promise<MemoryEntry[]> {
    const database = this.requireDatabase();
    const rows = database
      .prepare(`
        SELECT *
        FROM memories
        ORDER BY pinned DESC, priority DESC, updated_at DESC, id DESC
        LIMIT ?
      `)
      .all(limit) as MemoryRow[];

    return rows.map((row) => this.mapMemory(row));
  }

  public async listPinnedMemories(limit = 4): Promise<MemoryEntry[]> {
    const database = this.requireDatabase();
    const rows = database
      .prepare(`
        SELECT *
        FROM memories
        WHERE pinned = 1
        ORDER BY priority DESC, updated_at DESC, id DESC
        LIMIT ?
      `)
      .all(limit) as MemoryRow[];

    return rows.map((row) => this.mapMemory(row));
  }

  public async searchMemories(
    query: string,
    options?: number | MemorySearchOptions
  ): Promise<MemorySearchResult[]> {
    const database = this.requireDatabase();
    const searchOptions: MemorySearchOptions =
      typeof options === "number" ? { limit: options } : options ?? {};
    const limit = searchOptions.limit ?? 6;
    const pinnedLimit = searchOptions.pinnedLimit ?? 0;
    const queryTerms = extractSearchTerms(query);
    const normalizedQuery = normalizeSearchText(query);
    const identityQuery = isIdentityOrPreferenceQuery(normalizedQuery);
    const preferredKinds = new Set(
      (searchOptions.preferredKinds ?? []).map((kind) => normalizeKind(kind))
    );
    const preferredTags = new Set(
      (searchOptions.preferredTags ?? []).map((tag) => normalizeSearchText(tag))
    );
    const excludedTags = new Set(
      (searchOptions.excludedTags ?? []).map((tag) => normalizeSearchText(tag))
    );

    const rows = database
      .prepare(`
        SELECT *
        FROM memories
        ORDER BY pinned DESC, priority DESC, updated_at DESC, id DESC
        LIMIT 400
      `)
      .all() as MemoryRow[];
    const eligibleMemories = rows
      .map((row) => this.mapMemory(row))
      .filter((memory) =>
        excludedTags.size === 0
          ? true
          : !memory.tags.some((tag) => excludedTags.has(normalizeSearchText(tag)))
      );
    const scoredResults =
      queryTerms.length === 0 && normalizedQuery.length < 8
        ? []
        : eligibleMemories
            .map((memory) =>
              this.scoreMemory(memory, queryTerms, normalizedQuery, {
                preferredKinds,
                preferredTags
              })
            )
            .filter((result): result is MemorySearchResult => result !== null)
            .sort((left, right) => right.score - left.score);
    const pinnedResults =
      pinnedLimit > 0
        ? scoredResults.filter((result) => result.memory.pinned).slice(0, pinnedLimit)
        : [];
    const relevantResults = scoredResults
      .filter((result) => !pinnedResults.some((pinned) => pinned.memory.id === result.memory.id))
      .slice(0, limit);

    const fallbackResults =
      (searchOptions.allowGeneralFallback ?? true) && identityQuery && scoredResults.length === 0
        ? eligibleMemories
            .filter(
              (memory) =>
                !pinnedResults.some((pinned) => pinned.memory.id === memory.id) &&
                (["preference", "profile", "identity"].includes(normalizeKind(memory.kind)) ||
                  hasAnyTag(memory, ["preference", "profile", "identity"]))
            )
            .slice(0, Math.max(1, Math.min(limit, 2)))
            .map((memory) => ({
              memory: {
                ...memory,
                retrievalScore: memory.priority + 1
              },
              score: memory.priority + 1,
              matchedTerms: [] as string[]
            }))
        : [];

    return [
      ...pinnedResults.map((result) => ({
        memory: {
          ...result.memory,
          retrievalScore: result.score
        },
        score: result.score,
        matchedTerms: result.matchedTerms
      })),
      ...relevantResults.map((result) => ({
        ...result,
        memory: {
          ...result.memory,
          retrievalScore: result.score
        }
      })),
      ...fallbackResults
    ];
  }

  public async touchMemories(memoryIds: number[]): Promise<void> {
    const database = this.requireDatabase();
    const uniqueIds = [...new Set(memoryIds.filter((id) => Number.isInteger(id) && id > 0))];

    if (uniqueIds.length === 0) {
      return;
    }

    const accessedAt = new Date().toISOString();
    const statement = database.prepare(`
      UPDATE memories
      SET access_count = access_count + 1,
          last_accessed_at = ?
      WHERE id = ?
    `);

    for (const memoryId of uniqueIds) {
      statement.run(accessedAt, memoryId);
    }
  }

  public async createJob(input: CreateJobRequest): Promise<JobRecord> {
    const database = this.requireDatabase();
    const now = new Date();
    const createdAt = toIsoDate(now);
    const nextRunAt = toIsoDate(addSeconds(now, input.intervalSeconds));
    const active = input.active ?? true;
    const result = database
      .prepare(`
        INSERT INTO jobs (
          name,
          prompt,
          interval_seconds,
          active,
          next_run_at,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.name,
        input.prompt,
        input.intervalSeconds,
        active ? 1 : 0,
        nextRunAt,
        createdAt,
        createdAt
      );

    return {
      id: Number(result.lastInsertRowid),
      name: input.name,
      prompt: input.prompt,
      intervalSeconds: input.intervalSeconds,
      active,
      nextRunAt,
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      lastResultPreview: null,
      createdAt,
      updatedAt: createdAt
    };
  }

  public async listJobs(): Promise<JobRecord[]> {
    const database = this.requireDatabase();
    const rows = database
      .prepare(`
        SELECT *
        FROM jobs
        ORDER BY id DESC
      `)
      .all() as JobRow[];

    return rows.map((row) => this.mapJob(row));
  }

  public async listDueJobs(nowIso: string): Promise<JobRecord[]> {
    const database = this.requireDatabase();
    const rows = database
      .prepare(`
        SELECT *
        FROM jobs
        WHERE active = 1 AND next_run_at <= ?
        ORDER BY next_run_at ASC, id ASC
      `)
      .all(nowIso) as JobRow[];

    return rows.map((row) => this.mapJob(row));
  }

  public async setJobActive(jobId: number, active: boolean): Promise<JobRecord | null> {
    const database = this.requireDatabase();
    const updatedAt = new Date().toISOString();
    const result = database
      .prepare(`
        UPDATE jobs
        SET active = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(active ? 1 : 0, updatedAt, jobId);

    if (result.changes === 0) {
      return null;
    }

    const row = database
      .prepare(`
        SELECT *
        FROM jobs
        WHERE id = ?
      `)
      .get(jobId) as JobRow | null;

    return row ? this.mapJob(row) : null;
  }

  public async deleteJob(jobId: number): Promise<boolean> {
    const database = this.requireDatabase();

    database
      .prepare(`
        DELETE FROM job_runs
        WHERE job_id = ?
      `)
      .run(jobId);

    const result = database
      .prepare(`
        DELETE FROM jobs
        WHERE id = ?
      `)
      .run(jobId);

    return result.changes > 0;
  }

  public async markJobRunning(jobId: number, startedAt: string): Promise<number> {
    const database = this.requireDatabase();

    database
      .prepare(`
        UPDATE jobs
        SET last_status = 'running',
            last_error = NULL,
            updated_at = ?
        WHERE id = ?
      `)
      .run(startedAt, jobId);

    const result = database
      .prepare(`
        INSERT INTO job_runs (job_id, started_at, status)
        VALUES (?, ?, 'running')
      `)
      .run(jobId, startedAt);

    return Number(result.lastInsertRowid);
  }

  public async completeJobRun(input: {
    jobId: number;
    jobRunId: number;
    completedAt: string;
    success: boolean;
    resultPreview: string | null;
    error: string | null;
  }): Promise<void> {
    const database = this.requireDatabase();
    const job = database
      .prepare(`
        SELECT *
        FROM jobs
        WHERE id = ?
      `)
      .get(input.jobId) as JobRow | null;

    if (!job) {
      return;
    }

    const nextRunAt = toIsoDate(addSeconds(new Date(input.completedAt), job.interval_seconds));
    const status = input.success ? "success" : "failed";

    database
      .prepare(`
        UPDATE job_runs
        SET completed_at = ?,
            status = ?,
            result_preview = ?,
            error = ?
        WHERE id = ?
      `)
      .run(input.completedAt, status, input.resultPreview, input.error, input.jobRunId);

    database
      .prepare(`
        UPDATE jobs
        SET next_run_at = ?,
            last_run_at = ?,
            last_status = ?,
            last_error = ?,
            last_result_preview = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(
        nextRunAt,
        input.completedAt,
        status,
        input.error,
        input.resultPreview,
        input.completedAt,
        input.jobId
      );
  }

  public async listJobRuns(limit = 50): Promise<JobRunRecord[]> {
    const database = this.requireDatabase();
    const rows = database
      .prepare(`
        SELECT *
        FROM job_runs
        ORDER BY id DESC
        LIMIT ?
      `)
      .all(limit) as JobRunRow[];

    return rows.map((row) => ({
      id: row.id,
      jobId: row.job_id,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      status: row.status,
      resultPreview: row.result_preview,
      error: row.error
    }));
  }

  private mapMemory(row: MemoryRow): MemoryEntry {
    return {
      id: row.id,
      kind: row.kind,
      content: row.content,
      tags: this.parseMemoryTags(row.tags),
      pinned: row.pinned === 1,
      priority: row.priority,
      source: row.source,
      accessCount: row.access_count,
      lastAccessedAt: row.last_accessed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private scoreMemory(
    memory: MemoryEntry,
    queryTerms: string[],
    normalizedQuery: string,
    options?: {
      preferredKinds?: Set<string>;
      preferredTags?: Set<string>;
    }
  ): MemorySearchResult | null {
    const memoryText = [memory.kind, ...memory.tags, memory.content].join(" ");
    const memoryTerms = new Set(extractSearchTerms(memoryText));
    const matchedTerms = queryTerms.filter((term) => memoryTerms.has(term));
    const normalizedContent = normalizeSearchText(memory.content);
    const exactPhraseMatch =
      normalizedQuery.length >= 8 &&
      (normalizedContent.includes(normalizedQuery) ||
        normalizeSearchText(memory.kind).includes(normalizedQuery));

    if (matchedTerms.length === 0 && !exactPhraseMatch) {
      return null;
    }

    let score = matchedTerms.length * 3;

    if (queryTerms.length > 0) {
      score += (matchedTerms.length / queryTerms.length) * 4;
    }

    if (exactPhraseMatch) {
      score += 6;
    }

    if (memory.pinned) {
      score += 4;
    }

    score += memory.priority * 1.5;
    score += calculateRecencyBoost(memory.updatedAt);
    score += Math.min(memory.accessCount, 10) * 0.1;

    if (options?.preferredKinds?.has(normalizeKind(memory.kind))) {
      score += 2;
    }

    if (
      options?.preferredTags &&
      memory.tags.some((tag) => options.preferredTags?.has(normalizeSearchText(tag)))
    ) {
      score += 1.5;
    }

    return {
      memory,
      score: Number(score.toFixed(2)),
      matchedTerms
    };
  }

  private mapJob(row: JobRow): JobRecord {
    return {
      id: row.id,
      name: row.name,
      prompt: row.prompt,
      intervalSeconds: row.interval_seconds,
      active: row.active === 1,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastStatus: row.last_status,
      lastError: row.last_error,
      lastResultPreview: row.last_result_preview,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private requireDatabase(): Database {
    if (!this.database) {
      throw new Error("memory store is not initialized");
    }

    return this.database;
  }

  private ensureChatLogTagColumns(): void {
    const database = this.requireDatabase();
    const columns = database
      .prepare(`
        SELECT name
        FROM pragma_table_info('chat_logs')
      `)
      .all() as Array<{ name: string }>;
    const names = new Set(columns.map((column) => column.name));

    if (!names.has("message_tags")) {
      database.exec(`ALTER TABLE chat_logs ADD COLUMN message_tags TEXT NOT NULL DEFAULT '[]';`);
    }

    if (!names.has("reply_tags")) {
      database.exec(`ALTER TABLE chat_logs ADD COLUMN reply_tags TEXT NOT NULL DEFAULT '[]';`);
    }
  }

  private ensureMemoryMetadataColumns(): void {
    const database = this.requireDatabase();
    const columns = database
      .prepare(`
        SELECT name
        FROM pragma_table_info('memories')
      `)
      .all() as Array<{ name: string }>;
    const names = new Set(columns.map((column) => column.name));

    if (!names.has("tags")) {
      database.exec(`ALTER TABLE memories ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';`);
    }

    if (!names.has("pinned")) {
      database.exec(`ALTER TABLE memories ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;`);
    }

    if (!names.has("priority")) {
      database.exec(`ALTER TABLE memories ADD COLUMN priority INTEGER NOT NULL DEFAULT 1;`);
    }

    if (!names.has("source")) {
      database.exec(`ALTER TABLE memories ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';`);
    }

    if (!names.has("access_count")) {
      database.exec(`ALTER TABLE memories ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0;`);
    }

    if (!names.has("last_accessed_at")) {
      database.exec(`ALTER TABLE memories ADD COLUMN last_accessed_at TEXT;`);
    }
  }

  private ensureMemoryIndexes(): void {
    const database = this.requireDatabase();

    database.exec(`
      CREATE INDEX IF NOT EXISTS idx_memories_priority
      ON memories (pinned DESC, priority DESC, updated_at DESC);
    `);
  }

  private parseTags(
    rawTags: string,
    message: string,
    provider: string,
    model: string,
    side: "message" | "reply"
  ): string[] {
    try {
      const parsed = JSON.parse(rawTags);

      if (Array.isArray(parsed)) {
        const normalized = parsed.filter(
          (tag): tag is string => typeof tag === "string" && tag.trim().length > 0
        );

        if (normalized.length > 0) {
          return normalized;
        }
      }
    } catch {
      return this.inferLegacyTags(message, provider, model, side);
    }

    return this.inferLegacyTags(message, provider, model, side);
  }

  private parseMemoryTags(rawTags: string): string[] {
    try {
      const parsed = JSON.parse(rawTags);

      if (Array.isArray(parsed)) {
        return sanitizeMemoryTags(parsed);
      }
    } catch {
      return [];
    }

    return [];
  }

  private inferLegacyTags(
    message: string,
    provider: string,
    model: string,
    side: "message" | "reply"
  ): string[] {
    const tags = new Set<string>();

    tags.add(side === "message" ? "user" : "assistant");

    if (message.startsWith("[job:")) {
      tags.add("background");
      tags.add("job");
    } else {
      tags.add("interactive");
      tags.add("web");
    }

    if (provider === "system") {
      tags.add("system");
    }

    if (model === "escalation-gate") {
      tags.add("control");
      tags.add("escalation");
    }

    return [...tags];
  }
}
