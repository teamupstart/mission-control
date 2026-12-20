import { useCallback, useEffect, useRef, useState } from "react";
import { REMOTE_CONTROL_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { offersSdkRemoteControl, remoteControlTerminalCommand } from "@shared/harness-capabilities.ts";
import {
  REMOTE_CONTROL_TERMINAL_BUSY,
  remoteControlNameForSession,
  terminalAtPrompt,
  type RemoteControlState,
} from "@shared/remote-control.ts";
import type { PermissionMode, Session } from "@shared/types.ts";
import { api } from "../lib/api.ts";
import { COPY_FEEDBACK_LABEL, useCopyFeedback } from "../lib/clipboard.ts";
import { permissionModeDisplay } from "../lib/format.ts";
import { openExternal } from "../lib/open-external.ts";
import { isDragSelection, isSurfaceClick } from "../lib/pointer.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * Remote Control in the console detail (`remote-control` preview), built from the operator's
 * picked mock-ups (`docs/plans/remote-control-sdk-sessions/mockups/picks.md`):
 *
 * - view 1, a switch in the header beside the permission mode;
 * - view 2, a band under the header while it is connecting, on, or failed, and the D16 "moved"
 *   status notice in the action notice slot;
 * - view 3, the confirmation every switch-on opens;
 * - view 5, the quiet mark in a board card's foot line (`RemoteControlTileMark`);
 * - view 7, Send /remote-control on a terminal session, with its result in a toast.
 *
 * The daemon owns the state (`Session.remoteControl`, over the event stream). What is kept here
 * is only what the dashboard itself started: an enable or disable in flight, the refusal the
 * route answered with, the open dialog and the terminal toast.
 */

/** The link the band opens: only a claude.ai address, since the bridge checks nothing. */
const CLAUDE_LINK = /^https:\/\/claude\.ai\//;

/**
 * The D16 notice, dismissed per value of `movedAt`, so a later move shows it again. Remembered in
 * this browser so a reload does not show the same move twice; only the latest few are kept, and a
 * browser without storage still hides it for this page.
 */
const DISMISSED_MOVES_KEY = "mission-control.remote-control.dismissed-moves";
const DISMISSED_MOVES_KEPT = 20;
const dismissedMoves = new Set<string>(readDismissedMoves());

function readDismissedMoves(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(DISMISSED_MOVES_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((key): key is string => typeof key === "string") : [];
  } catch {
    return [];
  }
}

function dismissMove(key: string): void {
  dismissedMoves.add(key);
  try {
    localStorage.setItem(DISMISSED_MOVES_KEY, JSON.stringify([...dismissedMoves].slice(-DISMISSED_MOVES_KEPT)));
  } catch {
    // Storage is unavailable: the notice stays hidden until this page reloads.
  }
}

export const REMOTE_CONTROL_MOVED_NOTICE =
  "Remote Control moved to a new link. The old link no longer opens this session.";

export interface RemoteControlController {
  /** The switch is drawn: flag on, a live Agent SDK session whose harness offers it. */
  offered: boolean;
  /** Send /remote-control is drawn: flag on, a live terminal session whose harness has the command. */
  terminalCommand: string | null;
  state: RemoteControlState;
  /** The switch reads on: connecting or on, or an enable this dashboard has in flight. */
  checked: boolean;
  /** The route's own refusal, shown in the band when the session carries no error of its own. */
  requestError: string | null;
  /** Which change the route refused: a refused off leaves Remote Control on, and says so. */
  failedChange: "on" | "off" | null;
  busy: boolean;
  confirmOpen: boolean;
  toast: { text: string; ok: boolean } | null;
  toggle: () => void;
  confirm: () => void;
  cancel: () => void;
  retry: () => void;
  turnOff: () => void;
  sendTerminal: () => void;
  dismissToast: () => void;
}

/** Every Remote Control fact and action the console detail's header, band and dialog share. */
export function useRemoteControl(session: Session, live: boolean): RemoteControlController {
  const enabled = useFeatureFlag(REMOTE_CONTROL_FLAG_ID);
  // Copilot's session is never drawn on these surfaces, and the route refuses it (D27).
  const offered = enabled && live && offersSdkRemoteControl(session.agent, session.runtime);
  const terminalCommand = enabled && live ? remoteControlTerminalCommand(session.agent, session.runtime) : null;
  const state: RemoteControlState = session.remoteControl?.state ?? "off";
  const [pending, setPending] = useState<"on" | "off" | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [failedChange, setFailedChange] = useState<"on" | "off" | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [toast, setToast] = useState<{ text: string; ok: boolean } | null>(null);
  const sessionId = session.id;

  // Only the latest request for the session on screen settles anything: switching off while an
  // enable is still waiting on claude.ai must not be undone when that enable answers, and a reply
  // for the session this pane showed before must not land on the one it shows now.
  const seq = useRef(0);
  const terminalSeq = useRef(0);

  // A different session in the same detail pane starts clean, and drops every reply still due.
  useEffect(() => {
    seq.current += 1;
    terminalSeq.current += 1;
    setPending(null);
    setRequestError(null);
    setFailedChange(null);
    setConfirmOpen(false);
    setToast(null);
  }, [sessionId]);

  const send = useCallback((on: boolean) => {
    const mine = ++seq.current;
    setPending(on ? "on" : "off");
    setRequestError(null);
    setFailedChange(null);
    void api.setRemoteControl(sessionId, on).then((result) => {
      if (mine !== seq.current) return;
      setPending(null);
      if (!result.ok) {
        setRequestError(result.error ?? "Remote Control could not be changed.");
        setFailedChange(on ? "on" : "off");
      }
    });
  }, [sessionId]);

  const checked = pending === "on" || (pending !== "off" && (state === "connecting" || state === "on"));
  return {
    offered,
    terminalCommand,
    state,
    checked,
    requestError,
    failedChange,
    busy: pending !== null,
    confirmOpen,
    toast,
    toggle: () => {
      if (pending === "off") return;
      if (checked) send(false);
      else setConfirmOpen(true);
    },
    confirm: () => {
      setConfirmOpen(false);
      send(true);
    },
    cancel: () => setConfirmOpen(false),
    retry: () => send(true),
    turnOff: () => send(false),
    sendTerminal: () => {
      setToast(null);
      const mine = ++terminalSeq.current;
      void api.sendRemoteControlCommand(sessionId).then((result) => {
        if (mine !== terminalSeq.current) return;
        setToast(result.ok
          ? { text: result.message ?? "Sent.", ok: true }
          : { text: result.error ?? "The command could not be typed.", ok: false });
      });
    },
    dismissToast: () => setToast(null),
  };
}

/** View 1: the header switch. Its label shortens to "Remote" on the header ladder's rung 2. */
export function RemoteControlSwitch({ rc }: { rc: RemoteControlController }): React.JSX.Element | null {
  if (!rc.offered) return null;
  const failed = !rc.checked && (rc.state === "error" || (rc.requestError !== null && rc.failedChange !== "off"));
  const label = rc.checked
    ? "Turn Remote Control off. The claude.ai link stops opening this session."
    : "Turn on Remote Control: steer this session from claude.ai/code and the Claude app";
  return (
    <Tooltip label={label}>
      <button
        type="button"
        role="switch"
        aria-checked={rc.checked}
        aria-label="Remote Control"
        className={`rc-switch${rc.checked ? " on" : ""}${failed ? " is-error" : ""}`}
        aria-busy={rc.busy}
        onClick={rc.toggle}
      >
        <span className="rc-track" aria-hidden />
        <span>Remote</span>
        <span className="rc-switch-word"> Control</span>
      </button>
    </Tooltip>
  );
}

/** View 7: Send /remote-control, for a terminal session; only at its prompt. */
export function RemoteControlTerminalButton({ session, rc }: { session: Session; rc: RemoteControlController }): React.JSX.Element | null {
  if (!rc.terminalCommand) return null;
  const ready = terminalAtPrompt(session);
  return (
    <Tooltip label={ready ? `Type ${rc.terminalCommand} into this terminal; the link appears there` : REMOTE_CONTROL_TERMINAL_BUSY}>
      <button
        type="button"
        className="btn rc-send"
        aria-label={`Send ${rc.terminalCommand}`}
        disabled={!ready}
        onClick={rc.sendTerminal}
      >
        <span className="rc-glyph" aria-hidden />
        <span className="rc-send-word">Send</span>
        <span className="rc-send-cmd">{rc.terminalCommand}</span>
      </button>
    </Tooltip>
  );
}

function clock(iso: string | undefined): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  return at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** View 2: the band under the header while Remote Control is connecting, on, or failed. */
export function RemoteControlBand({ session, rc }: { session: Session; rc: RemoteControlController }): React.JSX.Element | null {
  const copy = useCopyFeedback({ resetOn: session.remoteControl?.url ?? null });
  if (!rc.offered) return null;
  const remote = session.remoteControl;
  // A refused off is not a failed start: Remote Control is still on, so its band stays and the
  // refusal is said above it, with a retry of the off.
  const offRefused = rc.failedChange === "off" && rc.requestError !== null && !rc.busy;
  const startError = rc.failedChange === "off" ? null : rc.requestError;
  const error = rc.state === "error" ? (remote?.error ?? startError) : startError;
  const status = remoteControlStatusBand(session, rc, error, copy);
  if (!offRefused) return status;
  return (
    <>
      <div className="rc-band error" role="alert">
        <span className="rc-lab"><span className="rc-dot error" aria-hidden />Remote Control could not be turned off</span>
        <span className="rc-msg">{rc.requestError}</span>
        <Tooltip label="Ask the CLI to turn it off again">
          <button type="button" className="btn" onClick={rc.turnOff}>Try again</button>
        </Tooltip>
      </div>
      {status}
    </>
  );
}

function remoteControlStatusBand(
  session: Session,
  rc: RemoteControlController,
  error: string | null | undefined,
  copy: ReturnType<typeof useCopyFeedback>,
): React.JSX.Element | null {
  const remote = session.remoteControl;
  if (error && !rc.busy) {
    return (
      <div className="rc-band error" role="alert">
        <span className="rc-lab"><span className="rc-dot error" aria-hidden />Remote Control could not start</span>
        <span className="rc-msg">{error}</span>
        <Tooltip label="Ask the CLI again">
          <button type="button" className="btn" onClick={rc.retry}>Try again</button>
        </Tooltip>
        {/* Not drawn on the picked mock-up: without it a failure the session keeps retrying on
            every relaunch could only be cleared by succeeding. */}
        {rc.state === "error" && (
          <Tooltip label="Stop trying; Remote Control stays off until you turn it on again">
            <button type="button" className="btn btn-ghost" onClick={rc.turnOff}>Turn off</button>
          </Tooltip>
        )}
      </div>
    );
  }
  if (rc.state === "on" && remote?.url && rc.checked) {
    const url = remote.url;
    const since = clock(remote.since);
    return (
      <div className="rc-band" role="status">
        <span className="rc-lab"><span className="rc-dot on" aria-hidden />Remote Control on</span>
        {since && <span className="rc-since">since {since}</span>}
        <Tooltip label={url}>
          <span className="rc-link">{url.replace(/^https:\/\//, "")}</span>
        </Tooltip>
        <Tooltip label="Open this session in claude.ai/code">
          <button
            type="button"
            className="btn"
            onClick={() => { if (CLAUDE_LINK.test(url)) void openExternal(url); }}
          >
            Open
          </button>
        </Tooltip>
        <Tooltip label={copy.error ?? "Copy the claude.ai link to this session"}>
          <button type="button" className="btn btn-ghost" onClick={() => void copy.copy(url)}>
            {copy.copied ? COPY_FEEDBACK_LABEL : "Copy link"}
          </button>
        </Tooltip>
      </div>
    );
  }
  if (rc.checked && rc.state !== "on") {
    return (
      <div className="rc-band connecting" role="status">
        <span className="rc-lab"><span className="rc-dot connecting" aria-hidden />Remote Control connecting…</span>
        <span className="rc-since">Waiting for claude.ai. This can take up to 60 seconds.</span>
      </div>
    );
  }
  return null;
}

/**
 * A status notice: it hides on a click on its surface (not a drag that selected its words) or on
 * Dismiss, and never on a timer. Shared by the D16 notice and the terminal toast.
 */
function StatusNotice({ className, ok, text, onDismiss }: {
  className: string;
  ok: boolean;
  text: string;
  onDismiss: () => void;
}): React.JSX.Element {
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/click-events-have-key-events -- Dismiss provides the keyboard path.
    <div
      className={`${className}${ok ? " is-ok" : ""}`}
      role="status"
      onClick={(event) => {
        if (isSurfaceClick(event.target as Element) && !isDragSelection(event.currentTarget.ownerDocument.getSelection())) {
          onDismiss();
        }
      }}
    >
      <span>{text}</span>
      <Tooltip label="Dismiss this notice">
        <button type="button" className="btn btn-ghost" onClick={onDismiss}>Dismiss</button>
      </Tooltip>
    </div>
  );
}

/** D16: the CLI refused to reattach the old remote session and started a new one. */
export function RemoteControlMovedNotice({ session, rc }: { session: Session; rc: RemoteControlController }): React.JSX.Element | null {
  const movedAt = session.remoteControl?.movedAt;
  const key = movedAt ? `${session.id}:${movedAt}` : null;
  const [, rerender] = useState(0);
  if (!rc.offered || !key || dismissedMoves.has(key) || rc.state !== "on") return null;
  return (
    <StatusNotice
      className="detail-action-notice action-flash"
      ok
      text={REMOTE_CONTROL_MOVED_NOTICE}
      onDismiss={() => {
        dismissMove(key);
        rerender((n) => n + 1);
      }}
    />
  );
}

/** View 7's result: a toast at the bottom right of the session. */
export function RemoteControlToast({ rc }: { rc: RemoteControlController }): React.JSX.Element | null {
  if (!rc.toast) return null;
  return <StatusNotice className="rc-toast" ok={rc.toast.ok} text={rc.toast.text} onDismiss={rc.dismissToast} />;
}

/**
 * Source plan 8.2: what a phone user can do in each permission mode. `dontAsk` and a mode not
 * yet observed match no row, so the dialog marks none rather than guessing.
 */
const MODE_ROWS: readonly { modes: readonly PermissionMode[]; tone: string; label: string; can: string }[] = [
  {
    modes: ["default", "acceptEdits", "plan"],
    tone: "default",
    label: "Manual, Accept edits or Plan mode",
    can: "Chat and steer. Tools that need approval are declined and relayed to the phone, where you can approve them.",
  },
  { modes: ["auto"], tone: "accept", label: "Auto", can: "Everything Auto mode allows without asking." },
  {
    modes: ["bypassPermissions"],
    tone: "bypass",
    label: "Bypass permissions (full access)",
    can: "Run any tool, including shell commands, with no approval.",
  },
];

/** What a phone user can do in `mode` (source plan 8.2), or null for a mode no row covers. */
export function remoteControlModeAllows(mode: PermissionMode | null): string | null {
  return mode ? MODE_ROWS.find((row) => row.modes.includes(mode))?.can ?? null : null;
}

/** View 3: the confirmation every switch-on opens. */
export function RemoteControlConfirm({ session, onConfirm, onClose }: {
  session: Session;
  onConfirm: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const title = `Turn on Remote Control for ${remoteControlNameForSession(session)}?`;
  const mode = permissionModeDisplay(session.permissionMode);
  return (
    <Overlay
      id={OVERLAY_IDS.remoteControlConfirm}
      onClose={onClose}
      className="modal rc-confirm"
      role="dialog"
      ariaLabel={title}
      ariaModal
    >
      <header className="modal-head">
        <h2 tabIndex={-1} autoFocus>{title}</h2>
        <Tooltip label="Leave Remote Control off (Escape)">
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>✕</button>
        </Tooltip>
      </header>
      <div className="modal-body">
        <p>Anyone signed in to your claude.ai account, on any device, can open this session and steer it.</p>
        <p>
          {mode
            ? <>This session runs in <span className={`mode mode-${mode.tone}`}>{mode.label}</span>. What a phone user can do depends on the mode:</>
            : <>This session&apos;s permission mode has not been observed yet. What a phone user can do depends on the mode:</>}
        </p>
        <table className="rc-modes">
          <thead>
            <tr><th scope="col">Permission mode</th><th scope="col">What a phone user can do</th></tr>
          </thead>
          <tbody>
            {MODE_ROWS.map((row) => {
              const current = session.permissionMode !== null && row.modes.includes(session.permissionMode);
              return (
                <tr key={row.label} className={current ? "is-current" : undefined}>
                  <td>
                    <span className={`mode mode-${row.tone}`}>{row.label}</span>
                    {current && <span className="rc-now">this session</span>}
                  </td>
                  <td>{row.can}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="field-hint">It stays on across restarts until the task ends or you turn it off.</p>
      </div>
      <footer className="modal-foot">
        <span className="actions-spacer" />
        <Tooltip label="Leave Remote Control off">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
        </Tooltip>
        <Tooltip label="Turn Remote Control on and show the claude.ai link">
          <button type="button" className="btn btn-primary" onClick={onConfirm}>Turn on Remote Control</button>
        </Tooltip>
      </footer>
    </Overlay>
  );
}

/** View 5: the quiet mark in a board card's foot line. Draws nothing while Remote Control is off. */
export function RemoteControlTileMark({ session }: { session: Session }): React.JSX.Element | null {
  const enabled = useFeatureFlag(REMOTE_CONTROL_FLAG_ID);
  const state = session.remoteControl?.state ?? "off";
  if (!enabled || state === "off") return null;
  const [word, title] = state === "on"
    ? ["Remote", "Remote Control is on: this session can be steered from claude.ai/code and the Claude app"]
    : state === "connecting"
      ? ["Remote…", "Remote Control is connecting"]
      : ["Remote failed", "Remote Control could not start; open the session for the reason"];
  return (
    <Tooltip label={title}>
      <span className={`rc-mark${state === "on" ? "" : ` ${state}`}`}>
        <span className="rc-glyph" aria-hidden />
        {word}
      </span>
    </Tooltip>
  );
}
