import { atom, read, update } from "claude-code";
import type { EngineInterface, On, PluginOptions } from "claude-code";
import { fetchInbox, registerSession } from "../../mod/client.ts";
import { MOD_VERSION } from "../../mod/constants.ts";
import { bannerModel, bannerTree } from "./banner.ts";
import { createDaemonFetcher } from "./daemon.ts";
import type { InboxElements } from "./inbox-draw.ts";
import { INBOX_PANE_ID, closeInbox, focusInbox, inboxAvailable, renderInbox, startInbox, stopInbox, syncInbox } from "./inbox-pane.ts";
import { noticeText, type Notice } from "./notices.ts";
import { createPoller, type Poller } from "./poller.ts";
import { INITIAL_STATUS } from "./status.ts";
import {
  ALL_COMMAND,
  COMPONENTS,
  FOCUS_COMMAND,
  COMPONENT_NAMES,
  OVERRIDES_STORE_KEY,
  defaultsFromOptions,
  overridesForAll,
  parseAllCommand,
  parseOverrides,
  resolveVisibility,
  type Component,
  type Visibility,
  type VisibilityOverrides,
} from "./visibility.ts";

/**
 * Wiring only: engine events in, the poller and the components out. What to fetch lives in
 * `poller.ts`, what to draw in `banner.ts`, what is shown in `visibility.ts`; the inbox pane's own
 * wiring is `inbox-pane.ts`.
 *
 * Everything that is handed `$` is a function declared at the top of the module: the engine follows
 * `$` through the source statically and refuses a closure it cannot see into.
 */

// Bump a `shape` tag when that value's shape changes, so a hot reload never reads an old shape.
const statusAtom = atom({ plugin: "mission-controller", key: "status" } as const, INITIAL_STATUS, { shape: "status-5" });
/** `null` until `session.start` has read the person's overrides, so nothing is drawn before then. */
const visibilityAtom = atom({ plugin: "mission-controller", key: "visibility" } as const, null, { shape: "visibility-3" });

/** A task waiting on the person stays up longer than the engine's default four seconds. */
const NEEDS_YOU_TOAST_MS = 8000;

/** The session's own wiring. Module variables start over on a hot reload, and `session.start` runs again. */
let defaults: Visibility = defaultsFromOptions({});
let poller: Poller | null = null;
let promptSeen = false;

/** What the process was started with, kept so a conversation swap can start the wiring again. */
interface ProcessInfo {
  cwd: string;
  isInteractive: boolean;
}
let launch: ProcessInfo | null = null;

/** The `session.end` reasons that swap the conversation while the process goes on. */
const SWAPS_CONVERSATION: ReadonlySet<string> = new Set(["clear", "resume"]);

function stopWiring(): void {
  poller?.stop();
  poller = null;
  stopInbox();
}

/** (Re)starts the banner's poller and the inbox for the session bound now, dropping any earlier ones. */
async function startWiring($: EngineInterface, info: ProcessInfo): Promise<void> {
  stopWiring();
  // A `-p` run or the SDK draws nothing, so it never polls.
  if (info.isInteractive) await startPolling($, info.cwd, info.isInteractive);
  // Enabling the poller (when anything is visible) runs its first fetch.
  await applyOverrides($, await readOverrides($), false);
}

async function readOverrides($: EngineInterface): Promise<VisibilityOverrides> {
  return parseOverrides(await $.store.get(OVERRIDES_STORE_KEY).catch(() => undefined));
}

/** Shows `overrides` in this session, after storing them for every later one when `persist`. */
async function applyOverrides($: EngineInterface, overrides: VisibilityOverrides, persist: boolean): Promise<Visibility> {
  if (persist) {
    if (Object.keys(overrides).length === 0) await $.store.delete(OVERRIDES_STORE_KEY);
    else await $.store.set(OVERRIDES_STORE_KEY, overrides);
  }
  const visibility = resolveVisibility(defaults, overrides);
  await update($, visibilityAtom, () => visibility);
  // The poller feeds the banner alone; the inbox pane polls for itself while it is shown.
  poller?.setEnabled(visibility.banner);
  await syncInbox($, visibility.inbox);
  return visibility;
}

