import { AGENT_IDENTITY } from "./agent.ts";
import { MODEL_CATALOG } from "./model.ts";
import { naturalKey } from "./natural-names.ts";
import type { AgentType } from "./types.ts";

/**
 * What the launcher lets the person pick for the agent and the model, and the one rule
 * that checks a named choice. The step launcher (modv2) and the daemon's draft routes
 * read this module, so a choice that is valid in one is valid in the other. Browser safe.
 */

/** The agents the chip offers. Pi and Gemini stay on the dashboard. */
export const LAUNCHER_AGENTS: readonly AgentType[] = ["claude", "codex"];

/** An agent the chip can run a task on right now, and the model it would use when none is picked. */
export interface LauncherAgentChoice {
  value: AgentType;
  label: string;
  /** The friendly name of the model this agent runs on by default, or `null` when the harness decides. */
  defaultModel: string | null;
}

/** One model of an agent's shipped catalog. */
export interface LauncherModelChoice {
  value: string;
  label: string;
}

/** The label of the first model choice, which stands for no model picked. */
export const DEFAULT_MODEL_WORD = "Default";

export function agentLabel(agent: AgentType): string {
  return AGENT_IDENTITY[agent].label;
}

/**
 * The models an agent offers on the chip, from the catalog that ships with this build. Never waits on
 * the live catalog discovery, which can be slow or fail.
 */
export function launcherModels(agent: AgentType): LauncherModelChoice[] {
  return MODEL_CATALOG[agent].map((choice) => ({ value: choice.id, label: choice.label }));
}

/** The label of the Default model choice: "Default (Opus 5.5)" when the daemon named it, else "Default". */
export function defaultModelLabel(defaultModel: string | null | undefined): string {
  return defaultModel ? `${DEFAULT_MODEL_WORD} (${defaultModel})` : DEFAULT_MODEL_WORD;
}

// Case, spaces and hyphens aside, so "gpt 6.2 sol" names gpt-6.2-sol (see `natural-names.ts`).
const matches = (wanted: string, ...names: string[]): boolean => names.some((name) => naturalKey(name) === naturalKey(wanted));

/** The agent a person or Claude named, by id or label (case aside), among those that can run now. */
export function resolveNamedAgent(named: string, agents: readonly LauncherAgentChoice[]): LauncherAgentChoice | { refusal: string } {
  const wanted = named.trim();
  const found = agents.find((choice) => matches(wanted, choice.value, choice.label));
  if (found) return found;
  const choices = agents.map((choice) => choice.label).join(", ");
  return { refusal: `"${wanted}" is not an agent that can run this task now${choices ? `. The choices are: ${choices}` : ", and none can"}. Nothing was created.` };
}

/**
 * The model a person or Claude named for `agent`, by id or label (case aside): `{ model: null }` is
 * the agent's default. A model of another agent, or one the catalog does not list, is refused with the
 * choices that do belong.
 */
export function resolveNamedModel(named: string, agent: AgentType): { model: string | null } | { refusal: string } {
  const wanted = named.trim();
  if (wanted === "" || matches(wanted, DEFAULT_MODEL_WORD)) return { model: null };
  const found = MODEL_CATALOG[agent].find((choice) => matches(wanted, choice.id, choice.label));
  if (found) return { model: found.id };
  const choices = [DEFAULT_MODEL_WORD, ...MODEL_CATALOG[agent].map((choice) => choice.label)].join(", ");
  // A name another agent ships, by id or label, is a pairing that can never work: say so.
  const elsewhere = (Object.keys(MODEL_CATALOG) as AgentType[]).some((other) => other !== agent && MODEL_CATALOG[other].some((choice) => matches(wanted, choice.id, choice.label)));
  const why = elsewhere ? `is not a ${agentLabel(agent)} model` : `is not a model ${agentLabel(agent)} offers`;
  return { refusal: `"${wanted}" ${why}. The choices are: ${choices}. Nothing was created.` };
}
