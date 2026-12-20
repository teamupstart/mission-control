import type { TerminalInventory } from "./inventory.ts";
import { binUnsupportedReason } from "./bin.ts";
import { defaultExec, type TerminalExec } from "./exec.ts";
import {
  asTerminal,
  CORE_STOPPED,
  createDesktopClient,
  WINDOW_CLOSED,
  type AppSpace,
  type CoreStatus,
  type CoreTerminal,
  type DesktopClient,
  type DesktopClientDeps,
  type DesktopResult,
} from "./herdr-desktop-client.ts";
import { PLAIN_NAMES } from "./names.ts";
import { terminalPreviewOff } from "./previews.ts";
import { userProcessRunning } from "./server-process.ts";
import type { BinSpec, Key, Multiplexer, MuxPane, MuxTarget, TerminalResult } from "./types.ts";

// A pane id is `<address>@<root pid>`: a fresh core reuses `t1`, and a restored terminal keeps
// its address and space label with a new shell, so every action re-checks both halves.

export const HERDR_DESKTOP_UNSUPPORTED_REASON = "Herdr Desktop integration is supported on macOS only";
export const HERDR_DESKTOP_PREVIEW_OFF = "Herdr Desktop is a preview. Turn it on under Settings > Feature flags.";
export const SPACE_LABEL = "herdr.space";
export const TAB_LABEL = "herdr.tab";

/** Platform first, then the preview: a host that cannot run it is told so whatever the flag says. */
function desktopUnsupported(platform: NodeJS.Platform): string | null {
  if (platform !== "darwin") return HERDR_DESKTOP_UNSUPPORTED_REASON;
  return terminalPreviewOff("herdr-app") ? HERDR_DESKTOP_PREVIEW_OFF : null;
}

export const HERDR_DESKTOP_BIN: BinSpec = { id: "herdr-app", unsupportedReason: desktopUnsupported };
export const HERDR_CORE_BIN: BinSpec = { id: "herdr-core", unsupportedReason: desktopUnsupported };

const KEY_NAMES: Record<Key, string> = {
  enter: "enter",
  escape: "esc",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  tab: "tab",
  "shift-up": "shift+up",
  "shift-down": "shift+down",
  "shift-tab": "shift+tab",
};

/** The punctuation herdr-core accepts as a key name and types as itself. */
const TYPED_PUNCTUATION = new Set(["'", ",", "-", ".", "/", ";", "=", "[", "\\", "]", "`"]);

/** `terminal.send` always submits, so text is typed as key presses and refused when a key name depends on keyboard layout. */
export function typedKeys(text: string): { keys: string[] } | { refused: string } {
  const keys: string[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (/^[a-z0-9]$/.test(ch) || TYPED_PUNCTUATION.has(ch)) keys.push(ch);
    else if (/^[A-Z]$/.test(ch)) keys.push(`shift+${ch.toLowerCase()}`);
    else if (ch === " ") keys.push("space");
    else if (ch === "\t") keys.push("tab");
    else if (ch === "\n") keys.push("enter");
    else if (ch === "\r") {
      if (text[i + 1] !== "\n") keys.push("enter");
    } else {
      return {
        refused: `Herdr Desktop cannot type ${JSON.stringify(ch)} without submitting it; it types only ASCII letters, digits, spaces and ' , - . / ; = [ ] \\ \``,
      };
    }
  }
  return { keys };
}

/** The pane id for a terminal, or null when the core gives no root pid to pin it to. */
export function desktopPaneId(terminal: CoreTerminal): string | null {
  return terminal.pid && terminal.pid > 0 ? `${terminal.address}@${terminal.pid}` : null;
}

function paneParts(paneId: string): { address: string; pid: number } | null {
  const match = /^(.+)@([1-9][0-9]*)$/.exec(paneId);
  return match ? { address: match[1]!, pid: Number(match[2]) } : null;
}

function unsupported(): TerminalResult | null {
  const error = binUnsupportedReason(HERDR_DESKTOP_BIN);
  return error ? { ok: false, error, outcomeUnknown: false } : null;
}

interface Placement {
  spaceId: string;
  spaceName: string | null;
  tabIndex: number;
  tabName: string | null;
}

