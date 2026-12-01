import { useState } from "react";
import Check from "lucide-react/icons/check";
import Plus from "lucide-react/icons/plus";
import type { Speaker } from "@shared/schemas/models";
import { Tooltip } from "@/components/ui/Tooltip";

interface SpeakerMenuProps {
  speakers: Speaker[];
  /** The turn's current speaker (checked in the list). */
  speakerId: string;
  onAssign: (patch: { speakerId?: string; speakerName?: string }) => void;
  /** Closes the enclosing menu */
  onClose: () => void;
}

/**
 * The contents of the menu for reassigning a transcript turn to another speaker, or a new one,
 * shown inside TranscriptPanel's <Menu>. It only shows once opened, so it loads separately
 * from the main bundle (see TranscriptPanel).
 */
export function SpeakerMenu({ speakers, speakerId, onAssign, onClose }: SpeakerMenuProps) {
  const [newSpeakerDraft, setNewSpeakerDraft] = useState("");

  return (
    // The menu sits inside the turn card, so stop clicks from also selecting the turn
    <div onClick={(e) => e.stopPropagation()}>
      <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-stone-400">
        Assign speaker
      </div>
      <div className="max-h-44 overflow-y-auto">
        {speakers.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => {
              onAssign({ speakerId: s.id });
              onClose();
            }}
            className={`cursor-pointer w-full flex items-center justify-between px-2.5 py-1.5 text-xs hover:bg-stone-50 text-left ${
              s.id === speakerId
                ? "bg-blue-50/70 font-semibold text-blue-900"
                : "text-stone-700"
            }`}
          >
            <span className="inline-flex items-center gap-2 min-w-0">
              <span
                className="w-2.5 h-2.5 rounded-full shrink-0"
                style={{ backgroundColor: s.color }}
              />
              <span className="truncate">{s.name}</span>
            </span>
            {s.id === speakerId && (
              <Check className="w-3.5 h-3.5 text-blue-600 shrink-0" />
            )}
          </button>
        ))}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const name = newSpeakerDraft.trim();
          if (!name) return;
          onAssign({ speakerName: name });
          setNewSpeakerDraft("");
          onClose();
        }}
        className="mt-1 pt-1.5 px-2 border-t border-stone-100 flex items-center gap-1"
      >
        <input
          value={newSpeakerDraft}
          onChange={(e) =>
            setNewSpeakerDraft(e.target.value)
          }
          placeholder="New speaker name…"
          className="flex-1 text-xs bg-stone-50 border border-stone-200 rounded-lg px-2 py-1 outline-none focus:bg-white focus:border-blue-400"
        />
        <Tooltip content="Create and assign new speaker" label>
          <button
            type="submit"
            disabled={!newSpeakerDraft.trim()}
            className="cursor-pointer disabled:cursor-not-allowed p-1 rounded-lg bg-stone-900 text-white hover:bg-stone-800 disabled:opacity-40"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </Tooltip>
      </form>
    </div>
  );
}
