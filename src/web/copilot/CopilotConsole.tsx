import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { MoreHorizontal, Sparkles, X } from "lucide-react";
import {
  COPILOT_GREETING,
  COPILOT_HEIGHT_MAX_PERCENT,
  COPILOT_HEIGHT_MIN_PERCENT,
  COPILOT_LEFT_WIDTH_MAX,
  COPILOT_LEFT_WIDTH_MIN,
  COPILOT_STARTERS,
  copilotPrivacyNote,
  type CopilotConsoleSize,
} from "@shared/copilot-console.ts";
import {
  COPILOT_MEMORY_PRIVACY_NOTE,
  COPILOT_TEACHING_LEVEL_CHOICES,
  COPILOT_TEACHING_LEVEL_LABELS,
  type CopilotLearnerView,
  type CopilotStatus,
  type CopilotTeachingLevelChoice,
} from "@shared/copilot.ts";
import { canMessage } from "@shared/pane.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { modelLabel } from "@shared/model.ts";
import { RESIDENT_OPENING_TURN, type ResidentRunSummary } from "@shared/residents.ts";
import { operatorOrigin, type Session, type SessionContextNotice, type TranscriptMessage } from "@shared/types.ts";
import { api, fetchTranscriptTail } from "../lib/api.ts";
import { useComposerFocusRequest, type ComposerFocusReport } from "../lib/composer-focus.ts";
import { Icon } from "../components/Icon.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { TranscriptPanel, type TranscriptHandle } from "../components/TranscriptPanel.tsx";
import { fetchCopilotStatus, restartCopilot, updateCopilotSettings } from "../residents/api.ts";
import { CONTEXT_NOTICE_LABELS } from "@shared/context-fit.ts";
import { CopilotMemoryView, CopilotTipCard, useCopilotLearner } from "./CopilotMemory.tsx";
import {
  COPILOT_LEFT_DOCK_MIN_WIDTH,
  dispatchCopilotSession,
  effectiveCopilotLayout,
  openCopilotConsole,
  useCopilotLayout,
  useCopilotSession,
  type CopilotEffectiveLayout,
} from "./store.ts";

/**
 * The Copilot console (Phase 3 of `docs/plans/copilot/`): Copilot's conversation, docked at the
 * bottom of the window (Peek, Half, Tall) or on the left, mounted once in the app shell so a
 * navigation never unmounts it. See `docs/copilot.md#the-console`.
 */
export interface CopilotConsoleProps {
  /** Copilot's live session, found through its system-resident run; null while none is live. */
  session: Session | null;
  /** Copilot's live run; null while none is. */
  run: ResidentRunSummary | null;
  /** Open Copilot's resident profile, the console menu's Settings. */
  onOpenSettings: () => void;
  /**
   * Sidekick, for the footer shown when Copilot hands work to it (R2.2): open its live session, or
   * launch it through the dashboard's own Launch click, the one path that can give it its
   * session-control grant. Copilot itself never launches Sidekick. Null hides the footer.
   */
  sidekick?: CopilotSidekick | null;
}

export interface CopilotSidekick {
  /** Sidekick's live session id, or null while no Sidekick run is live. */
  sessionId: string | null;
  /** A launch is in flight from this window. */
  launching: boolean;
  onOpen: (sessionId: string) => void;
  onLaunch: () => void;
}

const COMPOSER_PLACEHOLDER = "Ask Copilot…";
const STATUS_POLL_MS = 2_000;
/** How many frames an open waits for the composer to mount before giving up on it. */
const FOCUS_FRAMES = 60;
/** How long after a focus request the body swapping its composer still carries the caret over. */
const FOCUS_SWAP_MS = 5_000;
/** Peek's bar, which the page reserves below its content. */
const PEEK_HEIGHT_PX = 44;
const STATIC_WINDOW_WIDTH = 1400;

/** A user turn a person typed: not the opening turn, not a wake, not another agent's. */
export function humanTurn(message: Pick<TranscriptMessage, "role" | "text" | "origin">): boolean {
  if (message.role !== "user" || !operatorOrigin(message.origin)) return false;
  const text = message.text.trim();
  return text.length > 0 && !text.startsWith("[mission-resident:") && !text.includes(RESIDENT_OPENING_TURN);
}

/** Where a window remembers the Copilot session a person has spoken in, shared by every window. */
const CONVERSED_STORAGE_KEY = "mission-control.copilot.conversed-session";

function rememberedConversed(sessionId: string): boolean {
  try {
    return window.localStorage.getItem(CONVERSED_STORAGE_KEY) === sessionId;
  } catch {
    return false;
  }
}

function rememberConversed(sessionId: string): void {
  try {
    window.localStorage.setItem(CONVERSED_STORAGE_KEY, sessionId);
  } catch {
    // Storage unavailable: the transcript check below still answers for this load.
  }
}

/**
 * Whether a transcript read shows the person has spoken. The read is a bounded window (the first
 * turns and the newest), so a human turn can sit in the omitted middle: a window that had to omit
 * turns is a conversation far past an opening turn, and counts as one.
 */
export function transcriptShowsConversation(
  body: { messages?: readonly Pick<TranscriptMessage, "role" | "text" | "origin">[]; truncated?: boolean } | null,
): boolean {
  return body?.truncated === true || (body?.messages ?? []).some(humanTurn);
}

