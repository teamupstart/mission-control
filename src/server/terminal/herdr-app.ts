import { MC_SESSION_LABEL, type HerdrOpenResult } from "@shared/herdr-tree.ts";

import type { TerminalInventory } from "./inventory.ts";
import { binUnsupportedReason } from "./bin.ts";
import {
  asTerminal,
  createHerdrAppClient,
  defaultHerdrAppClientDeps,
  HERDR_CORE_BIN,
  type AppLayout,
  type HerdrAppClient,
  type HerdrAppClientDeps,
} from "./herdr-app-client.ts";
import { defaultExec, type TerminalExec } from "./exec.ts";
import { PLAIN_NAMES } from "./names.ts";
import type {
  BinSpec,
  Key,
  Multiplexer,
  MuxPane,
  MuxSpawnResult,
  TerminalResult,
} from "./types.ts";

/**
 * The Herdr app as a multiplexer: a space is a session, a tab a window, a core terminal a pane.
 *
 * Addresses are the app's and the core's own stable ids - the space id (`sp…`), the tab id
 * (`tb…`) and the terminal address (`t7`) - never a name or a position, because names are the
 * person's to change and positions shift when a sibling closes.
 *
 * Mission Control CHOOSES the space and tab ids it launches into. That is the one way to know
 * the address of what it made at the moment it made it: the core returns the terminal, and the
 * app adopts any terminal labelled with a space and tab it has not seen by creating exactly that
 * space and tab, without taking focus. The app's own `space.new` answers only `{"ok": true}`.
 *
 * Ending is the core's job, not the app's: a session is ended by ending every terminal labelled
 * with its space, and the app closes what is left empty. That works with the window closed -
 * the core keeps terminals running after the app quits - which `space.close` would not.
 */

export const HERDR_APP_UNSUPPORTED_REASON = "The Herdr app integration is supported on macOS and Linux only";

export const SPACE_LABEL = "herdr.space";
export const TAB_LABEL = "herdr.tab";

/**
 * How long a launch is watched for the agent exiting at once, before it counts as started.
 * The app's own window for the same judgment: it toasts a terminal that exits nonzero within
 * two seconds of launch.
 */
const STARTUP_WINDOW_MS = 2_000;
const STARTUP_POLL_MS = 200;
/** The app adopts a new terminal on its next layout pass; naming it waits that long at most. */
const ADOPTION_TIMEOUT_MS = 2_000;
const ADOPTION_POLL_MS = 150;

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

/**
 * Characters `hc keys` can type, each as the one key name that produces it.
 *
 * The core presses KEYS rather than typing text, and only the unshifted keys of a US layout
 * have names: `shift+` capitalizes a letter but never turns `1` into `!`, and `! : " _` are
 * refused outright. Measured against herdr-core, rather than assumed from a keyboard.
 */
function keyFor(char: string): string | null {
  if (/^[a-z0-9]$/.test(char)) return char;
  if (/^[A-Z]$/.test(char)) return `shift+${char.toLowerCase()}`;
  if (char === " ") return "space";
  if (char === "\n") return "enter";
  if ("-=[;',./".includes(char)) return char;
  return null;
}

/** The keys that type `text` exactly, or null when one of its characters has no key. */
export function keysForText(text: string): string[] | null {
  const keys: string[] = [];
  for (const char of text.replace(/\r\n?/g, "\n")) {
    const key = keyFor(char);
    if (key === null) return null;
    keys.push(key);
  }
  return keys;
}

/** `text` as one line submitted by its trailing newline - the shape `send` delivers. */
function submittedLine(text: string): string | null {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized.endsWith("\n")) return null;
  const line = normalized.slice(0, -1);
  return line.length > 0 && !line.includes("\n") ? line : null;
}

const UNTYPABLE_TEXT =
  "The Herdr app can only type letters, digits, spaces and - = [ ; ' , . / into a terminal. " +
  "Send the reply as one line ending in Enter, or as a prompt";

function refused(error: string): TerminalResult {
  return { ok: false, error, outcomeUnknown: false };
}

/** The sole owner of a terminal's place in the layout, read from its labels. */
function placeOf(labels: Record<string, string>): { space: string; tab: string } | null {
  const space = labels[SPACE_LABEL];
  const tab = labels[TAB_LABEL];
  return space && tab ? { space, tab } : null;
}

