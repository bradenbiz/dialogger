import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ChevronRight from "lucide-react/icons/chevron-right";
import Compass from "lucide-react/icons/compass";
import FileAudio from "lucide-react/icons/file-audio";
import FileText from "lucide-react/icons/file-text";
import Maximize2 from "lucide-react/icons/maximize-2";
import Minus from "lucide-react/icons/minus";
import Play from "lucide-react/icons/play";
import Plus from "lucide-react/icons/plus";
import { YoutubeIcon as Youtube } from "@/components/YoutubeIcon";
import {
  type DialogueSession,
  type IBISNodeType,
  type Speaker,
} from "@shared/schemas/models";
import { IBIS_NODE_META, LEGAL_IBIS_CHILDREN, type ConklinMapStats } from "@shared/ibis";
import { computeDialogueMapLayout, type PositionedNode } from "@/lib/layout";
import { preloadNodeEditor, preloadOnIntent } from "@/components/panels";
import { DIALOGUE_MAPPING_INTRO_URL } from "@/lib/links";
import type { FacilitationLens } from "./ConklinMetrics";
import { Tooltip } from "@/components/ui/Tooltip";

interface DialogueMapCanvasProps {
  session: DialogueSession;
  stats: ConklinMapStats;
  lens: FacilitationLens;
  activeSpeakerFilter: string | null;
  selectedNodeId: string | null;
  highlightedNodeIds: Set<string>;
  recentNodeIds: Set<string>;
  onSelectNode: (nodeId: string | null) => void;
  onQuickAddChild: (parentId: string | null, type: IBISNodeType) => void;
  onStartDemo: () => void;
  onTriggerUpload: () => void;
  onTriggerTranscriptUpload: () => void;
  onOpenYouTube: () => void;
}

/**
 * The map surface while its session loads: the empty dot grid, with no nodes and no
 * get-started card (which would flash for a session that does have nodes).
 */
export function DialogueMapCanvasPlaceholder() {
  return <div className="flex-1 relative overflow-hidden canvas-dot-grid" aria-busy="true" />;
}

