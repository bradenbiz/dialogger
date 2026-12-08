import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type IBISNode, type TranscriptTurn } from "../shared/schemas/models";
import { computeConklinStats } from "../shared/ibis";
import {
  alignWordsToDiarization,
  normalizeDiarizationSegments,
  wordsToDiarizedTurns,
} from "../server/lib/speech";
import { createDiarizationWindowContext, SessionStore } from "../server/lib/store";
import {
  detectInitialConfig,
  DialogueMapperEngine,
  discoverLocalModels,
  mergeConsecutiveSpeakerTurns,
} from "../server/lib/mapper";
import {
  planTranscriptFixWindows,
  runProgressiveTranscriptFix,
  type TranscriptFixMapper,
} from "../server/lib/transcript-fix";
import {
  applyDiarizationToTurns,
  pickSpeakerSlot,
} from "../server/lib/rediarize";
import { detectMapperPreset, isLocalHttpUrl } from "../shared/mapper-options";
import {
  buildMappingUserPrompt,
  CONKLIN_DIALOGUE_MAPPING_SYSTEM_PROMPT,
} from "../server/lib/prompt";
import { isValidYouTubeUrl, parseDownloadProgress } from "../server/lib/youtube";
import { parseTranscript } from "../server/lib/transcript";
import { formatTranscriptAsText } from "../src/lib/export";
import {
  AppendTurnsRequestSchema,
  IBISOpBatchSchema,
  SessionInputSchema,
} from "../shared/schemas/contracts";
import { SessionSSEEventSchema, type SessionSSEEvent } from "../shared/schemas/events";
import { toOpenApiComponents } from "../shared/schemas/registry";
import { readFormData, startInBackground } from "../server/lib/http";
import { mutate } from "swr";
import { audioCacheKey, meetingAttendees, turnSpokenAt } from "../src/lib/format";
import { applySessionEvent, keys, mergeSessionList, reduceSessionEvent } from "../src/lib/queries";
import {
  appendInboxEvent,
  buildInboxItems,
  MAX_INBOX_EVENTS,
  nudgeInboxId,
  summarizeInbox,
} from "../src/lib/inbox";
import type { DialogueSession } from "../shared/schemas/models";

let testDataDir: string;

beforeAll(() => {
  testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dialogger-test-"));
});

afterAll(() => {
  if (testDataDir && fs.existsSync(testDataDir)) {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  }
});

function createIsolatedStore(): SessionStore {
  const dir = fs.mkdtempSync(path.join(testDataDir, "store-"));
  return new SessionStore(dir);
}

function createIsolatedMapper(env?: NodeJS.ProcessEnv): {
  mapper: DialogueMapperEngine;
  dir: string;
} {
  const dir = fs.mkdtempSync(path.join(testDataDir, "mapper-"));
  return { mapper: new DialogueMapperEngine(dir, env), dir };
}

describe("wordsToDiarizedTurns", () => {
  it("groups consecutive speaker words and detects overlapping speech", () => {
    const turns = wordsToDiarizedTurns([
      { word: "How", start: 0.1, end: 0.3, speaker: 1 },
      { word: "should", start: 0.3, end: 0.6, speaker: 1 },
      { word: "we", start: 0.6, end: 0.8, speaker: 1 },
      { word: "deploy?", start: 0.8, end: 1.5, speaker: 1 },
      // Speaker 2 jumps in while Speaker 1 is finishing (0.4s overlap)
      { word: "Local", start: 1.1, end: 1.4, speaker: 2 },
      { word: "first!", start: 1.4, end: 1.9, speaker: 2 },
    ]);

    expect(turns).toHaveLength(2);
    expect(turns[0].speakerChannel).toBe(1);
    expect(turns[0].text).toBe("How should we deploy?");
    expect(turns[1].speakerChannel).toBe(2);
    expect(turns[1].text).toBe("Local first!");
    expect(turns[0].overlap).toBe(true);
    expect(turns[0].overlapWithChannels).toContain(2);
    expect(turns[1].overlap).toBe(true);
    expect(turns[1].overlapWithChannels).toContain(1);
  });

  it("splits turns across long pauses even for the same speaker", () => {
    const turns = wordsToDiarizedTurns([
      { word: "First", start: 0.0, end: 0.4, speaker: 1 },
      { word: "thought.", start: 0.4, end: 0.9, speaker: 1 },
      { word: "Second", start: 4.5, end: 4.9, speaker: 1 },
      { word: "thought.", start: 4.9, end: 5.4, speaker: 1 },
    ]);

    expect(turns).toHaveLength(2);
    expect(turns[0].text).toBe("First thought.");
    expect(turns[1].text).toBe("Second thought.");
  });
});

describe("computeConklinStats", () => {
  it("identifies open questions, resolved questions, contested ideas, and nudges", () => {
    const now = new Date().toISOString();
    const base = {
      turnIds: [],
      speakerIds: ["speaker_1"],
      createdAt: now,
      updatedAt: now,
      createdBy: "model" as const,
    };

    const nodes: IBISNode[] = [
      { id: "q1", type: "question", label: "Which ASR model?", parentId: null, ...base },
      { id: "i1", type: "idea", label: "Use Parakeet TDT v3", parentId: "q1", ...base },
      { id: "p1", type: "pro", label: "High multilingual accuracy", parentId: "i1", ...base },
      { id: "c1", type: "con", label: "Offline only", parentId: "i1", ...base },
      { id: "q2", type: "question", label: "Which diarizer?", parentId: null, ...base },
      { id: "i2", type: "idea", label: "Use Nemotron 3 Diarization", parentId: "q2", ...base },
      { id: "d1", type: "decision", label: "Adopt Nemotron 3 Diarization", parentId: "i2", ...base },
    ];

    const turns: TranscriptTurn[] = [
      {
        id: "t1",
        speakerId: "speaker_1",
        text: "Test",
        startSec: 0,
        endSec: 1,
        overlap: true,
        source: "file",
        createdAt: now,
        mapped: true,
      },
    ];

    const stats = computeConklinStats(nodes, turns);
    expect(stats.openQuestionIds).toEqual(["q1"]);
    expect(stats.resolvedQuestionIds).toEqual(["q2"]);
    expect(stats.contestedIdeaIds).toEqual(["i1"]);
    expect(stats.overlappingTurns).toBe(1);
    expect(stats.counts.decision).toBe(1);
  });
});

