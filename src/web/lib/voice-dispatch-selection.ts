import { AGENT_IDENTITY } from "@shared/agent.ts";
import { effortPickerLevels, launchEffortLevels } from "@shared/harness-capabilities.ts";
import type { AgentType } from "@shared/types.ts";
import type { WorkStreamSummary } from "@shared/work-stream.ts";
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

/** Local resolution result for a spoken Dispatch Work stream selection (View 09 Option A). */
export type WorkStreamVoiceResolution =
  | { kind: "default" }
  | { kind: "match"; stream: WorkStreamSummary }
  | { kind: "ambiguous"; candidates: WorkStreamSummary[]; spoken: string }
  | { kind: "archived"; stream: WorkStreamSummary }
  | { kind: "unknown"; spoken: string };

function clearsWorkStream(speech: string): boolean {
  const target = "(?:work ?stream|stream)";
  const clear = `(?:clear|reset|remove) (?:the )?${target}(?: to (?:the )?default)?`;
  const useDefault = `(?:use|put (?:it |this )?in|set (?:the )?${target} to) (?:the )?default(?: ${target})?`;
  const noStream = `(?:no|without a) ${target}`;
  const command = new RegExp(`^(?:(?:actually|please) )*(?:${clear}|${useDefault}|${noStream})$`, "u");
  return speech.split(/[;,.!?]|\b(?:and|then)\b/iu).some((clause) => command.test(words(clause)));
}

/**
 * True when the spoken phrase explicitly selects or resets to Default (no work stream).
 * Independent of open/archived catalogue pages so an explicit Default reset never fails
 * on a pagination error.
 */
export function isSpokenWorkStreamDefault(reference: unknown, speech: string): boolean {
  if (reference === null) return clearsWorkStream(speech);
  const spoken = spokenReference(reference, speech);
  return spoken === "default" || spoken === "default stream" || spoken === "default work stream";
}

/** Non-Default local resolution result when explicit Default was already checked. */
export type NonDefaultWorkStreamVoiceResolution = Exclude<
  WorkStreamVoiceResolution,
  { kind: "default" }
>;

/**
 * Resolve a non-Default verbatim spoken work stream reference locally against open and archived
 * stream lists. Exact archived names are refused before partial open-stream matching so speaking
 * an archived name ("Old Launch") never selects an open sibling ("Old Launch v2").
 */
export function spokenNonDefaultWorkStream(
  reference: unknown,
  speech: string,
  openStreams: readonly WorkStreamSummary[],
  archivedStreams: readonly WorkStreamSummary[] = [],
): NonDefaultWorkStreamVoiceResolution | undefined {
  if (reference === null) return undefined;
  const spoken = spokenReference(reference, speech);
  if (!spoken) return undefined;

  const exact = openStreams.filter((stream) => words(stream.name) === spoken);
  if (exact.length === 1) return { kind: "match", stream: exact[0]! };
  if (exact.length > 1) return { kind: "ambiguous", candidates: exact, spoken };

  // Refuse exact archived-name matches before partial open-stream matching so speaking an
  // archived stream never dispatches into a similarly named open stream.
  const exactArchived = archivedStreams.find((stream) => words(stream.name) === spoken);
  if (exactArchived) return { kind: "archived", stream: exactArchived };

  const partialMatches = openStreams.filter((stream) => words(stream.name).includes(spoken));
  if (partialMatches.length === 1) return { kind: "match", stream: partialMatches[0]! };
  if (partialMatches.length > 1) {
    return { kind: "ambiguous", candidates: partialMatches, spoken };
  }
  return { kind: "unknown", spoken };
}

/**
 * Resolve a verbatim spoken work stream reference locally against the full open stream list.
 * Never invents or guesses across archived streams: exact archived names are refused before
 * partial open-stream matching so speaking an archived name ("Old Launch") never selects an
 * open sibling ("Old Launch v2"). Returns `ambiguous` when multiple open streams share the
 * spoken phrase, and `unknown` when none match so the draft stays untouched.
 */
export function spokenDispatchWorkStream(
  reference: unknown,
  speech: string,
  openStreams: readonly WorkStreamSummary[],
  archivedStreams: readonly WorkStreamSummary[] = [],
): WorkStreamVoiceResolution | undefined {
  if (isSpokenWorkStreamDefault(reference, speech)) return { kind: "default" };
  return spokenNonDefaultWorkStream(reference, speech, openStreams, archivedStreams);
}

export type AsyncVoiceWorkStreamNotice =
  | { kind: "ambiguous"; spoken: string; candidates: WorkStreamSummary[] }
  | { kind: "warning"; message: string }
  | null;

export type AsyncVoiceWorkStreamOutcome =
  | { status: "stale" }
  | { status: "noop" }
  | { status: "apply"; workStreamId: string | null; notice: null }
  | { status: "notice"; notice: Exclude<AsyncVoiceWorkStreamNotice, null> };

/**
 * Resolve a spoken work stream asynchronously after walking remaining open and archived pages.
 * Drops the result cleanly if `currentGeneration()` moved while the page walk was in flight
 * (for example after a manual edit, Reset to Default, or a newer voice utterance).
 */
export async function resolveAsyncVoiceWorkStream(params: {
  reference: unknown;
  speech: string;
  generation: number;
  currentGeneration: () => number;
  loadAllOpen: () => Promise<
    { ok: true; streams: WorkStreamSummary[] } | { ok: false; error: string }
  >;
  loadAllArchived?: () => Promise<
    { ok: true; streams: WorkStreamSummary[] } | { ok: false; error: string }
  >;
  archivedStreams: readonly WorkStreamSummary[];
}): Promise<AsyncVoiceWorkStreamOutcome> {
  if (isSpokenWorkStreamDefault(params.reference, params.speech)) {
    return { status: "apply", workStreamId: null, notice: null };
  }
  const loaded = await params.loadAllOpen();
  if (params.currentGeneration() !== params.generation) {
    return { status: "stale" };
  }
  if (!loaded.ok) {
    return { status: "notice", notice: { kind: "warning", message: loaded.error } };
  }
  let allArchived = params.archivedStreams;
  if (params.loadAllArchived) {
    const loadedArchived = await params.loadAllArchived();
    if (params.currentGeneration() !== params.generation) {
      return { status: "stale" };
    }
    if (!loadedArchived.ok) {
      return { status: "notice", notice: { kind: "warning", message: loadedArchived.error } };
    }
    allArchived = loadedArchived.streams;
  }
  const res = spokenNonDefaultWorkStream(
    params.reference,
    params.speech,
    loaded.streams,
    allArchived,
  );
  if (!res) return { status: "noop" };
  switch (res.kind) {
    case "match":
      return { status: "apply", workStreamId: res.stream.id, notice: null };
    case "ambiguous":
      return {
        status: "notice",
        notice: { kind: "ambiguous", spoken: res.spoken, candidates: res.candidates },
      };
    case "archived":
      return {
        status: "notice",
        notice: {
          kind: "warning",
          message: `“${res.stream.name}” is archived - draft unchanged.`,
        },
      };
    case "unknown":
      return {
        status: "notice",
        notice: {
          kind: "warning",
          message: `No open work stream matches “${res.spoken}” - draft unchanged.`,
        },
      };
  }
}
