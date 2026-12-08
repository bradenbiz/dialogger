/**
 * Cache key for the saved-audio URL. A missing revision (sessions saved before this field)
 * falls back to the filename, which does not change when the map or title is edited.
 */
export function audioCacheKey(audio: { revision?: string; filename: string }): string {
  return audio.revision || audio.filename;
}

/** m:ss, clamped at 0. */
export function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

/** A meeting start time in the viewer's locale, e.g. "Dec 7, 2026, 2:00 PM". */
export function formatMeetingDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** When a turn was said, if the meeting's start time is known. */
export function turnSpokenAt(meetingStartedAt: string | undefined, startSec: number): Date | undefined {
  if (!meetingStartedAt) return undefined;
  const start = new Date(meetingStartedAt).getTime();
  if (Number.isNaN(start)) return undefined;
  return new Date(start + Math.max(0, startSec) * 1000);
}

/** Named speakers plus listed attendees, without case-insensitive duplicates or "Speaker N" placeholders. */
export function meetingAttendees(session: {
  speakers: { name: string }[];
  attendees?: string[];
}): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of [...session.speakers.map((s) => s.name), ...(session.attendees ?? [])]) {
    const trimmed = name.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || /^speaker\s+\d+$/i.test(trimmed) || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** ISO date-time to the value a `datetime-local` input expects, in local time. */
export function toDateTimeLocalValue(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}