describe("SessionStore & Heuristic Conklin Mapper", () => {
  it("flush writes a queued save before it is read back", () => {
    const dir = fs.mkdtempSync(path.join(testDataDir, "store-"));
    const store = new SessionStore(dir);
    const session = store.createSession({ title: "Flush test" });
    store.flush();
    expect(new SessionStore(dir).getSession(session.id)?.title).toBe("Flush test");
  });

  it("prevents parent cycles and cascades deletes cleanly", () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Cycle test" });

    store.applyMapOps(session.id, {
      actor: "agent",
      ops: [
        { op: "add_node", id: "q1", type: "question", label: "Root?", parentId: null },
        { op: "add_node", id: "i1", type: "idea", label: "Idea 1", parentId: "q1" },
        { op: "add_node", id: "p1", type: "pro", label: "Pro 1", parentId: "i1" },
        // Illegal cycle attempt: moving q1 under its own descendant p1
        { op: "move_node", id: "q1", parentId: "p1" },
      ],
    });

    const afterMove = store.getSession(session.id)!;
    expect(afterMove.nodes.find((n) => n.id === "q1")?.parentId).toBeNull();

    store.applyMapOps(session.id, {
      actor: "agent",
      ops: [{ op: "delete_node", id: "i1", cascade: true }],
    });
    expect(store.getSession(session.id)!.nodes.map((n) => n.id)).toEqual(["q1"]);
  });

  it("does not fabricate a root question before one is provided and still detects speaker names", () => {
    const store = createIsolatedStore();
    const mapper = new DialogueMapperEngine();
    const session = store.createSession({ title: "New Dialogue Map" });
    const turns = store.appendTurns(session.id, [
      {
        speakerChannel: 1,
        text: "I'm Maya. We should run local Nemotron 3 Diarization for privacy.",
        source: "agent",
      },
      {
        speakerChannel: 2,
        text: "My concern is CPU usage on older laptops.",
        source: "agent",
      },
      {
        speakerChannel: 1,
        text: "Agreed, let's go with Q8_0 local inference.",
        source: "agent",
      },
    ]);

    const batch = mapper.runHeuristicMapper(session, turns);
    store.applyMapOps(session.id, batch);

    const updated = store.getSession(session.id)!;
    expect(updated.speakers.find((s) => s.id === "speaker_1")?.name).toBe("Maya");
    expect(updated.nodes.some((n) => n.type === "question")).toBe(false);
    const idea = updated.nodes.find((n) => n.type === "idea");
    const con = updated.nodes.find((n) => n.type === "con");
    const decision = updated.nodes.find((n) => n.type === "decision");
    expect(idea?.parentId).toBeNull();
    expect(con?.parentId).toBe(idea?.id);
    expect(decision?.parentId).toBe(idea?.id);
  });

  it("filters social small talk and attaches follow-up notes to the most recent idea", () => {
    const store = createIsolatedStore();
    const mapper = new DialogueMapperEngine();
    const session = store.createSession({ title: "New Dialogue Map" });
    const turns = store.appendTurns(session.id, [
      { speakerChannel: 1, text: "How are you today?", source: "live" },
      { speakerChannel: 1, text: "Can you hear me?", source: "live" },
      { speakerChannel: 1, text: "I think it's hot.", source: "live" },
      { speakerChannel: 1, text: "We should not go outside.", source: "live" },
      { speakerChannel: 1, text: "It is snowing.", source: "live" },
    ]);

    const batch = mapper.runHeuristicMapper(session, turns);
    store.applyMapOps(session.id, batch);

    const updated = store.getSession(session.id)!;
    expect(updated.nodes.some((n) => n.type === "question")).toBe(false);
    const hotNote = updated.nodes.find((n) => /hot/i.test(n.label));
    const idea = updated.nodes.find((n) => /not go outside/i.test(n.label));
    const snowNote = updated.nodes.find((n) => /snowing/i.test(n.label));
    expect(hotNote?.type).toBe("note");
    expect(hotNote?.parentId).toBeNull();
    expect(idea?.type).toBe("idea");
    expect(idea?.parentId).toBeNull();
    expect(snowNote?.type).toBe("note");
    expect(snowNote?.parentId).toBe(idea?.id);
    // Small talk turns are marked mapped so they don't pile up as unmapped
    expect(updated.turns.every((t) => t.mapped)).toBe(true);
  });

  it("shifts and reclassifies provisional nodes when later context arrives and ignores unknown move targets", () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Outdoor Plans" });

    // Turn 1 arrives before any idea exists -> placed provisionally as a root note
    store.applyMapOps(session.id, {
      actor: "model",
      ops: [
        { op: "add_node", id: "n-hot", type: "note", label: "It is hot outside", parentId: null },
      ],
    });

    // Turn 2 introduces the idea and shifts the provisional note into a Pro under it
    store.applyMapOps(session.id, {
      actor: "model",
      ops: [
        { op: "add_node", id: "i-stay", type: "idea", label: "We should not go outside", parentId: null },
        { op: "update_node", id: "n-hot", type: "pro" },
        { op: "move_node", id: "n-hot", parentId: "i-stay", relationLabel: "supports" },
        // Bogus non-null parentId must be ignored rather than detaching n-hot to root
        { op: "move_node", id: "n-hot", parentId: "does-not-exist" },
      ],
    });

    const updated = store.getSession(session.id)!;
    const shifted = updated.nodes.find((n) => n.id === "n-hot");
    expect(shifted?.type).toBe("pro");
    expect(shifted?.parentId).toBe("i-stay");
    expect(shifted?.relationLabel).toBe("supports");

    // Prompt exposes move_node and guides contextual shifting without boilerplate roots
    expect(CONKLIN_DIALOGUE_MAPPING_SYSTEM_PROMPT).toContain('"op": "move_node"');
    expect(buildMappingUserPrompt(updated, [])).toContain('rel="supports"');
  });

  it("emits add_host_context in heuristic mode for moderator format/rules and skips sponsor reads (S6)", () => {
    const store = createIsolatedStore();
    const mapper = new DialogueMapperEngine();
    const session = store.createSession({ title: "Debate Heuristic Host Context" });
    const turns = store.appendTurns(session.id, [
      {
        speakerChannel: 1,
        text: "Use promo code LUTHER to save 20% with our sponsor today.",
        source: "file",
      },
      {
        speakerChannel: 1,
        text: "Let me lay out the debate format: each speaker gets 8-minute opening statements and 5-minute rebuttals.",
        source: "file",
      },
      {
        speakerChannel: 1,
        text: "Please respect the ground rules and hold applause until the end.",
        source: "file",
      },
      {
        speakerChannel: 2,
        text: "Should churches adopt contemporary worship music?",
        source: "file",
      },
    ]);

    const batch = mapper.runHeuristicMapper(session, turns);
    store.applyMapOps(session.id, batch);

    const updated = store.getSession(session.id)!;
    expect(updated.hostContext).toHaveLength(2);
    expect(updated.hostContext.map((h) => h.category)).toEqual([
      "format",
      "ground_rules",
    ]);
    // Only the substantive question should land on the IBIS map — not the sponsor read or format rules
    expect(updated.nodes).toHaveLength(1);
    expect(updated.nodes[0].type).toBe("question");
    // Host-context and sponsor-read turns must be marked mapped so later passes don't duplicate them
    expect(updated.turns.every((t) => t.mapped)).toBe(true);
  });

  it("maps short confirmations as pro and leaves unplaceable turns unmapped", () => {
    const store = createIsolatedStore();
    const mapper = new DialogueMapperEngine();
    const session = store.createSession({ title: "Confirmation & Unplaceable Test" });

    const turns = store.appendTurns(session.id, [
      { speakerChannel: 1, text: "We should ship the Docker container first.", source: "manual" },
      { speakerChannel: 2, text: "Yeah.", source: "manual" },
      { speakerChannel: 3, text: "Hm.", source: "manual" },
    ]);

    const batch = mapper.runHeuristicMapper(session, turns);
    store.applyMapOps(session.id, batch);

    const updated = store.getSession(session.id)!;
    expect(updated.nodes.some((n) => n.type === "pro" && n.turnIds.includes(turns[1].id))).toBe(true);
    expect(updated.turns.find((t) => t.id === turns[0].id)?.mapped).toBe(true);
    expect(updated.turns.find((t) => t.id === turns[1].id)?.mapped).toBe(true);
    expect(updated.turns.find((t) => t.id === turns[2].id)?.mapped).toBe(false);
  });

  it("resolves reordered voice-seed slots to stable speaker IDs without renaming existing speakers (S4)", () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Stable Speaker ID Test" });

    // Window 1: Moderator is speaker_1, Alice is speaker_2
    const [t1, t2] = store.appendTurns(session.id, [
      { speakerChannel: 1, speakerName: "Moderator", text: "Welcome everyone.", source: "file" },
      { speakerChannel: 2, speakerName: "Alice", text: "Thanks for having me.", source: "file" },
    ]);
    expect(t1.speakerId).toBe("speaker_1");
    expect(t2.speakerId).toBe("speaker_2");

    // Window 2: Voice seeds reorder so Alice arrives in slot 1 and an unnamed voice arrives in slot 2
    const [t3, t4] = store.appendTurns(session.id, [
      { speakerChannel: 1, speakerName: "Alice", text: "Here is my argument.", source: "file" },
      { speakerChannel: 2, text: "I have a follow-up question.", source: "file" },
    ]);

    const updated = store.getSession(session.id)!;
    // Alice MUST keep her stable speaker_2 ID, and Moderator (speaker_1) MUST NOT be renamed!
    expect(t3.speakerId).toBe("speaker_2");
    expect(updated.speakers.find((s) => s.id === "speaker_1")?.name).toBe("Moderator");
    expect(updated.speakers.find((s) => s.id === "speaker_2")?.name).toBe("Alice");
    // The unnamed slot 2 voice in window 2 must NOT collide with Alice (speaker_2)
    expect(t4.speakerId).toBe("speaker_3");
  });

  it("persists slot-to-session identity across multiple streaming batches in one diarization window (R2 S4)", () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Multi-batch Window Slot Test" });

    // Existing speakers: Alice = speaker_1, Bob = speaker_2
    store.appendTurns(session.id, [
      { speakerChannel: 1, speakerName: "Alice", text: "Hi, I'm Alice.", source: "file" },
      { speakerChannel: 2, speakerName: "Bob", text: "Hi, I'm Bob.", source: "file" },
    ]);

    // Next diarization window has Bob seeded in slot 1
    const winCtx = createDiarizationWindowContext(new Map([[1, "Bob"]]));

    // Batch 1: Bob speaks in slot 1
    const [b1] = store.appendTurns(
      session.id,
      [{ speakerChannel: 1, speakerName: "Bob", text: "First batch from Bob.", source: "file" }],
      winCtx
    );
    expect(b1.speakerId).toBe("speaker_2");

    // Batch 2 (same window, Bob absent): unknown speaker speaks in slot 2
    const [b2] = store.appendTurns(
      session.id,
      [{ speakerChannel: 2, text: "Unknown voice in slot 2.", source: "file" }],
      winCtx
    );
    expect(b2.speakerId).toBe("speaker_3");

    // Batch 3 (same window): same unknown voice in slot 2 keeps speaker_3
    const [b3] = store.appendTurns(
      session.id,
      [{ speakerChannel: 2, text: "Continuing unknown voice.", source: "file" }],
      winCtx
    );
    expect(b3.speakerId).toBe("speaker_3");
  });

  it("reassigns a turn speaker and updates linked IBIS node speakerIds", () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Speaker reassign test" });
    const [turn] = store.appendTurns(session.id, [
      { speakerChannel: 1, text: "How should we worship?", source: "file" },
    ]);
    store.applyMapOps(session.id, {
      actor: "model",
      ops: [
        {
          op: "add_node",
          id: "q1",
          type: "question",
          label: "How should we worship?",
          parentId: null,
          turnIds: [turn.id],
          speakerIds: [turn.speakerId],
        },
      ],
    });

    const res = store.updateTurn(session.id, turn.id, {
      speakerName: "Pastor Wolfmiller",
    });
    expect(res?.speaker.name).toBe("Pastor Wolfmiller");
    const updated = store.getSession(session.id)!;
    expect(updated.turns[0].speakerId).toBe(res?.speaker.id);
    expect(updated.nodes[0].speakerIds).toEqual([res?.speaker.id]);
  });

  it("clips boundary turn words and rebuilds text when trimming audio without clearing (S10)", () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Trim Boundary Clip Test" });
    store.setSessionAudio(session.id, {
      filename: "fake.mp3",
      mimeType: "audio/mpeg",
      durationSec: 300,
    });
    const [introTurn, crossTurn] = store.appendTurns(session.id, [
      {
        speakerChannel: 1,
        text: "Check out our sponsor today!",
        startSec: 5,
        endSec: 25,
        source: "file",
      },
      {
        speakerChannel: 1,
        text: "Skip this intro. Each speaker gets eight minutes.",
        startSec: 58,
        endSec: 68,
        words: [
          { word: "Skip", start: 58.0, end: 58.5, speaker: 1 },
          { word: "this", start: 58.6, end: 59.0, speaker: 1 },
          { word: "intro.", start: 59.1, end: 59.7, speaker: 1 },
          { word: "Each", start: 60.5, end: 61.0, speaker: 1 },
          { word: "speaker", start: 61.1, end: 61.8, speaker: 1 },
          { word: "gets", start: 61.9, end: 62.3, speaker: 1 },
          { word: "eight", start: 62.4, end: 62.9, speaker: 1 },
          { word: "minutes.", start: 63.0, end: 63.8, speaker: 1 },
          { word: "Trailing", start: 299.0, end: 302.0, speaker: 1 },
        ],
        source: "file",
      },
    ]);

    store.applyMapOps(session.id, {
      actor: "model",
      ops: [
        {
          op: "add_host_context",
          id: "hc-fmt",
          category: "format",
          summary: "8-minute opening statements",
          turnIds: [crossTurn.id],
          speakerIds: [crossTurn.speakerId],
        },
        {
          op: "add_host_context",
          id: "hc-manual",
          category: "background",
          summary: "Manual context entered by host",
          turnIds: [],
          speakerIds: [],
        },
      ],
    });

    // Trim to [60, 200] (newDuration = 140s)
    store.applyAudioTrimState(session.id, {
      startSec: 60,
      endSec: 200,
      newDurationSec: 140,
      clearTranscriptAndMap: false,
    });

    const cur = store.getSession(session.id)!;
    expect(cur.turns).toHaveLength(1);
    expect(cur.turns[0].id).toBe(crossTurn.id);
    expect(cur.turns[0].text).toBe("Each speaker gets eight minutes.");
    expect(cur.turns[0].startSec).toBe(0.5);
    expect(cur.turns[0].endSec).toBe(3.8);
    expect(cur.turns[0].words?.every((w) => w.start >= 0 && w.end <= 140)).toBe(true);
    expect(cur.turns.find((t) => t.id === introTurn.id)).toBeUndefined();
    expect(cur.audio?.durationSec).toBe(140);

    // clearForFreshRun with preserveManualHostContext keeps manual context (S7)
    store.clearForFreshRun(session.id, true);
    const cleared = store.getSession(session.id)!;
    expect(cleared.turns).toHaveLength(0);
    expect(cleared.hostContext.map((h) => h.id)).toEqual(["hc-manual"]);
  });

  it("bumps the audio revision only when the file is replaced or trimmed", () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Audio revision" });
    store.setSessionAudio(session.id, {
      filename: "clip.mp3",
      mimeType: "audio/mpeg",
      durationSec: 10,
    });
    const first = store.getSession(session.id)!.audio!.revision!;
    expect(first).toBeTruthy();
    store.updateSessionMeta(session.id, { title: "Renamed" });
    store.applyMapOps(session.id, {
      actor: "human",
      ops: [{ op: "add_node", type: "question", label: "Why?" }],
    });
    expect(store.getSession(session.id)!.audio!.revision).toBe(first);
    store.applyAudioTrimState(session.id, { startSec: 1, newDurationSec: 8 });
    const trimmed = store.getSession(session.id)!.audio!.revision!;
    expect(trimmed).not.toBe(first);
    store.setSessionAudio(session.id, {
      filename: "clip.mp3",
      mimeType: "audio/mpeg",
      durationSec: 8,
    });
    expect(store.getSession(session.id)!.audio!.revision).not.toBe(trimmed);
  });

  it("broadcasts the stored audio revision and keeps it when only the duration changes", () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Audio event" });
    const events: Array<{ type: string; audio?: { revision?: string; durationSec?: number } }> = [];
    store.subscribe(session.id, (event) => events.push(event));
    store.setSessionAudio(session.id, {
      filename: "clip.mp3",
      mimeType: "audio/mpeg",
      durationSec: 0,
    });
    const stored = store.getSession(session.id)!.audio!;
    const announced = events.filter((event) => event.type === "session.audio").at(-1);
    expect(announced?.audio?.revision).toBe(stored.revision);
    store.updateAudioDuration(session.id, 42);
    const after = store.getSession(session.id)!.audio!;
    expect(after.revision).toBe(stored.revision);
    expect(after.durationSec).toBe(42);
    const durationEvent = events.filter((event) => event.type === "session.audio").at(-1);
    expect(durationEvent?.audio?.revision).toBe(stored.revision);
    expect(durationEvent?.audio?.durationSec).toBe(42);
  });

  it("drops automatic hostContext whose turns are all trimmed away while keeping manual hostContext (R2 S8)", () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Trim Host Context Provenance Test" });
    store.setSessionAudio(session.id, {
      filename: "fake.mp3",
      mimeType: "audio/mpeg",
      durationSec: 200,
    });
    const [earlyTurn, lateTurn] = store.appendTurns(session.id, [
      { speakerChannel: 1, text: "Debate rules intro", startSec: 5, endSec: 15, source: "file" },
      { speakerChannel: 2, text: "Main argument later", startSec: 80, endSec: 95, source: "file" },
    ]);
    store.applyMapOps(session.id, {
      actor: "model",
      ops: [
        {
          op: "add_host_context",
          id: "hc-auto",
          category: "format",
          summary: "Extracted from early intro turn",
          turnIds: [earlyTurn.id],
          speakerIds: [earlyTurn.speakerId],
        },
        {
          op: "add_host_context",
          id: "hc-manual",
          category: "background",
          summary: "Manual host note",
          turnIds: [],
          speakerIds: [],
        },
      ],
    });

    // Non-clearing trim past 30s removes earlyTurn
    store.applyAudioTrimState(session.id, {
      startSec: 30,
      newDurationSec: 170,
      clearTranscriptAndMap: false,
    });
    const afterTrim = store.getSession(session.id)!;
    expect(afterTrim.turns.map((t) => t.id)).toEqual([lateTurn.id]);
    // hc-auto lost its only source turn -> MUST be dropped, NOT kept with empty turnIds!
    expect(afterTrim.hostContext.map((h) => h.id)).toEqual(["hc-manual"]);
  });

  it("clips boundary turns at exact playhead and prunes derived map nodes when truncating (R2 S7)", () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Playhead Truncate Test" });
    const [boundaryTurn, midTurn, lateTurn] = store.appendTurns(session.id, [
      {
        speakerChannel: 1,
        text: "First half stays. Second half replaced.",
        startSec: 0,
        endSec: 20,
        words: [
          { word: "First", start: 1.0, end: 2.0, speaker: 1 },
          { word: "half", start: 2.1, end: 3.0, speaker: 1 },
          { word: "stays.", start: 3.1, end: 4.0, speaker: 1 },
          { word: "Second", start: 12.0, end: 13.0, speaker: 1 },
          { word: "half", start: 13.1, end: 14.0, speaker: 1 },
          { word: "replaced.", start: 14.1, end: 16.0, speaker: 1 },
        ],
        source: "file",
      },
      { speakerChannel: 2, text: "Old mid point", startSec: 45, endSec: 52, source: "file" },
      { speakerChannel: 1, text: "Old late point", startSec: 90, endSec: 98, source: "file" },
    ]);

    store.applyMapOps(session.id, {
      actor: "model",
      ops: [
        {
          op: "add_node",
          id: "q-mid",
          type: "question",
          label: "Derived from replaced turns",
          parentId: null,
          turnIds: [midTurn.id, lateTurn.id],
          speakerIds: [midTurn.speakerId],
        },
        {
          op: "add_node",
          id: "q-manual",
          type: "question",
          label: "Manual root question",
          parentId: null,
          turnIds: [],
          speakerIds: [],
        },
      ],
    });

    const updated = store.truncateTurnsFrom(session.id, 10)!;
    expect(updated.turns).toHaveLength(1);
    expect(updated.turns[0].id).toBe(boundaryTurn.id);
    expect(updated.turns[0].text).toBe("First half stays.");
    expect(updated.turns[0].endSec).toBe(4.0);
    expect(updated.nodes.map((n) => n.id)).toEqual(["q-manual"]);
  });
});

