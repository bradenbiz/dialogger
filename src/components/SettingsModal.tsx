import { useId, useMemo, useState } from "react";
import { useForm } from "@tanstack/react-form";
import useSWRMutation from "swr/mutation";
import * as z from "zod/mini";
import CheckCircle2 from "lucide-react/icons/circle-check";
import Cpu from "lucide-react/icons/cpu";
import Fingerprint from "lucide-react/icons/fingerprint-pattern";
import Play from "lucide-react/icons/play";
import RefreshCw from "lucide-react/icons/refresh-cw";
import Sparkles from "lucide-react/icons/sparkles";
import Trash2 from "lucide-react/icons/trash";
import XCircle from "lucide-react/icons/circle-x";
import type { DialogueSession } from "@shared/schemas/models";
import type { MapperConfigUpdate } from "@shared/schemas/contracts";
import {
  detectMapperPreset,
  isLocalHttpUrl,
  MAPPER_MODES,
  MAPPER_PRESETS,
  MAPPER_PROVIDERS,
  type MapperPresetId,
} from "@shared/mapper-options";
import { api } from "@/lib/api";
import {
  keys,
  useLocalMapperModels,
  useMapperConfig,
  useSpeechStatus,
  useVoices,
} from "@/lib/queries";
import { Skeleton } from "@/components/Skeleton";
import { ErrorBanner, FieldLabel, PasswordInput, Select, TextInput } from "@/components/ui/Field";
import { FieldError, fieldInputProps } from "@/components/ui/FieldError";
import { Modal } from "@/components/ui/Modal";
import { Tooltip } from "@/components/ui/Tooltip";

const API_PROVIDERS = new Set(["openai-compatible", "anthropic"]);

// zod/mini keeps form validation out of the main Zod bundle in the browser
const MapperFormSchema = z
  .object({
    mode: z.enum(MAPPER_MODES),
    provider: z.enum(MAPPER_PROVIDERS),
    baseUrl: z.string().check(z.trim()),
    model: z.string().check(z.trim()),
    apiKey: z.string(),
  })
  .check(
    z.superRefine((v, ctx) => {
      if (v.mode !== "llm") return;
      if (!v.model) {
        ctx.addIssue({ code: "custom", path: ["model"], message: "Enter a model name" });
      }
      if (API_PROVIDERS.has(v.provider) && !URL.canParse(v.baseUrl)) {
        ctx.addIssue({
          code: "custom",
          path: ["baseUrl"],
          message: "Enter a full URL, e.g. https://api.openai.com/v1",
        });
      }
    })
  );

type MapperFormValues = z.infer<typeof MapperFormSchema>;

interface SettingsModalProps {
  session: DialogueSession;
  onClose: () => void;
  onUpdateSpeechConfig: (
    patch: Partial<DialogueSession["speechConfig"]>
  ) => Promise<void>;
}

