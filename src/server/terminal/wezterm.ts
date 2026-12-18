import type { TerminalInventory } from "./inventory.ts";
import { normTty } from "../discovery/tty.ts";
import { WEZTERM_BIN } from "./bin.ts";
import { withWeztermSocket, type WeztermSocket } from "./wezterm-socket.ts";
import { defaultExec, heldInComposer, toResult, type TerminalExec } from "./exec.ts";
import { PLAIN_NAMES } from "./names.ts";
import type {
  EmulatorPane,
  EmulatorTarget,
  Key,
  SpawnResult,
  TabSpec,
  TerminalEmulator,
} from "./types.ts";

/**
 * WezTerm behind the `TerminalEmulator` interface.
 *
 * WezTerm is the capable end of the emulator axis - it lists, captures, writes, raises and
 * spawns - which makes it the wrong thing to design the interface around on its own. Read
 * this beside the null-heavy shape the interface admits (see `TerminalEmulator`); if a
 * Ghostty adapter, which can do none of the above but launch and raise, needs a field
 * added, this file was allowed to dictate the boundary.
 *
 * Enumeration moved in first, then pane I/O, and the lifecycle item brought the last three -
 * focus, spawn and retitle - in from `discovery/wezterm.ts`, which is now gone. Everything
 * this backend does goes through the socket boundary, which carries the operational facts that
 * took a while to learn: `--no-auto-start`, which turns a 2.5s block into a fast failure when
 * no GUI is running, and the inherited `WEZTERM_UNIX_SOCKET` that goes stale when a GUI
 * restarts (now the executable catalog's wezterm `dropEnv`).
 *
 * Routing the pane I/O through them was a DELIBERATE behavior change rather than a move -
 * the commit that did it should be read as one. The inline call sites it replaced (in
 * `actions.ts` and `discovery/pane-capture.ts`) used neither `--no-auto-start` nor a scrubbed
 * environment, so they inherited `WEZTERM_UNIX_SOCKET` and could auto-start a mux, while the
 * pane ids they were given came from `list` below, which drops it. A write could therefore
 * address a different mux than the one its id came from. The lifecycle commit closed the same
 * gap for focus and retitle, which had the identical split.
 */

/**
 * WezTerm takes raw escape SEQUENCES, not key names: `send-text` writes bytes to the pane's
 * pty and nothing interprets them for us. CSI Z is the standard back-tab (Shift+Tab); the
 * arrows are the ordinary CSI codes and Enter is a carriage return.
 *
 * The contrast with tmux's `KEY_NAMES` is the whole reason `Key` exists. A caller that
 * knew either convention would be writing a vendor into itself.
 */
const KEY_SEQS: Record<Key, string> = {
  enter: "\r",
  // The escape byte itself, not a sequence introduced by one. Measured through
  // `send-text --no-paste`, which writes bytes straight to the pty: one 0x1B arrives.
  escape: "\x1b",
  up: "\x1b[A",
  down: "\x1b[B",
  left: "\x1b[D",
  right: "\x1b[C",
  tab: "\t",
  "shift-up": "\x1b[1;2A",
  "shift-down": "\x1b[1;2B",
  "shift-tab": "\x1b[Z",
};

/** Capturing a pane is on the poll path - keep it well under the tick interval. */
const CAPTURE_TIMEOUT_MS = 1000;

/** Field names in wezterm's `cli list --format json` are snake_case; this is the subset we use. */
interface RawPane {
  window_id: number;
  tab_id: number;
  pane_id: number;
  tab_title?: string;
  window_title?: string;
  cwd?: string;
  tty_name?: string;
  is_active?: boolean;
}

/** Convert wezterm's `file://host/path` cwd URL to a plain filesystem path. */
export function weztermCwdToPath(cwd: string): string | null {
  if (!cwd) return null;
  try {
    const u = new URL(cwd);
    if (u.protocol === "file:") return decodeURIComponent(u.pathname);
  } catch {
    /* fall through */
  }
  return cwd || null;
}

