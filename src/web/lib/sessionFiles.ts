import { featureAction } from "./experience.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionFileDocument, SessionFileEntry } from "@shared/types.ts";
import { api, type SessionFileRecheck } from "./api.ts";
import { pathDefaultsToPreview } from "./workspaceLinks.ts";

export type FileSaveState =
  | "saved"
  | "modified"
  | "saving"
  | "offline"
  | "failed"
  | "conflict"
  | "readonly";

export interface FileConflictState {
  revision?: string;
  text: string | null;
  deleted: boolean;
}

export interface FileBuffer {
  document: SessionFileDocument;
  text: string;
  savedText: string;
  saveState: FileSaveState;
  error: string | null;
  conflict: FileConflictState | null;
}

export interface SessionFilesState {
  files: SessionFileEntry[];
  listState: "idle" | "loading" | "ready" | "failed";
  listError: string | null;
  openError: string | null;
  selectedPath: string | null;
  mode: "preview" | "editor";
  buffers: Record<string, FileBuffer>;
  /**
   * The paths opened read only on purpose (`select`'s `readOnly` option), and kept so until the
   * operator opens the same path another way. A buffer for one of them is `readonly` whatever the
   * server's `editable` says, on every load and re-check. Absent when none was asked for.
   */
  readOnlyPaths?: Readonly<Record<string, true>>;
}

/** What `select` can be asked besides the path. */
export interface FileSelectOptions {
  /**
   * Show the file without letting this window edit it. Only an explicit request sets it, and the
   * request ends with the next `select` of the same path that does not carry it.
   */
  readOnly?: boolean;
}

export interface SessionFilesController {
  sessions: Record<string, SessionFilesState>;
  /**
   * The checkout listing by session, for readers that must answer "is this a real file?"
   * about many paths at once and synchronously - the transcript's path links. Absent until
   * something asked; `warmPaths` is that ask. It refreshes when a conversation mounts so a
   * file created since the last visit is linkable on the first render, and shares that new
   * request with `probe` (see `listPaths`), so those two can never hold different answers.
   *
   * The Files tab is NOT on that shared request. `ensure` and `refresh` list the checkout
   * themselves and publish the result here, which converges the ANSWER without sharing the
   * REQUEST - opening a transcript and then its Files tab costs two listings. That is the
   * accurate promise, and it is the one worth keeping: what matters is that no two readers
   * disagree about which files exist, not that the daemon is asked exactly once.
   */
  pathIndex: Record<string, ReadonlySet<string>>;
  ensure: (sessionId: string) => void;
  refresh: (sessionId: string) => void;
  /**
   * Re-read one open document if it has moved on disk since it was loaded, so an agent's edit
   * re-renders where the reader is looking. A buffer with local edits is left alone.
   */
  recheck: (sessionId: string, path: string) => void;
  /** Refresh `pathIndex` when a session conversation mounts, retaining the old set in flight. */
  warmPaths: (sessionId: string) => void;
  probe: (sessionId: string, path: string) => Promise<boolean>;
  select: (sessionId: string, path: string, options?: FileSelectOptions) => void;
  setMode: (sessionId: string, mode: "preview" | "editor") => void;
  edit: (sessionId: string, path: string, text: string) => void;
  flush: (sessionId: string, path?: string) => void;
  retry: (sessionId: string, path: string) => void;
  reloadDisk: (sessionId: string, path: string) => void;
  overwriteDisk: (sessionId: string, path: string) => void;
  drop: (sessionId: string) => void;
}

const EMPTY_SESSION: SessionFilesState = {
  files: [], listState: "idle", listError: null, selectedPath: null,
  openError: null, mode: "preview", buffers: {},
};

export class LatestFileRequests {
  private sequence = 0;
  private readonly latest = new Map<string, number>();

  begin(key: string): number {
    const request = ++this.sequence;
    this.latest.set(key, request);
    return request;
  }

  isCurrent(key: string, request: number): boolean {
    return this.latest.get(key) === request;
  }

