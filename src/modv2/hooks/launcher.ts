import { atom, read, update } from "claude-code";
import type { EngineInterface, PromptBox, RenderElement } from "claude-code";
import type { HomeDispatchLaunchContextSection, HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import type { ChipSlot } from "@shared/headless-shortcuts.ts";
import { launcherMenuRows } from "@shared/launcher-menu.ts";
import type { TaskKind } from "@shared/types.ts";
import { fetchWorkerLaunchContext, type DaemonResult } from "../../mod/client.ts";
import { readLaunchContextNow, recordWorkerSession } from "./launch-band.ts";
import { confirmDraft, type FlowSession } from "../../mod/flows/routes.ts";
import { createDaemonFetcher, type DaemonFetcher } from "./daemon.ts";
import { LAUNCHER_BUSY, LAUNCHER_FLAG_OFF, LAUNCHER_UNAVAILABLE, registrationFailedLine } from "./launcher-command.ts";
import { CHIP_BUSY, CHIP_TAKEN, PICKER_BLOCKED, PICKER_FAILED, PICKER_TITLE, chordHint, drawChip, drawMenu, drawPicker, pickerFields, repoEntryFor, type ChipControls, type LauncherElements, type PickerField } from "./launcher-draw.ts";
import { HIDDEN, TOOL_BUSY, canParkPrompt, chipOwnsKeys, decideKey, hasImageChip, initialState, kindEdit, openPickerPane, pickerBlockedByDraft, slotEdit, step, takesPromptText, type ChipChoices, type LauncherEvent, type LauncherState, type PromptKey, type TaskProposal } from "./launcher-model.ts";
import { EMPTY_CARD_STATE, cardModel, cardStateOf, drawCard, withCall, withProposal, withToggled, type CallRecord, type CardElements, type ProposalRecord } from "./launcher-card.ts";
import { SLOT_LABEL, cycledValue, slotViews } from "./launcher-slots.ts";
import { claimConfirmTarget, registerConfirmTarget } from "./confirm-target.ts";
import { readBoundChords } from "./shortcuts.ts";
import { NEEDS_REPO_TOOL_LINE, NO_FACTS, OPTIONS_UNAVAILABLE, fetchChipFacts, fileTask, type ChipFacts, type Filed, type RefusalAudience } from "./launcher-routes.ts";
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

export const PICKER_PANE_ID = "mission-controller-task";
/** Said when a chip's description holds an attached image, which Mission Control cannot take. */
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
/** The daemon answered that the session is outside any repository, so the picker offers a typed one. */
let outsideRepo = false;
let facts: ChipFacts = NO_FACTS;
let factsKind: string | null = null;
/** The kind whose options request failed: it is asked again when Task details opens, not on every event. */
let factsFailedKind: string | null = null;
/** The menu's rows: fixed for the life of the mod, since they are the offered kinds and Just chat. */
const rows = launcherMenuRows();
let toolRegistered = false;
/** The daemon's latest answer: the flag is on. The tool stays registered for the session, but only works while this holds. */
let toolEnabled = false;
/** The daemon's latest answer: the tool-call card preview is on. Off, every row draws as Claude Code does. */
let cardEnabled = false;
/** The daemon's latest answer: Headless mode is on, so the chip's hint names the chords. */
let keysOn = false;
/** The chords the person bound, read once a chip needs them; `null` until then. */
let boundChordMap: ReadonlyMap<string, string> | null = null;
/** The text the launcher put in the box itself (`/mission-dispatch {kind} {words}`, a restored refusal): Enter files it even when it reads as a slash command. */
let prefilled: string | null = null;
/** Claude's latest `start_dispatch` proposal, until it is confirmed or replaced. */
let pending: PendingProposal | null = null;
let proposals = 0;
// A proposal made by another tool takes the confirmation target: the person's next yes is for that one only.
registerConfirmTarget("task", () => {
  pending = null;
});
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
  factsFailedKind = null;
  pending = null;
  prefilled = null;
  keysOn = false;
  boundChordMap = null;
  await syncPicker($);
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
  keysOn = answer.keyboardShortcuts === true;
  if (!keysOn) boundChordMap = null;
  // The preview was turned off under an open menu or chip: they close, so Enter cannot file a task. The
  // description stays in the box (a chip's draft is dropped, the words are the person's to keep); a
  // filing already under way finishes.
  if (!toolEnabled && (state.phase === "menu" || state.phase === "chip")) await launcherEvent($, { type: "ended" });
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
      case "file":
        void fileInBackground($, effect.task, effect.words, effect.draftId);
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
  ensureFacts($);
  ensureChords($);
  await syncPicker($);
  await redraw($);
}

