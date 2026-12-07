import { Suspense, useEffect, useRef, useState } from "react";
import { Menu } from "@/components/ui/Menu";
import { Tooltip } from "@/components/ui/Tooltip";
import AudioLines from "lucide-react/icons/audio-lines";
import Check from "lucide-react/icons/check";
import ChevronDown from "lucide-react/icons/chevron-down";
import Edit3 from "lucide-react/icons/pen-line";
import ExternalLink from "lucide-react/icons/external-link";
import Layers from "lucide-react/icons/layers";
import Loader2 from "lucide-react/icons/loader-circle";
import Send from "lucide-react/icons/send";
import SlidersHorizontal from "lucide-react/icons/sliders-horizontal";
import Sparkles from "lucide-react/icons/sparkles";
import UploadCloud from "lucide-react/icons/cloud-upload";
import Users from "lucide-react/icons/users";
import Volume2 from "lucide-react/icons/volume-2";
import type { DialogueSession, Speaker, TranscriptTurn } from "@shared/schemas/models";
import { formatTime, turnSpokenAt } from "@/lib/format";
import {
  useFixingTranscript,
  useMapperBusy,
  usePartialText,
  useSpeechElapsed,
  useSpeechStatus,
  useTranscribing,
} from "@/lib/live-ui";
import { Skeleton } from "@/components/Skeleton";
import { lazyWithPreload } from "@/lib/lazy";
import { preloadNodeEditor } from "@/components/panels";

// The audio controls only show for sessions with audio, so they load separately from the main bundle
const { Component: SessionAudioControls } = lazyWithPreload(() =>
  import("./SessionAudioControls").then((m) => m.SessionAudioControls)
);

// The speaker menu only shows once a turn's speaker is clicked; it loads on hover or focus
const { Component: SpeakerMenu, preloadOnIntent: preloadSpeakerMenu } = lazyWithPreload(() =>
  import("./SpeakerMenu").then((m) => m.SpeakerMenu)
);

// The header actions popover only shows once opened; it loads on hover or focus
const {
  Component: TranscriptActionsMenu,
  preloadOnIntent: preloadTranscriptActionsMenu,
} = lazyWithPreload(() =>
  import("./TranscriptActionsMenu").then((m) => m.TranscriptActionsMenu)
);

/** Same size as SessionAudioControls with the trim form closed: scrubber, then the button row. */
function SessionAudioControlsSkeleton() {
  return (
    <>
      <Skeleton className="block w-full h-[79px] rounded-lg" />
      <div className="pt-0.5">
        <Skeleton className="block w-44 h-[26px] rounded-lg" />
      </div>
    </>
  );
}

const PANEL_CLASS =
  "w-[360px] xl:w-[400px] border-r border-stone-200/90 bg-white flex flex-col shrink-0 relative";
const TURN_PAGE_SIZE = 100;

/** The transcript panel while its session loads: the real header, with skeleton turns. */
export function TranscriptPanelSkeleton() {
  return (
    <aside className={PANEL_CLASS} aria-busy="true">
      <div className="px-4 py-3 border-b border-stone-200/80 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <AudioLines className="w-4 h-4 text-stone-500" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-stone-600">
            Diarized Transcript
          </h2>
          <Skeleton className="w-5 h-3" />
        </div>
        <Skeleton className="w-16 h-3" />
      </div>
      <div className="flex-1 p-3 space-y-3 overflow-hidden">
        {["w-11/12", "w-2/3", "w-full", "w-3/5"].map((w, i) => (
          <div key={i} className="rounded-xl border border-stone-100 p-3 space-y-2">
            <div className="flex items-center justify-between">
              <Skeleton className="w-20 h-3" />
              <Skeleton className="w-10 h-3" />
            </div>
            <Skeleton className="block w-full h-3" />
            <Skeleton className={`block ${w} h-3`} />
          </div>
        ))}
      </div>
    </aside>
  );
}

