import { defaultWindowForModel, modelLabel } from "./model.ts";
import { estimateCopilotTokens } from "./copilot.ts";
import type { SessionContextNotice } from "./types.ts";

/** The short label a context notice carries on a card and in the console. */
export const CONTEXT_NOTICE_LABELS: Record<SessionContextNotice["kind"], string> = {
  connectors_dropped: "Connectors off",
  turn_overflow: "Did not fit",
};

// Whether a launch's request fits its model's context window, and the plain words Mission Control
// uses when it does not: before a resident starts or resumes (the preflight), and after any turn a
// provider refused as too long. Browser-safe: no `node:` imports. See
// `docs/residents.md#when-a-launch-would-not-fit`.

/** One part of a request and its size in tokens: an MCP server, or the standing instructions. */
export interface ContextShare {
  name: string;
  tokens: number;
}

/**
 * Where a size came from.
 *
 * - `harness`: the harness measured its own request. Claude Code's context breakdown
 *   (`getContextUsage`, summary detail) counts every part locally from its length, without calling
 *   the token-count API, so it is an estimate too, but of exactly what Claude Code would send.
 * - `estimate`: Mission Control's own estimate of what it knows the launch carries, three bytes a
 *   token (`estimateCopilotTokens`), for a harness that reports nothing before a turn.
 * - `provider`: the provider's own count, from the error that refused a turn.
 */
export type ContextSizeSource = "harness" | "estimate" | "provider";

/** One measurement of a launch's request against its model's window. */
export interface ContextFit {
  source: ContextSizeSource;
  /** The model the window belongs to, as the harness named it. */
  model: string | null;
  /** The window measured against, in tokens. */
  window: number;
  /**
   * Everything that is sent before the conversation: system prompt, standing instructions, the
   * tool definitions sent on every request and MCP server instructions.
   */
  fixedTokens: number;
  /**
   * The conversation the request carries: on a resume, what it already holds; on a fresh start, the
   * opening message the first request sends (`openingTokens`).
   */
  conversationTokens: number;
  /** MCP servers whose tool definitions are sent on every request, largest first. */
  connectors: ContextShare[];
  /** The standing instructions' share of `fixedTokens`, when known. */
  instructionsTokens: number | null;
  /** Servers still connecting when measured, so not counted. */
  pendingConnectors: string[];
  /** The opening message's share of `conversationTokens`, on a fresh start; absent otherwise. */
  openingTokens?: number;
  /**
   * MCP servers whose tool definitions nobody sized: on an estimate of a Claude Code start it could
   * not measure, the connected or connecting servers besides Mission Control's, with their listed
   * tool counts (null when unlisted). Their tool names are counted in `fixedTokens` and nothing
   * more, so the fit is a floor and does not show the request fits (`contextDecision`). Absent on a
   * measurement, and on an estimate that names no such server.
   */
  unmeasured?: UnmeasuredConnector[];
  /**
   * The harness gave no MCP status when this was measured, though the start may carry servers
   * besides Mission Control's: none is known to be connected, still connecting or absent, so any
   * of them may have been left out (`contextDecision`).
   */
  statusUnread?: true;
  /**
   * A resume of a conversation that has an answered turn, whose transcript could not be found or
   * read: its size is unknown, so `conversationTokens` (0) is not its size (`contextDecision`).
   */
  conversationUnread?: true;
  /**
   * The harness the request is for, by the name a message gives it, and whether its MCP
   * configuration has `alwaysLoad` (`contextReport.alwaysLoad`). Absent on a fit built without
   * one, whose messages speak of "the harness" and keep the `alwaysLoad` advice.
   */
  harness?: { name: string; alwaysLoad: boolean };
}

/** One MCP server whose tool definitions could not be sized, and how many tools it listed. */
export interface UnmeasuredConnector {
  name: string;
  /** The tools it listed, or null when it listed none yet (still connecting, or not read). */
  tools: number | null;
  /** Still connecting when measured: its tools, whatever they will be, are not counted. */
  connecting?: true;
}

