import { defineHandler, defineRouteMeta } from "nitro";
import { DiarizeSavedAudioRequestSchema } from "../../../../../shared/schemas/contracts";
import { fail, getSessionParam, parseBody, startInBackground } from "../../../../lib/http";
import {
  broadcastJobIdle,
  finishTranscribeJob,
  isCurrentJob,
  reportJobError,
  startTranscribeJob,
} from "../../../../lib/jobs";
import { applyDiarizationToTurns } from "../../../../lib/rediarize";
import { speechEngine } from "../../../../lib/speech";
import { sessionStore } from "../../../../lib/store";
import { voiceBank } from "../../../../lib/voicebank";

defineRouteMeta({
  openAPI: {
    "tags": [
      "Transcription"
    ],
    "summary": "Re-run speaker diarization over the session's saved audio",
    "description": "Keeps the existing transcript text and timings, and replaces only the speaker labels from a fresh Nemotron 3 Diarization pass. Progress arrives as `speech.status` on the session's SSE events; it ends with `speech.status` `idle` or `error`.",
    "requestBody": {
      "required": true,
      "content": {
        "application/json": {
          "schema": {
            "$ref": "#/components/schemas/DiarizeSavedAudioRequest"
          }
        }
      }
    },
    "responses": {
      "202": {
        "description": "Job started; follow it on GET /api/sessions/{id}/events",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/JobStartedResponse"
            }
          }
        }
      },
      "400": {
        "description": "Invalid request body, or the session has no transcript turns",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/ErrorResponse"
            }
          }
        }
      },
      "401": {
        "description": "Missing or invalid API key (only when DIALOGGER_API_KEY or DIALOGGER_OWNER_KEY is set)",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/ErrorResponse"
            }
          }
        }
      },
      "404": {
        "description": "Session not found, or it has no saved audio",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/ErrorResponse"
            }
          }
        }
      }
    }
  },
});

export default defineHandler(async (event) => {
  const session = getSessionParam(event);
  if (!session) {
    return fail(404, "Session not found");
  }

  const audioPath = sessionStore.getAudioFilePath(session.id);
  if (!audioPath) {
    return fail(404, "No saved audio attached to this session");
  }
  if (session.turns.length === 0) {
    return fail(400, "Add transcript turns before re-diarizing.");
  }

  const body = await parseBody(event, DiarizeSavedAudioRequestSchema);
  if (body instanceof Response) return body;

  const ctrl = startTranscribeJob(session.id);
  const startGen = sessionStore.getGeneration(session.id);
  const diarizationModel =
    body.diarizationModel ||
    session.speechConfig.diarizationModel ||
    "nemotron-3-diarization";

  sessionStore.broadcast(session.id, {
    type: "speech.status",
    state: "transcribing",
    message: `Preparing speaker diarization (${diarizationModel})…`,
  });

  return startInBackground(async () => {
    let cleanup: (() => void) | null = null;
    try {
      await speechEngine.ensureStreamingServer({
        asrModel: session.speechConfig.streamingAsrModel,
        diarModel: diarizationModel,
        onStatus: (message) => {
          if (!isCurrentJob(session.id, ctrl)) return;
          sessionStore.broadcast(session.id, {
            type: "speech.status",
            state: "transcribing",
            message,
          });
        },
      });
      if (!isCurrentJob(session.id, ctrl)) return;

      sessionStore.broadcast(session.id, {
        type: "speech.status",
        state: "transcribing",
        message: "Converting saved audio…",
      });
      const wav = await speechEngine.convertToWav16kMono(audioPath, ctrl.signal);
      cleanup = wav.cleanup;

      if (!isCurrentJob(session.id, ctrl)) return;

      sessionStore.broadcast(session.id, {
        type: "speech.status",
        state: "transcribing",
        message: "Detecting speakers across the recording…",
      });
      const latest = sessionStore.getSession(session.id) ?? session;
      const { segments, slotNames } = await speechEngine.diarizeWavWithSeeds(
        wav.wavPath,
        {
          diarizationModel,
          seeds: voiceBank.getSeeds(latest.speakers.map((speaker) => speaker.name)),
          signal: ctrl.signal,
        }
      );

      if (!isCurrentJob(session.id, ctrl)) return;
      if (sessionStore.getGeneration(session.id) !== startGen) return;

      if (segments.length === 0) {
        sessionStore.broadcast(session.id, {
          type: "speech.status",
          state: "idle",
          message: "No speech detected in the saved audio.",
        });
        return;
      }

      const result = applyDiarizationToTurns(
        sessionStore,
        session.id,
        segments,
        slotNames
      );
      broadcastJobIdle(session.id);

      if (result) {
        sessionStore.broadcast(session.id, {
          type: "mapper.status",
          status: "idle",
          message: `Re-diarized ${result.turnCount} turn${
            result.turnCount === 1 ? "" : "s"
          } into ${result.speakerCount} speaker${
            result.speakerCount === 1 ? "" : "s"
          }.`,
        });
      }
    } catch (err) {
      if (ctrl.signal.aborted) return;
      reportJobError(session.id, ctrl, err);
    } finally {
      finishTranscribeJob(session.id, ctrl);
      cleanup?.();
    }
  });
});
