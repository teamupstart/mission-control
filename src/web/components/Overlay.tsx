import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DIALOG_DEFAULT_SELECTOR, fieldDefaultButton } from "../lib/dialog-default.ts";
import {
  VoiceTranscriptHostContext,
  VoiceTranscriptHostRegisterContext,
  type SetVoiceTranscriptHostFn,
} from "../lib/voice-transcript-host.ts";

/**
 * The shared overlay primitive, and the single source of truth for "is an overlay open".
 *
 * Six components used to hand-roll the same four things - the backdrop, `stopPropagation`
 * on the panel, their own Escape handler, and the `.modal-*` class vocabulary - and App
 * then hand-enumerated the open ones in FOUR separate places (the sitrep-toggle guard, the
 * stand-down guard, that effect's dependency array, and a session-disappeared effect).
 *
 * The failure that motivates this is silent: an overlay missing from the stand-down list
 * leaves the global key handler live, so layout shortcuts drive - and act on - the session
 * behind the overlay you are looking at. Nothing throws; you just kill the wrong session.
 *
 * So membership is not a list anyone maintains. An `<Overlay>` registers itself on mount
 * and unregisters on unmount, which makes "rendered" and "counted as open" the same fact.
 * Rendering one outside `<OverlayHost>` throws rather than going uncounted - the whole
 * point is that an overlay cannot exist without the guards knowing about it.
 *
 * Escape is deliberately NOT centralised into App. The documented invariant (see the
 * comments in ReportPanel and DiffViewer) is that App stands down while an overlay is up
 * and the overlay closes itself; that still holds, because the listener below belongs to
 * the overlay INSTANCE, not to App. What the primitive adds is that only the topmost
 * overlay acts on a keystroke, so one Escape closes exactly one layer.
 */

/**
 * Every overlay's id, in one place. Only `sitrep` is read back by name (its shortcut is a
 * toggle, so it has to recognise itself); the rest exist so a typo is a compile error and
 * so this list doubles as the inventory the parity test walks.
 */
