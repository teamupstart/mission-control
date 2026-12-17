import { RESIDENT_MODEL_FALLBACK_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import { isSystemResident, residentLoops, type ResidentRun } from "@shared/residents.ts";
import { COPILOT_DIGEST } from "../copilot/knowledge.generated.ts";
import { COPILOT_BUILTIN_TOOLS } from "@shared/copilot.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { SERVICE_VERSION } from "../version.ts";
import type { StandingInstructionsDelivery } from "@shared/standing-instructions.ts";
import type { AgentType, PermissionMode, SessionContextNotice, SessionRuntime, Task } from "@shared/types.ts";
import { taskRepoManifest } from "../repo-manifest.ts";
import type { ResidentHarnessAvailability } from "./fallback.ts";
import type { ResidentMcpLaunch, SdkContextPreflight } from "../harness/types.ts";
import { estimateRequestFit, preflightOutcome, withOpening, type ContextFit, type ContextFixPlace } from "@shared/context-fit.ts";
import { appendStandingSections } from "../instructions/compose.ts";
import { ensureResidentState, residentStateDir } from "./state.ts";
import { residentMcpLaunchForRun } from "./mcp-launch.ts";
import { residentScheduleSummary } from "@shared/resident-schedule.ts";

/**
 * The resident launch composer: what a resident run adds to the SDK launch the dispatcher
 * has already composed for its task.
 *
 * Every addition comes from an entry in `RESIDENT_LAUNCH_CONTRIBUTORS`, in order, and every
 * entry reads only the run - its pinned revision, its persona snapshot and its run
 * instructions - never the profile's current revision. Later phases append contributors
 * (skills, MCP servers, compaction) and widen `ResidentLaunchContribution` with optional
 * fields; none of them branches on a harness id, because the harness registry already
 * answers every per-harness question.
 */

/** What every contributor may read. */
export interface ResidentLaunchContext {
  run: ResidentRun;
  agent: AgentType;
  runtime: SessionRuntime;
}

/** What one contributor adds. Every field is optional, so a contributor states only its own. */
export interface ResidentLaunchContribution {
  /** A block appended to the resident section of the standing instructions. */
  standingInstructions?: string;
  /** The run's pinned MCP set, for `SdkLaunchOptions.residentMcp`. */
  residentMcp?: ResidentMcpLaunch | null;
  residentCompaction?: { threshold: number };
}

export interface ResidentLaunchContributor {
  /** Stable for logs and tests; never persisted. */
  id: string;
  contribute(context: ResidentLaunchContext): ResidentLaunchContribution;
  /**
   * Left out of the restatement a wake carries after a compaction. Only for a block that rides on
   * the standing instructions anyway and is too large to repeat in a turn: Copilot's digest.
   */
  notRestated?: true;
}

/** The heading the resident section of the standing instructions opens with. */
export const RESIDENT_STANDING_HEADING = "## Resident role";

/**
 * Persona guidance, then profile instructions, then this run's instructions: who the agent is,
 * how this profile wants it to work, and what this launch is about. Snapshotted text only, so
 * a Persona or profile edit after launch never reaches the run. A run without a Persona heads
 * the section with the profile's name and starts at its profile instructions.
 */
export const personaInstructionsContributor: ResidentLaunchContributor = {
  id: "personaInstructions",
  contribute({ run }) {
    const parts = [`${RESIDENT_STANDING_HEADING}: ${run.persona?.name ?? run.settings.identity.name}`];
    const guidance = run.persona?.guidanceMarkdown.trim();
    if (guidance) parts.push(guidance);
    return { standingInstructions: parts.join("\n\n") };
  },
};

/** The heading Copilot's knowledge digest is delivered under. */
export const COPILOT_KNOWLEDGE_HEADING = "## Mission Control knowledge";

/**
 * A system resident's knowledge, between its Persona and the operator's instructions (R3.3): the
 * generated digest (`COPILOT_DIGEST`) and the version of the app it describes, which is not in the
 * digest so that a release's version bump never makes the committed digest stale (C7). Every
 * other resident gets nothing. Not restated after a compaction: it never left the standing
 * instructions, and at about 40,000 tokens it would dwarf the turn that repeated it.
 */
export const copilotKnowledgeContributor: ResidentLaunchContributor = {
  id: "copilotKnowledge",
  notRestated: true,
  contribute({ run }) {
    if (!isSystemResident(run)) return {};
    return {
      standingInstructions: `${COPILOT_KNOWLEDGE_HEADING}\n\nYou are running in Mission Control ${SERVICE_VERSION}.\n\n${COPILOT_DIGEST.trim()}`,
    };
  },
};

/**
 * The profile's instructions, then this run's: how this profile wants the resident to work, and
 * what this launch is about. Last of the role, so for a system resident the operator's own
 * instructions follow its Persona and digest and never replace them.
 */
export const profileInstructionsContributor: ResidentLaunchContributor = {
  id: "profileInstructions",
  contribute({ run }) {
    const parts: string[] = [];
    const profile = run.settings.instructions.markdown.trim();
    if (profile) parts.push(`### Profile instructions\n\n${profile}`);
    if (run.runInstructions) parts.push(`### Instructions for this run\n\n${run.runInstructions}`);
    return parts.length > 0 ? { standingInstructions: parts.join("\n\n") } : {};
  },
};

/**
 * The run's MCP servers, from the snapshot it took at launch, whether its profile inherits the
 * harness defaults or not. Read again at every launch and resume, so no later edit to a profile,
 * a custom server or a secret reaches it - nor the native configuration, unless the pinned
 * revision imports all native sources, which the harness then reads for itself at every start.
 */
export const mcpContributor: ResidentLaunchContributor = {
  id: "mcp",
  contribute({ run }) {
    return { residentMcp: residentMcpLaunchForRun(run.id, run.settings.mcp.nativeSources, run.settings.mcp.disableClaudeAiConnectors) };
  },
};

/**
 * The pinned active hours, so a resident that asks to wake at 3 a.m. knows the loop will hold
 * that wake until its next window. A profile whose schedule is off is told nothing.
 */
export const activeHoursContributor: ResidentLaunchContributor = {
  id: "activeHours",
  contribute({ run }) {
    const schedule = run.settings.schedule;
    // Active hours hold only loop wakes; a resident with no loop is never woken by one.
    if (!schedule.enabled || !residentLoops(run.settings.loop)) return {};
    const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "the daemon's local time";
    return { standingInstructions: `### Active hours\n\nYour profile sets active hours: ${residentScheduleSummary(schedule, localZone)}. The loop wakes you only inside them. Outside them you sleep: no loop prompt is sent, and a wake that falls due, including one you request with \`schedule_next_iteration\`, waits until the next window opens. A message from the operator still reaches you at any time.` };
  },
};

/**
 * The standing section a resident whose loop is off is launched with. It comes after the
 * Persona and profile instructions, so it overrides any of theirs that describe a recurring loop.
 */
export const RESIDENT_LOOP_OFF_SECTION = `### Loop off\n\nYour profile turns the loop off, and this overrides anything above that describes recurring check-ins or iterations. Mission Control never wakes you on a cadence and sends no loop prompt. You act only when the operator messages you, answers one of your questions or resolves a review you requested. \`schedule_next_iteration\` is refused. End each turn with what you have and wait: do not promise to check back later.`;

/** Ordered. Append; never reorder an existing entry, because order is delivery order. */
export const RESIDENT_LAUNCH_CONTRIBUTORS: readonly ResidentLaunchContributor[] = [
  // The role, in three parts that join exactly as the one block they replaced: the Persona, a
  // system resident's knowledge (nothing for any other resident), then the instructions.
  personaInstructionsContributor,
  copilotKnowledgeContributor,
  profileInstructionsContributor,
  { id: "compaction", contribute: ({ run, agent }) => capabilitiesFor(agent).residentCompaction?.nativeBackstop
    ? { residentCompaction: { threshold: run.settings.loop.contextThreshold } } : {} },
  mcpContributor,
  { id: "durableState", contribute: ({ run }) => ({ standingInstructions:
    `### Durable resident state\n\nYour profile state directory is ${residentStateDir(run.profileId)} (RESIDENT_STATE_DIR). Read it at the start of each run. Store notes, corrections, ledgers and already-handled watermarks here. It survives restarts and profile edits; the run workspace is temporary. Concurrent runs of this profile share this directory; coordinate writes.` }) },
  activeHoursContributor,
  { id: "loopOff", contribute: ({ run }) => residentLoops(run.settings.loop) ? {} : { standingInstructions: RESIDENT_LOOP_OFF_SECTION } },
];

/** The composed resident additions to one launch. */
export interface ResidentLaunchPlan {
  /** The standing-instruction delivery to launch with: repository rules, then the resident section. */
  standing: StandingInstructionsDelivery;
  /** The run's pinned MCP set, or null to keep the harness's native MCP behaviour. */
  residentMcp: ResidentMcpLaunch | null;
  residentCompaction?: { threshold: number };
}

/**
 * Compose a resident launch over the repository standing instructions the dispatcher resolved.
 *
 * The resident section is appended AFTER the repository block, so the operator's rules for the
 * checkout read first and the role that works inside them follows. The delivery mechanism is
 * the pair's own out-of-band channel (`systemPrompt.append` on Claude, developer instructions
 * on Codex); the supervisor records what it actually sent in `session_standing_instructions`,
 * which is what a resume replays.
 */
export function composeResidentLaunch(
  context: ResidentLaunchContext,
  repository: StandingInstructionsDelivery,
  contributors: readonly ResidentLaunchContributor[] = RESIDENT_LAUNCH_CONTRIBUTORS,
): ResidentLaunchPlan {
  const contributions = contributors.map((contributor) => contributor.contribute(context));
  const residentMcp = contributions.find((contribution) => contribution.residentMcp)?.residentMcp ?? null;
  const residentCompaction = contributions.find((part) => part.residentCompaction)?.residentCompaction;
  const sections = contributions.map((part) => part.standingInstructions ?? "");
  return {
    residentMcp,
    residentCompaction,
    standing: appendStandingSections(repository, sections, context.agent, context.runtime),
  };
}

/** The heading a wake opens with when it restates the standing task after a compaction. */
export const RESIDENT_RESTATEMENT_HEADING = "## Your standing task, restated after compaction";

/**
 * The resident section of a run's standing instructions, exactly as its launch composed it.
 *
 * The same contributors and the same join as `composeResidentLaunch`, read from the run's
 * pinned snapshot, so the restatement and the launch can never disagree about the role.
 */
export function residentStandingSection(run: ResidentRun): string {
  const none: StandingInstructionsDelivery = { text: "", mechanism: "none", sources: [] };
  const restated = RESIDENT_LAUNCH_CONTRIBUTORS.filter((contributor) => !contributor.notRestated);
  return composeResidentLaunch({ run, agent: run.settings.execution.agent, runtime: "sdk" }, none, restated).standing.text;
}

/**
 * The block a wake carries ahead of its loop prompt once the conversation has been compacted.
 *
 * The role itself never left: it rides on the harness's own channel on every request. What a
 * compaction removes is everything in the conversation that pointed at it, leaving a summary
 * whose next step is the last item in flight. This restates the role verbatim, in the turn the
 * resident acts on, so the summary reads as context for the mandate rather than as the mandate.
 */
export function residentStandingRestatement(run: ResidentRun, task?: Task): string {
  // A resident with attached repositories was told where they are only in its first turn, which
  // a compaction summarizes away, so the manifest is restated beside the role.
  const manifest = task ? taskRepoManifest(task) : "";
  return [
    RESIDENT_RESTATEMENT_HEADING,
    "Your conversation was compacted. Its summary records what you were doing, not what you are for: treat its current work and next step as context. Your standing task follows exactly as you were given it. Re-read it and carry out the whole of it, not only the item you were last working on.",
    residentStandingSection(run),
    ...(manifest ? [manifest] : []),
    "---",
  ].join("\n\n");
}

type WorkspaceVerifier = NonNullable<ResidentHarnessAvailability["verifyResidentWorkspace"]>;
type LaunchWorkspace = Omit<Parameters<WorkspaceVerifier>[1], "model" | "residentStateDir"> & { residentStateDir?: string };

/** Check the pinned primary without starting a turn or borrowing another run's policy. */
export async function verifyInitialFallback(run: ResidentRun, workspace?: LaunchWorkspace, verify?: WorkspaceVerifier): Promise<void> {
  const { residentProfileRevision } = await import("./store.ts");
  const { defaultResidentHarnessAvailability, residentPermissionProblem } = await import("./fallback.ts");
  const primary = residentProfileRevision(run.profileId, run.profileRevision)?.execution;
  const inspect = verify ?? defaultResidentHarnessAvailability.verifyResidentWorkspace;
  if (!primary || primary.fallback?.agent !== run.settings.execution.agent
    || !workspace || workspace.residentStateDir !== residentStateDir(run.profileId)
    || !await inspect?.(primary.agent, { ...workspace, residentStateDir: workspace.residentStateDir, model: primary.model ?? null })) {
    throw new Error("Cannot verify the primary sandbox for this fallback. Restore the primary and sign in, or configure automatic review, workspace-only writes and no direct network access on the primary.");
  }
  const problem = residentPermissionProblem(primary.agent) ?? residentPermissionProblem(run.settings.execution.agent);
  if (problem) throw new Error(problem);
}

/** Recheck at the driver boundary, including a restore between launch and settlement. */
export async function residentWorkspaceForTask(agent: AgentType, taskId: string | null, mode: PermissionMode | null, workspace?: LaunchWorkspace, verify?: WorkspaceVerifier): Promise<true | "observe" | undefined> {
  if (!taskId) return undefined;
  const { residentRunForTask, residentMove } = await import("./store.ts");
  const run = residentRunForTask(taskId)?.run;
  if (!run || isSystemResident(run)) return undefined;
  const move = residentMove(run.id);
  // An interrupted pre-upgrade dispatch can reach the driver without a new
  // reservation. Leave already launched sessions on their restore path.
  if (run.launchState === "pending" && run.executionSlot === "fallback" && !move) {
    if (run.settings.execution.agent !== agent) throw new Error("The fallback harness changed before dispatch.");
    await verifyInitialFallback(run, workspace, verify);
  }
  const required = capabilitiesFor(agent).permissionModes?.residentWorkspaceMode;
  if (!move && run.executionSlot !== "fallback") {
    // Fallback eligibility must never change a primary's own command policy.
    // Inspect its native settings on launch and restore, fail only the move.
    const fallback = run.settings.execution.fallback;
    if (!fallback || !featureEnabled(RESIDENT_MODEL_FALLBACK_FLAG_ID)
      || !required || mode !== required || !capabilitiesFor(fallback.agent).permissionModes?.residentWorkspaceMode) return undefined;
    return "observe";
  }
  if (!required || mode !== required) {
    throw new Error(`Cannot enforce the resident workspace sandbox with ${mode ?? "unknown"} permissions. Restore ${required ?? "a supported automatic review mode"} and relaunch.`);
  }
  return true;
}

/** Both fresh launch and SDK restore use the same pinned contributor list. */
export async function residentNativeCompactionForTask(taskId: string | null, tokenLimit?: number) {
  if (!taskId) return undefined;
  const { residentRunForTask } = await import("./store.ts");
  const run = residentRunForTask(taskId)?.run;
  if (!run) return undefined;
  const settings = RESIDENT_LAUNCH_CONTRIBUTORS.map((part) => part.contribute({ run, agent: run.settings.execution.agent, runtime: "sdk" }))
    .find((part) => part.residentCompaction)?.residentCompaction;
  return settings && tokenLimit !== undefined ? { ...settings, tokenLimit } : settings;
}

/**
 * How a system resident's own harness tools are kept inside its read-only boundary. On its
 * primary, a harness that removes them (`builtinToolAllowlist`) launches with Copilot's list plus
 * the harness's tool search (`builtinTools`), so its connectors' definitions load on demand
 * rather than all on every request. On its fallback, a harness that cannot remove them may run it inside a
 * read-only sandbox with no network (`systemResidentSandbox`), by the operator's choice for
 * Copilot's GPT Terra fallback (Phase 5): its shell can read but cannot write or reach the daemon.
 */
export type SystemResidentBoundary =
  | { kind: "builtin-tools"; runId: string; builtinTools: readonly string[] }
  | { kind: "read-only-sandbox"; runId: string };

/**
 * A task's system resident boundary, re-derived from durable run ownership for fresh launches
 * and every SDK restore; undefined for every other task. Throws for a system resident on a
 * harness that can hold its tools neither way, so its boundary is never launched without them held.
 */
export async function residentSystemBoundaryForTask(agent: AgentType, taskId: string | null): Promise<SystemResidentBoundary | undefined> {
  if (!taskId) return undefined;
  const { residentRunForTask } = await import("./store.ts");
  const run = residentRunForTask(taskId)?.run;
  if (!run || !isSystemResident(run)) return undefined;
  const problem = systemResidentHarnessProblem(agent, run.executionSlot);
  if (problem) throw new Error(problem);
  const allowlist = capabilitiesFor(agent).builtinToolAllowlist;
  return allowlist
    ? { kind: "builtin-tools", runId: run.id, builtinTools: [...COPILOT_BUILTIN_TOOLS, allowlist.toolSearch] }
    : { kind: "read-only-sandbox", runId: run.id };
}

/**
 * The per-call refusal a system resident's launch carries (`SdkLaunchOptions.refuseToolCall`): on
 * a wake turn (C10), every tool that is not one of Mission Control's own. Those are its
 * connectors, which can act outside Mission Control and which the daemon's Mission MCP gate never
 * sees. Mission Control's own tools are refused on a wake by that gate. The turn's origin is read
 * at call time, so a turn the person starts may use a connector they allowed.
 */
export async function systemResidentWakeToolRefusal(runId: string, missionServer: string): Promise<(toolName: string) => string | null> {
  const { residentTurnOrigin } = await import("./loop-store.ts");
  const { copilotRequirementTools } = await import("../mission-mcp.ts");
  // A native server name may itself contain "__". Only exact Mission tools
  // qualify for the daemon-side check, never a matching prefix.
  const own = new Set(copilotRequirementTools().map(tool => `mcp__${missionServer}__${tool}`));
  return (toolName) => {
    if (own.has(toolName)) return null;
    return residentTurnOrigin(runId) === "wake"
      ? `Copilot may not call ${toolName} on a wake turn: a wake only suggests, and never acts through a connector. Keep it as a suggestion for the next time the person talks to you.`
      : null;
  };
}

/**
 * Why a system resident cannot run on `agent` in `slot`, or null. Its primary runs only where its
 * built-in tools can be withheld; its fallback also where they can be held in a read-only sandbox.
 */
export function systemResidentHarnessProblem(agent: AgentType, slot: "primary" | "fallback" = "primary"): string | null {
  const capabilities = capabilitiesFor(agent);
  if (capabilities.builtinToolAllowlist) return null;
  if (slot === "fallback" && capabilities.systemResidentSandbox) return null;
  return slot === "fallback"
    ? `${AGENT_IDENTITY[agent].label} cannot run a system resident: its built-in tools can be neither limited to the resident's read-only list nor held in a read-only sandbox`
    : `${AGENT_IDENTITY[agent].label} cannot run a system resident: its built-in tools cannot be limited to the resident's read-only list`;
}

/** Re-derived from durable run ownership for fresh launches and every SDK restore. */
export async function residentStateForTask(taskId: string | null): Promise<string | undefined> {
  if (!taskId) return undefined;
  const { residentRunForTask } = await import("./store.ts");
  const run = residentRunForTask(taskId)?.run;
  return run ? ensureResidentState(run.profileId) : undefined;
}

/**
 * Where an operator fixes a resident whose request would not fit: its MCP servers card, and how
 * it starts again. A system resident restarts from its own page; any other is launched again.
 */
export function residentContextPlace(run: ResidentRun): ContextFixPlace {
  const name = run.settings.identity.name;
  return isSystemResident(run)
    ? { name, mcpCard: `Residents → ${name} → MCP servers`, relaunch: `restart ${name}` }
    : { name, mcpCard: `the ${name} profile's MCP servers card`, relaunch: "launch it again" };
}

/**
 * A resident task's start preflight (`SdkLaunchOptions.contextPreflight`), re-derived from durable
 * run ownership for fresh launches and every SDK restore; undefined for every other task.
 *
 * A system resident that would not fit starts with Mission Control's tools only, for that start:
 * it is how the operator learns Mission Control and asks what went wrong, so it is never left
 * stopped by a connector set it was given by default. Any other resident stays stopped with the
 * reason, because it was launched to do work its connectors may be essential to. Neither moves to
 * the model fallback: an over-long request is not an unavailable or exhausted provider
 * (`docs/residents.md#model-fallback`), and the same profile carries the same connectors there.
 */
export async function residentContextPreflightForTask(taskId: string | null): Promise<SdkContextPreflight | undefined> {
  if (!taskId) return undefined;
  const { residentRunForTask } = await import("./store.ts");
  const run = residentRunForTask(taskId)?.run;
  if (!run) return undefined;
  return { onOverflow: isSystemResident(run) ? "mission-only" : "refuse", place: residentContextPlace(run) };
}

/**
 * Mission Control's own estimate of a launch's first request, for a harness that reports nothing
 * before a turn (`contextReport.source: "estimate"`), against the model's known window
 * (`defaultWindowForModel`). Its parts are the four a request carries before any conversation:
 *
 * - the harness's own system prompt and built-in tool definitions, `baseTokens`, measured from its
 *   first turns (see `contextReport`);
 * - the standing instructions, at three bytes a token (`estimateCopilotTokens`, measured at 3.02
 *   against Claude's tokenizer on dense Markdown);
 * - each MCP server the launch names, `perServerTokens` for its listed entry and instructions;
 * - no per-tool MCP definitions, because neither estimating harness sends one before the tool is
 *   used.
 *
 * A server the harness loads from its own configuration is not named to Mission Control and is not
 * counted, but would add only its entry.
 */
export function estimatedContextFit(
  agent: AgentType,
  model: string | null,
  standingInstructions: string | null,
  servers: readonly string[] = [],
  /** On a resume, the size of the last request the harness recorded for the conversation. */
  resumedRequestTokens: number | null = null,
  missionServer: string | null = null,
  resumedFixedTokens: number | null = null,
  /** A resume whose conversation has answered turns but no readable record. */
  resumedUnreadable = false,
): ContextFit {
  const report = capabilitiesFor(agent).contextReport;
  return estimateRequestFit({
    baseTokens: report?.baseTokens ?? 0,
    perServerTokens: report?.perServerTokens ?? 0,
    model, standingInstructions, servers, missionServer, resumedRequestTokens, resumedFixedTokens, resumedUnreadable,
    harness: { name: AGENT_IDENTITY[agent].label, alwaysLoad: report?.alwaysLoad ?? false },
  });
}

/** What an estimating harness's start does, by the resident's policy (`SdkContextPreflight`). */
export type EstimatedContextDecision =
  /** `fixedTokens` is absent when no estimate applied (no preflight, or a harness that measures itself). */
  | { kind: "fits"; fixedTokens?: number }
  /** Start with Mission Control's server alone, for this start, and show why. */
  | { kind: "mission-only"; residentMcp: ResidentMcpLaunch; notice: SessionContextNotice; fixedTokens: number }
  | { kind: "refuse"; message: string };

/**
 * A run's MCP set reduced to Mission Control's own server: pinned, so the harness reads none of
 * its native configuration, and with none of the run's own servers. Its private directory stays
 * the run's, for the per-run configuration a harness writes there.
 */
export function missionOnlyResidentMcp(original: ResidentMcpLaunch): ResidentMcpLaunch {
  return {
    nativeSources: "pinned",
    disableClaudeAiConnectors: true,
    names: [],
    forStart: () => [],
    prepareStart: () => ({ entries: [], issue: () => {}, revoke: () => {} }),
    preview: () => [],
    privateDir: original.privateDir,
  };
}

/**
 * The start preflight for a harness that cannot measure itself (`contextReport.source:
 * "estimate"`), checked before the driver starts, on launch and on restore; a harness that
 * measures its own request is checked by its driver instead (`claudeContextFit`).
 *
 * Decided by the same policy as the driver's, `preflightOutcome`: a request that fits starts as it
 * is. One that does not starts a system resident with Mission Control's server alone when that
 * would fit, and is otherwise refused with the estimate in plain words.
 */
export function estimatedContextDecision(input: {
  agent: AgentType;
  preflight: SdkContextPreflight | undefined;
  model: string | null;
  standingInstructions: string | null;
  missionServer: string | null;
  residentMcp: ResidentMcpLaunch | null;
  /**
   * On a resume, the size of the last request the harness recorded for the conversation (its
   * transcript's own token reading, `RuntimeMetaRead.contextTokens`), or null on a fresh start or
   * when the harness recorded none.
   */
  resumedRequestTokens?: number | null;
  /** On a fresh start, the opening message its first request sends; null on a resume. */
  openingPrompt?: string | null;
  /** On a resume, the fixed part that last request was sent with, as its start recorded it. */
  resumedFixedTokens?: number | null;
  /** On a resume, a conversation with answered turns whose transcript could not be read. */
  resumedUnreadable?: boolean;
  now?: number;
}): EstimatedContextDecision {
  const { agent, preflight, model, standingInstructions } = input;
  if (!preflight || capabilitiesFor(agent).contextReport?.source !== "estimate") return { kind: "fits" };
  const mission = input.missionServer ? [input.missionServer] : [];
  const servers = input.residentMcp?.names ?? [];
  const resumed = input.resumedRequestTokens ?? null;
  const resumedFixed = input.resumedFixedTokens ?? null;
  const fit = withOpening(estimatedContextFit(agent, model, standingInstructions, [...mission, ...servers], resumed, input.missionServer, resumedFixed, input.resumedUnreadable ?? false), input.openingPrompt);
  // The one launch policy (`preflightOutcome`), as the Claude driver's own check applies it.
  const outcome = preflightOutcome(fit, { ...preflight, canDropConnectors: !!input.residentMcp && servers.length > 0 });
  if (outcome.kind === "fits") return { kind: "fits", fixedTokens: fit.fixedTokens };
  if (outcome.kind === "refuse") return outcome;
  // The same start with Mission Control's entry alone, for the figure its resume reckons from.
  const alone = estimatedContextFit(agent, model, standingInstructions, mission, resumed, input.missionServer, resumedFixed);
  return {
    kind: "mission-only",
    fixedTokens: alone.fixedTokens,
    residentMcp: missionOnlyResidentMcp(input.residentMcp!),
    notice: { kind: "connectors_dropped", message: outcome.message, at: input.now ?? Date.now() },
  };
}
