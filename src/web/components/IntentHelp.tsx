import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { useVoiceTranscriptHost } from "../lib/voice-transcript-host.ts";
import { Tooltip } from "./Tooltip.tsx";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/** Maximum width of the contextual help popover, and its margin from viewport edges. */
export const INTENT_HELP_WIDTH = 340;
export const INTENT_HELP_INSET = 8;
export const INTENT_HELP_GAP = 8;
/** Minimum vertical room below the trigger before flipping the popover above it. */
const PREFERRED_BELOW_HEIGHT = 210;
/** Horizontal offset from the trigger's left edge, so the caret sits cleanly inside the left radius. */
const LEFT_LEAD = 14;
/** Minimum distance from either horizontal edge of the popover to the caret center. */
const CARET_EDGE_INSET = 16;

export type IntentHelpSurface = "card" | "tab";

export interface IntentHelpCopy {
  /** Trigger aria-label and closed tooltip label. */
  label: string;
  /** Accessible description for the trigger while the popover is open. */
  closeHint: string;
  /** Dialog heading. */
  heading: string;
  /** Core explanation of Foreman's role. */
  lead: string;
  /** Surface-specific explanation of waiting and intent changes. */
  changes: string;
  /** Optional short footer note. */
  foot: string | null;
}

/**
 * Copy for the two task-intent help surfaces, grounded in Foreman's actual completion and
 * workflow-submission checks (`src/server/foreman/prompted-wrapup.ts`, `wrapup-eligibility.ts`,
 * `queue-prompt.ts`) and intent-change behavior (`src/server/intent/proposals.ts`, `edit.ts`).
 */
export const INTENT_HELP_COPY: Record<IntentHelpSurface, IntentHelpCopy> = {
  card: {
    label: "Why review task intent?",
    closeHint: "Hide task intent help",
    heading: "Why review task intent?",
    lead: "Foreman uses task intent to judge when work is complete and whether it is eligible to submit to a workflow.",
    changes: "Automatic wrap-up and workflow submission wait until you answer. Approving updates the intent and notifies the session; keeping leaves the current intent in place.",
    foot: "You can edit wording under Advanced here, or anytime in the Intent tab.",
  },
  tab: {
    label: "Why task intent matters",
    closeHint: "Hide task intent help",
    heading: "Why task intent matters",
    lead: "Foreman uses task intent to judge when work is complete and whether it is eligible to submit to a workflow.",
    changes: "Automatic wrap-up waits while a change is unresolved. Saving an edit or approving a proposal updates the intent, notifies the session, and applies to active workflow runs on their next round.",
    foot: null,
  },
};

export interface IntentHelpPlacement {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  placement: "below" | "above";
  caretLeft: number;
}

/**
 * Place the popover below (or above when room below is tighter) the `?` trigger, clamped within
 * the viewport with a caret offset pointing back to the trigger center.
 */
export function placeIntentHelpPopover(
  trigger: { top: number; bottom: number; left: number; right: number },
  viewport: { width: number; height: number },
): IntentHelpPlacement {
  const width = Math.max(0, Math.min(INTENT_HELP_WIDTH, viewport.width - 2 * INTENT_HELP_INSET));
  const rawLeft = trigger.left - LEFT_LEAD;
  const maxLeft = Math.max(INTENT_HELP_INSET, viewport.width - width - INTENT_HELP_INSET);
  const left = Math.max(INTENT_HELP_INSET, Math.min(rawLeft, maxLeft));
  const triggerCenter = (trigger.left + trigger.right) / 2;
  const maxCaret = Math.max(CARET_EDGE_INSET, width - CARET_EDGE_INSET);
  const caretLeft = Math.max(CARET_EDGE_INSET, Math.min(maxCaret, triggerCenter - left));
  const roomBelow = Math.max(0, viewport.height - trigger.bottom - INTENT_HELP_GAP - INTENT_HELP_INSET);
  const roomAbove = Math.max(0, trigger.top - INTENT_HELP_GAP - INTENT_HELP_INSET);
  const openBelow = roomBelow >= PREFERRED_BELOW_HEIGHT || roomBelow >= roomAbove;
  if (openBelow) {
    return {
      left,
      width,
      top: trigger.bottom + INTENT_HELP_GAP,
      maxHeight: roomBelow,
      placement: "below",
      caretLeft,
    };
  }
  return {
    left,
    width,
    bottom: viewport.height - trigger.top + INTENT_HELP_GAP,
    maxHeight: roomAbove,
    placement: "above",
    caretLeft,
  };
}

/** Render the lead sentence with "Foreman" emphasized at the start. */
function renderLead(text: string): React.ReactNode {
  if (text.startsWith("Foreman ")) {
    return (
      <>
        <strong>Foreman</strong>
        {text.slice("Foreman".length)}
      </>
    );
  }
  return text;
}

/**
 * Compact circular `?` button that opens a non-modal contextual help popover explaining why the
 * operator reviews or accepts task intent.
 *
 * When rendered inside an enclosing modal that hosts floating overlays (Attention Inbox or the
 * per-session Review modal via `useVoiceTranscriptHost`), the popover portals into that modal
 * panel so it stays inside the `aria-modal` accessibility boundary and modal Tab order while
 * using fixed viewport positioning to avoid clipping. Elsewhere (such as the Intent tab), it
 * portals to `document.body`. Keyboard and touch users toggle it with click, tap, Enter, or
 * Space; Escape, tapping outside, the dialog's Close button, or tabbing past it dismisses only
 * this popover without closing an enclosing modal.
 */