export const OVERLAY_IDS = {
  attention: "attention",
  inboxFile: "inbox-file",
  reviews: "reviews",
  dispatch: "dispatch",
  sitrep: "sitrep",
  diff: "diff",
  reset: "reset",
  complete: "complete",
  closeHibernated: "close-hibernated",
  kill: "kill",
  assignReset: "assign-reset",
  digest: "digest",
  files: "files",
  filePicker: "file-picker",
  workflowBinding: "workflow-binding",
  workflowConfirm: "workflow-confirm",
  // Asks which engine a new workflow runs on, before it is made.
  workflowEngine: "workflow-engine",
  workflowCopied: "workflow-copied",
  workflowV2Rounds: "workflow-v2-rounds",
  workflowExport: "workflow-export",
  workflowImport: "workflow-import",
  palette: "palette",
  recurringMissions: "recurring-missions",
  personaDirective: "persona-directive",
  scoutDelete: "scout-delete",
  ensembleDelete: "ensemble-delete",
  worktreeAction: "worktree-action",
  tour: "tour",
  tourPicker: "tour-picker",
  operatorName: "operator-name",
  backgroundService: "background-service",
  pluginApproval: "plugin-approval",
  productIssue: "product-issue",
  standingInstructions: "standing-instructions",
  shapingContext: "shaping-context",
  foremanGuide: "foreman-guide",
  restoreSettings: "restore-settings",
  taskSourceWritebackDiscard: "task-source-writeback-discard",
  attachmentPreview: "attachment-preview",
  // Its own id rather than a second use of `attachmentPreview`: the Escape registry hands the
  // key to the TOPMOST layer by token, and two surfaces sharing an id makes `onlyOpen` - the
  // "close my own overlay but stand down for everyone else's" guard - unable to tell them apart.
  workflowEvidenceImage: "workflow-evidence-image",
  // The auto-updater's questions, which used to be drawn by the platform rather than by the
  // app. Registered like any other confirm: while one is up the fleet's `k` and `r` must not
  // reach the session behind it, and a native sheet was invisible to that guard entirely.
  updateDialog: "update-dialog",
  // The send box's full-size editor. Registered like any other modal even though it opens
  // FROM a text field: the field it opens from is behind it, so while it is up the fleet's
  // `k` and `r` must reach neither that field nor the session it belongs to.
  composerEditor: "composer-editor",
  // The backlog column's bulk edit. Its own id so the Escape registry can close it without
  // also clearing the selection it was opened over.
  backlogBulkEdit: "backlog-bulk-edit",
  // Confirming deletion of a source-linked backlog task (and optional upstream closure /
  // recovery). Mounted over DispatchModal, Sitrep, or Board, so Escape closes only this layer.
  backlogTaskDelete: "backlog-task-delete",
  // The session footer's Return to backlog confirm. A per-session confirm like Kill, so the
  // fleet's `k` and `r` must not reach the session behind it while it is up.
  requeue: "requeue",
  // Report bug on a dispatch that did not start. A confirm over the board, so the fleet's
  // `k` and `r` must not reach the session behind it while it is up.
  launchFailureReport: "launch-failure-report",
  // A resident profile's confirmation before it imports all native MCP sources. Opened over the
  // Residents editor, so the fleet's `k` and `r` must not reach a session behind it.
  residentMcpAllSources: "resident-mcp-all-sources",
  // A resident profile's confirmation before a save switches it between a loop and on call,
  // offering to restart its live runs on the new revision. Opened over the Residents editor.
  residentModeChange: "resident-mode-change",
  // Turning Remote Control on for a session: who can reach it and what the session's
  // permission mode lets them do. Opened from the console detail header.
  remoteControlConfirm: "remote-control-confirm",
  // A resident profile's confirmation before a save turns "Remote Control on while running" on,
  // offering to restart its live runs on the new revision. Opened over the Residents editor.
  residentRemoteControlSave: "resident-remote-control-save",
  // A resident profile's durable state files, read over the Residents editor.
  residentState: "resident-state",
  // Settings > GitHub Inspector's read-only findings for one pull request.
  inspectorFindings: "inspector-findings",
  prChecks: "pr-checks",
  featureFlagsConfirm: "feature-flags-confirm",
  // Settings > Task shaping's manifest import, and its dry run of one shaper.
  shapingImport: "shaping-import",
  shapingTest: "shaping-test",
  // A revised plan form's earlier version, read-only. Opened from a review card inside the
  // inbox or the review modal, so it is a layer of its own above them.
  reviewEarlierVersion: "review-earlier-version",
  // An agent report's attached document, opened from its inbox card or conversation entry.
  reportDocument: "report-document",
  // Achievements: the level-up dialog, and the one summary shown for the first enable or for
  // turning achievements back on. Centred, dismissible, never opened over a held celebration.
  achievementLevelUp: "achievement-level-up",
  achievementSummary: "achievement-summary",
  // One-time What's new feature announcements, shown as a centered card deck behind any tour.
  whatsNew: "whats-new",
  // Work streams management modals (Views 16, 17, 18): create/edit, delete, and mark complete.
  workStreamForm: "work-stream-form",
  workStreamDelete: "work-stream-delete",
  workStreamComplete: "work-stream-complete",
} as const;

export type OverlayId = (typeof OVERLAY_IDS)[keyof typeof OVERLAY_IDS];

/** One live registration. The token, not the id, identifies it - see `register`. */
export interface OverlayEntry {
  token: symbol;
  id: string;
}

type RegisterFn = (token: symbol, id: string) => () => void;

/**
 * Split in two on purpose. `register` must be referentially stable or the registration
 * effect would unregister and re-register on every stack change - which is itself a stack
 * change, and so would never settle. The stack is read during render, where churn is fine.
 */
const OverlayRegisterContext = createContext<RegisterFn | null>(null);
const OverlayStackContext = createContext<readonly OverlayEntry[]>([]);

