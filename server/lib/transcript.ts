export type ParsedTranscriptFormat = "vtt" | "srt" | "json" | "text";

export interface ParsedTranscriptTurn {
  speakerChannel: number;
  speakerName?: string;
  text: string;
  startSec?: number;
  endSec?: number;
  source: "file";
}

export interface ParsedTranscriptResult {
  format: ParsedTranscriptFormat;
  turns: ParsedTranscriptTurn[];
}

const TIMESTAMP_PATTERN = "(?:\\d{1,2}:)?\\d{1,2}:\\d{2}(?:[.,]\\d{1,3})?";
const CUE_TIMING_RE = new RegExp(
  `^(${TIMESTAMP_PATTERN})\\s*-->\\s*(${TIMESTAMP_PATTERN})(?:\\s+.*)?$`
);

/** Parses `HH:MM:SS.mmm`, `MM:SS.mmm`, `MM:SS,mmm`, or `MM:SS` into seconds. */
function parseTimestamp(raw: string): number | undefined {
  const clean = raw.trim().replace(",", ".");
  const parts = clean.split(":");
  if (parts.length < 2 || parts.length > 3) return undefined;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  const sec =
    parts.length === 3
      ? nums[0] * 3600 + nums[1] * 60 + nums[2]
      : nums[0] * 60 + nums[1];
  return Number(sec.toFixed(2));
}

function stripMarkup(text: string): string {
  return text
    .replace(/<\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}>/g, "")
    .replace(/<\/?(?:c|i|b|u|v|lang|ruby|rt|font|span)[^>]*>/gi, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

const NON_SPEAKER_PREFIXES = new Set([
  "http",
  "https",
  "mailto",
  "ftp",
  "note",
  "warning",
  "tip",
  "summary",
  "topic",
  "date",
  "time",
  "title",
  "transcript",
]);

function normalizeSpeakerName(raw: string): string | null {
  const clean = raw
    .replace(/^\*+|\*+$/g, "")
    .replace(/^[-•]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean || clean.length > 40) return null;
  // Require uppercase start (or generic "speaker N") so lowercase prose before colons isn't misread as a speaker
  if (!/^[A-Z]/.test(clean) && !/^speaker\s+\d+$/i.test(clean)) return null;
  if (/^\d+$/.test(clean)) return null;
  if (clean.split(/\s+/).length > 4) return null;
  if (NON_SPEAKER_PREFIXES.has(clean.toLowerCase())) return null;
  return clean;
}

class SpeakerRegistry {
  private nameToChannel = new Map<string, number>();
  private nextChannel = 1;

  resolve(rawName?: string): { speakerChannel: number; speakerName?: string } {
    if (!rawName) return { speakerChannel: 1 };
    const clean = rawName.trim();
    const generic = clean.match(/^speaker\s+(\d+)$/i);
    if (generic) {
      const ch = Math.max(1, Number(generic[1]));
      this.nextChannel = Math.max(this.nextChannel, ch + 1);
      return { speakerChannel: ch };
    }
    const key = clean.toLowerCase();
    let ch = this.nameToChannel.get(key);
    if (!ch) {
      ch = this.nextChannel++;
      this.nameToChannel.set(key, ch);
    }
    return { speakerChannel: ch, speakerName: clean };
  }
}

interface RawCue {
  speakerName?: string;
  text: string;
  startSec?: number;
  endSec?: number;
}

function extractInlineSpeaker(text: string): { speakerName?: string; text: string } {
  // VTT voice span: `<v Alice>Hello</v>` or `<v.loud Alice>Hello`
  const vttVoice = text.match(/^<v(?:\.[^>\s]+)?\s+([^>]+)>([\s\S]*)$/i);
  if (vttVoice) {
    const speakerName = normalizeSpeakerName(vttVoice[1]);
    const body = stripMarkup(vttVoice[2]);
    if (speakerName && body) return { speakerName, text: body };
  }

  const stripped = stripMarkup(text);
  // `Alice: Hello` or `[Alice] Hello`
  const colonMatch = stripped.match(/^([^:]{1,40}):\s+(.+)$/);
  if (colonMatch) {
    const speakerName = normalizeSpeakerName(colonMatch[1]);
    if (speakerName) {
      return { speakerName, text: colonMatch[2].trim() };
    }
  }
  const bracketMatch = stripped.match(/^\[([^\]]{1,40})\]\s+(.+)$/);
  if (bracketMatch) {
    const speakerName = normalizeSpeakerName(bracketMatch[1]);
    if (speakerName) {
      return { speakerName, text: bracketMatch[2].trim() };
    }
  }
  return { text: stripped };
}

