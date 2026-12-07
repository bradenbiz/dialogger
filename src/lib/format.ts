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
