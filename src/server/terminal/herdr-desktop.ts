import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

import type { TerminalInventory } from "./inventory.ts";
import { binUnsupportedReason } from "./bin.ts";
import { defaultExec, type TerminalExec } from "./exec.ts";
import {
  asTerminal,
  CORE_STOPPED,
  createDesktopClient,
  defaultDesktopClientDeps,
  ok,
  WINDOW_CLOSED,
  type AppSpace,
  type CoreSessionOps,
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

// Platform first, then the preview: a host that cannot run it is told so whatever the flag says.
function desktopUnsupported(platform: NodeJS.Platform): string | null {
  if (platform !== "darwin") return HERDR_DESKTOP_UNSUPPORTED_REASON;
  return terminalPreviewOff("herdr-app") ? HERDR_DESKTOP_PREVIEW_OFF : null;
}

export const HERDR_DESKTOP_BIN: BinSpec = { id: "herdr-app", unsupportedReason: desktopUnsupported };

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

const TYPED_PUNCTUATION = new Set(["'", ",", "-", ".", "/", ";", "=", "[", "\\", "]", "`"]);

// `terminal.send` always submits, so text is typed as key names and refused when layout-dependent.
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

export function desktopPaneId(terminal: CoreTerminal): string | null {
  return terminal.pid && terminal.pid > 0 ? `${terminal.address}@${terminal.pid}` : null;
}

function paneParts(paneId: string): { address: string; pid: number } | null {
  const match = /^([^/@]+)@([1-9][0-9]*)$/.exec(paneId);
  if (!match) return null;
  const pid = Number(match[2]);
  return Number.isSafeInteger(pid) ? { address: match[1]!, pid } : null;
}

function sameLocalCwd(requested: string, reported: string): boolean {
  if (reported === requested) return true;
  if (!isAbsolute(requested) || !isAbsolute(reported)) return false;
  try {
    // macOS aliases like /var -> /private/var must resolve to the same directory.
    return realpathSync(requested) === realpathSync(reported);
  } catch {
    return false;
  }
}

function unsupported(): TerminalResult | null {
  const error = binUnsupportedReason(HERDR_DESKTOP_BIN);
  return error ? { ok: false, error, outcomeUnknown: false } : null;
}

function verifyTerminal(
  parts: { address: string; pid: number },
  space: string,
  terminal: CoreTerminal | null,
): DesktopResult<never> | null {
  if (!terminal) {
    return { ok: false, outcomeUnknown: false, error: `Herdr Desktop terminal ${parts.address} no longer exists` };
  }
  if (terminal.labels[SPACE_LABEL] !== space || terminal.pid !== parts.pid) {
    return {
      ok: false,
      outcomeUnknown: false,
      error: `Herdr Desktop terminal ${parts.address} is no longer the pane Mission Control recorded; refresh and try again`,
    };
  }
  if (terminal.state !== "live") {
    return { ok: false, outcomeUnknown: false, error: `Herdr Desktop terminal ${parts.address} has finished` };
  }
  return null;
}

function startedState(terminal: CoreTerminal | null, space: string): boolean | null {
  if (!terminal || terminal.state !== "live" || terminal.labels[SPACE_LABEL] !== space) return false;
  const root = terminal.pid && terminal.pid > 0 ? terminal.pid : null;
  const foreground = terminal.foreground?.pid && terminal.foreground.pid > 0 ? terminal.foreground.pid : null;
  return root === null || foreground === null ? null : foreground !== root;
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

// Space ids are random, so a window whose local terminals the core never places in those spaces
// is drawing another core. A window showing no local terminal cannot say, and is not refused.
function showsAnotherCore(spaces: readonly AppSpace[], terminals: readonly CoreTerminal[]): boolean {
  const ours = new Set(terminals.map((terminal) => `${terminal.address} ${terminal.labels[SPACE_LABEL] ?? ""}`));
  let local = 0;
  for (const space of spaces) {
    for (const tab of space.tabs) {
      for (const shown of tab.terminals) {
        if (shown.terminal.includes("/")) continue;
        local += 1;
        if (ours.has(`${shown.terminal} ${space.id}`)) return false;
      }
    }
  }
  return local > 0;
}

// A terminal that opens or closes between the window read and the core read looks like another
// core, so a mismatch counts only when a second pair of reads repeats it.
async function windowShowsAnotherCore(client: DesktopClient, shown: readonly AppSpace[]): Promise<DesktopResult<boolean>> {
  const listed = await client.list();
  if (!listed.ok) return listed;
  if (!showsAnotherCore(shown, listed.value)) return ok(false);
  const [again, relisted] = await Promise.all([client.spaces(), client.list()]);
  if (!again.ok) return again;
  if (!relisted.ok) return relisted;
  return ok(showsAnotherCore(again.value, relisted.value));
}

const compareFailed = (error: string) => `Mission Control could not compare the Herdr Desktop window with herdr-core: ${error}`;

const ANOTHER_CORE_ERROR ="Herdr Desktop is open, but its window shows a different herdr-core session than the one Mission Control reads. Check that the app and Mission Control use the same HC_SESSION.";

function whereParts(terminal: CoreTerminal): { space: string | null; tab: string | null } {
  const where = terminal.labels.where;
  if (!where) return { space: null, tab: null };
  const cut = where.lastIndexOf(" / ");
  return cut < 0 ? { space: where, tab: null } : { space: where.slice(0, cut), tab: where.slice(cut + 3) };
}

function wrongSessionError(address: string, space: string): TerminalResult {
  return {
    ok: false,
    outcomeUnknown: false,
    error: `The Herdr Desktop window does not show terminal ${address} in space ${space}. It is most likely showing another HC_SESSION than Mission Control reads.`,
  };
}

const LAUNCH_START_TIMEOUT_MS = 15_000;
const LAUNCH_POLL_MS = 150;
const PLACEMENT_WAIT_MS = 2_000;
const OPEN_CORE_WAIT_MS = 3_000;
const POLL_INTERVAL_MS = 200;

export function herdrDesktopMultiplexer(
  exec: TerminalExec = defaultExec,
  clientDeps: Partial<DesktopClientDeps> = {},
): Multiplexer {
  const client: DesktopClient = createDesktopClient(exec, HERDR_DESKTOP_BIN, clientDeps);
  const sleep = clientDeps.sleep ?? defaultDesktopClientDeps.sleep;
  const now = clientDeps.now ?? defaultDesktopClientDeps.now;

  // One core connection keeps a core restart from slipping between verify and write.
  const withVerifiedPane = async <T>(
    target: MuxTarget,
    action: (core: CoreSessionOps, address: string) => Promise<DesktopResult<T>>,
  ): Promise<DesktopResult<T>> => {
    const host = unsupported();
    if (host) return { ok: false, outcomeUnknown: false, error: host.error! };
    const parts = paneParts(target.paneId);
    if (!parts) {
      return { ok: false, outcomeUnknown: false, error: `Herdr Desktop pane ${target.paneId} carries no process to confirm it by; refresh and try again` };
    }
    return client.withCore(async (core) => {
      const got = await core.get(parts.address);
      if (!got.ok) return got;
      const refused = verifyTerminal(parts, target.session, got.value);
      if (refused) return refused;
      return action(core, parts.address);
    });
  };

  const stillOurs = (target: MuxTarget): Promise<DesktopResult<string>> =>
    withVerifiedPane(target, async (_core, address) => ok(address));

  const sendKeys = async (target: MuxTarget, keys: readonly string[]): Promise<TerminalResult> =>
    asTerminal(await withVerifiedPane(target, (core, address) =>
      keys.length === 0 ? Promise.resolve(ok<true>(true)) : core.keys(address, keys),
    ));

  const spaceAction = async (
    action: () => Promise<DesktopResult<true>>,
    verb: string,
  ): Promise<TerminalResult> => {
    const host = unsupported();
    if (host) return host;
    const done = await action();
    if (!done.ok && done.code === WINDOW_CLOSED) {
      return { ok: false, outcomeUnknown: false, error: `Herdr Desktop is not open, so its space cannot be ${verb}. Open it and try again.` };
    }
    return asTerminal(done);
  };

  const waitForPlacement = async (
    address: string,
    space: string,
    initial: readonly AppSpace[],
  ): Promise<TerminalResult> => {
    if (placements(initial).get(address)?.spaceId === space) return { ok: true, outcomeUnknown: false };
    // A freshly opened window restores its spaces over a moment, not all at once.
    const deadline = now() + PLACEMENT_WAIT_MS;
    while (now() < deadline) {
      await sleep(Math.min(POLL_INTERVAL_MS, deadline - now()));
      const shown = await client.spaces();
      if (!shown.ok) return asTerminal(shown);
      if (placements(shown.value).get(address)?.spaceId === space) {
        return { ok: true, outcomeUnknown: false };
      }
    }
    return wrongSessionError(address, space);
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
      const eligible: Array<{ terminal: CoreTerminal; space: string; paneId: string }> = [];
      const seen = new Set<string>();
      for (const terminal of listed.value) {
        const space = terminal.labels[SPACE_LABEL];
        // Skip unlabelled hc workers (not shown in the window) and remote machine/t7 terminals.
        if (!space || terminal.state !== "live" || terminal.address.includes("/")) continue;
        const paneId = desktopPaneId(terminal);
        // Without a root pid the pane cannot be told apart from a restored one.
        if (!paneId) continue;
        if (seen.has(terminal.address)) return null;
        seen.add(terminal.address);
        eligible.push({ terminal, space, paneId });
      }
      if (eligible.length === 0) return [];
      const shown = await client.spaces();
      const where = shown.ok ? placements(shown.value) : new Map<string, Placement>();
      return eligible.map(({ terminal, space, paneId }) => {
        const placed = where.get(terminal.address);
        // A window on another HC_SESSION can reuse `t1`, so never borrow names across spaces.
        const agreed = placed && placed.spaceId === space ? placed : null;
        const fallback = whereParts(terminal);
        return {
          session: space,
          sessionName: agreed?.spaceName ?? fallback.space ?? space,
          windowIndex: agreed?.tabIndex ?? 0,
          windowName: agreed?.tabName ?? fallback.tab ?? terminal.labels[TAB_LABEL] ?? "",
          paneId,
          panePid: terminal.pid!,
          // herdr-core reports no pane tty, so discovery joins on the root pid.
          tty: null,
          cwd: terminal.foreground?.cwd ?? terminal.cwd ?? null,
        };
      });
    },

    clients: null,

    write: {
      text: async (target, text) => {
        const host = unsupported();
        if (host) return host;
        const typed = typedKeys(text);
        if ("refused" in typed) return { ok: false, outcomeUnknown: false, error: typed.refused };
        return sendKeys(target, typed.keys);
      },
      keys: (target, keys) => sendKeys(target, keys.map((key) => KEY_NAMES[key])),
      // `terminal.send` always presses Enter after the paste, so the paste reports submitted.
      paste: async (target, text, beforePaste) => {
        const sent = await withVerifiedPane(target, (core, address) => core.send(address, text, beforePaste));
        // `terminal.send` presses Enter itself; the program going to work is the evidence it took the turn.
        return sent.ok
          ? { ok: true, outcomeUnknown: false, submitted: true, submitVerified: sent.value.started }
          : { ...asTerminal(sent), submitted: false };
      },
    },

    capture: async (target) => {
      const read = await withVerifiedPane(target, (core, address) => core.read(address));
      return read.ok ? read.value : null;
    },

    // herdr-core owns the pty and Herdr Desktop has no copy mode that could swallow input.
    paneMode: null,

    // `raise` opens or raises the window and focuses the pane; selecting first would duplicate it.
    select: null,

    raise: async (target) => {
      const ours = await stillOurs(target);
      if (!ours.ok) return asTerminal(ours);
      const shown = await client.raiseAndList();
      if (!shown.ok) return asTerminal(shown);
      const placed = await waitForPlacement(ours.value, target.session, shown.value);
      if (!placed.ok) return placed;
      const rechecked = await stillOurs(target);
      if (!rechecked.ok) return asTerminal(rechecked);
      return asTerminal(await client.focusTerminal(ours.value));
    },

    sessions: {
      // Queries core directly so a pending terminal with no pid yet is never mistaken for gone,
      // and liveness never spawns `herdr-app ls`.
      async alive(space) {
        if (unsupported()) return null;
        const listed = await client.list({ [SPACE_LABEL]: space });
        if (!listed.ok) return null;
        return listed.value.some((terminal) =>
          !terminal.address.includes("/") &&
          terminal.state === "live" &&
          terminal.labels[SPACE_LABEL] === space,
        );
      },
      async serverStopped() {
        if (unsupported()) return null;
        const status = await client.hello();
        if (status.ok) return false;
        if (status.code !== CORE_STOPPED) return null;
        // `hc` and `herdr-core` are the same binary, and ps names whichever path started it.
        const running = await userProcessRunning(exec, ["herdr-core", "hc"]);
        return running === null ? null : !running;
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
            : { ok: false, outcomeUnknown: true, error: `${error}; closing the space failed: ${closed.error}` };
        };

        const WRONG_CORE = "Herdr Desktop is showing a different herdr-core session than Mission Control reads (check HC_SESSION)";
        type LaunchVerdict = "ok" | { rollback: string } | { unknown: string };

        // Keep confirmation and start polling on one core connection so a launch never pays a
        // handshake per poll or reads a restarted core's reused address.
        const checked = await client.withCore<LaunchVerdict>(async (core) => {
          const ours = await core.get(address);
          if (!ours.ok) return ours;
          if (!ours.value || ours.value.labels[SPACE_LABEL] !== space) return ok({ rollback: WRONG_CORE });
          if (!ours.value.cwd) {
            return ok({ unknown: `Herdr Desktop opened space ${space}, but herdr-core did not report its folder` });
          }
          if (!sameLocalCwd(spec.cwd, ours.value.cwd)) {
            return ok({ rollback: `Herdr Desktop opened space ${space} in ${ours.value.cwd} instead of ${spec.cwd}` });
          }
          // Herdr Desktop drops to the login shell on exit, so a distinct foreground pid means it started.
          const deadline = now() + LAUNCH_START_TIMEOUT_MS;
          let started = startedState(ours.value, space);
          if (started !== true && !(started === false && ours.value.state !== "live")) {
            while (now() < deadline) {
              await sleep(Math.min(LAUNCH_POLL_MS, deadline - now()));
              const got = await core.get(address);
              if (!got.ok) { started = null; break; }
              const terminal = got.value;
              if (!terminal || terminal.state !== "live" || terminal.labels[SPACE_LABEL] !== space) {
                started = false;
                break;
              }
              started = startedState(terminal, space);
              if (started === true) break;
            }
          }
          if (started === true) return ok("ok");
          return ok(started === false
            ? { rollback: "Herdr Desktop opened the space but the program did not start" }
            : { unknown: "Herdr Desktop opened the space and could not say whether the program started" });
        });
        if (!checked.ok) {
          return checked.code === CORE_STOPPED
            ? rollback(WRONG_CORE)
            : { ok: false, outcomeUnknown: true, error: `Herdr Desktop created space ${space}, but herdr-core could not confirm it: ${checked.error}` };
        }
        if (checked.value !== "ok") {
          // Closing a space that may hold a live agent is the worse mistake.
          return "rollback" in checked.value
            ? rollback(checked.value.rollback)
            : { ok: false, outcomeUnknown: true, error: checked.value.unknown };
        }

        if (spec.sidePane) {
          // Convenience only: a failed split never fails a launched space.
          await client.splitRight(space, address);
        }
        return { ok: true, outcomeUnknown: false, session: space };
      },
      attachArgv: null,
      rename: (from, to) => spaceAction(() => client.renameSpace(from, to), "renamed"),
      kill: async (space) => {
        const host = unsupported();
        if (host) return host;
        const closed = await client.closeSpace(space);
        if (closed.ok || closed.code !== WINDOW_CLOSED) return asTerminal(closed);
        // With the window closed, end the space's terminals on the core instead; the app drops a
        // space once none of its terminals is left, and draws nothing until then.
        return asTerminal(await client.withCore(async (core) => {
          const listed = await core.list({ [SPACE_LABEL]: space });
          if (!listed.ok) return listed;
          for (const terminal of listed.value) {
            if (terminal.address.includes("/") || terminal.labels[SPACE_LABEL] !== space) continue;
            const killed = await core.kill(terminal.address);
            if (!killed.ok) return killed;
          }
          return ok(true as const);
        }));
      },
      names: PLAIN_NAMES,
    },
  };
}

