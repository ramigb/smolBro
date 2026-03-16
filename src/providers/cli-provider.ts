import { spawn } from "node:child_process";
import { buildGenerationStats, extractModelOutput } from "./provider-output.ts";
import type {
  CliPresetConfig,
  GenerateOptions,
  ModelProvider,
  ProviderResult,
  ProviderStatus
} from "../types.ts";

export class CliProvider implements ModelProvider {
  public readonly name: string;

  public constructor(private readonly preset: CliPresetConfig) {
    this.name = `cli:${preset.id}`;
  }

  public get id(): string {
    return this.preset.id;
  }

  public get label(): string {
    return this.preset.label;
  }

  public get description(): string {
    return this.preset.description ?? `Runs ${this.preset.label} through its configured CLI command`;
  }

  public isConfigured(): boolean {
    return this.preset.command.trim().length > 0;
  }

  public async getStatus(): Promise<ProviderStatus> {
    const configured = this.isConfigured();

    return {
      name: this.name,
      model: this.preset.label,
      configured,
      reachable: configured,
      modelAvailable: configured,
      details: configured
        ? [`CLI preset "${this.preset.id}" is configured but not proactively probed`]
        : ["set SMOLBRO_CLI_PRESETS or SMOLBRO_CLI_MODEL_COMMAND to enable CLI escalation"]
    };
  }

  private shellEscape(value: string): string {
    return `'${value.replace(/'/g, `'\"'\"'`)}'`;
  }

  private buildPromptEnvelope(options: GenerateOptions): string {
    return `${options.systemPrompt}\n\nUser: ${options.prompt}\nAssistant:`;
  }

  private compileCommand(options: GenerateOptions): { command: string; usesTemplate: boolean } {
    const promptEnvelope = this.buildPromptEnvelope(options);
    const replacements = new Map<string, string>([
      ["{{prompt}}", this.shellEscape(options.prompt)],
      ["{{system_prompt}}", this.shellEscape(options.systemPrompt)],
      ["{{full_prompt}}", this.shellEscape(promptEnvelope)]
    ]);

    let command = this.preset.command;
    let usesTemplate = false;

    for (const [token, value] of replacements) {
      if (!command.includes(token)) {
        continue;
      }

      command = command.split(token).join(value);
      usesTemplate = true;
    }

    return {
      command,
      usesTemplate
    };
  }

  public async generate(options: GenerateOptions): Promise<ProviderResult> {
    return new Promise<ProviderResult>((resolve) => {
      const startedAt = Date.now();
      const compiled = this.compileCommand(options);
      const child = spawn("bash", ["-lc", compiled.command], {
        stdio: ["pipe", "pipe", "pipe"]
      });

      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (chunk: Buffer | string) => {
        stdout += chunk.toString();
      });

      child.stderr.on("data", (chunk: Buffer | string) => {
        stderr += chunk.toString();
      });

      child.on("error", (error) => {
        resolve({
          ok: false,
          provider: this.name,
          model: this.preset.label,
          output: "",
          error: error.message
        });
      });

      child.on("close", (code) => {
        const extracted = extractModelOutput(stdout.trim());
        const completedAt = Date.now();

        resolve({
          ok: code === 0 && extracted.answer.length > 0,
          provider: this.name,
          model: this.preset.label,
          output: extracted.answer,
          thinking: extracted.thinking,
          capabilities: {
            streaming: false,
            thinking: Boolean(extracted.thinking)
          },
          stats: buildGenerationStats({
            streamMode: "none",
            startedAt,
            completedAt,
            characters: extracted.answer.length
          }),
          error: code === 0 ? undefined : stderr.trim() || `cli exited with code ${code}`
        });
      });

      if (!compiled.usesTemplate) {
        child.stdin.write(this.buildPromptEnvelope(options));
      }

      child.stdin.end();
    });
  }
}
