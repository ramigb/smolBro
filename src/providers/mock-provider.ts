import { buildGenerationStats } from "./provider-output.ts";
import type {
  GenerateOptions,
  ModelProvider,
  ProviderResult,
  ProviderStatus
} from "../types.ts";

export class MockProvider implements ModelProvider {
  public readonly name = "mock";

  public constructor(private readonly model: string) {}

  public isConfigured(): boolean {
    return true;
  }

  public async getStatus(): Promise<ProviderStatus> {
    return {
      name: this.name,
      model: this.model,
      configured: true,
      reachable: true,
      modelAvailable: true,
      details: ["mock provider is always available"]
    };
  }

  public async generate(options: GenerateOptions): Promise<ProviderResult> {
    const startedAt = Date.now();
    const excerpt = options.prompt.slice(0, 120).trim();
    const output = `smolBro mock reply: I heard "${excerpt}". Wire a real provider to replace this mock path.`;
    const completedAt = Date.now();

    return {
      ok: true,
      provider: this.name,
      model: this.model,
      output,
      capabilities: {
        streaming: false,
        thinking: false
      },
      stats: buildGenerationStats({
        streamMode: "none",
        startedAt,
        completedAt,
        characters: output.length
      })
    };
  }
}