function placements(spaces: readonly AppSpace[]): Map<string, Placement> {
  const out = new Map<string, Placement>();
  for (const space of spaces) {
    space.tabs.forEach((tab, index) => {
      for (const terminal of tab.terminals) {
        out.set(terminal.terminal, {
          spaceId: space.id,
          spaceName: space.name,
          tabIndex: index + 1,
          tabName: tab.name,
        });
      }
    });
  }
  return out;
}

function whereParts(terminal: CoreTerminal): { space: string | null; tab: string | null } {
  const where = terminal.labels.where;
  if (!where) return { space: null, tab: null };
  const cut = where.lastIndexOf(" / ");
  return cut < 0 ? { space: where, tab: null } : { space: where.slice(0, cut), tab: where.slice(cut + 3) };
}

const LAUNCH_START_TIMEOUT_MS = 15_000;
const LAUNCH_POLL_MS = 150;

export function herdrDesktopMultiplexer(
  exec: TerminalExec = defaultExec,
  clientDeps: Partial<DesktopClientDeps> = {},
): Multiplexer {
  const client: DesktopClient = createDesktopClient(exec, HERDR_CORE_BIN, HERDR_DESKTOP_BIN, clientDeps);
  const sleep = clientDeps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const now = clientDeps.now ?? Date.now;

  /** The recorded pane's core address once it is confirmed, or the refusal (nothing was written). */
  const stillOurs = async (target: MuxTarget): Promise<{ address: string } | { refused: TerminalResult }> => {
    const host = unsupported();
    if (host) return { refused: host };
    const parts = paneParts(target.paneId);
    if (!parts) {
      return { refused: { ok: false, outcomeUnknown: false, error: `Herdr Desktop pane ${target.paneId} carries no process to confirm it by; refresh and try again` } };
    }
    const got = await client.get(parts.address);
    if (!got.ok) return { refused: asTerminal(got) };
    const terminal = got.value;
    if (!terminal) {
      return { refused: { ok: false, outcomeUnknown: false, error: `Herdr Desktop terminal ${parts.address} no longer exists` } };
    }
    if (terminal.labels[SPACE_LABEL] !== target.session || terminal.pid !== parts.pid) {
      return {
        refused: {
          ok: false,
          outcomeUnknown: false,
          error: `Herdr Desktop terminal ${parts.address} is no longer the pane Mission Control recorded; refresh and try again`,
        },
      };
    }
    if (terminal.state !== "live") {
      return { refused: { ok: false, outcomeUnknown: false, error: `Herdr Desktop terminal ${parts.address} has finished` } };
    }
    return { address: parts.address };
  };

  // Herdr Desktop drops to the login shell when the launched program exits, so a foreground
  // pid differing from the terminal's root pid means it started.
  const launchStarted = async (address: string): Promise<boolean | null> => {
    const deadline = now() + LAUNCH_START_TIMEOUT_MS;
    let last: boolean | null = null;
    for (;;) {
      const got = await client.get(address);
      if (got.ok) {
        const terminal = got.value;
        if (!terminal || terminal.state !== "live") return false;
        const root = terminal.pid ?? null;
        const foreground = terminal.foreground?.pid ?? null;
        last = root === null || foreground === null ? null : foreground !== root;
      } else {
        last = null;
      }
      if (last === true) return true;
      if (now() >= deadline) return last;
      await sleep(LAUNCH_POLL_MS);
    }
  };

  return {
    id: "herdr-app",
    label: "Herdr Desktop",
    glyph: "▣",
    bin: HERDR_DESKTOP_BIN,
    optIn: true,

    list: async (): Promise<TerminalInventory<MuxPane>> => {
      if (unsupported()) return null;
      const listed = await client.list();
      // A stopped core or an unreadable answer cannot establish that a recorded space is gone.
      if (!listed.ok) return null;
      const shown = await client.spaces();
      const where = shown.ok ? placements(shown.value) : new Map<string, Placement>();
      const out: MuxPane[] = [];
      const seen = new Set<string>();
      for (const terminal of listed.value) {
        const space = terminal.labels[SPACE_LABEL];
        // Unlabelled terminals are hc workers the window does not show, so they have no pane
        // to focus and are not this backend's to list.
        if (!space || terminal.state !== "live") continue;
        const paneId = desktopPaneId(terminal);
        // Without a root pid the pane cannot be told apart from a restored one, so it is not offered.
        if (!paneId) continue;
        if (seen.has(terminal.address)) return null;
        seen.add(terminal.address);
        const placed = where.get(terminal.address);
        // A window that places this terminal in another space than its label says is not a
        // name source; the label is the identity every action checks.
        const agreed = placed && placed.spaceId === space ? placed : null;
        const fallback = whereParts(terminal);
        out.push({
          session: space,
          sessionName: agreed?.spaceName ?? fallback.space ?? space,
          windowIndex: agreed?.tabIndex ?? 0,
          windowName: agreed?.tabName ?? fallback.tab ?? terminal.labels[TAB_LABEL] ?? "",
          paneId,
          panePid: terminal.pid ?? null,
          // herdr-core reports no pane tty, so discovery joins on the root pid.
          tty: null,
          cwd: terminal.foreground?.cwd ?? terminal.cwd ?? null,
        });
      }
      return out;
    },

    clients: null,

    write: {
      text: async (target, text) => {
        const typed = typedKeys(text);
        if ("refused" in typed) return { ok: false, outcomeUnknown: false, error: typed.refused };
        if (typed.keys.length === 0) return { ok: true, outcomeUnknown: false };
        const ours = await stillOurs(target);
        return "refused" in ours ? ours.refused : client.keys(ours.address, typed.keys);
      },
      keys: async (target, keys) => {
        const ours = await stillOurs(target);
        return "refused" in ours ? ours.refused : client.keys(ours.address, keys.map((key) => KEY_NAMES[key]));
      },
      // `terminal.send` always presses Enter after the paste, so the paste reports submitted.
      paste: async (target, text, beforePaste) => {
        const ours = await stillOurs(target);
        if ("refused" in ours) return { ...ours.refused, submitted: false };
        const sent = await client.send(ours.address, text, beforePaste);
        return { ...sent, submitted: sent.ok };
      },
    },

    capture: async (target) => {
      const ours = await stillOurs(target);
      if ("refused" in ours) return null;
      const read = await client.read(ours.address);
      return read.ok ? read.value : null;
    },

    // herdr-core owns the pty and Herdr Desktop has no copy mode that could swallow input.
    paneMode: null,

    // Selecting needs an open window. With none, there is nothing to select yet, and `raise`
    // opens the window and focuses the pane in one step.
    select: async (target) => {
      const ours = await stillOurs(target);
      if ("refused" in ours) return ours.refused;
      const focused = await client.focusTerminal(ours.address);
      if (!focused.ok && (await windowClosed())) return { ok: true, outcomeUnknown: false };
      return focused;
    },

    raise: async (target) => {
      const ours = await stillOurs(target);
      if ("refused" in ours) return ours.refused;
      const raised = await client.raiseWindow();
      if (!raised.ok) return raised;
      return client.focusTerminal(ours.address);
    },

    sessions: {
      alive: null,
      async serverStopped() {
        if (unsupported()) return null;
        const status: DesktopResult<CoreStatus> = await client.hello();
        if (status.ok) return false;
        if (status.code !== CORE_STOPPED) return null;
        // `hc` and `herdr-core` are the same binary, and ps names whichever path started it.
        for (const name of ["herdr-core", "hc"]) {
          const running = await userProcessRunning(exec, name);
          if (running !== false) return running === null ? null : false;
        }
        return true;
      },
      closeIfOnlyPane: null,
      async spawnDetached(spec) {
        const host = unsupported();
        if (host) return host;
        const created = await client.newSpace({
          name: spec.name,
          folder: spec.cwd,
          argv: spec.argv,
          focus: spec.select,
          ...(spec.beforeSpawn ? { beforeWrite: spec.beforeSpawn } : {}),
        });
        if (!created.ok) {
          if (created.code === WINDOW_CLOSED) {
            return {
              ok: false,
              outcomeUnknown: false,
              error: "Herdr Desktop is not open. Open it from Settings > Setup, then try again.",
            };
          }
          return asTerminal(created);
        }
        const { space, terminal: address } = created.value;
        const rollback = async (error: string): Promise<TerminalResult> => {
          const closed = await client.closeSpace(space);
          return closed.ok
            ? { ok: false, outcomeUnknown: false, error }
            : { ok: false, outcomeUnknown: true, error: `${error}; closing the space failed: ${closed.error ?? "no answer"}` };
        };

        // The window may be showing a different core than the one this daemon reads. Its
        // terminals would then be invisible to discovery and unaddressable here.
        const ours = await client.get(address);
        if (!ours.ok) {
          return { ok: false, outcomeUnknown: true, error: `Herdr Desktop created space ${space}, but herdr-core could not confirm it: ${ours.error}` };
        }
        if (!ours.value || ours.value.labels[SPACE_LABEL] !== space) {
          return rollback("Herdr Desktop is showing a different herdr-core session than Mission Control reads (check HC_SESSION)");
        }

        const started = await launchStarted(address);
        if (started === false) return rollback("Herdr Desktop opened the space but the program did not start");
        if (started === null) {
          // Closing a space that may hold a live agent is the worse mistake.
          return { ok: false, outcomeUnknown: true, error: "Herdr Desktop opened the space and could not say whether the program started" };
        }

        if (spec.sidePane) {
          // Convenience only: a failed split never fails a launched space.
          await client.splitRight(address);
        }
        return { ok: true, outcomeUnknown: false, session: space };
      },
      attachArgv: null,
      rename: async (from, to) => unsupported() ?? client.renameSpace(from, to),
      kill: async (space) => {
        const host = unsupported();
        if (host) return host;
        const closed = await client.closeSpace(space);
        if (!closed.ok && (await windowClosed())) {
          return { ok: false, outcomeUnknown: false, error: "Herdr Desktop is not open, so its space cannot be closed. Open it and try again." };
        }
        return closed;
      },
      names: PLAIN_NAMES,
    },
  };

  async function windowClosed(): Promise<boolean> {
    const shown = await client.spaces();
    return !shown.ok && shown.code === WINDOW_CLOSED;
  }
}

