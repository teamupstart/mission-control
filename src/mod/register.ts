import { dispatchIntentFor } from "@shared/home-dispatch.ts";
import type { CoreHost, CoreStateKey, ModAskAnswer, ModAskQuestion, ModBand, ModHost, ModPaneOpen, ModPaneTab, ModState } from "./host.ts";
import { createModCore, type ModCore } from "./core.ts";
import { DAEMON_REQUEST_DEADLINE_MS, DISPATCH_COMMAND, DISPATCH_TOOL, DISPATCH_TOOL_ID, MOD_VERSION, PANE_REQUEST_ID } from "./constants.ts";
import { FLOW_FAILED_TEXT, reportFlowFailure, reportLauncherFailure } from "./flows/failure.ts";
import { FLOW_BUSY_TEXT, createFlowGate, type FlowGate } from "./flows/gate.ts";
import { START_DISPATCH_DESCRIPTION, START_DISPATCH_SCHEMA, intentNudge, launcherStarter, runDispatchCommand, runStartDispatchTool } from "./flows/index.ts";
import { daemonBaseUrl, readDaemonToken, type DaemonEnv } from "./daemon-link.ts";
import { createPaneController, renderPane, type PaneController } from "./pane/index.ts";
import { drawBand, drawNodes } from "./pane/draw.ts";
import { noticeLine } from "./notice-text.ts";
import { releaseClaim } from "./pane-owner.ts";
import { runQueued } from "./write-queue.ts";

/**
 * The hooks module (spec 7.10): a thin adapter from the engine's `$` and events to the pure
 * controller in `core.ts` and the flows and views in `flows/` and `pane/`, all of which take a
 * `ModHost`. P8 owns this file. P11 adds its flows and P12 its panes with one registration line
 * each, below the marked comment. `createHost` implements only what P8 uses (`CoreHost`); a later
 * phase adds the host members its flow or pane needs (dialogs, prompt fill, model writes, wider
 * pane state) beside it, as additions, and never changes what is here.
 *
 * It is a function declaration because `claude plugin validate` reads the hooks module's source
 * and wants `register` declared at the top of the file. The engine's `Register` type comes from
 * the `claude-code` types the engine writes at load, which are not in this repository, so the
 * engine surface used here is the small structural `Engine` below.
 *
 * Everything is inert until a daemon with the `headless-mode` flag on answers: with the flag
 * off, a daemon that is not running, or a `modApi` it no longer serves, no hook draws anything.
 */