function mergeCaptionCues(cues: RawCue[]): RawCue[] {
  const merged: RawCue[] = [];
  for (const cue of cues) {
    if (!cue.text) continue;
    const prev = merged[merged.length - 1];
    if (prev) {
      // Deduplicate rolling caption overlaps (common in YouTube auto-generated VTT)
      if (prev.text === cue.text) {
        if (cue.endSec !== undefined) prev.endSec = cue.endSec;
        continue;
      }
      const sameSpeaker =
        (prev.speakerName ?? "").toLowerCase() === (cue.speakerName ?? "").toLowerCase();
      const gap =
        prev.endSec !== undefined && cue.startSec !== undefined
          ? cue.startSec - prev.endSec
          : 0;
      const prevEndsSentence = /[.?!]["')\]]*$/.test(prev.text);
      const combinedLen = prev.text.length + 1 + cue.text.length;
      if (sameSpeaker && gap <= 1.5 && combinedLen <= 320 && !prevEndsSentence) {
        prev.text = `${prev.text} ${cue.text}`;
        if (cue.endSec !== undefined) prev.endSec = cue.endSec;
        continue;
      }
    }
    merged.push({ ...cue });
  }
  return merged;
}

function parseCues(input: string, isVtt: boolean): RawCue[] {
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  const cues: RawCue[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) {
      i++;
      continue;
    }
    if (
      isVtt &&
      (line.startsWith("WEBVTT") ||
        line.startsWith("NOTE") ||
        line.startsWith("STYLE") ||
        line.startsWith("REGION") ||
        /^(?:Kind|Language):/i.test(line))
    ) {
      // Skip metadata/header block until blank line
      i++;
      while (i < lines.length && lines[i].trim() !== "") i++;
      continue;
    }

    let timingMatch = line.match(CUE_TIMING_RE);
    if (!timingMatch && i + 1 < lines.length) {
      // Optional cue index/identifier line before timing
      const nextMatch = lines[i + 1].trim().match(CUE_TIMING_RE);
      if (nextMatch) {
        i++;
        timingMatch = nextMatch;
      }
    }

    if (!timingMatch) {
      i++;
      continue;
    }

    const startSec = parseTimestamp(timingMatch[1]);
    const endSec = parseTimestamp(timingMatch[2]);
    i++;

    const textLines: string[] = [];
    while (i < lines.length && lines[i].trim() !== "") {
      textLines.push(lines[i].trim());
      i++;
    }

    const joined = textLines.join(" ").trim();
    if (!joined) continue;
    const { speakerName, text } = extractInlineSpeaker(joined);
    if (!text) continue;
    cues.push({ speakerName, text, startSec, endSec });
  }

  return mergeCaptionCues(cues);
}

function parseJsonTranscript(input: string): RawCue[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return null;
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { turns?: unknown }).turns)
      ? (parsed as { turns: unknown[] }).turns
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { segments?: unknown }).segments)
        ? (parsed as { segments: unknown[] }).segments
        : null;

  if (!list) return null;

  // Build speaker lookup if this is a Dialogger session bundle export
  const speakerLookup = new Map<string, string>();
  if (
    parsed &&
    typeof parsed === "object" &&
    Array.isArray((parsed as { speakers?: unknown }).speakers)
  ) {
    for (const s of (parsed as { speakers: Array<{ id?: unknown; name?: unknown }> }).speakers) {
      if (typeof s?.id === "string" && typeof s?.name === "string" && s.name.trim()) {
        speakerLookup.set(s.id, s.name.trim());
      }
    }
  }

  const cues: RawCue[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawText =
      typeof rec.text === "string"
        ? rec.text
        : typeof rec.utterance === "string"
          ? rec.utterance
          : typeof rec.content === "string"
            ? rec.content
            : "";
    const text = rawText.trim();
    if (!text) continue;

    const rawSpeaker =
      typeof rec.speakerName === "string"
        ? rec.speakerName
        : typeof rec.speaker === "string"
          ? rec.speaker
          : typeof rec.speakerId === "string"
            ? speakerLookup.get(rec.speakerId) || rec.speakerId.replace(/^speaker_(\d+)$/i, "Speaker $1")
            : undefined;

    const toSec = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isFinite(v) && v >= 0
        ? Number(v.toFixed(2))
        : typeof v === "string"
          ? parseTimestamp(v)
          : undefined;

    cues.push({
      speakerName: rawSpeaker?.trim() || undefined,
      text,
      startSec: toSec(rec.startSec ?? rec.start ?? rec.timestamp),
      endSec: toSec(rec.endSec ?? rec.end),
    });
  }
  return cues;
}

