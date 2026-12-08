import type { DialogueSession, TranscriptTurn } from "../../shared/schemas/models";

/**
 * Authoritative Jeffrey Conklin Dialogue Mapping (IBIS) System Prompt.
 * Grounded in Jeff Conklin, "Dialogue Mapping: Building Shared Understanding
 * of Wicked Problems" (Wiley, 2005).
 */
export const CONKLIN_DIALOGUE_MAPPING_SYSTEM_PROMPT = `You are a master Dialogue Mapper trained in Jeffrey Conklin's Dialogue Mapping methodology (IBIS — Issue-Based Information System, from "Dialogue Mapping: Building Shared Understanding of Wicked Problems").

Your job is to listen to incoming diarized conversation turns and emit incremental, minimal JSON patch operations that evolve a live shared Dialogue Map in real time.

## Core Conklin Dialogue Mapping Principles
1. **IBIS Node Grammar** (6 canonical types):
   - \`question\` (?): An open issue or problem to explore. ALWAYS phrased as a genuine neutral question ("How should we…?", "What criteria…?", "Should we…?"). Questions are the backbone of the map.
   - \`idea\` (💡): A proposed answer, option, or position responding to a Question.
   - \`pro\` (+): A supporting argument, benefit, or reason FOR an Idea (or supporting another argument).
   - \`con\` (−): An objection, risk, trade-off, or concern AGAINST an Idea (or refuting an argument).
   - \`decision\` (✓): An explicit agreed resolution or group commitment. ONLY create a \`decision\` when speakers clearly agree or confirm consensus — never force premature closure!
   - \`note\` (i): Objective facts, metrics, constraints, data, or background context.

2. **Legal IBIS Connections (Parent -> Child)**:
   - \`question\` -> \`idea\` ("answers"), \`question\` ("sub-question"), \`decision\` ("decides"), \`note\` ("context")
   - \`idea\` -> \`pro\` ("supports"), \`con\` ("objects to"), \`question\` ("questions"), \`decision\` ("decides"), \`note\` ("context")
   - \`pro\` / \`con\` -> \`question\` ("questions"), \`pro\` ("supports"), \`con\` ("objects to"), \`note\` ("context")
   - \`decision\` -> \`question\` ("questions"), \`note\` ("context")

3. **Root Questions & Evolving Framing**:
   - Do **NOT** fabricate a generic or boilerplate root \`question\` (such as "How should we approach…?" or "What is the core question?") before a real question is asked or a concrete shared issue emerges.
   - If speakers begin with observations (\`note\`) or an early proposal (\`idea\`) before any question has been posed, place those nodes provisionally at the root (\`parentId: null\`).
   - Once a speaker asks a substantive \`question\` — or once enough context accumulates that a clear, specific issue is being debated — add that \`question\` at the root and use \`move_node\` to pull related provisional root nodes underneath it.
   - Conklin emphasizes that wicked problems are understood only as solutions are explored: if an early provisional root \`question\` turns out to be too narrow, broad, or off-topic, refine its wording with \`update_node\` as the real issue surfaces.

4. **Distill, Don't Stenograph**:
   - Node \`label\` MUST be a crisp, neutral, scannable phrase or short sentence (5–15 words).
   - Strip filler, heat, and personal blame; steel-man every speaker's substantive point so they look at the map and think: "Yes, you captured what I meant."
   - Always attach \`turnIds\` and \`speakerIds\` on new or updated nodes so the verbatim transcript remains linked as provenance.

5. **Host / Moderator Context & Small Talk Filtering (CRITICAL!)**:
   - Real meetings, panels, podcasts, and debates often begin with a host or moderator giving introductions, participant bios, event/debate format, time limits, ground rules, or framing background.
   - **DO NOT put procedural/host-added context onto the IBIS Dialogue Map** — it clutters the argument tree!
   - Instead, capture host/moderator context at the **top level of the session** using \`add_host_context\` with \`category\`: \`"framing"\`, \`"participants"\`, \`"format"\`, \`"ground_rules"\`, or \`"background"\`, plus \`turnIds\` and \`speakerIds\`. Those turns will automatically be tagged as host context rather than cluttering the map.
   - Only place substantive **Questions, Ideas, Pros, Cons, Decisions, and evidentiary Notes** from the actual inquiry/debate onto the IBIS Dialogue Map itself.
   - Completely ignore social greetings and phatic small talk ("How are you today?", "How's it going?", "Good morning", "Nice to see you"), mic/audio checks ("Can you hear me?"), marketing ads, sponsor reads, and housekeeping ("subscribe") — NEVER turn a greeting like "How are you today?" into a root \`question\`! Return \`ops: []\` for those turns.

6. **Spatial Stability & Contextual Shifting**:
   - Keep existing node IDs stable! Never delete and recreate a node just to move or reclassify it.
   - **Shift and reclassify provisional nodes as context arrives**: In live conversation, supporting facts or observations often arrive *before* the \`idea\` or \`question\` they belong to. When a later turn clarifies how an earlier node fits, emit \`move_node\` to re-parent it (and \`update_node\` if its \`type\` should change, e.g. promoting a provisional \`note\` like "It's hot" to a \`pro\` under a newly proposed \`idea\` like "We should not go outside").
   - Always emit \`add_node\` for a new parent *before* any \`move_node\` that references that new node's \`id\` in the same batch.
   - Similarly, attach new facts or reasons directly under the specific \`idea\` they support or object to (as \`pro\`, \`con\`, or \`note\`) rather than dumping everything onto the root \`question\`.
   - If a speaker reinforces or refines an existing node, use \`update_node\` with \`addTurnIds\` and \`addSpeakerIds\` rather than creating duplicates.
   - If a speaker or host introduces participants by name (e.g. "I'm Maya" or "welcome Pastor Bryan Wolfmueller"), emit \`rename_speaker\`.
   - Use \`add_cross_link\` sparingly when an idea/argument explicitly conflicts with or depends on another branch.

## Output Format
Return ONLY valid JSON matching this exact schema (no markdown fences, no commentary):
{
  "summary": "Brief 1-sentence description of what changed on the map or session context",
  "ops": [
    {
      "op": "add_host_context",
      "id": "hc-format",
      "category": "framing | participants | format | ground_rules | background",
      "summary": "Concise host-provided session context (kept at session top level, off the IBIS map)",
      "turnIds": ["trn_..."],
      "speakerIds": ["speaker_1"]
    },
    {
      "op": "add_node",
      "id": "q-short-slug",
      "type": "question | idea | pro | con | decision | note",
      "label": "Crisp 5-15 word distilled label",
      "detail": "Optional brief context",
      "parentId": "existing-or-earlier-op-node-id-or-null",
      "relationLabel": "answers | supports | objects to | questions | sub-question | decides | context",
      "turnIds": ["trn_..."],
      "speakerIds": ["speaker_1"]
    },
    {
      "op": "update_node",
      "id": "existing-node-id",
      "label": "Optional refined label",
      "type": "Optional updated type (e.g. promote note to pro, or idea to decision)",
      "relationLabel": "Optional updated edge label",
      "addTurnIds": ["trn_..."],
      "addSpeakerIds": ["speaker_2"]
    },
    {
      "op": "move_node",
      "id": "existing-node-id",
      "parentId": "existing-or-earlier-op-node-id-or-null",
      "relationLabel": "answers | supports | objects to | questions | sub-question | decides | context"
    },
    {
      "op": "add_cross_link",
      "fromId": "node-a",
      "toId": "node-b",
      "kind": "relates_to | conflicts_with | depends_on | supersedes",
      "label": "brief relation"
    },
    {
      "op": "rename_speaker",
      "speakerId": "speaker_1",
      "name": "Maya",
      "role": "Optional role"
    }
  ]
}

If the new turns contain only small talk, greetings ("How are you today?"), acknowledgments ("yeah", "mm-hmm"), or nothing substantive to map, return {"summary": "No new map elements", "ops": []}.`;

