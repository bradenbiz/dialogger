import type { DialogueSession, TranscriptTurn } from "../../shared/schemas/models";
import type { SessionSSEEvent } from "../../shared/schemas/events";
import { mergeConsecutiveSpeakerTurns, type TranscriptFixGroup } from "./mapper";

/** Smallest window we will send to the LLM, so short transcripts stay in one call. */
export const TRANSCRIPT_FIX_MIN_WINDOW_TURNS = 20;
/** Hard cap on turns per call for very long transcripts. */
export const TRANSCRIPT_FIX_MAX_WINDOW_TURNS = 60;
/** Soft cap on preview characters per call (the prompt truncates each turn to 280 chars). */
export const TRANSCRIPT_FIX_MAX_WINDOW_CHARS = 16_000;
/** Turns repeated at the start of the next window so cross-boundary splits are visible. */
export const TRANSCRIPT_FIX_WINDOW_OVERLAP = 2;

export interface TranscriptFixWindow {
  start: number;
  end: number;
}

export interface AppliedTranscriptFixes {
  session: DialogueSession;
  beforeCount: number;
  afterCount: number;
  mergedCount: number;
  reassignedCount: number;
  replacedBy: Map<string, string>;
}

export interface TranscriptFixStore {
  getSession(sessionId: string): DialogueSession | undefined;
  getGeneration(sessionId: string): number;
  applyTranscriptFixes(
    sessionId: string,
    groups: TranscriptFixGroup[]
  ): AppliedTranscriptFixes | undefined;
  broadcast(sessionId: string, event: SessionSSEEvent): void;
}

export interface TranscriptFixMapper {
  canRunLLM(): boolean;
  detectSingleSpeaker(
    session: DialogueSession,
    signal?: AbortSignal
  ): Promise<{ singleSpeaker: boolean; speakerId?: string; summary?: string }>;
  detectDiarizationFixesForWindow(
    session: DialogueSession,
    slice: TranscriptTurn[],
    signal?: AbortSignal
  ): Promise<{ summary?: string; reassignments: Map<string, string> }>;
}

export interface ProgressiveFixOutcome {
  beforeCount: number;
  afterCount: number;
  mergedCount: number;
  reassignedCount: number;
  stopped: boolean;
  error?: string;
}

function previewChars(text: string): number {
  return Math.min(text.length, 280);
}

/**
 * Plans the LLM windows over a stable snapshot of the transcript. Every turn
 * index belongs to at least one window; adjacent windows overlap by a couple of
 * turns so a sentence split across the boundary is still visible. The plan never
 * depends on how many turns earlier windows merged away, so the cursor can't skip.
 */
export function planTranscriptFixWindows(
  turns: readonly { text: string }[],
  options?: {
    minTurns?: number;
    maxTurns?: number;
    maxChars?: number;
    overlap?: number;
  }
): TranscriptFixWindow[] {
  const minTurns = options?.minTurns ?? TRANSCRIPT_FIX_MIN_WINDOW_TURNS;
  const maxTurns = options?.maxTurns ?? TRANSCRIPT_FIX_MAX_WINDOW_TURNS;
  const maxChars = options?.maxChars ?? TRANSCRIPT_FIX_MAX_WINDOW_CHARS;
  const overlap = options?.overlap ?? TRANSCRIPT_FIX_WINDOW_OVERLAP;
  const total = turns.length;
  const windows: TranscriptFixWindow[] = [];

  let start = 0;
  while (start < total) {
    let end = start;
    let chars = 0;
    while (end < total && end - start < maxTurns) {
      const nextChars = chars + previewChars(turns[end].text);
      if (end - start >= minTurns && nextChars > maxChars) break;
      chars = nextChars;
      end++;
    }
    windows.push({ start, end });
    if (end >= total) break;
    start = Math.max(start + 1, end - overlap);
  }

  return windows;
}

/**
 * Runs the background diarization repair:
 *
 * 1. Audits the whole transcript once to catch a monologue that noisy
 *    diarization split into several speakers; if so, reassign every turn.
 * 2. Otherwise walks fixed windows over a snapshot of the transcript, applying
 *    each window's `turnId -> speakerId` fixes immediately so the UI streams.
 *
 * The snapshot means merging turns never shifts the cursor, every turn is
 * examined exactly once (plus the intended overlap), and the final counts are
 * computed from the snapshot rather than accumulated per window.
 */
