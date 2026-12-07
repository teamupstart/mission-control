import type { HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { launcherMenuRows, type LauncherMenuRow } from "@shared/launcher-menu.ts";
import { AGENT_TYPES, type TaskKind } from "@shared/types.ts";
import type { DaemonResult } from "../../mod/client.ts";
import { confirmDraft, type FlowSession } from "../../mod/flows/routes.ts";
import { LAUNCHER_BUSY, LAUNCHER_FLAG_OFF, LAUNCHER_UNAVAILABLE, registrationFailedLine } from "../../modv2/hooks/launcher-command.ts";
import {
  CHIP_BUSY,
  CHIP_FILING,
  CHIP_KEYS_BACKLOG,
  CHIP_KEYS_NOW,
  ESC_BACK,
  ESC_CANCEL,
  MENU_HINT,
  MENU_TITLE,
  PICKER_TITLE,
  REPO_ENTRY_PLACEHOLDER,
  WORKING_STILL,
  chipSummary,
  describePrompt,
  pickerFields,
  repoEntryFor,
  type PickerField,
} from "../../modv2/hooks/launcher-draw.ts";
import {
  HIDDEN,
  TOOL_BUSY,
  chipOwnsKeys,
  initialState,
  step,
  takesPromptText,
  type LauncherEvent,
  type LauncherState,
  type TaskProposal,
} from "../../modv2/hooks/launcher-model.ts";
import { NEEDS_REPO_TOOL_LINE, NO_FACTS, OPTIONS_UNAVAILABLE, fetchChipFacts, fileTask, loadChipFacts, type ChipFacts, type Filed } from "../../modv2/hooks/launcher-routes.ts";
import {
  LAUNCHER_TOOL,
  NEEDS_BRIEF,
  confirmCodeFrom,
  confirmRefusal,
  confirmationText,
  proposalFrom,
  resolveAfterWork,
  type PendingProposal,
} from "../../modv2/hooks/launcher-tool.ts";
import type { DaemonFetcher } from "./daemon.ts";
import { parseKey } from "./keys.ts";
import { cells, fit, truncate } from "./text.ts";
import type { PiComponent, PiTheme, PiTui, PiUI } from "./types.ts";

/**
 * Pi's launcher: modv2's first menu, task chip and Task details, driven by modv2's state machine
 * (`launcher-model.ts`) and filed through modv2's routes (`launcher-routes.ts`). Only the
 * mechanics are Pi's:
 *
 * - The menu and the chip are a widget above the prompt, under the banner.
 * - Keys reach the menu and the chip through `onTerminalInput`, read before Pi's editor: digits,
 *   arrows and Enter while the prompt is empty, Tab and Esc on the chip.
 * - Enter on a chip is Pi's `input` event, which the launcher answers `handled`, so no model turn
 *   runs and nothing is dropped; the description is the prompt's text.
 * - Task details is a focused overlay above the prompt.
 * - The receipt is a custom transcript entry the model never reads.
 */

export const LAUNCHER_WIDGET = "mission-control-launcher";
/** The custom entry a filed task's receipt is kept as in the transcript. */
export const RECEIPT_ENTRY = "mission-control-receipt";
export const MENU_WAIT_MS = 1500;
export const TOOL_UNAVAILABLE = "Mission Control is not connected in this session, so nothing was created.";
/** modv2's line for a confirm whose session changed before the daemon answered. */
export const TOOL_ENDED = "The session changed before Mission Control answered, so whether the task was created is unknown. Tell the person to check Mission Control.";
/** The chip's "taken" line when a submitted prompt holds a collapsed paste Pi has not expanded. */
export const PASTE_NOT_EXPANDED = "Paste the description as text, then press Enter.";
/** Task details' key line: Pi moves between fields with ↑↓ and changes one with ←→. */
export const PI_PICKER_HINT = "↑↓ field · ←→ change · Tab next field · Esc done";

export interface LauncherHost {
  ui: PiUI;
  fetcher: DaemonFetcher;
  session: FlowSession;
  register: () => Promise<DaemonResult<HomeSessionRegistrationAnswer>>;
  appendEntry: (customType: string, data: unknown) => void;
  /** Registers `start_dispatch` once the daemon says the launcher is on. */
  registerTool: () => void;
  after: (ms: number, fn: () => void) => { cancel: () => void };
  /** True while another surface (the focused inbox) has the keyboard, so no key is the launcher's. */
  inputBlocked?: () => boolean;
}

const rows = launcherMenuRows();

const OPTION_GAP = " · ";
const MORE = "…";

/**
 * Which options of a Task details row fit `width` cells, as the range `[from, to)`: always the chosen
 * one, then its neighbours while they fit. The row scrolls with the choice, so what is chosen is
 * never cut off, and a `…` at either end (counted here) says more options lie that way.
 */
export function optionsInSight(labels: readonly string[], chosen: number, width: number): { from: number; to: number } {
  const at = Math.min(Math.max(0, chosen), Math.max(0, labels.length - 1));
  const cost = (from: number, to: number) => {
    let total = 0;
    for (let i = from; i < to; i += 1) total += cells(labels[i]!) + (i > from ? OPTION_GAP.length : 0);
    if (from > 0) total += MORE.length + OPTION_GAP.length;
    if (to < labels.length) total += OPTION_GAP.length + MORE.length;
    return total;
  };
  let from = at;
  let to = Math.min(labels.length, at + 1);
  for (let grew = true; grew;) {
    grew = false;
    if (to < labels.length && cost(from, to + 1) <= width) { to += 1; grew = true; }
    if (from > 0 && cost(from - 1, to) <= width) { from -= 1; grew = true; }
  }
  return { from, to };
}

export class PiLauncher {
  state: LauncherState = HIDDEN;
  facts: ChipFacts = NO_FACTS;
  repoName: string | null = null;
  outsideRepo = false;
  toolReady = false;
  private factsKind: string | null = null;
  private generation = 0;
  private waitTimer: { cancel: () => void } | null = null;
  /** The latest `start_dispatch` proposal, which a confirm may file once the person has replied. */
  private pending: PendingProposal | null = null;
  private proposals = 0;
  private pickerOpen = false;
  private pickerClose: (() => void) | null = null;
  private tui: PiTui | null = null;
  private unlisten: (() => void) | null = null;
  /** The text the launcher took at the last submit, so the lifecycle report can leave it out. */
  private taken: string | null = null;

  constructor(private readonly host: LauncherHost) {}

  start(fresh: boolean): void {
    this.state = initialState(fresh);
    if (this.state.phase === "waiting") {
      const mine = this.generation;
      this.waitTimer = this.host.after(MENU_WAIT_MS, () => {
        if (mine === this.generation) this.event({ type: "timedOut" });
      });
    }
    this.unlisten = this.host.ui.onTerminalInput((data) => (this.key(data) ? { consume: true } : undefined));
    this.host.ui.setWidget(LAUNCHER_WIDGET, (tui, theme) => {
      this.tui = tui;
      return { render: (width) => this.lines(width, theme), invalidate: () => undefined };
    });
  }

  stop(): void {
    this.event({ type: "ended" });
    this.generation += 1;
    this.waitTimer?.cancel();
    this.waitTimer = null;
    this.unlisten?.();
    this.unlisten = null;
    this.closePicker();
    this.host.ui.setWidget(LAUNCHER_WIDGET, undefined);
  }

  registered(answer: HomeSessionRegistrationAnswer): void {
    this.repoName = answer.repoRoot ? (answer.repoRoot.split("/").filter(Boolean).at(-1) ?? null) : null;
    this.outsideRepo = !answer.repoRoot;
    if (answer.launcherMenu === true && !this.toolReady) {
      this.toolReady = true;
      this.host.registerTool();
    }
    this.event({ type: "registered", offered: answer.offerLauncher && answer.launcherMenu === true });
  }

  event(event: LauncherEvent): void {
    const result = step(this.state, event);
    this.state = result.state;
    for (const effect of result.effects) {
      switch (effect.type) {
        case "file":
          void this.fileInBackground(effect.task, effect.words, effect.draftId);
          break;
        case "dropDraft":
          void confirmDraft(this.host.fetcher, this.host.session, effect.draftId, "cancel").catch(() => undefined);
          break;
        case "fillPrompt":
          this.host.ui.setEditorText(effect.text);
          break;
        case "clearPrompt":
          if (this.host.ui.getEditorText().trim() === effect.text.trim()) this.host.ui.setEditorText("");
          break;
        case "log":
          this.host.appendEntry(RECEIPT_ENTRY, { text: effect.text });
          break;
        case "toast":
          this.host.ui.notify(effect.text, "info");
          break;
      }
    }
    this.ensureFacts();
    this.syncPicker();
    this.tui?.requestRender();
  }

  /** A raw key at the prompt; true when the launcher took it. */
  key(data: string): boolean {
    if (this.host.inputBlocked?.()) return false;
    const key = parseKey(data);
    if (!key) return false;
    const state = this.state;
    const empty = this.host.ui.getEditorText() === "";
    if (state.phase === "menu") {
      if (key.name === "char" && empty && /^[1-9]$/.test(key.char)) {
        const index = Number(key.char) - 1;
        const row = rows[index];
        if (!row) return false;
        this.event({ type: "pick", row, index });
        return true;
      }
      if ((key.name === "up" || key.name === "down") && empty) {
        this.event({ type: "arrow", delta: key.name === "down" ? 1 : -1, rowCount: rows.length });
        return true;
      }
      if (key.name === "return" && !("shift" in key) && empty) {
        const index = Math.min(state.highlight, rows.length - 1);
        this.event({ type: "pick", row: rows[index]!, index });
        return true;
      }
      if (key.name === "escape") {
        this.event({ type: "cancel" });
        return true;
      }
      if (key.name === "char") this.event({ type: "typed" });
      return false;
    }
    if (state.phase === "waiting") {
      if (key.name === "char") this.event({ type: "typed" });
      return false;
    }
    if (state.phase === "filing") return key.name === "tab" || (key.name === "return" && !("shift" in key));
    if (state.phase !== "chip" || state.picker) return false;
    if (key.name === "tab" && !("shift" in key)) {
      this.event({ type: "openPicker" });
      return true;
    }
    if (key.name === "escape") {
      this.event({ type: "cancel" });
      return true;
    }
    // Enter on a chip is the prompt's submit (`submit`), which carries the description.
    return false;
  }

  /**
   * A prompt Pi is about to send. A menu chip takes it as the task's description and answers
   * `handled`, so no turn runs; the first prompt typed past the menu puts the menu away.
   */
  submit(text: string): "handled" | null {
    const state = this.state;
    // The person's own message after a proposal is their reply to it, which a confirm needs; a slash
    // command is not one. Whether they approved or asked for a change is Pi's to read.
    if (this.pending && !text.trimStart().startsWith("/")) this.pending.replied = true;
    if (state.phase === "chip" && state.origin === "menu" && !state.picker) {
      if (!takesPromptText(text)) {
        this.event({ type: "refused", line: PASTE_NOT_EXPANDED });
        return "handled";
      }
      this.taken = text;
      this.event({ type: "submit", words: text });
      return "handled";
    }
    if (state.phase === "filing") {
      this.host.ui.notify(CHIP_BUSY, "warning");
      this.host.ui.setEditorText(text);
      return "handled";
    }
    if (state.phase === "menu" || state.phase === "waiting") this.event({ type: "typed" });
    return null;
  }

  /** Whether the launcher took exactly `text` at the last submit; asked once, by the lifecycle report. */
  tookInput(text: string): boolean {
    const took = this.taken === text;
    if (took) this.taken = null;
    return took;
  }

  /** `/mission-dispatch`: the menu or a chip at any time, behind the launcher flag as it stands now. */
  async summon(request: { kind?: TaskKind; words?: string }): Promise<string | null> {
    if (chipOwnsKeys(this.state)) return LAUNCHER_BUSY;
    const mine = this.generation;
    const answer = await this.host.register();
    if (mine !== this.generation) return LAUNCHER_UNAVAILABLE;
    if (answer.kind !== "ok") return registrationFailedLine(answer);
    if (answer.value.launcherMenu !== true) return LAUNCHER_FLAG_OFF;
    if (chipOwnsKeys(this.state)) return LAUNCHER_BUSY;
    this.event({ type: "summon", ...(request.kind ? { kind: request.kind } : {}), ...(request.words ? { words: request.words } : {}) });
    return null;
  }

  /**
   * `start_dispatch`, as modv2 runs it: a first call proposes and answers at once with the summary
   * Pi tells the person; a confirm files the proposal the person replied to, inside the call, and
   * answers with the receipt. Nothing waits on a key, and Pi cannot approve its own proposal.
   */
  async tool(input: Record<string, unknown>): Promise<string> {
    const code = confirmCodeFrom(input);
    return code === undefined ? this.propose(input) : this.confirm(code);
  }

  private async propose(input: Record<string, unknown>): Promise<string> {
    const proposal = proposalFrom(input);
    if (!proposal) return NEEDS_BRIEF;
    const offered = await fetchChipFacts(this.host.fetcher, this.host.session, proposal.kind).catch(() => null);
    if (offered === null) return OPTIONS_UNAVAILABLE;
    const resolved = resolveAfterWork(input.afterWork, proposal.kind, offered);
    if ("refusal" in resolved) return resolved.refusal;
    const task: TaskProposal = { ...proposal, afterWork: resolved.afterWork };
    this.proposals += 1;
    this.pending = { code: `mc-${this.proposals}`, task, replied: false };
    return confirmationText(task, offered, this.repoName, this.pending.code);
  }

  private async confirm(code: string): Promise<string> {
    const refused = confirmRefusal(this.pending, code);
    if (refused !== null) return refused;
    if (chipOwnsKeys(this.state)) return TOOL_BUSY;
    const task = this.pending!.task;
    if (task.repo === null && this.outsideRepo) return NEEDS_REPO_TOOL_LINE;
    this.pending = null;
    const mine = this.generation;
    this.event({ type: "toolFiling", task });
    const progressed = (line: string): void => {
      if (mine === this.generation) this.event({ type: "progress", line });
    };
    const filed: Filed = await fileTask(this.host.fetcher, this.host.session, task, task.words ?? "", undefined, progressed, "tool").catch((error: unknown) => ({
      ok: false as const,
      line: `Mission Control could not file the task: ${error instanceof Error ? error.message : String(error)}`,
    }));
    if (mine !== this.generation) return TOOL_ENDED;
    this.event(filed.ok
      ? { type: "filed", line: filed.line }
      : { type: "refused", line: filed.line, ...(filed.draftId === undefined ? {} : { draftId: filed.draftId }) });
    return filed.line;
  }

  private async fileInBackground(task: TaskProposal, words: string, draftId: string | undefined): Promise<void> {
    const mine = this.generation;
    const progressed = (line: string): void => {
      if (mine === this.generation) this.event({ type: "progress", line });
    };
    const filed: Filed = await fileTask(this.host.fetcher, this.host.session, task, words, draftId, progressed).catch((error: unknown) => ({
      ok: false as const,
      line: `Mission Control could not file the task: ${error instanceof Error ? error.message : String(error)}`,
    }));
    if (mine !== this.generation) return;
    this.event(filed.ok
      ? { type: "filed", line: filed.line }
      : { type: "refused", line: filed.line, ...(filed.draftId === undefined ? {} : { draftId: filed.draftId }) });
  }

  private ensureFacts(): void {
    if (!chipOwnsKeys(this.state)) return;
    const kind = this.state.task.kind;
    if (this.factsKind === kind) return;
    this.factsKind = kind;
    this.facts = NO_FACTS;
    const mine = this.generation;
    void loadChipFacts(this.host.fetcher, this.host.session, kind).then((loaded) => {
      if (mine !== this.generation || this.factsKind !== kind) return;
      this.facts = loaded;
      this.tui?.requestRender();
    }, () => undefined);
  }

  // ---- drawing --------------------------------------------------------------------------------

  lines(width: number, theme: PiTheme): string[] {
    const state = this.state;
    const inner = Math.max(10, width - 2);
    const pad = (text: string) => ` ${truncate(text, inner)}`;
    if (state.phase === "menu") return ["", ...this.menuLines(Math.min(state.highlight, rows.length - 1), theme).map(pad)];
    if (!chipOwnsKeys(state)) return [];
    return ["", ...this.chipLines(state, theme).map(pad)];
  }

  private menuLines(highlight: number, theme: PiTheme): string[] {
    const labelWidth = Math.max(...rows.map((row) => row.label.length));
    const out = [theme.bold(MENU_TITLE)];
    rows.forEach((row: LauncherMenuRow, i) => {
      if (row.id === "chat") out.push(theme.fg("dim", "─".repeat(labelWidth + 8)));
      const lit = i === highlight;
      const mark = theme.fg("accent", lit ? "› " : "  ");
      const label = lit ? theme.bold(row.label.padEnd(labelWidth + 2)) : row.label.padEnd(labelWidth + 2);
      out.push(`${mark}${theme.fg("dim", `${i + 1}`)}  ${label}${theme.fg("dim", row.description)}`);
    });
    out.push(theme.fg("dim", MENU_HINT));
    return out;
  }

  private chipLines(state: Extract<LauncherState, { phase: "chip" | "filing" }>, theme: PiTheme): string[] {
    const task = state.task;
    const out = [`${theme.fg("accent", "● ")}${theme.bold(chipSummary(task, this.facts, this.repoName))}`];
    if (state.phase === "filing") {
      // Pi's confirmed task carries its title; either way the chip shows the words sent.
      if (state.origin === "tool" && task.title) out.push(`  ${theme.bold(task.title)}`);
      if (state.words !== "") out.push(theme.fg("dim", `  "${state.words}"`));
      out.push(`  ${theme.fg("accent", WORKING_STILL)} ${state.progress ?? CHIP_FILING}`);
      return out;
    }
    if (state.error) out.push(theme.fg("warning", `  ${state.error}`));
    const chosen = task.when === "backlog" ? CHIP_KEYS_BACKLOG : CHIP_KEYS_NOW;
    const keys = state.from === undefined ? chosen : chosen.replace(ESC_CANCEL, ESC_BACK);
    out.push(theme.fg("dim", `  ${describePrompt(task.kind)} · ${keys}`));
    return out;
  }

  // ---- Task details ---------------------------------------------------------------------------

  private syncPicker(): void {
    const want = this.state.phase === "chip" && this.state.picker;
    if (want && !this.pickerOpen) this.openPicker();
    else if (!want && this.pickerOpen) this.closePicker();
  }

  private closePicker(): void {
    this.pickerOpen = false;
    const close = this.pickerClose;
    this.pickerClose = null;
    close?.();
  }

  private openPicker(): void {
    this.pickerOpen = true;
    const details = new TaskDetails(this);
    void this.host.ui.custom<void>((tui, theme, _keys, done) => {
      this.pickerClose = () => done(undefined);
      details.attach(tui, theme, () => {
        // Esc in the card: the picker closes, and the chip stays as it is.
        if (this.state.phase === "chip" && this.state.picker) this.event({ type: "cancel" });
      });
      return details;
    }, { overlay: true, overlayOptions: { anchor: "bottom-center", width: "80%", minWidth: 50, margin: 2 } }).catch(() => {
      this.pickerOpen = false;
      this.event({ type: "pickerFailed", line: "The Task details pane could not open. Press Tab to try again." });
    });
  }

  /** A change made in Task details, as modv2's `launcherEdit`. */
  edit(field: PickerField["key"], value: string): void {
    if (this.state.phase !== "chip") return;
    switch (field) {
      case "kind": {
        const row = rows.find((r) => r.id === "kind" && r.kind === value);
        if (row?.id === "kind") this.event({ type: "edit", change: { kind: row.kind } });
        return;
      }
      case "repo":
        return this.event({ type: "edit", change: { repo: value === "" ? null : value } });
      case "agent": {
        const agent = AGENT_TYPES.find((type) => type === value);
        if (agent) this.event({ type: "edit", change: { agent } });
        return;
      }
      case "afterWork":
        return this.event({ type: "edit", change: { afterWork: value } });
      case "when":
        return this.event({ type: "edit", change: { when: value === "backlog" ? "backlog" : "now" } });
    }
  }

  kinds(): { value: string; label: string }[] {
    return rows.flatMap((row) => (row.id === "kind" ? [{ value: row.kind, label: row.label }] : []));
  }
}

/**
 * The Task details card: one row per field, ↑↓ to move between fields, ←→ to change one, and a
 * typed repository where the session is outside one. Esc closes it and keeps every change.
 */
class TaskDetails implements PiComponent {
  private focus = 0;
  private typed: string | null = null;
  private tui: PiTui | null = null;
  private theme: PiTheme | null = null;
  private onEscape: () => void = () => undefined;

  constructor(private readonly launcher: PiLauncher) {}

  attach(tui: PiTui, theme: PiTheme, onEscape: () => void): void {
    this.tui = tui;
    this.theme = theme;
    this.onEscape = onEscape;
  }

  private rows(): ({ kind: "field"; field: PickerField } | { kind: "repo"; label: string; value: string })[] {
    const state = this.launcher.state;
    if (state.phase !== "chip") return [];
    const fields = pickerFields(state.task, this.launcher.facts, this.launcher.kinds());
    const entry = repoEntryFor(state.task, this.launcher.facts, this.launcher.outsideRepo);
    const out: ReturnType<TaskDetails["rows"]> = fields.map((field) => ({ kind: "field" as const, field }));
    if (entry) {
      const at = fields.findIndex((field) => field.key === "repo") + 1 || 1;
      out.splice(at, 0, { kind: "repo", label: entry.label, value: this.typed ?? entry.value });
    }
    return out;
  }

  render(width: number): string[] {
    const theme = this.theme;
    if (!theme) return [];
    const rows = this.rows();
    this.focus = Math.min(this.focus, Math.max(0, rows.length - 1));
    const labelWidth = Math.max(0, ...rows.map((row) => (row.kind === "field" ? row.field.label : row.label).length));
    const inner = width - 4;
    const body: string[] = rows.map((row, i) => {
      const lit = i === this.focus;
      const mark = theme.fg("accent", lit ? "› " : "  ");
      if (row.kind === "repo") {
        const value = row.value === "" ? theme.fg("dim", REPO_ENTRY_PLACEHOLDER) : row.value;
        return `${mark}${row.label.padEnd(labelWidth)}  ${value}${lit ? "█" : ""}`;
      }
      const all = row.field.options;
      const chosen = all.findIndex((option) => option.value === row.field.value);
      const { from, to } = optionsInSight(all.map((option) => option.label), chosen, inner - 2 - labelWidth - 2);
      const shown = all.slice(from, to)
        .map((option) => (option.value === row.field.value ? theme.bold(option.label) : theme.fg("dim", option.label)))
        .join(theme.fg("dim", OPTION_GAP));
      const options = `${from > 0 ? theme.fg("dim", `${MORE}${OPTION_GAP}`) : ""}${shown}${to < all.length ? theme.fg("dim", `${OPTION_GAP}${MORE}`) : ""}`;
      return `${mark}${row.field.label.padEnd(labelWidth)}  ${options}`;
    });
    body.push("", theme.fg("dim", PI_PICKER_HINT));
    const border = (text: string) => theme.fg("border", text);
    const title = ` ${PICKER_TITLE} `;
    return [
      border(`╭─${title}${"─".repeat(Math.max(0, width - 3 - cells(title)))}╮`),
      ...body.map((line) => `${border("│")} ${fit(line, inner)} ${border("│")}`),
      border(`╰${"─".repeat(width - 2)}╯`),
    ];
  }

  handleInput(data: string): void {
    const key = parseKey(data);
    if (!key) return;
    const rows = this.rows();
    const row = rows[this.focus];
    if (key.name === "escape") {
      this.commitTyped();
      this.onEscape();
      return;
    }
    if (key.name === "up" || (key.name === "tab" && "shift" in key)) this.move(-1, rows.length);
    else if (key.name === "down" || key.name === "tab") this.move(1, rows.length);
    else if (row?.kind === "field" && (key.name === "left" || key.name === "right")) {
      const options = row.field.options;
      const at = options.findIndex((option) => option.value === row.field.value);
      const next = options[(at + (key.name === "right" ? 1 : -1) + options.length) % options.length];
      if (next) this.launcher.edit(row.field.key, next.value);
    } else if (row?.kind === "repo") {
      const current = this.typed ?? row.value;
      if (key.name === "backspace") this.typed = current.slice(0, -1);
      else if (key.name === "char") this.typed = current + key.char;
      else if (key.name === "return") this.commitTyped();
    }
    this.tui?.requestRender();
  }

  private move(delta: number, count: number): void {
    this.commitTyped();
    if (count > 0) this.focus = (this.focus + delta + count) % count;
  }

  private commitTyped(): void {
    if (this.typed === null) return;
    this.launcher.edit("repo", this.typed.trim());
    this.typed = null;
  }

  invalidate(): void {}
}

export { LAUNCHER_TOOL };