interface TranscriptPanelProps {
  session: DialogueSession;
  highlightedTurnIds: Set<string>;
  playingTurnId: string | null;
  seekRequest: { sec: number; nonce: number } | null;
  activeSpeakerFilter: string | null;
  llmEnabled: boolean;
  onAudioTimeUpdate: (sec: number, playing: boolean) => void;
  onTranscribeSavedAudio: (startSec: number) => void;
  onTrimAudio: (params: {
    startSec: number;
    endSec?: number;
    clearTranscriptAndMap?: boolean;
  }) => Promise<void>;
  onStopTranscribing: () => void;
  onSelectTurn: (turn: TranscriptTurn) => void;
  onReassignTurnSpeaker: (
    turnId: string,
    patch: { speakerId?: string; speakerName?: string }
  ) => void;
  onFilterSpeaker: (speakerId: string | null) => void;
  onRenameSpeaker: (speakerId: string, name: string) => void;
  onSubmitManualTurn: (speakerChannel: number, text: string) => Promise<void>;
  onToggleAutoMap: (enabled: boolean) => void;
  onAnalyzeUnmapped: () => void;
  onFixTranscript: () => void;
  onReDiarize: () => void;
  onReTranscribe: () => void;
  onRemap: () => void;
  onDropAudioFile: (file: File) => void;
}

