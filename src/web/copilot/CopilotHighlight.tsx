import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Tooltip } from "../components/Tooltip.tsx";

/**
 * The popover Copilot's `copilot_show` points with: a ring on the element and a small card
 * beside it naming what it is, in the guided tours' style.
 *
 * It is a status notice (AGENTS.md): it reports what Copilot just did and offers no choice, so a
 * click anywhere on it hides it, and the keyboard has the same path through one Dismiss button.
 */

interface Highlight {
  element: HTMLElement;
  label: string;
  nonce: number;
}

const TARGET_CLASS = "copilot-highlight-target";

let current: Highlight | null = null;
let sequence = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Point at `element`, replacing whatever Copilot pointed at before. */
export function showCopilotHighlight(element: HTMLElement, label: string): void {
  current?.element.classList.remove(TARGET_CLASS);
  current = { element, label, nonce: ++sequence };
  element.classList.add(TARGET_CLASS);
  element.scrollIntoView({ block: "nearest", inline: "nearest" });
  emit();
}

export function clearCopilotHighlight(): void {
  if (!current) return;
  current.element.classList.remove(TARGET_CLASS);
  current = null;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The card's position: below the element when there is room, above it otherwise. */
function place(element: HTMLElement): { top: number; left: number } | null {
  if (!element.isConnected) return null;
  const rect = element.getBoundingClientRect();
  const below = rect.bottom + 10;
  const top = below + 80 < window.innerHeight ? below : Math.max(8, rect.top - 90);
  const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 300));
  return { top, left };
}

export function CopilotHighlight(): React.JSX.Element | null {
  const highlight = useSyncExternalStore(subscribe, () => current, () => current);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const press = useRef<{ x: number; y: number } | null>(null);

  useLayoutEffect(() => {
    if (!highlight) {
      setPosition(null);
      return;
    }
    const update = (): void => {
      const next = place(highlight.element);
      // The element went away (its page changed): the pointer has nothing left to point at.
      if (!next) {
        clearCopilotHighlight();
        return;
      }
      setPosition(next);
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    const watch = window.setInterval(update, 500);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      window.clearInterval(watch);
    };
  }, [highlight]);

  useEffect(() => {
    if (!highlight) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") clearCopilotHighlight();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [highlight]);

  if (!highlight || !position) return null;
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/click-events-have-key-events -- A status notice: a click hides it, and its Dismiss button is the keyboard path for that click.
    <div
      key={highlight.nonce}
      className="copilot-highlight"
      role="status"
      aria-label="Copilot is pointing"
      style={{ top: position.top, left: position.left }}
      onPointerDown={(event) => { press.current = { x: event.clientX, y: event.clientY }; }}
      onClick={(event) => {
        // A control keeps its own click, and a drag that selects the words is reading, not a click.
        if ((event.target as Element).closest("button")) return;
        const from = press.current;
        if (from && Math.hypot(event.clientX - from.x, event.clientY - from.y) > 4) return;
        clearCopilotHighlight();
      }}
    >
      <span className="copilot-highlight-kicker">Copilot</span>
      <span className="copilot-highlight-label">Here is {highlight.label}.</span>
      <Tooltip label="Stop pointing">
        <button type="button" className="copilot-highlight-dismiss" onClick={clearCopilotHighlight}>
          Dismiss
        </button>
      </Tooltip>
    </div>
  );
}
