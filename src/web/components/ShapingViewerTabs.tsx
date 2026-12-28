import { useEffect, useMemo, useRef, useState } from "react";
import type { TaskShaping } from "@shared/shaping.ts";
import { api } from "../lib/api.ts";
import { COPY_FEEDBACK_LABEL, useCopyFeedback } from "../lib/clipboard.ts";
import { buildMatcher, matchesIn, stepIndex } from "../lib/documentFind.ts";
import { sessionCheckoutIsGone, type FileSelectOptions } from "../lib/sessionFiles.ts";
import { FindBar } from "./FindBar.tsx";
import { Highlighted, type HighlightHit } from "./Highlighted.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The pieces of "Context this session received" that are not the dialog itself: its tabs, the
 * delivered text with find and Copy text, and the file list a repository-files shaper gets. Each is
 * drawn from props alone (the dialog owns the fetches), so a test reads the markup it returns.
 */

export type ViewerTabId = "delivered" | "shapers" | "skills";

const TAB_LABELS: Record<ViewerTabId, string> = {
  delivered: "Delivered text",
  shapers: "Shapers",
  skills: "Skills",
};

const TAB_HINTS: Record<ViewerTabId, string> = {
  delivered: "The task context exactly as the agent received it",
  shapers: "What each shaper answered, and the files a repository-files shaper reads",
  skills: "The skills the router chose for this task",
};

/** The tabs this launch has: Skills only when a router routed some, whatever became of them. */
export function viewerTabs(record: Pick<TaskShaping, "skills">): ViewerTabId[] {
  return record.skills && record.skills.length > 0 ? ["delivered", "shapers", "skills"] : ["delivered", "shapers"];
}

/** The DOM id of a tab and of the panel it controls, so the two name each other. */
const tabDomId = (id: ViewerTabId): string => `task-context-tab-${id}`;
const panelDomId = (id: ViewerTabId): string => `task-context-panel-${id}`;

/**
 * The tablist. A hand-rolled tablist like Settings' storage tabs: one tab in the tab order, the
 * arrow keys, Home and End move between them, and the panel the active tab controls is
 * `panelDomId(current)`. A `modal-bleed` band, so its rule reaches the dialog's border while its
 * buttons keep the shell's inset.
 */