export function register(on: EngineOn, _options: unknown): void {
  let core: ModCore | null = null;
  let dispatchRequiresCommand = false;
  // What the flows need to speak for this session (7.11): set at session start, cleared at its end.
  let flowSession: { sessionId: string; cwd: string; live: () => boolean; reminded: Set<string>; launcherDrafts: Set<string> } | null = null;
  let flowHost: FlowHostType | null = null;
  // One flow at a time for the session; a new session gets a new gate, so a stale flow never blocks it.
  let flowGate: FlowGate = createFlowGate();
  const view: GlanceView = { banner: undefined, hint: undefined, band: undefined, pane: null, paneOpen: false, paneChanged: undefined };

  // Each session start or end invalidates the work of the one before it: a startup still awaiting
  // the engine or the daemon checks its number again after every await and drops out when stale.
  let generation = 0;
  // The generation in which a prompt was submitted before that session's core existed (0: none). A
  // start is still awaiting the engine and the daemon when the person can already type, and the
  // core built afterwards must know the banner's moment has passed.
  let promptBeforeCore = 0;
  // Which session's host holds the pane, so a stopped session's late cleanup cannot close the
  // pane its replacement opened (the pane has one id and a late `open` or `close` acts on it).
  const pane: PaneHolder = { owner: null, closing: Promise.resolve(), writes: Promise.resolve() };
  on("session.start", async ($, e, next) => {
    generation += 1;
    // This start's own number, taken before anything awaits: a later start or end moves
    // `generation` on, and every await below checks it again.
    const mine = generation;
    core?.stop();
    core = null;
    view.paneChanged = undefined;
    view.paneOpen = false;
    flowSession = null;
    flowHost = null;
    view.pane?.dispose();
    view.pane = null;
    wipeGlance($, view);
    // A draft left waiting for its description belongs to the session that made it: the next
    // session's text must start a new brief, not describe an orphaned draft.
    // Guarded like every other shared write: if a newer start or end took over while this one waited
    // its turn, the clear is not this session's to make.
    await queuedStateSet($, pane, "draftId", null, () => mine === generation);
    if (mine !== generation) return next(e);
    const host = await createHost($, view, { pane, mine, current: () => generation });
    const sessionId = await $.session.id();
    const entrypoint = await $.env.get("CLAUDE_CODE_ENTRYPOINT");
    // A session that already has user turns is a resume, fork or reload of one, never a fresh start: it
    // is told to the daemon as `resume`, so the launcher is not offered there (7.4). A turn count that
    // cannot be read fails safe the same way. `/clear` and compaction raise no `session.start`.
    const turns = await $.session.turns().catch(() => Number.POSITIVE_INFINITY);
    if (mine !== generation) return next(e);
    flowHost = host;
    flowGate = createFlowGate();
    flowSession = { sessionId, cwd: e.cwd, live: () => mine === generation, reminded: new Set<string>(), launcherDrafts: new Set<string>() };
    // The slash command is available even on hosts without a tool execution hook.
    await $.command.register({ name: DISPATCH_COMMAND, description: "Dispatch a task to Mission Control, or open its pane", argumentHint: "[kind] [what to do] | inbox | check | pane" }).catch((error: unknown) => logRegistrationFailure($, "command", error));
    if (!dispatchRequiresCommand) {
      await $.tool.register({ name: DISPATCH_TOOL, description: START_DISPATCH_DESCRIPTION, inputSchema: START_DISPATCH_SCHEMA }).catch((error: unknown) => logRegistrationFailure($, "tool", error));
    }
    if (mine !== generation) return next(e);
    const started = createModCore(host, {
      sessionId,
      cwd: e.cwd,
      modVersion: MOD_VERSION,
      // The engine's `session.start` input carries only `cwd`, `surface` and `isInteractive`, and
      // `classic.SessionStart` (which has the real source) did not reach a mod on Claude Code 2.1.331.
      // A /clear raises `session.end` with no `session.start` after it, so a start with earlier user
      // turns in the transcript is a resume (or a reload of an used session), and one without is a startup.
      source: turns > 0 ? "resume" : "startup",
      entrypoint: entrypoint ?? null,
      interactive: e.isInteractive,
    }, {
      // The launcher (7.4, spike S10): the Start dialog as soon as the daemon offers it, before the
      // first prompt. It shares the command's gate, so the command and the launcher never interleave,
      // and a dismissed dialog is Just chat: nothing is sent.
      onLauncher: launcherStarter(
        () => (flowHost && flowSession ? { host: flowHost, session: flowSession, gate: flowGate } : null),
        (error, session) => reportLauncherFailure(() => started.launcherFailed(), (text) => $.ui.log(text, { to: "debug" }), error, session),
      ),
      // The pane extras preview (Workflows, Residents, chat) follows the daemon's flag each poll.
      onExtras: (on) => view.pane?.setExtras(on),
      onTick: () => view.pane?.tick(),
    });
    core = started;
    view.paneChanged = () => started.paneStateChanged();
    // A prompt this session submitted while its core was being built: applied before `start()`, so
    // the banner the registration would draw never appears after the person has started typing.
    if (promptBeforeCore === mine) started.promptSubmitted();
    // The pane's own state (open item, typed text, receipt) lives and dies with the session.
    view.pane = createPaneController({
      host,
      sessionId,
      cwd: e.cwd,
      repoRoot: () => started.repoRoot(),
      getInbox: () => (mine === generation ? (started.inbox() ?? null) : null),
      refresh: () => started.tick(),
      redraw: () => $.ui.invalidate("ui.render"),
      // After an answer, or a return from chat, the ring follows the open row. Best effort: a refused
      // move leaves focus where it is, and every control is still reachable by Tab and its hotkey.
      moveFocus: (key) => void $.ui.focus({ requestId: PANE_REQUEST_ID, key }).catch(() => undefined),
      // Esc closes the pane only while a chat is open (each open sets it anew), and the `ui.close` hook below
      // turns that close into a return to the list. A refused re-open leaves Back as the way out.
      escapeCloses: (on) => void $.ui.open({ id: PANE_REQUEST_ID, title: "Mission Control", ...(on ? { closeOnEscape: true as const } : {}) }).catch(() => undefined),
    });
    // Not awaited past the first attempt: a daemon that is slow to answer must not hold the prompt.
    // Every expected failure is a value inside the controller, so a throw here is a defect: leave a
    // trace in the person's own log instead of looking like "flag off".
    void started.start().catch((error: unknown) => $.ui.log(describeFailure("startup", error)));
    return next(e);
  });

  on("session.end", async ($, e, next) => {
    generation += 1;
    view.paneChanged = undefined;
    view.paneOpen = false;
    // This end's own number: a start or end that follows takes over the draft marker, and this clear
    // then stands down instead of erasing a draft the replacement session just made.
    const mine = generation;
    core?.stop();
    core = null;
    flowSession = null;
    flowHost = null;
    view.pane?.dispose();
    view.pane = null;
    wipeGlance($, view);
    await queuedStateSet($, pane, "draftId", null, () => mine === generation);
    return next(e);
  });

  on("prompt.submit", async ($, e, next) => {
    // Recorded against the session it arrived in: a later start's core is not told about it.
    if (core) core.promptSubmitted();
    else promptBeforeCore = generation;
    // The intent nudge (7.20): one line of context, only in an active home session, and only
    // when the prompt names Mission Control with a run or schedule word. The tool works without it.
    const intent = core?.phase() === "active" && typeof e.text === "string" ? dispatchIntentFor(e.text) : null;
    if (!intent) return next(e);
    const nudge = dispatchRequiresCommand ? DISPATCH_COMMAND_HINT : intentNudge(intent);
    return next({ ...e, context: [...(Array.isArray(e.context) ? e.context : []), nudge] });
  });

  // The banner and the band, above the prompt (7.12, 7.21): nothing while neither is set.
  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (e.props?.hasSurvey || (!view.banner && !view.hint && !view.band)) return next(e);
    const ui = $.ui.resolve(e);
    const { Box, Text } = ui;
    const rows: unknown[] = [];
    for (const line of view.banner ?? []) rows.push(Text({ dimColor: true, children: line }));
    if (view.hint) rows.push(Text({ color: "warning", children: view.hint }));
    const band = view.band;
    if (band) rows.push(drawBand(ui, band, () => void core?.togglePane().catch((error: unknown) => $.ui.log(describeFailure("the 1 button", error)))));
    return Box({ flexDirection: "column", children: rows });
  });

  // The pane (7.22): Needs you, Tasks, and (extras preview) Workflows and Residents. The open and close calls and the id are P8's.
  on("ui.render", { component: "Pane", requestId: PANE_REQUEST_ID }, async ($, e, next) => {
    // Nothing is drawn unless the mod is connected: flag off, daemon down or a modApi mismatch.
    const ctl = view.pane;
    if (core?.phase() !== "active" || !ctl) return next(e);
    const ui = $.ui.resolve(e);
    const props = e.props ?? {};
    const drawn = renderPane(ctl.host, {
      placement: props.placement ?? "dock",
      bodyColumns: props.bodyColumns ?? 60,
      tab: ctl.view().tab,
      ctl,
    });
    return ui.Box({ flexDirection: "column", children: drawNodes(ui, drawn) });
  });

  // The focus ring moved: the row it landed on (or an answer button inside it) is the open one.
  on("ui.focus", { component: "Pane", requestId: PANE_REQUEST_ID }, async ($, e, next) => {
    if (typeof e.element === "string") view.pane?.focusKey(e.element);
    return next(e);
  });

  // Esc in chat (best effort, spec 7.23): refuse the close and go back to the list, the draft kept.
  // Anywhere else the engine's own Esc stands. If the engine never delivers this, Back still works.
  on("ui.close", { id: PANE_REQUEST_ID }, async ($, e, next) => {
    const origin = e.origin as { kind?: string } | undefined;
    const ctl = view.pane;
    if (origin?.kind === "person" && ctl?.chatOpen()) {
      ctl.leaveChat();
      return undefined;
    }
    // The pane is closing (the person's ctrl+x x or Esc, or our own close): the band says Open again, and a
    // close the person made is never undone by the pane's one automatic open.
    const closed = await next(e);
    if (view.paneOpen) {
      view.paneOpen = false;
      if (origin?.kind === "person") core?.paneClosedByPerson();
      view.paneChanged?.();
    }
    return closed;
  });

  // Flows (P11) and pane tabs (P12) register here, one line each.
  on("command.run", { command: DISPATCH_COMMAND }, async ($, e) => {
    if (!flowHost || !flowSession || core?.phase() !== "active") return { text: FLOW_UNAVAILABLE_TEXT };
    // The dialogs outlive the hook (as the S10 spike ran them), and every line the person needs
    // is a notice, so the command itself answers nothing (an empty result prints no output line).
    const host = flowHost;
    const session = flowSession;
    const gate = flowGate;
    const args = typeof e.args === "string" ? e.args : "";
    void gate
      .run(() => runDispatchCommand(host, session, args))
      .then((ran) => { if (ran.busy) host.notice(FLOW_BUSY_TEXT); })
      .catch((error: unknown) => reportFlowFailure(host, (text) => $.ui.log(text, { to: "debug" }), error, session));
    return {};
  });
  // A wildcard loads on engines that lack tool.run. Only the post-permission
  // execution event can send the brief. All checks and calls continue to core.
  on("tool.*", { tool: DISPATCH_TOOL_ID }, async ($, e, next) => {
    if (next.event !== "tool.run") {
      const outcome = await next(e);
      // Older hosts execute a placeholder for registered tools. Give that specific
      // error an actionable message; preserve permission denials and other errors.
      if (next.event === "tool.call" && isUnhandledDispatch(outcome)) {
        dispatchRequiresCommand = true;
        return { deny: DISPATCH_COMMAND_HINT };
      }
      return outcome;
    }
    if (!flowHost || !flowSession || core?.phase() !== "active") return { result: FLOW_UNAVAILABLE_TEXT };
    const host = flowHost;
    // Captured now: by the time a failure arrives the session may have ended and cleared the module's copy.
    const session = flowSession;
    try {
      const ran = await flowGate.run(() => runStartDispatchTool(host, session, e as Record<string, unknown>));
      return { result: ran.busy ? FLOW_BUSY_TEXT : ran.value };
    } catch (error) {
      reportFlowFailure(host, (text) => $.ui.log(text, { to: "debug" }), error, session);
      return { result: FLOW_FAILED_TEXT };
    }
  });
}

