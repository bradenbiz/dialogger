import { defineHandler, defineRouteMeta } from "nitro";
import { getQuery } from "nitro/h3";
import type { LocalModelsResponse } from "../../../shared/schemas/contracts";
import { isLocalHttpUrl } from "../../../shared/mapper-options";
import { fail } from "../../lib/http";
import { discoverLocalModels } from "../../lib/mapper";

defineRouteMeta({
  openAPI: {
    tags: ["Mapper"],
    summary: "Discover installed models from a local LLM server",
    parameters: [
      {
        name: "baseUrl",
        in: "query",
        required: true,
        schema: { type: "string" },
        description: "Local server base URL (e.g. http://localhost:11434/v1 or http://localhost:1234/v1)",
      },
    ],
    responses: {
      "200": {
        description: "Discovery result (reachable flag and installed model IDs)",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/LocalModelsResponse" },
          },
        },
      },
      "400": {
        description: "Missing or non-local baseUrl",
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
    },
  },
});

export default defineHandler(async (event) => {
  const { baseUrl } = getQuery(event);
  const rawUrl = typeof baseUrl === "string" ? baseUrl.trim() : "";
  if (!rawUrl || !isLocalHttpUrl(rawUrl)) {
    return fail(
      400,
      "baseUrl must be a local HTTP(S) URL (localhost, 127.0.0.1, ::1, or host.docker.internal)"
    );
  }
  return (await discoverLocalModels(rawUrl)) satisfies LocalModelsResponse;
});