export function IntentHelp({ surface }: { surface: IntentHelpSurface }): React.JSX.Element {
  const copy = INTENT_HELP_COPY[surface];
  const modalHost = useVoiceTranscriptHost();
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<IntentHelpPlacement>({
    left: INTENT_HELP_INSET,
    width: INTENT_HELP_WIDTH,
    top: INTENT_HELP_INSET,
    maxHeight: PREFERRED_BELOW_HEIGHT,
    placement: "below",
    caretLeft: CARET_EDGE_INSET,
  });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogId = useId();
  const titleId = useId();
  const bodyId = useId();

  const closeAndRefocus = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus({ preventScroll: true });
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    const updatePosition = (): void => {
      const rect = buttonRef.current?.getBoundingClientRect();
      if (!rect) return;
      const viewW = document.documentElement.clientWidth;
      const viewH = document.documentElement.clientHeight;
      if (rect.bottom < 0 || rect.top > viewH || rect.right < 0 || rect.left > viewW) {
        setOpen(false);
        return;
      }
      setPlace(placeIntentHelpPopover(rect, { width: viewW, height: viewH }));
    };
    updatePosition();
    popoverRef.current?.focus({ preventScroll: true });
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const inside = (target: EventTarget | null): boolean =>
      !!target && (!!popoverRef.current?.contains(target as Node) || !!buttonRef.current?.contains(target as Node));

    const onPointerDown = (event: PointerEvent): void => {
      if (!inside(event.target)) setOpen(false);
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        // Capture before Overlay or App so Escape peels only this help bubble.
        event.preventDefault();
        event.stopImmediatePropagation();
        closeAndRefocus();
        return;
      }
      if (event.key !== "Tab") return;
      const active = document.activeElement;
      if (!inside(active)) return;
      // Keep Tab predictable inside both regular pages and aria-modal Overlays: forward Tab from
      // the trigger or dialog enters the dialog's Close button, Shift+Tab from Close returns to
      // the dialog, and leaving the popover unmounts it synchronously before Overlay's bubble
      // Tab trap measures `modalTabStops` so focus continues naturally from the `?` trigger.
      if (!event.shiftKey && (active === buttonRef.current || active === popoverRef.current) && closeRef.current) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeRef.current.focus({ preventScroll: true });
        return;
      }
      if (event.shiftKey && active === closeRef.current && popoverRef.current) {
        event.preventDefault();
        event.stopImmediatePropagation();
        popoverRef.current.focus({ preventScroll: true });
        return;
      }
      const fromPopover = !!popoverRef.current?.contains(active);
      flushSync(() => setOpen(false));
      if (fromPopover) buttonRef.current?.focus({ preventScroll: true });
    };

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, closeAndRefocus]);

  const portalTarget =
    typeof document === "undefined"
      ? null
      : modalHost && buttonRef.current && modalHost.contains(buttonRef.current)
        ? modalHost
        : document.body;

  return (
    <>
      <Tooltip label={open ? { content: null, description: copy.closeHint } : copy.label}>
        <button
          ref={buttonRef}
          type="button"
          className={`intent-help-btn${open ? " is-open" : ""}`}
          aria-label={copy.label}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? dialogId : undefined}
          onClick={(event) => {
            event.stopPropagation();
            setOpen((current) => !current);
          }}
        >
          <span aria-hidden="true">?</span>
        </button>
      </Tooltip>
      {open && portalTarget &&
        createPortal(
          <IntentHelpPopover
            dialogId={dialogId}
            titleId={titleId}
            bodyId={bodyId}
            copy={copy}
            place={place}
            popoverRef={popoverRef}
            closeRef={closeRef}
            onClose={closeAndRefocus}
          />,
          portalTarget,
        )}
    </>
  );
}

/** Exported for focused render tests alongside `IntentHelp`. */
export function IntentHelpPopover({
  dialogId,
  titleId,
  bodyId,
  copy,
  place,
  popoverRef,
  closeRef,
  onClose,
}: {
  dialogId: string;
  titleId: string;
  bodyId: string;
  copy: IntentHelpCopy;
  place: IntentHelpPlacement;
  popoverRef?: React.Ref<HTMLDivElement>;
  closeRef?: React.Ref<HTMLButtonElement>;
  onClose: () => void;
}): React.JSX.Element {
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- Stops clicks from bubbling through React portals to parent cards or overlays; dialog keeps its role.
    <div
      id={dialogId}
      ref={popoverRef}
      role="dialog"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      tabIndex={-1}
      className={`intent-help-popover intent-help-${place.placement}`}
      style={{
        left: place.left,
        width: place.width,
        ...(place.top !== undefined ? { top: place.top } : {}),
        ...(place.bottom !== undefined ? { bottom: place.bottom } : {}),
        maxHeight: place.maxHeight,
        ["--intent-help-caret" as string]: `${place.caretLeft}px`,
      }}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="intent-help-head">
        <h4 id={titleId} className="intent-help-title">
          {copy.heading}
        </h4>
        <span className="intent-help-kicker">Foreman</span>
        <Tooltip label="Close task intent help (Escape)">
          <button
            ref={closeRef}
            type="button"
            className="intent-help-close"
            aria-label="Close task intent help"
            onClick={(event) => {
              event.stopPropagation();
              onClose();
            }}
          >
            <span aria-hidden="true">×</span>
          </button>
        </Tooltip>
      </div>
      <div id={bodyId} className="intent-help-body">
        <p>{renderLead(copy.lead)}</p>
        <p>{copy.changes}</p>
        {copy.foot && <p className="intent-help-foot">{copy.foot}</p>}
      </div>
    </div>
  );
}
