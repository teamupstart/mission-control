import { atom, read, update } from "claude-code";
import type { EngineInterface, RenderElement } from "claude-code";
import type { HomeDispatchLaunchContextSection, HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import type { ChipSlot } from "@shared/headless-shortcuts.ts";
import { launcherMenuRows } from "@shared/launcher-menu.ts";
import type { TaskKind } from "@shared/types.ts";
import { fetchLauncherChoices, fetchLauncherRepos, fetchRunProgress, fetchWorkerLaunchContext, postLauncherTrust, postRun, type DaemonResult, type RunReceipt } from "../../mod/client.ts";
import { launcherKindLabel } from "@shared/launcher-menu.ts";
import { NO_REPOS_LINE, MAY_HAVE_LANDED, failedNotice, liveFailedLine, runningNotice, savedLine, savingLine, startedLine, startingLine, stillStartingNotice, trustedLine } from "@shared/launcher-wording.ts";
import { drawNotice, drawSteps } from "./launcher-steps-draw.ts";
import { afterWorkNeedsLive, concernedStep, needsLiveAsk, repoChosen, runRequest, type StepFlow, type StepId } from "./launcher-steps.ts";
import { readLaunchContextNow, recordWorkerSession } from "./launch-band.ts";
import { confirmDraft, type FlowSession } from "../../mod/flows/routes.ts";
import { createDaemonFetcher, type DaemonFetcher } from "./daemon.ts";
import { LAUNCHER_BUSY, LAUNCHER_FLAG_OFF, LAUNCHER_UNAVAILABLE, registrationFailedLine } from "./launcher-command.ts";
import { CHIP_BUSY, CHIP_TAKEN, drawChip, drawMenu, type LauncherElements } from "./launcher-draw.ts";
import { HIDDEN, TOOL_BUSY, chipOwnsKeys, decideKey, hasImageChip, initialState, isSlashCommand, step, takesPromptText, type LauncherEvent, type LauncherState, type PromptKey, type TaskProposal } from "./launcher-model.ts";
import { EMPTY_CARD_STATE, cardModel, cardStateOf, drawCard, withCall, withProposal, withToggled, type CallRecord, type CardElements, type ProposalRecord } from "./launcher-card.ts";
import { claimConfirmTarget, registerConfirmTarget } from "./confirm-target.ts";
import { NEEDS_REPO_TOOL_LINE, OPTIONS_UNAVAILABLE, fetchChipFacts, fileTask, type Filed, type RefusalAudience } from "./launcher-routes.ts";
import {
  LAUNCHER_TOOL,
  LAUNCHER_TOOL_DESCRIPTION,
  LAUNCHER_TOOL_SCHEMA,
  NEEDS_BRIEF,
  confirmCodeFrom,
  confirmRefusal,
  confirmationText,
  isPersonReply,
  proposalAfterWork,
  proposalFrom,
  proposalRepo,
  resolveAfterWork,
  resolveLaunchPick,
  type PendingProposal,
  type SubmittedPrompt,
} from "./launcher-tool.ts";

/**
 * The launcher's wiring: the state machine in `launcher-model.ts` driven by engine events, its
 * effects carried out against the daemon and the engine, and its trees from `launcher-draw.ts`
 * placed in the band and the picker pane. `register.ts` calls these from its hooks.
 *
 * Every function handed `$` is declared at the top of the module, as the engine requires.
 */

/** Bumped on every change, so the band and the picker redraw. */
const launcherAtom = atom({ plugin: "mission-controller", key: "launcher" } as const, 0, { shape: "launcher-1" });

/** What the `start_dispatch` rows know: proposals by code, calls by id, and which briefs are open. */
const cardAtom = atom({ plugin: "mission-controller", key: "dispatch-card" } as const, EMPTY_CARD_STATE, { shape: "dispatch-card-1" });

/** Said when a chip's description holds an attached image, which Mission Control cannot take. */
export const PASTE_BACKLOG = "The pasted text is saved to the backlog when you press Enter.";
export const IMAGE_REFUSED = "A task description is text only. Remove the attached image, then press Enter.";
/** How long a fresh start waits for the daemon before the menu gives its moment up. */
export const MENU_WAIT_MS = 1500;
export const LAUNCHER_TOOL_ID = `mcp__mission-controller__${LAUNCHER_TOOL}`;
/** The chip's line when the daemon could not say whether the preview is still on, so nothing was filed. */
const PREVIEW_UNCONFIRMED = "Mission Control could not confirm the launcher is still on, so nothing was filed. Press Enter to try again.";
/** Said to Claude in the same case: the proposal stays, so the call can be repeated. */
const PREVIEW_UNCONFIRMED_TOOL = "Mission Control could not confirm the launcher preview is still on, so nothing was created. Make the confirm call again, or tell the person to check Mission Control.";
/** Said to Claude when the proposal went away while the flag was being checked. */
const CONFIRM_UNKNOWN_AFTER_CHECK = "That proposal is no longer pending. Make the first call again and ask the person to confirm it. Nothing was created.";
/** Said to Claude when the preview is turned off after the tool was registered. */
export const TOOL_OFF = "The Mission Control launcher preview is turned off, so nothing was created. Tell the person it can be turned on in Mission Control under Settings > Feature flags.";
export const TOOL_UNAVAILABLE = "Mission Control is not connected in this session, so nothing was created.";
/** Said to Claude when the session ended or swapped while its confirmed task was being filed. */
export const TOOL_ENDED = "The session changed before Mission Control answered, so whether the task was created is unknown. Tell the person to check Mission Control.";

export interface LauncherWiring {
  fetcher: DaemonFetcher;
  session: FlowSession;
  /** Registers the session with the daemon (shared with the poller and the inbox); its answer carries the flag. */
  register: () => Promise<DaemonResult<HomeSessionRegistrationAnswer>>;
}

let wiring: LauncherWiring | null = null;
let state: LauncherState = HIDDEN;
/** The repository the daemon resolved for this session, by its folder name. */
let repoName: string | null = null;
/** The daemon answered that the session is outside any repository, so a tool filing needs a repo named. */
let outsideRepo = false;
/** The menu's rows: fixed for the life of the mod, since they are the offered kinds and Just chat. */
const rows = launcherMenuRows();
let toolRegistered = false;
/** The daemon's latest answer: the flag is on. The tool stays registered for the session, but only works while this holds. */
let toolEnabled = false;
/** The daemon's latest answer: the tool-call card preview is on. Off, every row draws as Claude Code does. */
let cardEnabled = false;
/** The text the launcher put in the box itself (`/mission-dispatch {kind} {words}`, a restored refusal): Enter files it even when it reads as a slash command. */
let prefilled: string | null = null;
/** ctrl+q was pressed over a collapsed paste: the submission that expands it files to the backlog. */
let backlogIntent = false;
/** Claude's latest `start_dispatch` proposal, until it is confirmed or replaced. */
let pending: PendingProposal | null = null;
let proposals = 0;
// A proposal made by another tool takes the confirmation target: the person's next yes is for that one only.
registerConfirmTarget("task", () => {
  pending = null;
});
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
/** Said when a chord that cycled the chip's slots is pressed over the step launcher, which has arrow keys on those steps. */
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
  repoName = null;
  outsideRepo = false;
  stepsLoading = null;
  pending = null;
  prefilled = null;
  backlogIntent = false;
}

