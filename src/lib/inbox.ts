import type { ConklinMapStats } from "@shared/ibis";

export type InboxSeverity = "error" | "warning" | "info";

export interface InboxEvent {
  id: string;
  severity: InboxSeverity;
  source: string;
  message: string;
  timestamp: number;
  unread: boolean;
}

export interface InboxItem {
  id: string;
  severity: InboxSeverity;
  source: string;
  message: string;
  /** Epoch ms for event items; omitted for live derived facilitation signals. */
  timestamp?: number;
  unread: boolean;
  /** Optional IBIS node IDs to highlight/select on the map when clicked. */
  nodeIds?: string[];
  /** True for live session signals derived from Conklin stats. */
  live?: boolean;
}

export interface InboxSummary {
  total: number;
  unread: number;
  counts: Record<InboxSeverity, number>;
  highestUnreadSeverity: InboxSeverity | null;
}

export const MAX_INBOX_EVENTS = 50;

let nextSeq = 1;

export function nudgeInboxId(sessionId: string, nudgeId: string): string {
  return `nudge:${sessionId}:${nudgeId}`;
}

/**
 * Prepends an event to the inbox list. If an event with the same severity and message
 * already exists, refreshes its timestamp, marks it unread, and moves it to the top.
 */
export function appendInboxEvent(
  events: InboxEvent[],
  input: { severity: InboxSeverity; source: string; message: string },
  now = Date.now()
): InboxEvent[] {
  const message = input.message.trim();
  if (!message) return events;

  const existingIdx = events.findIndex(
    (e) => e.severity === input.severity && e.message === message
  );
  if (existingIdx !== -1) {
    const existing = events[existingIdx];
    const updated: InboxEvent = {
      ...existing,
      source: input.source,
      timestamp: now,
      unread: true,
    };
    return [
      updated,
      ...events.slice(0, existingIdx),
      ...events.slice(existingIdx + 1),
    ];
  }

  const created: InboxEvent = {
    id: `evt-${now}-${nextSeq++}`,
    severity: input.severity,
    source: input.source,
    message,
    timestamp: now,
    unread: true,
  };
  return [created, ...events].slice(0, MAX_INBOX_EVENTS);
}

/**
 * Combines concrete inbox events (newest first) with live Conklin facilitation nudges
 * for the active session (warnings before info, excluding dismissed nudges).
 */
export function buildInboxItems(
  events: InboxEvent[],
  sessionId: string | undefined,
  nudges: ConklinMapStats["nudges"] | undefined,
  seenNudgeIds: ReadonlySet<string>,
  dismissedNudgeIds: ReadonlySet<string>
): InboxItem[] {
  if (!sessionId || !nudges || nudges.length === 0) {
    return events;
  }

  const liveWarnings: InboxItem[] = [];
  const liveInfos: InboxItem[] = [];

  for (const nudge of nudges) {
    const id = nudgeInboxId(sessionId, nudge.id);
    if (dismissedNudgeIds.has(id)) continue;
    const severity: InboxSeverity =
      nudge.severity === "attention" ? "warning" : "info";
    const item: InboxItem = {
      id,
      severity,
      source: "Facilitation",
      message: nudge.message,
      unread: !seenNudgeIds.has(id),
      nodeIds: nudge.nodeIds,
      live: true,
    };
    if (severity === "warning") liveWarnings.push(item);
    else liveInfos.push(item);
  }

  return [...events, ...liveWarnings, ...liveInfos];
}

export function summarizeInbox(items: InboxItem[]): InboxSummary {
  const counts: Record<InboxSeverity, number> = {
    error: 0,
    warning: 0,
    info: 0,
  };
  let unread = 0;
  let hasUnreadError = false;
  let hasUnreadWarning = false;
  let hasUnreadInfo = false;

  for (const item of items) {
    counts[item.severity]++;
    if (item.unread) {
      unread++;
      if (item.severity === "error") hasUnreadError = true;
      else if (item.severity === "warning") hasUnreadWarning = true;
      else hasUnreadInfo = true;
    }
  }

  const highestUnreadSeverity: InboxSeverity | null = hasUnreadError
    ? "error"
    : hasUnreadWarning
      ? "warning"
      : hasUnreadInfo
        ? "info"
        : null;

  return {
    total: items.length,
    unread,
    counts,
    highestUnreadSeverity,
  };
}