export function ShapingViewerTabs({
  tabs,
  current,
  onChoose,
}: {
  tabs: readonly ViewerTabId[];
  current: ViewerTabId;
  onChoose: (tab: ViewerTabId) => void;
}): React.JSX.Element {
  const refs = useRef(new Map<ViewerTabId, HTMLButtonElement>());
  const onKey = (event: React.KeyboardEvent) => {
    const at = tabs.indexOf(current);
    const next = event.key === "ArrowRight" ? (at + 1) % tabs.length
      : event.key === "ArrowLeft" ? (at - 1 + tabs.length) % tabs.length
      : event.key === "Home" ? 0
      : event.key === "End" ? tabs.length - 1
      : -1;
    if (next < 0) return;
    event.preventDefault();
    const target = tabs[next]!;
    onChoose(target);
    refs.current.get(target)?.focus();
  };
  return (
    <div className="modal-bleed task-context-tabs" role="tablist" aria-label="Context sections">
      {tabs.map((id) => (
        <Tooltip key={id} label={TAB_HINTS[id]}>
          <button
            ref={(element) => {
              if (element) refs.current.set(id, element);
              else refs.current.delete(id);
            }}
            id={tabDomId(id)}
            type="button"
            role="tab"
            aria-selected={current === id}
            aria-controls={panelDomId(id)}
            tabIndex={current === id ? 0 : -1}
            className={`task-context-tab${current === id ? " is-active" : ""}`}
            onClick={() => onChoose(id)}
            onKeyDown={onKey}
          >
            {TAB_LABELS[id]}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

/** The scrolling panel of the active tab, a `modal-bleed` band that keeps the shell's inset itself. */
export function ShapingViewerPanel({ tab, children }: { tab: ViewerTabId; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="modal-bleed task-context-body" role="tabpanel" id={panelDomId(tab)} aria-labelledby={tabDomId(tab)}>
      {children}
    </div>
  );
}

/** The matches of `query` in `text`, as the highlighter and the counter both read them. */
export function deliveredHits(text: string, query: string, caseSensitive: boolean): HighlightHit[] {
  const matcher = buildMatcher(query, { caseSensitive });
  return matcher ? matchesIn(text, matcher).map((range, at) => ({ ...range, key: `delivered-${at}` })) : [];
}

/**
 * The delivered text exactly as stored, with find and Copy text. The `<pre>` holds the string and
 * nothing else: find only wraps matches in `<mark>`, so the element's text is still the stored text,
 * and Copy text copies the stored string itself, never what is drawn.
 */
export function DeliveredText({
  text,
  findOpen,
  onFindOpen,
  onFindClose,
}: {
  text: string;
  findOpen: boolean;
  onFindOpen: () => void;
  onFindClose: () => void;
}): React.JSX.Element {
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [index, setIndex] = useState(0);
  const [focusNonce, setFocusNonce] = useState(0);
  const copy = useCopyFeedback({ resetOn: text });
  const pre = useRef<HTMLPreElement>(null);
  const hits = useMemo(() => (findOpen ? deliveredHits(text, query, caseSensitive) : []), [findOpen, text, query, caseSensitive]);
  const current = hits.length > 0 ? Math.min(index, hits.length - 1) : -1;
  const currentKey = current >= 0 ? hits[current]!.key : null;
  // Keys count matches (`delivered-0` is the first match of any query), so the match's place in the
  // text and the query itself are dependencies too: a new query whose first match is elsewhere
  // scrolls to it even though the key did not change.
  const currentStart = current >= 0 ? hits[current]!.start : -1;
  useEffect(() => {
    if (!currentKey) return;
    pre.current?.querySelector(`[data-find-key="${currentKey}"]`)?.scrollIntoView({ block: "nearest" });
  }, [currentKey, currentStart, query, caseSensitive]);
  return (
    <section className="task-context-delivered" aria-label="Delivered in turn one">
      <div className="task-context-delivered-bar">
        <span className="task-context-delivered-head">Delivered in turn one</span>
        <span className="task-context-delivered-tools">
          <Tooltip label="Find in the delivered text">
            <button
              type="button"
              className="btn btn-sm"
              aria-pressed={findOpen}
              onClick={() => {
                if (findOpen) setFocusNonce((nonce) => nonce + 1);
                else onFindOpen();
              }}
            >
              Find
            </button>
          </Tooltip>
          <Tooltip label="Copy the delivered text exactly as the agent received it">
            <button type="button" className="btn btn-sm" onClick={() => void copy.copy(text)}>
              {copy.copied ? COPY_FEEDBACK_LABEL : "Copy text"}
            </button>
          </Tooltip>
        </span>
      </div>
      {copy.error !== null && <p className="settings-error" role="alert">{copy.error}</p>}
      {findOpen && (
        <FindBar
          label="Find in delivered text"
          query={query}
          onQuery={(next) => {
            setQuery(next);
            setIndex(0);
          }}
          caseSensitive={caseSensitive}
          onCaseSensitive={(on) => {
            setCaseSensitive(on);
            setIndex(0);
          }}
          count={query === "" ? null : hits.length}
          index={current}
          focusNonce={focusNonce}
          onStep={(direction) => setIndex(stepIndex(hits.length, current, direction))}
          onClose={onFindClose}
        />
      )}
      <pre ref={pre} className="task-context-delivered-text" role="region" aria-label="Delivered text" tabIndex={0}>
        {hits.length > 0 ? <Highlighted text={text} hits={hits} currentKey={currentKey} /> : text}
      </pre>
    </section>
  );
}

/** What the dialog knows about the session's worktree, for the Open buttons. */
export type WorktreeStatus = "idle" | "checking" | "present" | "gone";

/**
 * Whether the session's worktree is still there, asked once, and only once `needed`: the dialog
 * lists a file with Open on it. Only a daemon answer that says the checkout is gone counts as gone;
 * any other failure leaves Open on, and Files reports its own error if the open then fails.
 */
export function useWorktreeStatus(sessionId: string | undefined, needed: boolean): WorktreeStatus {
  const [status, setStatus] = useState<WorktreeStatus>("idle");
  // The session whose check is running or done, so a re-render never asks twice.
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (!needed || !sessionId || asked.current === sessionId) return;
    asked.current = sessionId;
    setStatus("checking");
    void api.listFiles(sessionId).then((result) => {
      if (asked.current === sessionId) setStatus(sessionCheckoutIsGone(result) ? "gone" : "present");
    });
  }, [needed, sessionId]);
  useEffect(() => () => {
    asked.current = null;
  }, []);
  return status;
}

export const WORKTREE_GONE_WORDS = "This session's worktree is gone.";
export const FILES_CHANGED_WORDS = "This shaper changed since this launch. It reads these files now.";
export const DEFINITIONS_UNREADABLE_WORDS = "Mission Control could not read the current shaper definitions, so it cannot confirm which definition each shaper ran.";
export const FILES_UNCONFIRMED_WORDS = "Mission Control cannot confirm this is the definition that ran.";
export const PRIMARY_COPY_WORDS = "Open shows the primary repository's copy.";

/**
 * The files a repository-files shaper reads, under that shaper on the Shapers tab.
 *
 * `match`: each file with **Open**, which asks for a read-only open. `changed`: the files the
 * shaper reads now, without Open. `unknown`: no list, only the reason there is none. Open is
 * disabled with its reason while the worktree is gone and while the check is still running.
 */
export function ShaperFiles({
  label,
  files,
  match,
  worktree,
  multiRepository,
  onOpen,
}: {
  label: string;
  files: readonly string[];
  match: "match" | "changed" | "unknown";
  worktree: WorktreeStatus;
  multiRepository: boolean;
  /** Absent when the surface cannot open a file, which draws the list without Open. */
  onOpen?: (path: string, options: FileSelectOptions) => void;
}): React.JSX.Element {
  if (match === "unknown") {
    return <span className="task-context-note" role="note">{FILES_UNCONFIRMED_WORDS}</span>;
  }
  const gone = worktree === "gone";
  const canOpen = match === "match" && onOpen !== undefined;
  return (
    <span className="task-context-files" role="group" aria-label={`Files ${label} reads`}>
      <span className="task-context-definition">
        {match === "changed" ? FILES_CHANGED_WORDS : files.length > 0 ? "Reads these files" : "Reads no files"}
      </span>
      {files.length > 0 && (
        <ul className="task-context-file-list">
          {files.map((path, at) => (
            <li key={`${at} ${path}`} className="task-context-file">
              <code>{path}</code>
              {canOpen && (
                <Tooltip label={gone ? WORKTREE_GONE_WORDS : `Open ${path} in Files, read only`}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={gone || worktree === "checking" || worktree === "idle"}
                    aria-label={`Open ${path}`}
                    onClick={() => onOpen(path, { readOnly: true })}
                  >
                    Open
                  </button>
                </Tooltip>
              )}
            </li>
          ))}
        </ul>
      )}
      {canOpen && gone && <span className="task-context-note" role="note">{WORKTREE_GONE_WORDS}</span>}
      {canOpen && multiRepository && !gone && <span className="task-context-note" role="note">{PRIMARY_COPY_WORDS}</span>}
    </span>
  );
}

/** Whether any listed shaper offers Open, so the dialog checks the worktree only when it will matter. */
export function offersOpen(
  rows: ReadonlyArray<{ match: "match" | "changed" | "unknown"; files: readonly string[] | null }>,
  canOpen: boolean,
): boolean {
  return canOpen && rows.some((row) => row.match === "match" && row.files !== null && row.files.length > 0);
}