/**
 * Registration runs in a LAYOUT effect, so it lands in the SAME commit that puts the
 * overlay on screen: React runs layout effects during commit and flushes the state update
 * they schedule before yielding to the event loop. A passive `useEffect` is flushed at the
 * start of the next render instead, which leaves an interval where the overlay is on
 * screen but the registry has not been told - so do not "tidy" this back to `useEffect`.
 *
 * This alone is not sufficient, and did not used to be: App's key handler read the
 * registry through a closure re-subscribed by a passive effect, so it kept the PREVIOUS
 * value across that interval even once the registry itself was correct. App therefore
 * reads the registry through a ref (see `overlaysRef` in App.tsx); the two together are
 * what make "on screen" and "counted as open" the same commit. Neither helps if a render
 * is deferred - an overlay opened inside `startTransition` could be delayed before commit,
 * and nothing here uses transitions.
 *
 * Falls back to `useEffect` with no DOM, where effects never run anyway and
 * `useLayoutEffect` would only warn.
 */
const useRegistrationEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface OverlayHostValue {
  /**
   * Ordered registrations; the last one is topmost. Tokens, not ids, identify them. The
   * single carrier of what is open - ids are DERIVED from this rather than travelling
   * alongside it, because two representations of one fact are a parallel list to keep in
   * step, which is the failure this whole module exists to remove.
   */
  openEntries: readonly OverlayEntry[];
  /** True when any overlay owns the screen - the stand-down condition. */
  anyOpen: boolean;
  /**
   * True when nothing is open except (optionally) `id`. This is what lets a toggle
   * shortcut close its OWN overlay while still standing down for everyone else's.
   */
  onlyOpen: (id: string) => boolean;
  register: RegisterFn;
}

/**
 * Owns the registry. Lives in App because App is what reads it - the guards and the key
 * handler's dependency array are its only consumers.
 */
export function useOverlayHost(): OverlayHostValue {
  const [entries, setEntries] = useState<OverlayEntry[]>([]);

  // Keyed by the caller's per-instance token rather than by id so a double-invoked effect
  // (StrictMode mounts, cleans up, and mounts again) can only ever remove its own
  // registration, and two overlays sharing an id can't delete each other's.
  const register = useCallback<RegisterFn>((token, id) => {
    setEntries((es) => [...es, { token, id }]);
    return () => setEntries((es) => es.filter((e) => e.token !== token));
  }, []);

  return useMemo(
    () => ({ openEntries: entries, ...overlayGuards(entries.map((e) => e.id)), register }),
    [entries, register],
  );
}

/**
 * The two questions App's key handler asks, as a pure function of what's open - so the
 * guards can be tested without a DOM, which this repo's runner doesn't have.
 */
export function overlayGuards(openIds: readonly string[]): {
  anyOpen: boolean;
  onlyOpen: (id: string) => boolean;
} {
  return {
    anyOpen: openIds.length > 0,
    // Vacuously true when nothing is open, which is what makes the sitrep chord work
    // from a clean screen as well as from its own panel.
    onlyOpen: (id: string) => openIds.every((open) => open === id),
  };
}

/** Publishes the registry to the overlays beneath it. */
export function OverlayHost({
  value,
  children,
}: {
  value: OverlayHostValue;
  children: React.ReactNode;
}): React.JSX.Element {
  const [transcriptHosts, setTranscriptHosts] = useState<ReadonlyMap<symbol, HTMLElement>>(() => new Map());
  const setTranscriptHost = useCallback<SetVoiceTranscriptHostFn>((token, element) => {
    setTranscriptHosts((prev) => {
      if (element === null ? !prev.has(token) : prev.get(token) === element) return prev;
      const next = new Map(prev);
      if (element) next.set(token, element);
      else next.delete(token);
      return next;
    });
  }, []);
  const topToken = value.openEntries.at(-1)?.token;
  const activeTranscriptHost = topToken ? (transcriptHosts.get(topToken) ?? null) : null;

  return (
    <OverlayRegisterContext.Provider value={value.register}>
      <OverlayStackContext.Provider value={value.openEntries}>
        <VoiceTranscriptHostRegisterContext.Provider value={setTranscriptHost}>
          <VoiceTranscriptHostContext.Provider value={activeTranscriptHost}>
            {children}
          </VoiceTranscriptHostContext.Provider>
        </VoiceTranscriptHostRegisterContext.Provider>
      </OverlayStackContext.Provider>
    </OverlayRegisterContext.Provider>
  );
}