const DISPATCH_COMMAND_HINT = "Ask the person to run /mission-dispatch in this Claude Code version.";

function isUnhandledDispatch(outcome: unknown): boolean {
  return typeof outcome === "object" && outcome !== null && !("deny" in outcome)
    && "isError" in outcome && outcome.isError === true && "text" in outcome
    && typeof outcome.text === "string"
    && outcome.text.includes("registered the tool start_dispatch but no tool.call hook answered this call");
}

/** A command or tool the engine refused to register simply stops existing; this leaves a line on the debug channel to say why. */
function logRegistrationFailure($: Engine, what: "command" | "tool", error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  $.ui.log(`mission-control: could not register the ${what === "command" ? DISPATCH_COMMAND : DISPATCH_TOOL} ${what}: ${detail}`, { to: "debug" });
}

/** What the command and the tool say when headless mode is not connected (flag off, daemon down, modApi mismatch). */
const FLOW_UNAVAILABLE_TEXT = "Mission Control headless mode is not available in this session.";
type FlowHostType = Pick<ModHost, "ask" | "notice" | "toast" | "fetch" | "fillPrompt" | "paneOpen" | "paneClose" | "paneIsOpen" | "paneState">;

// The pane and the flows are exported so the built `hooks/register.js` carries them: a later
// phase's registration lines call them, and the build keeps whatever the entry point reaches.
export { renderPane, PANE_TABS, createPaneController } from "./pane/index.ts";
export { runDispatchCommand, runDispatchFlow, runLauncher, runStartDispatchTool } from "./flows/index.ts";

