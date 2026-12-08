import { useMemo, useSyncExternalStore } from "react";
import useSWR, { mutate, type SWRConfiguration } from "swr";
import type { DialogueSession } from "@shared/schemas/models";
import type { SessionSSEEvent } from "@shared/schemas/events";
import { api, ApiError, type SessionSummary } from "@/lib/api";

/** SWR cache keys. A `null` key (see useSession) means "nothing to fetch yet": no cache entry. */
export const keys = {
  sessions: ["sessions"] as const,
  session: (id: string) => ["session", id] as const,
  speechStatus: ["speech", "status"] as const,
  mapperConfig: ["mapper", "config"] as const,
  localMapperModels: (baseUrl: string) => ["mapper", "models", baseUrl] as const,
  voices: ["voices"] as const,
};

export function isUnauthorized(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

/** App-wide SWR options (passed to <SWRConfig> in main.tsx). */
export const swrConfig: SWRConfiguration = {
  // Don't hammer the server with retries for auth failures or missing sessions
  onErrorRetry: (err, _key, _config, revalidate, { retryCount }) => {
    if (err instanceof ApiError && err.status < 500) return;
    if (retryCount >= 2) return;
    setTimeout(() => void revalidate({ retryCount }), 1000 * 2 ** retryCount);
  },
};

/**
 * Live title/counts/recency for the switcher. Kept off the SWR list key so a map tick
 * cannot cancel an in-flight refresh (for example a session delete).
 */
type ListOverlay = Pick<
  SessionSummary,
  "title" | "nodeCount" | "turnCount" | "speakerCount" | "updatedAt"
>;
const listOverlays = new Map<string, ListOverlay>();
let overlayVersion = 0;
const overlayListeners = new Set<() => void>();

function summaryOf(session: DialogueSession): ListOverlay {
  return {
    title: session.title,
    nodeCount: session.nodes.length,
    turnCount: session.turns.length,
    speakerCount: session.speakers.length,
    updatedAt: session.updatedAt,
  };
}

function publishListOverlay(sessionId: string, overlay: ListOverlay) {
  const prev = listOverlays.get(sessionId);
  if (
    prev &&
    prev.updatedAt === overlay.updatedAt &&
    prev.title === overlay.title &&
    prev.nodeCount === overlay.nodeCount &&
    prev.turnCount === overlay.turnCount &&
    prev.speakerCount === overlay.speakerCount
  ) {
    return;
  }
  listOverlays.set(sessionId, overlay);
  overlayVersion += 1;
  for (const listener of overlayListeners) listener();
}

function subscribeOverlays(listener: () => void) {
  overlayListeners.add(listener);
  return () => overlayListeners.delete(listener);
}

/** The fetched list, with newer live summaries laid on top and ordered by `updatedAt`. */
export function mergeSessionList(list: SessionSummary[] | undefined): SessionSummary[] | undefined {
  if (!list || listOverlays.size === 0) return list;
  let changed = false;
  const merged = list.map((row) => {
    const overlay = listOverlays.get(row.id);
    if (!overlay || overlay.updatedAt < row.updatedAt) return row;
    if (
      overlay.updatedAt === row.updatedAt &&
      overlay.title === row.title &&
      overlay.nodeCount === row.nodeCount &&
      overlay.turnCount === row.turnCount &&
      overlay.speakerCount === row.speakerCount
    ) {
      return row;
    }
    changed = true;
    return { ...row, ...overlay };
  });
  if (!changed) return list;
  return merged.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function useSessions() {
  const swr = useSWR<SessionSummary[]>(keys.sessions, async () => (await api.listSessions()).sessions);
  const version = useSyncExternalStore(subscribeOverlays, () => overlayVersion, () => overlayVersion);
  const data = useMemo(() => mergeSessionList(swr.data), [swr.data, version]);
  // Only the fields App reads. The loading flags would re-render the map on every list refresh.
  return { data, error: swr.error };
}

/**
 * The open session; `null` while none is chosen yet. Its live SSE stream keeps this cache
 * entry current (see applySessionEvent), so it never revalidates on its own. While switching
 * to a session that isn't cached yet, the previous one stays as `data` (keepPreviousData).
 */
export function useSession(id: string | null) {
  return useSWR<DialogueSession>(
    id ? keys.session(id) : null,
    async ([, sessionId]: readonly [string, string]) => (await api.getSession(sessionId)).session,
    {
      keepPreviousData: true,
      revalidateIfStale: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
    }
  );
}

export function useSpeechStatus() {
  return useSWR(keys.speechStatus, () => api.getSpeechStatus());
}

export function useMapperConfig() {
  return useSWR(keys.mapperConfig, () => api.getMapperConfig());
}

export function useLocalMapperModels(baseUrl: string | null) {
  return useSWR(
    baseUrl ? keys.localMapperModels(baseUrl) : null,
    ([, , url]: readonly [string, string, string]) => api.listLocalMapperModels(url),
    {
      revalidateOnFocus: false,
      shouldRetryOnError: false,
    }
  );
}

export function useVoices() {
  return useSWR(keys.voices, async () => (await api.listVoices()).voices);
}

/** Puts a session the server just returned into the cache. */
export function cacheSession(session: DialogueSession): void {
  void mutate(keys.session(session.id), session, { revalidate: false });
}

/**
 * Drops a session's cache entry, error included. Without this, opening a session that failed
 * to load would show the old error again at once, before the new attempt even starts.
 */
export function forgetSession(id: string): void {
  void mutate(keys.session(id), undefined, { revalidate: false });
}

/** Drops a deleted session's live switcher summary. */
export function forgetListOverlay(id: string): void {
  if (!listOverlays.delete(id)) return;
  overlayVersion += 1;
  for (const listener of overlayListeners) listener();
}

/** Refetches the session list; resolves to the fresh list. */
export function invalidateSessions(): Promise<SessionSummary[] | undefined> {
  return mutate<SessionSummary[]>(keys.sessions);
}

/** Refetches everything cached (e.g. after signing in, when it all failed with 401). */
export function revalidateAll(): Promise<unknown[]> {
  return mutate(() => true);
}

/** Applies one live SSE event to a cached session. Pure: returns the next session. */
export function reduceSessionEvent(
  prev: DialogueSession,
  evt: SessionSSEEvent
): DialogueSession {
  switch (evt.type) {
    case "session.snapshot":
      return evt.session;

    case "session.updated":
      return {
        ...prev,
        title: evt.title,
        rootFocus: evt.rootFocus,
        meetingStartedAt: evt.meetingStartedAt,
        attendees: evt.attendees,
        autoMap: evt.autoMap,
      };

    case "session.audio":
      return { ...prev, audio: evt.audio, updatedAt: new Date().toISOString() };

    case "session.context_updated": {
      const hostSet = new Set(evt.hostTurnIds || []);
      return {
        ...prev,
        hostContext: evt.hostContext,
        turns:
          hostSet.size > 0
            ? prev.turns.map((t) => (hostSet.has(t.id) ? { ...t, kind: "host_context" } : t))
            : prev.turns,
      };
    }

    case "speaker.updated": {
      const exists = prev.speakers.some((s) => s.id === evt.speaker.id);
      const speakers = exists
        ? prev.speakers.map((s) => (s.id === evt.speaker.id ? evt.speaker : s))
        : [...prev.speakers, evt.speaker].sort((a, b) => a.channel - b.channel);
      return { ...prev, speakers };
    }

    case "transcript.turn":
      if (prev.turns.some((t) => t.id === evt.turn.id)) return prev;
      return { ...prev, turns: [...prev.turns, evt.turn] };

    case "transcript.turn_updated":
      return {
        ...prev,
        turns: prev.turns.map((t) => (t.id === evt.turn.id ? evt.turn : t)),
      };

    case "transcript.turns_batch": {
      const existingIds = new Set(prev.turns.map((t) => t.id));
      const fresh = evt.turns.filter((t) => !existingIds.has(t.id));
      return { ...prev, turns: [...prev.turns, ...fresh] };
    }

    case "map.updated": {
      const activity = evt.activity
        ? [...prev.activity.slice(-79), evt.activity]
        : prev.activity;
      // Mark turns referenced by nodes as mapped. Leave already-mapped turns as the same objects
      // so a map tick doesn't copy the whole transcript.
      const referencedTurns = new Set<string>();
      for (const n of evt.nodes) {
        for (const tid of n.turnIds) referencedTurns.add(tid);
      }
      let marked = false;
      const turns = prev.turns.map((t) => {
        if (!referencedTurns.has(t.id) || t.mapped) return t;
        marked = true;
        return { ...t, mapped: true };
      });
      return {
        ...prev,
        nodes: evt.nodes,
        crossLinks: evt.crossLinks,
        activity,
        turns: marked ? turns : prev.turns,
      };
    }

    // Transient status events don't change the session itself
    case "transcript.partial":
    case "mapper.status":
    case "speech.status":
      return prev;
  }
}

/**
 * Writes a live SSE event into the cached session. Speech and mapper status don't change the
 * session, so they never touch the cache (a deep compare of a long transcript on every partial
 * was the live-mic hitch). Title and counts patch the session list in place instead of refetching it.
 */
export function applySessionEvent(sessionId: string, evt: SessionSSEEvent): void {
  if (
    evt.type === "transcript.partial" ||
    evt.type === "speech.status" ||
    evt.type === "mapper.status"
  ) {
    return;
  }
  const key = keys.session(sessionId);
  if (evt.type === "session.snapshot") {
    void mutate(key, evt.session, { revalidate: false });
    publishListOverlay(sessionId, summaryOf(evt.session));
    return;
  }
  void mutate<DialogueSession>(
    key,
    (prev) => {
      if (!prev) return prev;
      const next = reduceSessionEvent(prev, evt);
      if (
        (evt.type === "session.updated" || evt.type === "map.updated") &&
        evt.updatedAt
      ) {
        publishListOverlay(sessionId, {
          title: next.title,
          nodeCount: next.nodes.length,
          turnCount: next.turns.length,
          speakerCount: next.speakers.length,
          updatedAt: evt.updatedAt,
        });
      }
      return next;
    },
    { revalidate: false }
  );
}
