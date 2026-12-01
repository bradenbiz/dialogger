import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type DialogueSession,
  type HostContextCategory,
  type IBISNodeType,
  type TranscriptTurn,
} from "@shared/schemas/models";
import { computeConklinStats, IBIS_NODE_META } from "@shared/ibis";
import { api } from "@/lib/api";
import {
  applySessionEvent,
  cacheSession,
  forgetSession,
  invalidateSessions,
  isUnauthorized,
  useSession,
  useSessions,
} from "@/lib/queries";
import type { LiveMicController } from "@/lib/audio-capture";
import { TopBar } from "@/components/TopBar";
import {
  ConklinMetrics,
  type FacilitationLens,
} from "@/components/ConklinMetrics";
import { HostContextBar } from "@/components/HostContextBar";
import { TranscriptPanel, TranscriptPanelSkeleton } from "@/components/TranscriptPanel";
import {
  DialogueMapCanvas,
  DialogueMapCanvasPlaceholder,
} from "@/components/DialogueMapCanvas";
import { NodeInspector } from "@/components/NodeInspector";
import { AgentModal, SettingsModal, SignInScreen, YouTubeModal } from "@/components/panels";
import {
  appendInboxEvent,
  buildInboxItems,
  summarizeInbox,
  type InboxEvent,
  type InboxSeverity,
} from "@/lib/inbox";
import { closePanel, openPanel, useUrlState } from "@/lib/url-state";

interface SessionLiveState {
  partialText?: string;
  isTranscribing?: boolean;
  isDemoRunning?: boolean;
  speechMessage?: string;
  speechProgress?: number;
  speechStageStartedAt?: number;
  mapperBusy?: boolean;
  mapperMessage?: string;
}