describe("DialogueMapperEngine credential binding (S1)", () => {
  it("clears stored API key when destination host changes or uses a spoofed prefix", () => {
    const { mapper } = createIsolatedMapper({});
    mapper.updateConfig({
      mode: "llm",
      provider: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      apiKey: "sk-test-secret-bound-to-openai",
    });
    expect(mapper.getPublicConfig().hasApiKey).toBe(true);

    // Switching destination to an attacker host (even with a prefix trick!) must clear the key
    mapper.updateConfig({
      baseUrl: "https://api.openai.com.attacker.invalid/v1",
    });
    expect(mapper.getPublicConfig().hasApiKey).toBe(false);
  });

  it("honors DIALOGGER_LLM_PROVIDER=heuristic even when API keys are set", () => {
    const cfg = detectInitialConfig({
      DIALOGGER_LLM_PROVIDER: "heuristic",
      OPENAI_API_KEY: "sk-openai",
      XAI_API_KEY: "xai-key",
      ANTHROPIC_API_KEY: "sk-ant",
    });
    expect(cfg.mode).toBe("heuristic");
    expect(cfg.provider).toBe("heuristic");
    expect(cfg.apiKey).toBe("");
  });

  it("persists non-secret mapper config across restarts without writing API keys to disk", () => {
    const { mapper, dir } = createIsolatedMapper({});
    mapper.updateConfig({
      mode: "llm",
      provider: "openai-compatible",
      baseUrl: "http://localhost:11434/v1",
      model: "qwen3:8b",
      apiKey: "sk-runtime-only-secret",
    });

    const onDisk = fs.readFileSync(path.join(dir, "mapper-config.json"), "utf8");
    expect(onDisk).not.toContain("sk-runtime-only-secret");
    expect(JSON.parse(onDisk)).toEqual({
      mode: "llm",
      provider: "openai-compatible",
      baseUrl: "http://localhost:11434/v1",
      model: "qwen3:8b",
    });

    // Fresh instance against the same dataDir restores the saved preset/model without the runtime key
    const reloaded = new DialogueMapperEngine(dir, {});
    expect(reloaded.getPublicConfig()).toMatchObject({
      mode: "llm",
      provider: "openai-compatible",
      baseUrl: "http://localhost:11434/v1",
      model: "qwen3:8b",
      hasApiKey: false,
    });
  });
});