export async function runProgressiveTranscriptFix(options: {
  sessionId: string;
  ctrl: AbortController;
  startGen: number;
  initialMergedCount: number;
  store: TranscriptFixStore;
  mapper: TranscriptFixMapper;
  isCurrentJob: (sessionId: string, ctrl: AbortController) => boolean;
}): Promise<ProgressiveFixOutcome> {
  const {
    sessionId,
    ctrl,
    startGen,
    initialMergedCount,
    store,
    mapper,
    isCurrentJob,
  } = options;

  const startSession = store.getSession(sessionId);
  const baseTurns = startSession ? startSession.turns.slice() : [];
  const baseIds = baseTurns.map((t) => t.id);
  const originalSpeakerById = new Map(
    baseTurns.map((t) => [t.id, t.speakerId])
  );
  const total = baseTurns.length;
  const originalCount = total + initialMergedCount;

  // Original turn id -> current surviving turn id. Merging a group rewrites this,
  // so window planning stays anchored to the snapshot above.
  const idMap = new Map<string, string>();
  const currentId = (originalId: string) => idMap.get(originalId) ?? originalId;

  let stopped = false;
  let error: string | undefined;
  let generationChanged = false;

  const applyReassignments = (
    reassignments: Map<string, string>,
    latest: DialogueSession
  ): void => {
    if (reassignments.size === 0) return;
    const validSpeakers = new Set(latest.speakers.map((s) => s.id));
    const groups = mergeConsecutiveSpeakerTurns(
      latest.turns,
      reassignments,
      validSpeakers
    );
    const applied = store.applyTranscriptFixes(sessionId, groups);
    if (!applied) return;
    for (const originalId of baseIds) {
      const curId = currentId(originalId);
      idMap.set(originalId, applied.replacedBy.get(curId) ?? curId);
    }
  };

  try {
    if (total >= 2 && mapper.canRunLLM()) {
      // 1. Whole-transcript audit. A monologue whose labels alternate must become one speaker.
      let collapsedByAudit = false;
      if (isCurrentJob(sessionId, ctrl)) {
        store.broadcast(sessionId, {
          type: "mapper.status",
          status: "analyzing",
          message: `Checking whether the transcript is a single speaker (${total} turns)…`,
        });
        let audit:
          | { singleSpeaker: boolean; speakerId?: string; summary?: string }
          | undefined;
        try {
          audit = await mapper.detectSingleSpeaker(startSession!, ctrl.signal);
        } catch (err) {
          if (ctrl.signal.aborted) throw err;
          // An audit failure shouldn't abort the fragment pass; fall through to windows.
          console.warn(
            "[transcript/fix] speaker audit failed:",
            err instanceof Error ? err.message : err
          );
        }

        if (!isCurrentJob(sessionId, ctrl)) {
          stopped = true;
        } else if (audit?.singleSpeaker && audit.speakerId) {
          const latest = store.getSession(sessionId);
          if (!latest || store.getGeneration(sessionId) !== startGen) {
            generationChanged = true;
          } else {
            applyReassignments(
              new Map(baseIds.map((id) => [id, audit.speakerId!])),
              latest
            );
            collapsedByAudit = true;
          }
        }
      }

      // 2. Windowed fragment fixes over the stable snapshot.
      if (!stopped && !generationChanged && !collapsedByAudit) {
        const windows = planTranscriptFixWindows(baseTurns);
        const multiWindow = windows.length > 1;

        for (const window of windows) {
          if (!isCurrentJob(sessionId, ctrl)) {
            stopped = true;
            break;
          }

          const session = store.getSession(sessionId);
          if (!session) break;
          if (store.getGeneration(sessionId) !== startGen) {
            generationChanged = true;
            break;
          }

          const byId = new Map(session.turns.map((t) => [t.id, t]));
          const seen = new Set<string>();
          const windowTurns: TranscriptTurn[] = [];
          for (let i = window.start; i < window.end; i++) {
            const curId = currentId(baseIds[i]);
            if (seen.has(curId)) continue;
            const turn = byId.get(curId);
            if (!turn) continue;
            seen.add(curId);
            windowTurns.push(turn);
          }

          if (windowTurns.length < 2) continue;
          if (new Set(windowTurns.map((t) => t.speakerId)).size < 2) continue;

          const windowStart = window.start + 1;
          store.broadcast(sessionId, {
            type: "mapper.status",
            status: "analyzing",
            message: multiWindow
              ? `Fixing speaker splits (turns ${windowStart}–${window.end} of ${total})…`
              : `Fixing speaker splits (${total} turns)…`,
            ...(multiWindow
              ? { progress: Math.min(0.95, window.start / total) }
              : {}),
          });

          const { reassignments } = await mapper.detectDiarizationFixesForWindow(
            session,
            windowTurns,
            ctrl.signal
          );

          if (!isCurrentJob(sessionId, ctrl)) {
            stopped = true;
            break;
          }
          const latest = store.getSession(sessionId);
          if (!latest) break;
          if (store.getGeneration(sessionId) !== startGen) {
            generationChanged = true;
            break;
          }
          applyReassignments(reassignments, latest);
        }
      }
    }
  } catch (err) {
    if (ctrl.signal.aborted) {
      stopped = true;
    } else {
      error = err instanceof Error ? err.message : String(err);
      console.error("[transcript/fix] background error:", error);
    }
  }

  const finalSession = store.getSession(sessionId);
  const finalById = new Map((finalSession?.turns ?? []).map((t) => [t.id, t]));
  const afterCount = finalSession?.turns.length ?? 0;
  let reassignedCount = 0;
  for (const originalId of baseIds) {
    const finalTurn = finalById.get(currentId(originalId));
    if (finalTurn && finalTurn.speakerId !== originalSpeakerById.get(originalId)) {
      reassignedCount++;
    }
  }

  const outcome: ProgressiveFixOutcome = {
    beforeCount: originalCount,
    afterCount,
    mergedCount: Math.max(0, originalCount - afterCount),
    reassignedCount,
    stopped,
    ...(error ? { error } : {}),
  };

  if (!generationChanged) {
    const { mergedCount, reassignedCount: fixedCount } = outcome;
    const mergedLabel = `${mergedCount} merged turn${mergedCount === 1 ? "" : "s"}`;
    const fixedLabel = `${fixedCount} speaker fix${fixedCount === 1 ? "" : "es"}`;
    const summaryMessage = error
      ? `${error}${mergedCount > 0 ? ` (Kept ${mergedLabel} so far.)` : ""}`
      : mergedCount > 0 || fixedCount > 0
        ? `${stopped ? "Stopped early — kept" : "Fixed transcript:"} ${mergedLabel}${
            fixedCount > 0 ? ` and ${fixedLabel}` : ""
          }.`
        : stopped
          ? "Transcript fix stopped."
          : "Transcript already looked clean — no merges or speaker fixes needed.";

    store.broadcast(sessionId, {
      type: "mapper.status",
      status: error ? "error" : "idle",
      message: summaryMessage,
    });
  }

  return outcome;
}