/**
 * The person closed the inbox pane themselves: remember it hidden, as `/mission-control-inbox` would,
 * so the command and the pane agree. The pane is already closing, so nothing is closed again.
 */
async function rememberInboxClosed($: EngineInterface): Promise<void> {
  const overrides: VisibilityOverrides = { ...(await readOverrides($)), inbox: false };
  await $.store.set(OVERRIDES_STORE_KEY, overrides);
  await update($, visibilityAtom, () => resolveVisibility(defaults, overrides));
}

async function currentVisibility($: EngineInterface): Promise<Visibility> {
  return (await read($, visibilityAtom)) ?? resolveVisibility(defaults, await readOverrides($));
}

/**
 * Starts the banner's poller and the inbox pane's controller. Both register this session the same
 * way, through one fetcher, because the daemon answers dispatch routes only for a registered session.
 */
async function startPolling($: EngineInterface, cwd: string, interactive: boolean): Promise<void> {
  const fetcher = await createDaemonFetcher($);
  const [sessionId, turns, entrypoint, now] = await Promise.all([
    $.session.id(),
    // A start with earlier turns is a resume or a reload; an unreadable count fails safe the same way.
    $.session.turns().catch(() => Number.POSITIVE_INFINITY),
    $.env.get("CLAUDE_CODE_ENTRYPOINT"),
    $.clock.now(),
  ]);
  promptSeen = turns > 0;
  const register = () => registerSession(fetcher, {
    sessionId,
    harness: "claude",
    cwd,
    clientVersion: MOD_VERSION,
    source: turns > 0 ? "resume" : "startup",
    entrypoint: entrypoint ?? null,
    interactive,
    beforeFirstPrompt: !promptSeen,
    // modv2 has no launcher, so the daemon must never offer one on its behalf.
    launcherDisabled: true,
  });
  startInbox($, { fetcher, sessionId, register });
  poller = createPoller({
    daemonUrl: fetcher.baseUrl,
    register,
    inbox: () => fetchInbox(fetcher, { repoRoot: null, sessionId }),
    publish: async (status) => {
      await update($, statusAtom, () => status);
    },
    notify: (notices) => toastNotices($, notices),
    after: (ms, fn) => $.clock.after(ms, fn),
    now: () => $.clock.now(),
    log: (line) => $.ui.log(line, { to: "debug" }),
  });
  poller.noteActivity(now);
}

/** One toast per kind of change, the one that wants the person first showing first. */
function toastNotices($: EngineInterface, notices: readonly Notice[]): void {
  for (const notice of notices) $.ui.toast(noticeText(notice), notice.kind === "needsYou" ? { timeoutMs: NEEDS_YOU_TOAST_MS } : undefined);
}

/**
 * A command's answer once its write settles. The store rejects a write it cannot lock in time, and
 * the person is told so instead of the command failing silently.
 */
async function saved(write: Promise<unknown>, text: string): Promise<{ text: string; exitCode?: number }> {
  try {
    await write;
    return { text };
  } catch (error) {
    return { text: `Mission Control could not save that: ${error instanceof Error ? error.message : String(error)}`, exitCode: 1 };
  }
}