/** Every registration answer passes here; only the first one a waiting launcher sees decides the menu. */
export async function launcherRegistered($: EngineInterface, answer: HomeSessionRegistrationAnswer): Promise<void> {
  if (!wiring) return;
  repoName = answer.repoRoot ? (answer.repoRoot.split("/").filter(Boolean).at(-1) ?? null) : null;
  outsideRepo = !answer.repoRoot;
  const wasEnabled = toolEnabled;
  toolEnabled = answer.launcherMenu === true;
  // A row already on screen redraws, so a band read earlier goes away when Headless mode is turned off.
  if (wasEnabled !== toolEnabled) $.ui.invalidate("ui.render");
  cardEnabled = answer.dispatchCard === true;
  // The preview was turned off under an open menu or chip: they close, so Enter cannot file a task. The
  // description stays in the box (a chip's draft is dropped, the words are the person's to keep); a
  // filing already under way finishes.
  // What `/mission-control-dispatch` opened bypasses the flag (it is behind Headless mode alone), so it stays open:
  // the steps, and the menu (Task type) it opens. Filing still checks the flag itself.
  const bypassed = (state.phase === "steps" && state.flow.skipsLauncherFlag === true) || (state.phase === "menu" && state.skipsLauncherFlag === true);
  if (!toolEnabled && !bypassed && (state.phase === "menu" || state.phase === "steps")) await launcherEvent($, { type: "ended" });
  // The preview was turned off: a proposal Claude made while it was on can no longer be confirmed.
  if (!toolEnabled) pending = null;
  if (answer.launcherMenu === true && !toolRegistered) {
    toolRegistered = true;
    await $.tool.register({ name: LAUNCHER_TOOL, description: LAUNCHER_TOOL_DESCRIPTION, inputSchema: LAUNCHER_TOOL_SCHEMA })
      .catch((error: unknown) => {
        toolRegistered = false;
        $.ui.log(`mission-controller: could not register ${LAUNCHER_TOOL}: ${error instanceof Error ? error.message : String(error)}`, { to: "debug" });
      });
  }
  await launcherEvent($, { type: "registered", offered: answer.offerLauncher && answer.launcherMenu === true });
}