export interface HerdrDesktopProbe {
  core: { state: "ready"; version: string } | { state: "stopped" } | { state: "failed"; error: string };
  window: "open" | "closed" | { failed: string };
}

export async function herdrDesktopProbe(
  exec: TerminalExec = defaultExec,
  clientDeps: Partial<DesktopClientDeps> = {},
): Promise<HerdrDesktopProbe> {
  const client = createDesktopClient(exec, HERDR_CORE_BIN, HERDR_DESKTOP_BIN, clientDeps);
  const [status, shown] = await Promise.all([client.hello(), client.spaces()]);
  const core: HerdrDesktopProbe["core"] = status.ok
    ? { state: "ready", version: status.value.version }
    : status.code === CORE_STOPPED ? { state: "stopped" } : { state: "failed", error: status.error };
  const window: HerdrDesktopProbe["window"] = shown.ok
    ? "open"
    : shown.code === WINDOW_CLOSED ? "closed" : { failed: shown.error };
  return { core, window };
}

/**
 * Open Herdr Desktop (or bring it forward), the same way Focus does, and report success only
 * once the core this daemon reads answers too. A window showing another core is not a repair.
 */
export async function herdrDesktopOpen(
  exec: TerminalExec = defaultExec,
  clientDeps: Partial<DesktopClientDeps> = {},
): Promise<TerminalResult> {
  const host = unsupported();
  if (host) return host;
  const client = createDesktopClient(exec, HERDR_CORE_BIN, HERDR_DESKTOP_BIN, clientDeps);
  const raised = await client.raiseWindow();
  if (!raised.ok) return raised;
  const status = await client.hello();
  if (status.ok) return { ok: true, outcomeUnknown: false };
  return {
    ok: false,
    outcomeUnknown: false,
    error: status.code === CORE_STOPPED
      ? `Herdr Desktop is open, but no herdr-core answers at ${client.socketPath()}. Check that the app and Mission Control use the same HC_SESSION.`
      : status.error,
  };
}
