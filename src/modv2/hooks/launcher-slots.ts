import type { ChipSlot } from "@shared/headless-shortcuts.ts";
import { LAUNCHER_AGENTS, agentLabel, defaultModelLabel, launcherModels } from "@shared/launcher-choices.ts";
import type { TaskProposal } from "./launcher-model.ts";
import type { AgentType } from "@shared/types.ts";
import type { ChipFacts, PickOption } from "./launcher-routes.ts";

/**
 * What the chip's three choice slots (Agent, Model, After work) offer and show, as plain data. The
 * keys (`decideKey`), the drawing (`drawChip`), the chords and the filing all read this one view, so
 * what is drawn is what a key cycles and what is filed. Pure.
 */

export const SLOT_ORDER: readonly ChipSlot[] = ["agent", "model", "afterWork"];
export const SLOT_LABEL: Readonly<Record<ChipSlot, string>> = { agent: "Agent", model: "Model", afterWork: "After work" };

/** The Model slot's value for "no model picked": the agent's own default. */
export const DEFAULT_MODEL_VALUE = "";

export interface SlotView {
  slot: ChipSlot;
  label: string;
  /** Every choice, in the order a key cycles them. */
  choices: PickOption[];
  /** The value that stands now: one of `choices`, or `null` while the daemon has not said what is offered. */
  current: string | null;
  /** The text shown between the arrows (or alone, for a slot with one choice). */
  shown: string;
  /** 1-based place of the standing choice, for the slots that show it (Model). */
  position: number | null;
  /** Whether a key can change it: more than one choice. A slot that cannot is dim, without arrows. */
  cycles: boolean;
  /** Why a single choice is the only one, when that is worth saying. */
  reason: string | null;
}

/** The agent the chip will run on: the one picked, else the kind's own (named by the daemon, else listed first). */
export function effectiveAgent(task: TaskProposal, facts: ChipFacts): AgentType | null {
  return task.agent ?? facts.kindAgent ?? facts.agents?.[0]?.value ?? null;
}

function agentView(task: TaskProposal, facts: ChipFacts): SlotView {
  const agents = facts.agents ?? [];
  const choices = agents.map((agent) => ({ value: agent.value, label: agent.label }));
  const current = effectiveAgent(task, facts);
  if (choices.length === 0) {
    // Not told yet (or by a daemon that predates the slot): what is picked, else the kind's default.
    const picked = task.agent ? agentLabel(task.agent) : "Default";
    return { slot: "agent", label: SLOT_LABEL.agent, choices: [], current, shown: picked, position: null, cycles: false, reason: null };
  }
  const shown = choices.find((choice) => choice.value === current)?.label ?? (current ? agentLabel(current) : "Default");
  const missing = LAUNCHER_AGENTS.filter((agent) => !agents.some((offered) => offered.value === agent));
  // A key can change the Agent whenever something other than the agent on show can run: a Pi kind with
  // only Claude Code runnable still has that one alternative.
  const cycles = choices.some((choice) => choice.value !== current);
  const reason = !cycles && missing.length > 0 ? `${agentLabel(missing[0]!)} isn't available` : null;
  return { slot: "agent", label: SLOT_LABEL.agent, choices, current, shown, position: null, cycles, reason };
}

function modelView(task: TaskProposal, facts: ChipFacts): SlotView {
  const agent = effectiveAgent(task, facts);
  // Held until the daemon has answered for this kind: a Kind change clears the facts while the draft keeps
  // its Agent, and a Model cycled now would be checked against agents nobody has confirmed yet.
  if (!facts.loaded) {
    return { slot: "model", label: SLOT_LABEL.model, choices: [], current: null, shown: "Loading…", position: null, cycles: false, reason: null };
  }
  if (agent === null) {
    return { slot: "model", label: SLOT_LABEL.model, choices: [], current: null, shown: defaultModelLabel(null), position: null, cycles: false, reason: null };
  }
  const defaultModel = facts.agents?.find((offered) => offered.value === agent)?.defaultModel ?? null;
  const choices: PickOption[] = [{ value: DEFAULT_MODEL_VALUE, label: defaultModelLabel(defaultModel) }, ...launcherModels(agent).map((model) => ({ value: model.value, label: model.label }))];
  const current = task.model ?? DEFAULT_MODEL_VALUE;
  const at = Math.max(0, choices.findIndex((choice) => choice.value === current));
  return { slot: "model", label: SLOT_LABEL.model, choices, current: choices[at]!.value, shown: choices[at]!.label, position: at + 1, cycles: choices.length > 1, reason: null };
}

function afterWorkView(task: TaskProposal, facts: ChipFacts): SlotView {
  const choices = facts.afterWork;
  // Until the daemon answers, "none" would be a claim: the filed draft may still run the kind's default.
  if (choices.length === 0) return { slot: "afterWork", label: SLOT_LABEL.afterWork, choices: [], current: null, shown: facts.loaded ? "None" : "Loading…", position: null, cycles: false, reason: null };
  const current = task.afterWork ?? choices[0]!.value;
  const shown = choices.find((choice) => choice.value === current)?.label ?? current;
  return { slot: "afterWork", label: SLOT_LABEL.afterWork, choices, current, shown, position: null, cycles: choices.length > 1, reason: null };
}

/** The three slots, in the order Tab walks them. */
export function slotViews(task: TaskProposal, facts: ChipFacts): Record<ChipSlot, SlotView> {
  return { agent: agentView(task, facts), model: modelView(task, facts), afterWork: afterWorkView(task, facts) };
}

/** The value `delta` places from the standing one, wrapping at either end; `null` for a slot with one choice. */
export function cycledValue(view: SlotView, delta: 1 | -1): string | null {
  if (!view.cycles || view.current === null) return null;
  const at = view.choices.findIndex((choice) => choice.value === view.current);
  // A standing value the slot does not list (the kind's own agent, Pi) steps onto the first or last choice.
  if (at === -1) return view.choices[delta === 1 ? 0 : view.choices.length - 1]!.value;
  return view.choices[(at + delta + view.choices.length) % view.choices.length]!.value;
}

/** The slots a key can change, in Tab order. A slot with one choice is skipped. */
export function cyclableSlots(views: Record<ChipSlot, SlotView>): ChipSlot[] {
  return SLOT_ORDER.filter((slot) => views[slot].cycles);
}
