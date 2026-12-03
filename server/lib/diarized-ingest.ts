import type { DiarizedTurnDraft } from "./speech";
import { isCurrentJob, mapAddedTurnsInChunks, runAutoMap } from "./jobs";
import { createDiarizationWindowContext, sessionStore, type DiarizationWindowContext } from "./store";
import { voiceBank } from "./voicebank";

function shift(n: number, offsetSec: number): number {
  return Number((n + offsetSec).toFixed(2));
}

/** Appends diarized turns and enrolls any named speaker once. One snapshot write for the batch. */
export function recordDiarizedTurns(
  sessionId: string,
  turns: DiarizedTurnDraft[],
  ctx: DiarizationWindowContext,
  offsetSec = 0
) {
  const added = sessionStore.appendTurns(
    sessionId,
    turns.map((t) => ({
      speakerChannel: t.speakerChannel,
      speakerName: t.speakerName,
      text: t.text,
      startSec: offsetSec ? shift(t.startSec, offsetSec) : t.startSec,
      endSec: offsetSec ? shift(t.endSec, offsetSec) : t.endSec,
      overlap: t.overlap,
      overlapWith: t.overlapWithChannels.map((c) => `speaker_${c}`),
      words: offsetSec
        ? t.words.map((w) => ({ ...w, start: shift(w.start, offsetSec), end: shift(w.end, offsetSec) }))
        : t.words,
      source: "file" as const,
    })),
    ctx
  );
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const saved = added[i];
    if (turn?.speakerName && saved) {
      sessionStore.markSpeakerVoiceEnrolled(sessionId, saved.speakerId, true);
    }
  }
  return added;
}

function clock(sec: number): string {
  return `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
}

/**
 * SSE callbacks shared by saved-audio and YouTube streaming transcription.
 * `offsetSec` shifts timestamps (saved audio re-run from a playhead).
 */
export function diarizedStreamHandlers(opts: {
  sessionId: string;
  ctrl: AbortController;
  offsetSec?: number;
  autoMap: boolean;
  /** Used when the session has no speakers yet (YouTube keeps the pre-clear names). */
  seedNamesFallback?: string[];
}) {
  const offset = opts.offsetSec ?? 0;
  const contexts = new Map<number, DiarizationWindowContext>();
  const live = (message: string, progress?: number) => {
    if (!isCurrentJob(opts.sessionId, opts.ctrl)) return;
    sessionStore.broadcast(opts.sessionId, {
      type: "speech.status",
      state: "transcribing",
      message,
      ...(progress !== undefined ? { progress } : {}),
    });
  };

  return {
    signal: opts.ctrl.signal,
    getVoiceSeeds: () => {
      const cur = sessionStore.getSession(opts.sessionId);
      const names =
        cur && cur.speakers.length > 0
          ? cur.speakers.map((s) => s.name)
          : (opts.seedNamesFallback ?? []);
      return voiceBank.getSeeds(names);
    },
    onStatus: (message: string) => live(message),
    onPartial: (text: string) => {
      if (!isCurrentJob(opts.sessionId, opts.ctrl)) return;
      sessionStore.broadcast(opts.sessionId, {
        type: "transcript.partial",
        text,
        timestamp: new Date().toISOString(),
      });
    },
    onProgress: (processedSec: number, totalSec: number) => {
      if (!isCurrentJob(opts.sessionId, opts.ctrl)) return;
      const fraction = totalSec > 0 ? Math.min(1, Math.max(0, processedSec / totalSec)) : 0;
      live(
        `Live diarizing ${clock(offset + processedSec)} / ${clock(offset + totalSec)} (${Math.round(fraction * 100)}%)`,
        fraction
      );
    },
    onTurns: (
      turns: DiarizedTurnDraft[],
      _sec: number,
      windowInfo?: { windowIndex: number; slotNames: Map<number, string> }
    ) => {
      if (!isCurrentJob(opts.sessionId, opts.ctrl)) return;
      const winKey = windowInfo?.windowIndex ?? 0;
      let ctx = contexts.get(winKey);
      if (!ctx) {
        ctx = createDiarizationWindowContext(windowInfo?.slotNames);
        contexts.set(winKey, ctx);
      }
      const added = recordDiarizedTurns(opts.sessionId, turns, ctx, offset);
      if (opts.autoMap && added.length > 0) void runAutoMap(opts.sessionId);
    },
  };
}

/** Saves a finished offline (Parakeet) transcript, then maps it in chunks. */
export async function finishBatchTranscript(
  sessionId: string,
  ctrl: AbortController,
  result: { turns: DiarizedTurnDraft[]; slotNames: Map<number, string> },
  autoMap: boolean
): Promise<void> {
  if (!isCurrentJob(sessionId, ctrl)) return;
  const added = recordDiarizedTurns(
    sessionId,
    result.turns,
    createDiarizationWindowContext(result.slotNames)
  );
  if (isCurrentJob(sessionId, ctrl)) {
    sessionStore.broadcast(sessionId, { type: "speech.status", state: "idle" });
  }
  if (autoMap && added.length > 0 && isCurrentJob(sessionId, ctrl)) {
    await mapAddedTurnsInChunks(
      sessionId,
      ctrl,
      added.map((t) => t.id)
    );
  }
}
