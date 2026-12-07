import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import crypto from "node:crypto";
import {
  IBISMapOpSchema,
  type DialogueSession,
  type IBISMapOp,
  type IBISNode,
  type IBISOpBatch,
  type TranscriptTurn,
} from "../../shared/schemas/models";
import type { LocalModelsResponse } from "../../shared/schemas/contracts";
import type { MapperConfigInfo } from "../../shared/schemas/events";
import {
  isLocalHttpUrl,
  MAPPER_MODES,
  MAPPER_PROVIDERS,
} from "../../shared/mapper-options";
import {
  CONKLIN_DIALOGUE_MAPPING_SYSTEM_PROMPT,
  TRANSCRIPT_FIX_SYSTEM_PROMPT,
  TRANSCRIPT_SPEAKER_AUDIT_SYSTEM_PROMPT,
  buildMappingUserPrompt,
  buildTranscriptFixUserPrompt,
  buildTranscriptSpeakerAuditUserPrompt,
} from "./prompt";
import { z } from "zod";

const execFileAsync = promisify(execFile);

/** A failed CLI run, with a one-line reason instead of Node's "Command failed: <argv>" dump. */
class CliError extends Error {
  constructor(
    message: string,
    readonly stdout: string
  ) {
    super(message);
  }
}

/**
 * Runs a CLI with `input` on stdin, then closes it. An open stdin makes `claude -p`
 * wait 3 s for input before every call.
 */