/**
 * Register one screen-owning surface that renders outside the shared backdrop primitive.
 *
 * Driver.js owns the spotlight and popover DOM for the comparison spike, so wrapping it in
 * `<Overlay>` would paint two backdrops and two dialogs. This is the deliberately narrow seam:
 * registration and top-of-stack truth still come from this module, while the third-party
 * controller owns its own DOM and Escape handler. The render callback is what lets that handler
 * respect one-Escape-one-layer if another registered overlay is ever mounted above it.
 */
export function OverlayRegistration({
  id,
  children,
}: {
  id: string;
  children: (isTop: boolean) => React.ReactNode;
}): React.JSX.Element {
  const { isTop } = useOverlayRegistration(id);
  return <>{children(isTop)}</>;
}

function useOverlayRegistration(id: string): { token: symbol; isTop: boolean } {
  const register = useContext(OverlayRegisterContext);
  const stack = useContext(OverlayStackContext);
  const tokenRef = useRef<symbol | null>(null);
  tokenRef.current ??= Symbol(id);
  const token = tokenRef.current;
  if (!register) {
    throw new Error(
      `Overlay registration "${id}" was rendered outside <OverlayHost>. An overlay that isn't ` +
        `registered isn't counted as open, which leaves the global key handler live behind it.`,
    );
  }
  useRegistrationEffect(() => register(token, id), [register, token, id]);
  return { token, isTop: stack.length > 0 && stack[stack.length - 1]?.token === token };
}

/** Read the live tab order: controls can disappear or become disabled while a modal is open. */
function modalTabStops(panel: HTMLElement): HTMLElement[] {
  const candidates = [...panel.querySelectorAll<HTMLElement>(
    'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]',
  )].filter(element =>
    (element.tabIndex >= 0 || (element.isContentEditable && !element.hasAttribute("tabindex"))) &&
    !element.matches(":disabled") && !element.closest("[inert]") &&
    element.closest(".modal-backdrop") === panel.parentElement &&
    element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible",
  );
  // A radio group contributes one tab stop, even though each radio has tabIndex 0.
  return candidates.filter(element => {
    if (!(element instanceof HTMLInputElement) || element.type !== "radio" || !element.name) return true;
    const group = candidates.filter((candidate): candidate is HTMLInputElement =>
      candidate instanceof HTMLInputElement && candidate.type === "radio" &&
      candidate.name === element.name && candidate.form === element.form,
    );
    return element === (group.find(radio => radio.checked) ?? group[0]);
  }).sort((a, b) => (a.tabIndex > 0 ? a.tabIndex : Infinity) - (b.tabIndex > 0 ? b.tabIndex : Infinity));
}

