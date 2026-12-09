import { atom, read, update } from "claude-code";
import type { EngineInterface, PromptBox, RenderElement } from "claude-code";
import type { HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { launcherMenuRows } from "@shared/launcher-menu.ts";
import type { TaskKind } from "@shared/types.ts";
import { fetchLaunchContext, type DaemonResult } from "../../mod/client.ts";
import { confirmDraft, type FlowSession } from "../../mod/flows/routes.ts";
import { createDaemonFetcher, type DaemonFetcher } from "./daemon.ts";
import { drawLaunchToolRow, homeSummaryLine, waitForLaunch, type LaunchSummary, type SummaryElements } from "./launch-summary.ts";
import { LAUNCHER_BUSY, LAUNCHER_FLAG_OFF, LAUNCHER_UNAVAILABLE, registrationFailedLine } from "./launcher-command.ts";
import { CHIP_BUSY, CHIP_TAKEN, PICKER_FAILED, PICKER_TITLE, drawChip, drawMenu, drawPicker, pickerFields, repoEntryFor, type LauncherElements, type PickerField } from "./launcher-draw.ts";
import { HIDDEN, TOOL_BUSY, canParkPrompt, chipOwnsKeys, decideKey, initialState, step, takesPromptText, type LauncherEvent, type LauncherState, type PromptKey, type TaskProposal } from "./launcher-model.ts";
import { NEEDS_REPO_TOOL_LINE, NO_FACTS, OPTIONS_UNAVAILABLE, fetchChipFacts, fileTask, loadChipFacts, type ChipFacts, type Filed } from "./launcher-routes.ts";
import {
  LAUNCHER_TOOL,
  LAUNCHER_TOOL_DESCRIPTION,
  LAUNCHER_TOOL_SCHEMA,
  NEEDS_BRIEF,
  confirmCodeFrom,
  confirmRefusal,
  confirmationText,
  isPersonReply,
  proposalFrom,
  resolveAfterWork,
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

/** Bumped on every change, so the band, the picker and a confirmed call's tool row redraw. */
const launcherAtom = atom({ plugin: "mission-controller", key: "launcher" } as const, 0, { shape: "launcher-1" });

export const PICKER_PANE_ID = "mission-controller-task";
/** How long a fresh start waits for the daemon before the menu gives its moment up. */
export const MENU_WAIT_MS = 1500;
export const LAUNCHER_TOOL_ID = `mcp__mission-controller__${LAUNCHER_TOOL}`;
export const TOOL_UNAVAILABLE = "Mission Control is not connected in this session, so nothing was created.";
/** Said to Claude when the session ended or swapped while its confirmed task was being filed. */
export const TOOL_ENDED = "The session changed before Mission Control answered, so whether the task was created is unknown. Tell the person to check Mission Control.";

export interface LauncherWiring {
  fetcher: DaemonFetcher;
  session: FlowSession;
  /** Registers the session with the daemon (shared with the poller and the inbox); its answer carries the flag. */
  register: () => Promise<DaemonResult<HomeSessionRegistrationAnswer>>;
  /** Where to read a started task's launch sections, as the chip's summary line ends (`readHint`). */
  readHint: (taskId: string) => Promise<string>;
}

let wiring: LauncherWiring | null = null;
let state: LauncherState = HIDDEN;
/** The repository the daemon resolved for this session, by its folder name. */
let repoName: string | null = null;
/** The daemon answered that the session is outside any repository, so the picker offers a typed one. */
let outsideRepo = false;
let facts: ChipFacts = NO_FACTS;
let factsKind: string | null = null;
/** The menu's rows: fixed for the life of the mod, since they are the offered kinds and Just chat. */
const rows = launcherMenuRows();
let toolRegistered = false;
/** Claude's latest `start_dispatch` proposal, until it is confirmed or replaced. */
let pending: PendingProposal | null = null;
let proposals = 0;
let waitTimer: { cancel: () => void } | null = null;
let pickerOpen = false;
/**
 * The draft the prompt box held when Task details opened. The engine gives a pane the keyboard only
 * over an empty composer, so the draft is lifted out while the pane is up and written back when it
 * closes; the chip quotes it meanwhile so it never looks lost.
 */
let parked: PromptBox | null = null;
/** Each start or stop makes the work of the one before it stale. */
let generation = 0;
/**
 * Each confirmed `start_dispatch` call's launch summary, by its tool use id, which the tool row's
 * render reads. Only the latest few are kept: an older row draws as the engine draws it.
 */
const toolSummaries = new Map<string, LaunchSummary>();
const TOOL_SUMMARIES_KEPT = 20;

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
  waitTimer?.cancel();
  waitTimer = null;
  wiring = null;
  state = HIDDEN;
  repoName = null;
  outsideRepo = false;
  facts = NO_FACTS;
  factsKind = null;
  pending = null;
  toolSummaries.clear();
  await syncPicker($);
}

/** Every registration answer passes here; only the first one a waiting launcher sees decides the menu. */
export async function launcherRegistered($: EngineInterface, answer: HomeSessionRegistrationAnswer): Promise<void> {
  if (!wiring) return;
  repoName = answer.repoRoot ? (answer.repoRoot.split("/").filter(Boolean).at(-1) ?? null) : null;
  outsideRepo = !answer.repoRoot;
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
  return toolRegistered && wiring !== null;
}

/** Runs one event through the state machine and carries out what it asks. */
export async function launcherEvent($: EngineInterface, event: LauncherEvent): Promise<void> {
  const result = step(state, event);
  state = result.state;
  for (const effect of result.effects) {
    switch (effect.type) {
      case "file":
        void fileInBackground($, effect.task, effect.words, effect.draftId);
        break;
      case "dropDraft":
        if (wiring) void confirmDraft(wiring.fetcher, wiring.session, effect.draftId, "cancel").catch(() => undefined);
        break;
      case "fillPrompt":
        void $.prompt.fill({ text: effect.text, mode: "replace" }).catch(() => undefined);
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
  ensureFacts($);
  await syncPicker($);
  await redraw($);
}

async function fileInBackground($: EngineInterface, task: Parameters<typeof fileTask>[2], words: string, draftId: string | undefined): Promise<void> {
  if (!wiring) return;
  const mine = generation;
  const progressed = (line: string): void => {
    if (mine === generation) void launcherEvent($, { type: "progress", line });
  };
  const filed: Filed = await fileTask(wiring.fetcher, wiring.session, task, words, draftId, progressed).catch((error: unknown) => ({
    ok: false as const,
    line: `Mission Control could not file the task: ${error instanceof Error ? error.message : String(error)}`,
  }));
  if (mine !== generation) return;
  await launcherEvent($, filed.ok
    ? { type: "filed", line: filed.line }
    : { type: "refused", line: filed.line, ...(filed.draftId === undefined ? {} : { draftId: filed.draftId }) });
  // The receipt is a line in the conversation; what the task was given follows it as another.
  if (filed.ok && filed.started) void summariseChip($, filed.started);
}

/** Reads a started task's launch context for as long as `waitForLaunch` waits, in this session only. */
async function readLaunch($: EngineInterface, taskId: string): Promise<Awaited<ReturnType<typeof waitForLaunch>>> {
  const current = wiring;
  if (!current) return null;
  const mine = generation;
  return waitForLaunch(() => fetchLaunchContext(current.fetcher, { taskId, sessionId: current.session.sessionId }), {
    sleep: (ms) => new Promise((resolve) => void $.clock.after(ms, () => resolve())),
    current: () => mine === generation,
  });
}

/** A chip's task: one dim line under its receipt, once the worker has its first turn. */
async function summariseChip($: EngineInterface, taskId: string): Promise<void> {
  const current = wiring;
  const context = await readLaunch($, taskId);
  if (!context || !current || wiring !== current) return;
  const hint = await current.readHint(taskId).catch(() => null);
  if (wiring !== current || hint === null) return;
  $.ui.log(homeSummaryLine(context, hint));
}

/** A confirmed call's task: its tool row shows the summary while it is read, then what was read. */
async function summariseTool($: EngineInterface, toolUseId: string, taskId: string): Promise<void> {
  toolSummaries.set(toolUseId, "waiting");
  for (const old of [...toolSummaries.keys()].slice(0, Math.max(0, toolSummaries.size - TOOL_SUMMARIES_KEPT))) toolSummaries.delete(old);
  await redraw($);
  const mine = generation;
  const context = await readLaunch($, taskId);
  if (mine !== generation || !toolSummaries.has(toolUseId)) return;
  toolSummaries.set(toolUseId, context ?? "none");
  await redraw($);
}

/**
 * A `start_dispatch` result row: the engine's drawing (`next`) with the launch summary under it, or
 * the engine's drawing alone for a call that started nothing (a proposal, a refusal, a backlog save).
 */
export async function renderLaunchToolResult($: EngineInterface, ui: SummaryElements, toolUseId: string, expanded: boolean, receipt: () => Promise<RenderElement>): Promise<RenderElement> {
  await read($, launcherAtom);
  const summary = toolSummaries.get(toolUseId);
  const drawn = await receipt();
  return summary === undefined ? drawn : (drawLaunchToolRow(ui, drawn, summary, expanded) as RenderElement);
}

async function clearPromptIf($: EngineInterface, text: string): Promise<void> {
  const box = await $.prompt.read().catch(() => null);
  if (box && box.text.trim() === text.trim()) await $.prompt.fill({ text: "", mode: "replace" }).catch(() => undefined);
}

/** Loads what the chip and the picker offer for the chip's kind, once per kind. */
function ensureFacts($: EngineInterface): void {
  if ((state.phase !== "chip" && state.phase !== "filing") || !wiring) return;
  const kind = state.task.kind;
  if (factsKind === kind) return;
  factsKind = kind;
  facts = NO_FACTS;
  const mine = generation;
  void loadChipFacts(wiring.fetcher, wiring.session, kind).then(async (loaded) => {
    if (mine !== generation || factsKind !== kind) return;
    facts = loaded;
    await redraw($);
  }, () => undefined);
}

/** Opens or closes the picker pane to match the state. */
async function syncPicker($: EngineInterface): Promise<void> {
  const want = state.phase === "chip" && state.picker;
  if (want && !pickerOpen) {
    pickerOpen = true;
    await parkPrompt($);
    const opened = await $.ui.open({ id: PICKER_PANE_ID, title: PICKER_TITLE, focus: true, closeOnEscape: true, rows: 9 }).catch((error: unknown) => {
      $.ui.log(`mission-controller: could not open ${PICKER_PANE_ID}: ${error instanceof Error ? error.message : String(error)}`, { to: "debug" });
      return { isPlaced: false };
    });
    if (!opened.isPlaced) {
      // A refused pane is a failure, not a dismissal (v1's launcher-failed): the chip says so.
      pickerOpen = false;
      await unparkPrompt($);
      await launcherEvent($, { type: "pickerFailed", line: PICKER_FAILED });
    }
  } else if (!want && pickerOpen) {
    pickerOpen = false;
    await $.ui.close({ id: PICKER_PANE_ID }).catch(() => undefined);
    await unparkPrompt($);
  }
}

/**
 * Empties the prompt box so the engine grants Task details the keyboard, which it refuses over a
 * composer holding text. A draft that cannot be written back unchanged stays where it is.
 */
async function parkPrompt($: EngineInterface): Promise<void> {
  const box = await $.prompt.read().catch(() => null);
  if (!box || !canParkPrompt(box.text)) return;
  const emptied = await $.prompt.fill({ text: "", mode: "replace" }).catch(() => null);
  if (emptied?.isFilled) parked = box;
}

/** Writes the parked draft back, ahead of anything typed while Task details was open, caret where it was. */
async function unparkPrompt($: EngineInterface): Promise<void> {
  const box = parked;
  parked = null;
  if (!box) return;
  const typed = (await $.prompt.read().catch(() => null))?.text ?? "";
  await $.prompt.fill({ text: `${box.text}${typed}`, mode: "replace", cursor: box.cursor }).catch(() => undefined);
}

/** The person closed the picker (Esc): back to the chip. */
export async function launcherPickerClosed($: EngineInterface): Promise<void> {
  if (!pickerOpen) return;
  pickerOpen = false;
  await unparkPrompt($);
  if (state.phase === "chip" && state.picker) await launcherEvent($, { type: "cancel" });
}

/** The band's launcher tree under the banner, or `null` when nothing is drawn. */
export async function renderLauncherBand($: EngineInterface, ui: LauncherElements): Promise<RenderElement | null> {
  await read($, launcherAtom);
  if (state.phase === "menu") {
    const highlight = Math.min(state.highlight, rows.length - 1);
    return drawMenu(ui, rows, highlight, (row, index) => void launcherEvent($, { type: "pick", row, index })) as RenderElement;
  }
  if (state.phase === "chip" || state.phase === "filing") return drawChip(ui, state, facts, repoName, parked?.text ?? null) as RenderElement;
  return null;
}

/** The picker pane's tree, or `null` when the picker is not up. */
export async function renderLauncherPicker($: EngineInterface, ui: LauncherElements): Promise<RenderElement | null> {
  await read($, launcherAtom);
  if (state.phase !== "chip" || !state.picker) return null;
  const kinds = rows.flatMap((row) => (row.id === "kind" ? [{ value: row.kind, label: row.label }] : []));
  const fields = pickerFields(state.task, facts, kinds);
  const typed = repoEntryFor(state.task, facts, outsideRepo);
  return drawPicker(ui, fields, (field, value) => void launcherEdit($, field, value), typed) as RenderElement;
}

async function launcherEdit($: EngineInterface, field: PickerField["key"], value: string): Promise<void> {
  if (state.phase !== "chip") return;
  switch (field) {
    case "kind": {
      const kind = rows.find((row) => row.id === "kind" && row.kind === value);
      if (kind?.id === "kind") await launcherEvent($, { type: "edit", change: { kind: kind.kind } });
      return;
    }
    case "repo":
      // An emptied typed field gives the repository back to the daemon to resolve.
      return launcherEvent($, { type: "edit", change: { repo: value === "" ? null : value } });
    case "afterWork":
      return launcherEvent($, { type: "edit", change: { afterWork: value } });
    case "when":
      return launcherEvent($, { type: "edit", change: { when: value === "backlog" ? "backlog" : "now" } });
  }
}

/** Whether the launcher takes a key pressed at the prompt. Answers within the engine's 50 ms. */
export async function launcherKey($: EngineInterface, e: PromptKey): Promise<boolean> {
  const decision = decideKey(state, e, rows);
  if (!decision) return false;
  if (decision.whenPromptEmpty && (await $.prompt.read()).text !== "") return false;
  let event = decision.event;
  if (decision.withPromptText && event?.type === "submit") {
    const { text } = await $.prompt.read();
    if (!takesPromptText(text)) return false;
    event = { ...event, words: text };
  }
  if (event) await launcherEvent($, event);
  return decision.take;
}

/**
 * A prompt submitted while the launcher is up. A menu chip's Enter is taken at the key, before any
 * submission, so this is the rest: a collapsed paste, which only the submission expands, or a submit
 * that did not come from Enter. The chip takes it as the task's description and the prompt does not
 * enter; the engine shows the answer's line after `Prompt dropped by a hook:`, so it says what
 * happened rather than reading as a failure. Otherwise it is the person chatting.
 */
export async function launcherSubmit($: EngineInterface, text: string): Promise<{ drop: string } | null> {
  if (state.phase === "chip" && state.origin === "menu") {
    await launcherEvent($, { type: "submit", words: text });
    // Read again: the submit moved the state on.
    const after: LauncherState = state;
    return { drop: after.phase === "chip" && after.error ? after.error : CHIP_TAKEN };
  }
  if (state.phase === "filing") return { drop: CHIP_BUSY };
  if (state.phase === "menu" || state.phase === "waiting") await launcherEvent($, { type: "typed" });
  return null;
}

/**
 * `/mission-dispatch` opening the menu, or a kind's chip, at any point in the session. The flag is
 * read fresh from a registration first, because flags apply live: with `modv2-launcher` off the
 * person is told so and nothing is drawn. Returns the line to show, or `null` once the launcher is up.
 */
export async function summonLauncher($: EngineInterface, request: { kind?: TaskKind; words?: string }): Promise<string | null> {
  if (!wiring) return LAUNCHER_UNAVAILABLE;
  if (chipOwnsKeys(state)) return LAUNCHER_BUSY;
  const mine = generation;
  const answer = await wiring.register();
  if (mine !== generation) return LAUNCHER_UNAVAILABLE;
  if (answer.kind !== "ok") return registrationFailedLine(answer);
  if (answer.value.launcherMenu !== true) return LAUNCHER_FLAG_OFF;
  // The registration took a moment: Claude may have opened a chip meanwhile.
  if (chipOwnsKeys(state)) return LAUNCHER_BUSY;
  await launcherEvent($, { type: "summon", kind: request.kind, words: request.words });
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
  const code = confirmCodeFrom(input);
  const toolUseId = typeof input.tool_use_id === "string" ? input.tool_use_id : null;
  return code === undefined ? proposeTask($, wiring, input) : confirmTask($, wiring, code, toolUseId);
}

async function proposeTask($: EngineInterface, current: LauncherWiring, input: Record<string, unknown>): Promise<string> {
  const proposal = proposalFrom(input);
  if (!proposal) return NEEDS_BRIEF;
  const fetcher = await createDaemonFetcher($);
  const offered = await fetchChipFacts(fetcher, current.session, proposal.kind).catch(() => null);
  if (offered === null) return OPTIONS_UNAVAILABLE;
  const resolved = resolveAfterWork(input.afterWork, proposal.kind, offered);
  if ("refusal" in resolved) return resolved.refusal;
  const task: TaskProposal = { ...proposal, afterWork: resolved.afterWork };
  proposals += 1;
  // A new proposal replaces the last: only the latest code files, and only after a reply to it.
  pending = { code: `mc-${proposals}`, task, replied: false };
  return confirmationText(task, offered, repoName, pending.code);
}

async function confirmTask($: EngineInterface, current: LauncherWiring, code: string, toolUseId: string | null): Promise<string> {
  const refused = confirmRefusal(pending, code);
  if (refused !== null) return refused;
  if (chipOwnsKeys(state)) return TOOL_BUSY;
  const task = pending!.task;
  if (task.repo === null && outsideRepo) return NEEDS_REPO_TOOL_LINE;
  pending = null;
  const mine = generation;
  await launcherEvent($, { type: "toolFiling", task });
  const progressed = (line: string): void => {
    if (mine === generation) void launcherEvent($, { type: "progress", line });
  };
  const fetcher = await createDaemonFetcher($);
  const filed: Filed = await fileTask(fetcher, current.session, task, task.words ?? "", undefined, progressed, "tool").catch((error: unknown) => ({
    ok: false as const,
    line: `Mission Control could not file the task: ${error instanceof Error ? error.message : String(error)}`,
  }));
  if (mine !== generation) return TOOL_ENDED;
  await launcherEvent($, filed.ok
    ? { type: "filed", line: filed.line }
    : { type: "refused", line: filed.line, ...(filed.draftId === undefined ? {} : { draftId: filed.draftId }) });
  if (filed.ok && filed.started && toolUseId) void summariseTool($, toolUseId, filed.started);
  return filed.line;
}
