import { useState } from "react";
import CalendarClock from "lucide-react/icons/calendar-clock";
import Mic from "lucide-react/icons/mic";
import Users from "lucide-react/icons/users";
import X from "lucide-react/icons/x";
import type { DialogueSession } from "@shared/schemas/models";
import { Tooltip } from "@/components/ui/Tooltip";
import { Skeleton } from "@/components/Skeleton";
import { meetingAttendees, toDateTimeLocalValue } from "@/lib/format";

interface MeetingDetailsBarProps {
  /** Undefined while the session loads. */
  session?: Pick<DialogueSession, "meetingStartedAt" | "attendees" | "speakers">;
  /** `null` clears the date. */
  onChangeMeetingStartedAt: (iso: string | null) => void;
  onChangeAttendees: (attendees: string[]) => void;
}

/** When the meeting happened and who was in it, including people who never spoke. */
export function MeetingDetailsBar({
  session,
  onChangeMeetingStartedAt,
  onChangeAttendees,
}: MeetingDetailsBarProps) {
  const [draft, setDraft] = useState("");

  if (!session) {
    return (
      <div className="border-b border-stone-200/70 bg-white px-4 py-1.5 flex items-center gap-3">
        <Skeleton className="w-40 h-5" />
        <Skeleton className="w-56 h-5" />
      </div>
    );
  }

  const listed = session.attendees ?? [];
  const listedKeys = new Set(listed.map((n) => n.toLowerCase()));
  // Named speakers not also typed in by hand; they were present because they spoke
  const speakersOnly = meetingAttendees({ speakers: session.speakers }).filter(
    (name) => !listedKeys.has(name.toLowerCase())
  );

  const addAttendee = () => {
    const name = draft.trim();
    setDraft("");
    if (!name) return;
    const present = [...listed, ...speakersOnly].some(
      (n) => n.toLowerCase() === name.toLowerCase()
    );
    if (!present) onChangeAttendees([...listed, name]);
  };

  return (
    <div className="border-b border-stone-200/70 bg-white px-4 py-1.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-stone-600">
      <label className="inline-flex items-center gap-1.5">
        <CalendarClock className="w-3.5 h-3.5 text-stone-500" />
        <span className="font-semibold text-stone-700">Meeting</span>
        <input
          type="datetime-local"
          aria-label="When the meeting started"
          value={toDateTimeLocalValue(session.meetingStartedAt)}
          onChange={(e) => {
            const value = e.target.value;
            if (!value) return onChangeMeetingStartedAt(null);
            const date = new Date(value);
            if (!Number.isNaN(date.getTime())) onChangeMeetingStartedAt(date.toISOString());
          }}
          className="text-[11px] bg-stone-50 border border-stone-200 rounded-md px-1.5 py-0.5 text-stone-800 outline-none focus:border-blue-400"
        />
      </label>

      <div className="flex flex-wrap items-center gap-1 min-w-0">
        <Users className="w-3.5 h-3.5 text-stone-500 shrink-0" />
        <span className="font-semibold text-stone-700 mr-0.5">Attendees</span>
        {speakersOnly.map((name) => (
          <Tooltip key={`spk-${name}`} content="Spoke in this meeting">
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-stone-100 border border-stone-200 text-stone-700">
              <Mic className="w-2.5 h-2.5 text-stone-400" />
              {name}
            </span>
          </Tooltip>
        ))}
        {listed.map((name) => (
          <span
            key={`att-${name}`}
            className="inline-flex items-center gap-0.5 pl-1.5 pr-0.5 py-0.5 rounded-full bg-blue-50 border border-blue-200 text-blue-900"
          >
            {name}
            <button
              type="button"
              aria-label={`Remove ${name} from attendees`}
              onClick={() => onChangeAttendees(listed.filter((n) => n !== name))}
              className="cursor-pointer p-0.5 rounded-full text-blue-400 hover:text-rose-600 hover:bg-white"
            >
              <X className="w-2.5 h-2.5" />
            </button>
          </span>
        ))}
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addAttendee();
            }
            if (e.key === "Escape") setDraft("");
          }}
          onBlur={addAttendee}
          maxLength={80}
          aria-label="Add an attendee"
          placeholder="Add attendee…"
          className="w-28 text-[11px] bg-transparent border border-transparent hover:border-stone-200 focus:border-blue-400 focus:bg-white rounded-md px-1.5 py-0.5 outline-none placeholder:text-stone-400"
        />
      </div>
    </div>
  );
}