export interface HerdrDesktopProbe {
  core: { state: "ready"; version: string } | { state: "stopped" } | { state: "failed"; error: string };
  window: "open" | "closed" | { failed: string };
}

export async function herdrDesktopProbe(
  exec: TerminalExec = defaultExec,
  clientDeps: Partial<DesktopClientDeps> = {},
): Promise<HerdrDesktopProbe> {
  const host = unsupported();
  if (host) {
    return { core: { state: "failed", error: host.error! }, window: { failed: host.error! } };
  }
  const client = createDesktopClient(exec, HERDR_DESKTOP_BIN, clientDeps);
  // `ls` rather than `status`: the spaces it lists are what tell this core from another.
  const [status, shown] = await Promise.all([client.hello(), client.spaces()]);
  const core: HerdrDesktopProbe["core"] = status.ok
    ? { state: "ready", version: status.value.version }
    : status.code === CORE_STOPPED ? { state: "stopped" } : { state: "failed", error: status.error };
  if (status.ok && shown.ok) {
    const another = await windowShowsAnotherCore(client, shown.value);
    if (!another.ok) return { core, window: { failed: compareFailed(another.error) } };
    if (another.value) return { core, window: { failed: ANOTHER_CORE_ERROR } };
  }
  const window: HerdrDesktopProbe["window"] = shown.ok
    ? "open"
    : shown.code === WINDOW_CLOSED ? "closed" : { failed: shown.error };
  return { core, window };
}