export function SettingsModal({
  session,
  onClose,
  onUpdateSpeechConfig,
}: SettingsModalProps) {
  const speechStatusQuery = useSpeechStatus();
  const mapperConfigQuery = useMapperConfig();
  const voicesQuery = useVoices();
  // Each is undefined until it loads (skeletons stand in; see AGENTS.md)
  const speechStatus = speechStatusQuery.data;
  const mapperConfig = mapperConfigQuery.data;
  const voices = voicesQuery.data;
  const [actionError, setActionError] = useState<string | null>(null);
  const idPrefix = useId();
  const loadError =
    speechStatusQuery.error ?? mapperConfigQuery.error ?? voicesQuery.error;
  const error = actionError ?? (loadError ? loadError.message : null);
  // Mutation results go straight into the matching cache entry (populateCache); errors are
  // shown in the modal instead of thrown
  const onActionError = (err: Error) => setActionError(err.message);
  const mutationOptions = { revalidate: false, throwOnError: false, onError: onActionError };

  // Derived from the saved config: TanStack Form re-applies defaultValues when they change
  // while untouched (filling in once the config loads); onSuccess below calls form.reset()
  // so apiKey and touched state also clear after saving.
  const defaultValues = useMemo<MapperFormValues>(
    () => ({
      mode: mapperConfig?.mode ?? "llm",
      provider: mapperConfig?.provider ?? "claude-cli",
      baseUrl: mapperConfig?.baseUrl ?? "local://claude-cli",
      model: mapperConfig?.model ?? "sonnet",
      apiKey: "",
    }),
    [mapperConfig]
  );

  const form = useForm({
    defaultValues,
    validators: { onSubmit: MapperFormSchema },
    onSubmit: async ({ value }) => {
      setActionError(null);
      await saveMapper.trigger({
        mode: value.mode,
        provider: value.mode === "heuristic" ? "heuristic" : value.provider,
        baseUrl: value.baseUrl.trim(),
        model: value.model.trim(),
        apiKey: value.apiKey.trim() || undefined,
      });
    },
  });

  const refreshAll = () => {
    setActionError(null);
    void speechStatusQuery.mutate();
    void mapperConfigQuery.mutate();
    void voicesQuery.mutate();
  };

  const warmServer = useSWRMutation(
    keys.speechStatus,
    () =>
      api.startSpeechServer({
        asrModel: session.speechConfig.streamingAsrModel,
        diarModel: session.speechConfig.diarizationModel,
      }),
    { ...mutationOptions, populateCache: true }
  );

  const saveMapper = useSWRMutation(
    keys.mapperConfig,
    (_key, { arg }: { arg: MapperConfigUpdate }) => api.updateMapperConfig(arg),
    {
      ...mutationOptions,
      populateCache: true,
      onSuccess: (saved) => {
        form.reset({
          mode: saved.mode,
          provider: saved.provider,
          baseUrl: saved.baseUrl,
          model: saved.model,
          apiKey: "",
        });
      },
    }
  );

  const deleteVoice = useSWRMutation(
    keys.voices,
    (_key, { arg: id }: { arg: string }) => api.deleteVoice(id),
    { ...mutationOptions, populateCache: (res) => res.voices }
  );

  return (
    <Modal
      title="Speech Runtime & Dialogue Mapper Settings"
      description="Local NVIDIA NeMo-Speech.cpp (Nemotron 3 Diarization + Parakeet / Nemotron 3.5) and Conklin IBIS model config."
      panelClassName="max-w-2xl max-h-[88vh] flex flex-col"
      onClose={onClose}
    >

      <div className="flex-1 overflow-y-auto p-5 space-y-6 text-xs">
        {error && (
          <ErrorBanner>{error}</ErrorBanner>
        )}

        {/* Local Speech Runtime */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 font-semibold text-stone-800 text-sm">
              <Cpu className="w-4 h-4 text-emerald-600" />
              Local NVIDIA Speech Engine (NeMo-Speech.cpp)
            </div>
            <button
              type="button"
              onClick={refreshAll}
              className="cursor-pointer inline-flex items-center gap-1 text-[11px] text-stone-500 hover:text-stone-900"
            >
              <RefreshCw className="w-3 h-3" /> Refresh
            </button>
          </div>

          {!speechStatus && !speechStatusQuery.error && (
            <Skeleton className="w-full h-24 rounded-xl" />
          )}
          {speechStatus && (
            <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-3">
                  <StatusBadge
                    ok={speechStatus.installed}
                    label={
                      speechStatus.installed
                        ? `${speechStatus.version}`
                        : "nemo-speech not found"
                    }
                  />
                  <StatusBadge
                    ok={speechStatus.ffmpegInstalled}
                    label={speechStatus.ffmpegInstalled ? "ffmpeg ready" : "ffmpeg missing"}
                  />
                  <StatusBadge
                    ok={speechStatus.serverRunning}
                    label={
                      speechStatus.serverRunning
                        ? "Live server warm"
                        : "Live server idle"
                    }
                  />
                </div>

                {!speechStatus.serverRunning && speechStatus.installed && (
                  <button
                    type="button"
                    disabled={warmServer.isMutating}
                    onClick={() => {
                      setActionError(null);
                      void warmServer.trigger();
                    }}
                    className="cursor-pointer disabled:cursor-not-allowed inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-stone-900 text-white font-semibold hover:bg-stone-800 disabled:opacity-50"
                  >
                    <Play className="w-3 h-3 fill-current" />
                    {warmServer.isMutating ? "Starting…" : "Pre-warm Live Server"}
                  </button>
                )}
              </div>

              {/* Model Selectors */}
              <div className="grid sm:grid-cols-3 gap-2.5 pt-1">
                <div>
                  <FieldLabel>
                    Diarization Model
                  </FieldLabel>
                  <Select
                    value={session.speechConfig.diarizationModel}
                    onChange={(e) =>
                      void onUpdateSpeechConfig({
                        diarizationModel: e.target.value,
                      })
                    }
                  >
                    <option value="nemotron-3-diarization">
                      Nemotron 3 Diarization (8 spk, overlap)
                    </option>
                    <option value="sortformer">
                      Sortformer v2 (4 spk)
                    </option>
                  </Select>
                </div>

                <div>
                  <FieldLabel>
                    File Transcription (Offline)
                  </FieldLabel>
                  <Select
                    value={session.speechConfig.offlineAsrModel}
                    onChange={(e) =>
                      void onUpdateSpeechConfig({
                        offlineAsrModel: e.target.value,
                      })
                    }
                  >
                    <option value="parakeet-tdt">
                      Parakeet TDT 0.6B v3 (Recommended)
                    </option>
                    <option value="nemotron-3.5">
                      Nemotron 3.5 ASR 0.6B
                    </option>
                    <option value="parakeet-ctc">
                      Parakeet CTC 1.1B
                    </option>
                  </Select>
                </div>

                <div>
                  <FieldLabel>
                    Live Mic ASR (Streaming)
                  </FieldLabel>
                  <Select
                    value={session.speechConfig.streamingAsrModel}
                    onChange={(e) =>
                      void onUpdateSpeechConfig({
                        streamingAsrModel: e.target.value,
                      })
                    }
                  >
                    <option value="nemotron-3.5">
                      Nemotron 3.5 Streaming 0.6B
                    </option>
                    <option value="nemotron-en">
                      Nemotron Speech EN Streaming 0.6B
                    </option>
                  </Select>
                </div>
              </div>

              {/* Cached Model Inventory */}
              <div className="pt-1">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-stone-400 mb-1.5">
                  Local Model Cache
                </div>
                <div className="grid sm:grid-cols-2 gap-1.5">
                  {speechStatus.cachedModels.map((m) => (
                    <div
                      key={m.name}
                      className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-white border border-stone-200/80"
                    >
                      <div className="min-w-0">
                        <div className="font-mono-code font-medium text-stone-800 truncate">
                          {m.name}
                        </div>
                        <div className="text-[10px] text-stone-400 truncate">
                          {m.repo}
                        </div>
                      </div>
                      <span
                        className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full shrink-0 ${
                          m.cached
                            ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                            : "bg-stone-100 text-stone-500"
                        }`}
                      >
                        {m.cached ? "cached" : "auto-pull"}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </section>

        {/* Conklin Dialogue Mapper Model Settings */}
        <section className="space-y-3">
          <div className="flex items-center gap-2 font-semibold text-stone-800 text-sm">
            <Sparkles className="w-4 h-4 text-blue-600" />
            Conklin Dialogue Mapper Engine
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void form.handleSubmit();
            }}
            noValidate
            className="p-3.5 rounded-xl bg-stone-50 border border-stone-200 space-y-3"
          >
            <form.Field name="mode">
              {(field) => (
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      ["llm", "LLM Model", "Uses OpenAI / xAI / Anthropic / Ollama"],
                      ["heuristic", "Local Offline", "Zero-key deterministic IBIS parser"],
                      ["agent-only", "Agent-Only", "External agent drives map via API"],
                    ] as const
                  ).map(([id, label, desc]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => field.handleChange(id)}
                      className={`cursor-pointer p-2.5 rounded-xl border text-left transition ${
                        field.state.value === id
                          ? "bg-white border-blue-500 ring-2 ring-blue-500/15"
                          : "bg-white/60 border-stone-200 hover:bg-white"
                      }`}
                    >
                      <div className="font-semibold text-stone-900">{label}</div>
                      <div className="text-[10px] text-stone-500 mt-0.5 leading-snug">
                        {desc}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </form.Field>

            <form.Subscribe
              selector={(state) => ({
                mode: state.values.mode,
                provider: state.values.provider,
                baseUrl: state.values.baseUrl,
              })}
            >
              {({ mode, provider, baseUrl }) => {
                if (mode !== "llm") return null;
                const activePresetId = detectMapperPreset(provider, baseUrl);
                const activePreset =
                  MAPPER_PRESETS.find((p) => p.id === activePresetId) ??
                  MAPPER_PRESETS[MAPPER_PRESETS.length - 1];
                const isCli = provider === "claude-cli" || provider === "codex-cli";
                const isLocalEndpoint = !isCli && isLocalHttpUrl(baseUrl);

                const applyPreset = (presetId: MapperPresetId) => {
                  const preset = MAPPER_PRESETS.find((p) => p.id === presetId);
                  if (!preset) return;
                  form.setFieldValue("provider", preset.provider);
                  form.setFieldValue("baseUrl", preset.baseUrl);
                  form.setFieldValue("model", preset.defaultModel);
                };

                return (
                  <div className="grid sm:grid-cols-2 gap-2.5 pt-1">
                    <div>
                      <FieldLabel htmlFor={`${idPrefix}-preset`}>
                        Provider / Preset
                      </FieldLabel>
                      <Select
                        id={`${idPrefix}-preset`}
                        value={activePresetId}
                        onChange={(e) => applyPreset(e.target.value as MapperPresetId)}
                      >
                        {MAPPER_PRESETS.map((preset) => {
                          const cliSuffix =
                            preset.id === "claude-cli" && mapperConfig
                              ? mapperConfig.claudeCliAvailable
                                ? " ✓"
                                : " — not found"
                              : preset.id === "codex-cli" && mapperConfig
                                ? mapperConfig.codexCliAvailable
                                  ? " ✓"
                                  : " — not found"
                                : "";
                          return (
                            <option key={preset.id} value={preset.id}>
                              {preset.label}
                              {cliSuffix}
                            </option>
                          );
                        })}
                      </Select>
                    </div>

                    <form.Field name="model">
                      {(field) => (
                        <MapperModelField
                          inputId={`${idPrefix}-model`}
                          value={field.state.value}
                          errors={field.state.meta.errors}
                          placeholder={activePreset.modelPlaceholder}
                          localBaseUrl={isLocalEndpoint ? baseUrl.trim() : null}
                          onChange={(next) => field.handleChange(next)}
                          onBlur={field.handleBlur}
                        />
                      )}
                    </form.Field>

                    {!isCli && (
                      <>
                        <form.Field name="baseUrl">
                          {(field) => (
                            <div>
                              <FieldLabel htmlFor={`${idPrefix}-baseUrl`}>
                                Base URL
                              </FieldLabel>
                              <TextInput
                                {...fieldInputProps(`${idPrefix}-baseUrl`, field.state.meta.errors)}
                                value={field.state.value}
                                onChange={(e) => field.handleChange(e.target.value)}
                                onBlur={field.handleBlur}
                                placeholder="https://api.openai.com/v1"
                              />
                              <FieldError
                                inputId={`${idPrefix}-baseUrl`}
                                errors={field.state.meta.errors}
                              />
                            </div>
                          )}
                        </form.Field>

                        <form.Field name="apiKey">
                          {(field) => (
                            <div>
                              <FieldLabel htmlFor={`${idPrefix}-apiKey`}>
                                Runtime API Key (memory only, never saved to disk)
                              </FieldLabel>
                              <PasswordInput
                                id={`${idPrefix}-apiKey`}
                                value={field.state.value}
                                onChange={(e) => field.handleChange(e.target.value)}
                                onBlur={field.handleBlur}
                                showLabel="Show API key"
                                hideLabel="Hide API key"
                                placeholder={
                                  isLocalEndpoint
                                    ? "Not required for local Ollama / LM Studio"
                                    : mapperConfig?.hasApiKey
                                      ? "•••••••• (configured via env / runtime)"
                                      : "Optional if set via env vars"
                                }
                              />
                            </div>
                          )}
                        </form.Field>
                      </>
                    )}
                  </div>
                );
              }}
            </form.Subscribe>

            <div className="flex items-center justify-between pt-1">
              <span className="text-[11px] text-stone-500">
                Claude Code CLI &amp; Codex CLI use your existing subscriptions ($0 API cost).
              </span>
              <form.Subscribe selector={(state) => state.isSubmitting}>
                {(isSubmitting) => (
                  <button
                    type="submit"
                    // Saving before the stored config loads would overwrite it with the form defaults
                    disabled={!mapperConfig || isSubmitting}
                    className="cursor-pointer disabled:cursor-not-allowed px-3.5 py-1.5 rounded-lg bg-blue-700 text-white font-semibold hover:bg-blue-800 disabled:opacity-50"
                  >
                    {isSubmitting ? "Saving…" : "Save Mapper Config"}
                  </button>
                )}
              </form.Subscribe>
            </div>
          </form>
        </section>

        {/* Enrolled Speaker Voicebank (Nemotron 3 Diarization AOSC Seeds) */}
        <section className="space-y-2.5">
          <div className="flex items-center gap-2 font-semibold text-stone-800 text-sm">
            <Fingerprint className="w-4 h-4 text-indigo-600" />
            Enrolled Speaker Voices ({voices ? voices.length : <Skeleton className="w-3 h-3" />})
          </div>
          <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200 space-y-2">
            <p className="text-[11px] text-stone-500 leading-relaxed">
              Whenever you reassign a transcript turn to a named person (or rename a speaker), Dialogger saves a clean voice seed here and prepends it to <strong>Nemotron 3 Diarization</strong> so future windows and future recordings lock onto that speaker automatically.
            </p>
            {!voices ? (
              voicesQuery.error ? null : <Skeleton className="w-full h-8" />
            ) : voices.length === 0 ? (
              <p className="text-[11px] text-stone-400 italic">
                No voices enrolled yet — click any speaker pill in a transcript to assign a name and enroll their voice.
              </p>
            ) : (
              <div className="grid sm:grid-cols-2 gap-1.5 pt-1">
                {voices.map((v) => (
                  <div
                    key={v.id}
                    className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-white border border-stone-200/80"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-stone-800 truncate">
                        {v.name}
                      </div>
                      <div className="text-[10px] font-mono-code text-stone-400">
                        {v.durationSec.toFixed(1)}s seed · {v.sampleCount} sample{v.sampleCount === 1 ? "" : "s"}
                      </div>
                    </div>
                    <Tooltip content="Remove enrolled voice" label>
                      <button
                        type="button"
                        disabled={deleteVoice.isMutating}
                        onClick={() => void deleteVoice.trigger(v.id)}
                        className="cursor-pointer disabled:cursor-not-allowed p-1 rounded-md text-stone-400 hover:text-rose-600 hover:bg-rose-50"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </Tooltip>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>
    </Modal>
  );
}

function MapperModelField({
  inputId,
  value,
  errors,
  placeholder,
  localBaseUrl,
  onChange,
  onBlur,
}: {
  inputId: string;
  value: string;
  errors: unknown[];
  placeholder: string;
  localBaseUrl: string | null;
  onChange: (next: string) => void;
  onBlur: () => void;
}) {
  const [manualInput, setManualInput] = useState(false);
  const localModelsQuery = useLocalMapperModels(localBaseUrl);
  const discovered = localModelsQuery.data;
  const models = discovered?.models ?? [];
  const showDropdown = Boolean(localBaseUrl && !manualInput && models.length > 0);
  const trimmedValue = value.trim();
  const valueMissingFromList = Boolean(trimmedValue && !models.includes(trimmedValue));

  return (
    <div>
      <div className="flex items-center justify-between gap-2 mb-1">
        <FieldLabel htmlFor={inputId} className="!mb-0">
          Model
        </FieldLabel>
        {localBaseUrl && (
          <div className="flex items-center gap-1.5 text-[10px]">
            {localModelsQuery.isLoading || localModelsQuery.isValidating ? (
              <span className="text-stone-400">Checking local…</span>
            ) : discovered?.reachable ? (
              models.length > 0 ? (
                <>
                  <span className="text-emerald-700 font-medium">
                    {models.length} local
                  </span>
                  <button
                    type="button"
                    onClick={() => setManualInput((v) => !v)}
                    className="cursor-pointer text-blue-700 hover:underline"
                  >
                    {manualInput ? "List" : "Custom"}
                  </button>
                </>
              ) : (
                <span className="text-amber-700">No models loaded</span>
              )
            ) : (
              <span className="text-stone-400">Server not detected</span>
            )}
            <Tooltip content="Re-check installed local models" label>
              <button
                type="button"
                onClick={() => void localModelsQuery.mutate()}
                className="cursor-pointer text-stone-400 hover:text-stone-800 p-0.5 rounded"
              >
                <RefreshCw
                  className={`w-3 h-3 ${localModelsQuery.isValidating ? "animate-spin" : ""}`}
                />
              </button>
            </Tooltip>
          </div>
        )}
      </div>

      {showDropdown ? (
        <Select
          {...fieldInputProps(inputId, errors)}
          className="font-mono-code"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
        >
          {!trimmedValue && <option value="">Select a local model…</option>}
          {valueMissingFromList && (
            <option value={value}>{value} (not currently loaded)</option>
          )}
          {models.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </Select>
      ) : (
        <TextInput
          {...fieldInputProps(inputId, errors)}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          placeholder={placeholder}
        />
      )}
      <FieldError inputId={inputId} errors={errors} />
    </div>
  );
}

function StatusBadge({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1 text-[11px] font-medium ${
        ok ? "text-emerald-700" : "text-stone-500"
      }`}
    >
      {ok ? (
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
      ) : (
        <XCircle className="w-3.5 h-3.5 text-stone-400" />
      )}
      {label}
    </span>
  );
}