  forgetSession(sessionId: string): void {
    const prefix = `${sessionId}\0`;
    for (const key of this.latest.keys()) {
      if (key.startsWith(prefix)) this.latest.delete(key);
    }
  }
}

export function updateExistingSession(
  all: Record<string, SessionFilesState>,
  id: string,
  fn: (session: SessionFilesState) => SessionFilesState,
): Record<string, SessionFilesState> {
  const current = all[id];
  if (!current) return all;
  const updated = fn(current);
  return updated === current ? all : { ...all, [id]: updated };
}

function hasLocalFileChanges(buffer: FileBuffer): boolean {
  return buffer.saveState !== "saved" && buffer.saveState !== "readonly";
}

/**
 * Whether a failed listing of a session's checkout says the checkout is gone: the daemon answered
 * 404 "session checkout is unavailable" (the worktree was removed) or "no such session". Any other
 * failure - a timeout, a 5xx, an unreachable daemon - says nothing about the checkout.
 */
export function sessionCheckoutIsGone(result: { ok: boolean; error?: string; status?: number }): boolean {
  return !result.ok && result.status === 404
    && (result.error === "session checkout is unavailable" || result.error === "no such session");
}

/** The buffer for `filePath`, by own key: a file named `constructor` has none until it is loaded. */
function bufferAt(state: Pick<SessionFilesState, "buffers">, filePath: string): FileBuffer | undefined {
  return Object.hasOwn(state.buffers, filePath) ? state.buffers[filePath] : undefined;
}

/**
 * Whether `filePath` was opened read only. Own keys only, so a file named `constructor` or
 * `toString` is never read as a request through `Object.prototype`.
 */
function isReadOnlyPath(state: Pick<SessionFilesState, "readOnlyPaths">, filePath: string): boolean {
  return state.readOnlyPaths !== undefined && Object.hasOwn(state.readOnlyPaths, filePath);
}

/** Whether this window may edit the buffer: the server allows it and it was not opened read only. */
export function isBufferEditable(buffer: FileBuffer): boolean {
  return buffer.document.editable && buffer.saveState !== "readonly";
}

/**
 * Record, or end, a read-only request for `filePath`, as `select` does. A request lands only on a
 * buffer with no unsaved edits: one that holds edits is opened as it is, so no edit is hidden, and
 * its path is not remembered as read only either. A request that does land makes a loaded buffer
 * `readonly` at once; a normal open of the same path ends it, and the forced reload that follows
 * restores the buffer's own state.
 */
export function applyReadOnlyRequest(
  state: SessionFilesState,
  filePath: string,
  readOnly: boolean,
): SessionFilesState {
  const asked = state.readOnlyPaths ?? {};
  const buffer = bufferAt(state, filePath);
  if (!readOnly) {
    if (!isReadOnlyPath(state, filePath)) return state;
    const { [filePath]: _ended, ...rest } = asked;
    return { ...state, readOnlyPaths: rest };
  }
  if (buffer && hasLocalFileChanges(buffer)) return state;
  return {
    ...state,
    readOnlyPaths: { ...asked, [filePath]: true },
    buffers: buffer ? { ...state.buffers, [filePath]: { ...buffer, saveState: "readonly" } } : state.buffers,
  };
}

/**
 * The two ways the bytes on disk can be older than what the human is looking at - which
 * matters to any reader that goes to the FILE rather than to this buffer (every "Open in"
 * target does).
 *
 * They are split because the ANSWER differs, not the question: a pending write will land,
 * so a caller waits for it; an unwritten one will not, so a caller that waits waits
 * forever and one that proceeds shows the version before the edit. Together they are
 * `hasLocalFileChanges` above, which is why neither may be spelled out at a call site -
 * a third state added to `FileSaveState` has to land in exactly one of these.
 */
export function isSavePending(buffer: FileBuffer): boolean {
  return buffer.saveState === "modified" || buffer.saveState === "saving";
}