/** Reads the person's bound chords once a chip is up with Headless mode on, for the hint's chord line. */
function ensureChords($: EngineInterface): void {
  if (!keysOn || boundChordMap !== null || state.phase !== "chip") return;
  const mine = generation;
  boundChordMap = new Map();
  void readBoundChords($).then(async (chords) => {
    if (mine !== generation) return;
    boundChordMap = chords;
    await redraw($);
  }).catch(() => undefined);
}

/** The agent the open chip shows, which a chosen model is pinned to. */
function shownAgent(): TaskProposal["agent"] {
  return state.phase === "chip" ? slotViews(state.task, facts).agent.current as TaskProposal["agent"] : null;
}

/** The three slots as the chip stands now, for the keys. */
function chipChoices(): ChipChoices | undefined {
  return state.phase === "chip" ? slotViews(state.task, facts) : undefined;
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

async function fileInBackground($: EngineInterface, task: TaskProposal, words: string, draftId: string | undefined): Promise<void> {
  if (!wiring) return;
  const mine = generation;
  const live = await previewState(wiring);
  if (mine !== generation || !wiring) return;
  if (live !== "on" && !(live === "off" && task.skipsLauncherFlag)) {
    // Nothing is filed: the chip comes back with the reason and the description back in the box.
    await launcherEvent($, { type: "refused", line: live === "off" ? LAUNCHER_FLAG_OFF : PREVIEW_UNCONFIRMED });
    return;
  }
  await fileAndReport($, wiring.fetcher, wiring.session, task, words, draftId, "chip");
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

/** Loads what the chip and the picker offer for the chip's kind, once per kind. */
function ensureFacts($: EngineInterface): void {
  if ((state.phase !== "chip" && state.phase !== "filing") || !wiring) return;
  const kind = state.task.kind;
  const retry = factsFailedKind === kind && state.phase === "chip" && state.picker;
  if (factsKind === kind && !retry) return;
  factsKind = kind;
  factsFailedKind = null;
  if (!retry) facts = NO_FACTS;
  const mine = generation;
  void fetchChipFacts(wiring.fetcher, wiring.session, kind).catch(() => null).then(async (loaded) => {
    if (mine !== generation || factsKind !== kind) return;
    // A failed request is not cached: the next time Task details opens it asks again.
    if (loaded === null) factsFailedKind = kind;
    else facts = loaded;
    await redraw($);
  });
}

/** Opens or closes the picker pane to match the state. */
async function syncPicker($: EngineInterface): Promise<void> {
  const want = state.phase === "chip" && state.picker;
  if (want && !pickerOpen) {
    // The engine focuses a pane only over an empty box, and a paste or an image cannot be lifted out
    // and put back: the chip stays as it is and says so, instead of opening a pane that cannot work.
    const draft = (await $.prompt.read().catch(() => null))?.text ?? "";
    if (pickerBlockedByDraft(draft)) {
      await launcherEvent($, { type: "pickerFailed", line: PICKER_BLOCKED });
      return;
    }
    pickerOpen = true;
    // A refused pane is a failure, not a dismissal (v1's launcher-failed): the chip says so.
    const placed = await openPickerPane({
      park: () => parkPrompt($),
      open: () => $.ui.open({ id: PICKER_PANE_ID, title: PICKER_TITLE, focus: true, closeOnEscape: true, rows: 9 }),
      unpark: () => unparkPrompt($),
      fail: async () => {
        pickerOpen = false;
        await launcherEvent($, { type: "pickerFailed", line: PICKER_FAILED });
      },
      log: (cause) => $.ui.log(`mission-controller: could not open ${PICKER_PANE_ID}: ${cause}`, { to: "debug" }),
    });
    pickerOpen = placed;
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
  if (state.phase === "chip" || state.phase === "filing") return drawChip(ui, state, facts, repoName, parked?.text ?? null, chipControls($)) as RenderElement;
  return null;
}

/** What the chip's slots do when pressed, and the chord line its hint ends with. */
function chipControls($: EngineInterface): ChipControls {
  return {
    chords: keysOn && boundChordMap ? chordHint(boundChordMap) : null,
    onFocus: (target) => void launcherEvent($, { type: "focus", target }),
    onOpenMore: () => void launcherEvent($, { type: "openPicker" }),
    onPickModel: (value) => void launcherEvent($, slotEdit("model", value, shownAgent())),
  };
}

/** The picker pane's tree, or `null` when the picker is not up. */
export async function renderLauncherPicker($: EngineInterface, ui: LauncherElements): Promise<RenderElement | null> {
  await read($, launcherAtom);
  if (state.phase !== "chip" || !state.picker) return null;
  const kinds = rows.flatMap((row) => (row.id === "kind" ? [{ value: row.kind, label: row.label }] : []));
  const fields = pickerFields(state.task, facts, kinds);
  const typed = repoEntryFor(state.task, facts, outsideRepo);
  return drawPicker(ui, fields, (field, value) => void launcherEdit($, field, value), typed, state.pickerOn ?? null) as RenderElement;
}

async function launcherEdit($: EngineInterface, field: PickerField["key"], value: string): Promise<void> {
  if (state.phase !== "chip") return;
  switch (field) {
    case "kind": {
      const kind = rows.find((row) => row.id === "kind" && row.kind === value);
      if (kind?.id !== "kind") return;
      await launcherEvent($, { type: "edit", change: kindEdit(state.task, kind.kind, shownAgent()) });
      return;
    }
    case "repo":
      // An emptied typed field gives the repository back to the daemon to resolve.
      return launcherEvent($, { type: "edit", change: { repo: value === "" ? null : value } });
    case "when":
      return launcherEvent($, { type: "edit", change: { when: value === "backlog" ? "backlog" : "now" } });
  }
}

/** Whether the launcher takes a key pressed at the prompt. Answers within the engine's 50 ms. */
export async function launcherKey($: EngineInterface, e: PromptKey): Promise<boolean> {
  const decision = decideKey(state, e, rows, chipChoices());
  if (!decision) return false;
  if (decision.whenPromptEmpty) {
    const typed = (await $.prompt.read()).text;
    // Back from a chip leaves its description in the box: the menu's keys still work over exactly that.
    const kept = state.phase === "menu" ? state.draft : undefined;
    if (typed !== "" && typed !== kept) return false;
  }
  let event = decision.event;
  if (event?.type === "cancel" && state.phase === "chip" && !state.picker && state.from !== undefined) {
    // Going back keeps the description in the box, and the menu remembers it is there.
    const text = (await $.prompt.read().catch(() => null))?.text ?? "";
    if (text.trim() !== "") event = { type: "cancel", draft: text };
  }
  if (decision.withPromptText && event?.type === "submit") {
    const { text } = await $.prompt.read();
    // An attached image cannot travel with a description: the key is taken, the box left as it is.
    if (hasImageChip(text)) {
      $.ui.toast(IMAGE_REFUSED);
      return true;
    }
    // Text the launcher itself put in the box is the description even if it reads as a command.
    if (!takesPromptText(text) && text.trim() !== prefilled) return false;
    event = { ...event, words: text, composer: text };
  }
  if (event) await launcherEvent($, event);
  return decision.take;
}

/**
 * The `ctrl+x a`, `ctrl+x m` and `ctrl+x w` chords: cycle the open chip's Agent, Model or After work
 * one choice on, from the prompt, wrapping at the end. Returns the line to toast when it cannot, or
 * `null` once it has cycled. A chip that is filing, or has Task details open, is left alone.
 */
export async function cycleChipSlot($: EngineInterface, slot: ChipSlot): Promise<string | null> {
  if (state.phase !== "chip") return state.phase === "filing" ? LAUNCHER_BUSY : "Open a task first: ctrl+x d, then pick a kind.";
  if (state.picker) return "Close Task details first, then cycle again.";
  const view = slotViews(state.task, facts)[slot];
  const next = cycledValue(view, 1);
  if (next === null) return view.reason ? `${SLOT_LABEL[slot]} has one choice: ${view.shown} (${view.reason}).` : `${SLOT_LABEL[slot]} has one choice: ${view.shown}.`;
  await launcherEvent($, slotEdit(slot, next, shownAgent()));
  return null;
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
    // A description is text only: an attachment cannot travel with it, so nothing is filed.
    if (hasImageChip(text)) return { drop: IMAGE_REFUSED };
    // `text` is the expanded description; the box still holds the collapsed form, which is what cleanup must match.
    const composer = (await $.prompt.read().catch(() => null))?.text;
    await launcherEvent($, { type: "submit", words: text, ...(composer === undefined ? {} : { composer }) });
    // Read again: the submit moved the state on.
    const after: LauncherState = state;
    return { drop: after.phase === "chip" && after.error ? after.error : CHIP_TAKEN };
  }
  if (state.phase === "filing") return { drop: CHIP_BUSY };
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