/**
 * Every server the decision cannot count: `unmeasured`, and any still connecting when a
 * measurement was taken (`pendingConnectors`), whose tools that measurement left out.
 */
export function unresolvedConnectors(fit: ContextFit): UnmeasuredConnector[] {
  const listed = fit.unmeasured ?? [];
  const named = new Set(listed.map((server) => server.name));
  return [...listed, ...fit.pendingConnectors.filter((name) => !named.has(name)).map((name) => ({ name, tools: null, connecting: true as const }))];
}

/**
 * `fit` with the opening message the first request sends added to its conversation: what a fresh
 * start's first request carries beyond the parts sent before any conversation. Three bytes a token.
 */
export function withOpening(fit: ContextFit, opening: string | null | undefined): ContextFit {
  const openingTokens = opening ? estimateCopilotTokens(opening) : 0;
  return openingTokens ? { ...fit, conversationTokens: fit.conversationTokens + openingTokens, openingTokens } : fit;
}

/**
 * Whether the whole request, the parts sent before any conversation and the conversation it
 * carries, is below the model's window: what the provider takes. A request that leaves the
 * harness little room to compact in still fits, and still starts; only one past the window is
 * refused, so a notice never says a request the model would take does not fit.
 */
export function contextFits(fit: ContextFit): boolean {
  return fit.fixedTokens + fit.conversationTokens < fit.window;
}

/**
 * What a preflight does with `fit`.
 *
 * - `overflow`: past the window, even counting only what is known to be sent. The messages say it
 *   would not fit (`connectorsDroppedMessage`, `launchRefusedMessage`).
 * - `unmeasured`: below the window on what is known, but with connectors that were not counted
 *   (`unresolvedConnectors`): tool definitions nobody sized, or a server still connecting, whose
 *   tools arrive after the measurement. Mission Control does not guess at their size: it does not
 *   claim the request fits, and treats it as not fitting, so a resident is never let into a loop
 *   of refused turns on a guess (`unmeasuredDroppedMessage`, `unmeasuredRefusedMessage`).
 * - `fits`: below the window, with every server counted.
 */
export function contextDecision(fit: ContextFit): "fits" | "overflow" | "unmeasured" {
  if (!contextFits(fit)) return "overflow";
  return fit.conversationUnread || fit.statusUnread || unresolvedConnectors(fit).length ? "unmeasured" : "fits";
}

/** What a resident's start does with its preflight (`preflightOutcome`). */
export type PreflightOutcome =
  | { kind: "fits" }
  /** Start with Mission Control's server alone, for this start, showing `message`. */
  | { kind: "mission-only"; message: string }
  | { kind: "refuse"; message: string };

/**
 * The one launch policy for a resident's start, whichever harness measured or estimated `fit`:
 * the Claude driver's own check and the estimating harnesses' (`estimatedContextDecision`) both
 * decide here.
 *
 * - A request that fits starts as it is.
 * - One that does not, or that could not be checked (`contextDecision`), starts a system resident
 *   (`onOverflow: "mission-only"`) with Mission Control's server alone when that helps: the
 *   connectors are what does not fit, or what could not be counted. A resumed conversation or an
 *   opening too large on its own is not helped by it.
 * - Anything else is refused, with the facts in plain words.
 *
 * `canDropConnectors` is the caller's: whether this start still has servers to drop and can drop
 * them, which a driver that already restarted without them, or already sent a turn, cannot.
 */
export function preflightOutcome(
  fit: ContextFit,
  policy: { onOverflow: "mission-only" | "refuse"; place: ContextFixPlace; canDropConnectors: boolean },
): PreflightOutcome {
  const decision = contextDecision(fit);
  if (decision === "fits") return { kind: "fits" };
  const unmeasured = decision === "unmeasured";
  // Dropping connectors does not shrink a conversation, so it never settles one of unknown size.
  const dropHelps = !fit.conversationUnread && (unmeasured || fitsWithoutConnectors(fit));
  if (policy.onOverflow === "mission-only" && policy.canDropConnectors && dropHelps) {
    return { kind: "mission-only", message: unmeasured ? unmeasuredDroppedMessage(fit, policy.place) : connectorsDroppedMessage(fit, policy.place) };
  }
  return { kind: "refuse", message: unmeasured ? unmeasuredRefusedMessage(fit, policy.place) : launchRefusedMessage(fit, policy.place) };
}

