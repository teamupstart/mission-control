import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import type { PermissionMode, Session } from "@shared/types.ts";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import { canMessage } from "@shared/pane.ts";
import { api } from "../lib/api.ts";
import { permissionModeDisplay, pickableModes } from "../lib/format.ts";
import { Icon } from "./Icon.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The shared permission-mode chip, clickable to pick a different mode instead of
 * reaching for the agent's own terminal control.
 *
 * The daemon uses the harness's declared live mechanism: Claude's verified Shift+Tab
 * walk or Codex's native `/permissions` picker. Either can legitimately fail because
 * a mode is unavailable or another dialog owns the terminal, so the popover stays open
 * on failure and shows why rather than closing on a lie.
 *
 * Renders nothing for a harness that declares no `permissionModes`, so mounting it
 * unconditionally is safe and the layouts do not each carry their own agent check.
 *
 * The popover is a body-level portal with fixed positioning, like Tooltip, because
 * layout containers can otherwise clip it.
 */

/** Leave the chip this many px of air. */
const GAP = 8;
/** Popover width; also used to keep it inside the viewport's right edge. */
const WIDTH = 264;

type Anchor = { left: number; top?: number; bottom?: number };

export function ModePicker({ session }: { session: Session }): React.JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [busy, setBusy] = useState<PermissionMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const chipRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  const modes = pickableModes(session.agent);
  const liveControl = capabilitiesFor(session.agent).permissionModes?.liveControl ?? null;
  const current = permissionModeDisplay(session.permissionMode) ?? {
    label: "permissions",
    tone: "default" as const,
    title: "Permission mode has not been observed yet",
  };
  // Whether the mode can be CHANGED at all, which is not a claim about a pane: a
  // pane-backed session is driven through its TUI (when the harness declares verified
  // `liveControl`), and a driver-run one through `handle.setPermissionMode`. The Shift+Tab
  // keycap is the pane-only half and keeps its own gate (`canCycleMode`), which still asks
  // `canWriteTo`.
  const canChangeLive = session.runtime === "sdk" || liveControl !== null;
  const canPick =
    canChangeLive && session.state !== "exited" && session.state !== "stopping" && canMessage(session);

  const place = useCallback(() => {
    const el = chipRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const left = Math.max(GAP, Math.min(r.left, window.innerWidth - WIDTH - GAP));
    // Prefer opening above anchors in the viewport's lower half, where there is
    // usually more room; otherwise open below.
    const above = r.top > window.innerHeight / 2;
    setAnchor(
      above ? { left, bottom: window.innerHeight - r.top + GAP } : { left, top: r.bottom + GAP },
    );
  }, []);

  useEffect(() => {
    if (!open) return;
    place();
    function onDoc(e: MouseEvent): void {
      const t = e.target as Node;
      if (!popRef.current?.contains(t) && !chipRef.current?.contains(t)) setOpen(false);
    }
    function onKey(e: KeyboardEvent): void {
      if (e.key === "Escape") setOpen(false);
    }
    // Fixed positioning does not track a scrolling card, so FOLLOW the anchor rather than
    // closing. Closing looks tidy and is wrong: the conversation under this chip auto-scrolls
    // whenever the agent streams a line, so on the one session an operator most wants to
    // retune - a busy one - the menu was being snatched away between the click that opened it
    // and the click that would have chosen a level. `RepoCombobox` already repositions for
    // exactly this reason; this is the same rule, applied to the same problem.
    const onScroll = place;
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [open, place]);

  // A harness with no permission modes has nothing to draw, and says so HERE rather than
  // at each of the three layouts that mount this - which is what lets those call sites
  // drop their own agent checks. A capable session whose current mode is not observable
  // still gets a neutral picker: Codex may have a custom profile, or may not have written
  // its first turn_context yet, but the user can still choose a built-in profile.
  if (modes.length === 0 || (!canChangeLive && !session.permissionMode)) return null;

  if (!canPick) {
    return (
      <Tooltip label={current.title}>
        <span className={`mode mode-${current.tone}`}>{current.label}</span>
      </Tooltip>
    );
  }

  async function choose(mode: PermissionMode): Promise<void> {
    setBusy(mode);
    setError(null);
    const r = await api.setMode(session.id, mode);
    setBusy(null);
    if (r.ok) setOpen(false);
    else setError(r.error ?? "couldn't change the mode");
  }

  return (
    <>
      <Tooltip
        label={`${current.title} - click to change${
          liveControl?.kind === "cycle" ? " (or Shift+Tab in the terminal)" : ""
        }`}
      >
        <button
          ref={chipRef}
          className={`mode mode-${current.tone} mode-btn${open ? " open" : ""}`}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={(e) => {
            e.stopPropagation();
            setError(null);
            setOpen((o) => !o);
          }}
        >
          {current.label}
          <span className="mode-caret" aria-hidden="true">
            <Icon icon={ChevronDown} size="xs" />
          </span>
        </button>
      </Tooltip>

      {open &&
        anchor &&
        createPortal(
          // The portal moves the DOM but not the React tree, so a click in here would still
          // bubble to the card that hosts the chip. The wrapper only stops it; the menu's
          // items are buttons, and Escape closes it.
          <div role="presentation" onClick={(e) => e.stopPropagation()}>
          <div
            ref={popRef}
            className="alert-pop mode-pop"
            role="menu"
            aria-label="Permission mode"
            // `left` plus exactly one of top/bottom; `.mode-pop` resolves the rest.
            style={{ width: WIDTH, ...anchor }}
          >
            {pickableModes(session.agent).map((m) => {
              const d = permissionModeDisplay(m)!;
              const active = session.permissionMode === m;
              return (
                <Tooltip key={m} label={d.title}>
                <button
                  role="menuitemradio"
                  aria-checked={active}
                  className={`mode-opt${active ? " active" : ""}`}
                  disabled={busy !== null}
                  onClick={() => void choose(m)}
                >
                  <span className={`mode-opt-dot mode-${d.tone}`} aria-hidden />
                  <span className="mode-opt-text">
                    <span className="mode-opt-label">{d.label}</span>
                    <span className="mode-opt-desc">{d.title.split(" - ")[1] ?? d.title}</span>
                  </span>
                  {busy === m && <span className="mode-opt-spin" aria-label="changing" />}
                  {active && busy === null && (
                    <span className="mode-opt-check" aria-hidden="true">
                      <Icon icon={Check} size="sm" />
                    </span>
                  )}
                </button>
                </Tooltip>
              );
            })}
            {error && <p className="mode-pop-err">{error}</p>}
          </div>
          </div>,
          document.body,
        )}
    </>
  );
}
