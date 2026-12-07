/**
 * Dialogue mapper modes, providers, and presets. Plain arrays/objects (no Zod), so the
 * web UI can use them without bundling the shared schemas; shared/schemas/events.ts builds
 * its enums from them.
 */
export const MAPPER_MODES = ["llm", "heuristic", "agent-only"] as const;

export const MAPPER_PROVIDERS = [
  "claude-cli",
  "codex-cli",
  "openai-compatible",
  "anthropic",
  "heuristic",
] as const;

export type MapperProviderOption = (typeof MAPPER_PROVIDERS)[number];
export type LLMMapperProvider = Exclude<MapperProviderOption, "heuristic">;

export interface MapperPreset {
  id:
    | "claude-cli"
    | "codex-cli"
    | "ollama"
    | "lm-studio"
    | "openai"
    | "anthropic"
    | "xai"
    | "custom";
  label: string;
  provider: LLMMapperProvider;
  baseUrl: string;
  defaultModel: string;
  modelPlaceholder: string;
}

export type MapperPresetId = MapperPreset["id"];

export const MAPPER_PRESETS: readonly MapperPreset[] = [
  {
    id: "claude-cli",
    label: "Claude Code CLI (Subscription · $0 API)",
    provider: "claude-cli",
    baseUrl: "local://claude-cli",
    defaultModel: "sonnet",
    modelPlaceholder: "sonnet / opus / haiku",
  },
  {
    id: "codex-cli",
    label: "Codex CLI (Subscription · $0 API)",
    provider: "codex-cli",
    baseUrl: "local://codex-cli",
    defaultModel: "gpt-5.4",
    modelPlaceholder: "gpt-5.4 / gpt-5-mini",
  },
  {
    id: "ollama",
    label: "Ollama (Local)",
    provider: "openai-compatible",
    baseUrl: "http://localhost:11434/v1",
    defaultModel: "llama3.2",
    modelPlaceholder: "llama3.2 / qwen3:8b / gemma3",
  },
  {
    id: "lm-studio",
    label: "LM Studio (Local)",
    provider: "openai-compatible",
    baseUrl: "http://localhost:1234/v1",
    defaultModel: "",
    modelPlaceholder: "Loaded LM Studio model ID",
  },
  {
    id: "openai",
    label: "OpenAI",
    provider: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1-mini",
    modelPlaceholder: "gpt-4.1-mini / gpt-4.1",
  },
  {
    id: "anthropic",
    label: "Anthropic Messages API",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-5",
    modelPlaceholder: "claude-sonnet-4-5 / claude-haiku-4-5",
  },
  {
    id: "xai",
    label: "xAI (Grok)",
    provider: "openai-compatible",
    baseUrl: "https://api.x.ai/v1",
    defaultModel: "grok-3-mini",
    modelPlaceholder: "grok-3-mini / grok-3",
  },
  {
    id: "custom",
    label: "Custom OpenAI-Compatible",
    provider: "openai-compatible",
    baseUrl: "",
    defaultModel: "",
    modelPlaceholder: "model-name",
  },
] as const;

const LOCAL_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "host.docker.internal",
]);

/** True when `rawUrl` points at a local HTTP(S) server (safe for keyless use and model discovery). */
export function isLocalHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Resolves the matching Settings preset for a saved `(provider, baseUrl)` pair. */
export function detectMapperPreset(provider: string, baseUrl: string): MapperPresetId {
  if (provider === "claude-cli") return "claude-cli";
  if (provider === "codex-cli") return "codex-cli";
  if (provider === "anthropic") return "anthropic";

  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "custom";

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (LOCAL_HOSTS.has(host)) {
      if (parsed.port === "11434") return "ollama";
      if (parsed.port === "1234") return "lm-studio";
      return "custom";
    }
    if (host === "api.openai.com") return "openai";
    if (host === "api.x.ai") return "xai";
  } catch {
    // fall through
  }
  return "custom";
}
