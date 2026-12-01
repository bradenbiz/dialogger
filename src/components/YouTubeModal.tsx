import { useId, useState } from "react";
import { useForm } from "@tanstack/react-form";
import * as z from "zod/mini";
import Clock from "lucide-react/icons/clock";
import Loader2 from "lucide-react/icons/loader-circle";
import Sparkles from "lucide-react/icons/sparkles";
import { YoutubeIcon as Youtube } from "@/components/YoutubeIcon";
import type { DialogueSession } from "@shared/schemas/models";
import { isValidYouTubeUrl } from "@shared/youtube-url";
import { api, type YouTubeMetadata } from "@/lib/api";
import { formatTime } from "@/lib/format";
import { ErrorBanner, FieldLabel, TextInput } from "@/components/ui/Field";
import { FieldError, fieldInputProps } from "@/components/ui/FieldError";
import { Modal } from "@/components/ui/Modal";

interface YouTubeModalProps {
  session: DialogueSession;
  onClose: () => void;
  onStartImport: (params: {
    url: string;
    startSec?: number;
    durationSec?: number;
    asrModel?: string;
    createNewSession?: boolean;
  }) => Promise<void>;
}

const ClipPresetSchema = z.enum(["2m", "5m", "full", "custom"]);

// Empty number inputs come through as NaN; a real number that fails is a fraction
const wholeSeconds = z.int({
  error: (issue) =>
    typeof issue.input === "number" && !Number.isNaN(issue.input)
      ? "Whole seconds only"
      : "Enter a number of seconds",
});

// zod/mini keeps form validation out of the main Zod bundle in the browser
const ImportFormSchema = z
  .object({
    url: z.string().check(
      z.trim(),
      z.minLength(1, "Paste a YouTube link"),
      z.refine(isValidYouTubeUrl, "Use a public youtube.com or youtu.be video link")
    ),
    clipPreset: ClipPresetSchema,
    startSec: wholeSeconds.check(z.gte(0, "Can't be negative")),
    customDurationSec: z.number(),
    asrModel: z.string().check(z.minLength(1)),
    createNewSession: z.boolean(),
  })
  .check(
    z.superRefine((v, ctx) => {
      if (v.clipPreset !== "custom") return;
      if (Number.isNaN(v.customDurationSec)) {
        ctx.addIssue({
          code: "custom",
          path: ["customDurationSec"],
          message: "Enter a number of seconds",
        });
      } else if (!Number.isInteger(v.customDurationSec)) {
        ctx.addIssue({
          code: "custom",
          path: ["customDurationSec"],
          message: "Whole seconds only",
        });
      } else if (v.customDurationSec < 15) {
        ctx.addIssue({
          code: "custom",
          path: ["customDurationSec"],
          message: "At least 15 seconds",
        });
      } else if (v.customDurationSec > 7200) {
        ctx.addIssue({
          code: "custom",
          path: ["customDurationSec"],
          message: "At most 2 hours (7200 seconds)",
        });
      }
    })
  );

type ImportFormValues = z.infer<typeof ImportFormSchema>;

const CLIP_SECONDS: Record<z.infer<typeof ClipPresetSchema>, number | undefined> = {
  "2m": 120,
  "5m": 300,
  full: undefined,
  custom: undefined,
};

function parseStartTimeFromUrl(url: string): number {
  try {
    const parsed = new URL(url.trim());
    const t = parsed.searchParams.get("t") || parsed.searchParams.get("start");
    if (!t) return 0;
    if (/^\d+$/.test(t)) return Number(t);
    let sec = 0;
    const h = t.match(/(\d+)h/i);
    const m = t.match(/(\d+)m/i);
    const s = t.match(/(\d+)s/i);
    if (h) sec += Number(h[1]) * 3600;
    if (m) sec += Number(m[1]) * 60;
    if (s) sec += Number(s[1]);
    return sec;
  } catch {
    return 0;
  }
}

