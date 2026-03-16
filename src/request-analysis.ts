const DEPTH_KEYWORDS = [
  "analyze",
  "analysis",
  "architecture",
  "compare",
  "debug",
  "deep",
  "design",
  "implement",
  "plan",
  "refactor",
  "research",
  "strategy"
];

export interface RequestAnalysis {
  normalized: string;
  longPrompt: boolean;
  asksForDepth: boolean;
  asksForHighQuality: boolean;
  isFollowUp: boolean;
  isCapabilityQuestion: boolean;
  isWorkspaceRequest: boolean;
  isMemoryWriteRequest: boolean;
  isMemoryLookupRequest: boolean;
  isLiveDataRequest: boolean;
  requiredToolNames: string[];
  preferredMemoryKinds: string[];
  preferredMemoryTags: string[];
  excludedMemoryTags: string[];
  complexityScore: number;
}

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function isFollowUpMessage(normalized: string): boolean {
  if (!normalized || normalized.length > 96) {
    return false;
  }

  return /^(y|yes|ok|okay|sure|please do|do it|go ahead|continue|yes please|open it|check it|read it|extract it|show me|do that|that one|what about that|and that|then what)\b/.test(
    normalized
  );
}

function isWeatherLookup(normalized: string): boolean {
  const hasTopic =
    /\b(weather|forecast|temperature|rain|snow|wind|humidity|air quality|pollen|uv index)\b/.test(
      normalized
    );
  const hasLookupVerb =
    /\b(check|get|show|tell me|what is|what's|how is|how's|give me|current|today|tomorrow|tonight|right now|now)\b/.test(
      normalized
    ) || /\bin\s+[a-z]/.test(normalized);
  const isMetaQuestion =
    /\b(api|apis|website|websites|service|services|provider|providers)\b/.test(normalized);

  return hasTopic && hasLookupVerb && !isMetaQuestion;
}

function isPriceLookup(normalized: string): boolean {
  const hasTopic =
    /\b(stock|stocks|share price|price of|exchange rate|currency rate|bitcoin|btc|eth|ethereum|crypto)\b/.test(
      normalized
    );
  const hasLookupVerb =
    /\b(check|get|show|tell me|what is|what's|current|today|latest|right now|now|price)\b/.test(
      normalized
    );

  return hasTopic && hasLookupVerb;
}

function isNewsLookup(normalized: string): boolean {
  return (
    /\b(news|headline|headlines|story|stories)\b/.test(normalized) &&
    /\b(latest|current|today|today's|recent|breaking|right now)\b/.test(normalized)
  );
}

export function analyzeRequest(message: string): RequestAnalysis {
  const normalized = normalize(message);
  const longPrompt = normalized.length > 320;
  const asksForDepth = DEPTH_KEYWORDS.some((keyword) => normalized.includes(keyword));
  const asksForHighQuality =
    normalized.includes("best answer") ||
    normalized.includes("high quality") ||
    normalized.includes("thorough");
  const isFollowUp = isFollowUpMessage(normalized);
  const isCapabilityQuestion =
    /\b(what can you do|which tools|what tools|tool use|tooling|internet access|browser tools|capabilities|can you browse|can you inspect files|mcp|skills)\b/.test(
      normalized
    );
  const isWorkspaceRequest =
    /(file|files|folder|directory|repo|repository|workspace|codebase|project|read|open|list|inspect|summarize)\b/.test(
      normalized
    );
  const isMemoryWriteRequest =
    /(remember\b|don'?t forget|for future reference|from now on|always answer|never answer|my name is|call me\b|i prefer\b|i'd prefer|my preference|you should remember|please remember)/.test(
      normalized
    );
  const isMemoryLookupRequest =
    /\b(what do you know about me|who am i|what is my name|what's my name|what are my preferences|what is my preference|what's my preference|my preference for|remember about me)\b/.test(
      normalized
    );
  const isLiveDataRequest =
    isWeatherLookup(normalized) || isPriceLookup(normalized) || isNewsLookup(normalized);

  const requiredToolNames = unique([
    ...(isWorkspaceRequest || isLiveDataRequest ? ["list_mcp_tools"] : []),
    ...(isMemoryWriteRequest || isMemoryLookupRequest
      ? ["search_memories", "create_memory", "update_memory"]
      : [])
  ]);

  const preferredMemoryKinds = unique([
    ...(isCapabilityQuestion ? ["capability", "status", "note"] : []),
    ...(isMemoryLookupRequest ? ["preference", "profile", "identity", "note"] : []),
    ...(isMemoryWriteRequest ? ["preference", "profile", "project", "note"] : [])
  ]);
  const preferredMemoryTags = unique([
    ...(isCapabilityQuestion ? ["capabilities", "tools", "workspace", "mcp", "skills"] : []),
    ...(isMemoryLookupRequest ? ["preference", "profile", "identity"] : [])
  ]);
  const excludedMemoryTags = isCapabilityQuestion ? [] : ["capabilities", "tools", "can do"];

  let complexityScore = 0;

  if (longPrompt) {
    complexityScore += 2;
  }

  if (asksForDepth) {
    complexityScore += 2;
  }

  if (asksForHighQuality) {
    complexityScore += 2;
  }

  if (/\b(implement|refactor|debug|fix|code|build)\b/.test(normalized)) {
    complexityScore += 2;
  }

  if (isWorkspaceRequest && /\b(analyze|architecture|refactor|debug|fix|implement)\b/.test(normalized)) {
    complexityScore += 2;
  }

  return {
    normalized,
    longPrompt,
    asksForDepth,
    asksForHighQuality,
    isFollowUp,
    isCapabilityQuestion,
    isWorkspaceRequest,
    isMemoryWriteRequest,
    isMemoryLookupRequest,
    isLiveDataRequest,
    requiredToolNames,
    preferredMemoryKinds,
    preferredMemoryTags,
    excludedMemoryTags,
    complexityScore
  };
}