export function DialogueMapCanvas({
  session,
  stats,
  lens,
  activeSpeakerFilter,
  selectedNodeId,
  highlightedNodeIds,
  recentNodeIds,
  onSelectNode,
  onQuickAddChild,
  onStartDemo,
  onTriggerUpload,
  onTriggerTranscriptUpload,
  onOpenYouTube,
}: DialogueMapCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  // Pan and zoom write the plane's transform directly. Putting it in React state
  // re-rendered every node card on each pointer and wheel event.
  const transformRef = useRef({ x: 40, y: 40, scale: 1 });
  const planeRef = useRef<HTMLDivElement>(null);
  const zoomSink = useRef<(scale: number) => void>(() => {});
  const zoomFrame = useRef(0);
  const [followLive, setFollowLive] = useState(true);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const dragRef = useRef<{
    dragging: boolean;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  }>({ dragging: false, startX: 0, startY: 0, origX: 0, origY: 0 });

  const layout = useMemo(
    () =>
      computeDialogueMapLayout(session.nodes, session.crossLinks, collapsedIds),
    [session.nodes, session.crossLinks, collapsedIds]
  );

  const speakerMap = useMemo(
    () => new Map<string, Speaker>(session.speakers.map((s) => [s.id, s])),
    [session.speakers]
  );

  // Determine which nodes match the current Conklin lens / speaker filter
  const spotlightSet = useMemo(() => {
    const hasLens = lens !== "all";
    const hasSpeaker = Boolean(activeSpeakerFilter);
    const hasExplicitHighlight = highlightedNodeIds.size > 0;
    if (!hasLens && !hasSpeaker && !hasExplicitHighlight) return null;

    const matched = new Set<string>();
    const lensIds =
      lens === "open-questions"
        ? new Set(stats.openQuestionIds)
        : lens === "contested"
          ? new Set(stats.contestedIdeaIds)
          : lens === "decisions"
            ? new Set(
                session.nodes
                  .filter((n) => n.type === "decision")
                  .map((n) => n.id)
              )
            : null;

    for (const n of session.nodes) {
      let ok = true;
      if (lensIds && !lensIds.has(n.id)) ok = false;
      if (activeSpeakerFilter && !n.speakerIds.includes(activeSpeakerFilter)) {
        ok = false;
      }
      if (hasExplicitHighlight && !highlightedNodeIds.has(n.id)) ok = false;
      if (ok) matched.add(n.id);
    }
    return matched;
  }, [lens, activeSpeakerFilter, highlightedNodeIds, stats, session.nodes]);

  const bindPlane = useCallback((el: HTMLDivElement | null) => {
    planeRef.current = el;
    if (!el) return;
    const t = transformRef.current;
    el.style.transformOrigin = "0 0";
    el.style.transform = `translate(${t.x}px, ${t.y}px) scale(${t.scale})`;
  }, []);

  const paintTransform = useCallback((animate: boolean) => {
    const el = planeRef.current;
    const t = transformRef.current;
    if (el) {
      el.style.transition = animate ? "transform 150ms ease-out" : "none";
      el.style.transform = `translate(${t.x}px, ${t.y}px) scale(${t.scale})`;
    }
    if (zoomFrame.current) return;
    zoomFrame.current = requestAnimationFrame(() => {
      zoomFrame.current = 0;
      zoomSink.current(transformRef.current.scale);
    });
  }, []);

  useEffect(
    () => () => {
      if (!zoomFrame.current) return;
      cancelAnimationFrame(zoomFrame.current);
      zoomFrame.current = 0;
    },
    []
  );

  const fitView = useCallback(() => {
    const el = containerRef.current;
    if (!el || layout.nodes.length === 0) return;
    const rect = el.getBoundingClientRect();
    const scaleX = (rect.width - 64) / layout.bounds.width;
    const scaleY = (rect.height - 64) / layout.bounds.height;
    const scale = Math.max(0.35, Math.min(1.05, Math.min(scaleX, scaleY)));
    const x = (rect.width - layout.bounds.width * scale) / 2;
    const y = (rect.height - layout.bounds.height * scale) / 2;
    transformRef.current = { x, y, scale };
    paintTransform(true);
  }, [layout.bounds, layout.nodes.length, paintTransform]);

  const panToNode = useCallback(
    (nodeId: string) => {
      const el = containerRef.current;
      const target = layout.nodes.find((p) => p.node.id === nodeId);
      if (!el || !target) return;
      const rect = el.getBoundingClientRect();
      const prev = transformRef.current;
      transformRef.current = {
        ...prev,
        x: rect.width / 2 - (target.x + target.width / 2) * prev.scale,
        y: rect.height / 2 - (target.y + target.height / 2) * prev.scale,
      };
      paintTransform(true);
    },
    [layout.nodes, paintTransform]
  );

  // Auto-fit when a new map starts or grows significantly while Follow Live is active
  useEffect(() => {
    if (!followLive || layout.nodes.length === 0) return;
    if (layout.nodes.length <= 16) {
      fitView();
    } else if (recentNodeIds.size > 0) {
      const latestId = Array.from(recentNodeIds)[recentNodeIds.size - 1];
      if (latestId) panToNode(latestId);
    }
  }, [layout.nodes.length, recentNodeIds, followLive, fitView, panToNode]);

  // Pan to first highlighted node when clicking a transcript turn
  useEffect(() => {
    if (highlightedNodeIds.size === 1) {
      const only = Array.from(highlightedNodeIds)[0];
      panToNode(only);
    }
  }, [highlightedNodeIds, panToNode]);

  const handleWheel = (e: React.WheelEvent) => {
    if (session.nodes.length === 0) return;
    e.preventDefault();
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;

    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > 0) {
      const zoomFactor = e.deltaY < 0 ? 1.09 : 0.92;
      const prev = transformRef.current;
      const nextScale = Math.max(0.25, Math.min(2, prev.scale * zoomFactor));
      const ratio = nextScale / prev.scale;
      transformRef.current = {
        scale: nextScale,
        x: mouseX - (mouseX - prev.x) * ratio,
        y: mouseY - (mouseY - prev.y) * ratio,
      };
      paintTransform(false);
    }
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    if (session.nodes.length === 0) return;
    if ((e.target as HTMLElement).closest("[data-ibis-node]")) return;
    // Interactive elements inside the canvas (empty-state card buttons, node
    // controls) must receive their clicks: starting a drag here captures the
    // pointer and swallows the click, so the buttons never fire.
    if (
      (e.target as HTMLElement).closest(
        "button, a, input, select, textarea, [role='button']"
      )
    )
      return;
    setFollowLive(false);
    dragRef.current = {
      dragging: true,
      startX: e.clientX,
      startY: e.clientY,
      origX: transformRef.current.x,
      origY: transformRef.current.y,
    };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!dragRef.current.dragging) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    transformRef.current = {
      ...transformRef.current,
      x: dragRef.current.origX + dx,
      y: dragRef.current.origY + dy,
    };
    paintTransform(false);
  };

  const handlePointerUp = () => {
    dragRef.current.dragging = false;
  };

  const toggleCollapse = (nodeId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  };

  return (
    <div
      ref={containerRef}
      onWheel={handleWheel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onClick={(e) => {
        if (!(e.target as HTMLElement).closest("[data-ibis-node]")) {
          onSelectNode(null);
        }
      }}
      className={`flex-1 relative overflow-hidden canvas-dot-grid select-none ${
        session.nodes.length > 0 ? "cursor-grab active:cursor-grabbing" : ""
      }`}
    >
      {/* Empty State — Authentic Conklin Dialogue Mapping Onboarding */}
      {session.nodes.length === 0 ? (
        <div className="absolute inset-0 flex items-center justify-center p-6 sm:p-8 overflow-y-auto">
          <div className="w-full max-w-lg bg-white/95 backdrop-blur border border-stone-200 rounded-2xl shadow-sm p-7 sm:p-8 space-y-5">
            <div className="space-y-2.5 text-center">
              <a
                href={DIALOGUE_MAPPING_INTRO_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-blue-50 border border-blue-200 text-blue-800 text-xs font-semibold hover:bg-blue-100 hover:border-blue-300 transition"
              >
                <Play className="w-3 h-3 fill-current shrink-0" />
                What is dialogue mapping?
                <span className="hidden sm:inline font-normal text-blue-700/80">4-min video by Jeff Conklin</span>
              </a>
              <h1 className="font-display text-2xl font-semibold text-stone-900 tracking-tight leading-snug">
                Turn messy conversations into shared understanding
              </h1>
              <p className="text-[13px] text-stone-500 leading-relaxed">
                Distill live speech, recordings, or agent updates into{" "}
                <strong className="text-blue-700 font-semibold">Questions (?)</strong>,{" "}
                <strong className="text-amber-700 font-semibold">Ideas (💡)</strong>,{" "}
                <strong className="text-emerald-700 font-semibold">Pros (+)</strong>,{" "}
                <strong className="text-rose-700 font-semibold">Cons (−)</strong>, and{" "}
                <strong className="text-indigo-700 font-semibold">Decisions (✓)</strong>.
              </p>
            </div>

            <div className="space-y-2">
              <button
                type="button"
                onClick={onOpenYouTube}
                {...preloadOnIntent("youtube")}
                className="group cursor-pointer w-full flex items-center gap-3.5 px-3.5 py-3 rounded-xl border border-stone-900 bg-stone-900 text-white hover:bg-stone-800 transition text-left"
              >
                <span className="w-9 h-9 rounded-lg bg-white/10 text-rose-400 flex items-center justify-center shrink-0">
                  <Youtube className="w-4.5 h-4.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold leading-tight">
                    Import from YouTube
                  </span>
                  <span className="block text-xs text-stone-300 mt-0.5 truncate">
                    Download audio, diarize speakers locally, and map live
                  </span>
                </span>
                <ChevronRight className="w-4 h-4 text-stone-400 group-hover:text-white group-hover:translate-x-0.5 transition shrink-0" />
              </button>

              <button
                type="button"
                onClick={onTriggerUpload}
                className="group cursor-pointer w-full flex items-center gap-3.5 px-3.5 py-3 rounded-xl border border-stone-200 bg-white text-stone-800 hover:bg-stone-50 hover:border-stone-300 transition text-left"
              >
                <span className="w-9 h-9 rounded-lg bg-stone-100 text-stone-600 flex items-center justify-center shrink-0">
                  <FileAudio className="w-4 h-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-stone-900 leading-tight">
                    Upload an Audio File
                  </span>
                  <span className="block text-xs text-stone-500 mt-0.5 truncate">
                    Transcribe &amp; diarize local audio with Parakeet + Nemotron 3
                  </span>
                </span>
                <ChevronRight className="w-4 h-4 text-stone-400 group-hover:text-stone-700 group-hover:translate-x-0.5 transition shrink-0" />
              </button>

              <button
                type="button"
                onClick={onTriggerTranscriptUpload}
                className="group cursor-pointer w-full flex items-center gap-3.5 px-3.5 py-3 rounded-xl border border-stone-200 bg-white text-stone-800 hover:bg-stone-50 hover:border-stone-300 transition text-left"
              >
                <span className="w-9 h-9 rounded-lg bg-stone-100 text-stone-600 flex items-center justify-center shrink-0">
                  <FileText className="w-4 h-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-stone-900 leading-tight">
                    Upload a Transcript
                  </span>
                  <span className="block text-xs text-stone-500 mt-0.5 truncate">
                    Import .txt, .vtt, .srt, .md, or .json with or without speakers &amp; timestamps
                  </span>
                </span>
                <ChevronRight className="w-4 h-4 text-stone-400 group-hover:text-stone-700 group-hover:translate-x-0.5 transition shrink-0" />
              </button>

              <button
                type="button"
                onClick={onStartDemo}
                className="group cursor-pointer w-full flex items-center gap-3.5 px-3.5 py-3 rounded-xl border border-stone-200 bg-white text-stone-800 hover:bg-amber-50/50 hover:border-amber-200 transition text-left"
              >
                <span className="w-9 h-9 rounded-lg bg-amber-50 border border-amber-200/70 text-amber-600 flex items-center justify-center shrink-0">
                  <Play className="w-4 h-4 fill-current" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-stone-900 leading-tight">
                    Silent Demo
                  </span>
                  <span className="block text-xs text-stone-500 mt-0.5 truncate">
                    Replay a multi-speaker wicked problem to see IBIS mapping live
                  </span>
                </span>
                <ChevronRight className="w-4 h-4 text-stone-400 group-hover:text-amber-700 group-hover:translate-x-0.5 transition shrink-0" />
              </button>

              <button
                type="button"
                onClick={() => onQuickAddChild(null, "question")}
                className="group cursor-pointer w-full flex items-center gap-3.5 px-3.5 py-3 rounded-xl border border-blue-200 bg-blue-50/70 text-blue-950 hover:bg-blue-100/70 hover:border-blue-300 transition text-left"
              >
                <span className="w-9 h-9 rounded-lg bg-blue-100 text-blue-700 flex items-center justify-center shrink-0">
                  <Plus className="w-4.5 h-4.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-blue-950 leading-tight">
                    Root Question
                  </span>
                  <span className="block text-xs text-blue-800/75 mt-0.5 truncate">
                    Start from scratch by placing an opening question (?) on the map
                  </span>
                </span>
                <ChevronRight className="w-4 h-4 text-blue-500 group-hover:text-blue-800 group-hover:translate-x-0.5 transition shrink-0" />
              </button>
            </div>
          </div>
        </div>
      ) : (
        /* Transformed Spatial Plane */
        <div
          ref={bindPlane}
          style={{
            width: layout.bounds.width,
            height: layout.bounds.height,
          }}
          className="relative will-change-transform"
        >
          {/* SVG Edges & Cross-Links Layer */}
          <svg
            width={layout.bounds.width}
            height={layout.bounds.height}
            className="absolute inset-0 pointer-events-none overflow-visible"
          >
            <defs>
              <marker
                id="ibis-arrow-muted"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="5"
                markerHeight="5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 8 5 L 0 9 z" fill="#94A3B8" />
              </marker>
            </defs>

            {/* Primary IBIS Tree Connections */}
            {layout.edges.map((edge) => {
              const meta = IBIS_NODE_META[edge.targetType];
              const dimmed =
                spotlightSet &&
                !spotlightSet.has(edge.sourceId) &&
                !spotlightSet.has(edge.targetId);
              const isSelectedEdge =
                selectedNodeId === edge.sourceId ||
                selectedNodeId === edge.targetId;

              return (
                <g
                  key={edge.id}
                  style={{ opacity: dimmed ? 0.18 : 1 }}
                  className="transition-opacity duration-200"
                >
                  <path
                    d={edge.path}
                    fill="none"
                    stroke={isSelectedEdge ? meta.accent : meta.border}
                    strokeWidth={isSelectedEdge ? 2.6 : 2}
                    strokeLinecap="round"
                  />
                  {edge.label && (
                    <g>
                      <rect
                        x={edge.labelX - edge.label.length * 3.1 - 6}
                        y={edge.labelY - 9}
                        width={edge.label.length * 6.2 + 12}
                        height={15}
                        rx={7.5}
                        fill="#FAF9F6"
                        fillOpacity={0.92}
                      />
                      <text
                        x={edge.labelX}
                        y={edge.labelY + 1.5}
                        textAnchor="middle"
                        fontSize={10}
                        fontWeight={500}
                        fill="#78716C"
                      >
                        {edge.label}
                      </text>
                    </g>
                  )}
                </g>
              );
            })}

            {/* Optional Non-Tree Cross-Links */}
            {layout.crossLinks.map((cl) => (
              <g key={cl.link.id}>
                <path
                  d={cl.path}
                  fill="none"
                  stroke="#94A3B8"
                  strokeWidth={1.6}
                  strokeDasharray="5 4"
                  markerEnd="url(#ibis-arrow-muted)"
                />
                <text
                  x={cl.labelX}
                  y={cl.labelY}
                  textAnchor="middle"
                  fontSize={10}
                  fontWeight={500}
                  fill="#64748B"
                >
                  {cl.link.label || cl.link.kind.replace(/_/g, " ")}
                </text>
              </g>
            ))}
          </svg>

          {/* HTML Interactive IBIS Node Cards */}
          {layout.nodes.map((item) => (
            <IBISNodeCard
              key={item.node.id}
              item={item}
              speakerMap={speakerMap}
              isSelected={selectedNodeId === item.node.id}
              isRecent={recentNodeIds.has(item.node.id)}
              isDimmed={Boolean(spotlightSet && !spotlightSet.has(item.node.id))}
              isCollapsed={collapsedIds.has(item.node.id)}
              onSelect={() => onSelectNode(item.node.id)}
              onToggleCollapse={() => toggleCollapse(item.node.id)}
              onQuickAdd={(type) => onQuickAddChild(item.node.id, type)}
            />
          ))}
        </div>
      )}

      {/* Floating Canvas Controls (Bottom Right — hidden until map has nodes) */}
      {session.nodes.length > 0 && (
        <div className="absolute bottom-4 right-4 z-20 flex items-center gap-1.5 bg-white/95 backdrop-blur border border-stone-200 rounded-xl shadow-sm p-1">
          <Tooltip content="Add a new root Question (?)">
            <button
              type="button"
              onClick={() => onQuickAddChild(null, "question")}
              className="cursor-pointer inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-blue-700 hover:bg-blue-50 transition"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Question</span>
            </button>
          </Tooltip>

          <div className="w-px h-5 bg-stone-200" />

          <Tooltip content="Automatically frame new nodes as they arrive live">
            <button
              type="button"
              onClick={() => setFollowLive((v) => !v)}
              className={`cursor-pointer inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-medium transition ${
                followLive
                  ? "bg-blue-50 text-blue-700"
                  : "text-stone-500 hover:bg-stone-100"
              }`}
            >
              <Compass className="w-3.5 h-3.5" />
              <span>Follow</span>
            </button>
          </Tooltip>

          <div className="w-px h-5 bg-stone-200" />

          <Tooltip content="Zoom out" label>
            <button
              type="button"
              onClick={() => {
                transformRef.current = {
                  ...transformRef.current,
                  scale: Math.max(0.25, transformRef.current.scale / 1.15),
                };
                paintTransform(true);
              }}
              className="cursor-pointer p-1.5 rounded-lg text-stone-600 hover:bg-stone-100"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
          <ZoomReadout sink={zoomSink} />
          <Tooltip content="Zoom in" label>
            <button
              type="button"
              onClick={() => {
                transformRef.current = {
                  ...transformRef.current,
                  scale: Math.min(2, transformRef.current.scale * 1.15),
                };
                paintTransform(true);
              }}
              className="cursor-pointer p-1.5 rounded-lg text-stone-600 hover:bg-stone-100"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
          <Tooltip content="Fit entire Dialogue Map to screen" label>
            <button
              type="button"
              onClick={fitView}
              className="cursor-pointer p-1.5 rounded-lg text-stone-600 hover:bg-stone-100"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
        </div>
      )}
    </div>
  );
}

function IBISNodeCard({
  item,
  speakerMap,
  isSelected,
  isRecent,
  isDimmed,
  isCollapsed,
  onSelect,
  onToggleCollapse,
  onQuickAdd,
}: {
  item: PositionedNode;
  speakerMap: Map<string, Speaker>;
  isSelected: boolean;
  isRecent: boolean;
  isDimmed: boolean;
  isCollapsed: boolean;
  onSelect: () => void;
  onToggleCollapse: () => void;
  onQuickAdd: (type: IBISNodeType) => void;
}) {
  const { node } = item;
  const meta = IBIS_NODE_META[node.type];
  const legalChildren = LEGAL_IBIS_CHILDREN[node.type].slice(0, 4);

  return (
    <div
      data-ibis-node={node.id}
      {...preloadNodeEditor}
      onClick={(e) => {
        e.stopPropagation();
        onSelect();
      }}
      style={{
        left: item.x,
        top: item.y,
        width: item.width,
        minHeight: item.height,
        backgroundColor: meta.bg,
        borderColor: isSelected ? meta.accent : meta.border,
        opacity: isDimmed ? 0.22 : 1,
      }}
      className={`group absolute rounded-xl border-2 px-3 py-2.5 cursor-pointer transition-all duration-200 shadow-xs hover:shadow-md ${
        isSelected ? "ring-3 ring-blue-500/20 shadow-md z-20" : "z-10"
      } ${node.type === "decision" ? "outline outline-2 outline-offset-2 outline-indigo-300/70" : ""} ${
        isRecent ? "animate-ibis-enter" : ""
      }`}
    >
      <div className="flex items-start gap-2.5">
        {/* Authentic Conklin IBIS Symbol Badge */}
        <Tooltip content={`${meta.name} — ${meta.description}`}>
          <div
            style={{ backgroundColor: meta.badgeBg, color: meta.badgeText }}
            className="w-7 h-7 rounded-lg flex items-center justify-center font-bold text-sm shrink-0 shadow-xs mt-0.5"
          >
            {meta.symbol}
          </div>
        </Tooltip>

        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1 mb-0.5">
            <span
              style={{ color: meta.accent }}
              className="text-[10px] font-bold uppercase tracking-wider"
            >
              {meta.shortName}
            </span>
            {node.turnIds.length > 0 && (
              <span className="text-[10px] font-mono-code text-stone-400">
                {node.turnIds.length} quote{node.turnIds.length === 1 ? "" : "s"}
              </span>
            )}
          </div>

          <p className="text-[13px] font-semibold leading-snug text-stone-900 break-words">
            {node.label}
          </p>

          {node.detail && (
            <p className="mt-1 text-[11px] leading-snug text-stone-500 line-clamp-2">
              {node.detail}
            </p>
          )}

          {/* Speaker Provenance Chips */}
          {node.speakerIds.length > 0 && (
            <div className="mt-2 flex items-center gap-1 flex-wrap">
              {node.speakerIds.map((sid) => {
                const spk = speakerMap.get(sid);
                return (
                  <span
                    key={sid}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-white/80 border border-stone-200/80 text-[10px] font-medium text-stone-600"
                  >
                    <span
                      className="w-1.5 h-1.5 rounded-full"
                      style={{ backgroundColor: spk?.color || "#64748B" }}
                    />
                    {spk?.name || sid}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Collapse / Expand Subtree Handle */}
      {item.childCount > 0 && (
        <Tooltip content={isCollapsed ? "Expand branch" : "Collapse branch"} label>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleCollapse();
            }}
            className="cursor-pointer absolute -right-3 top-1/2 -translate-y-1/2 h-6 min-w-6 px-1 rounded-full bg-white border border-stone-300 shadow-xs text-[10px] font-semibold text-stone-600 hover:border-stone-500 flex items-center justify-center gap-0.5"
          >
            {isCollapsed ? (
              <>
                <span>+{item.hiddenDescendantCount}</span>
              </>
            ) : (
              <ChevronRight className="w-3 h-3 rotate-180" />
            )}
          </button>
        </Tooltip>
      )}

      {/* Hover Quick-Add Legal IBIS Child Bar */}
      <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity absolute -bottom-3.5 left-3 flex items-center gap-1 bg-white border border-stone-200 rounded-full px-1.5 py-0.5 shadow-sm">
        {legalChildren.map((childType) => {
          const cm = IBIS_NODE_META[childType];
          return (
            <Tooltip key={childType} content={`Add child ${cm.name} (${cm.symbol})`} label>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onQuickAdd(childType);
                }}
                style={{ color: cm.accent }}
                className="cursor-pointer w-5 h-5 rounded-full hover:bg-stone-100 text-[11px] font-bold flex items-center justify-center"
              >
                {cm.symbol}
              </button>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}

function ZoomReadout({ sink }: { sink: { current: (scale: number) => void } }) {
  const [scale, setScale] = useState(1);
  useEffect(() => {
    sink.current = setScale;
    return () => {
      sink.current = () => {};
    };
  }, [sink]);
  return (
    <span className="text-[11px] font-mono-code text-stone-500 w-10 text-center">
      {Math.round(scale * 100)}%
    </span>
  );
}
