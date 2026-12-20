/**
 * Remote Control: reaching a running session from claude.ai/code and the Claude phone app.
 *
 * Browser-safe facts the daemon, the driver and the dashboard share. The capability that says
 * which harness and runtime can do it lives in `harness-capabilities.ts` (`remoteControl`); the
 * preview flag is `REMOTE_CONTROL_FLAG_ID`. See `docs/sessions.md#remote-control`.
 */
import { activePaneDialog, agentActive } from "./session.ts";
import type { Session } from "./types.ts";

/** Where Remote Control stands for one Agent SDK session, as the dashboard draws it. */
export type RemoteControlState = "off" | "connecting" | "on" | "error";

/**
 * `Session.remoteControl`: the wire shape. The bridge session id stays on the server.
 *
 * `url` is private to the operator's dashboard. It is never logged, never written to telemetry,
 * reports or evidence, and never handed to an agent (`redactRemoteControl`).
 */
export interface SessionRemoteControl {
  state: RemoteControlState;
  /** The claude.ai link, while `on`. */
  url?: string;
  /** ISO time it came on, while `on`. */
  since?: string;
  /** The CLI's own message, verbatim, while `error`. */
  error?: string;
  /**
   * ISO time the CLI refused to reattach the previous remote session and a new one was started
   * (D16). The dashboard shows one status notice per value; it is cleared by the next disable.
   */
  movedAt?: string;
}

/**
 * Whether Remote Control is on for a session right now: connected, with a link. Connecting and
 * error are not on; nothing the phone could do reaches the session then.
 */
export function remoteControlOn(session: { remoteControl?: SessionRemoteControl }): boolean {
  return session.remoteControl?.state === "on";
}

/** How long one enable may take before the session reports an error. */
export const REMOTE_CONTROL_TIMEOUT_MS = 60_000;

export const REMOTE_CONTROL_TIMEOUT_MESSAGE = "Remote Control did not answer in 60 seconds.";

/** The refusal for a driver whose installed Claude Agent SDK has no `enableRemoteControl`. */
export const REMOTE_CONTROL_SDK_MISSING = "This Claude Agent SDK has no Remote Control.";

/** The longest session name sent to the CLI, which shows it in claude.ai/code and the phone app. */
export const REMOTE_CONTROL_NAME_MAX = 80;

/**
 * The name the remote session carries (D19): `<call sign> · <task title>`, either half alone when
 * the other is missing, and the session's own name for a session with neither. Shortened with an
 * ellipsis to `REMOTE_CONTROL_NAME_MAX`.
 */
export function remoteControlSessionName(input: {
  callSign?: string | null;
  taskTitle?: string | null;
  sessionName: string;
}): string {
  const parts = [input.callSign?.trim(), input.taskTitle?.trim()].filter((part): part is string => !!part);
  const name = parts.length > 0 ? parts.join(" · ") : input.sessionName.trim() || "Mission Control session";
  return name.length <= REMOTE_CONTROL_NAME_MAX ? name : `${name.slice(0, REMOTE_CONTROL_NAME_MAX - 1).trimEnd()}…`;
}

/**
 * The same value without its link, for every reader that is not the operator's dashboard: an
 * agent's `read_sessions`, a report, a log line.
 */
export function redactRemoteControl(value: SessionRemoteControl | undefined): SessionRemoteControl | undefined {
  if (!value || value.url === undefined) return value;
  const { url: _url, ...rest } = value;
  return rest;
}

/** `remoteControlSessionName` for a session card: its task's call sign and full title, else its name. */
export function remoteControlNameForSession(session: {
  name: string;
  task?: { callSign?: string | null; title: string; fullTitle?: string } | null;
}): string {
  return remoteControlSessionName({
    callSign: session.task?.callSign ?? null,
    taskTitle: session.task ? session.task.fullTitle || session.task.title : null,
    sessionName: session.name,
  });
}

/**
 * A resident run's remote session name (D19): `<resident name> · <profile>`. The resident name is
 * the one it is addressed by (its reference name) and the profile is the profile's own name; when
 * the two are the same, or there is no reference name, the profile's name stands alone.
 */
export function residentRemoteControlSessionName(input: { referenceName?: string | null; profileName: string }): string {
  const reference = input.referenceName?.trim() || null;
  const profile = input.profileName.trim();
  return remoteControlSessionName({
    callSign: reference && reference.toLowerCase() !== profile.toLowerCase() ? reference : null,
    taskTitle: profile || null,
    sessionName: profile,
  });
}

/** What Send /remote-control answers once the command was typed (D20). */
export const REMOTE_CONTROL_TERMINAL_SENT = "Sent: check the terminal for the link.";

/** Why Send /remote-control is unavailable while the terminal is not at its prompt (D20). */
export const REMOTE_CONTROL_TERMINAL_BUSY = "Available when the terminal is at its prompt";

/**
 * Whether a terminal session is at its prompt right now: idle, and no menu or question on screen.
 * Idle only: a session awaiting input or review may be showing a question the pane scan did not
 * see, and the typed command and its Enter would answer it. The dashboard's Send /remote-control
 * button and the route that types it share this rule.
 */
export function terminalAtPrompt(session: Session): boolean {
  return session.state === "idle" && !agentActive(session) && !activePaneDialog(session);
}

/** The platform word Claude Code's `clientPlatform` names, as a person reads it. */
const CLIENT_PLATFORM_WORDS: Record<string, string> = { android: "Android", ios: "iOS", web: "Web" };

/** `clientPlatform` as a person reads it ("Android", "iOS", "Web"), or null when it is unknown. */
export function clientPlatformWord(platform: string | null | undefined): string | null {
  const value = platform?.trim();
  if (!value) return null;
  const key = value.toLowerCase();
  // Own keys only: "__proto__" or "constructor" must reach the capitalized fallback.
  return Object.hasOwn(CLIENT_PLATFORM_WORDS, key)
    ? CLIENT_PLATFORM_WORDS[key]!
    : `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

/**
 * The tag on a turn the operator typed through Remote Control (picked mock-up view 6): "via Remote
 * Control (Android)", or "via Remote Control" when the row named no platform.
 */
export function remoteTurnTag(platform: string | null | undefined): string {
  const word = clientPlatformWord(platform);
  return word ? `via Remote Control (${word})` : "via Remote Control";
}