/** The tokens the named MCP servers take in `fit`. */
export function connectorTokens(fit: ContextFit): number {
  return fit.connectors.reduce((sum, share) => sum + share.tokens, 0);
}

/**
 * The part of a server's tools known to be sent on every request from the list a harness gave:
 * their names, which tool search lists even for the tools it defers. Their schemas and
 * descriptions are not counted: Claude Code's `mcp_status` carries no schema, and neither it nor
 * its `init` tool list says which tools are sent whole, so their size is unknown, not estimated
 * (`ContextFit.unmeasured`).
 */
export function toolNameTokens(tools: ReadonlyArray<{ name: string }>): number {
  return tools.reduce((sum, tool) => sum + estimateCopilotTokens(tool.name), 0);
}

/**
 * Mission Control's documented estimate of a request, for a harness that reports nothing before a
 * turn, or one that could not this time, against the model's known window (`defaultWindowForModel`):
 *
 * - the harness's own system prompt and built-in tool definitions, `baseTokens`, measured from it;
 * - the standing instructions, at three bytes a token (`estimateCopilotTokens`, measured at 3.02
 *   against Claude's tokenizer on dense Markdown);
 * - each MCP server the launch names, `perServerTokens` for its listed entry and instructions;
 * - on a resume, the conversation: whatever the last recorded request held beyond the fixed part
 *   it was sent with (`resumedFixedTokens`), carried into today's request beside today's.
 *
 * With `listedConnectors` it also counts the tool definitions of every server whose tools the
 * harness listed, its own configuration's included. Without them it cannot see per-tool MCP
 * definitions, nor a server the harness loads for itself. `missionServer` is counted but never
 * named as a connector.
 */
export function estimateRequestFit(input: {
  baseTokens: number;
  perServerTokens: number;
  model: string | null;
  standingInstructions: string | null;
  servers: readonly string[];
  missionServer?: string | null;
  resumedRequestTokens?: number | null;
  /**
   * The fixed part that last request was sent with, as its start recorded it
   * (`SdkSessionRow.contextFixedTokens`): what to take off it for the conversation alone, since a
   * profile or native configuration may have changed what is sent before the conversation since.
   * Absent for a start that recorded none: then nothing is taken off, and the whole last request
   * counts as conversation.
   */
  resumedFixedTokens?: number | null;
  /** A resume whose conversation has answered turns but no readable record (`conversationUnread`). */
  resumedUnreadable?: boolean;
  /** The harness the request is for (`ContextFit.harness`). */
  harness?: { name: string; alwaysLoad: boolean };
  /**
   * Servers whose tools the harness listed, each with its known share (`toolNameTokens`):
   * these replace the per-server entry for that name, and a server not in `servers`, one the
   * harness loaded from its own configuration, is added.
   */
  listedConnectors?: readonly ContextShare[];
}): ContextFit {
  const instructionsTokens = input.standingInstructions ? estimateCopilotTokens(input.standingInstructions) : 0;
  const listed = new Map((input.listedConnectors ?? []).map((share) => [share.name, share.tokens]));
  const unique = [...new Set([...input.servers, ...listed.keys()])];
  const shareOf = (name: string) => listed.get(name) ?? input.perServerTokens;
  const fixedTokens = input.baseTokens + instructionsTokens + unique.reduce((sum, name) => sum + shareOf(name), 0);
  const resumed = input.resumedRequestTokens ?? null;
  return {
    source: "estimate",
    model: input.model,
    window: defaultWindowForModel(input.model),
    fixedTokens,
    // That last request carried the fixed part too: what it held beyond it is the conversation.
    // With no record of the part it was sent with (a session from before it was kept), nothing is
    // taken off: today's part may be larger than that request's, and taking it off would count a
    // long conversation as none. The whole request then counts as conversation, which reads high.
    conversationTokens: resumed === null ? 0
      : input.resumedFixedTokens == null ? resumed
        : Math.max(0, resumed - input.resumedFixedTokens),
    connectors: unique.filter((name) => name !== input.missionServer).map((name) => ({ name, tokens: shareOf(name) }))
      .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name)),
    instructionsTokens,
    pendingConnectors: [],
    ...(input.resumedUnreadable && resumed === null ? { conversationUnread: true as const } : {}),
    ...(input.harness ? { harness: input.harness } : {}),
  };
}