/** What the render hooks draw: written by the host's `banner` and `band`, read by `ui.render`. */
interface GlanceView {
  banner: readonly string[] | undefined;
  /** The line saying why the mod cannot do its job (7.21). */
  hint: string | undefined;
  band: ModBand | undefined;
  /** The session's pane controller; `null` between sessions. */
  pane: PaneController | null;
  /** Whether the pane is open now, for the band's Open or Close label and the banner's pane key. */
  paneOpen: boolean;
  /** Told whenever `paneOpen` changes, so the core redraws the band and banner. */
  paneChanged: (() => void) | undefined;
}

/* ------------------------------------------------------------------ the engine surface used */

type Hook = ($: Engine, e: EngineEvent, next: { (e: EngineEvent): unknown; event: string }) => unknown;
type EngineOn = {
  (event: "session.start" | "session.end" | "prompt.submit", hook: Hook): void;
  (event: "ui.render", matcher: { component: string; requestId?: string }, hook: Hook): void;
  (event: "ui.focus", matcher: { component: string; requestId?: string }, hook: Hook): void;
  (event: "ui.close", matcher: { id: string }, hook: Hook): void;
  (event: "command.run", matcher: { command: string }, hook: Hook): void;
  (event: "tool.*", matcher: { tool: string }, hook: Hook): void;
};
// The engine's events are richer; this is the part the mod reads.
type EngineEvent = { cwd: string; isInteractive: boolean; props?: { hasSurvey?: boolean; placement?: "dock" | "inline" | "widget"; bodyColumns?: number }; [field: string]: unknown };
interface Engine {
  session: { id: () => Promise<string>; turns: () => Promise<number> };
  env: { get: (name: string) => Promise<string | undefined> };
  command: { register: (spec: { name: string; description: string; argumentHint?: string }) => Promise<unknown> };
  tool: { register: (spec: { name: string; description: string; inputSchema: unknown }) => Promise<unknown> };
  prompt: { fill: (input: { text: string; mode?: "replace" }) => Promise<{ isFilled?: boolean }> };
  http: { fetch: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; text: string }> };
  fs: { read: (path: string) => Promise<string> };
  clock: { every: (ms: number, fn: () => void) => { cancel: () => void } };
  ui: {
    resolve: (e: EngineEvent) => Record<"Box" | "Text" | "Button" | "Input", (props: Record<string, unknown>) => unknown>;
    open: (pane: { id: string; title?: string; focus?: true; closeOnEscape?: true }) => Promise<{ isPlaced: boolean }>;
    focus: (args: { requestId: string; key: string }) => Promise<unknown>;
    close: (pane: { id: string }) => Promise<void>;
    ask: (question: string, options: { options: readonly string[]; header?: string }) => Promise<unknown>;
    toast: (text: string) => void;
    invalidate: (event: "ui.render") => void;
    log: (text: string, options?: { to?: "debug" }) => void;
  };
  state: {
    set: (ref: { plugin: "mission-control"; key: FlowStateKey }, value: unknown) => Promise<unknown>;
    get: (ref: { plugin: "mission-control"; key: FlowStateKey }) => Promise<{ value?: unknown } | undefined>;
  };
}