/** Edits exist, are NOT on disk, and nothing is going to write them: the refusal case. */
export function hasUnwrittenEdits(buffer: FileBuffer): boolean {
  return hasLocalFileChanges(buffer) && !isSavePending(buffer);
}

export function applyFileLoadFailure(
  state: SessionFilesState,
  filePath: string,
  error: string,
): SessionFilesState {
  const buffer = bufferAt(state, filePath);
  let buffers = state.buffers;
  if (buffer && !hasLocalFileChanges(buffer)) {
    buffers = { ...state.buffers };
    delete buffers[filePath];
  }
  if (state.selectedPath !== filePath && buffers === state.buffers) return state;
  return {
    ...state,
    buffers,
    openError: state.selectedPath === filePath ? error : state.openError,
  };
}

export function applyFileLoadSuccess(
  state: SessionFilesState,
  filePath: string,
  doc: SessionFileDocument,
  force: boolean,
): SessionFilesState {
  const current = bufferAt(state, filePath);
  const selected = state.selectedPath === filePath;
  if (force && current && hasLocalFileChanges(current)) {
    return selected && state.openError ? { ...state, openError: null } : state;
  }
  return {
    ...state,
    mode: selected
      ? doc.kind === "image"
        ? "preview"
        : doc.kind === "html" || doc.kind === "markdown"
          ? state.mode
          : "editor"
      : state.mode,
    openError: selected ? null : state.openError,
    buffers: {
      ...state.buffers,
      [filePath]: {
        document: doc,
        text: doc.text ?? "",
        savedText: doc.text ?? "",
        saveState: doc.editable && !isReadOnlyPath(state, filePath) ? "saved" : "readonly",
        error: doc.error,
        conflict: null,
      },
    },
  };
}

/**
 * Apply a re-check of an open document.
 *
 * A failed check keeps what is on screen: a file mid-rewrite or briefly gone reads as a failure
 * here, and blanking the reader for it would be worse than one stale frame. The next check that
 * succeeds brings the document up to date as usual.
 *
 * A newer file applies only onto the buffer the check was taken against: still clean, and still
 * at `known`. The check is a round trip, and anything that lands inside it - a keystroke, the
 * reader's own save, a newer load - is fresher than this answer, so the answer is dropped rather
 * than allowed to put an older disk read over it.
 */
export function applyFileRecheck(
  state: SessionFilesState,
  filePath: string,
  known: string,
  result: SessionFileRecheck,
): SessionFilesState {
  if (!result.ok || result.unchanged) return state;
  const current = bufferAt(state, filePath);
  if (!current || hasLocalFileChanges(current) || current.document.revision !== known) return state;
  return applyFileLoadSuccess(state, filePath, result.file, true);
}

/**
 * The one checkout listing behind both the ambiguous-link probe and the transcript's path
 * links, memoized per session, and the rules for when a transcript may share it.
 *
 * Two callers meant two `git ls-files` runs over the same checkout and, worse, two answers
 * to "does this file exist" that could disagree while one was in flight. Those two and no
 * more: the Files tab's `ensure` and `refresh` list for themselves, because they need the
 * full `SessionFileEntry` rows and the request-ordering guard that goes with rendering a
 * list, and publish into `pathIndex` instead.
 *
 * A class rather than closures in the hook so the ordering below can be driven directly
 * with listings that resolve out of order, which no render-only test can do.
 */
export class WorkspacePathListings {
  private readonly pending = new Map<string, Promise<ReadonlySet<string>>>();
  /** Sessions a transcript has already asked to list, so a re-ask never reuses that request. */
  private readonly asked = new Set<string>();

  constructor(
    private readonly list: (sessionId: string) => Promise<ReadonlySet<string>>,
    /** The store's own request generations, so its `forgetSession` reaches these too. */
    private readonly requests: LatestFileRequests,
  ) {}

  /** The shared listing, taken once and reused until something asks again. */
  paths(sessionId: string): Promise<ReadonlySet<string>> {
    let pending = this.pending.get(sessionId);
    if (!pending) {
      pending = this.list(sessionId);
      this.pending.set(sessionId, pending);
    }
    return pending;
  }