/**
 * Whether dropping every connector `fit` names would make it fit: when it would not, as when the
 * resumed conversation itself is too large, starting with Mission Control's server alone would
 * not help and is not tried.
 */
export function fitsWithoutConnectors(fit: ContextFit): boolean {
  return contextFits({ ...fit, fixedTokens: fit.fixedTokens - connectorTokens(fit), connectors: [] });
}

/** How many servers a message names. */
const NAMED_CONNECTORS = 3;

/** "Datadog", "Datadog and Vercel", "Datadog, Vercel and Slack". */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** 1652246 -> "1,652,246". Fixed to `en-US`, so a message reads the same in every window. */
export function formatTokens(tokens: number): string {
  return Math.round(tokens).toLocaleString("en-US");
}

function modelName(fit: Pick<ContextFit, "model">): string {
  return modelLabel(fit.model) ?? "the model";
}

/** The largest servers, by name, and whether they are most of the request. */
function largestConnectors(fit: ContextFit): { names: string[]; tokens: number } {
  const top = fit.connectors.slice(0, NAMED_CONNECTORS);
  return { names: top.map((share) => share.name), tokens: fit.connectors.reduce((sum, share) => sum + share.tokens, 0) };
}

/** What is large, in one sentence. */
export function contextCauseSentence(fit: ContextFit, connectorsCause = false): string {
  const connectors = largestConnectors(fit);
  if (!connectorsCause && fit.conversationTokens > fit.fixedTokens) {
    return fit.openingTokens !== undefined && fit.openingTokens * 2 >= fit.conversationTokens
      ? `Its opening message is the largest part, about ${formatTokens(fit.openingTokens)} tokens.`
      : `The conversation itself is the largest part, about ${formatTokens(fit.conversationTokens)} tokens.`;
  }
  if (connectors.names.length > 0 && (connectorsCause || connectors.tokens * 2 >= fit.fixedTokens)) {
    const verb = connectors.names.length === 1 ? "is" : "are";
    const more = fit.connectors.length > connectors.names.length ? ` the largest of ${fit.connectors.length}` : "";
    return `Its connectors' tool definitions take about ${formatTokens(connectors.tokens)} tokens: ${joinNames(connectors.names)} ${verb}${more || " the largest"}.`;
  }
  if (fit.instructionsTokens !== null && fit.instructionsTokens * 2 >= fit.fixedTokens) {
    return `Its standing instructions are the largest part, about ${formatTokens(fit.instructionsTokens)} tokens.`;
  }
  return "Its system prompt and tool definitions are the largest part.";
}

/** The sizes, in one clause: "about 1,652,246 tokens against Opus 5.5's limit of 1,000,000". */
export function contextSizeClause(fit: ContextFit): string {
  const total = fit.fixedTokens + fit.conversationTokens;
  return `about ${formatTokens(total)} tokens against ${modelName(fit)}'s limit of ${formatTokens(fit.window)}`;
}

/** "Datadog (412 tools), Vercel (88 tools) and Slack, the largest of 15": the unsized servers. */
function unmeasuredServers(fit: ContextFit): string {
  const servers = unresolvedConnectors(fit).sort((a, b) => (b.tools ?? -1) - (a.tools ?? -1) || a.name.localeCompare(b.name));
  const named = servers.slice(0, NAMED_CONNECTORS)
    .map((server) => server.tools === null ? server.name : `${server.name} (${formatTokens(server.tools)} ${server.tools === 1 ? "tool" : "tools"})`);
  return `${joinNames(named)}${servers.length > named.length ? `, the largest of ${servers.length}` : ""}`;
}