/**
 * Whether a person has spoken to Copilot in this run: false until a human turn is in the
 * transcript (or a window sent one), and null while the transcript is still loading. Once seen,
 * it is remembered for the session, so a long conversation whose human turns have scrolled out of
 * the transcript read never falls back to the greeting.
 */
function useConversed(session: Session | null): [boolean | null, () => void] {
  const sessionId = session?.id ?? null;
  const generation = session?.workCycle?.generation ?? 0;
  const [state, setState] = useState<{ id: string | null; conversed: boolean | null }>({ id: null, conversed: null });
  const conversed = state.id === sessionId ? state.conversed : sessionId && rememberedConversed(sessionId) ? true : null;
  useEffect(() => {
    if (!sessionId || conversed === true) return;
    const abort = new AbortController();
    fetchTranscriptTail(sessionId, abort.signal)
      .then((body) => {
        const said = transcriptShowsConversation(body);
        if (said) rememberConversed(sessionId);
        setState((previous) => previous.id === sessionId && previous.conversed === true ? previous : { id: sessionId, conversed: said });
      })
      .catch(() => {
        if (!abort.signal.aborted) setState({ id: sessionId, conversed: false });
      });
    return () => abort.abort();
    // A new work cycle may be a message sent by voice or another window: look again.
  }, [sessionId, generation, conversed]);
  const markSent = useCallback(() => {
    if (sessionId) rememberConversed(sessionId);
    setState({ id: sessionId, conversed: true });
  }, [sessionId]);
  return [conversed, markSent];
}

/** The first line of Copilot's latest reply, for the Peek bar. */
export function lastReplyLine(messages: readonly Pick<TranscriptMessage, "role" | "text">[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== "assistant") continue;
    const line = message.text.split("\n").map((part) => part.trim()).find((part) => part.length > 0);
    if (line) return line;
  }
  return null;
}

/** Copilot's latest whole reply, for the footer's hand-off check. */
export function lastReplyText(messages: readonly Pick<TranscriptMessage, "role" | "text">[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "assistant" && message.text.trim()) return message.text;
  }
  return null;
}

/**
 * Copilot's latest reply, read while the console is open and again whenever a reply finishes:
 * its first line for the Peek bar, and the whole reply for the Sidekick footer.
 */
function useLastReply(sessionId: string | null, completedAt: number | null, watching: boolean): { line: string | null; text: string | null } {
  const [reply, setReply] = useState<{ id: string | null; line: string | null; text: string | null }>({ id: null, line: null, text: null });
  useEffect(() => {
    if (!watching || !sessionId) return;
    const abort = new AbortController();
    fetchTranscriptTail(sessionId, abort.signal)
      .then((body) => setReply({ id: sessionId, line: lastReplyLine(body?.messages ?? []), text: lastReplyText(body?.messages ?? []) }))
      .catch(() => {});
    return () => abort.abort();
  }, [sessionId, completedAt, watching]);
  return reply.id === sessionId ? reply : { line: null, text: null };
}

/** The supervisor's state while no run is live, polled only while the console shows it. */
function useSupervisorStatus(watching: boolean): [CopilotStatus | null, () => void] {
  const [status, setStatus] = useState<CopilotStatus | null>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!watching) return;
    let cancelled = false;
    const load = (): void => {
      fetchCopilotStatus().then((next) => { if (!cancelled) setStatus(next); }).catch(() => {});
    };
    load();
    const timer = window.setInterval(load, STATUS_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [watching, nonce]);
  return [status, () => setNonce((value) => value + 1)];
}