  /**
   * A transcript asking for the listing, answered with the paths, or null when a newer ask
   * or a drop has superseded this one while it was in flight.
   *
   * A resolved listing is a snapshot, not durable checkout state. The agent can create a
   * report while its conversation is closed; reusing that promise on the next open leaves
   * the path as dead prose until Files performs its separate listing. So an ask made while
   * an index already stands (`hasIndex`) lists again, and later probes share the new answer.
   *
   * The same holds for a re-ask that arrives while the FIRST listing is still in flight:
   * there is no index yet, but that request was taken before the file this re-ask is for -
   * a mock-up presented mid-turn - so sharing it would answer the new question with the old
   * checkout. Which is also why the older listing must not land after the newer one: the
   * generation booked here drops it.
   *
   * That generation is load bearing for a dropped session too. A warm still in flight when
   * the session goes away would otherwise land afterwards and write an index back for a
   * session nobody is showing, and if the id is ever reused the new transcript would link
   * against the OLD checkout's files. "Is the key still absent" cannot see this, because
   * after a drop it is absent by design.
   */
  async warm(sessionId: string, hasIndex: boolean): Promise<ReadonlySet<string> | null> {
    if (hasIndex || this.asked.has(sessionId)) this.pending.delete(sessionId);
    this.asked.add(sessionId);
    const key = `${sessionId}\0paths`;
    const request = this.requests.begin(key);
    const paths = await this.paths(sessionId);
    return this.requests.isCurrent(key, request) ? paths : null;
  }

  /** The next asker lists again; whatever is already rendered stays standing until then. */
  invalidate(sessionId: string): void {
    this.pending.delete(sessionId);
  }

  /** The session is gone. Its in-flight generations are the store's `forgetSession`. */
  forget(sessionId: string): void {
    this.pending.delete(sessionId);
    this.asked.delete(sessionId);
  }
}