/** One shared pane-state write, in order after those before it; dropped if `guard` says its session is gone when its turn comes. */
function queuedStateSet($: Engine, pane: PaneHolder, key: FlowStateKey, value: unknown, guard?: () => boolean): Promise<void> {
  return runQueued(pane, guard, () => stateSet($, key, value).catch(() => undefined));
}

/**
 * A read-modify-write of one pane-state key. The read is inside the queue, after every write queued
 * before it, so `fn` sees what those writes left and its own result cannot overwrite them.
 */
function queuedStateUpdate($: Engine, pane: PaneHolder, key: FlowStateKey, fn: (current: unknown) => unknown, guard?: () => boolean): Promise<void> {
  return runQueued(pane, guard, async () => {
    const current = await stateGet($, key).catch(() => undefined);
    await stateSet($, key, fn(current)).catch(() => undefined);
  });
}

/** The pane values the mod writes: the controller's three, and the draft waiting for its description. */
type FlowStateKey = CoreStateKey | "draftId" | "selectedTaskId" | "paneView";

/**
 * `$.state` takes its plugin and key as literals written at the call (or in a const of this
 * file), so `claude plugin validate` can list them. A computed reference is refused, hence one
 * case per key. Only the keys the mod writes and reads are here; P12 adds its own with its pane.
 */
async function stateSet($: Engine, key: FlowStateKey, value: unknown): Promise<void> {
  switch (key) {
    case "registration":
      await $.state.set({ plugin: "mission-control", key: "registration" }, value);
      return;
    case "inbox":
      await $.state.set({ plugin: "mission-control", key: "inbox" }, value);
      return;
    case "paneTab":
      await $.state.set({ plugin: "mission-control", key: "paneTab" }, value);
      return;
    case "draftId":
      await $.state.set({ plugin: "mission-control", key: "draftId" }, value);
      return;
    case "selectedTaskId":
      await $.state.set({ plugin: "mission-control", key: "selectedTaskId" }, value);
      return;
    case "paneView":
      await $.state.set({ plugin: "mission-control", key: "paneView" }, value);
      return;
  }
}

async function stateGet($: Engine, key: FlowStateKey): Promise<unknown> {
  switch (key) {
    case "registration":
      return (await $.state.get({ plugin: "mission-control", key: "registration" }))?.value;
    case "inbox":
      return (await $.state.get({ plugin: "mission-control", key: "inbox" }))?.value;
    case "paneTab":
      return (await $.state.get({ plugin: "mission-control", key: "paneTab" }))?.value;
    case "draftId":
      return (await $.state.get({ plugin: "mission-control", key: "draftId" }))?.value;
    case "selectedTaskId":
      return (await $.state.get({ plugin: "mission-control", key: "selectedTaskId" }))?.value;
    case "paneView":
      return (await $.state.get({ plugin: "mission-control", key: "paneView" }))?.value;
  }
}