function useWindowWidth(): number {
  // A static render (tests, the geometry fixtures) has no window: it draws the wide layout.
  const [width, setWidth] = useState(() => typeof window === "undefined" ? STATIC_WINDOW_WIDTH : window.innerWidth);
  useEffect(() => {
    const update = (): void => setWidth(window.innerWidth);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return width;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

/** The spend chip: what this run has spent, against its cap when it has one. */
export function copilotSpendLabel(spent: number | null | undefined, cap: number | null | undefined): string | null {
  if (spent === null || spent === undefined) return cap ? `${formatUsd(0)} of ${formatUsd(cap)}` : null;
  return cap ? `${formatUsd(spent)} of ${formatUsd(cap)}` : formatUsd(spent);
}

/**
 * The model chip: the model Copilot's session runs on, or, while its run is on its fallback
 * (Phase 0's `execution_slot`), the fallback's model marked "(fallback)" with why it left its
 * primary for the tooltip.
 */
export function copilotModelChip(
  run: Pick<ResidentRunSummary, "fallback"> | null,
  sessionModel: string | null,
): { text: string; fallback: boolean; tooltip: string } | null {
  if (run?.fallback) {
    const model = modelLabel(run.fallback.model) ?? AGENT_IDENTITY[run.fallback.agent].label;
    const why = run.fallback.reason ? ` because of: ${run.fallback.reason}` : "";
    return {
      text: `${model} (fallback)`,
      fallback: true,
      tooltip: `Copilot is on its fallback model${why}. It returns to its usual model at a daily wake once that is available again.`,
    };
  }
  return sessionModel ? { text: sessionModel, fallback: false, tooltip: "The model Copilot runs on" } : null;
}

/** Whether Copilot's reply hands the request to Sidekick, so the console offers it (R2.2). */
export function copilotMentionsSidekick(reply: string | null): boolean {
  return reply !== null && /\bSidekick\b/.test(reply);
}

export function CopilotConsole({ session, run, onOpenSettings, sidekick = null }: CopilotConsoleProps): React.JSX.Element {
  const [layout, dispatch] = useCopilotLayout();
  const windowWidth = useWindowWidth();
  const effective = effectiveCopilotLayout(layout, windowWidth);
  const local = useCopilotSession();
  const [conversed, markSent] = useConversed(session);
  // Polled while no run is live, open or closed, so the closed tab can say Copilot is paused.
  const [status, refreshStatus] = useSupervisorStatus(session === null);
  // The learner view: read on load (it carries the pending tip for the tab's dot), whenever the
  // pending tip or Copilot's run changes, and after a menu or memory change.
  const [learner, refreshLearner, learnerError] = useCopilotLearner(`${local.pendingTip?.ruleId ?? ""}:${local.pendingTip?.text ?? ""}:${run?.id ?? ""}:${local.learnerNonce}`);
  const [pane, setPane] = useState<"conversation" | "memory">("conversation");
  const regionRef = useRef<HTMLElement>(null);
  const transcriptRef = useRef<TranscriptHandle>(null);
  const starterBoxRef = useRef<HTMLTextAreaElement>(null);
  const peekBoxRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const announceId = useId();
  const [announcement, setAnnouncement] = useState("");

  // Replies that finish while the console is closed count on the tab.
  const completedAt = session?.workCycle?.completedAt ?? null;
  const lastCompleted = useRef<{ id: string | null; at: number | null }>({ id: session?.id ?? null, at: completedAt });
  useEffect(() => {
    const previous = lastCompleted.current;
    lastCompleted.current = { id: session?.id ?? null, at: completedAt };
    if (previous.id !== (session?.id ?? null) || completedAt === null || completedAt === previous.at) return;
    dispatchCopilotSession({ type: "reply-finished", open: layout.open });
    if (layout.open && session?.activity) setAnnouncement(`Copilot replied: ${session.activity}`);
  }, [completedAt, session?.id, session?.activity, layout.open]);

  // Opening remembers where the caret was, so Esc can put it back.
  const wasOpen = useRef(layout.open);
  useLayoutEffect(() => {
    if (layout.open && !wasOpen.current) {
      const active = document.activeElement;
      returnFocus.current = active instanceof HTMLElement && !regionRef.current?.contains(active) ? active : null;
      dispatchCopilotSession({ type: "read" });
    }
    if (!layout.open && wasOpen.current) dispatchCopilotSession({ type: "notice", text: null });
    wasOpen.current = layout.open;
  }, [layout.open]);

  const firstRun = session !== null && conversed === false;
  // Dropped connectors show for the whole start, whatever its turns do; a refused turn shows here
  // only while no conversation is drawn, since the conversation draws it beside its message box.
  const connectorsNotice = session?.connectorsNotice ?? null;
  const turnNotice = session?.contextNotice ?? null;
  const consoleNotices = [connectorsNotice, firstRun ? turnNotice : null].filter((notice): notice is SessionContextNotice => !!notice);
  // One chip where the conversation draws both notices in full below the header. Peek and the
  // memory pane draw neither, so they show a chip for each: a refused turn is never hidden
  // behind Connectors off.
  const drawsNotices = effective.size !== "peek" && pane === "conversation";
  const chipNotices = (drawsNotices ? [connectorsNotice ?? turnNotice] : [connectorsNotice, turnNotice])
    .filter((notice): notice is SessionContextNotice => !!notice);
  /** Put the caret in whichever box the body shows now; false while none is mounted. */
  const peek = effective.size === "peek";
  const lastReply = useLastReply(session?.id ?? null, completedAt, layout.open);
  const focusComposer = useCallback((report?: ComposerFocusReport): boolean => {
    if (peek || firstRun) {
      const box = peek ? peekBoxRef.current : starterBoxRef.current;
      if (!box) return false;
      if (box.disabled) {
        report?.({ result: "box-unavailable", reason: "Copilot can't take a message right now." });
        return true;
      }
      box.focus();
      report?.({ result: "focused" });
      return true;
    }
    return transcriptRef.current?.focusReply(report) ?? false;
  }, [firstRun, peek]);

  // Every "open Copilot" (the shortcut, the tab, voice, the palette) asks for the composer. The
  // console may still be opening, so the request retries for a few frames. Read through a ref:
  // only a new request moves the caret, and a re-render must not steal it back.
  const focusComposerRef = useRef(focusComposer);
  focusComposerRef.current = focusComposer;
  const lastFocusRequestAt = useRef(0);
  const focusSoon = useCallback((report?: ComposerFocusReport): (() => void) => {
    // A request to type returns to the conversation, whose composer the attempts below wait for.
    setPane("conversation");
    lastFocusRequestAt.current = Date.now();
    let frames = 0;
    let handle = 0;
    const attempt = (): void => {
      if (focusComposerRef.current(report)) return;
      if (++frames > FOCUS_FRAMES) {
        report?.({ result: "box-unavailable", reason: "Copilot's console isn't ready yet." });
        regionRef.current?.focus();
        return;
      }
      handle = window.requestAnimationFrame(attempt);
    };
    attempt();
    return () => window.cancelAnimationFrame(handle);
  }, []);
  useEffect(() => {
    if (local.focusNonce === 0) return;
    return focusSoon();
  }, [local.focusNonce, focusSoon]);
  // Until the conversation is read the body draws the transcript's box, then swaps to the
  // greeting's when there is none yet. A caret a request just placed in the box that left goes to
  // the box that replaced it; focus anywhere else is left alone.
  useEffect(() => {
    if (Date.now() - lastFocusRequestAt.current > FOCUS_SWAP_MS) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && active !== regionRef.current) return;
    focusComposerRef.current();
  }, [firstRun]);
  // A voice "focus Copilot" lands through the shared composer-focus request, with its report.
  useComposerFocusRequest(session?.id ?? "", (report) => {
    focusSoon(report);
    return true;
  });

  const close = useCallback(() => {
    dispatch({ type: "close" });
    const target = returnFocus.current;
    returnFocus.current = null;
    if (target?.isConnected) target.focus();
  }, [dispatch]);

  // The console's footprint, published on the app shell so its siblings can make room: the
  // left dock's width (the page's left padding) and the bottom dock's height (the floating voice
  // button rides the console header's left edge).
  const footprintWidth = layout.open && effective.dock === "left" ? `${effective.leftWidth}px` : null;
  const footprintHeight = layout.open && effective.dock === "bottom"
    ? effective.heightPercent === null ? `${PEEK_HEIGHT_PX}px` : `${effective.heightPercent}dvh`
    : null;
  useLayoutEffect(() => {
    const shell = regionRef.current?.parentElement;
    if (!shell) return;
    if (footprintWidth) shell.style.setProperty("--copilot-left-width", footprintWidth);
    if (footprintHeight) shell.style.setProperty("--copilot-console-height", footprintHeight);
    return () => {
      shell.style.removeProperty("--copilot-left-width");
      shell.style.removeProperty("--copilot-console-height");
    };
  }, [footprintWidth, footprintHeight]);

  /** Send a message; true once Copilot has it. A failure leaves a notice and answers false. */
  const send = useCallback(async (text: string): Promise<boolean> => {
    if (!session || !text.trim()) return false;
    // `injectPrompt` answers a refusal as `{ ok: false }` rather than throwing; a throw is a fault.
    let failure: unknown = null;
    try {
      const result = await api.injectPrompt(session.id, text, true);
      if (!result.ok) failure = new Error(result.error ?? "not delivered");
    } catch (err) {
      failure = err ?? new Error("not delivered");
    }
    if (failure !== null) {
      dispatchCopilotSession({ type: "notice", text: copilotSendFailed(failure) });
      return false;
    }
    markSent();
    return true;
  }, [session, markSent]);

  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };

  if (!layout.open) {
    return (
      <>
        <CopilotTab
          unread={local.unread}
          tip={local.pendingTip !== null}
          dock={effective.dock}
          fallback={run?.fallback ? copilotModelChip(run, null)!.text : null}
          paused={session === null ? status?.stoppedReason ?? status?.unavailableReason ?? null : null}
        />
        <div id={announceId} className="sr-only" aria-live="polite">{announcement}</div>
      </>
    );
  }

  const cap = run?.settings.loop.spendCapUsd ?? null;
  const spend = session ? copilotSpendLabel(session.cost?.costUsd, cap) : null;
  const chip = copilotModelChip(run, session?.meta?.model ?? null);
  const model = chip?.text ?? null;
  const level = learner ? COPILOT_TEACHING_LEVEL_LABELS[learner.teachingLevel] : null;
  const changeSettings = (patch: Parameters<typeof updateCopilotSettings>[0]): void => {
    void updateCopilotSettings(patch).then(refreshLearner, (err: unknown) => {
      dispatchCopilotSession({ type: "notice", text: `Copilot's settings did not change: ${err instanceof Error ? err.message : String(err)}` });
    });
  };
  const style: React.CSSProperties = effective.dock === "left"
    ? { width: effective.leftWidth }
    : effective.heightPercent !== null ? { height: `${effective.heightPercent}dvh` } : {};

  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Esc is delegated from whatever inside the console holds focus; the labelled region must keep its role.
    <section
      ref={regionRef}
      className={`copilot-console copilot-dock-${effective.dock} copilot-size-${effective.size}${effective.sheet ? " copilot-sheet" : ""}`}
      aria-labelledby={titleId}
      tabIndex={-1}
      style={style}
      onKeyDown={onKeyDown}
    >
      <ResizeHandle effective={effective} />
      <header className="copilot-head">
        <h2 id={titleId} className="copilot-title">
          <Icon icon={Sparkles} size="sm" className="copilot-title-icon" />
          Copilot
        </h2>
        {!effective.sheet && chip && (
          <Tooltip label={chip.tooltip}>
            <span className={`copilot-chip${chip.fallback ? " copilot-chip-fallback" : ""}`}>{chip.text}</span>
          </Tooltip>
        )}
        {chipNotices.map((notice) => (
          <Tooltip key={notice.kind} label={notice.message}>
            <span className="copilot-chip copilot-chip-context">{CONTEXT_NOTICE_LABELS[notice.kind]}</span>
          </Tooltip>
        ))}
        {!effective.sheet && spend && (
          <Tooltip label="What Copilot has spent this run, of its cap"><span className="copilot-chip">{spend}</span></Tooltip>
        )}
        {!effective.sheet && level && (
          <Tooltip label={learner?.settings.teachingLevel === "automatic"
            ? "How much Copilot explains, from your achievements level. Pin another from the menu."
            : "How much Copilot explains, pinned from the menu"}>
            <span className="copilot-chip copilot-level-chip">{level}</span>
          </Tooltip>
        )}
        {effective.size === "peek" && (
          <>
            <Tooltip label="Show the conversation">
              <button type="button" className="copilot-peek-line" onClick={() => dispatch({ type: "size", size: "half" })}>
                {lastReply.line ?? "Ask Copilot about Mission Control"}
              </button>
            </Tooltip>
            <PeekComposer
              boxRef={peekBoxRef}
              disabled={session === null || !canMessage(session)}
              onSend={send}
            />
          </>
        )}
        <span className="copilot-head-spacer" />
        {/* The left dock runs the window's height: sizes are the bottom dock's. */}
        {effective.dock === "bottom" && (
          <SizeButtons size={effective.size} sheet={effective.sheet} onSize={(size) => dispatch({ type: "size", size })} />
        )}
        {windowWidth >= COPILOT_LEFT_DOCK_MIN_WIDTH && (
          <Tooltip label={layout.dock === "left" ? "Dock Copilot along the bottom of the window" : "Dock Copilot on the left of the window"}>
            <button
              type="button"
              className="copilot-icon-btn"
              onClick={() => dispatch({ type: "dock", dock: layout.dock === "left" ? "bottom" : "left" })}
            >
              {layout.dock === "left" ? "Dock bottom" : "Dock left"}
            </button>
          </Tooltip>
        )}
        <CopilotMenu
          sheet={effective.sheet}
          model={model}
          spend={spend}
          learner={learner}
          onOpenSettings={onOpenSettings}
          onOpenMemory={() => {
            // Read the record again: Copilot may have recorded something since the last read.
            refreshLearner();
            setPane("memory");
            if (effective.size === "peek") dispatch({ type: "size", size: "half" });
          }}
          onSettings={changeSettings}
          // The supervisor's operator restart (`POST /api/copilot/restart`), the same path as Try again.
          onRestart={run ? () => {
            void restartCopilot().catch((err: unknown) => {
              dispatchCopilotSession({ type: "notice", text: `Copilot did not restart: ${err instanceof Error ? err.message : String(err)}` });
            });
          } : null}
        />
        <Tooltip label="Close Copilot (Esc). It keeps the conversation.">
          <button type="button" className="copilot-icon-btn copilot-close" aria-label="Close Copilot" onClick={close}>
            <Icon icon={X} size="md" />
          </button>
        </Tooltip>
      </header>
      {local.notice && (
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/click-events-have-key-events -- A status notice: a click hides it, and its Dismiss button is the keyboard path for that click.
        <p
          className="copilot-notice"
          role="status"
          onClick={(event) => {
            if ((event.target as Element).closest("button") || window.getSelection()?.toString()) return;
            dispatchCopilotSession({ type: "notice", text: null });
          }}
        >
          {local.notice}
          <Tooltip label="Hide this notice">
            <button type="button" className="copilot-notice-dismiss" onClick={() => dispatchCopilotSession({ type: "notice", text: null })}>
              Dismiss
            </button>
          </Tooltip>
        </p>
      )}
      {/* Why Copilot is running without its connectors, and the fix: as long as this run lasts,
          so it is a banner rather than a notice a click hides. A refused turn's explanation is
          drawn beside the message box once the conversation shows; before that, here. */}
      {/* The bands above the conversation share one capped, scrollable strip, so however many
          stand at once the conversation and its message box keep the rest of the console. */}
      {effective.size !== "peek" && pane === "conversation" && (consoleNotices.length > 0 || local.pendingTip) && (
        <div className="copilot-bands">
          {consoleNotices.map((notice) => (
            <section key={notice.kind} className="copilot-context" role="status" aria-label={CONTEXT_NOTICE_LABELS[notice.kind]}>
              <p className="copilot-context-text">
                <span className="copilot-context-kind">{CONTEXT_NOTICE_LABELS[notice.kind]}</span>
                {notice.message}
              </p>
              {notice.kind === "connectors_dropped" && (
                <div className="copilot-context-actions">
                  <Tooltip label="Open Copilot's Residents page section, with its MCP servers card">
                    <button type="button" className="btn btn-ghost" onClick={onOpenSettings}>Open Copilot settings</button>
                  </Tooltip>
                </div>
              )}
            </section>
          ))}
          {local.pendingTip && (
            <CopilotTipCard tip={local.pendingTip} canAsk={session !== null && canMessage(session)} onAsk={send} />
          )}
        </div>
      )}
      {effective.size !== "peek" && (
        <div className="copilot-body">
          {pane === "memory" ? (
            <CopilotMemoryView view={learner} loadError={learnerError} onChanged={refreshLearner} onBack={() => setPane("conversation")} />
          ) : session === null ? (
            <SupervisorState status={status} onTryAgain={() => { void restartCopilot().then(refreshStatus, refreshStatus); }} />
          ) : firstRun ? (
            <CopilotGreeting
              boxRef={starterBoxRef}
              disabled={!canMessage(session)}
              note={copilotPrivacyNote({ dailyWake: learner?.dailyWakeOn ?? null, spendCapUsd: cap })}
              onSend={send}
            />
          ) : (
            <TranscriptPanel
              ref={transcriptRef}
              session={session}
              canSend={canMessage(session)}
              compact={{ placeholder: COMPOSER_PLACEHOLDER }}
            />
          )}
        </div>
      )}
      {effective.size !== "peek" && pane === "conversation" && sidekick && (sidekick.sessionId !== null || copilotMentionsSidekick(lastReply.text)) && (
        <SidekickFooter sidekick={sidekick} />
      )}
      <div id={announceId} className="sr-only" aria-live="polite">{announcement}</div>
    </section>
  );
}