export function useSessionFilesStore(connected: boolean): SessionFilesController {
  const [sessions, setSessions] = useState<Record<string, SessionFilesState>>({});
  const [pathIndex, setPathIndex] = useState<Record<string, ReadonlySet<string>>>({});
  const sessionsRef = useRef(sessions);
  const pathIndexRef = useRef(pathIndex);
  const connectedRef = useRef(connected);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const inFlight = useRef(new Set<string>());
  const requests = useRef(new LatestFileRequests());
  const [listings] = useState(() => new WorkspacePathListings(
    (sessionId) => api.listFiles(sessionId).then((result) => (
      new Set(result.ok ? result.files.map((file) => file.path) : [])
    )),
    requests.current,
  ));
  sessionsRef.current = sessions;
  pathIndexRef.current = pathIndex;
  connectedRef.current = connected;

  /** The listing a written link's probe shares with the transcript; see `WorkspacePathListings`. */
  const listPaths = useCallback(
    (sessionId: string): Promise<ReadonlySet<string>> => listings.paths(sessionId),
    [listings],
  );

  /** A listing the Files tab just fetched answers the transcript's question too. */
  const publishPaths = useCallback((sessionId: string, files: SessionFileEntry[]) => {
    const paths: ReadonlySet<string> = new Set(files.map((file) => file.path));
    setPathIndex((all) => {
      const next = { ...all, [sessionId]: paths };
      pathIndexRef.current = next;
      return next;
    });
  }, []);

  const update = useCallback((id: string, fn: (s: SessionFilesState) => SessionFilesState) => {
    setSessions((all) => {
      const next = { ...all, [id]: fn(all[id] ?? EMPTY_SESSION) };
      sessionsRef.current = next;
      return next;
    });
  }, []);

  const updateExisting = useCallback((id: string, fn: (s: SessionFilesState) => SessionFilesState) => {
    setSessions((all) => {
      const next = updateExistingSession(all, id, fn);
      sessionsRef.current = next;
      return next;
    });
  }, []);

  const loadFile = useCallback(async (sessionId: string, filePath: string, force = false): Promise<boolean> => {
    const existing = sessionsRef.current[sessionId]?.buffers[filePath];
    if (existing && !force) return true;
    const key = `${sessionId}\0file\0${filePath}`;
    const request = requests.current.begin(key);
    const result = await api.readFile(sessionId, filePath);
    if (!requests.current.isCurrent(key, request)) return result.ok;
    if (!result.ok) {
      updateExisting(sessionId, (s) => applyFileLoadFailure(s, filePath, result.error));
      return false;
    }
    updateExisting(sessionId, (s) => applyFileLoadSuccess(s, filePath, result.file, force));
    return true;
  }, [updateExisting]);

  const ensure = useCallback((sessionId: string) => {
    const current = sessionsRef.current[sessionId];
    if (current && current.listState !== "idle" && current.listState !== "failed") return;
    const key = `${sessionId}\0list`;
    const request = requests.current.begin(key);
    update(sessionId, (s) => ({ ...s, listState: "loading", listError: null }));
    void api.listFiles(sessionId).then((result) => {
      if (!requests.current.isCurrent(key, request)) return;
      if (!result.ok) {
        updateExisting(sessionId, (s) => ({ ...s, listState: "failed", listError: result.error }));
        return;
      }
      const retained = sessionsRef.current[sessionId];
      if (!retained) return;
      publishPaths(sessionId, result.files);
      const selected = retained.selectedPath ?? result.files[0]?.path ?? null;
      updateExisting(sessionId, (s) => ({
        ...s,
        files: result.files,
        listState: "ready",
        listError: null,
        selectedPath: selected,
      }));
      if (selected) void loadFile(sessionId, selected);
    });
  }, [loadFile, publishPaths, update, updateExisting]);

  const save = useCallback(async (sessionId: string, filePath: string, forceRevision?: string) => {
    const key = `${sessionId}\0${filePath}`;
    if (inFlight.current.has(key)) return;
    const buffer = sessionsRef.current[sessionId]?.buffers[filePath];
    if (!buffer || !isBufferEditable(buffer) || buffer.saveState === "saved") return;
    if (buffer.saveState === "conflict" && !forceRevision) return;
    if (!connectedRef.current) {
      update(sessionId, (s) => ({
        ...s, buffers: { ...s.buffers, [filePath]: { ...s.buffers[filePath]!, saveState: "offline" } },
      }));
      return;
    }
    inFlight.current.add(key);
    const sentText = buffer.text;
    const expected = forceRevision ?? buffer.document.revision;
    update(sessionId, (s) => ({
      ...s, buffers: { ...s.buffers, [filePath]: { ...s.buffers[filePath]!, saveState: "saving", error: null } },
    }));
    const result = await api.saveFile(sessionId, filePath, sentText, expected);
    inFlight.current.delete(key);
    const retained = sessionsRef.current[sessionId]?.buffers[filePath];
    if (!retained) return;
    if (result.ok && result.revision) {
      updateExisting(sessionId, (s) => {
        const latest = s.buffers[filePath];
        if (!latest) return s;
        const needsAnother = latest.text !== sentText;
        return {
          ...s,
          buffers: {
            ...s.buffers,
            [filePath]: {
              ...latest,
              document: { ...latest.document, revision: result.revision!, mtime: result.mtime ?? latest.document.mtime },
              savedText: sentText,
              saveState: needsAnother ? "modified" : "saved",
              error: null,
              conflict: null,
            },
          },
        };
      });
      setTimeout(() => {
        if (sessionsRef.current[sessionId]?.buffers[filePath]?.saveState === "modified") {
          void save(sessionId, filePath);
        }
      }, 0);
      return;
    }
    if (result.status === 409) {
      updateExisting(sessionId, (s) => {
        const latest = s.buffers[filePath];
        if (!latest) return s;
        return {
          ...s,
          buffers: {
            ...s.buffers,
            [filePath]: {
              ...latest,
              saveState: "conflict",
              error: result.error ?? "File changed on disk",
              conflict: {
                revision: result.currentRevision,
                text: result.currentText ?? null,
                deleted: result.deleted ?? false,
              },
            },
          },
        };
      });
      return;
    }
    updateExisting(sessionId, (s) => {
      const latest = s.buffers[filePath];
      if (!latest) return s;
      return {
        ...s,
        buffers: {
          ...s.buffers,
          [filePath]: {
            ...latest,
            saveState: connectedRef.current ? "failed" : "offline",
            error: result.error ?? "Save failed",
          },
        },
      };
    });
  }, [update, updateExisting]);

  const schedule = useCallback((sessionId: string, filePath: string) => {
    const key = `${sessionId}\0${filePath}`;
    const old = timers.current.get(key);
    if (old) clearTimeout(old);
    timers.current.set(key, setTimeout(() => {
      timers.current.delete(key);
      void save(sessionId, filePath);
    }, 750));
  }, [save]);

  const select = useCallback((sessionId: string, filePath: string, options?: FileSelectOptions) => {
    const previous = sessionsRef.current[sessionId]?.selectedPath;
    if (previous !== filePath) featureAction("files", "select");
    if (previous && previous !== filePath) void save(sessionId, previous);
    update(sessionId, (s) => applyReadOnlyRequest({
      ...s,
      selectedPath: filePath,
      openError: null,
      mode: pathDefaultsToPreview(filePath) ? "preview" : "editor",
    }, filePath, options?.readOnly === true));
    void loadFile(sessionId, filePath, true);
  }, [loadFile, save, update]);

  const probe = useCallback(async (sessionId: string, filePath: string): Promise<boolean> => {
    const listed = sessionsRef.current[sessionId];
    if (listed?.listState === "ready") return listed.files.some((file) => file.path === filePath);
    return (await listPaths(sessionId)).has(filePath);
  }, [listPaths]);

  const warmPaths = useCallback((sessionId: string) => {
    // Kept standing while the refresh is in flight, so a re-ask never blanks the links.
    const previous = pathIndexRef.current[sessionId];
    void listings.warm(sessionId, Boolean(previous)).then((paths) => {
      if (!paths) return;
      setPathIndex((all) => {
        // A listing that lost a race to Files' `ensure` or `refresh` must not replace the
        // newer one. Identity is the generation here: publishPaths always installs a new Set.
        if (all[sessionId] !== previous) return all;
        const next = { ...all, [sessionId]: paths };
        pathIndexRef.current = next;
        return next;
      });
    });
  }, [listings]);

  const edit = useCallback((sessionId: string, filePath: string, text: string) => {
    update(sessionId, (s) => {
      const buffer = s.buffers[filePath];
      if (!buffer || !isBufferEditable(buffer) || buffer.saveState === "conflict") return s;
      return {
        ...s,
        buffers: { ...s.buffers, [filePath]: { ...buffer, text, saveState: "modified", error: null } },
      };
    });
    schedule(sessionId, filePath);
  }, [schedule, update]);

  const flush = useCallback((sessionId: string, filePath?: string) => {
    const selected = filePath ?? sessionsRef.current[sessionId]?.selectedPath;
    if (selected) void save(sessionId, selected);
  }, [save]);

  const refresh = useCallback((sessionId: string) => {
    // The promise cache is dropped so the next asker re-lists, but `pathIndex` is left
    // standing until the new listing lands below: clearing it here would un-link every
    // path in the open transcript for the length of one `git ls-files`, and leave them
    // that way if the re-list fails.
    listings.invalidate(sessionId);
    const key = `${sessionId}\0list`;
    const request = requests.current.begin(key);
    update(sessionId, (s) => ({ ...s, listState: "loading", listError: null }));
    void api.listFiles(sessionId).then((result) => {
      if (!requests.current.isCurrent(key, request)) return;
      if (!result.ok) return updateExisting(sessionId, (s) => ({ ...s, listState: "failed", listError: result.error }));
      publishPaths(sessionId, result.files);
      updateExisting(sessionId, (s) => ({ ...s, files: result.files, listState: "ready", listError: null }));
      const selected = sessionsRef.current[sessionId]?.selectedPath;
      const buffer = selected ? sessionsRef.current[sessionId]?.buffers[selected] : null;
      if (selected && buffer?.saveState === "saved") void loadFile(sessionId, selected, true);
    });
  }, [listings, loadFile, publishPaths, update, updateExisting]);

  const recheck = useCallback((sessionId: string, filePath: string) => {
    const buffer = sessionsRef.current[sessionId]?.buffers[filePath];
    // A buffer with edits of its own is the conflict path's business, and its save will
    // report a newer file on disk as a conflict rather than have it overwritten here.
    if (!buffer || hasLocalFileChanges(buffer) || !buffer.document.revision) return;
    const key = `${sessionId}\0recheck\0${filePath}`;
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    const known = buffer.document.revision;
    void api.readFileIfChanged(sessionId, filePath, known).then((result) => {
      inFlight.current.delete(key);
      updateExisting(sessionId, (s) => applyFileRecheck(s, filePath, known, result));
    });
  }, [updateExisting]);

  const setMode = useCallback((sessionId: string, mode: "preview" | "editor") => {
    update(sessionId, (s) => ({ ...s, mode }));
  }, [update]);

  const retry = useCallback((sessionId: string, filePath: string) => void save(sessionId, filePath), [save]);
  const reloadDisk = useCallback((sessionId: string, filePath: string) => {
    const conflict = sessionsRef.current[sessionId]?.buffers[filePath]?.conflict;
    if (!conflict || conflict.deleted || conflict.text == null || !conflict.revision) return;
    update(sessionId, (s) => {
      const buffer = s.buffers[filePath]!;
      return {
        ...s,
        buffers: {
          ...s.buffers,
          [filePath]: {
            ...buffer,
            document: { ...buffer.document, revision: conflict.revision! },
            text: conflict.text!, savedText: conflict.text!, saveState: "saved", error: null, conflict: null,
          },
        },
      };
    });
  }, [update]);
  const overwriteDisk = useCallback((sessionId: string, filePath: string) => {
    const revision = sessionsRef.current[sessionId]?.buffers[filePath]?.conflict?.revision;
    if (revision) void save(sessionId, filePath, revision);
  }, [save]);
  const drop = useCallback((sessionId: string) => {
    requests.current.forgetSession(sessionId);
    listings.forget(sessionId);
    setPathIndex((all) => {
      if (!all[sessionId]) return all;
      const next = { ...all };
      delete next[sessionId];
      pathIndexRef.current = next;
      return next;
    });
    for (const [key, timer] of timers.current) {
      if (key.startsWith(`${sessionId}\0`)) {
        clearTimeout(timer);
        timers.current.delete(key);
      }
    }
    setSessions((all) => {
      const next = { ...all };
      delete next[sessionId];
      sessionsRef.current = next;
      return next;
    });
  }, [listings]);

  useEffect(() => {
    if (!connected) return;
    for (const [sessionId, state] of Object.entries(sessionsRef.current)) {
      for (const [filePath, buffer] of Object.entries(state.buffers)) {
        if (buffer.saveState === "offline") void save(sessionId, filePath);
      }
    }
  }, [connected, save]);

  useEffect(() => () => {
    for (const timer of timers.current.values()) clearTimeout(timer);
  }, []);

  return useMemo(() => ({
    sessions, pathIndex, ensure, refresh, recheck, warmPaths, probe, select, setMode, edit, flush,
    retry, reloadDisk, overwriteDisk, drop,
  }), [
    sessions, pathIndex, ensure, refresh, recheck, warmPaths, probe, select, setMode, edit, flush,
    retry, reloadDisk, overwriteDisk, drop,
  ]);
}