/** Names and tab positions by id, from the app's layout of this computer. */
function layoutIndex(layout: AppLayout | null) {
  const spaces = new Map<string, string>();
  const tabs = new Map<string, { name: string; index: number }>();
  const paneTerminals = new Map<string, string>();
  for (const space of layout?.spaces ?? []) {
    if (space.machine) continue;
    spaces.set(space.id, space.name);
    space.tabs.forEach((tab, index) => {
      tabs.set(tab.id, { name: tab.name, index: index + 1 });
      for (const terminal of tab.terminals) {
        if (terminal.terminal) paneTerminals.set(terminal.pane, terminal.terminal);
      }
    });
  }
  return { spaces, tabs, paneTerminals };
}

let previewGate: () => boolean = () => false;

/**
 * Bind the preview gate, once, where settings are composed (`terminals-config.ts`).
 *
 * A slot rather than an import because reading a setting reaches `db.ts`, which a terminal
 * mechanism must never load; and one slot rather than a gated copy of the adapter because
 * dispatch, discovery and the chooser each hold their own registry instance, and every one of
 * them has to see the same answer. Off until bound, so a process that never composes settings
 * (a test, a CLI) never reaches the app.
 */
export function bindHerdrAppPreviewGate(gate: () => boolean): void {
  previewGate = gate;
}

/** What `open` needs to show one session in a Herdr app terminal of its own. */
export interface HerdrAppOpenSpec {
  sessionId: string;
  /** The space's name, which the person reads in the app's sidebar. */
  name: string;
  cwd: string;
  /** What the new terminal runs to show the session, by absolute path. */
  argv: readonly string[];
}

/** What the Herdr app adapter offers beyond the `Multiplexer` contract. */
export interface HerdrAppOpener {
  /**
   * Show a session: focus the live terminal already labelled with it, or start one running
   * `argv`. Labelled by the session, so a second click focuses the first terminal and never opens
   * a second.
   */
  open(spec: HerdrAppOpenSpec): Promise<HerdrOpenResult>;
}

export function herdrAppMultiplexer(
  exec: TerminalExec = defaultExec,
  enabled: () => boolean = () => previewGate(),
  deps: Partial<HerdrAppClientDeps> = {},
): Multiplexer {
  return createHerdrApp(exec, enabled, deps).mux;
}