const isFlowStateKey = (key: string): key is FlowStateKey => key === "registration" || key === "inbox" || key === "paneTab" || key === "draftId" || key === "selectedTaskId" || key === "paneView";

/** The most characters the engine's question chip holds (`AskOptions.header`). */
const ASK_HEADER_MAX = 12;

/**
 * `$.ui.ask` answers the label picked, or the text typed under "Other"; a dismissed dialog rejects with
 * "no answer (dismissed)", which is a dismissal the launcher keeps silent. Any other rejection is a failure and is
 * thrown (see the catch). The chip holds 12 characters at most, so a longer header (the launcher's "Mission
 * Control") leads the question instead of being clipped.
 */
async function askDialog($: Engine, question: ModAskQuestion): Promise<ModAskAnswer> {
  const chip = question.header.length <= ASK_HEADER_MAX;
  let answer: unknown;
  try {
    answer = await $.ui.ask(chip ? question.question : `${question.header}: ${question.question}`, {
      options: question.options.map((option) => option.label),
      ...(chip ? { header: question.header } : {}),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // The engine words a person's Esc as "no answer (dismissed)": that one is silent for the launcher. Both a
    // dismissal and a refusal reach here as a plain `HooksError` with no code or kind (checked in the engine
    // test harness), so the message is the only signal there is. If a future engine rewords it, Esc reads as a
    // refusal and shows the failure line: loud and recoverable through /mission-dispatch, never a silent miss.
    // The two engine tests pin both directions, so a rewording fails them before it ships.
    if (/\bdismissed\b/i.test(reason)) return { kind: "dismissed" };
    // Anything else is a dialog the engine refused. Throwing sends it down the flow's failure path (the
    // launcher-failed reason line), so a refused dialog never passes as a person who chose Just chat.
    $.ui.log(`mission-control: the ${question.header} dialog was refused: ${reason}`, { to: "debug" });
    throw error;
  }
  if (typeof answer !== "string" || answer === "") return { kind: "dismissed" };
  return question.options.some((option) => option.label === answer) ? { kind: "pick", label: answer } : { kind: "other", text: answer };
}

/** The environment the daemon link reads, each name a literal in source for `claude plugin validate`. */
async function readEnv($: Engine): Promise<DaemonEnv> {
  const [mp, fp, hp, mh, fh, hh, tok, tokFile, home] = await Promise.all([
    $.env.get("MISSION_PORT"),
    $.env.get("FLEET_PORT"),
    $.env.get("HARNESS_PORT"),
    $.env.get("MISSION_HOME"),
    $.env.get("FLEET_HOME"),
    $.env.get("HARNESS_HOME"),
    $.env.get("MISSION_API_TOKEN"),
    $.env.get("MISSION_API_TOKEN_FILE"),
    $.env.get("HOME"),
  ]);
  const out: Record<string, string> = {};
  const put = (name: string, value: string | undefined): void => {
    if (value !== undefined) out[name] = value;
  };
  put("MISSION_PORT", mp);
  put("FLEET_PORT", fp);
  put("HARNESS_PORT", hp);
  put("MISSION_HOME", mh);
  put("FLEET_HOME", fh);
  put("HARNESS_HOME", hh);
  put("MISSION_API_TOKEN", tok);
  put("MISSION_API_TOKEN_FILE", tokFile);
  put("HOME", home);
  return out;
}

/** One line for the person's log when the controller throws, which only a defect does. */
function describeFailure(where: string, error: unknown): string {
  return "mission-control: " + where + " failed: " + (error instanceof Error ? error.message : String(error));
}

/** Clears the shared glance view, and asks for a redraw. */
function wipeGlance($: Engine, view: GlanceView): void {
  // A session that drew nothing has nothing to wipe: the inert path makes no engine call at all.
  if (view.banner === undefined && view.hint === undefined && view.band === undefined) return;
  view.banner = undefined;
  view.hint = undefined;
  view.band = undefined;
  $.ui.invalidate("ui.render");
}

/** Adapts the engine's `$` to the `ModHost` the controller, flows and pane views use. */
interface PaneHolder {
  owner: number | null;
  /**
   * Settles when every shared state write queued so far has finished. The pane's state is shared by
   * every session, so its writes run in order, each checking its own guard as it starts: a write an
   * old session already has in flight finishes before the replacement's write begins, and the
   * replacement's value is the one left behind.
   */
  writes: Promise<void>;
  /** Settles when every close issued so far has completed; an open waits for it. */
  closing: Promise<void>;
}

/**
 * `work`, or a rejection once `ms` pass without it settling. The timer is `$.clock` (the engine's
 * own, and the one the engine tests drive), and it is cancelled as soon as either side wins.
 *
 * `work` is observed before the timer is asked for: if the engine refuses the timer (its session is
 * being torn down), the request's own rejection must still have a handler, or it surfaces as an
 * unhandled rejection. Without a timer the request is only unbounded, as it was before.
 */
function withDeadline<T>($: Engine, work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: { cancel: () => void } | null = null;
    work.then(
      (value) => {
        timer?.cancel();
        resolve(value);
      },
      (error: unknown) => {
        timer?.cancel();
        reject(error);
      },
    );
    try {
      timer = $.clock.every(ms, () => {
        timer?.cancel();
        reject(new Error(`Mission Control did not answer within ${ms / 1000} s`));
      });
    } catch {
      // No timer: the request settles, or not, on its own terms.
    }
  });
}

