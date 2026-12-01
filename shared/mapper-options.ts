/**
 * Dialogue mapper modes and providers. Plain arrays (no Zod), so the web UI can use them
 * without bundling the shared schemas; shared/schemas/events.ts builds its enums from them.
 */
export const MAPPER_MODES = ["llm", "heuristic", "agent-only"] as const;

export const MAPPER_PROVIDERS = [
  "claude-cli",
  "codex-cli",
  "openai-compatible",
  "anthropic",
  "heuristic",
] as const;