export function App() {
  const [url, setUrl] = useUrlState();

  // Server state lives in the SWR cache; the open session's live SSE stream
  // writes into it (applySessionEvent), so `session` is always the cached copy.
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const sessionsQuery = useSessions();
  const sessions = sessionsQuery.data;
  const sessionQuery = useSession(activeSessionId);
  const session = sessionQuery.data;
  // Still showing the previous session while the newly selected one loads (keepPreviousData).
  // Compared by id, not isLoading: the live stream's snapshot can fill the cache first.
  const isSwitching = session !== undefined && session.id !== activeSessionId;
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [highlightedNodeIds, setHighlightedNodeIds] = useState<Set<string>>(
    new Set()
  );
  const [recentNodeIds, setRecentNodeIds] = useState<Set<string>>(new Set());
  const [lens, setLens] = useState<FacilitationLens>("all");
  const [activeSpeakerFilter, setActiveSpeakerFilter] = useState<string | null>(
    null
  );

  const [isListening, setIsListening] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [liveBySession, setLiveBySession] = useState<
    Record<string, SessionLiveState>
  >({});
  const [speechElapsedSec, setSpeechElapsedSec] = useState(0);
  const [inboxEvents, setInboxEvents] = useState<InboxEvent[]>([]);
  const [seenNudgeIds, setSeenNudgeIds] = useState<Set<string>>(() => new Set());
  const [dismissedNudgeIds, setDismissedNudgeIds] = useState<Set<string>>(() => new Set());
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  const [playingTurnId, setPlayingTurnId] = useState<string | null>(null);
  const [seekRequest, setSeekRequest] = useState<{ sec: number; nonce: number } | null>(null);
  const authRequired =
    isUnauthorized(sessionsQuery.error) || isUnauthorized(sessionQuery.error);

  const micRef = useRef<LiveMicController | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const pendingClientJobsRef = useRef<Set<string>>(new Set());

  const patchSessionLive = useCallback(
    (
      sessionId: string,
      patch:
        | Partial<SessionLiveState>
        | ((prev: SessionLiveState | undefined) => Partial<SessionLiveState>)
    ) => {
      setLiveBySession((prev) => {
        const current = prev[sessionId];
        const delta = typeof patch === "function" ? patch(current) : patch;
        return {
          ...prev,
          [sessionId]: { ...current, ...delta },
        };
      });
    },
    []
  );

  const clearSessionLive = useCallback((sessionId: string) => {
    setLiveBySession((prev) => {
      if (!(sessionId in prev)) return prev;
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
  }, []);

  const activeLive = activeSessionId ? liveBySession[activeSessionId] : undefined;
  const partialText = activeLive?.partialText ?? "";
  const isTranscribing = activeLive?.isTranscribing ?? false;
  const isDemoRunning = activeLive?.isDemoRunning ?? false;
  const speechMessage = activeLive?.speechMessage;
  const speechProgress = activeLive?.speechProgress;
  const speechStageStartedAt = activeLive?.speechStageStartedAt;
  const mapperBusy = activeLive?.mapperBusy ?? false;
  const mapperMessage = activeLive?.mapperMessage;

  const pushInbox = useCallback(
    (input: { severity: InboxSeverity; source: string; message: string }) => {
      const trimmed = input.message.trim();
      if (!trimmed) return;
      setInboxEvents((prev) => appendInboxEvent(prev, { ...input, message: trimmed }));
      if (input.severity === "error" || input.severity === "warning") {
        setLiveAnnouncement(`${input.source} ${input.severity}: ${trimmed}`);
      }
    },
    []
  );

  const reportError = useCallback(
    (source: string, err: unknown) => {
      pushInbox({
        severity: "error",
        source,
        message: err instanceof Error ? err.message : String(err),
      });
    },
    [pushInbox]
  );

  /**
   * Transcription jobs answer 202 and finish over SSE (`speech.status` idle/error),
   * so the client only resets the status pill itself when the job failed to start.
   */
  const failClientJob = useCallback(
    (sessionId: string, source: string, err: unknown) => {
      reportError(source, err);
      patchSessionLive(sessionId, {
        isTranscribing: false,
        speechMessage: undefined,
        speechProgress: undefined,
        speechStageStartedAt: undefined,
      });
    },
    [reportError, patchSessionLive]
  );

  /** Shows a session the server just returned (cache it, then make it the open one). */
  const showSession = useCallback((next: DialogueSession) => {
    cacheSession(next);
    setActiveSessionId(next.id);
  }, []);

  // Bootstrap once the session list loads: honor ?session=<id>, else open the latest,
  // else create a first session.
  useEffect(() => {
    if (activeSessionId || !sessionsQuery.data) return;
    const list = sessionsQuery.data;
    const urlId = new URLSearchParams(window.location.search).get("session");
    const targetId =
      (urlId && list.find((s) => s.id === urlId)?.id) || list[0]?.id;
    if (targetId) {
      setActiveSessionId(targetId);
      return;
    }
    let active = true;
    void api
      .createSession({ title: "New Dialogue Map" })
      .then(({ session: created }) => {
        if (!active) return;
        showSession(created);
        void invalidateSessions();
      })
      .catch((err) => reportError("Session", err));
    return () => {
      active = false;
    };
  }, [activeSessionId, sessionsQuery.data, showSession, reportError]);

  useEffect(() => {
    const err = sessionsQuery.error;
    if (!err || isUnauthorized(err)) return;
    reportError("Session", err);
  }, [sessionsQuery.error, reportError]);

  // A failed load keeps the previous session as `data` (keepPreviousData), which would leave
  // the switching overlay up for good: go back to the session still on screen instead.
  useEffect(() => {
    const err = sessionQuery.error;
    if (!err || isUnauthorized(err)) return;
    reportError("Session", err);
    if (session && activeSessionId && session.id !== activeSessionId) {
      forgetSession(activeSessionId);
      setUrl({ session: session.id }, { replace: true });
      setActiveSessionId(session.id);
      void invalidateSessions();
    }
  }, [sessionQuery.error, reportError]);

  // Keep ?session= in step with the open session. Switching sessions adds a history entry,
  // so Back/Forward move between them; the first sync (no or stale id in the URL) replaces.
  useEffect(() => {
    if (!activeSessionId || url.session === activeSessionId) return;
    setUrl({ session: activeSessionId }, { replace: !url.session });
  }, [activeSessionId]);

  // Back/Forward (or an edited URL) changed ?session=: open that session.
  useEffect(() => {
    if (!activeSessionId || !url.session || url.session === activeSessionId) return;
    if (sessions?.some((s) => s.id === url.session)) setActiveSessionId(url.session);
    // Unknown id: point the URL back at the session that's open
    else setUrl({ session: activeSessionId }, { replace: true });
  }, [url.session]);

  // Live SSE Subscription for the active session
  useEffect(() => {
    if (!activeSessionId) return;
    const sessionId = activeSessionId;
    let active = true;

    const unsubscribe = api.subscribeToSession(sessionId, (evt) => {
      if (!active) return;
      // Session data goes into the query cache; UI-only side effects are handled here.
      applySessionEvent(sessionId, evt);
      switch (evt.type) {
        case "session.snapshot":
          // Clear any stale client status before the server's active status replay arrives
          // (unless this tab still has an in-flight upload/request before the server starts).
          if (!pendingClientJobsRef.current.has(sessionId)) {
            clearSessionLive(sessionId);
          }
          break;

        case "transcript.partial":
          patchSessionLive(sessionId, { partialText: evt.text });
          break;

        case "transcript.turn":
        case "transcript.turns_batch":
          patchSessionLive(sessionId, { partialText: "" });
          break;

        case "map.updated":
          if (evt.affectedNodeIds.length > 0) {
            setRecentNodeIds(new Set(evt.affectedNodeIds));
            setTimeout(() => setRecentNodeIds(new Set()), 1500);
          }
          break;

        case "mapper.status":
          patchSessionLive(sessionId, {
            mapperBusy: evt.status === "analyzing",
            mapperMessage: evt.status === "analyzing" ? evt.message : undefined,
          });
          if (evt.status === "error" && evt.message) {
            pushInbox({ severity: "error", source: "Mapper", message: evt.message });
          } else if (evt.status === "warning" && evt.message) {
            pushInbox({ severity: "warning", source: "Mapper", message: evt.message });
          } else if (evt.status === "idle" && evt.message) {
            pushInbox({ severity: "info", source: "Mapper", message: evt.message });
          }
          break;

        case "speech.status":
          patchSessionLive(sessionId, (prev) => {
            const nextTranscribing = evt.state === "transcribing";
            const nextMessage =
              evt.state === "listening" || evt.state === "transcribing"
                ? evt.message
                : undefined;
            const nextProgress = nextTranscribing ? evt.progress : undefined;
            const stageChanged =
              !prev?.isTranscribing || prev.speechMessage !== nextMessage;
            const nextStageStartedAt =
              nextTranscribing && nextProgress === undefined
                ? stageChanged || !prev?.speechStageStartedAt
                  ? Date.now()
                  : prev.speechStageStartedAt
                : undefined;
            const nextDemoRunning =
              evt.state === "idle" || evt.state === "error"
                ? false
                : evt.state === "listening" && evt.message?.includes("Live demo")
                  ? true
                  : prev?.isDemoRunning;
            return {
              isTranscribing: nextTranscribing,
              speechMessage: nextMessage,
              speechProgress: nextProgress,
              speechStageStartedAt: nextStageStartedAt,
              isDemoRunning: nextDemoRunning,
            };
          });
          if (evt.state === "idle" || evt.state === "error") {
            // A background job ended: refresh titles and turn counts in the session list
            void invalidateSessions();
          }
          if (evt.state === "idle" && evt.message) {
            pushInbox({ severity: "info", source: "Speech", message: evt.message });
          } else if (evt.state === "error" && evt.message) {
            pushInbox({ severity: "error", source: "Speech", message: evt.message });
          }
          break;
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [activeSessionId, pushInbox, patchSessionLive, clearSessionLive]);

  // Tick elapsed seconds while the active session runs a speech step without a
  // determinate percentage (e.g. Global Nemotron 3 Diarization).
  const showSpeechElapsed = isTranscribing && speechProgress === undefined;
  useEffect(() => {
    if (!showSpeechElapsed) {
      setSpeechElapsedSec(0);
      return;
    }
    const startedAt = speechStageStartedAt ?? Date.now();
    setSpeechElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    const id = window.setInterval(() => {
      setSpeechElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => window.clearInterval(id);
  }, [activeSessionId, showSpeechElapsed, speechMessage, speechStageStartedAt]);

  const stats = useMemo(
    () =>
      session ? computeConklinStats(session.nodes, session.turns) : undefined,
    [session]
  );

  const inboxItems = useMemo(
    () =>
      buildInboxItems(
        inboxEvents,
        session?.id,
        stats?.nudges,
        seenNudgeIds,
        dismissedNudgeIds
      ),
    [inboxEvents, session?.id, stats?.nudges, seenNudgeIds, dismissedNudgeIds]
  );

  const inboxSummary = useMemo(() => summarizeInbox(inboxItems), [inboxItems]);

  const handleDismissInboxItem = useCallback((id: string) => {
    if (id.startsWith("nudge:")) {
      setDismissedNudgeIds((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
    } else {
      setInboxEvents((prev) => prev.filter((item) => item.id !== id));
    }
  }, []);

  const handleMarkAllInboxRead = useCallback(() => {
    setInboxEvents((prev) =>
      prev.some((item) => item.unread)
        ? prev.map((item) => (item.unread ? { ...item, unread: false } : item))
        : prev
    );
    const liveIds = inboxItems.filter((item) => item.live).map((item) => item.id);
    if (liveIds.length > 0) {
      setSeenNudgeIds((prev) => {
        if (liveIds.every((id) => prev.has(id))) return prev;
        const next = new Set(prev);
        for (const id of liveIds) next.add(id);
        return next;
      });
    }
  }, [inboxItems]);

  const handleClearInbox = useCallback(() => {
    setInboxEvents([]);
    const liveIds = inboxItems.filter((item) => item.live).map((item) => item.id);
    if (liveIds.length > 0) {
      setDismissedNudgeIds((prev) => {
        const next = new Set(prev);
        for (const id of liveIds) next.add(id);
        return next;
      });
    }
  }, [inboxItems]);

  const handleHighlightNodes = useCallback((ids: string[]) => {
    setHighlightedNodeIds(new Set(ids));
    if (ids[0]) setSelectedNodeId(ids[0]);
  }, []);

  const selectedNode = useMemo(
    () => session?.nodes.find((n) => n.id === selectedNodeId) || null,
    [session?.nodes, selectedNodeId]
  );

  const highlightedTurnIds = useMemo(() => {
    if (!selectedNode) return new Set<string>();
    return new Set(selectedNode.turnIds);
  }, [selectedNode]);

  // Actions
  const handleSelectSession = async (id: string) => {
    micRef.current?.stop();
    micRef.current = null;
    setIsListening(false);
    setSelectedNodeId(null);
    setHighlightedNodeIds(new Set());
    setActiveSpeakerFilter(null);
    setLens("all");
    setActiveSessionId(id);
  };

  const handleCreateSession = async () => {
    micRef.current?.stop();
    micRef.current = null;
    setIsListening(false);
    try {
      const { session: created } = await api.createSession({
        title: "New Dialogue Map",
      });
      showSession(created);
      setSelectedNodeId(null);
      await invalidateSessions();
    } catch (err) {
      reportError("Session", err);
    }
  };

  const handleDeleteSession = async (id: string) => {
    try {
      await api.deleteSession(id);
      pendingClientJobsRef.current.delete(id);
      clearSessionLive(id);
      const remaining = await invalidateSessions();
      if (session?.id === id) {
        if (remaining?.[0]) {
          await handleSelectSession(remaining[0].id);
        } else {
          // Deleted the last session: clear the active id so the bootstrap
          // effect creates a fresh empty session.
          setActiveSessionId(null);
        }
      }
    } catch (err) {
      reportError("Session", err);
    }
  };

  const handleToggleMic = async () => {
    if (!session) return;
    const micSessionId = session.id;
    if (isListening) {
      micRef.current?.stop();
      micRef.current = null;
      setIsListening(false);
      return;
    }

    try {
      setIsListening(true);
      // Mic capture (AudioWorklet + WebSocket) only loads the first time the mic is turned on.
      const { startLiveMicCapture } = await import("@/lib/audio-capture");
      const controller = await startLiveMicCapture(micSessionId, {
        onLevel: setMicLevel,
        onStatus: (msg) => patchSessionLive(micSessionId, { speechMessage: msg }),
        onError: (msg) =>
          pushInbox({ severity: "error", source: "Speech", message: msg }),
        onClose: () => {
          setIsListening(false);
          setMicLevel(0);
          micRef.current = null;
        },
      });
      micRef.current = controller;
    } catch (err) {
      setIsListening(false);
      reportError("Speech", err);
    }
  };

  const handleUploadAudio = async (file: File) => {
    if (!session) return;
    let targetSession = session;

    // Import into a fresh session by default whenever the current session already has audio or turns (S3)
    if (session.turns.length > 0 || session.audio) {
      const baseTitle = file.name.replace(/\.[^.]+$/, "").trim() || "Audio Upload";
      const { session: created } = await api.createSession({
        title: baseTitle,
        autoMap: session.autoMap,
      });
      targetSession = created;
      showSession(created);
      setSelectedNodeId(null);
      setHighlightedNodeIds(new Set());
      setActiveSpeakerFilter(null);
      setLens("all");
      await invalidateSessions();
    }

    const targetId = targetSession.id;
    pendingClientJobsRef.current.add(targetId);
    // Show the upload phase right away; the server's SSE status takes over
    // once it starts processing, so the pill never reads "Transcribing…"
    // while the file is still being sent.
    patchSessionLive(targetId, {
      isTranscribing: true,
      speechMessage: "Uploading audio…",
      speechProgress: undefined,
      speechStageStartedAt: Date.now(),
    });
    try {
      await api.transcribeFile(targetId, file, {
        asrModel: targetSession.speechConfig.offlineAsrModel,
        diarizationModel: targetSession.speechConfig.diarizationModel,
        autoMap: targetSession.autoMap,
      });
    } catch (err) {
      failClientJob(targetId, "Audio", err);
    } finally {
      pendingClientJobsRef.current.delete(targetId);
    }
  };

  const handleImportYouTube = async (params: {
    url: string;
    startSec?: number;
    durationSec?: number;
    asrModel?: string;
    createNewSession?: boolean;
  }) => {
    if (!session) return;
    let targetSession = session;

    if (params.createNewSession) {
      const { session: created } = await api.createSession({
        title: "YouTube Dialogue Map",
        autoMap: session.autoMap,
      });
      targetSession = created;
      showSession(created);
      await invalidateSessions();
    }

    const targetId = targetSession.id;
    pendingClientJobsRef.current.add(targetId);
    patchSessionLive(targetId, {
      isTranscribing: true,
      speechProgress: undefined,
      speechStageStartedAt: Date.now(),
    });
    setSelectedNodeId(null);
    setHighlightedNodeIds(new Set());
    setActiveSpeakerFilter(null);
    setLens("all");

    try {
      await api.importYouTube(targetId, {
        url: params.url,
        startSec: params.startSec,
        durationSec: params.durationSec,
        asrModel: params.asrModel,
        diarizationModel: targetSession.speechConfig.diarizationModel,
        autoMap: targetSession.autoMap,
        clearExisting: !params.createNewSession && targetSession.turns.length > 0,
      });
    } catch (err) {
      failClientJob(targetId, "YouTube", err);
    } finally {
      pendingClientJobsRef.current.delete(targetId);
    }
  };

  const handleTranscribeSavedAudio = async (startSec: number) => {
    if (!session) return;
    const targetId = session.id;
    pendingClientJobsRef.current.add(targetId);
    patchSessionLive(targetId, {
      isTranscribing: true,
      speechProgress: undefined,
      speechStageStartedAt: Date.now(),
    });
    setSelectedNodeId(null);
    setHighlightedNodeIds(new Set());
    try {
      await api.transcribeSavedAudio(targetId, {
        startSec,
        asrModel: session.speechConfig.streamingAsrModel || "nemotron-3.5",
        diarizationModel: session.speechConfig.diarizationModel,
        autoMap: session.autoMap,
        clearExisting: startSec === 0 && session.turns.length > 0,
      });
    } catch (err) {
      failClientJob(targetId, "Speech", err);
    } finally {
      pendingClientJobsRef.current.delete(targetId);
    }
  };

  const handleAudioTimeUpdate = useCallback(
    (sec: number, playing: boolean) => {
      if (!session || !playing) {
        setPlayingTurnId(null);
        return;
      }
      const active = session.turns.find(
        (t) => sec >= t.startSec - 0.15 && sec <= t.endSec + 0.35
      );
      if (active && active.id !== playingTurnId) {
        setPlayingTurnId(active.id);
        const linked = session.nodes
          .filter((n) => n.turnIds.includes(active.id))
          .map((n) => n.id);
        if (linked.length > 0) {
          setHighlightedNodeIds(new Set(linked));
        }
      }
    },
    [session, playingTurnId]
  );

  const handleToggleDemo = async () => {
    if (!session) return;
    let targetId = session.id;
    try {
      if (isDemoRunning) {
        await api.stopDemo(session.id);
        patchSessionLive(session.id, { isDemoRunning: false });
      } else {
        let targetSession = session;
        const hasRealContent =
          Boolean(session.audio) ||
          session.turns.some((t) => t.source !== "demo");
        if (hasRealContent) {
          const { session: created } = await api.createSession({
            title: "Live Demo",
          });
          targetSession = created;
          showSession(created);
          await invalidateSessions();
        }
        targetId = targetSession.id;
        setSelectedNodeId(null);
        setHighlightedNodeIds(new Set());
        setLens("all");
        patchSessionLive(targetId, { isDemoRunning: true });
        await api.startDemo(targetId, { intervalMs: 1750 });
      }
    } catch (err) {
      patchSessionLive(targetId, { isDemoRunning: false });
      reportError("Demo", err);
    }
  };

  const handleQuickAddChild = async (
    parentId: string | null,
    type: IBISNodeType
  ) => {
    if (!session) return;
    const defaultLabel = `New ${IBIS_NODE_META[type].shortName}${
      type === "question" ? "?" : ""
    }`;
    try {
      const res = await api.applyMapOps(session.id, {
        actor: "human",
        summary: `Added ${IBIS_NODE_META[type].shortName} node`,
        ops: [
          {
            op: "add_node",
            type,
            label: defaultLabel,
            parentId,
          },
        ],
      });
      if (res.affectedNodeIds[0]) {
        setSelectedNodeId(res.affectedNodeIds[0]);
      }
    } catch (err) {
      reportError("Map", err);
    }
  };

  const handleSelectTurn = (turn: TranscriptTurn) => {
    if (!session) return;
    if (session.audio) {
      setSeekRequest({ sec: turn.startSec, nonce: Date.now() });
    }
    const linked = session.nodes
      .filter((n) => n.turnIds.includes(turn.id))
      .map((n) => n.id);
    if (linked.length > 0) {
      setHighlightedNodeIds(new Set(linked));
      setSelectedNodeId(linked[0]);
    } else {
      setHighlightedNodeIds(new Set());
    }
  };

  if (authRequired) {
    return (
      <Suspense fallback={<div className="w-screen h-screen bg-[#FAF9F6]" />}>
        <SignInScreen />
      </Suspense>
    );
  }

  return (
    <>
      {/* While switching, the previous session is still on screen: inert blocks mouse and
          keyboard so no action runs against it. */}
      <div
        className={`w-screen h-screen flex flex-col overflow-hidden bg-[#FAF9F6] transition-opacity ${
          isSwitching ? "opacity-60" : ""
        }`}
        inert={isSwitching}
        aria-busy={isSwitching}
      >
        {/* Hidden input for empty-state upload CTA */}
        <input
          ref={uploadInputRef}
          type="file"
          accept="audio/*,video/*,.wav,.mp3,.m4a,.ogg,.flac,.webm,.mp4"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleUploadAudio(f);
            e.target.value = "";
          }}
        />

        <TopBar
          session={session}
          sessions={sessions}
          isListening={isListening}
          micLevel={micLevel}
          isTranscribing={isTranscribing}
          isDemoRunning={isDemoRunning}
          speechMessage={speechMessage}
          speechProgress={speechProgress}
          speechElapsedSec={speechElapsedSec}
          mapperBusy={mapperBusy}
          mapperMessage={mapperMessage}
          onSelectSession={(id) => void handleSelectSession(id)}
          onCreateSession={() => void handleCreateSession()}
          onDeleteSession={(id) => void handleDeleteSession(id)}
          onRenameSession={(title) => {
            if (session) {
              void api
                .updateSession(session.id, { title })
                .catch((err) => reportError("Session", err));
            }
          }}
          onToggleMic={() => void handleToggleMic()}
          onUploadAudio={(f) => void handleUploadAudio(f)}
          onOpenYouTubeModal={() => openPanel("youtube")}
          onStopTranscribing={() => {
            if (session) void api.stopTranscription(session.id);
          }}
          onToggleDemo={() => void handleToggleDemo()}
          onOpenAgentModal={() => openPanel("agent")}
          onOpenSettings={() => openPanel("settings")}
          inboxItems={inboxItems}
          inboxSummary={inboxSummary}
          onDismissInboxItem={handleDismissInboxItem}
          onMarkAllInboxRead={handleMarkAllInboxRead}
          onClearInbox={handleClearInbox}
          onHighlightNodes={handleHighlightNodes}
        />

        <ConklinMetrics
          stats={stats}
          lens={lens}
          onChangeLens={(next) => {
            setLens(next);
            setHighlightedNodeIds(new Set());
          }}
        />

        <div className="flex-1 flex min-h-0 overflow-hidden">
          {session ? (
            <TranscriptPanel
              session={session}
              partialText={partialText}
              highlightedTurnIds={highlightedTurnIds}
              playingTurnId={playingTurnId}
              seekRequest={seekRequest}
              activeSpeakerFilter={activeSpeakerFilter}
              mapperBusy={mapperBusy}
              isTranscribing={isTranscribing}
              speechMessage={speechMessage}
              speechProgress={speechProgress}
              speechElapsedSec={speechElapsedSec}
              onAudioTimeUpdate={handleAudioTimeUpdate}
              onTranscribeSavedAudio={(sec) => void handleTranscribeSavedAudio(sec)}
              onTrimAudio={async (params) => {
                try {
                  const { session: updated } = await api.trimSessionAudio(
                    session.id,
                    params
                  );
                  cacheSession(updated);
                  setSelectedNodeId(null);
                  setHighlightedNodeIds(new Set());
                  await invalidateSessions();
                } catch (err) {
                  reportError("Audio", err);
                }
              }}
              onStopTranscribing={() => void api.stopTranscription(session.id)}
              onSelectTurn={handleSelectTurn}
              onReassignTurnSpeaker={(turnId, patch) =>
                void api.updateTurnSpeaker(session.id, turnId, patch)
              }
              onFilterSpeaker={(spkId) => {
                setActiveSpeakerFilter(spkId);
                setHighlightedNodeIds(new Set());
              }}
              onRenameSpeaker={(spkId, name) =>
                void api.renameSpeaker(session.id, spkId, name)
              }
              onSubmitManualTurn={async (speakerChannel, text) => {
                await api.addTurn(
                  session.id,
                  { speakerChannel, text, source: "manual" },
                  session.autoMap
                );
              }}
              onToggleAutoMap={(autoMap) =>
                void api.updateSession(session.id, { autoMap })
              }
              onAnalyzeUnmapped={() =>
                void api
                  .analyzeMap(session.id, false)
                  .catch((err) => reportError("Mapper", err))
              }
              onDropAudioFile={(f) => void handleUploadAudio(f)}
            />
          ) : (
            <TranscriptPanelSkeleton />
          )}

          <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
            <HostContextBar
              items={session?.hostContext}
              speakers={session?.speakers}
              onAddContext={(category: HostContextCategory, summary: string) => {
                if (!session) return;
                void api.applyMapOps(session.id, {
                  actor: "human",
                  summary: `Added session ${category.replace(/_/g, " ")} context`,
                  ops: [{ op: "add_host_context", category, summary }],
                });
              }}
              onRemoveContext={(id: string) => {
                if (!session) return;
                void api.applyMapOps(session.id, {
                  actor: "human",
                  ops: [{ op: "remove_host_context", id }],
                });
              }}
              onFocusTurn={(turnId) => {
                const turn = session?.turns.find((t) => t.id === turnId);
                if (turn) handleSelectTurn(turn);
              }}
            />

            {session && stats ? (
              <DialogueMapCanvas
                session={session}
                stats={stats}
                lens={lens}
                activeSpeakerFilter={activeSpeakerFilter}
                selectedNodeId={selectedNodeId}
                highlightedNodeIds={highlightedNodeIds}
                recentNodeIds={recentNodeIds}
                onSelectNode={(id) => {
                  setSelectedNodeId(id);
                  if (!id) setHighlightedNodeIds(new Set());
                }}
                onQuickAddChild={(parentId, type) =>
                  void handleQuickAddChild(parentId, type)
                }
                onStartDemo={() => void handleToggleDemo()}
                onTriggerUpload={() => uploadInputRef.current?.click()}
                onOpenYouTube={() => openPanel("youtube")}
              />
            ) : (
              <DialogueMapCanvasPlaceholder />
            )}
          </div>

          <NodeInspector
            session={session}
            selectedNode={selectedNode}
            onClose={() => setSelectedNodeId(null)}
            onUpdateNode={(id, patch) => {
              if (!session) return;
              void api.applyMapOps(session.id, {
                actor: "human",
                ops: [{ op: "update_node", id, ...patch }],
              });
            }}
            onDeleteNode={(id) => {
              setSelectedNodeId(null);
              if (!session) return;
              void api.applyMapOps(session.id, {
                actor: "human",
                summary: "Removed node branch",
                ops: [{ op: "delete_node", id, cascade: true }],
              });
            }}
            onAddChild={(parentId, type, label) => {
              if (!session) return;
              void api.applyMapOps(session.id, {
                actor: "human",
                summary: `Added ${IBIS_NODE_META[type].shortName} node`,
                ops: [{ op: "add_node", parentId, type, label }],
              });
            }}
            onFocusTurn={(turnId) => {
              const turn = session?.turns.find((t) => t.id === turnId);
              if (turn) handleSelectTurn(turn);
            }}
            onSelectNode={(id) => setSelectedNodeId(id)}
          />
        </div>

        {/* Panels load on demand (see components/panels.tsx) */}
        <Suspense fallback={null}>
          {session && url.panel === "agent" && (
            <AgentModal session={session} onClose={closePanel} />
          )}

          {session && url.panel === "settings" && (
            <SettingsModal
              session={session}
              onClose={closePanel}
              onUpdateSpeechConfig={async (patch) => {
                const { session: updated } = await api.updateSession(session.id, {
                  speechConfig: patch,
                });
                cacheSession(updated);
              }}
            />
          )}

          {session && url.panel === "youtube" && (
            <YouTubeModal
              session={session}
              onClose={closePanel}
              onStartImport={(params) => handleImportYouTube(params)}
            />
          )}
        </Suspense>
      </div>

      {/* Screen-reader live announcements for incoming errors and warnings */}
      <div className="sr-only" role="status" aria-live="polite">
        {liveAnnouncement}
      </div>
    </>
  );
}