export function YouTubeModal({
  session,
  onClose,
  onStartImport,
}: YouTubeModalProps) {
  const [inspecting, setInspecting] = useState(false);
  const [meta, setMeta] = useState<YouTubeMetadata | null>(null);
  const [error, setError] = useState<string | null>(null);
  const idPrefix = useId();
  const hasExistingContent =
    session.turns.length > 0 || session.nodes.length > 0 || Boolean(session.audio);

  const form = useForm({
    defaultValues: {
      url: "",
      clipPreset: "2m",
      startSec: 0,
      customDurationSec: 180,
      asrModel: session.speechConfig.streamingAsrModel || "nemotron-3.5",
      createNewSession: hasExistingContent,
    } as ImportFormValues,
    validators: { onSubmit: ImportFormSchema },
    onSubmit: async ({ value }) => {
      setError(null);
      const durationSec =
        value.clipPreset === "custom"
          ? value.customDurationSec
          : CLIP_SECONDS[value.clipPreset];
      try {
        // Close modal right away so user watches live progress + audio + map appear in real time
        const promise = onStartImport({
          url: value.url.trim(),
          startSec: value.startSec > 0 ? value.startSec : undefined,
          durationSec,
          asrModel: value.asrModel,
          createNewSession: value.createNewSession,
        });
        onClose();
        await promise;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const handleInspect = async () => {
    const url = form.getFieldValue("url").trim();
    if (!url) return;
    setInspecting(true);
    setError(null);
    try {
      const { metadata } = await api.inspectYouTube(url);
      setMeta(metadata);
      // If video is already short (<= 5 min), default to Full video!
      if (metadata.durationSec > 0 && metadata.durationSec <= 300) {
        form.setFieldValue("clipPreset", "full");
      }
    } catch (err) {
      setMeta(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInspecting(false);
    }
  };

  return (
    <Modal
      title="Import YouTube Conversation"
      description="Downloads audio locally, diarizes up to 8 speakers, and maps live with synced playback."
      icon={<Youtube className="w-4 h-4" />}
      iconClassName="bg-rose-50 border-rose-200 text-rose-600"
      panelClassName="max-w-lg"
      onClose={onClose}
    >

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void form.handleSubmit();
        }}
        noValidate
        className="p-5 space-y-4 text-xs"
      >
        {error && (
          <ErrorBanner>{error}</ErrorBanner>
        )}

        {/* URL Input */}
        <div>
          <FieldLabel variant="section" htmlFor={`${idPrefix}-url`}>
            YouTube URL
          </FieldLabel>
          <form.Field
            name="url"
            listeners={{
              // Pick up a ?t= timestamp from pasted links and forget stale metadata
              onChange: ({ value }) => {
                const t = parseStartTimeFromUrl(value);
                if (t > 0) form.setFieldValue("startSec", t);
                setMeta(null);
              },
            }}
          >
            {(field) => (
              <>
                <div className="flex gap-2">
                  <input
                    {...fieldInputProps(`${idPrefix}-url`, field.state.meta.errors)}
                    data-autofocus
                    type="url"
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    onBlur={field.handleBlur}
                    onPaste={(e) => {
                      const pasted = e.clipboardData.getData("text");
                      if (pasted && /youtu\.?be/i.test(pasted)) {
                        setTimeout(() => void handleInspect(), 100);
                      }
                    }}
                    placeholder="https://www.youtube.com/watch?v=..."
                    className="flex-1 bg-stone-50 border border-stone-200 rounded-xl px-3 py-2 text-sm text-stone-900 outline-none focus:bg-white focus:border-blue-500"
                  />
                  <button
                    type="button"
                    disabled={!field.state.value.trim() || inspecting}
                    onClick={() => void handleInspect()}
                    className="cursor-pointer disabled:cursor-not-allowed px-3 py-2 rounded-xl bg-stone-100 border border-stone-200 text-stone-700 font-semibold hover:bg-stone-200/70 disabled:opacity-40"
                  >
                    {inspecting ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      "Check"
                    )}
                  </button>
                </div>
                <FieldError inputId={`${idPrefix}-url`} errors={field.state.meta.errors} />
              </>
            )}
          </form.Field>
        </div>

        {/* Inspected Metadata Card */}
        {meta && (
          <div className="p-3 rounded-xl bg-stone-50 border border-stone-200/90 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="font-semibold text-stone-900 truncate text-sm">
                {meta.title}
              </div>
              <div className="text-[11px] text-stone-500 truncate">
                {meta.channel || "YouTube"}
              </div>
            </div>
            {meta.durationSec > 0 && (
              <span className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white border border-stone-200 font-mono-code text-[11px] text-stone-600 shrink-0">
                <Clock className="w-3 h-3" />
                {formatTime(meta.durationSec)}
              </span>
            )}
          </div>
        )}

        {/* Clip Length Selector */}
        <div>
          <FieldLabel variant="section">
            Segment to Transcribe &amp; Diarize
          </FieldLabel>
          <form.Field name="clipPreset">
            {(field) => (
              <div className="grid grid-cols-4 gap-1.5">
                {(
                  [
                    ["2m", "2 min clip"],
                    ["5m", "5 min clip"],
                    ["full", "Full video"],
                    ["custom", "Custom"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => field.handleChange(id)}
                    className={`cursor-pointer py-2 px-2 rounded-xl border font-semibold transition ${
                      field.state.value === id
                        ? "bg-stone-900 text-white border-stone-900"
                        : "bg-white border-stone-200 text-stone-700 hover:bg-stone-50"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </form.Field>
          <p className="mt-1.5 text-[11px] text-stone-500">
            Tip: A 2-minute clip from a podcast/panel transcribes &amp; diarizes in ~20s on CPU and gives you synced audio playback immediately.
          </p>

          <form.Subscribe
            selector={(state) => ({
              clipPreset: state.values.clipPreset,
              startSec: state.values.startSec,
            })}
          >
            {({ clipPreset, startSec }) =>
              (clipPreset === "custom" || startSec > 0 || Number.isNaN(startSec)) && (
                <div className="mt-2.5 grid grid-cols-2 gap-2.5">
                  <form.Field name="startSec">
                    {(field) => (
                      <div>
                        <FieldLabel variant="compact" htmlFor={`${idPrefix}-startSec`}>
                          Start offset (seconds)
                        </FieldLabel>
                        <TextInput
                          {...fieldInputProps(`${idPrefix}-startSec`, field.state.meta.errors)}
                          type="number"
                          min={0}
                          value={Number.isNaN(field.state.value) ? "" : field.state.value}
                          onChange={(e) => field.handleChange(e.target.valueAsNumber)}
                          onBlur={field.handleBlur}
                        />
                        <FieldError
                          inputId={`${idPrefix}-startSec`}
                          errors={field.state.meta.errors}
                        />
                      </div>
                    )}
                  </form.Field>
                  {clipPreset === "custom" && (
                    <form.Field name="customDurationSec">
                      {(field) => (
                        <div>
                          <FieldLabel variant="compact" htmlFor={`${idPrefix}-customDurationSec`}>
                            Clip length (seconds)
                          </FieldLabel>
                          <TextInput
                            {...fieldInputProps(
                              `${idPrefix}-customDurationSec`,
                              field.state.meta.errors
                            )}
                            type="number"
                            min={15}
                            max={7200}
                            value={Number.isNaN(field.state.value) ? "" : field.state.value}
                            onChange={(e) => field.handleChange(e.target.valueAsNumber)}
                            onBlur={field.handleBlur}
                          />
                          <FieldError
                            inputId={`${idPrefix}-customDurationSec`}
                            errors={field.state.meta.errors}
                          />
                        </div>
                      )}
                    </form.Field>
                  )}
                </div>
              )
            }
          </form.Subscribe>
        </div>

        {/* Model Selection */}
        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <FieldLabel variant="compact">
              Local ASR Model
            </FieldLabel>
            <form.Field name="asrModel">
              {(field) => (
                <select
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                  className="w-full bg-white border border-stone-200 rounded-lg px-2.5 py-1.5 font-medium text-stone-800"
                >
                  <option value="nemotron-3.5">
                    Nemotron 3.5 Streaming (Live map)
                  </option>
                  <option value="parakeet-tdt">
                    Parakeet TDT 0.6B v3 (Offline batch)
                  </option>
                </select>
              )}
            </form.Field>
          </div>
          <div>
            <FieldLabel variant="compact">
              Local Diarization
            </FieldLabel>
            <div className="w-full bg-stone-50 border border-stone-200 rounded-lg px-2.5 py-1.5 font-medium text-stone-600 truncate">
              Nemotron 3 Diarization (8 spk)
            </div>
          </div>
        </div>

        {hasExistingContent && (
          <form.Field name="createNewSession">
            {(field) => (
              <label className="flex items-center gap-2 text-xs text-stone-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={field.state.value}
                  onChange={(e) => field.handleChange(e.target.checked)}
                  className="rounded border-stone-300 text-blue-600"
                />
                Open in a new session (keeps your current map separate)
              </label>
            )}
          </form.Field>
        )}

        <div className="pt-2 flex items-center justify-end gap-2 border-t border-stone-100">
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer px-3.5 py-2 rounded-xl border border-stone-200 text-stone-600 font-medium hover:bg-stone-50"
          >
            Cancel
          </button>
          <form.Subscribe
            selector={(state) => ({
              hasUrl: state.values.url.trim().length > 0,
              isSubmitting: state.isSubmitting,
            })}
          >
            {({ hasUrl, isSubmitting }) => (
              <button
                type="submit"
                disabled={!hasUrl || isSubmitting}
                className="cursor-pointer disabled:cursor-not-allowed inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-stone-900 text-white font-semibold hover:bg-stone-800 disabled:opacity-40"
              >
                <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                Transcribe, Diarize &amp; Map
              </button>
            )}
          </form.Subscribe>
        </div>
      </form>
    </Modal>
  );
}