/** Whether Claude has `start_dispatch` in this session: the flag was on when the daemon answered. */
export function launcherToolReady(): boolean {
  return toolRegistered && toolEnabled && wiring !== null;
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
      case "dropDraft":
        if (wiring) void confirmDraft(wiring.fetcher, wiring.session, effect.draftId, "cancel").catch(() => undefined);
        break;
      case "fillPrompt":
        prefilled = effect.text.trim();
        // Awaited: a refusal about the repository opens Task details at once, which lifts the box's text out.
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
 * session, and reports how it went. The preview flag is asked for first, as the chip's filing did,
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
 * Files the task through `fetcher` and tells the state machine how it went: the one path the menu chip
 * and Claude's confirm share. Returns the line, or `null` when the session changed before the daemon answered.
 */
async function fileAndReport($: EngineInterface, fetcher: DaemonFetcher, session: FlowSession, task: TaskProposal, words: string, draftId: string | undefined, audience: RefusalAudience, settled?: (ok: boolean, started: boolean, workerSessionId?: string) => void): Promise<string | null> {
  const mine = generation;
  const progressed = (line: string): void => {
    if (mine === generation) void launcherEvent($, { type: "progress", line });
  };
  // The daemon calls stop at the session's end: a draft created while the conversation changed is never confirmed.
  const live = { ...session, live: () => mine === generation };
  const filed: Filed = await fileTask(fetcher, live, task, words, draftId, progressed, audience).catch((error: unknown) => ({
    ok: false as const,
    line: `Mission Control could not file the task: ${error instanceof Error ? error.message : String(error)}`,
  }));
  if (mine !== generation) return null;
  settled?.(filed.ok, filed.ok && filed.started, filed.ok ? filed.workerSessionId : undefined);
  await launcherEvent($, filed.ok
    ? { type: "filed", line: filed.line }
    : { type: "refused", line: filed.line, ...(filed.draftId === undefined ? {} : { draftId: filed.draftId }), ...(filed.repo ? { repo: true as const } : {}) });
  return filed.line;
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
export async function renderLauncherBand($: EngineInterface, ui: LauncherElements, columns = 100): Promise<RenderElement | null> {
  await read($, launcherAtom);
  let launcher: RenderElement | null = null;
  if (state.phase === "steps" || state.phase === "running") {
    // A row pressed on the Live delivery question answers it (row 0 is the yes); on a step it picks the row.
    const asking = state.phase === "running" && state.liveAsk !== undefined;
    launcher = drawSteps(ui, state, columns, { onBacklog: () => void saveToBacklog($), onPick: (index) => void launcherEvent($, asking ? { type: "liveAnswer", yes: index === 0 } : { type: "flow", event: { type: "pickAt", index } }) }) as RenderElement;
  } else if (state.phase === "menu") {
    const highlight = Math.min(state.highlight, rows.length - 1);
    launcher = drawMenu(ui, rows, highlight, (row, index) => void launcherEvent($, { type: "pick", row, index })) as RenderElement;
  } else if (state.phase === "filing") {
    launcher = drawChip(ui, state, repoName) as RenderElement;
  }
  if (notices.length === 0) return launcher;
  // Notices stay visible beside a launcher opened while a task was starting, so their 30 s are all seen.
  const shown = notices.map((n, index) => drawNotice(ui, n.text, () => void dismissNotice($, n.id), index === 0 ? "launcher:notice" : `launcher:notice:${n.id}`) as RenderElement);
  if (launcher === null && shown.length === 1) return shown[0] ?? null;
  return ui.Box({ key: "launcher:with-notice", flexDirection: "column", children: launcher === null ? shown : [...shown, launcher] }) as RenderElement;
}

/** Whether the launcher takes a key pressed at the prompt. Answers within the engine's 50 ms. */
export async function launcherKey($: EngineInterface, e: PromptKey): Promise<boolean> {
  const decision = decideKey(state, e, rows);
  // The intent lasts only until the next key that is not a submit key.
  if (decision?.event?.type !== "submitSteps") backlogIntent = false;
  if (!decision) return false;
  if (decision.whenPromptEmpty) {
    const typed = (await $.prompt.read()).text;
    // Back from a chip leaves its description in the box: the menu's keys still work over exactly that.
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
 * The `ctrl+x a`, `ctrl+x m` and `ctrl+x w` chords cycled the old chip's slots. The step launcher has no
 * slot row: Model (with its Effort) and After work are steps, changed with the arrow keys, so a chord
 * only says where those keys are. The chords themselves go with the shortcut table's own cleanup.
 */
export async function cycleChipSlot(_$: EngineInterface, _slot: ChipSlot): Promise<string | null> {
  if (state.phase === "steps") return CHORD_IN_STEPS;
  return state.phase === "filing" || state.phase === "running" ? LAUNCHER_BUSY : "Open a task first: ctrl+x d, then pick a kind.";
}

/**
 * A prompt submitted while the launcher is up. A menu chip's Enter is taken at the key, before any
 * submission, so this is the rest: a collapsed paste, which only the submission expands, or a submit
 * that did not come from Enter. The chip takes it as the task's description and the prompt does not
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
  if (state.phase === "filing" || state.phase === "running") return { drop: CHIP_BUSY };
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
 * `/mission-dispatch` opening the menu, or a kind's chip, at any point in the session. The flag is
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
  // The registration took a moment: Claude may have opened a chip meanwhile.
  if (chipOwnsKeys(state)) return LAUNCHER_BUSY;
  await launcherEvent($, { type: "summon", kind: request.kind, words: request.words, skipsLauncherFlag: options.requireLauncherFlag === false });
  return null;
}

/**
 * The `ctrl+x d` shortcut: the menu while it is not up, and closed again while it is up untouched,
 * as typing closes it for Just chat. A chip already holds the person's choices, so it is left for
 * Esc, and `summonLauncher` says the launcher is busy.
 */
export async function toggleLauncher($: EngineInterface): Promise<string | null> {
  if (state.phase === "menu") {
    await launcherEvent($, { type: "typed" });
    return null;
  }
  return summonLauncher($, {});
}

/**
 * A prompt the person submitted. Their own message after a proposal is their reply to it, which a
 * confirm needs; whether they approved or asked for a change is Claude's to read.
 */
export function launcherPromptSubmitted(prompt: SubmittedPrompt): void {
  if (pending && isPersonReply(prompt)) pending.replied = true;
}

/**
 * Claude's `start_dispatch` call. A first call proposes and answers at once with the summary Claude
 * tells the person; a confirm files the proposal the person replied to, inside the call, and answers
 * with the receipt. Neither waits on the person: the engine ends a `tool.run` hook that holds a call
 * past its budget. The daemon is reached through this hook's own `$`, so its requests are this call's
 * waits, which the engine does not count against the budget.
 */
export async function launcherTool($: EngineInterface, input: Record<string, unknown>): Promise<string> {
  if (!wiring) return TOOL_UNAVAILABLE;
  if (!toolEnabled) return TOOL_OFF;
  const code = confirmCodeFrom(input);
  const run = code === undefined ? await proposeTask($, wiring, input) : await confirmTask($, wiring, code);
  await recordCall($, input, run.call, run.proposal);
  // A started task is recorded even when the daemon named no session, so it is still the newest one.
  if (run.call.type === "confirmed" && run.call.ok && run.call.started) {
    await recordWorker($, input, run.workerSessionId ?? "");
    // Read what was added while the call is still running, so the row's first completed draw has its band.
    if (run.workerSessionId) await readLaunchContextNow($, run.workerSessionId, (id) => workerLaunchSections($, id));
  }
  return run.text;
}

/** What one call answered, and what the transcript row needs to know about it. */
interface ToolRun {
  text: string;
  call: CallRecord;
  proposal?: { code: string; record: ProposalRecord };
  /** The started task's worker session, as the daemon named it in the confirm result. */
  workerSessionId?: string;
}

const refusedRun = (text: string): ToolRun => ({ text, call: { type: "refused", line: text } });

/**
 * Notes the call for its transcript row: display only, so a failure here never reaches the call. Kept
 * only while the card preview is on, so with it off nothing is recorded and no row changes.
 */
async function recordCall($: EngineInterface, input: Record<string, unknown>, call: CallRecord, proposal: ToolRun["proposal"]): Promise<void> {
  const id = typeof input.tool_use_id === "string" ? input.tool_use_id : "";
  if (!cardEnabled || id === "") return;
  await update($, cardAtom, (stored) => {
    const card = cardStateOf(stored);
    return withCall(proposal ? withProposal(card, proposal.code, proposal.record) : card, id, call);
  }).catch(() => undefined);
}

/** Notes which worker session a started task got, for the "Added by Mission Control" band under its row. Display only. */
async function recordWorker($: EngineInterface, input: Record<string, unknown>, workerSessionId: string): Promise<void> {
  await recordWorkerSession($, typeof input.tool_use_id === "string" ? input.tool_use_id : "", workerSessionId);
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

async function proposeTask($: EngineInterface, current: LauncherWiring, input: Record<string, unknown>): Promise<ToolRun> {
  const proposal = proposalFrom(input);
  if (!proposal) return refusedRun(NEEDS_BRIEF);
  const fetcher = await createDaemonFetcher($);
  const offered = await fetchChipFacts(fetcher, current.session, proposal.kind).catch(() => null);
  if (offered === null) return refusedRun(OPTIONS_UNAVAILABLE);
  const resolved = resolveAfterWork(input.afterWork, proposal.kind, offered);
  if ("refusal" in resolved) return refusedRun(resolved.refusal);
  // Agent and model are checked here, in the first call, against what the chip offers.
  const pick = resolveLaunchPick(input.agent, input.model, offered);
  if ("refusal" in pick) return refusedRun(pick.refusal);
  const task: TaskProposal = { ...proposal, afterWork: resolved.afterWork, ...(pick.agent ? { agent: pick.agent } : {}), ...(pick.model ? { model: pick.model } : {}) };
  proposals += 1;
  // A new proposal replaces the last: only the latest code files, and only after a reply to it.
  pending = { code: `mc-${proposals}`, task, replied: false };
  claimConfirmTarget("task");
  const text = confirmationText(task, offered, repoName, pending.code);
  const record: ProposalRecord = { kind: task.kind, title: task.title ?? null, intent: task.when, repo: proposalRepo(task, offered, repoName), afterWork: proposalAfterWork(task, offered) };
  return { text, call: { type: "proposed", code: pending.code }, proposal: { code: pending.code, record } };
}

async function confirmTask($: EngineInterface, current: LauncherWiring, code: string): Promise<ToolRun> {
  const refused = confirmRefusal(pending, code);
  if (refused !== null) return refusedRun(refused);
  if (chipOwnsKeys(state)) return refusedRun(TOOL_BUSY);
  const task = pending!.task;
  if (task.repo === null && outsideRepo) return refusedRun(NEEDS_REPO_TOOL_LINE);
  // The proposal was made while the preview was on; whether it still is is the daemon's to say now.
  const live = await previewState(current);
  if (live === "off") return refusedRun(TOOL_OFF);
  if (live === "unknown") return refusedRun(PREVIEW_UNCONFIRMED_TOOL);
  if (pending === null || pending.code !== code) return refusedRun(CONFIRM_UNKNOWN_AFTER_CHECK);
  pending = null;
  const mine = generation;
  await launcherEvent($, { type: "toolFiling", task });
  const fetcher = await createDaemonFetcher($);
  // The session may have ended while the fetcher was made: nothing is filed for a session that is gone.
  if (mine !== generation) return refusedRun(TOOL_ENDED);
  let ok = false;
  let started = false;
  let workerSessionId: string | undefined;
  const line = await fileAndReport($, fetcher, current.session, task, task.words ?? "", undefined, "tool", (filed, wasStarted, worker) => {
    ok = filed;
    started = wasStarted;
    workerSessionId = worker;
  });
  return line === null ? refusedRun(TOOL_ENDED) : { text: line, call: { type: "confirmed", code, ok, started, line }, ...(workerSessionId ? { workerSessionId } : {}) };
}

/** The preview is on: `start_dispatch` rows draw as a card. */
export function launcherCardOn(): boolean {
  return cardEnabled;
}

/**
 * A `start_dispatch` row as a card, or `null` to draw it as Claude Code does: the preview is off, the
 * row is drawn in full (ctrl+o, `--verbose`), or what it holds is not what the card reads.
 */
export async function renderToolCard($: EngineInterface, ui: CardElements, row: ToolCardRow): Promise<RenderElement | null> {
  if (!cardEnabled) return null;
  const card = cardStateOf(await read($, cardAtom));
  const model = cardModel(row, card);
  if (model === null) return null;
  return drawCard(ui, model, card.open.includes(row.toolUseId), () => void toggleCard($, row.toolUseId)) as RenderElement;
}

/** The row parts the card reads, as `ToolUse` gives them. */
export type ToolCardRow = Parameters<typeof cardModel>[0];

async function toggleCard($: EngineInterface, toolUseId: string): Promise<void> {
  await update($, cardAtom, (stored) => withToggled(cardStateOf(stored), toolUseId));
}
