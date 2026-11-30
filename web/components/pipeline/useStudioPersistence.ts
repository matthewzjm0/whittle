"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type { RefObject } from "react";
import { saveActivePipeline } from "./studio-helpers";
import { initialState, restoreState, serializeState, STORAGE_KEY } from "./studio-state";

type PersistenceOptions = {
  setStatus: (status: string) => void;
  /** A chat run is in progress; autosave waits for it. */
  busy: boolean;
  /** Set by user edits to the active pipeline; autosave only saves what the user changed, never fresh imports. */
  userEditRef: RefObject<boolean>;
};

/**
 * Owns the studio state and keeps it in browser storage: loads it after hydration, writes it
 * debounced (flushed when the tab hides or closes), and autosaves pipeline edits.
 */
export function useStudioPersistence({ setStatus, busy, userEditRef }: PersistenceOptions) {
  const [state, setState] = useState(initialState);
  const [ready, setReady] = useState(false);
  // Set when the saved workspace could not be read: nothing is written until the user chooses what to do, so a
  // workspace from another version is never silently overwritten.
  const [storageLocked, setStorageLocked] = useState(false);
  // Set when another tab saved this workspace: writing our older copy would erase its changes (a reply that arrived
  // there, a run it started), so this tab stops saving until it is reloaded.
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  const changedElsewhereRef = useRef(false);
  const unparsedStorageRef = useRef<string | null>(null);
  const stateRef = useRef(state);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedStorageRef = useRef<string | null>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      unparsedStorageRef.current = raw;
      // Browser persistence is loaded after hydration, never during server rendering.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (raw) setState(restoreState(raw));
      unparsedStorageRef.current = null;
    } catch {
      setStorageLocked(true);
      setStatus("Saved workspace could not be loaded and was left untouched.");
    }
    setReady(true);
  }, [setStatus]);

  /** The unreadable saved text, for downloading before it is replaced. */
  const unreadableStorage = useCallback(() => unparsedStorageRef.current, []);

  /**
   * The user chose to continue (start fresh or restore a backup): keep a copy of the unreadable text under a second
   * key when there is room, then save normally again.
   */
  const unlockStorage = useCallback(() => {
    const raw = unparsedStorageRef.current;
    if (raw !== null) {
      try { localStorage.setItem(`${STORAGE_KEY}.unreadable`, raw); } catch { /* No room for a copy; the user was offered a download. */ }
    }
    unparsedStorageRef.current = null;
    savedStorageRef.current = null;
    setStorageLocked(false);
  }, []);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY || event.newValue === null || event.newValue === savedStorageRef.current) return;
      changedElsewhereRef.current = true;
      setChangedElsewhere(true);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const persist = useEffectEvent(() => {
    if (!ready || unparsedStorageRef.current !== null || changedElsewhereRef.current) return;
    const serialized = serializeState(stateRef.current);
    if (serialized === savedStorageRef.current) return;
    try {
      localStorage.setItem(STORAGE_KEY, serialized);
      savedStorageRef.current = serialized;
    } catch {
      setStatus("Browser storage is full or unavailable. Recent workspace changes may not be saved.");
    }
  });

  // Debounced writes: dragging a block or typing a name no longer serializes the workspace per event.
  useEffect(() => {
    stateRef.current = state;
    if (!ready || storageLocked) return;
    persistTimerRef.current = setTimeout(() => { persistTimerRef.current = null; persist(); }, 400);
    return () => {
      if (persistTimerRef.current !== null) { clearTimeout(persistTimerRef.current); persistTimerRef.current = null; }
    };
  }, [ready, state, storageLocked]);

  // The pending debounce is flushed when the tab closes, hides, or the editor unmounts.
  useEffect(() => {
    const flush = () => {
      if (persistTimerRef.current !== null) { clearTimeout(persistTimerRef.current); persistTimerRef.current = null; }
      persist();
    };
    const onVisibilityChange = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      flush();
    };
  }, []);

  // Autosave: shortly after the user edits the active pipeline, save it. Imports and generated drafts stay
  // unsaved until edited or saved by hand, so their HTTP blocks are reviewed before Chat can run them.
  useEffect(() => {
    if (!ready || !state.autosavePipelines || busy || !userEditRef.current) return;
    const timer = setTimeout(() => {
      userEditRef.current = false;
      setState(saveActivePipeline);
    }, 1000);
    return () => clearTimeout(timer);
  }, [ready, busy, state.autosavePipelines, state.graph, state.pipelineName, state.input, state.activePipelineId, userEditRef]);

  return { state, setState, ready, stateRef, storageLocked, unreadableStorage, unlockStorage, changedElsewhere };
}