/** Whether every server left uncounted was only still connecting, on a start Claude Code measured. */
function onlyConnecting(fit: ContextFit): boolean {
  return !fit.statusUnread && fit.source === "harness" && unresolvedConnectors(fit).every((server) => server.connecting);
}

/** What Mission Control could not check, for an `unmeasured` start. */
function unmeasuredClause(fit: ContextFit, request: string): string {
  const window = `${modelName(fit)}'s context window of ${formatTokens(fit.window)} tokens`;
  if (fit.conversationUnread) {
    return `It resumes a conversation that has answered turns, but the harness's transcript of it could not be found or read, so Mission Control could not tell how large the conversation is, nor check that resuming it fits in ${window}.`;
  }
  if (fit.statusUnread) {
    return `${harnessName(fit)} did not report its MCP servers' status when it measured ${request}, so Mission Control could not tell whether any were still connecting, with their tools left out, and could not check that it fits in ${window}.`;
  }
  if (onlyConnecting(fit)) {
    const servers = unresolvedConnectors(fit);
    return `${unmeasuredServers(fit)} ${servers.length === 1 ? "was" : "were"} still connecting when ${harnessName(fit)} measured ${request}, so Mission Control could not check that it fits in ${window}: ${servers.length === 1 ? "its tools were" : "their tools were"} not counted.`;
  }
  return `${harnessName(fit)} did not report the size of ${request}, so Mission Control could not check that it fits in ${window}: the tool definitions of its MCP servers besides Mission Control's, ${unmeasuredServers(fit)}, cannot be sized without it.`;
}

/** The harness a message names: the fit's, or "The harness" for a fit built without one. */
function harnessName(fit: ContextFit): string {
  return fit.harness?.name ?? "The harness";
}

/** The fix for an `unmeasured` start. */
function unmeasuredFix(fit: ContextFit, place: ContextFixPlace): string {
  const pin = `under ${place.mcpCard}, choose Pinned at launch and select only the servers it needs`;
  if (fit.conversationUnread) return `End this run and ${place.relaunch} to start a new conversation.`;
  if (fit.statusUnread) return `${place.relaunch[0]!.toUpperCase()}${place.relaunch.slice(1)}, or ${pin}.`;
  if (onlyConnecting(fit)) return `${place.relaunch[0]!.toUpperCase()}${place.relaunch.slice(1)} once they have connected, or ${pin}.`;
  return `Update ${fit.harness?.name ?? "the harness"} so it reports the size of its request, or ${pin}, then ${place.relaunch}.`;
}

/**
 * The notice a system resident shows when Claude Code could not measure its request and it
 * started with Mission Control's tools only for this launch (`contextDecision` `unmeasured`).
 */
export function unmeasuredDroppedMessage(fit: ContextFit, place: ContextFixPlace): string {
  return `${place.name} started with Mission Control's tools only. ${unmeasuredClause(fit, "its request")} ${unmeasuredFix(fit, place)}`;
}

/** The reason an ordinary resident did not start when Claude Code could not measure its request. */
export function unmeasuredRefusedMessage(fit: ContextFit, place: ContextFixPlace): string {
  return `${place.name} did not start. ${unmeasuredClause(fit, "its first request")} ${unmeasuredFix(fit, place)}`;
}

