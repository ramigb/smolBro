import type { RouteDecision } from "./types.ts";
import { analyzeRequest } from "./request-analysis.ts";

export function decideRoute(message: string): RouteDecision {
  const analysis = analyzeRequest(message);
  const reasons: string[] = [];

  if (analysis.requiredToolNames.length > 0) {
    reasons.push("request should stay on a tool-capable local path");

    return {
      target: "local-small",
      shouldEscalate: false,
      reasons
    };
  }

  if (analysis.longPrompt) {
    reasons.push("message is long enough to suggest higher reasoning cost");
  }

  if (analysis.asksForDepth) {
    reasons.push("message contains complexity keywords");
  }

  if (analysis.asksForHighQuality) {
    reasons.push("message explicitly requests a deeper answer");
  }

  if (analysis.complexityScore >= 4) {
    return {
      target: "remote-large",
      shouldEscalate: true,
      reasons
    };
  }

  return {
    target: "local-small",
    shouldEscalate: false,
    reasons: reasons.length > 0 ? reasons : ["default local-first path"]
  };
}
