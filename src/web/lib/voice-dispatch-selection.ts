import { AGENT_IDENTITY } from "@shared/agent.ts";
import { effortPickerLevels, launchEffortLevels } from "@shared/harness-capabilities.ts";
import type { AgentType } from "@shared/types.ts";
import type { ResolveHarnessModelCatalog } from "../model-catalog.tsx";

function words(text: string): string {
  return (text.normalize("NFKC").toLowerCase().replace(/(\d)\s+point\s+(?=\d)/gu, "$1.")
    .match(/\d+(?:\.\d+)*|[\p{L}\p{N}]+/gu) ?? []).join(" ");
}

/** Provider output names a reference. Only words the operator actually spoke can resolve it. */
function spokenReference(reference: unknown, speech: string): string {
  if (typeof reference !== "string") return "";
  const name = words(reference);
  return name && ` ${words(speech)} `.includes(` ${name} `) ? name : "";
}

/** A null patch still needs a field-specific command in the new speech. */
function clearsOverride(speech: string, field: "model" | "effort"): boolean {
  const target = field === "model" ? "model" : "(?:reasoning )?effort";
  const override = `(?:${target}(?: override)?|both overrides)`;
  const clear = `(?:clear|reset) (?:the )?${override}(?: to (?:the )?default)?`;
  const inherit = `use (?:the )?default ${target}`;
  const command = new RegExp(`^(?:(?:actually|please) )*(?:${clear}|${inherit})$`, "u");
  return speech.split(/[;,.!?]|\b(?:and|then)\b/iu).some(clause => command.test(words(clause)));
}

// Speech and catalog labels can put the version on either side of the family name.
// Match whole names or IDs, so "Sol" or "GPT 6" cannot pick a version or variant.
function modelKey(name: string): string {
  return words(name).split(" ").sort().join(" ");
}

export function spokenDispatchModel(
  reference: unknown,
  speech: string,
  agent: AgentType,
  agents: readonly AgentType[],
  resolveModels: ResolveHarnessModelCatalog,
): { agent: AgentType; model: string } | undefined {
  const name = spokenReference(reference, speech);
  if (name === "default" || (reference === null && clearsOverride(speech, "model"))) return { agent, model: "" };
  if (!name) return;

  const matches = agents.flatMap(candidate => {
    const names = new Set([candidate, words(AGENT_IDENTITY[candidate].label)]);
    const qualified: string[] = [];
    for (const harness of names) {
      if (name.startsWith(harness + " ")) qualified.push(name.slice(harness.length + 1));
      for (const suffix of [` on ${harness}`, ` in ${harness}`]) {
        if (name.endsWith(suffix)) qualified.push(name.slice(0, -suffix.length));
      }
    }
    const keys = new Set([name, ...qualified].map(modelKey));
    return resolveModels(candidate).choices.filter(choice =>
      keys.has(modelKey(choice.label)) || keys.has(modelKey(choice.id)))
      .map(choice => ({ agent: candidate, model: choice.id }));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function dispatchVoiceEfforts(agent: AgentType, model: string | null, resolveModels: ResolveHarnessModelCatalog) {
  const reported = model && resolveModels(agent).choices.find(choice => choice.id === model);
  if (reported && reported.reasoning === false) return [];
  const atLaunch = launchEffortLevels(agent, model);
  return effortPickerLevels(agent, model).filter(level => atLaunch.includes(level));
}

export function spokenDispatchEffort(reference: unknown, speech: string, agent: AgentType, model: string | null,
  resolveModels: ResolveHarnessModelCatalog) {
  if (reference === null && clearsOverride(speech, "effort")) return "";
  const effortWords = (text: string) => words(text).replace(/\b(?:extra|x) high\b/gu, "xhigh");
  const name = spokenReference(typeof reference === "string" ? effortWords(reference) : reference, effortWords(speech));
  if (name === "default") return "";
  return dispatchVoiceEfforts(agent, model, resolveModels).find(choice => choice === name);
}