describe("Mapper presets & local model discovery", () => {
  it("detects presets and guards local HTTP URLs", () => {
    expect(detectMapperPreset("claude-cli", "local://claude-cli")).toBe("claude-cli");
    expect(detectMapperPreset("codex-cli", "local://codex-cli")).toBe("codex-cli");
    expect(detectMapperPreset("anthropic", "https://api.anthropic.com/v1")).toBe("anthropic");
    expect(detectMapperPreset("openai-compatible", "http://localhost:11434/v1")).toBe("ollama");
    expect(detectMapperPreset("openai-compatible", "http://127.0.0.1:1234/v1")).toBe("lm-studio");
    expect(detectMapperPreset("openai-compatible", "https://api.openai.com/v1")).toBe("openai");
    expect(detectMapperPreset("openai-compatible", "https://api.x.ai/v1")).toBe("xai");
    expect(detectMapperPreset("openai-compatible", "http://localhost:8080/v1")).toBe("custom");

    expect(isLocalHttpUrl("http://localhost:11434/v1")).toBe(true);
    expect(isLocalHttpUrl("http://127.0.0.1:1234/v1")).toBe(true);
    expect(isLocalHttpUrl("http://host.docker.internal:11434/v1")).toBe(true);
    expect(isLocalHttpUrl("https://api.openai.com/v1")).toBe(false);
    expect(isLocalHttpUrl("http://localhost.evil.invalid:11434/v1")).toBe(false);
    expect(isLocalHttpUrl("http://user:pass@localhost:11434/v1")).toBe(false);
  });

  it("discovers models from OpenAI-compatible /v1/models and falls back to Ollama /api/tags", async () => {
    const lmStudioFetch = (async (url: string | URL | Request) => {
      expect(String(url)).toBe("http://localhost:1234/v1/models");
      return Response.json({
        data: [{ id: "qwen/qwen3-8b" }, { id: "gemma-3-4b" }, { id: "qwen/qwen3-8b" }],
      });
    }) as typeof fetch;

    const lmRes = await discoverLocalModels("http://localhost:1234/v1", lmStudioFetch);
    expect(lmRes).toEqual({
      reachable: true,
      models: ["gemma-3-4b", "qwen/qwen3-8b"],
    });

    const calledUrls: string[] = [];
    const ollamaFallbackFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      calledUrls.push(s);
      if (s.endsWith("/models")) return new Response("not found", { status: 404 });
      return Response.json({
        models: [{ name: "llama3.2:latest" }, { name: "qwen3:8b" }],
      });
    }) as typeof fetch;

    const ollamaRes = await discoverLocalModels("http://localhost:11434", ollamaFallbackFetch);
    expect(calledUrls).toEqual([
      "http://localhost:11434/models",
      "http://localhost:11434/api/tags",
    ]);
    expect(ollamaRes).toEqual({
      reachable: true,
      models: ["llama3.2:latest", "qwen3:8b"],
    });

    // Refuses non-local URLs without making any network call
    let fetched = false;
    const remoteRes = await discoverLocalModels("https://api.openai.com/v1", (async () => {
      fetched = true;
      return Response.json({});
    }) as typeof fetch);
    expect(fetched).toBe(false);
    expect(remoteRes.reachable).toBe(false);
  });
});

describe("parseTranscript", () => {
  it("parses WebVTT with voice tags, strips markup, and merges split same-speaker cues", () => {
    const vtt = [
      "WEBVTT",
      "Kind: captions",
      "",
      "00:00:01.000 --> 00:00:03.200",
      "<v Alice>Should we migrate to",
      "",
      "00:00:03.400 --> 00:00:05.800",
      "<v Alice>Postgres this quarter?</v>",
      "",
      "00:00:06.000 --> 00:00:09.500",
      "Bob: <i>Yes, it removes our sync bottleneck.</i>",
    ].join("\n");

    const res = parseTranscript(vtt, "meeting.vtt");
    expect(res.format).toBe("vtt");
    expect(res.turns).toEqual([
      {
        speakerChannel: 1,
        speakerName: "Alice",
        text: "Should we migrate to Postgres this quarter?",
        startSec: 1,
        endSec: 5.8,
        source: "file",
      },
      {
        speakerChannel: 2,
        speakerName: "Bob",
        text: "Yes, it removes our sync bottleneck.",
        startSec: 6,
        endSec: 9.5,
        source: "file",
      },
    ]);
  });

  it("parses SRT subtitles without speaker labels", () => {
    const srt = [
      "1",
      "00:00:00,500 --> 00:00:03,000",
      "We should not go outside.",
      "",
      "2",
      "00:00:04,000 --> 00:00:06,250",
      "It is snowing.",
    ].join("\n");

    const res = parseTranscript(srt, "clip.srt");
    expect(res.format).toBe("srt");
    expect(res.turns).toHaveLength(2);
    expect(res.turns[0]).toMatchObject({
      speakerChannel: 1,
      speakerName: undefined,
      text: "We should not go outside.",
      startSec: 0.5,
      endSec: 3,
    });
    expect(res.turns[1]).toMatchObject({
      speakerChannel: 1,
      text: "It is snowing.",
      startSec: 4,
      endSec: 6.25,
    });
  });

  it("parses timestamped, Otter two-line, speaker-only, and plain-text transcripts", () => {
    const mixed = [
      "# Planning Call",
      "",
      "[00:01:10] Alice: How should we handle offline caching?",
      "",
      "Bob  01:18",
      "We could store snapshots in SQLite.",
      "",
      "- **Alice** [01:25–01:30]: Good idea, let's test memory usage.",
      "",
      "Carol: My concern is migration complexity",
      "for existing users.",
    ].join("\n");

    const res = parseTranscript(mixed, "planning.md");
    expect(res.format).toBe("text");
    expect(res.turns.map((t) => [t.speakerName, t.startSec, t.text])).toEqual([
      ["Alice", 70, "How should we handle offline caching?"],
      ["Bob", 78, "We could store snapshots in SQLite."],
      ["Alice", 85, "Good idea, let's test memory usage."],
      ["Carol", undefined, "My concern is migration complexity for existing users."],
    ]);
    // Alice stays on speakerChannel 1 across appearances
    expect(res.turns[0].speakerChannel).toBe(1);
    expect(res.turns[2].speakerChannel).toBe(1);
    expect(res.turns[1].speakerChannel).toBe(2);
    expect(res.turns[3].speakerChannel).toBe(3);

    // Plain text with hard-wrapped lines merges into paragraphs and ignores lowercase/stat colons
    const plain = parseTranscript(
      "First wrapped line\ncontinues here.\n\nSecond paragraph with three ways: one, two, three.\nStrength: 14",
      "notes.txt"
    );
    expect(plain.turns).toHaveLength(2);
    expect(plain.turns[0].text).toBe("First wrapped line continues here.");
    expect(plain.turns[1].text).toBe(
      "Second paragraph with three ways: one, two, three. Strength: 14"
    );
    expect(plain.turns.every((t) => t.speakerChannel === 1 && t.speakerName === undefined)).toBe(true);
  });

  it("parses JSON session bundles and turn arrays", () => {
    const bundle = JSON.stringify({
      speakers: [{ id: "speaker_1", name: "Maya" }],
      turns: [{ speakerId: "speaker_1", text: "Let's ship it.", startSec: 2.5, endSec: 4 }],
    });
    const res = parseTranscript(bundle, "session.json");
    expect(res.format).toBe("json");
    expect(res.turns).toEqual([
      {
        speakerChannel: 1,
        speakerName: "Maya",
        text: "Let's ship it.",
        startSec: 2.5,
        endSec: 4,
        source: "file",
      },
    ]);
  });

  it("round-trips exported plain-text transcripts cleanly", () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Round Trip" });
    store.appendTurns(session.id, [
      { speakerChannel: 1, speakerName: "Alice", text: "Should we launch Friday?", startSec: 12, endSec: 15, source: "live" },
      { speakerChannel: 2, speakerName: "Bob", text: "Yes, tests are green.", startSec: 16, endSec: 19, source: "live" },
    ]);
    const exported = formatTranscriptAsText(store.getSession(session.id)!);
    expect(exported).toBe(
      "[0:12] Alice: Should we launch Friday?\n[0:16] Bob: Yes, tests are green.\n"
    );
    const reparsed = parseTranscript(exported, "round-trip-transcript.txt");
    expect(reparsed.turns).toEqual([
      { speakerChannel: 1, speakerName: "Alice", text: "Should we launch Friday?", startSec: 12, endSec: undefined, source: "file" },
      { speakerChannel: 2, speakerName: "Bob", text: "Yes, tests are green.", startSec: 16, endSec: undefined, source: "file" },
    ]);
  });

  it("merges fragmented turns, fixes diarization blips, remaps provenance, and requires LLM mode", async () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Live Mic Split" });
    const [t1, t2, t3, t4] = store.appendTurns(session.id, [
      {
        speakerChannel: 1,
        speakerName: "Carl",
        text: "She was a tortoiseshell,",
        startSec: 1,
        endSec: 3,
        words: [{ word: "She", start: 1, end: 1.5, speaker: 1 }],
        source: "live",
        mapped: true,
      },
      {
        speakerChannel: 2,
        speakerName: "Speaker 2",
        text: "Persian cat worth more",
        startSec: 3.1,
        endSec: 4.5,
        words: [{ word: "Persian", start: 3.1, end: 3.6, speaker: 2 }],
        source: "live",
        mapped: true,
      },
      {
        speakerChannel: 1,
        speakerName: "Carl",
        text: "than I made in a year.",
        startSec: 4.6,
        endSec: 6.2,
        words: [{ word: "than", start: 4.6, end: 5.0, speaker: 1 }],
        source: "live",
        mapped: true,
      },
      {
        speakerChannel: 2,
        speakerName: "Speaker 2",
        text: "What was her name?",
        startSec: 7.0,
        endSec: 8.5,
        source: "live",
        mapped: false,
      },
    ]);

    store.applyMapOps(session.id, {
      actor: "model",
      ops: [
        {
          op: "add_node",
          id: "n-cat",
          type: "note",
          label: "Expensive tortoiseshell Persian cat",
          parentId: null,
          turnIds: [t2.id, t3.id],
          speakerIds: [t2.speakerId, t3.speakerId],
        },
      ],
    });

    // Omit t4 from groups to confirm omitted turns are still preserved
    const applied = store.applyTranscriptFixes(session.id, [
      {
        turnIds: [t1.id, t2.id, t3.id],
        speakerId: t1.speakerId,
        text: "She was a tortoiseshell, Persian cat worth more than I made in a year.",
      },
    ])!;

    expect(applied.beforeCount).toBe(4);
    expect(applied.afterCount).toBe(2);
    expect(applied.mergedCount).toBe(2);
    expect(applied.reassignedCount).toBe(1);
    expect(applied.session.turns[0]).toMatchObject({
      id: t1.id,
      speakerId: t1.speakerId,
      text: "She was a tortoiseshell, Persian cat worth more than I made in a year.",
      startSec: 1,
      endSec: 6.2,
      mapped: true,
    });
    expect(applied.session.turns[0].words).toHaveLength(3);
    expect(applied.session.turns[1].id).toBe(t4.id);

    // IBIS node provenance remapped from merged turn IDs to survivor t1.id and Carl's speakerId
    const node = applied.session.nodes.find((n) => n.id === "n-cat")!;
    expect(node.turnIds).toEqual([t1.id]);
    expect(node.speakerIds).toEqual([t1.speakerId]);

    // Even in heuristic mode (no LLM), fixTranscript deterministically merges consecutive same-speaker fragments
    const store2 = createIsolatedStore();
    const s2 = store2.createSession({ title: "Same-speaker fragments" });
    const fragTurns = store2.appendTurns(s2.id, [
      { speakerChannel: 1, text: "like", startSec: 113, endSec: 113.6, source: "file" },
      { speakerChannel: 1, text: "it's uh", startSec: 129.8, endSec: 130.8, source: "file" },
      { speakerChannel: 1, text: "wild", startSec: 133.5, endSec: 134, source: "file" },
      { speakerChannel: 1, text: "yeah, yeah. It's", startSec: 137.3, endSec: 141, source: "file" },
      { speakerChannel: 1, text: "been so hard.", startSec: 146.5, endSec: 148, source: "file" },
      { speakerChannel: 2, text: "It's been", startSec: 150.8, endSec: 151.7, source: "file" },
      { speakerChannel: 1, text: "so hard to juggle all of this for so", startSec: 152, endSec: 161.6, source: "file" },
      { speakerChannel: 2, text: "long.", startSec: 161.9, endSec: 166.8, source: "file" },
    ]);

    const { mapper } = createIsolatedMapper({ DIALOGGER_LLM_PROVIDER: "heuristic" });
    expect(mapper.canRunLLM()).toBe(false);
    const heuristicFix = await mapper.fixTranscript(store2.getSession(s2.id)!);
    // All 5 consecutive speaker_1 turns merge into 1 box
    expect(heuristicFix.groups[0].turnIds).toHaveLength(5);
    expect(heuristicFix.groups[0].text).toBe("like it's uh wild yeah, yeah. It's been so hard.");

    // And when the LLM reassigns the two misattributed speaker_2 fragments to speaker_1, all 8 merge into 1!
    const reassignments = new Map([
      [fragTurns[5].id, "speaker_1"],
      [fragTurns[7].id, "speaker_1"],
    ]);
    const fullMerged = mergeConsecutiveSpeakerTurns(
      store2.getSession(s2.id)!.turns,
      reassignments,
      new Set(["speaker_1", "speaker_2"])
    );
    expect(fullMerged).toHaveLength(1);
    expect(fullMerged[0].text).toBe(
      "like it's uh wild yeah, yeah. It's been so hard. It's been so hard to juggle all of this for so long."
    );
  });
});

