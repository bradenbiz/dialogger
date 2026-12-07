import { useCallback, useEffect, useState } from "react";
import { useSyncExternalStore } from "react";

/** Per-session speech/mapper flags. Mic level is not here: it updates many times a second. */
export interface SpeechStatus {
  isTranscribing: boolean;
  isDemoRunning: boolean;
  speechMessage?: string;
  speechProgress?: number;
  speechStageStartedAt?: number;
  mapperBusy: boolean;
  mapperMessage?: string;
  mapperProgress?: number;
  fixingTranscript: boolean;
}

const EMPTY: SpeechStatus = {
  isTranscribing: false,
  isDemoRunning: false,
  mapperBusy: false,
  fixingTranscript: false,
};

type StatusPatch =
  | Partial<SpeechStatus>
  | ((prev: SpeechStatus | undefined) => Partial<SpeechStatus>);

const statusBySession = new Map<string, SpeechStatus>();
const statusListeners = new Map<string, Set<() => void>>();
const partialBySession = new Map<string, string>();
const partialListeners = new Map<string, Set<() => void>>();

let listening = false;
const listenListeners = new Set<() => void>();
const levelListeners = new Set<(level: number) => void>();

function emit(map: Map<string, Set<() => void>>, id: string) {
  const set = map.get(id);
  if (!set) return;
  for (const fn of set) fn();
}

function subscribeMap(
  map: Map<string, Set<() => void>>,
  id: string | undefined,
  fn: () => void
) {
  if (!id) return () => {};
  let set = map.get(id);
  if (!set) {
    set = new Set();
    map.set(id, set);
  }
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0) map.delete(id);
  };
}

export function getSpeechStatus(sessionId: string | undefined): SpeechStatus {
  if (!sessionId) return EMPTY;
  return statusBySession.get(sessionId) ?? EMPTY;
}

export function patchSpeechStatus(sessionId: string, patch: StatusPatch): void {
  const prev = statusBySession.get(sessionId);
  const delta = typeof patch === "function" ? patch(prev) : patch;
  const base = prev ?? EMPTY;
  const keys = Object.keys(delta) as (keyof SpeechStatus)[];
  if (prev && keys.every((k) => Object.is(base[k], delta[k]))) return;
  statusBySession.set(sessionId, { ...EMPTY, ...prev, ...delta });
  emit(statusListeners, sessionId);
}

export function setPartialText(sessionId: string, text: string): void {
  const prev = partialBySession.get(sessionId) ?? "";
  if (prev === text) return;
  if (text) partialBySession.set(sessionId, text);
  else partialBySession.delete(sessionId);
  emit(partialListeners, sessionId);
}

export function clearLiveSession(sessionId: string): void {
  if (statusBySession.delete(sessionId)) emit(statusListeners, sessionId);
  if (partialBySession.delete(sessionId)) emit(partialListeners, sessionId);
}

export function getListening(): boolean {
  return listening;
}

export function setListening(on: boolean): void {
  if (listening === on) return;
  listening = on;
  for (const fn of listenListeners) fn();
}

/** Pushes a mic level straight to the meter. Does not render React. */
export function setMicLevel(level: number): void {
  for (const fn of levelListeners) fn(level);
}

export function subscribeMicLevel(fn: (level: number) => void): () => void {
  levelListeners.add(fn);
  return () => levelListeners.delete(fn);
}

function useSessionSnapshot<T>(
  sessionId: string | undefined,
  listeners: Map<string, Set<() => void>>,
  get: () => T
): T {
  const subscribe = useCallback(
    (fn: () => void) => subscribeMap(listeners, sessionId, fn),
    [listeners, sessionId]
  );
  return useSyncExternalStore(subscribe, get, get);
}

export function useSpeechStatus(sessionId: string | undefined): SpeechStatus {
  return useSessionSnapshot(sessionId, statusListeners, () => getSpeechStatus(sessionId));
}

export function useTranscribing(sessionId: string | undefined): boolean {
  return useSessionSnapshot(
    sessionId,
    statusListeners,
    () => getSpeechStatus(sessionId).isTranscribing
  );
}

export function useDemoRunning(sessionId: string | undefined): boolean {
  return useSessionSnapshot(
    sessionId,
    statusListeners,
    () => getSpeechStatus(sessionId).isDemoRunning
  );
}

export function useMapperBusy(sessionId: string | undefined): boolean {
  return useSessionSnapshot(
    sessionId,
    statusListeners,
    () => getSpeechStatus(sessionId).mapperBusy
  );
}

export function useFixingTranscript(sessionId: string | undefined): boolean {
  return useSessionSnapshot(
    sessionId,
    statusListeners,
    () => getSpeechStatus(sessionId).fixingTranscript
  );
}

export function usePartialText(sessionId: string | undefined): string {
  return useSessionSnapshot(sessionId, partialListeners, () =>
    sessionId ? (partialBySession.get(sessionId) ?? "") : ""
  );
}

export function useListening(): boolean {
  const subscribe = useCallback((fn: () => void) => {
    listenListeners.add(fn);
    return () => listenListeners.delete(fn);
  }, []);
  return useSyncExternalStore(subscribe, getListening, getListening);
}

/** True while an empty session has live mic, transcription, demo, mapper, or partial caption activity. */
export function useHasLiveActivity(sessionId: string | undefined): boolean {
  const subscribe = useCallback(
    (fn: () => void) => {
      if (!sessionId) return () => {};
      listenListeners.add(fn);
      const unsubStatus = subscribeMap(statusListeners, sessionId, fn);
      const unsubPartial = subscribeMap(partialListeners, sessionId, fn);
      return () => {
        listenListeners.delete(fn);
        unsubStatus();
        unsubPartial();
      };
    },
    [sessionId]
  );
  const get = () => {
    if (!sessionId) return false;
    if (listening) return true;
    const status = getSpeechStatus(sessionId);
    if (
      status.isTranscribing ||
      status.isDemoRunning ||
      status.mapperBusy ||
      status.fixingTranscript
    ) {
      return true;
    }
    return Boolean(partialBySession.get(sessionId));
  };
  return useSyncExternalStore(subscribe, get, get);
}

/** Seconds spent in the current indeterminate speech stage. Ticks only this component. */
export function useSpeechElapsed(status: SpeechStatus): number {
  const [elapsed, setElapsed] = useState(0);
  const show = status.isTranscribing && status.speechProgress === undefined;
  const startedAt = status.speechStageStartedAt;
  const message = status.speechMessage;
  useEffect(() => {
    if (!show) {
      setElapsed(0);
      return;
    }
    const origin = startedAt ?? Date.now();
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - origin) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [show, message, startedAt]);
  return elapsed;
}
