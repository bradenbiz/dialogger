import { defineHandler, defineRouteMeta } from "nitro";
import {
  ImportTranscriptRequestSchema,
  type ImportTranscriptResponse,
} from "../../../../../shared/schemas/contracts";
import { fail, getSessionParam, json, parseBody } from "../../../../lib/http";
import {
  finishTranscribeJob,
  mapAddedTurnsInChunks,
  startTranscribeJob,
} from "../../../../lib/jobs";
import { sessionStore } from "../../../../lib/store";
import { parseTranscript } from "../../../../lib/transcript";

defineRouteMeta({
  openAPI: {
    tags: ["Transcript"],
    summary: "Import a transcript file (.txt, .vtt, .srt, .md, or .json) into turns",
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/ImportTranscriptRequest" },
        },
      },
    },
    responses: {
      "201": {
        description: "Transcript parsed and turns appended; auto-mapping runs in the background when enabled",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ImportTranscriptResponse" },
          },
        },
      },
      "400": {
        description: "Invalid request body or empty transcript",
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

export default defineHandler(async (event) => {
  const session = getSessionParam(event);
  if (!session) return fail(404, "Session not found");

  const body = await parseBody(event, ImportTranscriptRequestSchema);
  if (body instanceof Response) return body;

  const { format, turns } = parseTranscript(body.text, body.filename);
  if (turns.length === 0) {
    return fail(400, "No transcript lines found in the uploaded file");
  }

  const added = sessionStore.appendTurns(session.id, turns);
  const shouldAutoMap = body.autoMap ?? session.autoMap;

  if (shouldAutoMap && added.length > 0) {
    const ctrl = startTranscribeJob(session.id);
    const turnIds = added.map((t) => t.id);
    // Yield so the 201 response (with the freshly added turns) flushes before mapping starts
    setTimeout(() => {
      void mapAddedTurnsInChunks(session.id, ctrl, turnIds)
        .catch((err) => console.error("[transcript] background auto-map failed:", err))
        .finally(() => finishTranscribeJob(session.id, ctrl));
    }, 0);
  }

  return json(201, {
    added,
    format,
    session: sessionStore.getSession(session.id) ?? session,
  } satisfies ImportTranscriptResponse);
});