describe("progressive transcript fix", () => {
  function appendAlternatingTurns(
    store: SessionStore,
    sessionId: string,
    count: number
  ): TranscriptTurn[] {
    return store.appendTurns(
      sessionId,
      Array.from({ length: count }, (_, i) => ({
        speakerChannel: i % 2 === 0 ? 1 : 2,
        text: `turn ${i} unique word ${i}`,
        startSec: i,
        endSec: i + 0.8,
        source: "file" as const,
      }))
    );
  }

  it("plans overlapping windows that cover every turn index", () => {
    for (const total of [0, 1, 2, 19, 20, 21, 25, 40, 100, 500]) {
      const turns = Array.from({ length: total }, (_, i) => ({
        text: `turn ${i} ${"x".repeat(40)}`,
      }));
      const windows = planTranscriptFixWindows(turns);
      const covered = new Set<number>();
      for (const window of windows) {
        expect(window.end).toBeGreaterThan(window.start);
        for (let i = window.start; i < window.end; i++) covered.add(i);
      }
      expect(covered.size).toBe(total);
      for (let i = 1; i < windows.length; i++) {
        expect(windows[i].start).toBeGreaterThan(windows[i - 1].start);
      }
      if (total === 0) expect(windows).toHaveLength(0);
    }
  });

  it("keeps a short transcript in one call instead of splitting it at 20 turns", () => {
    const turns = Array.from({ length: 25 }, (_, i) => ({ text: `turn ${i}` }));
    expect(planTranscriptFixWindows(turns)).toEqual([{ start: 0, end: 25 }]);
  });

  it("honors the character budget only after the minimum window size", () => {
    const turns = Array.from({ length: 30 }, (_, i) => ({
      text: `${i} ${"x".repeat(500)}`,
    }));
    const windows = planTranscriptFixWindows(turns, {
      minTurns: 5,
      maxTurns: 30,
      maxChars: 2000,
      overlap: 2,
    });
    expect(windows[0]).toEqual({ start: 0, end: 7 });
    const covered = new Set<number>();
    for (const window of windows) {
      for (let i = window.start; i < window.end; i++) covered.add(i);
    }
    expect(covered.size).toBe(30);
  });

  it("reassigns every turn when the whole-transcript audit detects one speaker", async () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Monologue" });
    appendAlternatingTurns(store, session.id, 25);
    const windowCalls: number[] = [];
    const mapper: TranscriptFixMapper = {
      canRunLLM: () => true,
      detectSingleSpeaker: async () => ({
        singleSpeaker: true,
        speakerId: "speaker_1",
      }),
      detectDiarizationFixesForWindow: async (_session, slice) => {
        windowCalls.push(slice.length);
        return { reassignments: new Map() };
      },
    };

    const outcome = await runProgressiveTranscriptFix({
      sessionId: session.id,
      ctrl: new AbortController(),
      startGen: store.getGeneration(session.id),
      initialMergedCount: 0,
      store,
      mapper,
      isCurrentJob: () => true,
    });

    const fixed = store.getSession(session.id)!;
    expect(fixed.turns).toHaveLength(1);
    expect(fixed.turns[0].speakerId).toBe("speaker_1");
    expect(windowCalls).toEqual([]);
    expect(outcome.mergedCount).toBe(24);
    expect(outcome.reassignedCount).toBe(12);
  });

  it("visits every turn without skipping while windows merge as they are applied", async () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Long monologue" });
    const turns = appendAlternatingTurns(store, session.id, 150);
    const originalTexts = turns.map((t) => t.text);
    const seenTexts: string[] = [];
    const messages: string[] = [];
    store.subscribe(session.id, (event) => {
      if (event.type === "mapper.status") messages.push(event.message ?? "");
    });
    const mapper: TranscriptFixMapper = {
      canRunLLM: () => true,
      detectSingleSpeaker: async () => ({ singleSpeaker: false }),
      detectDiarizationFixesForWindow: async (_session, slice) => {
        seenTexts.push(...slice.map((t) => t.text));
        return {
          reassignments: new Map(slice.map((t) => [t.id, "speaker_1"])),
        };
      },
    };

    const outcome = await runProgressiveTranscriptFix({
      sessionId: session.id,
      ctrl: new AbortController(),
      startGen: store.getGeneration(session.id),
      initialMergedCount: 0,
      store,
      mapper,
      isCurrentJob: () => true,
    });

    const fixed = store.getSession(session.id)!;
    expect(fixed.turns).toHaveLength(1);
    expect(fixed.turns[0].speakerId).toBe("speaker_1");
    expect(outcome.beforeCount).toBe(150);
    expect(outcome.mergedCount).toBe(149);
    expect(outcome.reassignedCount).toBe(75);

    // Every original turn reached the model, either on its own or inside the text
    // of a turn merged from it. A shrinking cursor must never skip any of them.
    const seen = seenTexts.join(" ");
    for (const text of originalTexts) {
      expect(seen).toContain(text);
    }

    // Progress uses the stable snapshot total and only ever moves forward.
    const progress = messages
      .map((message) => message.match(/turns (\d+)–(\d+) of (\d+)/))
      .filter((match): match is RegExpMatchArray => Boolean(match));
    expect(progress.length).toBeGreaterThan(1);
    let lastStart = 0;
    for (const match of progress) {
      const start = Number(match[1]);
      const end = Number(match[2]);
      const total = Number(match[3]);
      expect(total).toBe(150);
      expect(start).toBeLessThanOrEqual(end);
      expect(end).toBeLessThanOrEqual(150);
      expect(start).toBeGreaterThan(lastStart);
      lastStart = start;
    }
  });

  it("counts unique fixes from the snapshot across overlapping windows", async () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Overlapping windows" });
    appendAlternatingTurns(store, session.id, 150);
    const mapper: TranscriptFixMapper = {
      canRunLLM: () => true,
      detectSingleSpeaker: async () => ({ singleSpeaker: false }),
      detectDiarizationFixesForWindow: async (_session, slice) => {
        const reassignments = new Map<string, string>();
        for (const turn of slice) {
          const index = Number(turn.text.match(/turn (\d+)/)?.[1]);
          if (turn.speakerId === "speaker_2" && index % 4 === 1) {
            reassignments.set(turn.id, "speaker_1");
          }
        }
        return { reassignments };
      },
    };

    const outcome = await runProgressiveTranscriptFix({
      sessionId: session.id,
      ctrl: new AbortController(),
      startGen: store.getGeneration(session.id),
      initialMergedCount: 0,
      store,
      mapper,
      isCurrentJob: () => true,
    });

    const fixed = store.getSession(session.id)!;
    expect(outcome.reassignedCount).toBe(38);
    expect(outcome.mergedCount).toBe(150 - fixed.turns.length);
    expect(fixed.turns.some((t) => t.speakerId === "speaker_2")).toBe(true);
  });
});

