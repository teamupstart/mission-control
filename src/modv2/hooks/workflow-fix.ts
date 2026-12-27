import type { EngineInterface } from "claude-code";
import { SCOPED_STAGE_FIX_CONTRACT, type HomeDispatchFixResult, type HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { fetchInbox, postWorkflowFix, type DaemonResult } from "../../mod/client.ts";
import type { FlowSession } from "../../mod/flows/routes.ts";
import { createDaemonFetcher, type DaemonFetcher } from "./daemon.ts";
import { refreshInbox } from "./inbox-pane.ts";
import { confirmRefusal, isPersonReply, type SubmittedPrompt } from "./launcher-tool.ts";
import {
  WORKFLOW_FIX_TOOL,
  WORKFLOW_FIX_TOOL_DESCRIPTION,
  WORKFLOW_FIX_TOOL_SCHEMA,
  confirmedRequest,
  fixConfirmCodeFrom,
  fixProposalText,
  noteReply,
  fixApprovalRefusal,
  proposeFix,
  type PendingFix,
} from "./workflow-fix-tool.ts";

/**
 * The `workflow_fix` tool's wiring: Claude proposes a fix for a blocked run the person named, and runs
 * it only after the person's own next message. The daemon does the work (`POST /dispatch/workflow-fixes`,
 * the same path and safety checks as every headless client); this file holds the proposal between the
 * two calls and the person's replies, and reads the daemon through the mod's own fetcher, so Claude
 * never holds the operator token. Every function handed `$` is declared at the top of the module.
 */

export const WORKFLOW_FIX_TOOL_ID = `mcp__mission-controller__${WORKFLOW_FIX_TOOL}`;

/** Said to Claude when Headless mode is off, now or when the call was made. */
export const FIX_TOOL_OFF = "Headless mode is turned off in Mission Control, so no fix was run. Tell the person it can be turned on in Mission Control under Settings > Feature flags.";
export const FIX_TOOL_UNAVAILABLE = "Mission Control is not connected in this session, so no fix was run.";
const FIX_UNCONFIRMED = "Mission Control could not confirm Headless mode is still on, so nothing was run. Make the confirm call again, or tell the person to check Mission Control.";
const FIX_UNREADABLE = "Mission Control did not answer, so nothing was proposed or run. Tell the person and try again in a moment.";
const FIX_NOT_PENDING = "That proposal is no longer pending. Make the first call again and ask the person to confirm it. Nothing was run.";
const FIX_ENDED = "The session changed before Mission Control answered, so whether the fix ran is unknown. Tell the person to check Mission Control.";

export interface WorkflowFixWiring {
  fetcher: DaemonFetcher;
  session: FlowSession;
  /** Registers the session with the daemon; its answer carries whether Headless mode is on. */
  register: () => Promise<DaemonResult<HomeSessionRegistrationAnswer>>;
}

let wiring: WorkflowFixWiring | null = null;
/** The daemon's latest answer: Headless mode is on. The tool stays registered for the session but only works while this holds. */
let enabled = false;
let toolRegistered = false;
let pending: PendingFix | null = null;
let proposals = 0;
/** Each start or stop makes the work of the one before it stale. */
let generation = 0;
/** The operator moved on to a new dispatch request: a fix they declined can no longer be approved by a reply. */
export function dropPendingWorkflowFix(): void {
  pending = null;
}

export function startWorkflowFix(next: WorkflowFixWiring): void {
  generation += 1;
  wiring = next;
  pending = null;
}

export function stopWorkflowFix(): void {
  generation += 1;
  wiring = null;
  enabled = false;
  pending = null;
}

/** Every registration answer passes here: the tool is registered once Headless mode is on, and a flag turned off drops a proposal. */
export async function workflowFixRegistered($: EngineInterface, answer: HomeSessionRegistrationAnswer): Promise<void> {
  if (!wiring) return;
  enabled = answer.launcherMenu === true;
  if (!enabled) pending = null;
  if (!enabled || toolRegistered) return;
  toolRegistered = true;
  await $.tool.register({ name: WORKFLOW_FIX_TOOL, description: WORKFLOW_FIX_TOOL_DESCRIPTION, inputSchema: WORKFLOW_FIX_TOOL_SCHEMA })
    .catch((error: unknown) => {
      toolRegistered = false;
      $.ui.log(`mission-controller: could not register ${WORKFLOW_FIX_TOOL}: ${error instanceof Error ? error.message : String(error)}`, { to: "debug" });
    });
}

/**
 * A prompt the person submitted. Their own message after a proposal is their reply to it, which a confirm
 * needs. Whether it approved, and whether it held the confirmation phrase, is noted; the text is not kept.
 */
export function workflowFixPromptSubmitted(prompt: SubmittedPrompt & { text?: unknown }): void {
  if (!pending || !isPersonReply(prompt)) return;
  noteReply(pending, typeof prompt.text === "string" ? prompt.text : "");
}

/** Claude's `workflow_fix` call: a first call proposes, a confirm runs the proposal the person replied to. */
export async function workflowFixTool($: EngineInterface, input: Record<string, unknown>): Promise<string> {
  if (!wiring) return FIX_TOOL_UNAVAILABLE;
  if (!enabled) return FIX_TOOL_OFF;
  const code = fixConfirmCodeFrom(input);
  return code === undefined ? proposeFixCall($, wiring, input) : confirmFixCall($, wiring, code);
}

/** The flag is read fresh before anything runs: it can be turned off in Settings at any moment. */
async function headlessState(current: WorkflowFixWiring): Promise<"on" | "off" | "unknown"> {
  const answer = await current.register().catch(() => null);
  if (answer === null || answer.kind !== "ok") return answer?.kind === "off" ? "off" : "unknown";
  return answer.value.launcherMenu === true ? "on" : "off";
}

/** A refused read, in words for Claude. A daemon with Headless mode off answers the whole group with the disabled 404. */
function unreadable(result: Exclude<DaemonResult<unknown>, { kind: "ok" }>): string {
  if (result.kind === "off") return FIX_TOOL_OFF;
  return result.kind === "error" && result.message ? `${result.message} Nothing was run.` : FIX_UNREADABLE;
}

/** The daemon says Headless mode is off: the proposal's consent does not outlive the flag, so turning it back on starts over. */
function flagOff(proposal: PendingFix): string {
  if (pending === proposal) pending = null;
  enabled = false;
  return FIX_TOOL_OFF;
}

async function proposeFixCall($: EngineInterface, current: WorkflowFixWiring, input: Record<string, unknown>): Promise<string> {
  const fetcher = await createDaemonFetcher($);
  const inbox = await fetchInbox(fetcher, { repoRoot: null, sessionId: current.session.sessionId, fixContract: SCOPED_STAGE_FIX_CONTRACT }).catch(() => ({ kind: "down" as const }));
  if (inbox.kind !== "ok") return unreadable(inbox);
  const proposed = proposeFix(inbox.value, input);
  // A request that proposes nothing leaves any earlier proposal as it was: only a new proposal replaces it.
  if ("answer" in proposed) return proposed.answer;
  proposals += 1;
  pending = { code: `mcfix-${proposals}`, offer: proposed.offer, replied: false, approved: false, phraseTyped: false };
  return fixProposalText(proposed.offer, proposed.fix, pending.code, proposed.diagnosis);
}

async function confirmFixCall($: EngineInterface, current: WorkflowFixWiring, code: string): Promise<string> {
  const refused = confirmRefusal(pending, code, "run");
  if (refused !== null) return refused;
  const unapproved = fixApprovalRefusal(pending!);
  if (unapproved !== null) return unapproved;
  const mine = generation;
  const proposal = pending!;
  const live = await headlessState(current);
  if (mine !== generation) return FIX_ENDED;
  if (live === "off") return flagOff(proposal);
  if (live === "unknown") return FIX_UNCONFIRMED;
  if (pending !== proposal) return FIX_NOT_PENDING;
  const fetcher = await createDaemonFetcher($);
  // The offer is read again: a proposal cannot be confirmed once the daemon's offer has changed.
  const inbox = await fetchInbox(fetcher, { repoRoot: null, sessionId: current.session.sessionId, fixContract: SCOPED_STAGE_FIX_CONTRACT }).catch(() => ({ kind: "down" as const }));
  if (mine !== generation) return FIX_ENDED;
  if (inbox.kind === "off") return flagOff(proposal);
  if (inbox.kind !== "ok") return unreadable(inbox);
  // Claude may have proposed another fix while the inbox was read: the one the person was shown stands.
  if (pending !== proposal) return FIX_NOT_PENDING;
  // The person may have answered while the inbox was read: their latest word, after the last await, is what counts.
  const withdrawn = fixApprovalRefusal(proposal);
  if (withdrawn !== null) return withdrawn;
  const checked = confirmedRequest(proposal, inbox.value, current.session);
  if ("refusal" in checked) {
    // A run that moved on leaves nothing to confirm; a missing phrase leaves the proposal for the person to type it.
    if (checked.movedOn) pending = null;
    return checked.refusal;
  }
  // Spent before the daemon is asked; the daemon also runs one request id once.
  pending = null;
  const answer = await postWorkflowFix(fetcher, checked.request).catch(() => ({ kind: "down" as const }));
  if (mine !== generation) return FIX_ENDED;
  // The pane reads the list now, as after one of its own actions, so the new state shows without the poll.
  refreshInbox();
  return resultLine(proposal, answer);
}

/** What the confirmed call answers, in plain English. The daemon's own reason is passed on word for word. */
function resultLine(proposal: PendingFix, answer: DaemonResult<HomeDispatchFixResult>): string {
  const { title, label, rounds } = proposal.offer;
  if (answer.kind === "ok") {
    if (answer.value.receipt) return answer.value.receipt;
    const done = rounds === undefined ? `Ran "${label}" on "${title}"` : `Added ${rounds} repair round${rounds === 1 ? "" : "s"} to "${title}"`;
    const where = answer.value.phase ? `${answer.value.status}, in ${answer.value.phase}` : answer.value.status;
    return `${done}${answer.value.idempotent ? " (it had already run, so nothing more was applied)" : ""}. The run is now ${where}.`;
  }
  if (answer.kind === "off") return FIX_TOOL_OFF;
  if (answer.kind === "error" && answer.message) return `${answer.message} Tell the person; do not try another way.`;
  if (answer.kind === "unauthorized") return "Mission Control refused this session's credentials, so nothing was run. Tell the person to check Mission Control.";
  return "Mission Control did not answer, so whether the fix ran is unknown. Tell the person to check Mission Control.";
}
