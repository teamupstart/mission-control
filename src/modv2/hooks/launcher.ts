import { atom, read, update } from "claude-code";
import type { EngineInterface, RenderElement } from "claude-code";
import type { HomeDispatchLaunchContextSection, HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import type { ChipSlot } from "@shared/headless-shortcuts.ts";
import { launcherMenuRows } from "@shared/launcher-menu.ts";
import type { TaskKind } from "@shared/types.ts";
import { fetchLauncherChoices, fetchLauncherRepos, fetchRunProgress, fetchWorkerLaunchContext, postLauncherTrust, postRun, type DaemonResult, type RunReceipt } from "../../mod/client.ts";
import { launcherKindLabel } from "@shared/launcher-menu.ts";
import { NO_REPOS_LINE, MAY_HAVE_LANDED, failedNotice, liveFailedLine, runningNotice, savedLine, savingLine, startedLine, startingLine, stillStartingNotice, trustedLine, type BacklogKey } from "@shared/launcher-wording.ts";
import { drawNotice, drawSteps } from "./launcher-steps-draw.ts";
import { afterWorkNeedsLive, concernedStep, needsLiveAsk, repoChosen, runRequest, type StepFlow, type StepId } from "./launcher-steps.ts";
import type { FlowSession } from "../../mod/flows/routes.ts";
import { createDaemonFetcher, type DaemonFetcher } from "./daemon.ts";
import { LAUNCHER_BUSY, LAUNCHER_FLAG_OFF, LAUNCHER_UNAVAILABLE, registrationFailedLine } from "./launcher-command.ts";
import { CHIP_BUSY, CHIP_TAKEN, drawMenu, type LauncherElements } from "./launcher-draw.ts";
import { HIDDEN, chipOwnsKeys, decideKey, hasImageChip, initialState, isSlashCommand, step, takesPromptText, type LauncherEvent, type LauncherState, type PromptKey } from "./launcher-model.ts";

/**
 * The launcher's wiring: the state machine in `launcher-model.ts` driven by engine events, its
 * effects carried out against the daemon and the engine, and its trees from `launcher-draw.ts`
 * placed in the band. `register.ts` calls these from its hooks.
 *
 * Every function handed `$` is declared at the top of the module, as the engine requires.
 */

/** Bumped on every change, so the band redraws. */
const launcherAtom = atom({ plugin: "mission-controller", key: "launcher" } as const, 0, { shape: "launcher-1" });

/** Said when a task's description holds an attached image, which Mission Control cannot take. */
export const PASTE_BACKLOG = "The pasted text is saved to the backlog when you press Enter.";
export const IMAGE_REFUSED = "A task description is text only. Remove the attached image, then press Enter.";
/** How long a fresh start waits for the daemon before the menu gives its moment up. */
export const MENU_WAIT_MS = 1500;
/** The line when the daemon could not say whether the preview is still on, so nothing was filed. */
const PREVIEW_UNCONFIRMED = "Mission Control could not confirm the launcher is still on, so nothing was filed. Press Enter to try again.";

export interface LauncherWiring {
  fetcher: DaemonFetcher;
  session: FlowSession;
  /** Registers the session with the daemon (shared with the poller and the inbox); its answer carries the flag. */
  register: () => Promise<DaemonResult<HomeSessionRegistrationAnswer>>;
}

let wiring: LauncherWiring | null = null;
let state: LauncherState = HIDDEN;
/** The menu's rows: fixed for the life of the mod, since they are the offered kinds and Just chat. */
const rows = launcherMenuRows();
/** The daemon's latest answer: Headless mode is on. */
let headlessOn = false;
/** The daemon has answered for the session wired now: until then the launcher is not live and names no session. */
let registered = false;
/** The text the launcher put in the box itself (`/mission-control-dispatch {kind} {words}`, a restored refusal): Enter files it even when it reads as a slash command. */
let prefilled: string | null = null;
/** ctrl+q was pressed over a collapsed paste: the submission that expands it files to the backlog. */
let backlogIntent = false;
let waitTimer: { cancel: () => void } | null = null;
/** The status notices in the band: a session is running, or a launch failed. Each has its own timer; a click or Dismiss takes one off. */
interface Notice { id: number; text: string; timer: { cancel: () => void } }
let notices: Notice[] = [];
let noticeId = 0;
/** How long an unattended notice stays before it leaves by itself. */
const NOTICE_MS = 30_000;

/** A later launch adds its own notice: it never replaces one that has not been read or has not yet expired. */
function showNotice($: EngineInterface, text: string): void {
  const id = ++noticeId;
  const mine = generation;
  notices.push({ id, text, timer: $.clock.after(NOTICE_MS, () => { if (mine === generation) void dismissNotice($, id); }) });
  void redraw($);
}

async function dismissNotice($: EngineInterface, id: number): Promise<void> {
  notices.find((n) => n.id === id)?.timer.cancel();
  notices = notices.filter((n) => n.id !== id);
  await redraw($);
}

/** Each start or stop makes the work of the one before it stale. */
let generation = 0;
/** The kind whose step choices are on their way from the daemon, so one request is made per open flow. */
let stepsLoading: string | null = null;
/** Said on the first step when the daemon could not list a kind's choices or the nearby repositories. */
export const STEPS_UNAVAILABLE = "Mission Control could not list the choices for this task. Press Esc, then pick it again in a moment.";
/** Said when a chord that cycled the old slots is pressed over the step launcher, which has arrow keys on those steps. */
export const CHORD_IN_STEPS = "Model and After work are steps of the launcher now: use the arrow keys on them.";

function redraw($: EngineInterface): Promise<unknown> {
  return update($, launcherAtom, (n) => n + 1);
}

/** Starts the launcher for the session bound now. `fresh` is a brand-new session, never a resume or a `/clear`. */
export async function startLauncher($: EngineInterface, next: LauncherWiring, fresh: boolean): Promise<void> {
  await stopLauncher($);
  wiring = next;
  state = initialState(fresh);
  if (state.phase === "waiting") {
    const mine = generation;
    waitTimer = $.clock.after(MENU_WAIT_MS, () => {
      if (mine === generation) void launcherEvent($, { type: "timedOut" });
    });
  }
  await redraw($);
}

/** Ends the launcher's work for this session. */
export async function stopLauncher($: EngineInterface): Promise<void> {
  if (wiring) await launcherEvent($, { type: "ended" });
  generation += 1;
  for (const n of notices) n.timer.cancel();
  notices = [];
  waitTimer?.cancel();
  waitTimer = null;
  wiring = null;
  state = HIDDEN;
  stepsLoading = null;
  registered = false;
  headlessOn = false;
  prefilled = null;
  backlogIntent = false;
}

/** Every registration answer passes here; only the first one a waiting launcher sees decides the menu. */
export async function launcherRegistered($: EngineInterface, answer: HomeSessionRegistrationAnswer): Promise<void> {
  if (!wiring || answer.sessionId !== wiring.session.sessionId) return;
  registered = true;
  const wasEnabled = headlessOn;
  headlessOn = answer.launcherMenu === true;
  // A row already on screen redraws, so a band read earlier goes away when Headless mode is turned off.
  if (wasEnabled !== headlessOn) $.ui.invalidate("ui.render");
  // The preview was turned off under an open menu or steps: they close, so Enter cannot file a task. The
  // description stays in the box (the words are the person's to keep); a
  // filing already under way finishes.
  // What `/mission-control-dispatch` opened bypasses the flag (it is behind Headless mode alone), so it stays open:
  // the steps, and the menu (Task type) it opens. Filing still checks the flag itself.
  const bypassed = (state.phase === "steps" && state.flow.skipsLauncherFlag === true) || (state.phase === "menu" && state.skipsLauncherFlag === true);
  if (!headlessOn && !bypassed && (state.phase === "menu" || state.phase === "steps")) await launcherEvent($, { type: "ended" });
  await launcherEvent($, { type: "registered", offered: answer.offerLauncher && answer.launcherMenu === true });
}

/** Whether Headless mode was on when the daemon last answered for this session, with a session wired. */
export function launcherLive(): boolean {
  return headlessOn && registered && wiring !== null;
}

/** Whether the daemon has answered that Headless mode is off. Before it answers the state is unknown, which is not off: the dispatch gate stays in force. */
export function launcherKnownOff(): boolean {
  return registered && !headlessOn;
}

/** The home session this launcher is wired to: the id a Claude `mctl run` names, or `null` before registration. */
export function launcherSessionId(): string | null {
  return registered ? (wiring?.session.sessionId ?? null) : null;
}

/** Runs one event through the state machine and carries out what it asks. */
export async function launcherEvent($: EngineInterface, event: LauncherEvent): Promise<void> {
  const result = step(state, event);
  state = result.state;
  for (const effect of result.effects) {
    switch (effect.type) {
      case "run":
        void runInBackground($, effect.flow, effect.words, effect.when, effect.resume);
        break;
      case "fillPrompt":
        prefilled = effect.text.trim();
        // Awaited, so the words are back in the box before the next key is read.
        await restorePrompt($, effect.text);
        break;
      case "clearPrompt":
        void clearPromptIf($, effect.text);
        break;
      case "log":
        $.ui.log(effect.text);
        break;
      case "toast":
        $.ui.toast(effect.text);
        break;
    }
  }
  ensureStepFacts($);
  await redraw($);
}

/** The line for step choices that could not be read: the daemon's own sentence when it sent one. */
function unreadable(...answers: Array<DaemonResult<unknown>>): string {
  for (const answer of answers) {
    if (answer.kind === "off") return LAUNCHER_FLAG_OFF;
    if (answer.kind === "error" && answer.message) return answer.message;
  }
  return STEPS_UNAVAILABLE;
}

/** Loads the open flow's choices and nearby repositories, once per flow; the first step shows when both have answered. */
function ensureStepFacts($: EngineInterface): void {
  if (state.phase !== "steps" || !wiring) return;
  const flow = state.flow;
  if (flow.facts !== null || flow.failed !== undefined || stepsLoading === flow.kind) return;
  const { fetcher, session } = wiring;
  const kind = flow.kind;
  const mine = generation;
  stepsLoading = kind;
  void Promise.all([
    fetchLauncherChoices(fetcher, { sessionId: session.sessionId, kind }),
    fetchLauncherRepos(fetcher, { sessionId: session.sessionId, cwd: session.cwd }),
  ]).then(async ([choices, repos]) => {
    if (mine !== generation) return;
    stepsLoading = null;
    // The person may have gone back and picked another kind meanwhile: that flow asks for its own.
    if (state.phase !== "steps" || state.flow.kind !== kind || state.flow.facts !== null) return;
    await launcherEvent($, { type: "flow", event: choices.kind === "ok" && repos.kind === "ok"
      ? { type: "loaded", choices: choices.value, repos: repos.value }
      : { type: "loadFailed", line: unreadable(choices, repos) } });
  }).catch(async () => {
    if (mine !== generation) return;
    stepsLoading = null;
    if (state.phase === "steps" && state.flow.kind === kind && state.flow.facts === null) await launcherEvent($, { type: "flow", event: { type: "loadFailed", line: STEPS_UNAVAILABLE } });
  });
}

type TrustBody = Parameters<typeof postLauncherTrust>[1];
/** A daemon call that threw: the same answer as one that did not reach it. */
const down = (): DaemonResult<never> => ({ kind: "down" });
/** The daemon's own sentence for a refusal, else the plain line for a call that failed. */
const reasonOf = (answer: Exclude<DaemonResult<unknown>, { kind: "ok" }>): string => (answer.kind === "error" && answer.message ? answer.message : registrationFailedLine(answer));

/** Waits `ms` on the engine's clock, so a test with a fake clock settles it. */
function pause($: EngineInterface, ms: number): Promise<void> {
  return new Promise((resolve) => void $.clock.after(ms, () => resolve()));
}

/** How long the "Trusted <repo> for workflows" line stays, so it can be read before the next one replaces it. */
const TRUST_LINE_MS = 700;
/** Said on After work when the daemon answered the Live delivery request without turning it on. */
const LIVE_STILL_OFF = "The daemon reports that Live delivery is still off.";
/** How often, and for how long, the launch is read after the task exists, to tell the person it is running. */
const RUNNING_POLL_MS = 1500;
const RUNNING_POLL_LIMIT_MS = 120_000;

/**
 * Creates the task from the choices on screen through the route `mctl run` uses, attributed to this
 * session, and reports how it went. The preview flag is asked for first,
 * because flags apply live. Before anything is created the chosen repository is checked: an untrusted
 * one is trusted for that repository only, and a guarded folder returns to Repo with the guard's reason.
 * When After work needs Live delivery and it is off, the person is asked once; Live delivery is turned
 * on only after a yes (`resume: "live"`). The daemon's refusal reaches the person as it wrote it, on the
 * step it concerns.
 */
async function runInBackground($: EngineInterface, flow: StepFlow, words: string, when: "now" | "backlog", resume?: "live"): Promise<void> {
  if (!wiring) return;
  const mine = generation;
  const live = await previewState(wiring);
  if (mine !== generation || !wiring) return;
  if (live !== "on" && !(live === "off" && flow.skipsLauncherFlag)) {
    await launcherEvent($, { type: "refused", line: live === "off" ? LAUNCHER_FLAG_OFF : PREVIEW_UNCONFIRMED });
    return;
  }
  const repo = repoChosen(flow);
  const request = runRequest(flow, words, when, wiring.session.sessionId);
  if (repo === null || request === null) {
    await launcherEvent($, { type: "refused", line: NO_REPOS_LINE, step: "repo" });
    return;
  }
  const { fetcher, session } = wiring;
  const refuse = (line: string, step: StepId): Promise<void> => launcherEvent($, { type: "refused", line, step, ...(step === "afterWork" ? { pinned: true as const } : {}) });
  const trust = (body: TrustBody): Promise<DaemonResult<{ liveEnabled: boolean }>> => postLauncherTrust(fetcher, body, () => mine === generation).catch(down);

  if (resume === "live") {
    // The person said yes: Live delivery is turned on here and nowhere else, and nothing else changes with it.
    const enabled = await trust({ sessionId: session.sessionId, op: "enable-live" });
    if (mine !== generation) return;
    if (enabled.kind !== "ok" || !enabled.value.liveEnabled) {
      // Continue only when the daemon confirms Live delivery is on.
      await refuse(liveFailedLine(enabled.kind === "ok" ? LIVE_STILL_OFF : reasonOf(enabled)), "afterWork");
      return;
    }
  } else {
    // A folder the guard lists as refused never gets here: Repo cannot be left on it. The daemon's grant
    // refuses one the listing missed (409), and that reason lands on Repo below.
    if (!repo.trusted) {
      const granted = await trust({ sessionId: session.sessionId, op: "grant-repo", repo: repo.path });
      if (mine !== generation) return;
      if (granted.kind !== "ok") {
        await refuse(reasonOf(granted), "repo");
        return;
      }
      await launcherEvent($, { type: "progress", line: trustedLine(repo.name) });
      await pause($, TRUST_LINE_MS);
      if (mine !== generation) return;
    }
    if (afterWorkNeedsLive(flow)) {
      // Live delivery's state now, not as the steps opened: it may have been changed since. A read that fails asks.
      const fresh = await fetchLauncherChoices(fetcher, { sessionId: session.sessionId, kind: flow.kind }).catch(down);
      if (mine !== generation) return;
      if (needsLiveAsk(flow, fresh.kind === "ok" && fresh.value.liveEnabled)) {
        await launcherEvent($, { type: "askLive" });
        return;
      }
    }
    await launcherEvent($, { type: "progress", line: when === "now" ? startingLine(flow.kind, repo.name) : savingLine(flow.kind, repo.name) });
  }
  const answer = await postRun(fetcher, request, () => mine === generation).catch(down);
  if (mine !== generation) return;
  if (answer.kind === "ok") {
    const title = answer.value.title.trim() || `${launcherKindLabel(flow.kind)} in ${repo.name}`;
    await launcherEvent($, { type: "filed", line: answer.value.shelved ? savedLine(title) : startedLine(title) });
    // The prompt is back; the final notice follows once the session is confirmed running (a saved task never starts here).
    if (!answer.value.shelved && answer.value.taskId !== "") void announceRunning($, answer.value, title, flow.kind, repo.name, mine);
    return;
  }
  // No answer (or a server error) does not mean no task: the daemon may have created it and lost the reply.
  const unanswered = answer.kind !== "error" || answer.status >= 500;
  const line = unanswered ? `${reasonOf(answer)} ${MAY_HAVE_LANDED}` : reasonOf(answer);
  await launcherEvent($, { type: "refused", line, step: answer.kind === "error" ? concernedStep({ message: line, ...(answer.fix === undefined ? {} : { fix: answer.fix }) }) : "prompt" });
}

/**
 * Reads the launch until it settles, then says so in one notice: "<call sign or title> is running · <kind> · <repo>",
 * or the daemon's reason when it failed after the task was created. A launch that is still starting when
 * the wait ends, or that cannot be read, is left to the banner, which reports it by itself.
 */
async function announceRunning($: EngineInterface, receipt: RunReceipt, title: string, kind: StepFlow["kind"], repo: string, mine: number): Promise<void> {
  for (let waited = 0; waited <= RUNNING_POLL_LIMIT_MS; waited += RUNNING_POLL_MS) {
    if (mine !== generation || !wiring) return;
    const read = await fetchRunProgress(wiring.fetcher, receipt.taskId).catch(down);
    if (mine !== generation) return;
    // A timeout or a daemon error is transient: read again within the budget. Anything else will not change.
    if (read.kind !== "ok" && read.kind !== "down" && !(read.kind === "error" && read.status >= 500)) return;
    if (read.kind === "ok") {
      const { outcome, reason, callSign } = read.value;
      const name = callSign || receipt.callSign || title;
      if (outcome === "running") return showNotice($, runningNotice(name, kind, repo));
      if (outcome === "refused") return showNotice($, failedNotice(name, reason ?? "the dispatch was refused"));
      if (outcome === "finished") return;
    }
    await pause($, RUNNING_POLL_MS);
  }
  // Still starting after the wait: say so, rather than leave the launch with no word at all.
  // The last pause may have outlived the session: a notice for it would carry into the next one.
  if (mine !== generation) return;
  showNotice($, stillStartingNotice(receipt.callSign || title));
}

/**
 * Asks the daemon whether the preview is on right now, before a task is filed: the flag can be turned
 * off in Settings at any moment, and the cached answer is only as old as the last registration. The
 * registration this makes passes through `launcherRegistered`, so the cache is refreshed too.
 */
async function previewState(current: LauncherWiring): Promise<"on" | "off" | "unknown"> {
  const answer = await current.register().catch(() => null);
  if (answer === null || answer.kind !== "ok") return "unknown";
  return answer.value.launcherMenu === true ? "on" : "off";
}

/**
 * Puts a refused description back in the box. Filing leaves the box open for typing, so whatever the
 * person started meanwhile stays: the restored description goes first and their newer text after it.
 */
async function restorePrompt($: EngineInterface, text: string): Promise<void> {
  const box = await $.prompt.read().catch(() => null);
  const newer = box?.text ?? "";
  const joined = newer.trim() === "" || newer.trim() === text.trim() ? text : text + "\n" + newer;
  await $.prompt.fill({ text: joined, mode: "replace" }).catch(() => undefined);
}

async function clearPromptIf($: EngineInterface, text: string): Promise<void> {
  const box = await $.prompt.read().catch(() => null);
  if (box && box.text.trim() === text.trim()) await $.prompt.fill({ text: "", mode: "replace" }).catch(() => undefined);
}

/** The Prompt step's Save to backlog control: what the backlog key does, from a press. */
async function saveToBacklog($: EngineInterface): Promise<void> {
  if (state.phase !== "steps" || state.flow.at !== "prompt") return;
  const box = await $.prompt.read().catch(() => null);
  const words = box?.text ?? "";
  if (hasImageChip(words)) return;
  // A collapsed paste is only expanded by the submission, so this remembers the intent as ctrl+q does and the next Enter saves it.
  if (!takesPromptText(words) && words.trim() !== prefilled && !isSlashCommand(words)) {
    backlogIntent = true;
    $.ui.toast(PASTE_BACKLOG);
    return;
  }
  await launcherEvent($, { type: "submitSteps", when: "backlog", words, composer: words });
}

/** The band's launcher tree under the banner, or `null` when nothing is drawn. */
export async function renderLauncherBand($: EngineInterface, ui: LauncherElements, columns = 100, chord?: string, backlog?: BacklogKey): Promise<RenderElement | null> {
  await read($, launcherAtom);
  let launcher: RenderElement | null = null;
  if (state.phase === "steps" || state.phase === "running") {
    // A row pressed on the Live delivery question answers it (row 0 is the yes); on a step it picks the row.
    const asking = state.phase === "running" && state.liveAsk !== undefined;
    launcher = drawSteps(ui, state, columns, { ...(chord ? { chord } : {}), ...(backlog === null ? { backlog } : {}), onBacklog: () => void saveToBacklog($), onPick: (index) => void launcherEvent($, asking ? { type: "liveAnswer", yes: index === 0 } : { type: "flow", event: { type: "pickAt", index } }) }) as RenderElement;
  } else if (state.phase === "menu") {
    const highlight = Math.min(state.highlight, rows.length - 1);
    launcher = drawMenu(ui, rows, highlight, (row, index) => void launcherEvent($, { type: "pick", row, index }), chord) as RenderElement;
  }
  if (notices.length === 0) return launcher;
  // Notices stay visible beside a launcher opened while a task was starting, so their 30 s are all seen.
  const shown = notices.map((n, index) => drawNotice(ui, n.text, () => void dismissNotice($, n.id), index === 0 ? "launcher:notice" : `launcher:notice:${n.id}`) as RenderElement);
  if (launcher === null && shown.length === 1) return shown[0] ?? null;
  return ui.Box({ key: "launcher:with-notice", flexDirection: "column", children: launcher === null ? shown : [...shown, launcher] }) as RenderElement;
}

/** Whether the launcher takes a key pressed at the prompt. Answers within the engine's 50 ms. */
export async function launcherKey($: EngineInterface, e: PromptKey, backlog?: BacklogKey): Promise<boolean> {
  const decision = decideKey(state, e, rows, backlog);
  // The intent lasts only until the next key that is not a submit key.
  if (decision?.event?.type !== "submitSteps") backlogIntent = false;
  if (!decision) return false;
  if (decision.whenPromptEmpty) {
    const typed = (await $.prompt.read()).text;
    // Back from the steps leaves its description in the box: the menu's keys still work over exactly that.
    const kept = state.phase === "menu" ? state.draft : undefined;
    if (typed !== "" && typed !== kept) return false;
  }
  let event = decision.event;
  if (event?.type === "flow" && event.event.type === "back" && state.phase === "steps") {
    // Esc past the first step goes back to Task type: what was typed stays in the box, and the menu remembers it is there.
    const text = (await $.prompt.read().catch(() => null))?.text ?? "";
    if (text.trim() !== "") event = { ...event, draft: text };
  }
  if (decision.withPromptText && (event?.type === "submitSteps")) {
    const { text } = await $.prompt.read();
    // An attached image cannot travel with a description: the key is taken, the box left as it is.
    if (hasImageChip(text)) {
      $.ui.toast(IMAGE_REFUSED);
      return true;
    }
    // Text the launcher itself put in the box is the description even if it reads as a command.
    if (!takesPromptText(text) && text.trim() !== prefilled) {
      // Only the submission expands a collapsed paste, so ctrl+q remembers its intent for that submission.
      if (event.type === "submitSteps" && event.when === "backlog" && !isSlashCommand(text)) {
        backlogIntent = true;
        $.ui.toast(PASTE_BACKLOG);
        return true;
      }
      return false;
    }
    event = { ...event, words: text, composer: text };
  }
  if (event) await launcherEvent($, event);
  return decision.take;
}

/**
 * The `ctrl+x a`, `ctrl+x m` and `ctrl+x w` chords cycled the old slots. The step launcher has no
 * slot row: Model (with its Effort) and After work are steps, changed with the arrow keys, so a chord
 * only says where those keys are. The chords themselves go with the shortcut table's own cleanup.
 */
export async function cycleChipSlot(_$: EngineInterface, _slot: ChipSlot, openKey = "ctrl+x d"): Promise<string | null> {
  if (state.phase === "steps") return CHORD_IN_STEPS;
  return state.phase === "running" ? LAUNCHER_BUSY : `Open a task first: ${openKey}, then pick a kind.`;
}

/**
 * A prompt submitted while the launcher is up. The menu's Enter is taken at the key, before any
 * submission, so this is the rest: a collapsed paste, which only the submission expands, or a submit
 * that did not come from Enter. The launcher takes it as the task's description and the prompt does not
 * enter; the engine shows the answer's line after `Prompt dropped by a hook:`, so it says what
 * happened rather than reading as a failure. Otherwise it is the person chatting.
 */
export async function launcherSubmit($: EngineInterface, text: string): Promise<{ drop: string } | null> {
  if (state.phase === "steps" && state.flow.at === "prompt") {
    if (hasImageChip(text)) return { drop: IMAGE_REFUSED };
    const composer = (await $.prompt.read().catch(() => null))?.text;
    const when = backlogIntent ? "backlog" : "now";
    backlogIntent = false;
    await launcherEvent($, { type: "submitSteps", when, words: text, ...(composer === undefined ? {} : { composer }) });
    const after: LauncherState = state;
    return { drop: after.phase === "steps" && after.flow.error ? after.flow.error : CHIP_TAKEN };
  }
  if (state.phase === "running") return { drop: CHIP_BUSY };
  if (state.phase === "menu" || state.phase === "waiting") await launcherEvent($, { type: "typed" });
  return null;
}

/**
 * Registers the session again and returns the daemon's refusal as a line, or `null` when it answered.
 * Headless mode off is the daemon's disabled 404 here. `/mission-control-dispatch` runs this before
 * every argument, the inbox words included, because it is behind Headless mode alone.
 */
export async function headlessRefusal(): Promise<string | null> {
  if (!wiring) return LAUNCHER_UNAVAILABLE;
  const mine = generation;
  const answer = await wiring.register();
  if (mine !== generation) return LAUNCHER_UNAVAILABLE;
  return answer.kind === "ok" ? null : registrationFailedLine(answer);
}

/**
 * `/mission-control-dispatch` opening the menu, or a kind's steps, at any point in the session. The flag is
 * read fresh from a registration first, because flags apply live: with Headless mode off the
 * person is told so and nothing is drawn. Returns the line to show, or `null` once the launcher is up.
 */
export async function summonLauncher(
  $: EngineInterface,
  request: { kind?: TaskKind; words?: string },
  /** `/mission-control-dispatch` skips the flag check: an older daemon answers `launcherMenu` from a flag of its own. */
  options: { requireLauncherFlag?: boolean } = {},
): Promise<string | null> {
  if (!wiring) return LAUNCHER_UNAVAILABLE;
  if (chipOwnsKeys(state)) return LAUNCHER_BUSY;
  const mine = generation;
  const answer = await wiring.register();
  if (mine !== generation) return LAUNCHER_UNAVAILABLE;
  if (answer.kind !== "ok") return registrationFailedLine(answer);
  if (options.requireLauncherFlag !== false && answer.value.launcherMenu !== true) return LAUNCHER_FLAG_OFF;
  // The registration took a moment: the person may have opened the steps meanwhile.
  if (chipOwnsKeys(state)) return LAUNCHER_BUSY;
  await launcherEvent($, { type: "summon", kind: request.kind, words: request.words, skipsLauncherFlag: options.requireLauncherFlag === false });
  return null;
}

/**
 * The `ctrl+x d` shortcut: the menu while it is not up, and closed again while it is up untouched,
 * as typing closes it for Just chat. The steps already hold the person's choices, so it is left for
 * Esc, and `summonLauncher` says the launcher is busy.
 */
export async function toggleLauncher($: EngineInterface, options: { requireLauncherFlag?: boolean } = {}): Promise<string | null> {
  if (state.phase === "menu") {
    await launcherEvent($, { type: "typed" });
    return null;
  }
  return summonLauncher($, {}, options);
}

/** Whether a task being filed is waiting on the person's answer about Live delivery. */
const asksAboutLive = (): boolean => state.phase === "running" && state.liveAsk !== undefined;

/** Whether the launcher is on screen as a screen of its own: the menu, a task's steps or the Live delivery question. */
export function launcherUp(): boolean {
  return state.phase === "menu" || state.phase === "steps" || asksAboutLive();
}

/** Whether a task is being created with nothing to answer: the launcher's line is up and Esc has no level to go back to. */
export function launcherFiling(): boolean {
  return state.phase === "running" && state.liveAsk === undefined;
}

/**
 * Closes the menu or the steps, as another screen's combination does. A pending Live delivery question
 * is answered no first, which turns nothing on and puts the words back in the box. A task already
 * being filed is left to finish.
 */
export async function closeLauncher($: EngineInterface): Promise<void> {
  if (asksAboutLive()) await launcherEvent($, { type: "liveAnswer", yes: false });
  if (launcherUp()) await launcherEvent($, { type: "ended" });
}

/**
 * Whether the start dialog is open or about to open: a fresh start awaiting the daemon, the menu, the
 * steps or a filing under way. The agent setup row waits for it to close (`repo-setup.ts`).
 */
export function launcherOpen(): boolean {
  return state.phase !== "hidden";
}

/** Whether the launcher's menu is up, untouched: what the banner's launcher toggle would close. */
export function launcherMenuUp(): boolean {
  return state.phase === "menu";
}

/**
 * What Mission Control added to a worker's launch, as the daemon read it for this home session, or
 * `null` when it cannot be read (no session wired, the daemon down, a refusal, an answer this build
 * cannot parse). The band then adds nothing.
 */
export async function workerLaunchSections($: EngineInterface, workerSessionId: string): Promise<HomeDispatchLaunchContextSection[] | null> {
  if (!wiring) return null;
  const fetcher = await createDaemonFetcher($);
  const reply = await fetchWorkerLaunchContext(fetcher, { workerSessionId, sessionId: wiring.session.sessionId });
  return reply.kind === "ok" ? reply.value.sections : null;
}