describe("re-diarize saved audio", () => {
  it("picks the diarization slot with the most overlap", () => {
    const segments = [
      { start: 0, end: 2, speaker: 1 },
      { start: 2, end: 4, speaker: 2 },
    ];
    expect(pickSpeakerSlot({ startSec: 0.5, endSec: 2.5 }, segments)).toBe(1);
    expect(pickSpeakerSlot({ startSec: 1.5, endSec: 3.5 }, segments)).toBe(2);
  });

  it("falls back to the nearest segment when a turn sits in a silence gap", () => {
    const segments = [
      { start: 0, end: 2, speaker: 1 },
      { start: 5, end: 6, speaker: 2 },
    ];
    expect(pickSpeakerSlot({ startSec: 10, endSec: 11 }, segments)).toBe(2);
    expect(pickSpeakerSlot({ startSec: 3.5, endSec: 4 }, segments)).toBe(2);
  });

  it("relabels turns in place without merging them", () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Re-diarize" });
    store.appendTurns(session.id, [
      {
        speakerChannel: 1,
        text: "first",
        startSec: 0,
        endSec: 2,
        source: "file",
      },
      {
        speakerChannel: 1,
        text: "second",
        startSec: 2,
        endSec: 4,
        source: "file",
      },
      {
        speakerChannel: 2,
        text: "third",
        startSec: 4,
        endSec: 6,
        source: "file",
      },
    ]);

    const result = applyDiarizationToTurns(
      store,
      session.id,
      [
        { start: 0, end: 2, speaker: 1 },
        { start: 2, end: 4, speaker: 2 },
        { start: 4, end: 6, speaker: 2 },
      ],
      new Map([
        [1, "Maya"],
        [2, "Devon"],
      ])
    );

    const fixed = store.getSession(session.id)!;
    expect(fixed.turns).toHaveLength(3);
    expect(fixed.turns.map((turn) => turn.text)).toEqual([
      "first",
      "second",
      "third",
    ]);
    expect(fixed.turns.map((turn) => turn.speakerId)).toEqual([
      "speaker_1",
      "speaker_2",
      "speaker_2",
    ]);
    expect(fixed.speakers.find((speaker) => speaker.id === "speaker_1")?.name).toBe(
      "Maya"
    );
    expect(result).toEqual({
      reassignedCount: 1,
      speakerCount: 2,
      turnCount: 3,
    });
  });
});

describe("YouTube URL validation", () => {
  it("accepts public youtube watch, shorts, live, and youtu.be URLs and rejects others", () => {
    expect(isValidYouTubeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(true);
    expect(isValidYouTubeUrl("https://youtu.be/dQw4w9WgXcQ?t=42")).toBe(true);
    expect(isValidYouTubeUrl("https://m.youtube.com/shorts/abc123")).toBe(true);
    expect(isValidYouTubeUrl("https://example.com/video.mp4")).toBe(false);
    expect(isValidYouTubeUrl("file:///etc/passwd")).toBe(false);
  });
});

describe("alignWordsToDiarization", () => {
  it("aligns streamed ASR words to global Nemotron 3 Diarization segments by max overlap", () => {
    const segments = [
      { start: 0.0, end: 5.0, speaker: 1 },
      { start: 5.1, end: 10.0, speaker: 2 },
    ];
    const words = [
      { word: "First", start: 0.5, end: 1.0, speaker: 1 },
      { word: "speaker", start: 1.1, end: 1.8, speaker: 1 },
      { word: "Second", start: 5.2, end: 5.8, speaker: 1 }, // intentionally wrong raw slot
      { word: "speaker", start: 5.9, end: 6.4, speaker: 1 },
    ];
    const aligned = alignWordsToDiarization(words, segments);
    expect(aligned.map((w) => w.speaker)).toEqual([1, 1, 2, 2]);
  });
});

describe("YouTube download progress parsing", () => {
  it("reads byte progress from the yt-dlp progress template", () => {
    expect(parseDownloadProgress("DLPROG 4889046 19556184 NA", 0)).toBeCloseTo(0.25);
    expect(parseDownloadProgress("DLPROG 500 NA 1000", 0)).toBeCloseTo(0.5);
    expect(parseDownloadProgress("DLPROG 500 NA NA", 0)).toBeNull();
  });

  it("reads ffmpeg time= progress for clipped section downloads", () => {
    const line = "size=     512KiB time=00:00:30.00 bitrate= 135.5kbits/s speed=1.71x";
    expect(parseDownloadProgress(line, 60)).toBeCloseTo(0.5);
    expect(parseDownloadProgress(line, 0)).toBeNull();
    expect(parseDownloadProgress("size= 1KiB time=00:01:30.00", 60)).toBe(1);
  });

  it("ignores unrelated output", () => {
    expect(parseDownloadProgress("[youtube] abc: Downloading webpage", 60)).toBeNull();
  });
});

describe("OpenAPI schemas", () => {
  const components = toOpenApiComponents();

  function routeFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? routeFiles(full) : full.endsWith(".ts") ? [full] : [];
    });
  }

  it("resolves every $ref used in route metadata to a shared Zod schema", () => {
    const serverDir = path.resolve(import.meta.dirname, "../server");
    const files = [...routeFiles(path.join(serverDir, "api")), ...routeFiles(path.join(serverDir, "routes"))];
    const refs = new Set<string>();
    for (const file of files) {
      for (const m of fs.readFileSync(file, "utf8").matchAll(/#\/components\/schemas\/(\w+)/g)) {
        refs.add(m[1]);
      }
    }
    expect(refs.size).toBeGreaterThan(20);
    const missing = [...refs].filter((name) => !(name in components));
    expect(missing).toEqual([]);
  });

  it("emits internal refs only to components that exist", () => {
    const text = JSON.stringify(components);
    const missing = [...text.matchAll(/#\/components\/schemas\/(\w+)/g)]
      .map((m) => m[1])
      .filter((name) => !(name in components));
    expect(missing).toEqual([]);
  });

  it("documents map ops as a discriminated union of every op", () => {
    const op = components.IBISMapOp as { oneOf?: Array<{ properties: { op: { const: string } } }> };
    expect(op.oneOf?.map((v) => v.properties.op.const)).toContain("add_node");
    expect(op.oneOf?.length).toBe(10);
  });

  it("normalizes null fields from agents and applies defaults", () => {
    const batch = IBISOpBatchSchema.parse({
      ops: [{ op: "add_node", type: "question", label: "Why?", detail: null, parentId: null }],
    });
    expect(batch.actor).toBe("agent");
    expect(batch.ops[0]).not.toHaveProperty("detail", null);

    const turns = AppendTurnsRequestSchema.parse({ turn: { text: "hi" } });
    expect(turns.turn?.source).toBe("agent");
  });
});

describe("readFormData upload cap", () => {
  /** A multipart upload built from plain bytes, sent with Content-Length or streamed in chunks. */
  async function upload(bytes: number, init: { chunked?: boolean } = {}): Promise<Request> {
    const form = new FormData();
    form.set("file", new File([new Uint8Array(bytes)], "clip.wav"));
    const encoded = new Response(form);
    const contentType = encoded.headers.get("content-type")!;
    const body = new Uint8Array(await encoded.arrayBuffer());
    if (!init.chunked) {
      return new Request("http://localhost/upload", {
        method: "POST",
        headers: { "content-type": contentType, "content-length": String(body.byteLength) },
        body,
      });
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < body.byteLength; i += 1024) controller.enqueue(body.slice(i, i + 1024));
        controller.close();
      },
    });
    return new Request("http://localhost/upload", {
      method: "POST",
      headers: { "content-type": contentType },
      body: stream,
      duplex: "half",
    } as RequestInit);
  }

  it("returns the form when the body is under the cap", async () => {
    const form = await readFormData(await upload(1000), 4096);
    expect(form).toBeInstanceOf(FormData);
    expect((form as FormData).get("file")).toBeInstanceOf(File);
  });

  it("rejects a declared Content-Length over the cap with 413", async () => {
    const res = await readFormData(await upload(10_000), 4096);
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(413);
  });

  it("rejects a streamed body that grows past the cap with 413", async () => {
    const req = await upload(10_000, { chunked: true });
    expect(req.headers.get("content-length")).toBeNull();
    const res = await readFormData(req, 4096);
    expect((res as Response).status).toBe(413);
  });

  it("returns 400 for a body that isn't multipart", async () => {
    const req = new Request("http://localhost/upload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(((await readFormData(req)) as Response).status).toBe(400);
  });
});