/** What a person changes, for a request whose largest part is `fit`'s. */
export function contextFixSentence(fit: ContextFit, where: ContextFixWhere, connectorsCause = false): string {
  if (!connectorsCause && fit.conversationTokens > fit.fixedTokens) {
    return fit.openingTokens !== undefined && fit.openingTokens * 2 >= fit.conversationTokens
      ? `Shorten the opening message, then ${where.relaunch}.`
      : "Compact the conversation or start a new one.";
  }
  const connectors = largestConnectors(fit);
  if (connectors.names.length > 0 && (connectorsCause || connectors.tokens * 2 >= fit.fixedTokens)) {
    const pick = where.mcpCard
      ? `Under ${where.mcpCard}, choose Pinned at launch and select only the servers it needs`
      : "Remove the servers it does not need from its harness's MCP configuration";
    // Only a harness whose configuration has the setting is told to change it.
  const alwaysLoad = fit.harness?.alwaysLoad === false ? "" : ", or turn off alwaysLoad in those servers' own configuration so their tools load on demand";
  return `${pick}${alwaysLoad}, then ${where.relaunch}.`;
  }
  if (fit.instructionsTokens !== null && fit.instructionsTokens * 2 >= fit.fixedTokens) {
    return `Shorten the profile or run instructions, then ${where.relaunch}.`;
  }
  return `${removeServers(where)}, then ${where.relaunch}.`;
}

/** "Remove MCP servers it does not need under ...", or from its harness's configuration. */
function removeServers(where: ContextFixWhere): string {
  return where.mcpCard
    ? `Remove MCP servers it does not need under ${where.mcpCard}`
    : "Remove MCP servers or connectors it does not need from its harness's MCP configuration";
}

/** Where a fix is made: a resident's MCP servers card, or, for any other session, its harness. */
export interface ContextFixWhere {
  /** The resident's MCP servers card; null for a session no resident profile owns. */
  mcpCard: string | null;
  /** "restart Copilot", "launch it again", "start it again". */
  relaunch: string;
}

/** The fix's place for a session no resident profile owns. */
const SESSION_FIX: ContextFixWhere = { mcpCard: null, relaunch: "start it again" };

/** A pending-connector caveat, or "". */
function pendingSentence(fit: ContextFit): string {
  if (fit.pendingConnectors.length === 0) return "";
  return ` ${joinNames(fit.pendingConnectors)} ${fit.pendingConnectors.length === 1 ? "was" : "were"} still connecting and ${fit.pendingConnectors.length === 1 ? "is" : "are"} not counted.`;
}

/** Where a resident's operator fixes it. */
export interface ContextFixPlace {
  /** The resident's name, as its card shows it. */
  name: string;
  /** "Residents → Copilot → MCP servers". */
  mcpCard: string;
  /** "restart Copilot", "launch it again". */
  relaunch: string;
}

/**
 * The notice a system resident shows when its connectors would not fit and it started with
 * Mission Control's tools only for this launch.
 */
export function connectorsDroppedMessage(fit: ContextFit, place: ContextFixPlace): string {
  // Dropping the connectors is what made it fit, so they are the cause and the fix, whatever else
  // is large: a start whose connectors are a small share is still one they tipped over.
  return `${place.name} started with Mission Control's tools only: its connectors would not fit in the context window (${contextSizeClause(fit)}). ${contextCauseSentence(fit, true)}${pendingSentence(fit)} ${contextFixSentence(fit, place, true)}`;
}

/** The reason an ordinary resident did not start, or a system resident that does not fit even alone. */
export function launchRefusedMessage(fit: ContextFit, place: ContextFixPlace): string {
  return `${place.name} did not start: its first request would not fit in the context window (${contextSizeClause(fit)}). ${contextCauseSentence(fit)}${pendingSentence(fit)} ${contextFixSentence(fit, place)}${unreadConversationSentence(fit, place)}`;
}

/**
 * For a refusal whose resumed conversation also could not be read: shrinking the request is not
 * enough, since the conversation's size is unknown too, so the way past both is a new one.
 */
function unreadConversationSentence(fit: ContextFit, place: ContextFixPlace): string {
  if (!fit.conversationUnread) return "";
  return ` Its conversation's size is unknown too, since the harness's transcript of it could not be found or read, so a smaller request alone will not let it resume: end this run and ${place.relaunch} to start a new conversation.`;
}