export interface WorkspacePathsWarmKey {
  sessionId: string;
  /**
   * The newest transcript message while the session is between turns, or null mid-turn.
   * An empty string is a settled transcript with no messages yet.
   */
  settledOn: string | null;
  /**
   * Mid-turn only: the newest recent turn that names a previewable path the listing lacks
   * (`unlistedArtifactTurn`), or null. Absent or null between turns, where `settledOn`
   * already re-asks for every message that lands.
   */
  presenting?: string | null;
}

/**
 * Whether a transcript should ask for its checkout listing again.
 *
 * Once when a session's transcript first shows, and again whenever a new message lands while
 * the session is between turns. The second is what makes a file the agent wrote while the
 * operator was watching - a report, a mock-up - linkable and previewable in the very turn
 * that names it. A listing taken only on mount predates every such file, so the turn
 * presenting it rendered its path as dead text until something remounted the conversation.
 *
 * Keyed on the newest message rather than on seeing the session leave `working`: a turn can
 * start and finish between two renders, so a dashboard may never observe the working state
 * at all, while the message it produced always arrives. Mid-turn the settled key is null, so
 * a streaming turn's frames - and the tool calls writing its files - never each pay for a
 * `git ls-files`.
 *
 * Mid-turn is not always brief, though. A turn that presents its mock-ups and then blocks on
 * `request_input` stays `working` for as long as the operator takes to decide, which is the
 * whole time they need those mock-ups. So a turn that names a page or image the listing does
 * not hold re-asks once, mid-turn, keyed on that turn (`presenting`). `asked` is every
 * presenting turn this transcript has already re-asked for: a path the agent named but never
 * wrote stays unlisted after the re-ask, and must not cost a listing on every frame after.
 */