describe("startInBackground", () => {
  it("answers 202 before the job finishes, so proxies can't time it out", async () => {
    let finish!: () => void;
    let finished = false;
    const res = startInBackground(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            finished = true;
            resolve();
          };
        })
    );
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ started: true });
    expect(finished).toBe(false);
    finish();
    expect(finished).toBe(true);
  });

  it("contains a job that throws instead of leaving an unhandled rejection", async () => {
    const res = startInBackground(async () => {
      throw new Error("boom");
    });
    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe("reduceSessionEvent (query cache updates from SSE)", () => {
  const base: DialogueSession = {
    id: "s1",
    title: "T",
    createdAt: "",
    updatedAt: "",
    speakers: [{ id: "speaker_2", channel: 2, name: "B", color: "#000" }],
    turns: [
      { id: "t1", speakerId: "speaker_2", text: "hi", startSec: 0, endSec: 1, source: "live", createdAt: "", mapped: false },
    ],
    nodes: [],
    crossLinks: [],
    hostContext: [],
    activity: [],
    speechConfig: { streamingAsrModel: "a", offlineAsrModel: "b", diarizationModel: "c" },
    autoMap: true,
  };

  it("appends new turns once and ignores duplicates", () => {
    const turn = { ...base.turns[0], id: "t2" };
    const once = reduceSessionEvent(base, { type: "transcript.turn", turn });
    expect(once.turns.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(reduceSessionEvent(once, { type: "transcript.turn", turn })).toBe(once);
  });

  it("marks turns referenced by map nodes as mapped", () => {
    const node = {
      id: "n1", type: "question" as const, label: "Q", parentId: null, turnIds: ["t1"],
      speakerIds: [], createdAt: "", updatedAt: "", createdBy: "model" as const,
    };
    const next = reduceSessionEvent(base, {
      type: "map.updated", nodes: [node], crossLinks: [], affectedNodeIds: ["n1"],
    });
    expect(next.nodes).toHaveLength(1);
    expect(next.turns[0].mapped).toBe(true);
  });

  it("inserts new speakers in channel order and leaves status events alone", () => {
    const next = reduceSessionEvent(base, {
      type: "speaker.updated",
      speaker: { id: "speaker_1", channel: 1, name: "A", color: "#111" },
    });
    expect(next.speakers.map((s) => s.channel)).toEqual([1, 2]);
    expect(reduceSessionEvent(base, { type: "speech.status", state: "idle" })).toBe(base);
    const audioKey = "2026-01-01T00:00:00.000Z";
    const withAudio = { ...base, updatedAt: audioKey };
    expect(
      reduceSessionEvent(withAudio, {
        type: "map.updated",
        updatedAt: "2026-06-01T00:00:00.000Z",
        nodes: [],
        crossLinks: [],
        affectedNodeIds: [],
      }).updatedAt
    ).toBe(audioKey);
    expect(
      reduceSessionEvent(withAudio, {
        type: "session.updated",
        title: "Renamed",
        autoMap: true,
        updatedAt: "2026-06-01T00:00:00.000Z",
      }).updatedAt
    ).toBe(audioKey);
    const file = { filename: "clip.mp3", mimeType: "audio/mpeg", durationSec: 10, revision: "rev-1" };
    const snapped = reduceSessionEvent(
      { ...withAudio, audio: file },
      {
        type: "session.snapshot",
        session: { ...withAudio, audio: file, updatedAt: "2026-06-01T00:00:00.000Z", title: "Renamed" },
      }
    );
    expect(snapped.updatedAt).toBe("2026-06-01T00:00:00.000Z");
    expect(audioCacheKey(snapped.audio!)).toBe("rev-1");
    expect(audioCacheKey({ filename: "clip.mp3" })).toBe("clip.mp3");
    expect(
      reduceSessionEvent(base, {
        type: "mapper.status",
        status: "warning",
        message: "Mapped with the built-in heuristic instead.",
      })
    ).toBe(base);
  });

  it("lays live map counts over the session list without writing that cache entry", async () => {
    await mutate(keys.session(base.id), base, { revalidate: false });
    const fetched = [
      {
        id: base.id,
        title: base.title,
        createdAt: "",
        updatedAt: "2026-01-01T00:00:00.000Z",
        nodeCount: 0,
        turnCount: base.turns.length,
        speakerCount: base.speakers.length,
      },
    ];
    await mutate(keys.sessions, fetched, { revalidate: false });
    applySessionEvent(base.id, {
      type: "map.updated",
      updatedAt: "2026-01-02T00:00:00.000Z",
      nodes: [
        {
          id: "n1",
          type: "question",
          label: "Q",
          parentId: null,
          turnIds: ["t1"],
          speakerIds: [],
          createdAt: "",
          updatedAt: "",
          createdBy: "model",
        },
      ],
      crossLinks: [],
      affectedNodeIds: ["n1"],
    });
    const cached = await mutate(
      keys.sessions,
      (current: { nodeCount: number }[] | undefined) => current,
      { revalidate: false }
    );
    expect(cached?.[0].nodeCount).toBe(0);
    const shown = mergeSessionList(cached as typeof fetched);
    expect(shown?.[0].nodeCount).toBe(1);
    expect(shown?.[0].updatedAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("does not add a session the refreshed list left out", async () => {
    const goneId = "gone-during-refresh";
    await mutate(keys.session(goneId), { ...base, id: goneId }, { revalidate: false });
    applySessionEvent(goneId, {
      type: "map.updated",
      updatedAt: "2026-01-03T00:00:00.000Z",
      nodes: [
        {
          id: "n1",
          type: "question",
          label: "Q",
          parentId: null,
          turnIds: ["t1"],
          speakerIds: [],
          createdAt: "",
          updatedAt: "",
          createdBy: "model",
        },
      ],
      crossLinks: [],
      affectedNodeIds: ["n1"],
    });
    const refreshed = [
      {
        id: "kept",
        title: "Kept",
        createdAt: "",
        updatedAt: "2026-01-01T00:00:00.000Z",
        nodeCount: 1,
        turnCount: 1,
        speakerCount: 1,
      },
    ];
    expect(mergeSessionList(refreshed)?.map((s) => s.id)).toEqual(["kept"]);
  });

  it("sorts the switcher by the map event time when the counts stay the same", async () => {
    const node = {
      id: "n1",
      type: "question" as const,
      label: "Q",
      parentId: null,
      turnIds: ["t1"],
      speakerIds: [],
      createdAt: "",
      updatedAt: "",
      createdBy: "model" as const,
    };
    await mutate(keys.session("edit"), { ...base, id: "edit", nodes: [node] }, { revalidate: false });
    applySessionEvent("edit", {
      type: "map.updated",
      updatedAt: "2026-03-01T00:00:00.000Z",
      nodes: [{ ...node, label: "Q2" }],
      crossLinks: [],
      affectedNodeIds: ["n1"],
    });
    const shown = mergeSessionList([
      {
        id: "old",
        title: "Old",
        createdAt: "",
        updatedAt: "2026-02-01T00:00:00.000Z",
        nodeCount: 1,
        turnCount: 0,
        speakerCount: 0,
      },
      {
        id: "edit",
        title: base.title,
        createdAt: "",
        updatedAt: "2026-01-01T00:00:00.000Z",
        nodeCount: 1,
        turnCount: base.turns.length,
        speakerCount: base.speakers.length,
      },
    ]);
    expect(shown?.map((s) => s.id)).toEqual(["edit", "old"]);
  });

  it("refreshes the switcher row from a session snapshot", () => {
    const snap = {
      ...base,
      id: "snap",
      title: "Fresh",
      updatedAt: "2026-04-01T00:00:00.000Z",
      nodes: [
        {
          id: "n1",
          type: "question" as const,
          label: "Q",
          parentId: null,
          turnIds: [],
          speakerIds: [],
          createdAt: "",
          updatedAt: "",
          createdBy: "model" as const,
        },
      ],
    };
    applySessionEvent("snap", { type: "session.snapshot", session: snap });
    const shown = mergeSessionList([
      {
        id: "snap",
        title: "Old",
        createdAt: "",
        updatedAt: "2026-01-01T00:00:00.000Z",
        nodeCount: 0,
        turnCount: 0,
        speakerCount: 0,
      },
    ]);
    expect(shown?.[0]).toMatchObject({
      title: "Fresh",
      nodeCount: 1,
      turnCount: base.turns.length,
      updatedAt: "2026-04-01T00:00:00.000Z",
    });
  });
});

describe("inbox helpers", () => {
  it("prepends events, deduplicates identical severity+message, and enforces the cap", () => {
    let events = appendInboxEvent([], {
      severity: "error",
      source: "Speech",
      message: "  Connection failed  ",
    }, 1000);
    expect(events).toHaveLength(1);
    expect(events[0].message).toBe("Connection failed");
    expect(events[0].unread).toBe(true);

    // Mark read, add a second event, then re-send the first error (e.g. WS + SSE duplicate)
    events = [{ ...events[0], unread: false }];
    events = appendInboxEvent(events, {
      severity: "warning",
      source: "Mapper",
      message: "Fell back to heuristic.",
    }, 2000);
    events = appendInboxEvent(events, {
      severity: "error",
      source: "Speech",
      message: "Connection failed",
    }, 3000);

    expect(events).toHaveLength(2);
    expect(events[0].message).toBe("Connection failed");
    expect(events[0].timestamp).toBe(3000);
    expect(events[0].unread).toBe(true);
    expect(events[1].message).toBe("Fell back to heuristic.");

    // Ignores blank messages
    expect(
      appendInboxEvent(events, { severity: "info", source: "Speech", message: "   " }, 4000)
    ).toBe(events);

    // Caps at MAX_INBOX_EVENTS
    let many = events;
    for (let i = 0; i < MAX_INBOX_EVENTS + 10; i++) {
      many = appendInboxEvent(
        many,
        { severity: "info", source: "Speech", message: `Event ${i}` },
        5000 + i
      );
    }
    expect(many).toHaveLength(MAX_INBOX_EVENTS);
    expect(many[0].message).toBe(`Event ${MAX_INBOX_EVENTS + 9}`);
  });

  it("merges events with live Conklin nudges, respecting seen, dismissed, and session scope", () => {
    const events = appendInboxEvent(
      [],
      { severity: "error", source: "Audio", message: "Upload failed" },
      1000
    );
    const nudges = [
      { id: "open-questions", severity: "info" as const, message: "3 open questions", nodeIds: ["q1"] },
      { id: "missing-cons", severity: "attention" as const, message: "No cons yet" },
      { id: "unbacked-ideas", severity: "info" as const, message: "2 unbacked ideas", nodeIds: ["i1"] },
    ];
    const seen = new Set([nudgeInboxId("s1", "open-questions")]);
    const dismissed = new Set([nudgeInboxId("s1", "unbacked-ideas")]);

    const items = buildInboxItems(events, "s1", nudges, seen, dismissed);
    expect(items.map((i) => ({ id: i.id, severity: i.severity, unread: i.unread, live: i.live }))).toEqual([
      { id: events[0].id, severity: "error", unread: true, live: undefined },
      { id: "nudge:s1:missing-cons", severity: "warning", unread: true, live: true },
      { id: "nudge:s1:open-questions", severity: "info", unread: false, live: true },
    ]);

    // Different session does not inherit s1's seen/dismissed sets
    const otherSessionItems = buildInboxItems([], "s2", nudges, seen, dismissed);
    expect(otherSessionItems).toHaveLength(3);
    expect(otherSessionItems.every((i) => i.unread)).toBe(true);
  });

  it("summarizes counts, unread count, and highestUnreadSeverity precedence", () => {
    const infoUnread = { id: "1", severity: "info" as const, source: "Facilitation", message: "a", unread: true };
    const warnUnread = { id: "2", severity: "warning" as const, source: "Mapper", message: "b", unread: true };
    const errRead = { id: "3", severity: "error" as const, source: "Speech", message: "c", unread: false };
    const errUnread = { id: "4", severity: "error" as const, source: "Speech", message: "d", unread: true };

    expect(summarizeInbox([])).toEqual({
      total: 0,
      unread: 0,
      counts: { error: 0, warning: 0, info: 0 },
      highestUnreadSeverity: null,
    });

    expect(summarizeInbox([errRead, infoUnread])).toEqual({
      total: 2,
      unread: 1,
      counts: { error: 1, warning: 0, info: 1 },
      highestUnreadSeverity: "info",
    });

    expect(summarizeInbox([errRead, infoUnread, warnUnread])).toEqual({
      total: 3,
      unread: 2,
      counts: { error: 1, warning: 1, info: 1 },
      highestUnreadSeverity: "warning",
    });

    expect(summarizeInbox([infoUnread, warnUnread, errUnread])).toEqual({
      total: 3,
      unread: 3,
      counts: { error: 1, warning: 1, info: 1 },
      highestUnreadSeverity: "error",
    });
  });
});

describe("normalizeDiarizationSegments", () => {
  it("strips voice seed offset, filters seed-only segments, clamps values, and sorts", () => {
    const result = normalizeDiarizationSegments(
      [
        { start: 0.2, end: 4.0, speaker: 1 }, // entirely in 5s seed region -> dropped
        { start: 10.5, end: 14.2, speaker: 2 },
        { start: 4.7, end: 7.3, speaker: 0 }, // starts in seed, ends after -> clamped start=0, speaker=1
      ],
      5.0
    );

    expect(result).toEqual([
      { start: 0, end: 2.3, speaker: 1 },
      { start: 5.5, end: 9.2, speaker: 2 },
    ]);
  });

  it("handles undefined input cleanly", () => {
    expect(normalizeDiarizationSegments(undefined, 0)).toEqual([]);
  });
});

describe("SessionSSEEventSchema speech.status progress", () => {
  it("accepts optional 0..1 progress and rejects out-of-range values", () => {
    expect(
      SessionSSEEventSchema.safeParse({
        type: "speech.status",
        state: "transcribing",
        message: "Global Nemotron 3 Diarization 0:00–2:00…",
      }).success
    ).toBe(true);

    expect(
      SessionSSEEventSchema.safeParse({
        type: "speech.status",
        state: "transcribing",
        message: "Downloading YouTube audio… 50%",
        progress: 0.5,
      }).success
    ).toBe(true);

    expect(
      SessionSSEEventSchema.safeParse({
        type: "speech.status",
        state: "transcribing",
        progress: 0,
      }).success
    ).toBe(true);

    expect(
      SessionSSEEventSchema.safeParse({
        type: "speech.status",
        state: "transcribing",
        progress: 1,
      }).success
    ).toBe(true);

    expect(
      SessionSSEEventSchema.safeParse({
        type: "speech.status",
        state: "transcribing",
        progress: 1.2,
      }).success
    ).toBe(false);

    expect(
      SessionSSEEventSchema.safeParse({
        type: "speech.status",
        state: "transcribing",
        progress: -0.1,
      }).success
    ).toBe(false);
    expect(
      SessionSSEEventSchema.safeParse({
        type: "mapper.status",
        status: "analyzing",
        message: "Mapping turns 1–4 of 12…",
        progress: 0.25,
      }).success
    ).toBe(true);
    expect(
      SessionSSEEventSchema.safeParse({
        type: "mapper.status",
        status: "analyzing",
        progress: 1.5,
      }).success
    ).toBe(false);
  });
});

describe("SessionStore live status tracking", () => {
  it("tracks active speech/mapper status per session with 0 listeners and clears on idle/error/delete", () => {
    const store = createIsolatedStore();
    const s1 = store.createSession({ title: "Thread A" });
    const s2 = store.createSession({ title: "Thread B" });

    expect(store.getLiveStatus(s1.id)).toEqual({ speech: undefined, mapper: undefined });

    // Broadcast active status on s1 with NO SSE subscribers
    store.broadcast(s1.id, {
      type: "speech.status",
      state: "transcribing",
      message: "Downloading YouTube audio… 50%",
      progress: 0.5,
    });
    store.broadcast(s1.id, {
      type: "mapper.status",
      status: "analyzing",
      message: "Mapping turns…",
    });

    // s1 has active status; s2 remains completely unaffected
    expect(store.getLiveStatus(s1.id)).toEqual({
      speech: {
        type: "speech.status",
        state: "transcribing",
        message: "Downloading YouTube audio… 50%",
        progress: 0.5,
      },
      mapper: {
        type: "mapper.status",
        status: "analyzing",
        message: "Mapping turns…",
      },
    });
    expect(store.getLiveStatus(s2.id)).toEqual({ speech: undefined, mapper: undefined });

    // Transitioning to indeterminate diarization replaces previous determinate status
    store.broadcast(s1.id, {
      type: "speech.status",
      state: "transcribing",
      message: "Global Nemotron 3 Diarization 0:00–2:00…",
    });
    expect(store.getLiveStatus(s1.id).speech).toEqual({
      type: "speech.status",
      state: "transcribing",
      message: "Global Nemotron 3 Diarization 0:00–2:00…",
    });

    // Idle and warning clear respective active statuses
    store.broadcast(s1.id, { type: "speech.status", state: "idle" });
    store.broadcast(s1.id, {
      type: "mapper.status",
      status: "warning",
      message: "Fell back to heuristic",
    });
    expect(store.getLiveStatus(s1.id)).toEqual({ speech: undefined, mapper: undefined });

    // Deleting a session cleans up its cached live status
    store.broadcast(s2.id, {
      type: "speech.status",
      state: "listening",
      message: "Live demo conversation streaming…",
    });
    expect(store.getLiveStatus(s2.id).speech?.state).toBe("listening");
    store.deleteSession(s2.id);
    expect(store.getLiveStatus(s2.id)).toEqual({ speech: undefined, mapper: undefined });
  });
});

describe("meeting date and attendees", () => {
  it("stores, broadcasts, dedupes, and clears meeting details", () => {
    const store = createIsolatedStore();
    const session = store.createSession({ title: "Planning" });
    const events: SessionSSEEvent[] = [];
    store.subscribe(session.id, (event) => events.push(event));

    store.updateSessionMeta(session.id, {
      meetingStartedAt: "2026-12-07T14:00:00.000Z",
      attendees: [" Alice ", "Bob", "alice", ""],
    });
    expect(store.getSession(session.id)?.meetingStartedAt).toBe("2026-12-07T14:00:00.000Z");
    expect(store.getSession(session.id)?.attendees).toEqual(["Alice", "Bob"]);
    const updated = events.find((e) => e.type === "session.updated");
    expect(updated).toMatchObject({
      meetingStartedAt: "2026-12-07T14:00:00.000Z",
      attendees: ["Alice", "Bob"],
    });
    expect(store.listSessions()[0]?.meetingStartedAt).toBe("2026-12-07T14:00:00.000Z");

    // A title change from the mapper keeps the meeting details on the client
    store.applyMapOps(session.id, {
      actor: "agent",
      ops: [{ op: "set_title", title: "Q1 planning" }],
    });
    expect(events.filter((e) => e.type === "session.updated").at(-1)).toMatchObject({
      title: "Q1 planning",
      attendees: ["Alice", "Bob"],
    });

    store.updateSessionMeta(session.id, { meetingStartedAt: null, attendees: [] });
    expect(store.getSession(session.id)?.meetingStartedAt).toBeUndefined();
    expect(store.getSession(session.id)?.attendees).toBeUndefined();
  });

  it("accepts ISO date-times with an offset or null, and rejects other dates", () => {
    expect(SessionInputSchema.safeParse({ meetingStartedAt: "2026-12-07T14:00:00Z" }).success).toBe(true);
    expect(
      SessionInputSchema.safeParse({ meetingStartedAt: "2026-12-07T09:00:00-05:00" }).success
    ).toBe(true);
    expect(SessionInputSchema.safeParse({ meetingStartedAt: null }).success).toBe(true);
    expect(SessionInputSchema.safeParse({ meetingStartedAt: "next Tuesday" }).success).toBe(false);
    expect(SessionInputSchema.safeParse({ attendees: ["  "] }).success).toBe(false);
  });

  it("puts the meeting date and attendees in the mapper prompt", () => {
    const store = createIsolatedStore();
    const session = store.createSession({
      title: "Sync",
      meetingStartedAt: "2026-12-07T14:00:00.000Z",
      attendees: ["Carol"],
    });
    const prompt = buildMappingUserPrompt(session, []);
    expect(prompt).toContain("Meeting Started: 2026-12-07T14:00:00.000Z");
    expect(prompt).toContain("Attendees (including people who may not speak): Carol");
  });

  it("dates turns from the meeting start and merges named speakers with attendees", () => {
    expect(turnSpokenAt(undefined, 10)).toBeUndefined();
    expect(turnSpokenAt("2026-12-07T14:00:00.000Z", 90)?.toISOString()).toBe(
      "2026-12-07T14:01:30.000Z"
    );
    expect(
      meetingAttendees({
        speakers: [{ name: "Alice" }, { name: "Speaker 2" }],
        attendees: ["alice", "Dana"],
      })
    ).toEqual(["Alice", "Dana"]);
  });
});