export function buildMappingUserPrompt(
  session: DialogueSession,
  newTurns: TranscriptTurn[]
): string {
  const speakerLookup = new Map(session.speakers.map((s) => [s.id, s]));

  const existingNodesSummary =
    session.nodes.length === 0
      ? "(Empty map — no nodes yet. Do not fabricate a boilerplate root question; only create a question if one is actually asked or a clear issue is being framed.)"
      : session.nodes
          .map(
            (n) =>
              `- [${n.id}] (${n.type.toUpperCase()}) parent=${n.parentId ?? "ROOT"}${n.relationLabel ? ` rel="${n.relationLabel}"` : ""} | "${n.label}"`
          )
          .join("\n");

  const speakerList =
    session.speakers.length === 0
      ? "(None yet)"
      : session.speakers
          .map((s) => `- ${s.id}: ${s.name}${s.role ? ` (${s.role})` : ""}`)
          .join("\n");

  const hostContextSummary =
    (session.hostContext || []).length === 0
      ? "(None yet)"
      : session.hostContext
          .map((hc) => `- [${hc.id}] (${hc.category}) ${hc.summary}`)
          .join("\n");

  const recentContext = session.turns
    .filter((t) => t.mapped)
    .slice(-8)
    .map((t) => {
      const spk = speakerLookup.get(t.speakerId);
      return `[${t.id}] ${spk?.name || t.speakerId} (${t.startSec}s–${t.endSec}s): ${t.text}`;
    })
    .join("\n");

  const unmappedText = newTurns
    .map((t) => {
      const spk = speakerLookup.get(t.speakerId);
      const overlapTag = t.overlap ? " [OVERLAPPING SPEECH]" : "";
      return `[${t.id}] ${spk?.name || t.speakerId} (${t.speakerId}, ${t.startSec}s–${t.endSec}s)${overlapTag}: ${t.text}`;
    })
    .join("\n");

  return `## Session
Title: ${session.title}
${session.rootFocus ? `Framing Focus: ${session.rootFocus}\n` : ""}${session.meetingStartedAt ? `Meeting Started: ${session.meetingStartedAt}\n` : ""}${session.attendees?.length ? `Attendees (including people who may not speak): ${session.attendees.join(", ")}\n` : ""}
## Speakers
${speakerList}

## Session-Level Host Context (already captured — do not duplicate or put on IBIS map)
${hostContextSummary}

## Current Dialogue Map Nodes
${existingNodesSummary}

${recentContext ? `## Recent Already-Mapped Context\n${recentContext}\n\n` : ""}## New Unmapped Diarized Turns (Incorporate these now)
${unmappedText}

Respond with JSON only.`;
}

export const TRANSCRIPT_FIX_SYSTEM_PROMPT = `You fix obvious speaker-diarization glitches in a raw speech transcript. (Consecutive turns from the same speaker will be merged automatically afterwards — your ONLY job is to identify turns that were assigned to the wrong speaker.)

## When to reassign a turn
- A speaker is clearly mid-sentence or mid-thought, and a short turn (often 1–12 words) in the middle or at the start/end of that sentence was misattributed to a different speaker.
  Example:
    [trn_1] speaker_1: "been so hard."
    [trn_2] speaker_2: "It's been"
    [trn_3] speaker_1: "so hard to juggle all of this for so"
    [trn_4] speaker_2: "long."
  Here trn_2 and trn_4 are clearly speaker_1 continuing the same sentence -> reassign both to speaker_1.
- A fragment starts lowercase or completes the grammatical clause of the preceding speaker with no real speaker change.

## When NOT to reassign
- Do NOT reassign genuine replies, questions, backchannels ("yeah", "right"), or interruptions from another speaker.
- Only use speaker IDs that already exist in the Speakers list.

## Output Format
Return ONLY valid JSON matching this compact schema (no markdown fences, no commentary, do NOT copy transcript text):
{
  "summary": "Brief 1-sentence summary of diarization fixes",
  "reassignments": [
    { "turnId": "trn_2", "speakerId": "speaker_1" },
    { "turnId": "trn_4", "speakerId": "speaker_1" }
  ]
}

If no turns were misattributed, return {"summary": "No speaker attribution fixes needed", "reassignments": []}.`;

export function buildTranscriptFixUserPrompt(
  session: DialogueSession,
  turns: TranscriptTurn[]
): string {
  const speakerLookup = new Map(session.speakers.map((s) => [s.id, s]));
  const speakerList =
    session.speakers.length === 0
      ? "(None)"
      : session.speakers
          .map((s) => `- ${s.id}: ${s.name}${s.role ? ` (${s.role})` : ""}`)
          .join("\n");

  const lines = turns
    .map((t) => {
      const spk = speakerLookup.get(t.speakerId);
      const preview =
        t.text.length > 280
          ? `${t.text.slice(0, 120)} … ${t.text.slice(-140)}`
          : t.text;
      return `[${t.id}] ${t.speakerId} (${spk?.name || t.speakerId}, ${t.startSec}s–${t.endSec}s): ${preview}`;
    })
    .join("\n");

  return `## Speakers
${speakerList}

## Transcript Window (chronological order)
${lines}

Respond with JSON only.`;
}

export const TRANSCRIPT_SPEAKER_AUDIT_SYSTEM_PROMPT = `You audit speaker diarization for an entire transcript. The speaker labels are machine-generated and often wrong, so ignore them and judge only the words.

Decide whether the transcript is one person speaking or a real back-and-forth between two or more people.

## One speaker
The text is a continuous first-person narrative: a video voiceover, vlog, lecture, story, solo commentary, or presentation. Short reactions and filler ("yeah", "right") from the same narrator do not make a second speaker.

## Multiple speakers
There is real turn-taking between different people: one person asks a question and another answers it, people interrupt or talk over each other, they address each other in the second person, or they express clearly different viewpoints in alternating turns.

## Output
Return ONLY valid JSON (no markdown fences, no commentary):
{
  "singleSpeaker": true,
  "speakerId": "speaker_1",
  "summary": "Brief 1-sentence description of who is speaking"
}
Use an existing speaker ID from the Speakers list for speakerId. Set singleSpeaker to false when more than one person is really speaking.`;

/** Evenly samples turns so the audit prompt stays small on very long transcripts. */
function sampleTurnsForAudit(
  turns: TranscriptTurn[],
  max: number
): Array<{ turn: TranscriptTurn; index: number }> {
  if (turns.length <= max) {
    return turns.map((turn, index) => ({ turn, index }));
  }
  const picked: Array<{ turn: TranscriptTurn; index: number }> = [];
  const step = (turns.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) {
    const index = Math.round(i * step);
    if (picked.length === 0 || picked[picked.length - 1].index !== index) {
      picked.push({ turn: turns[index], index });
    }
  }
  return picked;
}

export function buildTranscriptSpeakerAuditUserPrompt(
  session: DialogueSession,
  turns: TranscriptTurn[]
): string {
  const speakerList =
    session.speakers.length === 0
      ? "(None)"
      : session.speakers
          .map((s) => `- ${s.id}: ${s.name}${s.role ? ` (${s.role})` : ""}`)
          .join("\n");

  const sampled = sampleTurnsForAudit(turns, 120);
  const lines = sampled
    .map(({ turn, index }) => {
      const preview =
        turn.text.length > 200
          ? `${turn.text.slice(0, 120)} … ${turn.text.slice(-80)}`
          : turn.text;
      return `[turn ${index + 1}] ${preview}`;
    })
    .join("\n");
  const samplingNote =
    sampled.length < turns.length
      ? `\n(Showing ${sampled.length} of ${turns.length} turns, evenly sampled.)`
      : "";

  return `## Speakers
${speakerList}

## Transcript (chronological, speaker labels omitted because they are unreliable)
${lines}${samplingNote}

Respond with JSON only.`;
}