// Header line for two-line Otter/Zoom/Teams format: `Alice  0:12` or `00:01:23 Alice`
const SPEAKER_THEN_TS_HEADER = new RegExp(
  `^([A-Za-z][^:\\n]{0,38}?)\\s+(?:\\[|\\()?(${TIMESTAMP_PATTERN})(?:\\]|\\))?$`
);
const TS_THEN_SPEAKER_HEADER = new RegExp(
  `^(?:\\[|\\()?(${TIMESTAMP_PATTERN})(?:\\]|\\))?\\s+(?:[-–—]\\s*)?([A-Za-z][^:\\n]{0,38})$`
);

// Single-line patterns with optional timestamps and speakers
const DIALOGGER_MD_TURN = new RegExp(
  `^(?:[-*]\\s+)?\\*\\*([^*]{1,40})\\*\\*\\s*\\[(${TIMESTAMP_PATTERN})(?:\\s*[–-]\\s*(${TIMESTAMP_PATTERN}))?\\](?:\\s*_\\([^)]*\\)_)?\\s*:\\s*(.+)$`
);
const TS_RANGE_TEXT = new RegExp(
  `^(?:\\[|\\()?(?:(${TIMESTAMP_PATTERN})\\s*(?:-|–|—|-->)\\s*(${TIMESTAMP_PATTERN})|(${TIMESTAMP_PATTERN}))(?:\\]|\\))?\\s*(?:[-–—:]\\s*)?(.+)$`
);
const SPEAKER_TS_COLON = new RegExp(
  `^([^:\\[\\]()]{1,40})\\s+(?:\\[|\\()(${TIMESTAMP_PATTERN})(?:\\s*[–-]\\s*(${TIMESTAMP_PATTERN}))?(?:\\]|\\))\\s*:\\s*(.+)$`
);