/** What the provider said about a refused request, when its error carried figures. */
export interface ProviderOverflowFigures {
  /** The request's size, in tokens. */
  requestTokens: number;
  /** The model's limit, in tokens. */
  limitTokens: number;
  /** The conversation's share of the request, when the harness said. */
  conversationTokens: number | null;
}

/**
 * The figures in an overflow error, or null. Reads Claude Code's "the request is ~1080117 tokens
 * (limit 1000000) but this conversation is only ~273 tokens", the API's "prompt is too long:
 * 1080117 tokens > 1000000 maximum", and Gemini's "The input token count (N) exceeds the maximum
 * number of tokens allowed (M)".
 */
export function providerOverflowFigures(text: string): ProviderOverflowFigures | null {
  const claude = /request is ~?([\d,]+) tokens \(limit ([\d,]+)\)(?: but this conversation is only ~?([\d,]+) tokens)?/i.exec(text);
  const api = /prompt is too long:\s*([\d,]+) tokens\s*>\s*([\d,]+)/i.exec(text);
  const gemini = /input token count \(?([\d,]+)\)? exceeds the maximum number of tokens allowed \(?([\d,]+)\)?/i.exec(text);
  const match = claude ?? api ?? gemini;
  if (!match) return null;
  const num = (value: string | undefined) => (value === undefined ? null : Number(value.replace(/,/g, "")));
  const requestTokens = num(match[1]);
  const limitTokens = num(match[2]);
  if (!requestTokens || !limitTokens) return null;
  return { requestTokens, limitTokens, conversationTokens: claude ? num(claude[3]) : null };
}

/**
 * The plain message for a turn a provider refused as too long, on every such turn. `fit` is the
 * latest measurement of the session's request, when one was taken; `figures` what the provider
 * said, which only the first refusal of a Claude Code conversation spells out.
 */
export function turnOverflowMessage(input: {
  fit: ContextFit | null;
  figures: ProviderOverflowFigures | null;
  model: string | null;
  /** Where the operator fixes it, when the session is a resident's. */
  place?: ContextFixWhere | null;
}): string {
  const { figures } = input;
  // A measurement that said the request fit describes an earlier request than the one refused:
  // without the provider's figures it would put the wrong size and the wrong cause on this one.
  const fit = input.fit && !(contextFits(input.fit) && !figures) ? input.fit : null;
  const where = input.place ?? SESSION_FIX;
  const name = modelLabel(fit?.model ?? input.model) ?? "the model";
  const sizes = figures
    ? `the request was about ${formatTokens(figures.requestTokens)} tokens against ${name}'s limit of ${formatTokens(figures.limitTokens)}`
    : fit
      ? `it measured ${contextSizeClause(fit)}`
      : `it is larger than ${name}'s context window`;
  const conversation = figures?.conversationTokens ?? fit?.conversationTokens ?? null;
  const conversationClause = conversation !== null && figures && conversation * 2 < figures.requestTokens
    ? `, and only about ${formatTokens(conversation)} of them are the conversation`
    : "";
  const head = `This turn stopped: ${sizes}${conversationClause}.`;
  // A measurement far below what the provider counted did not see what is large (a server that
  // connected later, a tool loaded since), so it names nothing rather than the wrong thing.
  const measuredTotal = fit ? fit.fixedTokens + fit.conversationTokens : 0;
  if (fit && (!figures || measuredTotal * 5 >= figures.requestTokens * 4)) {
    const merged: ContextFit = figures?.conversationTokens != null ? { ...fit, conversationTokens: figures.conversationTokens } : fit;
    return `${head} ${contextCauseSentence(merged)} ${contextFixSentence(merged, where)}`;
  }
  if (conversation !== null && figures && conversation * 2 < figures.requestTokens) {
    return `${head} The rest is the system prompt, instructions and tool definitions. ${removeServers(where)}, then ${where.relaunch}.`;
  }
  const remove = removeServers(where);
  return `${head} Compact the conversation or start a new one. If it still does not fit, ${remove.charAt(0).toLowerCase()}${remove.slice(1)}.`;
}
