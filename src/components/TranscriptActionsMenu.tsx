import type { ReactNode } from "react";
import FileAudio from "lucide-react/icons/file-audio";
import Network from "lucide-react/icons/network";
import RefreshCw from "lucide-react/icons/refresh-cw";
import WandSparkles from "lucide-react/icons/wand-sparkles";
import type { DialogueSession } from "@shared/schemas/models";

interface TranscriptActionRowProps {
  icon: ReactNode;
  label: string;
  description: string;
  disabled?: boolean;
  onClick: () => void;
}

function TranscriptActionRow({
  icon,
  label,
  description,
  disabled,
  onClick,
}: TranscriptActionRowProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="cursor-pointer w-full text-left flex items-start gap-2 px-1.5 py-1.5 rounded-lg transition hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
    >
      <span className="mt-0.5 shrink-0 text-stone-500">{icon}</span>
      <span className="min-w-0">
        <span className="block text-xs font-medium text-stone-800">{label}</span>
        <span className="block text-[10px] leading-snug text-stone-500">
          {description}
        </span>
      </span>
    </button>
  );
}

interface TranscriptActionsMenuProps {
  session: DialogueSession;
  llmEnabled: boolean;
  isTranscribing: boolean;
  fixingTranscript: boolean;
  mapperBusy: boolean;
  onToggleAutoMap: (enabled: boolean) => void;
  onReDiarize: () => void;
  onReTranscribe: () => void;
  onFixTranscript: () => void;
  onRemap: () => void;
}

/**
 * The Diarized Transcript header's actions popover. It only shows once opened, so it
 * loads separately from the main bundle (see TranscriptPanel).
 */
export function TranscriptActionsMenu({
  session,
  llmEnabled,
  isTranscribing,
  fixingTranscript,
  mapperBusy,
  onToggleAutoMap,
  onReDiarize,
  onReTranscribe,
  onFixTranscript,
  onRemap,
}: TranscriptActionsMenuProps) {
  const busy = isTranscribing || fixingTranscript || mapperBusy;
  const hasAudio = Boolean(session.audio);
  const hasTurns = session.turns.length > 0;

  return (
    <div className="p-2">
      <div className="px-1.5 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-stone-400">
        Transcript actions
      </div>

      <label className="flex items-start gap-2 px-1.5 py-1.5 rounded-lg cursor-pointer select-none hover:bg-stone-50">
        <input
          type="checkbox"
          checked={session.autoMap}
          onChange={(e) => onToggleAutoMap(e.target.checked)}
          className="mt-0.5 rounded border-stone-300 text-blue-600 focus:ring-blue-500"
        />
        <span className="min-w-0">
          <span className="block text-xs font-medium text-stone-800">
            Auto-map new turns
          </span>
          <span className="block text-[10px] leading-snug text-stone-500">
            Map each new turn onto the dialogue map as it arrives.
          </span>
        </span>
      </label>

      <div className="my-1 border-t border-stone-100" />

      <TranscriptActionRow
        icon={<RefreshCw className="w-3.5 h-3.5" />}
        label="Re-diarize"
        description="Refresh speaker labels from the saved audio. Keeps the transcript text."
        disabled={busy || !hasAudio || !hasTurns}
        onClick={onReDiarize}
      />
      <TranscriptActionRow
        icon={<FileAudio className="w-3.5 h-3.5" />}
        label="Re-transcribe"
        description="Run speech-to-text and diarization again from 0:00."
        disabled={busy || !hasAudio}
        onClick={onReTranscribe}
      />
      <TranscriptActionRow
        icon={<WandSparkles className="w-3.5 h-3.5" />}
        label="Fix transcription"
        description={
          llmEnabled
            ? "Merge split turns and repair speaker labels with the LLM."
            : "Merge consecutive turns from the same speaker."
        }
        disabled={busy || session.turns.length < 2}
        onClick={onFixTranscript}
      />
      <TranscriptActionRow
        icon={<Network className="w-3.5 h-3.5" />}
        label="Re-map"
        description="Clear the map and rebuild it from every turn."
        disabled={busy || !hasTurns}
        onClick={onRemap}
      />
    </div>
  );
}