/**
 * The console's footer when Copilot hands a request to Sidekick (R2.1, R2.2): Open Sidekick while a
 * Sidekick run is live, otherwise Launch Sidekick, which is the dashboard's own Launch click and so
 * the one path that gives Sidekick its session-control grant.
 */
function SidekickFooter({ sidekick }: { sidekick: CopilotSidekick }): React.JSX.Element {
  const live = sidekick.sessionId;
  return (
    <footer className="copilot-foot">
      <span className="copilot-foot-note">Watching work, follow-ups and messages to sessions are Sidekick's job.</span>
      {live !== null ? (
        <Tooltip label="Open Sidekick's conversation">
          <button type="button" className="btn" onClick={() => sidekick.onOpen(live)}>Open Sidekick</button>
        </Tooltip>
      ) : (
        <Tooltip label="Launch Sidekick, the project manager on call, with your click's session control">
          <button type="button" className="btn" disabled={sidekick.launching} onClick={sidekick.onLaunch}>
            {sidekick.launching ? "Launching Sidekick…" : "Launch Sidekick"}
          </button>
        </Tooltip>
      )}
    </footer>
  );
}

/** The bottom-edge tab that opens a closed console, with the replies that came in meanwhile. */
function CopilotTab({ unread, tip, dock, fallback, paused }: {
  unread: number;
  tip: boolean;
  dock: CopilotEffectiveLayout["dock"];
  /** The fallback model's chip text while Copilot's run is on its fallback. */
  fallback: string | null;
  /** Why Copilot stopped, while it is paused with no run. */
  paused: string | null;
}): React.JSX.Element {
  const countId = useId();
  const tipId = useId();
  const stateId = useId();
  return (
    <Tooltip label="Open Copilot, Mission Control's guide (Shift+C)">
    <button
      type="button"
      className={`copilot-tab copilot-tab-${dock}`}
      aria-label="Open Copilot"
      aria-describedby={[unread > 0 ? countId : null, tip ? tipId : null, fallback || paused ? stateId : null].filter(Boolean).join(" ") || undefined}
      onClick={() => {
        // The tab is the same open as the shortcut: open, mark read, put the caret in the box.
        openCopilotConsole();
      }}
    >
      <span aria-hidden="true">Copilot</span>
      {paused ? (
        <span id={stateId} className="copilot-tab-state copilot-tab-paused">Paused</span>
      ) : fallback && (
        <span id={stateId} className="copilot-tab-state copilot-tab-fallback">{fallback}</span>
      )}
      {unread > 0 && (
        <span id={countId} className="copilot-tab-badge">
          {unread} new {unread === 1 ? "reply" : "replies"}
        </span>
      )}
      {tip && (
        <span id={tipId} className="copilot-tab-tip">
          <span className="sr-only">A tip is waiting</span>
        </span>
      )}
    </button>
    </Tooltip>
  );
}