export function createHerdrApp(
  exec: TerminalExec = defaultExec,
  enabled: () => boolean = () => previewGate(),
  deps: Partial<HerdrAppClientDeps> = {},
): { mux: Multiplexer; opener: HerdrAppOpener } {
  const bin: BinSpec = {
    id: "herdr-app",
    enabled,
    unsupportedReason: (platform) =>
      platform === "darwin" || platform === "linux" ? null : HERDR_APP_UNSUPPORTED_REASON,
  };
  const client: HerdrAppClient = createHerdrAppClient(exec, bin, HERDR_CORE_BIN);
  const { sleep, now, newId } = { ...defaultHerdrAppClientDeps, ...deps };

  const unsupported = (): TerminalResult | null => {
    const error = binUnsupportedReason(bin);
    return error ? refused(error) : null;
  };

  /**
   * Did the agent exit at once? The reason it did, or null when it is still running (or the
   * core stopped answering, which is not evidence of an exit).
   *
   * An argv launch has no shell under it, so an agent that dies on a bad flag takes its
   * terminal and its tab with it - the person would see a tab flash and vanish and the
   * dispatch would report success. Its exit code and last screen are the only record left.
   */
  const exitedAtStart = async (address: string, startedAt: number): Promise<string | null> => {
    for (;;) {
      const got = await client.get(address);
      if (!got.ok) return null;
      if (got.value.state !== "live") {
        const screen = await client.read(address);
        const lastLine = screen.ok
          ? screen.value.trim().split("\n").filter(Boolean).at(-1)?.trim() ?? null
          : null;
        const code = got.value.exit_code;
        const how = code === null || code === undefined ? "exited" : `exited with code ${code}`;
        return lastLine ? `The agent ${how} at launch: ${lastLine}` : `The agent ${how} at launch`;
      }
      if (now() - startedAt >= STARTUP_WINDOW_MS) return null;
      await sleep(STARTUP_POLL_MS);
    }
  };

  /**
   * Best effort, after the app adopts the terminal: a refusal before adoption is "no such
   * space" and worth retrying, anything after the deadline is left alone. Naming and focus are
   * conveniences; the session exists and is addressable without them.
   */
  const onceAdopted = async (command: string, args: Record<string, string>): Promise<void> => {
    const deadline = now() + ADOPTION_TIMEOUT_MS;
    for (;;) {
      const done = await client.command(command, args);
      if (done.ok || done.outcomeUnknown || now() >= deadline) return;
      await sleep(ADOPTION_POLL_MS);
    }
  };

  /**
   * Start `argv` as the first terminal of a new tab, and report it only once it has not
   * died at launch. `address` is the terminal the core reported making, so it is null for
   * a refused launch and for one that went unanswered.
   */
  const launch = async (
    place: { space: string; tab: string },
    spec: { argv: readonly string[]; cwd: string; labels?: Readonly<Record<string, string>> },
  ): Promise<{ result: TerminalResult; address: string | null }> => {
    const ready = await client.coreStatus();
    if (!ready.ok) {
      return {
        result: refused(`Herdr's terminal core is not running. Open the Herdr app, then try again. (${ready.error})`),
        address: null,
      };
    }
    const startedAt = now();
    const run = await client.run({
      argv: spec.argv,
      cwd: spec.cwd,
      // The placement labels last: a caller's metadata can never move the terminal.
      labels: { ...spec.labels, [SPACE_LABEL]: place.space, [TAB_LABEL]: place.tab },
    });
    if (!run.ok) return { result: asTerminal(run), address: null };
    const address = run.value.address;
    const exited = await exitedAtStart(address, startedAt);
    return { result: exited ? refused(exited) : { ok: true, outcomeUnknown: false }, address };
  };

  /** End every live terminal carrying `label=value`. Already gone is done. */
  const endLabelled = async (label: string, value: string): Promise<TerminalResult> => {
    const listed = await client.list({ [label]: value });
    if (!listed.ok) return asTerminal(listed);
    let outcome: TerminalResult = { ok: true, outcomeUnknown: false };
    for (const terminal of listed.value) {
      if (terminal.state !== "live") continue;
      const ended = await client.kill(terminal.address);
      // Gone between the list and the kill is the result we wanted.
      if (!ended.ok && ended.kind !== "not_found" && outcome.ok) outcome = asTerminal(ended);
    }
    return outcome;
  };

  const mux: Multiplexer = {
    id: "herdr-app",
    label: "Herdr app",
    glyph: "◫",
    bin,

    // Core terminals the app shows, by their labels. The core is the authority on what is
    // alive; the app only supplies names, and a closed window costs names, never panes.
    list: async (): Promise<TerminalInventory<MuxPane>> => {
      if (unsupported()) return null;
      const listed = await client.list();
      if (!listed.ok) return null;
      const layout = await client.layout();
      const names = layoutIndex(layout.ok ? layout.value : null);
      const seen = new Set<string>();
      const out: MuxPane[] = [];
      for (const terminal of listed.value) {
        // A duplicate address is an inconsistent snapshot, which cannot establish absence.
        if (seen.has(terminal.address)) return null;
        seen.add(terminal.address);
        const place = placeOf(terminal.labels);
        // Unlabelled terminals are not in the app, and another machine's are not addressable here.
        if (!place || terminal.state !== "live" || terminal.address.includes("/")) continue;
        const tab = names.tabs.get(place.tab);
        out.push({
          session: place.space,
          sessionName: names.spaces.get(place.space) ?? place.space,
          windowIndex: tab?.index ?? 0,
          windowName: tab?.name ?? place.tab,
          paneId: terminal.address,
          panePid: terminal.pid !== null && terminal.pid > 0 ? terminal.pid : null,
          // The core publishes no ttys; the root pid joins the agent exactly instead.
          tty: null,
          cwd: terminal.foreground?.cwd ?? terminal.cwd,
        });
      }
      return out;
    },

    // The app's windows are drawn by the app itself; no client tty links them to an emulator.
    clients: null,

    write: {
      async text(target, text) {
        const blocked = unsupported();
        if (blocked) return blocked;
        const keys = keysForText(text);
        if (keys) return asTerminal(await client.keys(target.paneId, keys));
        const line = submittedLine(text);
        return line === null ? refused(UNTYPABLE_TEXT) : asTerminal(await client.send(target.paneId, line));
      },
      keys: async (target, keys) =>
        unsupported() ?? asTerminal(await client.keys(target.paneId, keys.map((key) => KEY_NAMES[key]))),
      // `terminal.send` pastes and then presses Enter, and has no form that stops at the paste,
      // so a delivered prompt is a submitted one - see `PasteResult`. It also refuses to type
      // into an agent waiting on a dialog, which would answer that dialog instead.
      async paste(target, text) {
        const blocked = unsupported();
        if (blocked) return { ...blocked, submitted: false };
        const sent = asTerminal(await client.send(target.paneId, text));
        return { ...sent, submitted: sent.ok };
      },
    },

    capture: async (target) => {
      if (unsupported()) return null;
      const screen = await client.read(target.paneId);
      return screen.ok ? screen.value : null;
    },

    // The core owns its PTYs and has no mode that swallows input.
    paneMode: null,

    select: async (target) =>
      unsupported() ?? asTerminal(await client.command("agent.focus", { terminal: target.paneId })),

    sessions: {
      alive: null,
      async serverStopped() {
        if (unsupported()) return null;
        // An answer proves it is up; no answer proves nothing about whether it is down.
        return (await client.coreStatus()).ok ? false : null;
      },
      closeIfOnlyPane: null,
      async spawnDetached(spec): Promise<MuxSpawnResult> {
        const blocked = unsupported();
        if (blocked) return blocked;
        const place = { space: newId("sp"), tab: newId("tb") };
        const { result, address } = await launch(place, spec);
        // Unanswered may mean started: the space goes back so the caller can record it. A
        // confirmed failure created nothing that is still running.
        if (!result.ok) return result.outcomeUnknown ? { ...result, session: place.space } : result;
        if (!address) return result;

        await onceAdopted("space.rename", { id: place.space, name: spec.name });
        if (spec.select) await onceAdopted("agent.focus", { terminal: address });
        if (spec.sidePane) {
          // Convenience only: a shell beside the agent, placed by the same labels. A failure
          // cannot turn a launched session into a failed one.
          await client.run({ argv: null, cwd: spec.cwd, labels: { [SPACE_LABEL]: place.space, [TAB_LABEL]: place.tab } });
        }
        return { ...result, session: place.space };
      },
      // A space is drawn by the app from the moment it exists, so there is nothing to attach.
      attachArgv: null,
      rename: async (space, name) =>
        unsupported() ?? asTerminal(await client.command("space.rename", { id: space, name })),
      kill: async (space) => unsupported() ?? endLabelled(SPACE_LABEL, space),
      names: PLAIN_NAMES,
    },
  };

  const opener: HerdrAppOpener = {
    async open(spec) {
      const blocked = unsupported();
      if (blocked) return { ok: false, error: blocked.error ?? "The Herdr app is not supported here" };
      const shown = await client.list({ [MC_SESSION_LABEL]: spec.sessionId });
      if (!shown.ok) return { ok: false, error: shown.error };
      const live = shown.value.find((terminal) => terminal.state === "live");
      if (live) {
        const focused = await client.command("agent.focus", { terminal: live.address });
        return focused.ok ? { ok: true, opened: false, terminal: live.address } : { ok: false, error: focused.error };
      }
      const place = { space: newId("sp"), tab: newId("tb") };
      const { result, address } = await launch(place, {
        argv: spec.argv,
        cwd: spec.cwd,
        labels: { [MC_SESSION_LABEL]: spec.sessionId },
      });
      if (!result.ok || !address) return { ok: false, error: result.error ?? "The Herdr app did not start the terminal" };
      await onceAdopted("space.rename", { id: place.space, name: spec.name });
      await onceAdopted("agent.focus", { terminal: address });
      return { ok: true, opened: true, terminal: address };
    },
  };

  return { mux, opener };
}