export function register(on: On, options: PluginOptions): void {
  defaults = defaultsFromOptions(options);

  on("session.start", async ($, e, next) => {
    await Promise.all(
      [ALL_COMMAND, FOCUS_COMMAND, ...COMPONENT_NAMES.map((name) => ({ name: COMPONENTS[name].command, description: COMPONENTS[name].description }))]
        .map((command) => $.command.register(command)),
    );
    launch = { cwd: e.cwd, isInteractive: e.isInteractive };
    await startWiring($, launch);
    return next(e);
  });

  // A `/clear` or a resume ends the conversation but not the process, and raises no `session.start`
  // after it. Tearing down here would leave the banner and the inbox dead for the rest of the
  // process, so those two leave the wiring up and `session.load` below re-binds it to the new id.
  on("session.end", ($, e, next) => {
    if (!SWAPS_CONVERSATION.has(e.reason)) stopWiring();
    return next(e);
  });

  // Raised where `/clear`, `/resume`, `/branch` and a rewind swap the conversation. Once it is bound
  // the session id has changed, so the poller and the inbox register the new one with the daemon.
  on("session.load", async ($, e, next) => {
    const result = await next(e);
    if (launch && result.id !== undefined) await startWiring($, launch);
    return result;
  });

  // The prompt waits on this hook, so nothing here is awaited: a clock that fails must not hold it.
  on("prompt.submit", ($, e, next) => {
    promptSeen = true;
    $.clock.now().then((at) => poller?.noteActivity(at), () => undefined);
    return next(e);
  });

  on("turn.complete", async ($, e, next) => {
    poller?.noteActivity(await $.clock.now());
    poller?.refresh();
    return next(e);
  });

  on("command.run", { command: ALL_COMMAND.name }, async ($, e) => {
    const parsed = parseAllCommand(e.args, await currentVisibility($));
    switch (parsed.kind) {
      case "invalid":
        return { text: `Usage: /${ALL_COMMAND.name} ${ALL_COMMAND.argumentHint}`, exitCode: 2 };
      case "reset":
        return saved(applyOverrides($, {}, true), "Mission Control components reset to their defaults.");
      case "set":
        return saved(applyOverrides($, overridesForAll(parsed.show), true), `Mission Control components ${parsed.show ? "shown" : "hidden"}.`);
    }
  });

  // Puts the keyboard on the inbox pane, opening it first when it is hidden. Bind it to a key with
  // Claude Code's own keybindings; the mod engine delivers no chords to a mod.
  on("command.run", { command: FOCUS_COMMAND.name }, async ($) => {
    if (!inboxAvailable()) return { text: "The Mission Control inbox needs an interactive session.", exitCode: 1 };
    if (!(await currentVisibility($)).inbox) {
      const overrides: VisibilityOverrides = { ...(await readOverrides($)), inbox: true };
      const outcome = await saved(applyOverrides($, overrides, true), "");
      if (outcome.exitCode) return outcome;
    }
    await focusInbox($);
    return { text: "Mission Control inbox focused. Esc returns to the prompt." };
  });

  for (const name of COMPONENT_NAMES) {
    on("command.run", { command: COMPONENTS[name].command }, async ($) => {
      if (name === "inbox" && !inboxAvailable()) return { text: "The Mission Control inbox needs an interactive session.", exitCode: 1 };
      const shown = (await currentVisibility($))[name];
      const overrides: VisibilityOverrides = { ...(await readOverrides($)), [name satisfies Component]: !shown };
      return saved(applyOverrides($, overrides, true), `Mission Control ${name} ${shown ? "hidden" : "shown"}.`);
    });
  }

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e);
    const [visibility, status] = await Promise.all([read($, visibilityAtom), read($, statusAtom)]);
    if (!visibility?.banner) return next(e);
    const model = bannerModel(status, e.props.bodyColumns, e.props.maxRows);
    if (!model) return next(e);
    const els = $.ui.resolve(e);
    return bannerTree(model, {
      Box: els.Box,
      Text: els.Text,
      Link: "Link" in els ? els.Link : undefined,
      Client: "Client" in els ? els.Client : undefined,
    });
  });

  on("ui.render", { component: "Pane", requestId: INBOX_PANE_ID }, async ($, e, next) => {
    const drawn = renderInbox($, $.ui.resolve(e) as unknown as InboxElements, e.props.bodyColumns);
    return drawn ?? next(e);
  });

  // Esc while following a session goes back to the list and keeps the pane; any other close stands.
  on("ui.close", { id: INBOX_PANE_ID }, async ($, e, next) => {
    if (closeInbox($, e.origin.kind) === "back") return { value: undefined };
    if (e.origin.kind === "person") await rememberInboxClosed($).catch(() => undefined);
    return next(e);
  });
}