/**
 * Parse `cli list --format json` into normalized panes: numeric ids to strings, and the
 * `file://` URL wezterm reports as a cwd to a plain path.
 *
 * Both conversions used to be scattered - `String(session.wezterm.paneId)` at every write
 * site, `weztermCwdToPath` at the one place that read a cwd. Doing them at the boundary is
 * what lets a caller hold a pane id without knowing whose it is.
 *
 * Malformed output is unknown inventory. A valid empty JSON array establishes absence.
 */
export function parsePanes(stdout: string): TerminalInventory<EmulatorPane> {
  if (!stdout.trim()) return null;
  let raw: RawPane[];
  try {
    raw = JSON.parse(stdout) as RawPane[];
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  if (raw.some((p) => !p || !Number.isSafeInteger(p.pane_id) || !Number.isSafeInteger(p.tab_id) || !Number.isSafeInteger(p.window_id))) return null;
  return raw.map((p) => ({
    paneId: String(p.pane_id),
    tabId: String(p.tab_id),
    windowId: String(p.window_id),
    tabTitle: (p.tab_title ?? "").trim(),
    windowTitle: (p.window_title ?? "").trim(),
    isActive: Boolean(p.is_active),
    tty: normTty(p.tty_name),
    cwd: weztermCwdToPath(p.cwd ?? ""),
  }));
}

export function weztermEmulator(exec: TerminalExec = defaultExec): TerminalEmulator {
  const unavailable = () => ({
    ok: false, outcomeUnknown: false,
    error: "WezTerm pane identity is stale or unavailable; wait for fresh discovery",
  });
  const targetOperation = <T>(target: EmulatorTarget, operation: (socket: WeztermSocket) => Promise<T>) =>
    target.incarnation ? withWeztermSocket(exec, target.incarnation, operation) : Promise.resolve(null);
  const cmd = async (target: EmulatorTarget, args: string[], fail: string, opts: Parameters<WeztermSocket["exec"]>[1] = {}) =>
    await targetOperation(target, async (socket) => toResult(await socket.exec(args, opts), fail)) ?? unavailable();

  /** Enumerate through the pinned endpoint; a failed observation is unknown inventory. */
  const list = (): Promise<TerminalInventory<EmulatorPane>> => withWeztermSocket(exec, undefined, async (socket) => {
    const res = await socket.exec(["list", "--format", "json"]);
    return res.code === 0 ? parsePanes(res.stdout)?.map((pane) => ({ ...pane, incarnation: socket.incarnation })) ?? null : null;
  });

  /**
   * Write `text` to a pane, literally or as a bracketed paste.
   *
   * The payload goes on stdin, never in argv. `wezterm cli send-text` documents that an
   * omitted positional argument is read from stdin, and a real pane verified that the
   * stdin and argv forms deliver the same bytes for UTF-8, escapes, tabs, CR, LF, and a
   * leading dash.
   *
   * Dropping the payload also retires the `--` terminator, and that is a strengthening
   * rather than a loss. The terminator was there because wezterm's clap parser reads a body
   * starting with a dash ("-v is what broke it") as an option bundle; text that is not an
   * argument cannot be parsed as one, so the hazard is gone by construction instead of by
   * remembering a flag.
   */
  const sendText = (target: EmulatorTarget, text: string, literal: boolean, fail: string, beforePaste?: () => void) =>
    cmd(
      target,
      // Omitting `--no-paste` is what makes wezterm send the text as a bracketed paste, so
      // the flag is the difference between typing and pasting rather than a formality.
      ["send-text", "--pane-id", target.paneId, ...(literal ? ["--no-paste"] : [])],
      fail,
      { input: text, ...(beforePaste ? { beforeSpawn: beforePaste } : {}) },
    );

  /**
   * Set a tab's explicit title - the value `cli list` reports back as `tab_title` and
   * discovery reads as the card name.
   *
   * `--` ends flag parsing so a title like "-wip" is read as the title rather than as a flag
   * bundle. Shared by `retitle` and by `spawn`, which stamps the new tab on the way out.
   */
  const titleArgs = (paneId: string, title: string) => ["set-tab-title", "--pane-id", paneId, "--", title];

  return {
    id: "wezterm",
    label: "WezTerm",
    macBundleId: "com.github.wez.wezterm",
    // A filled window - the emulator axis.
    glyph: "▣",
    bin: WEZTERM_BIN,

    list,

    // Null because `cli list --format json` reports `tty_name` on every pane, so the strong
    // correlation key is always available and a process-ancestry fallback would only be a
    // second, weaker way to reach an answer we already have. Not "wezterm has no GUI
    // process" - `wezterm-gui` is right there in the process table.
    hostProcess: null,

    write: {
      text: (t, text) => sendText(t, text, true, "wezterm send-text failed"),
      keys: (t, keys) =>
        sendText(t, keys.map((k) => KEY_SEQS[k]).join(""), true, "wezterm send-text failed"),
      // `--no-paste` omitted, so wezterm brackets the payload itself and the composer keeps
      // it - no Enter rides along, which is what `heldInComposer` states.
      paste: async (t, text, beforePaste) =>
        heldInComposer(await sendText(t, text, false, "wezterm send-text failed", beforePaste)),
    },

    capture: async (t) => {
      const r = await targetOperation(t, (socket) => socket.exec(["get-text", "--pane-id", t.paneId], { timeoutMs: CAPTURE_TIMEOUT_MS }));
      return r?.code === 0 ? r.stdout : null;
    },

    focus: {
      granularity: "pane",
      // The tab decides which pane the window shows; the pane decides which of that tab's
      // splits has the cursor. Both, in that order - raising the tab alone lands the human
      // on whichever split they left focused, which for a dispatched session is the shell.
      raise: async (t) => await targetOperation(t, async (socket) => {
        const tab = toResult(await socket.exec(["activate-tab", "--tab-id", t.tabId]), "wezterm activate-tab failed");
        if (!tab.ok) return tab;
        return toResult(await socket.exec(["activate-pane", "--pane-id", t.paneId]), "wezterm activate failed");
      }) ?? unavailable(),
    },

    restoreTarget: null,

    spawn: {
      async tab(spec: TabSpec): Promise<SpawnResult> {
        return await withWeztermSocket(exec, undefined, async (socket): Promise<SpawnResult> => {
          const result = await socket.exec([
            "spawn",
            ...(spec.cwd ? ["--cwd", spec.cwd] : []),
            "--",
            ...spec.argv,
          ], spec.beforeSpawn ? { beforeSpawn: spec.beforeSpawn } : undefined);
          // The spawn's own outcome, never a guess. A `wezterm cli spawn` that was killed
          // rather than answering may have died AFTER the compositor opened the tab, and
          // reporting that as a clean failure is how the focus fallback opens a second one.
          if (result.code !== 0) {
            return { ...toResult(result, "wezterm could not open a tab"), target: null };
          }
          const paneId = Number(result.stdout.trim());
          // Exit 0 with an unreadable id is the `SpawnResult` split doing its job: a tab
          // opened, and nothing may be typed into it - including, note, the title, which is
          // set through the pane.
          if (!Number.isInteger(paneId)) return { ok: true, outcomeUnknown: false, target: null };
          if (spec.title) await socket.exec(titleArgs(String(paneId), spec.title));
          // wezterm's spawn reports only the pane. Resolving its tab costs one more `list`
          // and is what makes the returned target addressable - `focus` raises tabs, so a
          // target without one could not be brought forward by the caller that just made it.
          const listed = await socket.exec(["list", "--format", "json"]);
          const tab = listed.code === 0 ? parsePanes(listed.stdout)?.find((p) => p.paneId === String(paneId)) : null;
          return {
            ok: true,
            outcomeUnknown: false,
            target: tab ? { paneId: tab.paneId, tabId: tab.tabId, incarnation: socket.incarnation } : null,
          };
        }) ?? { ...unavailable(), target: null };
      },
    },

    retitle: (t, title) => cmd(t, titleArgs(t.paneId, title), "wezterm set-tab-title failed"),

    // A wezterm tab title is display text: nothing parses it, so nothing constrains it
    // beyond what any name has to survive. Declared rather than assumed - see `NameRules`.
    names: PLAIN_NAMES,
  };
}