/** The session a host belongs to, and the shared holder of the pane. */
interface HostSession {
  pane: PaneHolder;
  mine: number;
  current: () => number;
}

async function createHost($: Engine, view: GlanceView, session: HostSession): Promise<CoreHost & FlowHostType> {
  const env = await readEnv($);
  const baseUrl = daemonBaseUrl(env);
  const redraw = (): void => $.ui.invalidate("ui.render");
  /**
   * The session ended while its pane open or target was pending. Take the pane back unless a
   * replacement owns it (the pane has one id, so its close would take the replacement's too).
   */
  const takeBack = (): { isPlaced: boolean } => {
    if (session.pane.owner === null || session.pane.owner === session.mine) {
      session.pane.owner = null;
      const done = $.ui.close({ id: PANE_REQUEST_ID }).catch(() => undefined);
      session.pane.closing = Promise.all([session.pane.closing, done]).then(() => undefined);
    }
    return { isPlaced: false };
  };
  return {
    notice: (text) => {
      // One quiet line only the person reads; `$.ui.log` never reaches the model.
      $.ui.log(noticeLine(text));
    },
    toast: (text) => $.ui.toast(text),
    ask: (question) => askDialog($, question),
    // False when the engine refuses or rejects the fill, so the flow asks in a dialog (S12).
    fillPrompt: async (text, guard) => {
      // The engine does not know which session asked: never fill another session's prompt. Answers
      // true ("handled") so the flow does not fall back to a dialog for a session that is gone.
      if (guard && !guard()) return true;
      try {
        return (await $.prompt.fill({ text, mode: "replace" }))?.isFilled !== false;
      } catch {
        return false;
      }
    },
    band: (band) => {
      view.band = band;
      redraw();
    },
    banner: (lines) => {
      view.banner = lines;
      redraw();
    },
    hint: (line) => {
      view.hint = line;
      redraw();
    },
    fetch: async (path, init) => {
      const token = await readDaemonToken(env, (file) => $.fs.read(file));
      // The token read above may have outlasted the session that asked: recheck as the request leaves.
      if (init?.guard && !init.guard()) throw new Error("the session ended before the request was sent");
      // Bounded, so a request that never settles rejects (the callers read that as "down") instead
      // of holding the poll's one-at-a-time tick for the rest of the session.
      const reply = await withDeadline($, $.http.fetch(`${baseUrl}${path}`, {
        method: init?.method ?? "GET",
        headers: { "x-harness-token": token, "x-harness-surface": "mod", "content-type": "application/json" },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }), DAEMON_REQUEST_DEADLINE_MS);
      return { status: reply.status, text: reply.text };
    },
    clockEvery: (ms, tick) => {
      // A tick that throws (a refused pane open on a reconnect, say) is logged, not left unhandled.
      const timer = $.clock.every(ms, () => void Promise.resolve(tick()).catch((error: unknown) => $.ui.log(describeFailure("a scheduled poll", error))));
      return () => timer.cancel();
    },
    paneOpen: async (opts: ModPaneOpen) => {
      // A close from the session before must finish first, or it could remove this open's pane.
      await session.pane.closing;
      // A command that outlived its session neither retargets nor opens the pane.
      const stale = (): boolean => session.mine !== session.current() || (opts.guard !== undefined && !opts.guard());
      if (stale()) return { isPlaced: false };
      // Whether this session already held the pane (an earlier open of its own succeeded). A refused
      // retry must not give that claim back: it was not this open's to give.
      const heldBefore = session.pane.owner === session.mine;
      // Claim the pane before anything pends, so an older session's late open sees this one owns it
      // and does not close it.
      session.pane.owner = session.mine;
      // The target the command asked for is stored before the pane opens, so the pane draws it
      // (P12 reads these): a tab clears any selected task, a task id selects that task, and a bare
      // open leaves the pane as it was. The writes are queued with the other sessions' and each
      // checks this session again when its turn comes.
      const target: Array<[FlowStateKey, unknown]> = opts.taskId !== undefined
        ? [["paneTab", "tasks"], ["selectedTaskId", opts.taskId], ["paneView", "item"]]
        : opts.tab !== undefined
          ? [["paneTab", opts.tab], ["selectedTaskId", null], ["paneView", "list"]]
          : [];
      for (const [key, value] of target) {
        if (stale()) break;
        await queuedStateSet($, session.pane, key, value, () => !stale());
      }
      if (stale()) return takeBack();
      // The pane draws from its controller, not from the stored values above (those are for a reload),
      // so the controller is told too: a tab asked for is shown, and a task that needs the person is opened.
      const pane = view.pane;
      if (pane) {
        if (opts.taskId !== undefined) {
          const needsYou = pane.needsYou().some((item) => item.taskId === opts.taskId);
          pane.selectTab(needsYou ? "needs-you" : "tasks", { persist: false });
          if (needsYou) pane.select(opts.taskId);
        } else if (opts.tab !== undefined) {
          pane.selectTab(opts.tab, { persist: false });
        }
      }
      let opened: { isPlaced: boolean };
      try {
        opened = await $.ui.open({ id: PANE_REQUEST_ID, title: "Mission Control", ...(opts.focus ? { focus: true as const } : {}) });
      } catch (error) {
        // The engine refused: no pane was placed by this open, so the claim it made is given back (only
        // this session's own; a replacement that has claimed it since keeps it) before the caller sees
        // the error. A claim the session held before this open stays: its earlier pane is still open.
        if (!heldBefore) releaseClaim(session.pane, session.mine);
        throw error;
      }
      if (!stale()) {
        view.paneOpen = true;
        view.paneChanged?.();
        return { isPlaced: opened.isPlaced };
      }
      return takeBack();
    },
    paneClose: () => {
      // A replacement session owns the pane now: a stale close must not take it away.
      if (session.pane.owner !== null && session.pane.owner !== session.mine) return;
      session.pane.owner = null;
      const wasTracked = view.paneOpen;
      if (view.paneOpen) {
        view.paneOpen = false;
        view.paneChanged?.();
      }
      // A refused close leaves a line in the person's log: the pane may still be on screen.
      const wasOpen = wasTracked;
      const done = $.ui.close({ id: PANE_REQUEST_ID }).catch((error: unknown) => {
        $.ui.log(describeFailure("closing the pane", error));
        // The engine refused: the pane may still be on screen, so the band says Close again rather than a pane that is not closed.
        if (wasOpen && session.mine === session.current() && !view.paneOpen) {
          view.paneOpen = true;
          view.paneChanged?.();
        }
      });
      session.pane.closing = Promise.all([session.pane.closing, done]).then(() => undefined);
    },
    paneIsOpen: () => view.paneOpen,
    // The pane's values are a convenience for drawing: a refused write never stops the glance
    // layer, so it is dropped.
    paneState: {
      set: async <K extends keyof ModState>(key: K, value: ModState[K]) => {
        // The band's `1` button asks for Needs you through this write; the pane follows it. (A stale
        // session's write is dropped by the queue's guard below, and must not move the pane either.)
        if (session.mine === session.current() && key === "paneTab") view.pane?.selectTab(value as ModPaneTab, { persist: false });
        // Queued behind every other session's writes; a stale session's write is dropped.
        if (isFlowStateKey(key)) await queuedStateSet($, session.pane, key, value, () => session.mine === session.current());
      },
      get: async <K extends keyof ModState>(key: K) =>
        (isFlowStateKey(key) ? await stateGet($, key).catch(() => undefined) : undefined) as ModState[K] | undefined,
      update: async <K extends keyof ModState>(key: K, fn: (value: ModState[K] | undefined) => ModState[K]) => {
        if (!isFlowStateKey(key)) return;
        await queuedStateUpdate($, session.pane, key, (current) => fn(current as ModState[K] | undefined), () => session.mine === session.current());
      },
    },
  };
}