const SIZE_LABEL: Record<CopilotConsoleSize, string> = { peek: "Peek", half: "Half", tall: "Tall" };
const SIZE_HINT: Record<CopilotConsoleSize, string> = {
  peek: "Fold Copilot to a one-line bar",
  half: "Copilot takes 40% of the window's height",
  tall: "Copilot takes 85% of the window's height",
};

function SizeButtons({ size, sheet, onSize }: {
  size: CopilotConsoleSize;
  sheet: boolean;
  onSize: (size: CopilotConsoleSize) => void;
}): React.JSX.Element {
  // The narrow sheet has no Half.
  const sizes: CopilotConsoleSize[] = sheet ? ["peek", "tall"] : ["peek", "half", "tall"];
  return (
    <div className="copilot-sizes" role="group" aria-label="Console size">
      {sizes.map((option) => (
        <Tooltip key={option} label={SIZE_HINT[option]}>
          <button type="button" className="copilot-size-btn" aria-pressed={size === option} onClick={() => onSize(option)}>
            {SIZE_LABEL[option]}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

/** The grab handle: drag it, or focus it and use the arrow keys (5% a step, 20px on the left). */
function ResizeHandle({ effective }: { effective: CopilotEffectiveLayout }): React.JSX.Element | null {
  const [, dispatch] = useCopilotLayout();
  const left = effective.dock === "left";
  if (!left && effective.sheet) return null;
  const value = left ? effective.leftWidth : effective.heightPercent ?? 0;
  const onKeyDown = (event: React.KeyboardEvent): void => {
    const grow = left ? "ArrowRight" : "ArrowUp";
    const shrink = left ? "ArrowLeft" : "ArrowDown";
    if (event.key !== grow && event.key !== shrink) return;
    event.preventDefault();
    dispatch({ type: "nudge", direction: event.key === grow ? 1 : -1 });
  };
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const panel = handle.parentElement;
    handle.setPointerCapture(event.pointerId);
    const measure = (clientX: number, clientY: number): number => left
      ? clientX - (panel?.getBoundingClientRect().left ?? 0)
      : ((panel?.getBoundingClientRect().bottom ?? window.innerHeight) - clientY) / window.innerHeight * 100;
    const move = (moveEvent: PointerEvent): void => {
      if (!panel) return;
      const next = measure(moveEvent.clientX, moveEvent.clientY);
      // Live feedback on the element itself; the persisted value is written once, on release.
      if (left) panel.style.width = `${Math.min(COPILOT_LEFT_WIDTH_MAX, Math.max(COPILOT_LEFT_WIDTH_MIN, next))}px`;
      else panel.style.height = `${Math.min(COPILOT_HEIGHT_MAX_PERCENT, Math.max(8, next))}dvh`;
    };
    const up = (upEvent: PointerEvent): void => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      const next = measure(upEvent.clientX, upEvent.clientY);
      dispatch(left ? { type: "left-width", width: next } : { type: "height", percent: next });
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };
  return (
    <div
      className="copilot-grab"
      role="separator"
      aria-label="Resize Copilot"
      aria-orientation={left ? "vertical" : "horizontal"}
      aria-valuenow={value}
      aria-valuemin={left ? COPILOT_LEFT_WIDTH_MIN : 0}
      aria-valuemax={left ? COPILOT_LEFT_WIDTH_MAX : COPILOT_HEIGHT_MAX_PERCENT}
      aria-valuetext={left ? `${value} pixels wide` : value === 0 ? "Peek" : `${value}% of the window`}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      data-min-percent={COPILOT_HEIGHT_MIN_PERCENT}
    />
  );
}

function CopilotMenu({ sheet, model, spend, learner, onOpenSettings, onOpenMemory, onSettings, onRestart }: {
  sheet: boolean;
  model: string | null;
  spend: string | null;
  learner: CopilotLearnerView | null;
  onOpenSettings: () => void;
  onOpenMemory: () => void;
  onSettings: (patch: { tips?: { enabled: boolean }; dailyWakeOn?: boolean; teachingLevel?: CopilotTeachingLevelChoice }) => void;
  onRestart: (() => void) | null;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", onPointer);
    return () => window.removeEventListener("pointerdown", onPointer);
  }, [open]);
  const choose = (action: () => void) => () => {
    setOpen(false);
    action();
  };
  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- Esc is delegated from the menu button and its items, to close the menu before the console.
    <div
      ref={rootRef}
      className="copilot-menu-wrap"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <Tooltip label="Copilot's settings and restart">
        <button
          type="button"
          className="copilot-icon-btn"
          aria-label="Copilot menu"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          onClick={() => setOpen((value) => !value)}
        >
          <Icon icon={MoreHorizontal} size="md" />
        </button>
      </Tooltip>
      {open && (
        <div id={menuId} className="copilot-menu" role="menu" aria-label="Copilot">
          {sheet && model && <div className="copilot-menu-note" role="presentation">Model: {model}</div>}
          {sheet && spend && <div className="copilot-menu-note" role="presentation">Spent: {spend}</div>}
          <Tooltip label="See and forget what Copilot remembers about you">
            <button type="button" role="menuitem" onClick={choose(onOpenMemory)}>What Copilot knows about you</button>
          </Tooltip>
          {learner && (
            <>
              <Tooltip label="Stop tips; the daily wake carries on">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={!learner.settings.tips.enabled}
                  onClick={choose(() => onSettings({ tips: { enabled: !learner.settings.tips.enabled } }))}
                >
                  Quiet mode
                </button>
              </Tooltip>
              <Tooltip label="Copilot's once-a-day check-in; turning it off stops tips too">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={learner.dailyWakeOn}
                  onClick={choose(() => onSettings({ dailyWakeOn: !learner.dailyWakeOn }))}
                >
                  Daily wake
                </button>
              </Tooltip>
              <div role="group" aria-label="Teaching level" className="copilot-menu-group">
                <div className="copilot-menu-note" role="presentation">Teaching level</div>
                {COPILOT_TEACHING_LEVEL_CHOICES.map((choice) => (
                  <Tooltip
                    key={choice}
                    label={choice === "automatic"
                      ? "Set the level from your progress"
                      : `Always answer at the ${COPILOT_TEACHING_LEVEL_LABELS[choice]} level`}
                  >
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={learner.settings.teachingLevel === choice}
                      onClick={choose(() => onSettings({ teachingLevel: choice }))}
                    >
                      {choice === "automatic" ? "Automatic" : COPILOT_TEACHING_LEVEL_LABELS[choice]}
                    </button>
                  </Tooltip>
                ))}
              </div>
            </>
          )}
          <Tooltip label="Open Copilot's resident profile">
            <button type="button" role="menuitem" onClick={choose(onOpenSettings)}>Settings</button>
          </Tooltip>
          {onRestart && (
            <Tooltip label="End Copilot's run and start a fresh one">
              <button type="button" role="menuitem" onClick={choose(onRestart)}>Restart</button>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  );
}

/** What the supervisor is doing while no run is live. */
function SupervisorState({ status, onTryAgain }: { status: CopilotStatus | null; onTryAgain: () => void }): React.JSX.Element {
  if (status?.stoppedReason) {
    return (
      <div className="copilot-state" role="status">
        <p className="copilot-state-title">Copilot stopped</p>
        <p className="copilot-state-detail">{status.stoppedReason}</p>
        <p className="copilot-state-detail">
          When neither its model nor its fallback can start, check that Claude Code and Codex are installed and signed in
          in{" "}
          <Tooltip label="Open Settings > Setup to check Claude Code and Codex">
            <a href="#/settings/setup">Settings &gt; Setup</a>
          </Tooltip>.
        </p>
        <Tooltip label="Start Copilot again">
          <button type="button" className="btn" onClick={onTryAgain}>Try again</button>
        </Tooltip>
      </div>
    );
  }
  if (status && !status.enabled) {
    return <div className="copilot-state" role="status"><p className="copilot-state-title">Copilot is turned off</p></div>;
  }
  if (status?.unavailableReason) {
    return (
      <div className="copilot-state" role="status">
        <p className="copilot-state-title">Copilot is paused</p>
        <p className="copilot-state-detail">It cannot start: {status.unavailableReason}.</p>
        <p className="copilot-state-detail">
          Set up what it needs in{" "}
          <Tooltip label="Open Settings > Setup to check Claude Code and Codex">
            <a href="#/settings/setup">Settings &gt; Setup</a>
          </Tooltip>
          . Copilot checks again on its own every 15 minutes and whenever Setup checks this machine.
        </p>
        <Tooltip label="Check again and start Copilot">
          <button type="button" className="btn" onClick={onTryAgain}>Try again</button>
        </Tooltip>
      </div>
    );
  }
  const restarting = status !== null && (status.waitingForIdle === "restart" || status.failures > 0 || status.runId !== null);
  return (
    <div className="copilot-state" role="status">
      <p className="copilot-state-title">{restarting ? "Restarting" : "Starting"}</p>
      <p className="copilot-state-detail">Copilot will be ready in a moment.</p>
    </div>
  );
}

/** Sends a message; resolves true once Copilot has it, false when it did not go. */
export type CopilotSend = (text: string) => Promise<boolean> | void;

/** What a failed send says. The draft comes back, so nothing typed is lost. */
export function copilotSendFailed(err: unknown): string {
  const reason = err instanceof Error && err.message ? ` (${err.message})` : "";
  return `Copilot didn't get that message${reason}. It is back in the box; try again in a moment.`;
}

/** What Ask Copilot says when there is no live conversation to send the question to. */
export function copilotAskNotRunning(query: string): string {
  return `Copilot isn't running yet, so "${query}" wasn't sent. Ask again once it has started.`;
}

/** Put a failed message back in its box, unless the person has started typing another. */
function restoreOnFailure(sent: Promise<boolean> | void, text: string, setDraft: React.Dispatch<React.SetStateAction<string>>): void {
  if (!sent) return;
  void sent.then((ok) => {
    if (!ok) setDraft((current) => current.trim() ? current : text);
  });
}

/**
 * The first-run greeting: before a person has said anything to Copilot, the body is a fixed
 * greeting, the privacy line and three starters, with a plain box to ask in. Nothing here calls
 * a model; the first chip or message is the first turn the person pays for.
 */
export function CopilotGreeting({ boxRef, disabled, note, onSend }: {
  boxRef?: React.Ref<HTMLTextAreaElement>;
  disabled: boolean;
  /** The privacy and spend line, from the live run's values (`copilotPrivacyNote`). */
  note: string;
  onSend: CopilotSend;
}): React.JSX.Element {
  const [draft, setDraft] = useState("");
  const submit = (): void => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    restoreOnFailure(onSend(text), text, setDraft);
  };
  return (
    <div className="copilot-greeting">
      <p className="copilot-greeting-text">{COPILOT_GREETING}</p>
      <p className="copilot-privacy">{note}</p>
      <p className="copilot-privacy">{COPILOT_MEMORY_PRIVACY_NOTE}</p>
      <div className="copilot-starters" role="group" aria-label="Starter questions">
        {COPILOT_STARTERS.map((starter) => (
          <Tooltip key={starter} label="Ask Copilot this">
            <button type="button" className="copilot-starter" disabled={disabled} onClick={() => restoreOnFailure(onSend(starter), starter, setDraft)}>
              {starter}
            </button>
          </Tooltip>
        ))}
      </div>
      <form
        className="copilot-first-composer"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <textarea
          ref={boxRef}
          aria-label="Message Copilot"
          placeholder={COMPOSER_PLACEHOLDER}
          value={draft}
          disabled={disabled}
          rows={2}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <Tooltip label="Send to Copilot (Enter)">
          <button type="submit" className="btn btn-primary" disabled={disabled || !draft.trim()}>Send</button>
        </Tooltip>
      </form>
    </div>
  );
}

/** Peek's one-line box: the 44px bar keeps a composer, so a question needs no resize. */
function PeekComposer({ boxRef, disabled, onSend }: {
  boxRef: React.Ref<HTMLInputElement>;
  disabled: boolean;
  onSend: CopilotSend;
}): React.JSX.Element {
  const [draft, setDraft] = useState("");
  return (
    <form
      className="copilot-peek-composer"
      onSubmit={(event) => {
        event.preventDefault();
        const text = draft.trim();
        if (!text) return;
        setDraft("");
        restoreOnFailure(onSend(text), text, setDraft);
      }}
    >
      <input
        ref={boxRef}
        type="text"
        aria-label="Message Copilot"
        placeholder={COMPOSER_PLACEHOLDER}
        value={draft}
        disabled={disabled}
        onChange={(event) => setDraft(event.target.value)}
      />
    </form>
  );
}
