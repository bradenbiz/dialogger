import type { DiarizationSegment } from "./speech";
import type { SessionStore } from "./store";

/**
 * Picks the diarization slot that overlaps a turn the most. Turns that fall entirely
 * in a silence gap fall back to the nearest segment so every turn gets a label.
 */
export function pickSpeakerSlot(
  turn: { startSec: number; endSec: number },
  segments: DiarizationSegment[]
): number | undefined {
  let bestSlot: number | undefined;
  let bestOverlap = 0;

  for (const segment of segments) {
    const overlap =
      Math.min(turn.endSec, segment.end) - Math.max(turn.startSec, segment.start);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestSlot = segment.speaker;
    }
  }

  if (bestSlot !== undefined) return bestSlot;

  const turnMid = (turn.startSec + turn.endSec) / 2;
  let bestDistance = Infinity;
  for (const segment of segments) {
    const segmentMid = (segment.start + segment.end) / 2;
    const distance = Math.abs(turnMid - segmentMid);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestSlot = segment.speaker;
    }
  }

  return bestSlot;
}

/**
 * Re-labels the session's existing turns from a fresh diarization pass. The text,
 * timings, and map stay put; only each turn's speaker changes. Turns are kept as-is
 * (never merged) because this is the granular "re-diarize" step.
 */
export function applyDiarizationToTurns(
  store: SessionStore,
  sessionId: string,
  segments: DiarizationSegment[],
  slotNames: Map<number, string>
): { reassignedCount: number; speakerCount: number; turnCount: number } | undefined {
  const session = store.getSession(sessionId);
  if (!session || session.turns.length === 0 || segments.length === 0) {
    return undefined;
  }

  const slotSpeakerIds = new Map<number, string>();
  for (const slot of new Set(segments.map((segment) => segment.speaker))) {
    const speaker = store.ensureSpeaker(session, slot, slotNames.get(slot));
    slotSpeakerIds.set(slot, speaker.id);
    if (slotNames.get(slot)) {
      store.markSpeakerVoiceEnrolled(sessionId, speaker.id, true);
    }
  }

  const groups = session.turns.map((turn) => {
    const slot = pickSpeakerSlot(turn, segments);
    const speakerId = slot === undefined ? undefined : slotSpeakerIds.get(slot);
    return {
      turnIds: [turn.id],
      ...(speakerId ? { speakerId } : {}),
    };
  });

  const result = store.applyTranscriptFixes(sessionId, groups);
  if (!result) return undefined;

  return {
    reassignedCount: result.reassignedCount,
    speakerCount: slotSpeakerIds.size,
    turnCount: result.afterCount,
  };
}