export function TranscriptPanel({
  session,
  highlightedTurnIds,
  playingTurnId,
  seekRequest,
  activeSpeakerFilter,
  llmEnabled,
  onAudioTimeUpdate,
  onTranscribeSavedAudio,
  onTrimAudio,
  onStopTranscribing,
  onSelectTurn,
  onReassignTurnSpeaker,
  onFilterSpeaker,
  onRenameSpeaker,
  onSubmitManualTurn,
  onToggleAutoMap,
  onAnalyzeUnmapped,
  onFixTranscript,
  onReDiarize,
  onReTranscribe,
  onRemap,
  onDropAudioFile,
}: TranscriptPanelProps) {
  const [editingSpeakerId, setEditingSpeakerId] = useState<string | null>(null);
  const [speakerDraft, setSpeakerDraft] = useState("");
  const [manualSpeaker, setManualSpeaker] = useState(1);
  const [manualText, setManualText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(TURN_PAGE_SIZE);
  const isTranscribing = useTranscribing(session.id);
  const mapperBusy = useMapperBusy(session.id);
  const fixingTranscript = useFixingTranscript(session.id);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const listEndRef = useRef<HTMLDivElement>(null);
  const turnRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    setVisibleLimit(TURN_PAGE_SIZE);
  }, [session.id, activeSpeakerFilter]);

  useEffect(() => {
    if (!playingTurnId || isTranscribing) return;
    const el = turnRefs.current.get(playingTurnId);
    el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [playingTurnId, isTranscribing]);

  const speakerMap = new Map<string, Speaker>(
    session.speakers.map((s) => [s.id, s])
  );
  const unmappedCount = session.turns.filter((t) => !t.mapped).length;
  const actionsBusy = isTranscribing || fixingTranscript || mapperBusy;

  // Scroll highlighted turn into view when user explicitly clicks a map node
  useEffect(() => {
    const firstId = Array.from(highlightedTurnIds)[0];
    if (firstId) {
      const el = turnRefs.current.get(firstId);
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [highlightedTurnIds]);

  const handleManualSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = manualText.trim();
    if (!text || submitting) return;
    setSubmitting(true);
    try {
      await onSubmitManualTurn(manualSpeaker, text);
      setManualText("");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) onDropAudioFile(file);
  };

  const visibleTurns = activeSpeakerFilter
    ? session.turns.filter((t) => t.speakerId === activeSpeakerFilter)
    : session.turns;

  // Ensure a highlighted or currently playing turn is within the rendered window
  useEffect(() => {
    const targetId = playingTurnId || Array.from(highlightedTurnIds)[0];
    if (!targetId) return;
    const idx = visibleTurns.findIndex((t) => t.id === targetId);
    if (idx >= visibleLimit) {
      setVisibleLimit(idx + 40);
    }
  }, [playingTurnId, highlightedTurnIds, visibleTurns, visibleLimit]);

  const renderedTurns = visibleTurns.slice(0, visibleLimit);
  const hiddenTurnCount = Math.max(0, visibleTurns.length - renderedTurns.length);

  // Lazy-load the next page of turns as the user nears the bottom of the feed
  useEffect(() => {
    if (hiddenTurnCount === 0) return;
    const root = scrollContainerRef.current;
    const sentinel = loadMoreRef.current;
    if (!root || !sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisibleLimit((n) => Math.min(visibleTurns.length, n + TURN_PAGE_SIZE));
        }
      },
      { root, rootMargin: "300px 0px" }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hiddenTurnCount, visibleTurns.length]);

  // Map turnId -> linked IBIS node count
  const nodeCountByTurn = new Map<string, number>();
  for (const node of session.nodes) {
    for (const tid of node.turnIds) {
      nodeCountByTurn.set(tid, (nodeCountByTurn.get(tid) || 0) + 1);
    }
  }

  return (
    <aside
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
      className={`${PANEL_CLASS} transition ${
        dragOver ? "ring-2 ring-inset ring-blue-500 bg-blue-50/30" : ""
      }`}
    >
      {dragOver && (
        <div className="absolute inset-0 z-30 bg-blue-50/90 backdrop-blur-xs flex flex-col items-center justify-center gap-2 pointer-events-none">
          <UploadCloud className="w-10 h-10 text-blue-600" />
          <p className="text-sm font-semibold text-blue-900">
            Drop audio file to transcribe &amp; diarize locally
          </p>
          <p className="text-xs text-blue-700">
            {session.speechConfig.offlineAsrModel} + {session.speechConfig.diarizationModel}
          </p>
        </div>
      )}

      {/* Header */}
      <div className="px-4 py-3 border-b border-stone-200/80 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <AudioLines className="w-4 h-4 text-stone-500" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-stone-600">
            Diarized Transcript
          </h2>
          <span className="text-[11px] font-mono-code text-stone-400">
            ({session.turns.length})
          </span>
        </div>

        <div className="relative shrink-0">
          <Menu
            offsetTop={32}
            align="right"
            className="w-72 bg-white border border-stone-200 rounded-xl shadow-lg"
            trigger={(menuTrigger) => (
              <Tooltip content="Re-diarize, re-transcribe, fix, or re-map the transcript">
                <button
                  type="button"
                  {...menuTrigger}
                  {...preloadTranscriptActionsMenu}
                  className="cursor-pointer inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-stone-200 bg-white text-[11px] font-medium text-stone-700 hover:bg-stone-100 hover:text-stone-900 transition"
                >
                  {actionsBusy ? (
                    <Loader2 className="w-3 h-3 animate-spin text-blue-600" />
                  ) : (
                    <SlidersHorizontal className="w-3 h-3 text-stone-500" />
                  )}
                  Actions
                  <ChevronDown className="w-3 h-3 text-stone-400" />
                </button>
              </Tooltip>
            )}
          >
            {(close) => (
              <Suspense fallback={null}>
                <TranscriptActionsMenu
                  session={session}
                  llmEnabled={llmEnabled}
                  isTranscribing={isTranscribing}
                  fixingTranscript={fixingTranscript}
                  mapperBusy={mapperBusy}
                  onToggleAutoMap={onToggleAutoMap}
                  onReDiarize={() => {
                    close();
                    onReDiarize();
                  }}
                  onReTranscribe={() => {
                    close();
                    onReTranscribe();
                  }}
                  onFixTranscript={() => {
                    close();
                    onFixTranscript();
                  }}
                  onRemap={() => {
                    close();
                    onRemap();
                  }}
                />
              </Suspense>
            )}
          </Menu>
        </div>
      </div>

      {/* Attached Audio Player (Synced with Diarized Transcript & Map!) */}
      {session.audio && (
        <div className="px-3.5 py-2.5 border-b border-stone-200/80 bg-stone-50/90 space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="inline-flex items-center gap-1.5 font-semibold text-stone-700 truncate">
              <Volume2 className="w-3.5 h-3.5 text-blue-600 shrink-0" />
              <span className="truncate">
                {session.audio.sourceTitle || "Session Audio"}
              </span>
            </span>
            {session.audio.sourceUrl && (
              <a
                href={session.audio.sourceUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[10px] font-medium text-rose-700 hover:underline shrink-0"
              >
                YouTube <ExternalLink className="w-2.5 h-2.5" />
              </a>
            )}
          </div>
          <Suspense fallback={<SessionAudioControlsSkeleton />}>
            <SessionAudioControls
              session={session}
              audio={session.audio}
              seekRequest={seekRequest}
              isTranscribing={isTranscribing}
              onAudioTimeUpdate={onAudioTimeUpdate}
              onTranscribeSavedAudio={onTranscribeSavedAudio}
              onTrimAudio={onTrimAudio}
              onStopTranscribing={onStopTranscribing}
            />
          </Suspense>
        </div>
      )}

      {/* Speakers Strip (Nemotron 3 Diarization — up to 8 speakers, inline rename!) */}
      <div className="px-4 py-2.5 border-b border-stone-100 bg-stone-50/60">
        <div className="flex items-center justify-between gap-2 mb-1.5">
          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-stone-500">
            <Users className="w-3 h-3" />
            Speakers ({session.speakers.length}/8)
          </span>
          <span className="text-[10px] font-mono-code text-stone-400 truncate max-w-[190px]">
            {session.speechConfig.diarizationModel}
          </span>
        </div>

        {session.speakers.length === 0 ? (
          <p className="text-[11px] text-stone-400">
            Speakers appear automatically as Nemotron 3 Diarization detects voices.
          </p>
        ) : (
          <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
            {session.speakers.map((spk) => {
              const isEditing = editingSpeakerId === spk.id;
              const isFiltered = activeSpeakerFilter === spk.id;

              if (isEditing) {
                return (
                  <form
                    key={spk.id}
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (speakerDraft.trim()) {
                        onRenameSpeaker(spk.id, speakerDraft.trim());
                      }
                      setEditingSpeakerId(null);
                    }}
                    className="inline-flex items-center gap-1 bg-white border border-blue-400 rounded-full pl-2 pr-1 py-0.5"
                  >
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{ backgroundColor: spk.color }}
                    />
                    <input
                      autoFocus
                      value={speakerDraft}
                      onChange={(e) => setSpeakerDraft(e.target.value)}
                      onBlur={() => {
                        if (speakerDraft.trim()) {
                          onRenameSpeaker(spk.id, speakerDraft.trim());
                        }
                        setEditingSpeakerId(null);
                      }}
                      className="text-xs w-24 outline-none text-stone-800"
                    />
                    <button type="submit" className="cursor-pointer text-blue-600 p-0.5">
                      <Check className="w-3 h-3" />
                    </button>
                  </form>
                );
              }

              return (
                <div
                  key={spk.id}
                  className={`group inline-flex items-center gap-1.5 pl-2 pr-1.5 py-0.5 rounded-full text-xs border transition ${
                    isFiltered
                      ? "bg-stone-900 text-white border-stone-900"
                      : "bg-white text-stone-700 border-stone-200 hover:border-stone-300"
                  }`}
                >
                  <Tooltip content="Click to spotlight speaker on map">
                    <button
                      type="button"
                      onClick={() =>
                        onFilterSpeaker(isFiltered ? null : spk.id)
                      }
                      className="cursor-pointer inline-flex items-center gap-1.5 min-w-0"
                    >
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: spk.color }}
                      />
                      <span className="font-medium max-w-[110px] truncate">
                        {spk.name}
                      </span>
                    </button>
                  </Tooltip>
                  {spk.voiceEnrolled && (
                    <Tooltip content="Voice seed enrolled for Nemotron 3 Diarization — helps recognize this speaker in future windows & recordings">
                      <span
                        className="text-[9px] font-semibold px-1 rounded bg-emerald-100 text-emerald-800"
                      >
                        enrolled
                      </span>
                    </Tooltip>
                  )}
                  <Tooltip content="Rename speaker" label>
                    <button
                      type="button"
                      onClick={() => {
                        setSpeakerDraft(spk.name);
                        setEditingSpeakerId(spk.id);
                      }}
                      className={`cursor-pointer p-0.5 rounded-full opacity-50 group-hover:opacity-100 ${
                        isFiltered ? "hover:bg-white/20" : "hover:bg-stone-100"
                      }`}
                    >
                      <Edit3 className="w-2.5 h-2.5" />
                    </button>
                  </Tooltip>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Inline Fix Transcript Progress Banner */}
      <FixTranscriptBanner sessionId={session.id} />

      {/* Unmapped Turns Banner */}
      {unmappedCount > 0 && (
        <div className="px-4 py-2 bg-amber-50 border-b border-amber-200/80 flex items-center justify-between gap-2">
          <span className="text-xs text-amber-900">
            {unmappedCount} unmapped turn{unmappedCount === 1 ? "" : "s"}
          </span>
          <button
            type="button"
            disabled={mapperBusy}
            onClick={onAnalyzeUnmapped}
            className="cursor-pointer disabled:cursor-not-allowed inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50"
          >
            <Sparkles className="w-3 h-3" />
            {mapperBusy ? "Mapping…" : "Map Now"}
          </button>
        </div>
      )}

      {/* Transcript Turns Feed */}
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-y-auto px-3 py-3 space-y-2"
      >
        {visibleTurns.length === 0 ? (
          <TranscriptPlaceholder sessionId={session.id} />
        ) : (
          <>
          {renderedTurns.map((turn) => {
            const spk = speakerMap.get(turn.speakerId);
            const isHighlighted = highlightedTurnIds.has(turn.id);
            const isPlayingNow = playingTurnId === turn.id;
            const linkedNodes = nodeCountByTurn.get(turn.id) || 0;

            return (
              <div
                key={turn.id}
                ref={(el) => {
                  if (el) turnRefs.current.set(turn.id, el);
                  else turnRefs.current.delete(turn.id);
                }}
                {...(linkedNodes > 0 ? preloadNodeEditor : {})}
                onClick={() => onSelectTurn(turn)}
                className={`cv-auto group rounded-xl p-2.5 border cursor-pointer transition ${
                  isPlayingNow
                    ? "bg-amber-50/90 border-amber-400 ring-2 ring-inset ring-amber-400/20"
                    : isHighlighted
                      ? "bg-blue-50/90 border-blue-400 shadow-xs"
                      : "bg-white border-stone-200/80 hover:border-stone-300 hover:bg-stone-50/50"
                }`}
              >
                <div className="flex items-center justify-between gap-2 mb-1">
                  <div className="relative flex items-center gap-1.5 min-w-0">
                    <Menu
                      offsetTop={28}
                      className="w-56 bg-white border border-stone-200 rounded-xl shadow-lg py-1.5"
                      trigger={(menuTrigger) => (
                        <Tooltip content="Click to reassign this turn to a specific speaker">
                          <button
                            type="button"
                            {...menuTrigger}
                            {...preloadSpeakerMenu}
                            // Keep the click from also selecting this turn
                            onClick={(e) => e.stopPropagation()}
                            className="cursor-pointer inline-flex items-center gap-1.5 px-1.5 py-0.5 -ml-1.5 rounded-md hover:bg-stone-100 transition min-w-0"
                          >
                            <span
                              className="w-2.5 h-2.5 rounded-full shrink-0"
                              style={{ backgroundColor: spk?.color || "#64748B" }}
                            />
                            <span className="text-xs font-semibold text-stone-800 truncate">
                              {spk?.name || turn.speakerId}
                            </span>
                            <ChevronDown className="w-3 h-3 text-stone-400 shrink-0" />
                          </button>
                        </Tooltip>
                      )}
                    >
                      {/* The menu body loads on demand (hover or focus on the speaker preloads it) */}
                      {(close) => (
                        <Suspense fallback={null}>
                          <SpeakerMenu
                            speakers={session.speakers}
                            speakerId={turn.speakerId}
                            onAssign={(patch) => onReassignTurnSpeaker(turn.id, patch)}
                            onClose={close}
                          />
                        </Suspense>
                      )}
                    </Menu>

                    {spk?.role && (
                      <span className="text-[10px] text-stone-400 truncate">
                        · {spk.role}
                      </span>
                    )}
                    {turn.kind === "host_context" && (
                      <Tooltip content="Classified as session-level host/framing context (kept off the IBIS map)">
                        <span
                          className="inline-flex items-center px-1.5 py-0.2 rounded bg-violet-50 text-violet-700 border border-violet-200 text-[10px] font-medium shrink-0"
                        >
                          host context
                        </span>
                      </Tooltip>
                    )}
                    {turn.overlap && (
                      <Tooltip content="Overlapping speech detected by Nemotron 3 Diarization">
                        <span
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-rose-50 text-rose-700 border border-rose-200 text-[10px] font-medium shrink-0"
                        >
                          <Layers className="w-2.5 h-2.5" />
                          overlap
                        </span>
                      </Tooltip>
                    )}
                  </div>
                  <span
                    className="text-[10px] font-mono-code text-stone-400 shrink-0"
                    title={turnSpokenAt(session.meetingStartedAt, turn.startSec)?.toLocaleString()}
                  >
                    {formatTime(turn.startSec)}
                  </span>
                </div>

                <p className="text-[13px] leading-relaxed text-stone-700">
                  {turn.text}
                </p>

                <div className="mt-1.5 flex items-center justify-between text-[10px] text-stone-400">
                  <span className="font-mono-code uppercase">{turn.source}</span>
                  {linkedNodes > 0 ? (
                    <span className="text-blue-600 font-medium">
                      {linkedNodes} map node{linkedNodes === 1 ? "" : "s"} →
                    </span>
                  ) : turn.mapped ? (
                    <span>reviewed</span>
                  ) : (
                    <span className="text-amber-600">unmapped</span>
                  )}
                </div>
              </div>
            );
          })}
          {hiddenTurnCount > 0 && (
            <div
              ref={loadMoreRef}
              className="py-2 text-center text-[11px] text-stone-400"
            >
              Loading more turns… ({hiddenTurnCount.toLocaleString()} remaining)
            </div>
          )}
          </>
        )}

        <LiveTranscriptTail sessionId={session.id} />

        <div ref={listEndRef} />
      </div>

      {/* Quick Turn Composer (Simulate / Add Live Utterance) */}
      <form
        onSubmit={handleManualSend}
        className="p-3 border-t border-stone-200/80 bg-stone-50/80"
      >
        <div className="flex items-center gap-2">
          <Tooltip content="Select speaker channel" label>
            <select
              value={manualSpeaker}
              onChange={(e) => setManualSpeaker(Number(e.target.value))}
              className="h-9 w-28 shrink-0 text-[13px] font-medium bg-white border border-stone-200 rounded-lg px-2.5 text-stone-700 outline-none focus:border-blue-400"
            >
              {[1, 2, 3, 4, 5, 6, 7, 8].map((ch) => {
                const found = session.speakers.find((s) => s.channel === ch);
                return (
                  <option key={ch} value={ch}>
                    {found ? found.name : `Speaker ${ch}`}
                  </option>
                );
              })}
            </select>
          </Tooltip>
          <input
            value={manualText}
            onChange={(e) => setManualText(e.target.value)}
            placeholder="Type a spoken turn to map live…"
            className="h-9 flex-1 min-w-0 text-[13px] bg-white border border-stone-200 rounded-lg px-3 text-stone-800 placeholder:text-stone-400 outline-none focus:border-blue-400"
          />
          <Tooltip content="Add turn and map" label>
            <button
              type="submit"
              disabled={!manualText.trim() || submitting}
              className="cursor-pointer disabled:cursor-not-allowed h-9 w-9 shrink-0 inline-flex items-center justify-center rounded-lg bg-stone-900 text-white hover:bg-stone-800 disabled:opacity-40 transition"
            >
              <Send className="w-4 h-4" />
            </button>
          </Tooltip>
        </div>
      </form>
    </aside>
  );
}

function FixTranscriptBanner({ sessionId }: { sessionId: string }) {
  const status = useSpeechStatus(sessionId);
  if (!status.fixingTranscript) return null;
  const pct =
    status.mapperProgress !== undefined
      ? Math.min(100, Math.max(0, Math.round(status.mapperProgress * 100)))
      : undefined;
  return (
    <div
      role="status"
      aria-live="polite"
      className="px-4 py-2.5 bg-blue-50/80 border-b border-blue-200/80 space-y-1.5"
    >
      <div className="flex items-center justify-between gap-2 text-xs text-blue-900">
        <span className="inline-flex items-center gap-1.5 font-medium truncate">
          <Loader2 className="w-3.5 h-3.5 text-blue-600 animate-spin shrink-0" />
          <span className="truncate">{status.mapperMessage || "Fixing transcript…"}</span>
        </span>
        {pct !== undefined && (
          <span className="font-mono-code text-[11px] text-blue-700 tabular-nums shrink-0">
            {pct}%
          </span>
        )}
      </div>
      <div
        className="h-1.5 w-full rounded-full bg-blue-100 overflow-hidden"
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        {pct !== undefined ? (
          <div
            className="h-full bg-blue-600 rounded-full transition-all duration-300"
            style={{ width: `${pct}%` }}
          />
        ) : (
          <div className="h-full w-2/5 bg-blue-600 rounded-full animate-progress-indeterminate" />
        )}
      </div>
    </div>
  );
}

function TranscriptPlaceholder({ sessionId }: { sessionId: string }) {
  const partial = usePartialText(sessionId);
  const transcribing = useTranscribing(sessionId);
  if (partial || transcribing) return null;
  return (
    <div className="h-full flex flex-col items-center justify-center text-center px-6 py-10 text-stone-400">
      <AudioLines className="w-8 h-8 mb-3 text-stone-300" />
      <p className="text-sm font-medium text-stone-600 mb-1">Ready to listen &amp; diarize</p>
      <p className="text-xs leading-relaxed">
        Start <strong>Live Mic</strong>, drop an audio file here, run the{" "}
        <strong>Live Demo</strong>, or use <strong>Actions → Re-transcribe</strong>{" "}
        on saved audio.
      </p>
    </div>
  );
}

/** Partial caption and the transcription progress card. Updates without rendering every turn. */
function LiveTranscriptTail({ sessionId }: { sessionId: string }) {
  const partialText = usePartialText(sessionId);
  const status = useSpeechStatus(sessionId);
  const elapsed = useSpeechElapsed(status);
  if (partialText) {
    return (
      <div className="rounded-xl p-2.5 border border-dashed border-blue-300 bg-blue-50/50">
        <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-blue-600 mb-1">
          <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
          Live speech (diarizing &amp; finalizing next turn…)
        </div>
        <p className="text-[13px] text-blue-950 leading-relaxed max-h-32 overflow-y-auto">
          {partialText}
        </p>
      </div>
    );
  }
  if (!status.isTranscribing) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="rounded-xl p-3 border border-blue-200/90 bg-blue-50/60 space-y-2"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-2 min-w-0">
          <Loader2 className="w-3.5 h-3.5 text-blue-600 animate-spin shrink-0 mt-0.5" />
          <span className="text-xs font-medium text-blue-950 leading-snug">
            {status.speechMessage || "Processing audio…"}
          </span>
        </div>
        <span className="text-[11px] font-mono-code text-blue-700 tabular-nums shrink-0">
          {status.speechProgress !== undefined
            ? `${Math.round(status.speechProgress * 100)}%`
            : formatTime(elapsed)}
        </span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-blue-100 overflow-hidden">
        {status.speechProgress !== undefined ? (
          <div
            className="h-full rounded-full bg-blue-600 transition-[width] duration-300"
            style={{ width: `${Math.round(status.speechProgress * 100)}%` }}
          />
        ) : (
          <div className="h-full w-2/5 rounded-full bg-blue-600 animate-progress-indeterminate" />
        )}
      </div>
    </div>
  );
}