// A window on another HC_SESSION is not a repair, so wait for the daemon's own core.
export async function herdrDesktopOpen(
  exec: TerminalExec = defaultExec,
  clientDeps: Partial<DesktopClientDeps> = {},
): Promise<TerminalResult> {
  const host = unsupported();
  if (host) return host;
  const client = createDesktopClient(exec, HERDR_DESKTOP_BIN, clientDeps);
  const sleep = clientDeps.sleep ?? defaultDesktopClientDeps.sleep;
  const now = clientDeps.now ?? defaultDesktopClientDeps.now;
  const raised = await client.raiseWindow();
  if (!raised.ok) return raised;
  // A window just opened can answer before its core binds the socket; a short wait covers that
  // without hiding an HC_SESSION mismatch for long.
  const deadline = now() + OPEN_CORE_WAIT_MS;
  for (;;) {
    const status = await client.hello();
    if (status.ok) {
      const shown = await client.spaces();
      const another = shown.ok ? await windowShowsAnotherCore(client, shown.value) : shown;
      if (!another.ok) return { ok: false, outcomeUnknown: false, error: compareFailed(another.error) };
      return another.value
        ? { ok: false, outcomeUnknown: false, error: ANOTHER_CORE_ERROR }
        : { ok: true, outcomeUnknown: false };
    }
    if (status.code !== CORE_STOPPED) {
      return { ok: false, outcomeUnknown: false, error: status.error };
    }
    if (now() >= deadline) {
      return {
        ok: false,
        outcomeUnknown: false,
        error: `Herdr Desktop is open, but no herdr-core answers at ${client.socketPath()}. Check that the app and Mission Control use the same HC_SESSION.`,
      };
    }
    await sleep(Math.min(POLL_INTERVAL_MS, deadline - now()));
  }
}