export function Overlay({
  id,
  onClose,
  className,
  as: Tag = "div",
  role,
  ariaLabel,
  ariaModal,
  showVoiceTranscript = false,
  closable = true,
  onEscape,
  onKeyDown,
  onDefaultAction,
  surfaceRef,
  children,
}: {
  /** Stable identity for this overlay, so a toggle shortcut can recognise its own. */
  id: string;
  onClose: () => void;
  /** The panel's own classes. The backdrop is the primitive's; the panel stays the
   *  caller's, which is how a centered `.modal` and a slide-over `.report-panel` share
   *  this without being forced to look alike. */
  className: string;
  /** The panel element. `aside` for the slide-overs, which are landmarks, not boxes. */
  as?: "div" | "aside";
  role?: string;
  ariaLabel?: string;
  ariaModal?: boolean;
  /** Keep live voice transcription visible in the bottom gutter and inside this dialog's accessibility tree. */
  showVoiceTranscript?: boolean;
  /**
   * Whether the overlay may be dismissed right now. Gates the backdrop click AND Escape
   * together - a half-finished reset must not be abandoned by either route, and having
   * one guard rather than two is what keeps them from drifting apart.
   */
  closable?: boolean;
  /**
   * Keys the overlay wants beyond Escape (the diff viewer walks its file list). Only
   * fires while this overlay is topmost. Memoise it, or the listener re-subscribes on
   * every render.
   */
  onKeyDown?: (e: KeyboardEvent) => void;
  /** Override activation for actions that require the original trusted keyboard gesture. */
  onDefaultAction?: (e: KeyboardEvent) => void;
  /** Semantic owner ref for narrow integrations such as the product-tour spotlight. */
  surfaceRef?: (element: HTMLElement | null) => void;
  /**
   * Gives the topmost overlay one chance to peel an internal layer before Escape closes
   * the overlay itself. Return true to claim that press. This remains behind `closable`,
   * so a sealed overlay cannot change layers while its work is in flight.
   */
  onEscape?: (e: KeyboardEvent) => boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const { token, isTop } = useOverlayRegistration(id);
  const setTranscriptHost = useContext(VoiceTranscriptHostRegisterContext);
  const backdropPress = useRef(false);
  const panelRef = useRef<HTMLElement | null>(null);
  // Capture before children commit their autofocus, and retain the same opener across
  // stack changes. Covering this modal is not a dismissal.
  const [opener] = useState(() => typeof document !== "undefined" && document.activeElement instanceof HTMLElement
    ? document.activeElement : null);
  const setPanelRef = useCallback((element: HTMLElement | null) => {
    panelRef.current = element;
    surfaceRef?.(element);
  }, [surfaceRef]);

  useRegistrationEffect(() => {
    if (!showVoiceTranscript || !setTranscriptHost) return;
    setTranscriptHost(token, panelRef.current);
    return () => setTranscriptHost(token, null);
  }, [showVoiceTranscript, setTranscriptHost, token]);

  useRegistrationEffect(() => {
    const panel = panelRef.current;
    if (!ariaModal || !isTop || !panel || panel.contains(document.activeElement)) return;
    (modalTabStops(panel)[0] ?? panel).focus({ preventScroll: true });
  }, [ariaModal, isTop]);

  useEffect(() => {
    if (!ariaModal) return;
    const panel = panelRef.current;
    return () => {
      // Passive cleanup runs after removal, so an opener in a removed parent cannot
      // take focus. Do not steal focus from a different dialog already on top.
      if (opener?.isConnected && (document.activeElement === document.body || panel?.contains(document.activeElement))) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [ariaModal, opener]);

  useEffect(() => {
    if (!isTop) return;
    function onKey(e: KeyboardEvent): void {
      if (e.key === "Escape") {
        // Mark it consumed BEFORE anything closes, and whether or not this overlay was
        // willing to close: the press was addressed to the topmost layer, and a sealed one
        // answering "no" is still the layer that answered.
        //
        // App's keydown handler is the reader. It listens on `window` too and stands down
        // on `overlaysRef.current.anyOpen`, which is correct only while this overlay is
        // still registered - and by the time App's listener runs, it may not be. Both
        // listeners sit on the same target, so they fire in registration order, and App's
        // effect re-subscribes whenever its deps move (`visible`, `selected`, and a dozen
        // more). One `session_upsert` arriving while an overlay is open therefore moves
        // App's listener BEHIND this one; this handler then closes the overlay, React
        // flushes that synchronously for a discrete event, and App wakes to a registry
        // that says nothing is open and peels back a layer of its own - deselecting the
        // session behind the dialog the operator was reading.
        //
        // `preventDefault` rather than `stopImmediatePropagation` because App already
        // honours it (`if (e.defaultPrevented) return`), which is this codebase's existing
        // "somebody owned this keystroke" signal - the inline diff's file list uses the
        // same one. Ordering then stops mattering in either direction.
        //
        // Not reachable for a non-top overlay: that case returns above, so a stacked
        // dialog underneath never consumes a press meant for the layer above it.
        e.preventDefault();
        if (!closable) return;
        // Closing can unregister this overlay before another window listener runs.
        // Mark the press as handled before App can act on the newly exposed session.
        e.preventDefault();
        if (onEscape?.(e) !== true) onClose();
        return;
      }
      onKeyDown?.(e);
      if (ariaModal && e.key === "Tab" && !e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const panel = panelRef.current;
        if (!panel) return;
        const stops = modalTabStops(panel);
        const first = stops[0];
        const last = stops.at(-1);
        const active = document.activeElement;
        if (!first || !panel.contains(active) || active === panel ||
          (e.shiftKey ? active === first : active === last)) {
          e.preventDefault();
          ((e.shiftKey ? last : first) ?? panel).focus({ preventScroll: true });
        }
        return;
      }
      if (
        e.defaultPrevented || e.key !== "Enter" || (!e.metaKey && !e.ctrlKey) ||
        e.altKey || e.shiftKey || e.isComposing
      ) return;
      // Consume the chord even if this layer has no action, or its action is disabled.
      // Never let a covered dialog or the session behind it answer the same keystroke.
      e.preventDefault();
      if (e.repeat) return;
      const panel = panelRef.current;
      if (!panel) return;
      // A queue can contain several independent questions. Focus owns its question;
      // otherwise the first visible question is next. Do not skip a disabled default to
      // submit a different question. Native form submit buttons already declare a default;
      // non-form actions opt in with data-dialog-default, independent of their styling.
      // Which buttons qualify is `lib/dialog-default.ts`'s rule, shared with the split inbox.
      const selector = DIALOG_DEFAULT_SELECTOR;
      // A field can name the button its own Cmd+Enter belongs to (a reply box and its Send
      // reply), which outranks the dialog's default while the field has focus. Its words would
      // otherwise go unsent while the default acted on something else. A field whose button is
      // disabled (an empty reply) does nothing, as a disabled default does.
      const fieldButton = fieldDefaultButton(document.activeElement);
      const focused = document.activeElement?.closest("[data-dialog-action-scope], form");
      const scope = focused && panel.contains(focused) && focused.querySelector(selector) ? focused : panel;
      const candidates = fieldButton && panel.contains(fieldButton)
        ? [fieldButton]
        : [...scope.querySelectorAll<HTMLButtonElement>(selector)];
      const button = candidates.find((candidate) =>
        candidate.closest(".modal-backdrop") === panel.parentElement &&
        !candidate.closest("[inert]") &&
        candidate.getClientRects().length > 0 &&
        getComputedStyle(candidate).visibility !== "hidden",
      );
      if (!button || button.matches(":disabled") || button.getAttribute("aria-disabled") === "true") return;
      if (button.hasAttribute("data-dialog-default-outside-entry")
        && document.activeElement?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
      if (onDefaultAction) onDefaultAction(e);
      else button.click();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isTop, ariaModal, closable, onClose, onEscape, onKeyDown, onDefaultAction]);

  return (
    <div
      className="modal-backdrop"
      // The backdrop click is a pointer convenience: Escape and the panel's own controls
      // are the keyboard path to the same dismissal.
      role="presentation"
      data-overlay-top={isTop ? "true" : undefined}
      // Only a complete press AND release on the backdrop dismisses. A drag that crosses
      // the panel boundary in either direction - most often selecting text inside the panel
      // and letting go past its edge - still produces a `click`, and the browser targets it
      // at the nearest common ancestor, which is this backdrop. Dismissing on that click
      // throws away whatever the operator was reading or typing. Both endpoints are taken
      // in the CAPTURE phase so a child that stops propagation cannot hide either one.
      // Every overlay gets this; it is not a per-modal opt-in.
      onPointerDownCapture={(e) => {
        backdropPress.current = e.button === 0 && e.target === e.currentTarget;
      }}
      onPointerUpCapture={(e) => {
        backdropPress.current = backdropPress.current && e.target === e.currentTarget;
      }}
      onPointerCancelCapture={() => {
        backdropPress.current = false;
      }}
      onClick={(e) => {
        // A modal may live inside a clickable board tile. Dismissing it must not
        // activate that ancestor, including when the overlay is portaled.
        e.stopPropagation();
        const dismiss = backdropPress.current && e.target === e.currentTarget;
        backdropPress.current = false;
        if (closable && dismiss) onClose();
      }}
    >
      <Tag
        ref={setPanelRef}
        className={className}
        role={role}
        aria-label={ariaLabel}
        aria-modal={ariaModal}
        data-voice-transcript-host={showVoiceTranscript ? "true" : undefined}
        tabIndex={ariaModal ? -1 : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </Tag>
    </div>
  );
}
