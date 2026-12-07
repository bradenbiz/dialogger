import { defineHandler, defineRouteMeta } from "nitro";
import type { FixTranscriptResponse } from "../../../../../shared/schemas/contracts";
import { fail, getSessionParam } from "../../../../lib/http";
import { finishTranscribeJob, isCurrentJob, startTranscribeJob } from "../../../../lib/jobs";
import { dialogueMapper, mergeConsecutiveSpeakerTurns } from "../../../../lib/mapper";
import { sessionStore } from "../../../../lib/store";
import { runProgressiveTranscriptFix } from "../../../../lib/transcript-fix";

defineRouteMeta({
  openAPI: {
    tags: ["Transcript"],
    summary: "Merge consecutive speaker turns immediately and fix diarization glitches via LLM",
    responses: {
      "200": {
        description: "Consecutive same-speaker turns merged immediately; a background LLM pass then audits the whole transcript for a single speaker and fixes windowed diarization glitches over SSE",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/FixTranscriptResponse" },
          },
        },
      },
      "400": {
        description: "Transcript has fewer than 2 turns",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ErrorResponse" },
          },
        },
      },
      "401": {
        description: "Missing or invalid API key (only when DIALOGGER_API_KEY or DIALOGGER_OWNER_KEY is set)",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ErrorResponse" },
          },
        },
      },
      "404": {
        description: "Session not found",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ErrorResponse" },
          },
        },
      },
    },
  },
});

async function runProgressiveDiarizationFix(
  sessionId: string,
  ctrl: AbortController,
  startGen: number,
  initialMergedCount: number
): Promise<void> {
  try {
    await runProgressiveTranscriptFix({
      sessionId,
      ctrl,
      startGen,
      initialMergedCount,
      store: sessionStore,
      mapper: dialogueMapper,
      isCurrentJob,
    });
  } finally {
    finishTranscribeJob(sessionId, ctrl);
  }
}

export default defineHandler(async (event) => {
  const session = getSessionParam(event);
  if (!session) return fail(404, "Session not found");

  if (session.turns.length < 2) {
    return fail(400, "Need at least 2 transcript turns to merge or fix.");
  }

  // Phase 1 (instant): deterministically merge all consecutive same-speaker turns immediately
  const validSpeakers = new Set(session.speakers.map((s) => s.id));
  const initialGroups = mergeConsecutiveSpeakerTurns(
    session.turns,
    new Map(),
    validSpeakers
  );
  const applied = sessionStore.applyTranscriptFixes(session.id, initialGroups);
  if (!applied) return fail(404, "Session not found");

  const { replacedBy: _replacedBy, ...result } = applied;

  // Phase 2 (background over SSE): if LLM is enabled and >= 2 speakers remain, fix diarization glitches window by window
  const distinctSpeakers = new Set(result.session.turns.map((t) => t.speakerId));
  const runLlmPass =
    dialogueMapper.canRunLLM() &&
    distinctSpeakers.size >= 2 &&
    result.session.turns.length >= 2;

  if (runLlmPass) {
    const startGen = sessionStore.getGeneration(session.id);
    const ctrl = startTranscribeJob(session.id);
    sessionStore.broadcast(session.id, {
      type: "mapper.status",
      status: "analyzing",
      message: `Fixing speaker splits (${result.session.turns.length} turns)…`,
    });
    void runProgressiveDiarizationFix(
      session.id,
      ctrl,
      startGen,
      result.mergedCount
    );
  }

  return {
    ...result,
    inProgress: runLlmPass,
    summary: runLlmPass
      ? result.mergedCount > 0
        ? `Merged ${result.mergedCount} consecutive turn(s); checking speaker splits with LLM…`
        : "Checking speaker splits with LLM…"
      : result.mergedCount > 0
        ? `Merged ${result.mergedCount} consecutive same-speaker turn(s).`
        : "Transcript already looked clean.",
  } satisfies FixTranscriptResponse;
});