async function runCli(cmd: string, args: string[], input = ""): Promise<string> {
  const run = execFileAsync(cmd, args, {
    timeout: 90_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  run.child.stdin?.end(input);
  try {
    return (await run).stdout;
  } catch (err) {
    const { stdout = "", stderr = "", killed } = err as {
      stdout?: string;
      stderr?: string;
      killed?: boolean;
    };
    const detail = stderr.trim().split("\n").pop() || "";
    throw new CliError(
      killed
        ? `${cmd} timed out`
        : `${cmd} exited with an error${detail ? `: ${detail}` : ""}`,
      stdout
    );
  }
}

/** Why the LLM mapper didn't run; reported to the UI when it falls back to the heuristic. */
export type MapperBatch = IBISOpBatch & { fallbackReason?: string };

const LLMResponseSchema = z.object({
  summary: z.string().optional(),
  ops: z.array(IBISMapOpSchema).default([]),
});

export interface TranscriptFixGroup {
  turnIds: string[];
  speakerId?: string;
  text?: string;
}

const TranscriptFixResponseSchema = z.object({
  summary: z.string().optional(),
  reassignments: z
    .array(
      z.object({
        turnId: z.string().min(1),
        speakerId: z.string().min(1),
      })
    )
    .default([]),
});

const SpeakerAuditResponseSchema = z.object({
  singleSpeaker: z.boolean().default(false),
  speakerId: z.string().nullable().optional(),
  summary: z.string().optional(),
});

function joinTurnTexts(texts: string[]): string {
  return texts
    .map((t) => t.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Applies optional speaker reassignments and deterministically merges every run
 * of consecutive turns sharing the same speakerId into one formatted turn group.
 */
export function mergeConsecutiveSpeakerTurns(
  turns: TranscriptTurn[],
  reassignments: ReadonlyMap<string, string> = new Map(),
  validSpeakerIds?: ReadonlySet<string>
): TranscriptFixGroup[] {
  const groups: TranscriptFixGroup[] = [];
  for (const turn of turns) {
    const proposed = reassignments.get(turn.id);
    const speakerId =
      proposed && (!validSpeakerIds || validSpeakerIds.has(proposed))
        ? proposed
        : turn.speakerId;

    const prev = groups[groups.length - 1];
    if (prev && prev.speakerId === speakerId) {
      prev.turnIds.push(turn.id);
      prev.text = joinTurnTexts([prev.text ?? "", turn.text]);
    } else {
      groups.push({
        turnIds: [turn.id],
        speakerId,
        text: turn.text.trim(),
      });
    }
  }
  return groups;
}

export interface RuntimeMapperConfig {
  mode: "llm" | "heuristic" | "agent-only";
  provider:
    | "claude-cli"
    | "codex-cli"
    | "openai-compatible"
    | "anthropic"
    | "heuristic";
  baseUrl: string;
  model: string;
  apiKey: string;
}

function commandExists(cmd: string): boolean {
  try {
    execFileSync("which", [cmd], { stdio: "ignore", timeout: 2500 });
    return true;
  } catch {
    return false;
  }
}

const HAS_CLAUDE_CLI = commandExists("claude");
const HAS_CODEX_CLI = commandExists("codex");
const DEFAULT_DATA_DIR =
  process.env.DIALOGGER_DATA_DIR || path.resolve(process.cwd(), ".dialogger-data");

export function detectInitialConfig(
  env: NodeJS.ProcessEnv = process.env
): RuntimeMapperConfig {
  const anthropicKey = env.ANTHROPIC_API_KEY || "";
  const openaiKey = env.OPENAI_API_KEY || "";
  const xaiKey = env.XAI_API_KEY || "";
  const explicitProvider = env.DIALOGGER_LLM_PROVIDER as
    | RuntimeMapperConfig["provider"]
    | undefined;
  const explicitBaseUrl = env.DIALOGGER_LLM_BASE_URL || "";
  const explicitModel = env.DIALOGGER_LLM_MODEL || "";

  if (explicitProvider === "heuristic") {
    return {
      mode: "heuristic",
      provider: "heuristic",
      baseUrl: explicitBaseUrl || "https://api.openai.com/v1",
      model: explicitModel || "gpt-4.1-mini",
      apiKey: "",
    };
  }

  // Prefer Claude Code CLI (Sonnet via existing subscription — smarter than gpt-4.1-mini, $0 extra API cost!)
  if (
    explicitProvider === "claude-cli" ||
    (!explicitProvider && HAS_CLAUDE_CLI)
  ) {
    return {
      mode: "llm",
      provider: "claude-cli",
      baseUrl: "local://claude-cli",
      model: explicitModel || "sonnet",
      apiKey: "",
    };
  }

  if (
    explicitProvider === "codex-cli" ||
    (!explicitProvider && HAS_CODEX_CLI)
  ) {
    return {
      mode: "llm",
      provider: "codex-cli",
      baseUrl: "local://codex-cli",
      model: explicitModel || "gpt-5.4",
      apiKey: "",
    };
  }

  if (explicitProvider === "anthropic" || (!explicitProvider && anthropicKey)) {
    const baseUrl = explicitBaseUrl || "https://api.anthropic.com/v1";
    const apiKey = resolveEnvKeyForDestination("anthropic", baseUrl, env);
    return {
      mode: apiKey ? "llm" : "heuristic",
      provider: "anthropic",
      baseUrl,
      model: explicitModel || "claude-sonnet-4-5",
      apiKey,
    };
  }

  if (explicitProvider === "openai-compatible") {
    const baseUrl =
      explicitBaseUrl ||
      (openaiKey
        ? "https://api.openai.com/v1"
        : xaiKey
          ? "https://api.x.ai/v1"
          : "https://api.openai.com/v1");
    const apiKey = resolveEnvKeyForDestination("openai-compatible", baseUrl, env);
    const defaultModel =
      baseUrl.includes("api.x.ai") ? "grok-3-mini" : "gpt-4.1-mini";
    return {
      mode: apiKey || isLocalHttpUrl(baseUrl) ? "llm" : "heuristic",
      provider: "openai-compatible",
      baseUrl,
      model: explicitModel || defaultModel,
      apiKey,
    };
  }

  if (!explicitProvider && explicitBaseUrl && explicitModel) {
    const apiKey = resolveEnvKeyForDestination("openai-compatible", explicitBaseUrl, env);
    return {
      mode: "llm",
      provider: "openai-compatible",
      baseUrl: explicitBaseUrl,
      model: explicitModel,
      apiKey,
    };
  }

  if (!explicitProvider && openaiKey) {
    const baseUrl = explicitBaseUrl || "https://api.openai.com/v1";
    return {
      mode: "llm",
      provider: "openai-compatible",
      baseUrl,
      model: explicitModel || "gpt-4.1-mini",
      apiKey: resolveEnvKeyForDestination("openai-compatible", baseUrl, env),
    };
  }

  if (!explicitProvider && xaiKey) {
    const baseUrl = explicitBaseUrl || "https://api.x.ai/v1";
    return {
      mode: "llm",
      provider: "openai-compatible",
      baseUrl,
      model: explicitModel || "grok-3-mini",
      apiKey: resolveEnvKeyForDestination("openai-compatible", baseUrl, env),
    };
  }

  return {
    mode: "heuristic",
    provider: "heuristic",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    apiKey: "",
  };
}

const VALID_MODES = new Set<string>(MAPPER_MODES);
const VALID_PROVIDERS = new Set<string>(MAPPER_PROVIDERS);

export class DialogueMapperEngine {
  private readonly dataDir: string;
  private readonly configFile: string;
  private config: RuntimeMapperConfig;

  constructor(dataDir?: string, env: NodeJS.ProcessEnv = process.env) {
    this.dataDir = dataDir ? path.resolve(dataDir) : DEFAULT_DATA_DIR;
    this.configFile = path.join(this.dataDir, "mapper-config.json");
    this.config = this.loadPersistedConfig(env) ?? detectInitialConfig(env);
  }

  private loadPersistedConfig(
    env: NodeJS.ProcessEnv
  ): RuntimeMapperConfig | null {
    try {
      if (!fs.existsSync(this.configFile)) return null;
      const raw = JSON.parse(fs.readFileSync(this.configFile, "utf8")) as Record<
        string,
        unknown
      >;
      if (
        typeof raw?.mode !== "string" ||
        !VALID_MODES.has(raw.mode) ||
        typeof raw?.provider !== "string" ||
        !VALID_PROVIDERS.has(raw.provider) ||
        typeof raw?.baseUrl !== "string" ||
        typeof raw?.model !== "string"
      ) {
        return null;
      }
      const mode = raw.mode as RuntimeMapperConfig["mode"];
      const provider = raw.provider as RuntimeMapperConfig["provider"];
      const baseUrl = raw.baseUrl.trim();
      const model = raw.model.trim();
      return {
        mode,
        provider,
        baseUrl,
        model,
        // Never read API keys from disk; re-bind strictly from destination-matched env vars.
        apiKey: resolveEnvKeyForDestination(provider, baseUrl, env),
      };
    } catch (err) {
      console.warn("[mapper] Failed to load persisted mapper config:", err);
      return null;
    }
  }

  private persistConfig(): void {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      // Persist only non-secret config; runtime API keys stay in memory only.
      const payload = {
        mode: this.config.mode,
        provider: this.config.provider,
        baseUrl: this.config.baseUrl,
        model: this.config.model,
      };
      const tmp = `${this.configFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
      fs.renameSync(tmp, this.configFile);
    } catch (err) {
      console.warn("[mapper] Failed to persist mapper config:", err);
    }
  }

  getPublicConfig(): MapperConfigInfo {
    return {
      mode: this.config.mode,
      provider: this.config.provider,
      baseUrl: this.config.baseUrl,
      model: this.config.model,
      hasApiKey: Boolean(this.config.apiKey),
      claudeCliAvailable: HAS_CLAUDE_CLI,
      codexCliAvailable: HAS_CODEX_CLI,
    };
  }

  updateConfig(
    patch: Partial<{
      mode: RuntimeMapperConfig["mode"];
      provider: RuntimeMapperConfig["provider"];
      baseUrl: string;
      model: string;
      apiKey: string;
    }>
  ): MapperConfigInfo {
    const nextProvider = patch.provider ?? this.config.provider;
    const nextBaseUrl =
      patch.baseUrl !== undefined ? patch.baseUrl.trim() : this.config.baseUrl;
    const destinationChanged =
      nextProvider !== this.config.provider ||
      nextBaseUrl !== this.config.baseUrl;

    if (patch.mode) this.config.mode = patch.mode;
    this.config.provider = nextProvider;
    this.config.baseUrl = nextBaseUrl;
    if (patch.model !== undefined) this.config.model = patch.model.trim();

    // Bind API keys strictly to their provider and endpoint so changing destination
    // can never forward an existing credential to a different server.
    if (patch.apiKey !== undefined && patch.apiKey.trim() !== "") {
      this.config.apiKey = patch.apiKey.trim();
    } else if (destinationChanged) {
      this.config.apiKey = resolveEnvKeyForDestination(nextProvider, nextBaseUrl);
    }
    this.persistConfig();
    return this.getPublicConfig();
  }

  canRunLLM(): boolean {
    if (this.config.mode !== "llm" || this.config.provider === "heuristic") {
      return false;
    }
    const isCli =
      this.config.provider === "claude-cli" ||
      this.config.provider === "codex-cli";
    return isCli || Boolean(this.config.apiKey) || isLocalHttpUrl(this.config.baseUrl);
  }

  async analyzeTurns(
    session: DialogueSession,
    turns: TranscriptTurn[]
  ): Promise<MapperBatch> {
    if (turns.length === 0) {
      return {
        actor: "model",
        summary: "No unmapped turns to analyze",
        markTurnIdsMapped: [],
        ops: [],
      };
    }

    if (this.config.mode === "agent-only") {
      return {
        actor: "agent",
        summary: "Agent-only mode active; waiting for external agent ops",
        markTurnIdsMapped: [],
        ops: [],
      };
    }

    if (this.canRunLLM()) {
      try {
        return await this.runLLMMapper(session, turns);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(
          `[mapper] ${this.config.provider} (${this.config.model}) failed, falling back to heuristic mapper: ${reason}`
        );
        return {
          ...this.runHeuristicMapper(session, turns),
          fallbackReason: `${reason.replace(/\.?\s*$/, ".")} Mapped with the built-in heuristic instead.`,
        };
      }
    }

    return this.runHeuristicMapper(session, turns);
  }

  /**
   * Analyzes a single transcript window via the configured LLM and returns only
   * validated `turnId -> speakerId` diarization reassignments.
   */
  async detectDiarizationFixesForWindow(
    session: DialogueSession,
    slice: TranscriptTurn[],
    signal?: AbortSignal
  ): Promise<{ summary?: string; reassignments: Map<string, string> }> {
    const validSpeakerIds = new Set(session.speakers.map((s) => s.id));
    const reassignments = new Map<string, string>();
    if (!this.canRunLLM() || slice.length < 2) {
      return { reassignments };
    }
    const windowSpeakers = new Set(slice.map((t) => t.speakerId));
    if (windowSpeakers.size < 2) {
      return { reassignments };
    }

    const userPrompt = buildTranscriptFixUserPrompt(session, slice);
    const rawText = await this.callLLM(
      TRANSCRIPT_FIX_SYSTEM_PROMPT,
      userPrompt,
      1200,
      signal
    );
    const parsed = TranscriptFixResponseSchema.parse(
      JSON.parse(extractJsonObject(rawText))
    );
    const sliceIds = new Set(slice.map((t) => t.id));
    for (const r of parsed.reassignments) {
      if (sliceIds.has(r.turnId) && validSpeakerIds.has(r.speakerId)) {
        reassignments.set(r.turnId, r.speakerId);
      }
    }
    return { summary: parsed.summary, reassignments };
  }

  /**
   * Audits the whole transcript once to catch a noisy diarization that split a
   * single narrator into several speakers. Returns the dominant speaker when the
   * content is one continuous monologue/voiceover, otherwise `singleSpeaker: false`.
   */
  async detectSingleSpeaker(
    session: DialogueSession,
    signal?: AbortSignal
  ): Promise<{ singleSpeaker: boolean; speakerId?: string; summary?: string }> {
    if (!this.canRunLLM() || session.turns.length < 2) {
      return { singleSpeaker: false };
    }
    const validSpeakerIds = new Set(session.speakers.map((s) => s.id));
    const userPrompt = buildTranscriptSpeakerAuditUserPrompt(session, session.turns);
    const rawText = await this.callLLM(
      TRANSCRIPT_SPEAKER_AUDIT_SYSTEM_PROMPT,
      userPrompt,
      1200,
      signal
    );
    const parsed = SpeakerAuditResponseSchema.parse(
      JSON.parse(extractJsonObject(rawText))
    );
    if (!parsed.singleSpeaker) {
      return { singleSpeaker: false, summary: parsed.summary };
    }

    // Fall back to the speaker with the most turns when the model names an unknown id.
    const turnCounts = new Map<string, number>();
    for (const turn of session.turns) {
      turnCounts.set(turn.speakerId, (turnCounts.get(turn.speakerId) ?? 0) + 1);
    }
    const dominantSpeakerId = [...turnCounts.entries()].sort(
      (a, b) => b[1] - a[1]
    )[0]?.[0];
    const speakerId =
      parsed.speakerId && validSpeakerIds.has(parsed.speakerId)
        ? parsed.speakerId
        : dominantSpeakerId;
    if (!speakerId) {
      return { singleSpeaker: false, summary: parsed.summary };
    }
    return { singleSpeaker: true, speakerId, summary: parsed.summary };
  }

  /**
   * Fixes obvious speaker-diarization glitches via the configured LLM (compact
   * turnId->speakerId reassignments, no text echoing) and deterministically merges
   * all consecutive same-speaker turns into clean formatted boxes.
   */
  async fixTranscript(
    session: DialogueSession,
    options?: {
      signal?: AbortSignal;
      onProgress?: (info: {
        windowStart: number;
        windowEnd: number;
        total: number;
        progress?: number;
      }) => void;
    }
  ): Promise<{ summary: string; groups: TranscriptFixGroup[]; cancelled?: boolean }> {
    if (session.turns.length < 2) {
      return {
        summary: "Transcript has fewer than 2 turns to merge.",
        groups: session.turns.map((t) => ({
          turnIds: [t.id],
          speakerId: t.speakerId,
          text: t.text,
        })),
      };
    }

    const validSpeakerIds = new Set(session.speakers.map((s) => s.id));
    const reassignments = new Map<string, string>();
    const summaries: string[] = [];
    let cancelled = false;

    // Only need the LLM pass when LLM mode is active and multiple speakers exist to disambiguate
    if (this.canRunLLM() && session.speakers.length >= 2) {
      const WINDOW_SIZE = 20;
      const STEP = 18; // 2-turn overlap so cross-boundary diarization glitches are caught
      const total = session.turns.length;

      for (let i = 0; i < total; i += STEP) {
        if (options?.signal?.aborted) {
          cancelled = true;
          break;
        }
        const slice = session.turns.slice(i, i + WINDOW_SIZE);
        if (slice.length < 2) break;

        const windowSpeakers = new Set(
          slice.map((t) => reassignments.get(t.id) ?? t.speakerId)
        );
        if (windowSpeakers.size < 2) {
          if (i + WINDOW_SIZE >= total) break;
          continue;
        }

        const windowStart = i + 1;
        const windowEnd = Math.min(total, i + slice.length);
        options?.onProgress?.({
          windowStart,
          windowEnd,
          total,
          progress: total > WINDOW_SIZE ? i / total : undefined,
        });

        const contextSlice = slice.map((t) => {
          const reassigned = reassignments.get(t.id);
          return reassigned ? { ...t, speakerId: reassigned } : t;
        });

        const res = await this.detectDiarizationFixesForWindow(
          session,
          contextSlice,
          options?.signal
        );
        if (res.summary) summaries.push(res.summary);
        for (const [tid, spk] of res.reassignments) {
          reassignments.set(tid, spk);
        }

        if (i + WINDOW_SIZE >= total) break;
      }
    }

    const groups = mergeConsecutiveSpeakerTurns(
      session.turns,
      reassignments,
      validSpeakerIds
    );

    return {
      summary:
        summaries[summaries.length - 1] ||
        `Merged consecutive speaker turns${reassignments.size > 0 ? ` and fixed ${reassignments.size} speaker attribution(s)` : ""}`,
      groups,
      ...(cancelled ? { cancelled: true } : {}),
    };
  }

  private async callLLM(
    systemPrompt: string,
    userPrompt: string,
    maxTokens = 1800,
    signal?: AbortSignal
  ): Promise<string> {
    // Local reasoning models (Gemma 4, Qwen 3, DeepSeek-R1) can spend 45-120s thinking on CPU/MPS
    const timeoutMs = isLocalHttpUrl(this.config.baseUrl) ? 180_000 : 90_000;
    const httpSignal = signal
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
      : AbortSignal.timeout(timeoutMs);
    if (this.config.provider === "claude-cli") {
      // The prompt goes on stdin: it grows with the session and could exceed argv limits.
      let stdout: string;
      try {
        stdout = await runCli(
          "claude",
          [
            "-p",
            "--model",
            this.config.model || "sonnet",
            "--tools",
            "",
            "--no-session-persistence",
            "--output-format",
            "json",
            "--system-prompt",
            systemPrompt,
          ],
          userPrompt
        );
      } catch (err) {
        // On failure (e.g. an expired sign-in) claude still prints its JSON envelope.
        if (!(err instanceof CliError)) throw err;
        stdout = err.stdout;
        if (!stdout.trim()) throw err;
      }
      let envelope: { result?: string; is_error?: boolean };
      try {
        envelope = JSON.parse(stdout.trim());
      } catch {
        throw new Error(`Claude CLI returned unexpected output: ${stdout.slice(0, 200)}`);
      }
      if (envelope.is_error || !envelope.result) {
        const reason = envelope.result || "no result";
        const signIn = /authenticat|oauth|log ?in|credential/i.test(reason)
          ? " Run `claude` in a terminal and sign in again."
          : "";
        throw new Error(`Claude CLI: ${reason}.${signIn}`);
      }
      return envelope.result;
    }

    if (this.config.provider === "codex-cli") {
      const combinedPrompt = `${systemPrompt}\n\n---\n\n${userPrompt}`;
      const args = ["exec", "--skip-git-repo-check"];
      if (this.config.model) {
        args.push("--model", this.config.model);
      }
      // `-` makes codex read the whole prompt from stdin (with a prompt argument, piped
      // stdin would be appended as an extra block). Keeps long sessions under argv limits.
      args.push("-");
      return runCli("codex", args, combinedPrompt);
    }

    if (this.config.provider === "anthropic") {
      const url = `${this.config.baseUrl.replace(/\/$/, "")}/messages`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.config.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: this.config.model,
          max_tokens: maxTokens,
          temperature: 0.2,
          system: systemPrompt,
          messages: [{ role: "user", content: userPrompt }],
        }),
        signal: httpSignal,
      });
      if (!res.ok) {
        throw new Error(`Anthropic API HTTP ${res.status}: ${await res.text()}`);
      }
      const data = (await res.json()) as {
        content?: Array<{ type: string; text?: string }>;
      };
      return data.content?.find((c) => c.type === "text")?.text || "{}";
    }

    const url = `${this.config.baseUrl.replace(/\/$/, "")}/chat/completions`;
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.config.apiKey) {
      headers.authorization = `Bearer ${this.config.apiKey}`;
    }
    const basePayload = {
      model: this.config.model,
      temperature: 0.2,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    };
    // LM Studio (and several local OpenAI-compatible servers) reject `response_format: { type: "json_object" }`.
    const sendChat = (includeJsonFormat: boolean) =>
      fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(
          includeJsonFormat
            ? { ...basePayload, response_format: { type: "json_object" } }
            : basePayload
        ),
        signal: httpSignal,
      });

    const tryJsonFormat = !isLocalHttpUrl(this.config.baseUrl);
    let res = await sendChat(tryJsonFormat);
    if (!res.ok) {
      const errText = await res.text();
      if (tryJsonFormat && res.status === 400 && /response_format/i.test(errText)) {
        res = await sendChat(false);
        if (!res.ok) {
          throw new Error(`LLM API HTTP ${res.status}: ${await res.text()}`);
        }
      } else {
        throw new Error(`LLM API HTTP ${res.status}: ${errText}`);
      }
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return data.choices?.[0]?.message?.content || "{}";
  }

  private async runLLMMapper(
    session: DialogueSession,
    turns: TranscriptTurn[]
  ): Promise<IBISOpBatch> {
    const userPrompt = buildMappingUserPrompt(session, turns);
    const rawText = await this.callLLM(
      CONKLIN_DIALOGUE_MAPPING_SYSTEM_PROMPT,
      userPrompt
    );

    const jsonText = extractJsonObject(rawText);
    const parsed = LLMResponseSchema.parse(JSON.parse(jsonText));

    return {
      actor: "model",
      summary:
        parsed.summary ||
        `Mapped ${turns.length} turn(s) via ${this.config.provider}:${this.config.model}`,
      markTurnIdsMapped: turns.map((t) => t.id),
      ops: parsed.ops,
    };
  }

  /**
   * Deterministic offline Conklin IBIS heuristic mapper.
   */
  runHeuristicMapper(
    session: DialogueSession,
    turns: TranscriptTurn[]
  ): IBISOpBatch {
    const ops: IBISMapOp[] = [];
    const virtualNodes: Array<{
      id: string;
      type: IBISNode["type"];
      parentId: string | null;
    }> = session.nodes.map((n) => ({
      id: n.id,
      type: n.type,
      parentId: n.parentId,
    }));

    const makeId = (prefix: string) =>
      `${prefix}_${crypto.randomBytes(3).toString("hex")}`;

    const lastOfType = (type: IBISNode["type"]) => {
      for (let i = virtualNodes.length - 1; i >= 0; i--) {
        if (virtualNodes[i].type === type) return virtualNodes[i].id;
      }
      return null;
    };

    const lastOfTypes = (types: readonly IBISNode["type"][]) => {
      for (let i = virtualNodes.length - 1; i >= 0; i--) {
        if (types.includes(virtualNodes[i].type)) return virtualNodes[i].id;
      }
      return null;
    };

    const handledTurnIds = new Set<string>();

    for (const turn of turns) {
      const raw = turn.text.trim();
      if (raw.length < 4) continue;

      const introMatch = raw.match(
        /\b(?:[Ii]'?m|[Mm]y name is|[Tt]his is)\s+([A-Z][a-z]{1,20})\b/
      );
      if (introMatch) {
        ops.push({
          op: "rename_speaker",
          speakerId: turn.speakerId,
          name: introMatch[1],
        });
      }

      const sentences = raw
        .split(/(?<=[.?!])\s+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 6);

      const parts = sentences.length > 0 ? sentences : [raw];

      for (const sentence of parts) {
        const lower = sentence.toLowerCase();
        const distilled = distillLabel(sentence);
        if (!distilled) continue;

        // Skip pure marketing / sponsor reads and social small talk (mark handled so they aren't re-evaluated)
        if (
          /\b(subscribe to our|promo code|discount code|check out our sponsor|brought to you by|use code)\b/.test(
            lower
          ) ||
          isSmallTalk(lower)
        ) {
          handledTurnIds.add(turn.id);
          continue;
        }

        // Classify procedural host / moderator context at session level (off the IBIS map)
        const hostCategory = classifyHostContext(lower);
        if (hostCategory) {
          ops.push({
            op: "add_host_context",
            id: makeId("hc"),
            category: hostCategory,
            summary: distilled,
            turnIds: [turn.id],
            speakerIds: [turn.speakerId],
          });
          continue;
        }

        const isDecision =
          /\b(let'?s commit|we'?re aligned|agreed|let'?s go with|we decided|decision:|ship it|consensus|sounds like a plan|settled on)\b/.test(
            lower
          );
        const isQuestion =
          sentence.endsWith("?") ||
          /^(how|what|why|should|could|would|which|when|where|can we|do we|is it)\b/.test(
            lower
          );
        const isCon =
          /\b(concern|worried|worry|risk|downside|problem|issue is|drawback|however|my only hesitation|choke|expensive|hard to|blocks?|danger|objection|wait,|hold on|but if|trade-?off)\b/.test(
            lower
          );
        const isPro =
          /\b(huge plus|benefit|advantage|great because|love that|works well|faster|saves|helps|pro:|plus,|supports|strength|eliminates|zero .* leaves)\b/.test(
            lower
          );
        const isIdea =
          /\b(we could|we should|i'?d|i propose|what about|alternatively|option|let'?s|why don'?t we|how about|suggest|recommend|build|use|run|expose|adopt)\b/.test(
            lower
          );

        // A short confirmation ("Yeah.", "Yes.", "Agreed.") is a valid
        // reply: it confirms the preceding question or idea, so it maps
        // as a pro rather than being left unplaceable.
        const isConfirmation =
          sentence.split(/\s+/).length <= 4 &&
          /^(yeah|yes|yep|yup|right|correct|exactly|agreed|agree|definitely|absolutely|for sure|sounds good|that works|i agree|i'?m in|let'?s do it|mmhmm|uh-huh|uh huh|okay|ok|true|indeed|you got it|you bet|of course|totally)\b/.test(
            lower
          );

        if (isDecision) {
          const parentId = lastOfType("idea") || lastOfType("question");
          const id = makeId("d");
          ops.push({
            op: "add_node",
            id,
            type: "decision",
            label: distilled,
            parentId,
            relationLabel: parentId ? "decides" : "root",
            turnIds: [turn.id],
            speakerIds: [turn.speakerId],
          });
          virtualNodes.push({ id, type: "decision", parentId });
        } else if (isQuestion) {
          const parentId = lastOfTypes(["con", "idea", "question"]);
          const id = makeId("q");
          const qLabel = distilled.endsWith("?") ? distilled : `${distilled}?`;
          ops.push({
            op: "add_node",
            id,
            type: "question",
            label: qLabel,
            parentId,
            relationLabel: parentId ? "questions" : "root",
            turnIds: [turn.id],
            speakerIds: [turn.speakerId],
          });
          virtualNodes.push({ id, type: "question", parentId });
        } else if (isCon) {
          const parentId = lastOfType("idea") || lastOfType("question");
          const id = makeId("c");
          ops.push({
            op: "add_node",
            id,
            type: "con",
            label: distilled,
            parentId,
            relationLabel: parentId ? "objects to" : "root",
            turnIds: [turn.id],
            speakerIds: [turn.speakerId],
          });
          virtualNodes.push({ id, type: "con", parentId });
        } else if (isPro) {
          const parentId = lastOfType("idea") || lastOfType("question");
          const id = makeId("p");
          ops.push({
            op: "add_node",
            id,
            type: "pro",
            label: distilled,
            parentId,
            relationLabel: parentId ? "supports" : "root",
            turnIds: [turn.id],
            speakerIds: [turn.speakerId],
          });
          virtualNodes.push({ id, type: "pro", parentId });
        } else if (isConfirmation) {
          const parentId = lastOfTypes(["idea", "question"]);
          if (parentId) {
            const id = makeId("p");
            ops.push({
              op: "add_node",
              id,
              type: "pro",
              label: distilled,
              parentId,
              relationLabel: "supports",
              turnIds: [turn.id],
              speakerIds: [turn.speakerId],
            });
            virtualNodes.push({ id, type: "pro", parentId });
          }
        } else if (isIdea) {
          const parentId = lastOfType("question");
          const id = makeId("i");
          ops.push({
            op: "add_node",
            id,
            type: "idea",
            label: distilled,
            parentId,
            relationLabel: parentId ? "answers" : "root",
            turnIds: [turn.id],
            speakerIds: [turn.speakerId],
          });
          virtualNodes.push({ id, type: "idea", parentId });
        } else if (sentence.split(/\s+/).length >= 3) {
          const parentId = lastOfTypes(["idea", "question"]);
          const id = makeId("n");
          ops.push({
            op: "add_node",
            id,
            type: "note",
            label: distilled,
            parentId,
            relationLabel: parentId ? "context" : "root",
            turnIds: [turn.id],
            speakerIds: [turn.speakerId],
          });
          virtualNodes.push({ id, type: "note", parentId });
        }
      }
    }

    // Only mark a turn mapped when it was actually handled (placed on the map,
    // recorded as host context, or intentionally skipped as a sponsor read).
    // Turns the mapper cannot place stay unmapped instead of vanishing silently.
    const placedTurnIds = new Set<string>(handledTurnIds);
    for (const op of ops) {
      if ((op.op === "add_node" || op.op === "add_host_context") && op.turnIds) {
        for (const tid of op.turnIds) placedTurnIds.add(tid);
      }
    }
    const unplacedCount = turns.length - placedTurnIds.size;

    return {
      actor: "heuristic",
      summary:
        ops.length > 0
          ? `Local Conklin mapper applied ${ops.length} update${ops.length === 1 ? "" : "s"}${unplacedCount > 0 ? `; ${unplacedCount} turn${unplacedCount === 1 ? "" : "s"} could not be placed` : ""}`
          : "No substantive IBIS items detected",
      markTurnIdsMapped: [...placedTurnIds],
      ops,
    };
  }
}

function extractModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as {
    data?: Array<{ id?: unknown }>;
    models?: Array<{ name?: unknown; model?: unknown }>;
  };
  const names = new Set<string>();
  if (Array.isArray(obj.data)) {
    for (const item of obj.data) {
      if (typeof item?.id === "string" && item.id.trim()) {
        names.add(item.id.trim());
      }
    }
  }
  if (Array.isArray(obj.models)) {
    for (const item of obj.models) {
      const candidate =
        typeof item?.name === "string"
          ? item.name
          : typeof item?.model === "string"
            ? item.model
            : "";
      if (candidate.trim()) names.add(candidate.trim());
    }
  }
  return Array.from(names).sort((a, b) => a.localeCompare(b));
}

/**
 * Probes a local OpenAI-compatible or Ollama server for installed models.
 * Only allows local HTTP(S) hosts to prevent SSRF against non-local destinations.
 */
export async function discoverLocalModels(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<LocalModelsResponse> {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!isLocalHttpUrl(trimmed)) {
    return {
      reachable: false,
      models: [],
      error: "Only local endpoints (localhost / 127.0.0.1 / host.docker.internal) can be probed.",
    };
  }

  const origin = new URL(trimmed).origin;
  const candidates = [`${trimmed}/models`, `${origin}/api/tags`];
  let lastError = "Could not reach local server";

  for (const url of candidates) {
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) {
        lastError = `HTTP ${res.status} from ${new URL(url).pathname}`;
        continue;
      }
      const data = await res.json();
      return { reachable: true, models: extractModelIds(data) };
    } catch (err) {
      lastError =
        err instanceof Error && err.name === "TimeoutError"
          ? "Timed out waiting for local server"
          : "Local server not running or unreachable";
    }
  }

  return { reachable: false, models: [], error: lastError };
}

function resolveEnvKeyForDestination(
  provider: RuntimeMapperConfig["provider"],
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return "";
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return "";
  }
  if (provider === "anthropic") {
    return parsed.hostname === "api.anthropic.com"
      ? env.ANTHROPIC_API_KEY || ""
      : "";
  }
  if (provider === "openai-compatible") {
    if (parsed.hostname === "api.openai.com") {
      return env.OPENAI_API_KEY || "";
    }
    if (parsed.hostname === "api.x.ai") {
      return env.XAI_API_KEY || "";
    }
  }
  return "";
}

function isSmallTalk(lower: string): boolean {
  const cleaned = lower.replace(/[.!?,;]+$/g, "").trim();
  return /^(?:(?:hi|hello|hey)(?:\s+(?:there|everyone|everybody|all|folks|guys|team))?|good\s+(?:morning|afternoon|evening|night)(?:\s+(?:everyone|everybody|all|folks|guys))?|how\s+(?:are\s+you(?:\s+(?:doing|all|guys))?(?:\s+today)?|have\s+you\s+been|is\s+it\s+going|'?s\s+it\s+going|'?s\s+your\s+(?:day|week|weekend)(?:\s+going)?)|what'?s\s+up|nice\s+to\s+(?:meet|see)\s+you(?:\s+(?:all|again|too))?|great\s+to\s+(?:meet|see)\s+you(?:\s+(?:all|again))?|good\s+to\s+see\s+you(?:\s+(?:all|again))?|glad\s+to\s+be\s+here|thanks?\s+for\s+(?:having\s+me|joining(?:\s+us)?|coming)|i'?m\s+(?:doing\s+)?(?:good|great|well|fine)(?:,?\s+thanks?)?|doing\s+(?:good|great|well|fine)|can\s+you\s+hear\s+me(?:\s+(?:okay|ok|now|clearly))?|is\s+my\s+mic(?:rophone)?\s+(?:on|working)|mic\s+check|sound\s+check|testing(?:,?\s+(?:one\s+two(?:\s+three)?|1\s+2(?:\s+3)?|mic))?)$/.test(
    cleaned
  );
}

function classifyHostContext(
  lower: string
): "framing" | "participants" | "format" | "ground_rules" | "background" | null {
  if (
    /\b(ground rules?|time limits?|refrain from interruptions|hold applause|uninterrupted|cross[- ]?examination|direct engagement)\b/.test(
      lower
    )
  ) {
    return "ground_rules";
  }
  if (
    /\b(debate format|formatting rules|opening statements?|rebuttals?|closing arguments?|theological rounds?|audience questions|lay out the format|minute opening|minute rebuttal)\b/.test(
      lower
    )
  ) {
    return "format";
  }
  if (
    /\b(welcome (?:everyone|you|pastor|rev|dr)|host of|pleasure to welcome|arguing (?:the )?(?:affirmative|negative)|will argue (?:for|against)|author of several books)\b/.test(
      lower
    )
  ) {
    return "participants";
  }
  if (
    /\b(our topic this evening|tonight'?s debate|our purpose tonight|sponsoring this event|partnering with)\b/.test(
      lower
    )
  ) {
    return "framing";
  }
  return null;
}

function distillLabel(sentence: string): string {
  let s = sentence
    .replace(
      /^(alright everyone,?|okay,?|so,?|well,?|yeah,?|um,?|uh,?|hold on[—\-,]?|good question\.?|actually,?|basically,?|honestly,?)\s+/i,
      ""
    )
    .trim();
  if (s.length < 4) return "";
  if (s.length > 108) {
    const cut = s.slice(0, 105).replace(/\s+\S*$/, "");
    s = `${cut}…`;
  }
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function extractJsonObject(text: string): string {
  const trimmed = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return fenced[1].trim();
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) return trimmed.slice(first, last + 1);
  return trimmed;
}

export const dialogueMapper = new DialogueMapperEngine();