export function shouldWarmWorkspacePaths(
  previous: WorkspacePathsWarmKey | null,
  next: WorkspacePathsWarmKey,
  asked: ReadonlySet<string> = new Set(),
): boolean {
  if (previous?.sessionId !== next.sessionId) return true;
  if (next.settledOn !== null && next.settledOn !== previous.settledOn) return true;
  const presenting = next.presenting ?? null;
  return presenting !== null && presenting !== (previous.presenting ?? null) && !asked.has(presenting);
}

/**
 * The checkout listing behind one session's transcript, asked for only when a transcript
 * is actually on screen.
 *
 * A hook rather than two props because the read and the ask are one decision: a caller
 * that reads the index without warming it renders dead paths for ever, and one that warms
 * without reading pays for a listing it never uses. `enabled` is where the cost is
 * declined - a session with no checkout has nothing to list. `settledOn` re-asks when a turn
 * lands, and `presenting` when a turn still running names a page the listing lacks; see
 * `shouldWarmWorkspacePaths`. The optional controller is for the render-only tests that stub
 * it away; there is no session-files store in a `renderToStaticMarkup` tree, and no effects
 * run there either.
 */
export function useWorkspacePaths(
  files: SessionFilesController | undefined,
  sessionId: string,
  enabled: boolean,
  settledOn: string | null = "",
  presenting: string | null = null,
): ReadonlySet<string> | null {
  const warm = files?.warmPaths;
  const warmedFor = useRef<{
    key: WorkspacePathsWarmKey;
    warm: (id: string) => void;
    asked: Set<string>;
  } | null>(null);
  useEffect(() => {
    if (!enabled || !warm) {
      warmedFor.current = null;
      return;
    }
    const next = { sessionId, settledOn, presenting };
    // A replaced store holds no index for this session, so it is asked as if for the first time.
    const prior = warmedFor.current?.warm === warm ? warmedFor.current : null;
    const asked = prior?.key.sessionId === sessionId ? prior.asked : new Set<string>();
    const ask = shouldWarmWorkspacePaths(prior?.key ?? null, next, asked);
    if (presenting !== null) asked.add(presenting);
    warmedFor.current = { key: next, warm, asked };
    if (ask) warm(sessionId);
  }, [enabled, sessionId, warm, settledOn, presenting]);
  return (enabled ? files?.pathIndex?.[sessionId] : null) ?? null;
}