function parsePlainOrMarkdownTranscript(input: string): RawCue[] {
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  const cues: RawCue[] = [];
  let pendingHeader: { speakerName?: string; startSec?: number } | null = null;
  let lastStructured = false;
  let canMergePrev = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].trim();
    if (!rawLine) {
      pendingHeader = null;
      lastStructured = false;
      canMergePrev = false;
      continue;
    }

    // Skip Markdown document headings and horizontal rules
    if (/^#{1,6}\s+/.test(rawLine) || /^[-*_]{3,}$/.test(rawLine)) {
      pendingHeader = null;
      lastStructured = false;
      canMergePrev = false;
      continue;
    }

    // 1. Dialogger Markdown export line: `- **Alice** [0:01–0:05]: Text`
    const mdMatch = rawLine.match(DIALOGGER_MD_TURN);
    if (mdMatch) {
      const speakerName = normalizeSpeakerName(mdMatch[1]) ?? undefined;
      cues.push({
        speakerName,
        startSec: parseTimestamp(mdMatch[2]),
        endSec: mdMatch[3] ? parseTimestamp(mdMatch[3]) : undefined,
        text: mdMatch[4].trim(),
      });
      pendingHeader = null;
      lastStructured = true;
      canMergePrev = Boolean(speakerName);
      continue;
    }

    // 2. Two-line header (`Alice 0:12` or `0:12 Alice`) followed by utterance on next line
    const spkTsHeader = rawLine.match(SPEAKER_THEN_TS_HEADER);
    if (spkTsHeader && i + 1 < lines.length && lines[i + 1].trim()) {
      const speakerName = normalizeSpeakerName(spkTsHeader[1]);
      const startSec = parseTimestamp(spkTsHeader[2]);
      if (speakerName && startSec !== undefined) {
        pendingHeader = { speakerName, startSec };
        lastStructured = false;
        canMergePrev = false;
        continue;
      }
    }
    const tsSpkHeader = rawLine.match(TS_THEN_SPEAKER_HEADER);
    if (tsSpkHeader && i + 1 < lines.length && lines[i + 1].trim()) {
      const startSec = parseTimestamp(tsSpkHeader[1]);
      const speakerName = normalizeSpeakerName(tsSpkHeader[2]);
      if (speakerName && startSec !== undefined) {
        pendingHeader = { speakerName, startSec };
        lastStructured = false;
        canMergePrev = false;
        continue;
      }
    }

    if (pendingHeader) {
      cues.push({
        speakerName: pendingHeader.speakerName,
        startSec: pendingHeader.startSec,
        text: rawLine,
      });
      canMergePrev = Boolean(pendingHeader.speakerName);
      pendingHeader = null;
      lastStructured = true;
      continue;
    }

    // 3. `Alice [01:23]: Text` or `Alice (01:23): Text`
    const spkTsColon = rawLine.match(SPEAKER_TS_COLON);
    if (spkTsColon) {
      const speakerName = normalizeSpeakerName(spkTsColon[1]);
      if (speakerName) {
        cues.push({
          speakerName,
          startSec: parseTimestamp(spkTsColon[2]),
          endSec: spkTsColon[3] ? parseTimestamp(spkTsColon[3]) : undefined,
          text: spkTsColon[4].trim(),
        });
        lastStructured = true;
        canMergePrev = true;
        continue;
      }
    }

    // 4. `[00:01:23] Alice: Text` or `[00:01:23 - 00:01:28] Text` or `01:23 Text`
    const tsMatch = rawLine.match(TS_RANGE_TEXT);
    if (tsMatch) {
      const startSec = parseTimestamp(tsMatch[1] || tsMatch[3]);
      const endSec = tsMatch[2] ? parseTimestamp(tsMatch[2]) : undefined;
      if (startSec !== undefined) {
        const rest = tsMatch[4].trim();
        const { speakerName, text } = extractInlineSpeaker(rest);
        if (text) {
          cues.push({ speakerName, startSec, endSec, text });
          lastStructured = true;
          canMergePrev = Boolean(speakerName);
          continue;
        }
      }
    }

    // 5. `Alice: Text` (no timestamp; ignore key/stat lines whose value is purely numeric)
    const colonMatch = rawLine.match(/^([^:]{1,40}):\s+(.+)$/);
    if (colonMatch) {
      const speakerName = normalizeSpeakerName(colonMatch[1]);
      const body = colonMatch[2].trim();
      if (speakerName && !/^[\d,.$%+-]+$/.test(body)) {
        cues.push({ speakerName, text: body });
        lastStructured = true;
        canMergePrev = true;
        continue;
      }
    }

    // 6. Continuation line: merge into active turn/paragraph (split at blank lines or ~600 chars)
    const prev = cues[cues.length - 1];
    if (
      canMergePrev &&
      prev &&
      ((lastStructured && prev.speakerName) ||
        (!lastStructured && !prev.speakerName && prev.text.length + 1 + rawLine.length <= 600))
    ) {
      prev.text = `${prev.text} ${rawLine}`;
    } else {
      cues.push({ text: rawLine });
      lastStructured = false;
      canMergePrev = true;
    }
  }

  return cues;
}

/**
 * Parses standard transcript formats (.vtt, .srt, .json, .txt, .md) with or without
 * timestamps or speaker labels into normalized turns ready for `sessionStore.appendTurns`.
 */
export function parseTranscript(
  rawInput: string,
  filename?: string
): ParsedTranscriptResult {
  const input = rawInput.replace(/^\uFEFF/, "").trim();
  if (!input) return { format: "text", turns: [] };

  const ext = filename?.split(".").pop()?.toLowerCase();
  let format: ParsedTranscriptFormat = "text";
  let cues: RawCue[] = [];

  if (ext === "json" || input.startsWith("{") || input.startsWith("[")) {
    const jsonCues = parseJsonTranscript(input);
    if (jsonCues) {
      format = "json";
      cues = jsonCues;
    }
  }

  if (cues.length === 0 && (ext === "vtt" || /^WEBVTT\b/.test(input))) {
    const vttCues = parseCues(input, true);
    if (vttCues.length > 0) {
      format = "vtt";
      cues = vttCues;
    }
  }

  if (
    cues.length === 0 &&
    (ext === "srt" || /\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}/.test(input))
  ) {
    const srtCues = parseCues(input, false);
    if (srtCues.length > 0) {
      format = "srt";
      cues = srtCues;
    }
  }

  if (cues.length === 0) {
    format = "text";
    cues = parsePlainOrMarkdownTranscript(input);
  }

  const speakers = new SpeakerRegistry();
  const turns: ParsedTranscriptTurn[] = [];

  for (const cue of cues) {
    const text = cue.text.trim();
    if (!text) continue;
    const { speakerChannel, speakerName } = speakers.resolve(cue.speakerName);
    turns.push({
      speakerChannel,
      speakerName,
      text,
      startSec: cue.startSec,
      endSec: cue.endSec,
      source: "file",
    });
  }

  return { format, turns };
}
