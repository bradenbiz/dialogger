import fs from "node:fs";
import path from "node:path";
import { defineHandler, defineRouteMeta } from "nitro";
import { YouTubeImportRequestSchema } from "../../../../shared/schemas/contracts";
import { fail, getSessionParam, parseBody, startInBackground } from "../../../lib/http";
import { diarizedStreamHandlers, finishBatchTranscript } from "../../../lib/diarized-ingest";
import {
  broadcastJobIdle,
  finishTranscribeJob,
  isCurrentJob,
  reportJobError,
  runAutoMap,
  startTranscribeJob,
} from "../../../lib/jobs";
import { speechEngine } from "../../../lib/speech";
import { sessionStore } from "../../../lib/store";
import { voiceBank } from "../../../lib/voicebank";
import { downloadYouTubeAudio, encodePlayableMp3, hasYtDlp } from "../../../lib/youtube";

defineRouteMeta({
  openAPI: {
    "tags": [
      "YouTube"
    ],
    "summary": "Download a public YouTube video's audio, then transcribe, diarize, and map it live",
    "description": "Download progress (`Downloading YouTube audio… 42%`), then transcription progress, arrive as `speech.status` events on the session's SSE stream. Responds 202 as soon as the job starts; it ends with `speech.status` `idle` or `error`.",
    "requestBody": {
      "required": true,
      "content": {
        "application/json": {
          "schema": {
            "$ref": "#/components/schemas/YouTubeImportRequest"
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
        "description": "Invalid request body",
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
        "description": "Session not found",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/ErrorResponse"
            }
          }
        }
      },
      "501": {
        "description": "yt-dlp is not installed on the server",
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

  const body = await parseBody(event, YouTubeImportRequestSchema);
  if (body instanceof Response) return body;

  if (!(await hasYtDlp())) {
    return fail(501, "yt-dlp is not installed on this server.");
  }

  // Cancel any prior transcription on this session
  const abortController = startTranscribeJob(session.id);

  const { url, startSec, durationSec } = body;
  const asrModel =
    body.asrModel || session.speechConfig.streamingAsrModel || "nemotron-3.5";
  const diarizationModel =
    body.diarizationModel ||
    session.speechConfig.diarizationModel ||
    "nemotron-3-diarization";
  const autoMap = body.autoMap ?? session.autoMap;
  const isStreamingModel =
    asrModel === "nemotron-3.5" || asrModel === "nemotron-en";

  sessionStore.broadcast(session.id, {
    type: "speech.status",
    state: "transcribing",
    message: "Downloading YouTube audio… 0%",
    progress: 0,
  });

  let downloaded: Awaited<ReturnType<typeof downloadYouTubeAudio>> | null = null;
  const stagingMp3 = path.join(
    sessionStore.getAudioDir(),
    `${session.id}.staging-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.mp3`
  );
  return startInBackground(async () => {
    try {
      let lastDownloadPct = -1;
      downloaded = await downloadYouTubeAudio(url, {
        startSec,
        durationSec,
        signal: abortController.signal,
        onProgress: (fraction) => {
          if (!isCurrentJob(session.id, abortController)) return;
          const clamped = Math.min(1, Math.max(0, fraction));
          const pct = Math.floor(clamped * 100);
          if (pct === lastDownloadPct) return;
          lastDownloadPct = pct;
          sessionStore.broadcast(session.id, {
            type: "speech.status",
            state: "transcribing",
            message: `Downloading YouTube audio… ${pct}%`,
            progress: clamped,
          });
        },
      });
      if (!isCurrentJob(session.id, abortController)) {
        return;
      }
      sessionStore.broadcast(session.id, {
        type: "speech.status",
        state: "transcribing",
        message: "Preparing downloaded audio…",
      });

      // Encode seekable browser MP3 to a unique staging file BEFORE touching existing audio or session state (S3)
      const audioFilename = `${session.id}.mp3`;
      const audioOut = path.join(sessionStore.getAudioDir(), audioFilename);
      const playableDur = await encodePlayableMp3(
        downloaded.rawPath,
        stagingMp3,
        abortController.signal
      );

      if (!isCurrentJob(session.id, abortController)) {
        return;
      }

      // Atomically swap staged audio & replace any previous transcript/map together (S3)
      const preferredSpeakerNames = session.speakers.map((s) => s.name);
      fs.renameSync(stagingMp3, audioOut);
      if (body.clearExisting || session.turns.length > 0 || session.audio) {
        sessionStore.clearForFreshRun(session.id, true);
      }

      if (
        !session.title ||
        session.title === "New Dialogue Map" ||
        session.title === "Untitled Dialogue Map" ||
        session.title === "YouTube Dialogue Map" ||
        body.clearExisting
      ) {
        sessionStore.updateSessionMeta(session.id, {
          title: downloaded.metadata.title.slice(0, 140),
        });
      }

      sessionStore.setSessionAudio(session.id, {
        filename: audioFilename,
        mimeType: "audio/mpeg",
        durationSec: playableDur || downloaded.durationSec,
        sourceUrl: downloaded.metadata.webpageUrl,
        sourceTitle: downloaded.metadata.title,
        clipStartSec: downloaded.clipStartSec,
      });

      if (isStreamingModel) {
        sessionStore.broadcast(session.id, {
          type: "speech.status",
          state: "transcribing",
          message: `Live streaming "${downloaded.metadata.title.slice(0, 34)}" (${asrModel} + ${diarizationModel})…`,
        });

        const streamRes = await speechEngine.streamTranscribeAndDiarizeFile(downloaded.rawPath, {
          asrModel,
          diarizationModel,
          ...diarizedStreamHandlers({
            sessionId: session.id,
            ctrl: abortController,
            autoMap,
            seedNamesFallback: preferredSpeakerNames,
          }),
        });

        if (isCurrentJob(session.id, abortController)) {
          broadcastJobIdle(session.id);
        }

        if (autoMap && !streamRes.cancelled && isCurrentJob(session.id, abortController)) {
          await runAutoMap(session.id);
        }
        return;
      }

      // Offline Parakeet TDT batch path (with full abort propagation + enrolled voice seeds!)
      sessionStore.broadcast(session.id, {
        type: "speech.status",
        state: "transcribing",
        message: `Batch transcribing "${downloaded.metadata.title.slice(0, 36)}" (${asrModel} + ${diarizationModel})…`,
      });

      const seeds = voiceBank.getSeeds(preferredSpeakerNames);
      const result = await speechEngine.transcribeAndDiarizeFile(
        downloaded.rawPath,
        {
          asrModel,
          diarizationModel,
          seeds,
          signal: abortController.signal,
        }
      );

      if (!isCurrentJob(session.id, abortController)) {
        return;
      }

      await finishBatchTranscript(session.id, abortController, result, autoMap);
    } catch (err) {
      if (abortController.signal.aborted) return;
      reportJobError(session.id, abortController, err);
    } finally {
      finishTranscribeJob(session.id, abortController);
      try {
        if (fs.existsSync(stagingMp3)) fs.unlinkSync(stagingMp3);
      } catch {
        // ignore
      }
      downloaded?.cleanup();
    }
  });
});
