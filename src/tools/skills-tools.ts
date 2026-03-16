import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type {
  AppConfig,
  SkillEntry,
  SkillStatus,
  ToolDefinition,
  ToolExecutionRecord,
  ToolExecutionResult
} from "../types.ts";

const MAX_SKILL_BODY_CHARS = 20_000;
const MAX_SKILL_MATCHES = 8;

interface SkillMatch {
  entry: SkillEntry;
  score: number;
}

export class SkillsTools {
  private skillEntries: SkillEntry[] = [];

  public readonly definitions: ToolDefinition[] = [
    {
      type: "function",
      function: {
        name: "list_skills",
        description:
          "List local reusable skills available to smolBro. Use this when the user asks about skills or when a task may match a specialized skill.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Optional text to filter skills by name or description."
            }
          }
        }
      }
    },
    {
      type: "function",
      function: {
        name: "read_skill",
        description:
          "Read a local SKILL.md file by skill name to load the workflow and instructions for that skill.",
        parameters: {
          type: "object",
          properties: {
            skill: {
              type: "string",
              description: "Skill name to open."
            }
          },
          required: ["skill"]
        }
      }
    }
  ];

  public constructor(private readonly config: AppConfig["skills"]) {}

  public async initialize(): Promise<void> {
    this.skillEntries = this.config.enabled
      ? await this.loadSkillEntries(this.config.directories)
      : [];
  }

  public getStatus(): SkillStatus {
    const details: string[] = [];

    if (!this.config.enabled) {
      details.push("skills are disabled");
    } else if (this.skillEntries.length === 0) {
      details.push("no SKILL.md files were found in configured skill directories");
    } else {
      details.push(`loaded ${this.skillEntries.length} skill${this.skillEntries.length === 1 ? "" : "s"}`);
    }

    return {
      enabled: this.config.enabled,
      loaded: this.skillEntries.length,
      directories: this.config.directories,
      details
    };
  }

  public getCatalogPrompt(): string {
    if (!this.config.enabled || this.skillEntries.length === 0) {
      return "";
    }

    const lines: string[] = ["Available local skills:"];
    let charCount = lines[0].length;

    for (const entry of this.skillEntries) {
      const line = `- ${entry.name}: ${entry.description}`;

      if (charCount + line.length > this.config.maxCatalogChars) {
        lines.push("- (truncated)");
        break;
      }

      lines.push(line);
      charCount += line.length;
    }

    return lines.join("\n");
  }

  public shouldUseTools(message: string): boolean {
    if (!this.config.enabled || this.skillEntries.length === 0) {
      return false;
    }

    return (
      /\bskills?\b/i.test(message) ||
      this.findMentionedSkillNames(message).length > 0 ||
      this.findRelevantSkills(message).length > 0
    );
  }

  public getToolRequirement(message: string): {
    requiredToolNames: string[];
    missingToolMessage: string;
    retryMessage: string;
  } | undefined {
    if (/\bwhat skills\b|\blist skills\b|\bavailable skills\b/i.test(message)) {
      return {
        requiredToolNames: ["list_skills"],
        missingToolMessage: "smolBro did not inspect the local skill catalog before answering.",
        retryMessage: "Use list_skills before answering this skills question."
      };
    }

    if (!this.shouldUseTools(message)) {
      return undefined;
    }

    if (this.findMentionedSkillNames(message).length > 0 || this.findRelevantSkills(message).length > 0) {
      return {
        requiredToolNames: ["read_skill", "list_skills"],
        missingToolMessage:
          "smolBro did not load the relevant local skill before answering this skill-based request.",
        retryMessage: "Use list_skills or read_skill before answering this skill-based request."
      };
    }

    return undefined;
  }

  public async execute(
    name: string,
    args: Record<string, unknown>,
    callId: string
  ): Promise<{ result: ToolExecutionResult; record: ToolExecutionRecord; modelContent: string }> {
    let result: ToolExecutionResult;

    switch (name) {
      case "list_skills":
        result = this.listSkills(args);
        break;
      case "read_skill":
        result = await this.readSkill(args);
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

  private listSkills(args: Record<string, unknown>): ToolExecutionResult {
    if (!this.config.enabled) {
      return this.errorResult("skills are disabled");
    }

    const query = this.readString(args.query);
    const entries = query ? this.findRelevantSkills(query).map((match) => match.entry) : this.skillEntries;

    return {
      ok: true,
      summary: `listed ${entries.length} local skill${entries.length === 1 ? "" : "s"}`,
      data: {
        query,
        skills: entries.map((entry) => ({
          name: entry.name,
          description: entry.description,
          path: entry.path,
          directory: entry.directory
        }))
      }
    };
  }

  private async readSkill(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    if (!this.config.enabled) {
      return this.errorResult("skills are disabled");
    }

    const requestedSkill = this.readString(args.skill);

    if (!requestedSkill) {
      return this.errorResult('"skill" is required for read_skill');
    }

    const match = this.findSkillByName(requestedSkill);

    if (!match) {
      return this.errorResult(`skill "${requestedSkill}" was not found`);
    }

    const content = await readFile(match.path, "utf8");

    return {
      ok: true,
      summary: `read skill ${match.name}`,
      data: {
        name: match.name,
        description: match.description,
        path: match.path,
        content:
          content.length > MAX_SKILL_BODY_CHARS
            ? `${content.slice(0, MAX_SKILL_BODY_CHARS)}\n\n[truncated]`
            : content
      }
    };
  }

  private findSkillByName(input: string): SkillEntry | undefined {
    const normalized = input.trim().toLowerCase().replace(/^\$/, "");

    return this.skillEntries.find((entry) => {
      return entry.name.toLowerCase() === normalized || path.basename(entry.directory).toLowerCase() === normalized;
    });
  }

  private findMentionedSkillNames(message: string): string[] {
    const normalized = message.toLowerCase();

    return this.skillEntries
      .filter((entry) => {
        const directName = entry.name.toLowerCase();
        const basename = path.basename(entry.directory).toLowerCase();

        return (
          normalized.includes(`$${directName}`) ||
          normalized.includes(`$${basename}`) ||
          normalized.includes(directName) ||
          normalized.includes(basename)
        );
      })
      .map((entry) => entry.name);
  }

  private findRelevantSkills(message: string): SkillMatch[] {
    const normalized = message
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (!normalized) {
      return [];
    }

    const queryTerms = normalized.split(" ").filter((term) => term.length > 2);

    return this.skillEntries
      .map((entry) => {
        const haystack = `${entry.name} ${entry.description}`.toLowerCase();
        let score = 0;

        if (normalized.includes(entry.name.toLowerCase())) {
          score += 8;
        }

        for (const term of queryTerms) {
          if (haystack.includes(term)) {
            score += 1;
          }
        }

        return {
          entry,
          score
        };
      })
      .filter((match) => match.score >= 2)
      .sort((left, right) => right.score - left.score || left.entry.name.localeCompare(right.entry.name))
      .slice(0, MAX_SKILL_MATCHES);
  }

  private async loadSkillEntries(directories: string[]): Promise<SkillEntry[]> {
    const entries: SkillEntry[] = [];
    const seenPaths = new Set<string>();

    for (const directory of directories) {
      const discovered = await this.walkSkillDirectory(directory);

      for (const entry of discovered) {
        if (seenPaths.has(entry.path)) {
          continue;
        }

        seenPaths.add(entry.path);
        entries.push(entry);
      }
    }

    return entries.sort((left, right) => left.name.localeCompare(right.name));
  }

  private async walkSkillDirectory(rootDirectory: string): Promise<SkillEntry[]> {
    const directoryStat = await this.safeStat(rootDirectory);

    if (!directoryStat?.isDirectory()) {
      return [];
    }

    const entries: SkillEntry[] = [];
    const stack = [rootDirectory];

    while (stack.length > 0) {
      const currentDirectory = stack.pop();

      if (!currentDirectory) {
        continue;
      }

      const skillPath = path.join(currentDirectory, "SKILL.md");
      const skillStat = await this.safeStat(skillPath);

      if (skillStat?.isFile()) {
        const parsed = await this.parseSkillFile(skillPath);

        if (parsed) {
          entries.push(parsed);
        }

        continue;
      }

      const children = await readdir(currentDirectory, { withFileTypes: true });

      for (const child of children) {
        if (!child.isDirectory()) {
          continue;
        }

        stack.push(path.join(currentDirectory, child.name));
      }
    }

    return entries;
  }

  private async parseSkillFile(filePath: string): Promise<SkillEntry | null> {
    const raw = await readFile(filePath, "utf8");
    const frontmatterMatch = raw.match(/^---\n([\s\S]*?)\n---\n?/);
    const frontmatter = frontmatterMatch?.[1] ?? "";
    const nameMatch = frontmatter.match(/^name:\s*(.+)$/m);
    const descriptionMatch = frontmatter.match(/^description:\s*(.+)$/m);
    const directory = path.dirname(filePath);
    const name = nameMatch?.[1]?.trim() || path.basename(directory);
    const description =
      descriptionMatch?.[1]?.trim() || "Local skill instructions available to smolBro.";

    return {
      name,
      description,
      path: filePath,
      directory
    };
  }

  private async safeStat(targetPath: string) {
    try {
      return await stat(targetPath);
    } catch {
      return null;
    }
  }

  private readString(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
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
