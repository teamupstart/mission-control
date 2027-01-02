import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, basename } from "node:path";
import type { Context, Handler } from "hono";
import { repoAllowlisted } from "@shared/allowlist.ts";
import {
  type RunAnswer,
  type RunPlan,
  type RunRefusal,
  type RunRequest,
} from "@shared/home-dispatch-run.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import {
  RUN_TASK_ADDED_AT_LAUNCH,
  RUN_TASK_APPROVE_LABEL,
  RUN_TASK_DECLINE_LABEL,
  RunTaskConfirmSchema,
  RunTaskRequestSchema,
  renderRunTaskPreview,
  type RunTaskApprovalAsk,
  type RunTaskAnswer,
  type RunTaskPreview,
  type RunTaskRequest,
} from "@shared/home-dispatch-run-task.ts";
import { inlineCode } from "@shared/markdown-code.ts";
import { naturalKey } from "@shared/natural-names.ts";
import { REQUEST_INPUT_DECISION_ID, requestInputOptionId } from "@shared/request-input.ts";
import { shellQuote } from "@shared/shell-quote.ts";
import { parseBody } from "../http-body.ts";
import { listRepos, resolveRepoRoot } from "../repos.ts";
import { existingWriterBroadEntryRefusal } from "../trust/folder-validation.ts";
import { getWorkflowPolicy } from "../workflows/config.ts";
import { stampTaskOrigin } from "./drafts.ts";
import { repoNameOf } from "./inbox.ts";
import { nearbyRepos } from "./launcher-facts.ts";
import { dispatchFromPlan, liveRunFacts, planRun, taskSummary, waitingOnOf, type PlannedRun, type RunFacts, type RunSeams } from "./run.ts";
import { callerWorkerRefusal, verifiedCaller } from "./sessions.ts";
import { changeRepositoryTrust } from "./trust.ts";
import type { HomeDispatchDeps } from "./stub.ts";

// `POST /dispatch/run-task`: what the operator MCP tool `run_task` calls. It is `POST /dispatch/run`
// for a caller that is not a registered home session: the same planner (`planRun`), the same live
// facts, the same dashboard checks and creation (`RunSeams`), so a default or a refusal has one
// owner. The caller need not be tracked: the MCP server sends the session's working directory, which
// is the repository default. Whether it is tracked decides the approval, and with it the trust grant. A
// tracked session approves on an attention-inbox card, which also covers trusting the repository. An
// untracked one has nowhere to show a card: its real call starts at once, and it can never trust a
// repository, because the daemon cannot check that a person said yes. Mission Control workers are
// refused either way.
//
// A preview (`dryRun`) creates nothing. A real call must send every value the preview resolved,
// and is refused, never adjusted, when one is missing or no longer valid.

type Failure = { status: 400 | 409; refusal: RunRefusal };
const refuse = (error: string, status: 400 | 409 = 409, code: RunRefusal["code"] = "refused"): Failure => ({ status, refusal: { error, code } });

/** Approvals this daemon already honored: one card approves one start. */
const spentApprovals = new Set<string>();

/** How long an untracked caller's identical real call answers with the task it already filed. */
const REPEAT_WINDOW_MS = 10 * 60_000;
type Outcome = { status: number; body: Record<string, unknown> };
/**
 * Untracked callers have no card to spend, so a retry after a lost answer is caught here. In memory
 * only: a daemon restart forgets it, and a retry that spans one files a second task.
 */
const recentStarts = new Map<string, { expires: number; outcome: Promise<Outcome> }>();

/** `start` once per identical call: a repeat, even while the first is in flight, gets the first one's task. */
async function startOnce(deps: HomeDispatchDeps, key: string, start: () => Promise<Outcome>): Promise<Outcome> {
  for (const [old, entry] of recentStarts) if (entry.expires < Date.now()) recentStarts.delete(old);
  const earlier = recentStarts.get(key);
  if (earlier) {
    const outcome = await earlier.outcome;
    if (outcome.status !== 200) return outcome;
    const task = deps.registry.getTask((outcome.body.task as { id: string }).id);
    // A task the operator cancelled, deleted or saw fail is not the one to hand back.
    if (task && task.status !== "cancelled" && task.status !== "failed") return { status: 200, body: { ...outcome.body, repeated: true } };
    // Another retry may have replaced the entry while this one waited.
    if (recentStarts.get(key) === earlier) recentStarts.delete(key);
    return startOnce(deps, key, start);
  }
  const entry = { expires: Number.POSITIVE_INFINITY, outcome: start() };
  recentStarts.set(key, entry);
  try {
    const outcome = await entry.outcome;
    // Only a filed task is remembered: a refusal leaves a plain retry free to run.
    if (outcome.status === 200) entry.expires = Date.now() + REPEAT_WINDOW_MS;
    else recentStarts.delete(key);
    return outcome;
  } catch (error) {
    recentStarts.delete(key);
    throw error;
  }
}

/** The digest an approval card is bound to: the real call's resolved values, every one. */
export const approvalDigest = (confirm: Record<string, unknown>): string =>
  createHash("sha256").update(JSON.stringify(Object.keys(confirm).sort().map((key) => [key, confirm[key]]))).digest("hex").slice(0, 16);

const APPROVAL_QUESTION = "Start this Mission Control task?";
const approvalContext = (preview: RunTaskPreview, digest: string): string => `${renderRunTaskPreview(preview)}\n\nApproval code: ${digest}`;

/**
 * The card text without its readiness line. "Start: ..." says whether a prerequisite still holds the
 * task, which can change between the card and the answer without any confirmed value changing, so it
 * is shown on the card but never part of what the approval is bound to.
 */
const stable = (text: string): string => text.split("\n").filter((line) => !line.startsWith("Start: ")).join("\n").trim();

/**
 * Why the card does not approve this start, or null. The card must be one whose text is exactly
 * what this call would show (so it is bound to every resolved value, trust included), answered
 * with the first option by the operator, and not already spent.
 */
function approvalProblem(deps: HomeDispatchDeps, id: string, expectedContext: string): string | null {
  const review = deps.registry.getReview(id);
  if (!review || review.kind !== "input") return "that approval does not exist. Nothing was created.";
  if (spentApprovals.has(id)) return "that approval was already used. Nothing was created.";
  const choice = review.selections?.[0];
  const approved = review.status === "answered" && choice?.decisionId === REQUEST_INPUT_DECISION_ID && choice.other === null &&
    choice.selected.length === 1 && choice.selected[0] === requestInputOptionId(0);
  if (!approved) return "the operator has not approved this start. Nothing was created.";
  // The first option must be the approval itself, so a card that merely has an option 0 does not count.
  const options = review.decisions?.[0]?.options;
  if (options?.length !== 2 || options[0]?.label !== RUN_TASK_APPROVE_LABEL || options[1]?.label !== RUN_TASK_DECLINE_LABEL) {
    return "that card is not an approval card for this start. Nothing was created.";
  }
  if (stable(review.body) !== stable(expectedContext)) return "the approval was for different values than this call. Preview and ask again. Nothing was created.";
  return null;
}

/** The one sentence for a delivery that needs Live while Live is off. run_task cannot turn it on. */
export const liveOffRefusal = (workflow: string): string =>
  `${workflow} delivers Live, and Live delivery is off. Turn it on in Settings > Workflows, or choose a different After work.`;

/** The repository a name or path means: a path is resolved to its root, a name must match one listed checkout. */
async function namedRepo(named: string): Promise<{ root: string } | Failure> {
  if (isAbsolute(named)) {
    const root = await resolveRepoRoot(named);
    return root === null ? refuse(`${named} is not in a git repository`, 400, "invalid") : { root };
  }
  const wanted = naturalKey(named);
  const roots = (await listRepos()).filter((root) => naturalKey(repoNameOf(root) ?? basename(root)) === wanted);
  if (roots.length === 1) return { root: roots[0]! };
  if (roots.length === 0) return refuse(`no repository is named "${named}". Use an absolute path to the checkout.`, 400, "invalid");
  return refuse(`"${named}" names ${roots.length} repositories: ${roots.join(", ")}. Use an absolute path.`, 400, "invalid");
}

/** The settings a real call must send, as the preview's `confirm` lists them. */
const REQUIRED_EXPLICIT = ["kind", "agent", "model", "effort", "workflowId", "shelve", "repo"] as const;

/** The same request `planRun` reads: null model and effort are the harness default, confirmed. */
function planRequest(request: RunTaskRequest, repo: string): RunRequest {
  const { cwd: _cwd, trustRepo: _trust, approvalId: _approval, sessionId: _session, env: _env, approval: _mode, startId: _start, model, effort, repo: _repo, ...rest } = request;
  return { ...rest, repo, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** What a real call must say again: the first value the request left out, or the first that moved since the preview. */
export function driftOf(request: RunTaskRequest, plan: Pick<RunPlan, "model" | "effort">): string | null {
  const missing = REQUIRED_EXPLICIT.filter((key) => request[key] === undefined);
  if (missing.length > 0) {
    return `a real run_task call sends every previewed value explicitly. Missing: ${missing.join(", ")}. Preview first, then call again with exactly the previewed values.`;
  }
  if (request.model === null && plan.model.value !== null) {
    return `the previewed model was the harness default, which is now ${plan.model.label}. Preview again.`;
  }
  if (request.effort === null && plan.effort.value !== null) {
    return `the previewed effort was the harness default, which is now ${plan.effort.label}. Preview again.`;
  }
  return null;
}

/**
 * What an untracked session is told about an untrusted repository: only a person can trust it. The
 * command names the path, and nothing before it does: a backtick in a name would open a code span.
 */
const personMustTrust = (root: string): string =>
  `This repository is not trusted. A person has to trust it first, in the dashboard (Settings > Trust) or with ${inlineCode(`mctl trust grant --repo-only ${shellQuote(root)}`)}. Then preview again.`;

function trustState(root: string | null, allowlist: readonly string[]): { trusted: boolean; guard: string | null } {
  if (root === null) return { trusted: false, guard: null };
  const trusted = repoAllowlisted(root, root, allowlist);
  return { trusted, guard: trusted ? null : existingWriterBroadEntryRefusal(root) };
}

function previewOf(args: {
  request: RunTaskRequest;
  planned: PlannedRun;
  root: string | null;
  repoDefault: boolean;
  trusted: boolean;
  guard: string | null;
  nearby?: RunTaskPreview["nearby"];
  /** Prerequisites still unfinished, by name, for a start that is not a backlog save. */
  waitingOn: readonly string[];
  /** Finished prerequisites that may still hold the start until their pull requests merge. */
  unmerged: readonly string[];
  /** An untracked session's start is approved in chat; a tracked one on an inbox card. */
  approval: "card" | "chat";
}): RunTaskPreview {
  const { request, planned, root, repoDefault, trusted, guard, nearby, waitingOn, unmerged, approval } = args;
  // Minted by the preview, then echoed back, so a card's text and approval code stay the same across its two real calls.
  const startId = request.dryRun && approval === "chat" ? randomUUID() : request.startId;
  const { repo: _repo, ...plan } = planned.plan;
  // Only the inbox card lets a person agree to a trust grant, so a chat approval is never offered one.
  const mayTrust = approval === "card";
  const blockers: string[] = [];
  if (root === null) blockers.push("Repo is not set. Name a repository, or run this from inside one.");
  if (root !== null && !trusted) {
    if (guard) {
      // The guard refuses a person's grant too, so an untracked session is told not to ask for one.
      const either = mayTrust ? "" : " A person cannot trust it in the dashboard or with mctl trust grant either, so use a different repository.";
      blockers.push(`this repository cannot be trusted: ${guard}${either}`);
    } else if (!mayTrust) blockers.push(personMustTrust(root));
  }
  const name = root === null ? null : (repoNameOf(root) ?? root);
  const repoLabel =
    root === null
      ? "not set (this session's directory is in no repository)"
      : `${name} (${root}) (${repoDefault ? "default: this session's directory" : "set by you"})`;
  const trust: RunTaskPreview["trust"] =
    root === null
      ? { state: "unset", label: "unknown until Repo is set" }
      : trusted
        ? { state: "trusted", label: "trusted" }
        : { state: "untrusted", label: guard ? `not trusted, and cannot be: ${guard}` : mayTrust ? "not trusted; starting will trust it" : "not trusted; a person has to trust it first" };
  const confirm: Record<string, unknown> = {
    prompt: request.prompt,
    ...(root === null ? {} : { repo: root }),
    kind: plan.kind.value,
    agent: plan.provider.value,
    model: plan.model.value,
    effort: plan.effort.value,
    workflowId: plan.afterWork.value,
    shelve: request.shelve === true,
    ...(request.labels?.length ? { labels: request.labels } : {}),
    ...(request.priority === undefined ? {} : { priority: request.priority }),
    ...(request.callSign === undefined ? {} : { callSign: request.callSign }),
    ...(request.dependsOn?.length ? { dependsOn: request.dependsOn } : {}),
    ...(request.attach?.length ? { attach: request.attach } : {}),
    ...(request.personaId === undefined ? {} : { personaId: request.personaId }),
    ...(plan.workStream ? { workStream: plan.workStream.value } : {}),
    ...(root !== null && !trusted && mayTrust ? { trustRepo: true } : {}),
    // Only for an MCP server that sends its terminal details: an older one parses `confirm` strictly
    // and would drop the whole preview over a key it does not know. It only ever gets the card.
    ...(request.env === undefined ? {} : { approval, ...(startId === undefined ? {} : { startId }) }),
  };
  if (blockers.length === 0) RunTaskConfirmSchema.parse(confirm);
  return {
    preview: true,
    ready: blockers.length === 0,
    blockers,
    prompt: request.prompt,
    repo: { path: root, name, default: repoDefault, label: repoLabel },
    plan,
    start: request.shelve
      ? { value: "backlog", label: "saved to the backlog", default: false }
      : waitingOn.length > 0
        ? { value: "waiting", label: `saved as waiting; starts when ${waitingOn.join(", ")} finish${waitingOn.length === 1 ? "es" : ""}`, default: request.shelve === undefined }
        : { value: "now", label: unmerged.length > 0 ? `starts now, unless the pull request of ${unmerged.join(", ")} has not merged (then it is saved as waiting)` : "starts now", default: request.shelve === undefined },
    trust,
    adds: [...RUN_TASK_ADDED_AT_LAUNCH],
    ...(nearby ? { nearby } : {}),
    approval,
    confirm,
  };
}

export const runTaskHandler = (deps: HomeDispatchDeps, seams: RunSeams): Handler => async (c) => {
  const parsed = await parseBody(c, RunTaskRequestSchema);
  if (!parsed.ok) return parsed.res;
  const request = parsed.data;
  const worker = callerWorkerRefusal(deps, c, { sessionId: request.sessionId ?? "", cwd: request.cwd });
  if (worker) return c.json(refuse(`${worker.reason}. Nothing was created.`).refusal, worker.status);
  // A verified credential names a tracked session whatever the request's terminal details say. Without
  // one, the same resolution the card route (`/mcp/reviews`) makes, so a card is asked for when one can be filed.
  const verifiedSession = verifiedCaller(c)?.sessionId;
  const untracked = verifiedSession === undefined && request.env !== undefined &&
    deps.registry.findSessionByEnv(request.env, request.sessionId, request.cwd) === undefined;

  const run = async (): Promise<Response> => {
    const progress = { creating: false };
    try {
      return await runTask(c, deps, seams, request, { untracked, verifiedSession }, progress);
    } catch (error) {
      // Once creation has begun the outcome is unknown, and the 500 says so.
      if (progress.creating) throw error;
      return c.json(refuse(`Mission Control could not start this: ${error instanceof Error ? error.message : String(error)}. Nothing was created.`).refusal, 409);
    }
  };
  // Keyed on the whole call as sent, the preview's `startId` included; the terminal env only says where it came from.
  const { env: _env, approvalId: _approval, ...call } = request;
  const key = approvalDigest(call);
  // A retry of a start already filed finds it even if the daemon has since come to track the session.
  if (request.dryRun || (!untracked && !recentStarts.has(key))) return run();
  const outcome = await startOnce(deps, key, async () => {
    const res = await run();
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  });
  return c.json(outcome.body, outcome.status as 200);
};

async function runTask(
  c: Context,
  deps: HomeDispatchDeps,
  seams: RunSeams,
  request: RunTaskRequest,
  caller: { untracked: boolean; verifiedSession: string | undefined },
  progress: { creating: boolean },
): Promise<Response> {
  const fail = (failure: Failure) => c.json(failure.refusal, failure.status);
  const { untracked, verifiedSession } = caller;
  const approval = untracked ? "chat" : "card";

  // Repo: the one named, else the repository holding the session's directory, else unset.
  let root: string | null;
  const repoDefault = request.repo === undefined;
  if (request.repo !== undefined) {
    const named = await namedRepo(request.repo);
    if ("status" in named) return fail(named);
    root = named.root;
  } else {
    root = await resolveRepoRoot(request.cwd);
  }
  const policy = getWorkflowPolicy();
  const nearby = root === null ? (await nearbyRepos(request.cwd, policy.repoAllowlist)).nearby.map((repo) => ({ name: repo.name, path: repo.path, trusted: repo.trusted })) : undefined;

  // The planner and the dashboard's checks, exactly as `POST /dispatch/run` runs them. With no
  // repository the plan is built on the directory only so the other settings can be previewed.
  const facts: RunFacts = await liveRunFacts(deps);
  const planned = planRun(planRequest(request, root ?? request.cwd), facts);
  if (!planned.ok) return fail({ status: planned.refusal.code === "invalid" ? 400 : 409, refusal: planned.refusal });

  const afterWork = planned.plan.afterWork;
  if (afterWork.value !== null && facts.workflowNeedsLive(afterWork.value) && !policy.liveEnabled) {
    return fail(refuse(liveOffRefusal(afterWork.label)));
  }

  const { trusted, guard } = trustState(root, policy.repoAllowlist);
  const prerequisites = request.shelve ? [] : (planned.plan.dependsOn ?? []);
  const isUnfinished = (id: string) => { const task = deps.registry.getTask(id); return task !== undefined && !isTerminalTask(task.status); };
  const unfinished = prerequisites.filter((dep) => isUnfinished(dep.id)).map((dep) => dep.name);
  // A finished prerequisite still holds the task until its pull request merges, which only creation can read.
  const unmerged = prerequisites.filter((dep) => !isUnfinished(dep.id)).map((dep) => dep.name);
  const preview = previewOf({ request, planned, root, repoDefault, trusted, guard, nearby, waitingOn: unfinished, unmerged, approval });

  if (request.dryRun) {
    if (root !== null) {
      const data = dispatchFromPlan(planRequest(request, root), planned);
      if (!data.success) return fail(refuse(data.error.issues.map((issue) => issue.message).join("; "), 400, "invalid"));
      const checked = await seams.check(data.data);
      // An untrusted repository is the preview's own line ("starting will trust it"), not a refusal.
      const trustPending = !checked.ok && !trusted && !guard && checked.body.fix === "workflow-repo-trust";
      if (!checked.ok && !trustPending) {
        const error = typeof checked.body.error === "string" ? checked.body.error : "the dispatch was refused";
        return fail(refuse(error, checked.status === 400 ? 400 : 409, checked.status === 400 ? "invalid" : "refused"));
      }
    }
    return c.json(preview);
  }

  // A real call. Everything below refuses; nothing substitutes.
  // The operator saw how this start is approved, so it is never approved another way. Without a card to
  // answer, only a call carrying a chat preview's values may start: a restarted daemon that has not yet
  // rediscovered a tracked session must not turn its promised card into an immediate start.
  if ((request.approval !== undefined && request.approval !== approval) || (untracked && (request.approval === undefined || request.startId === undefined))) {
    return fail(refuse("how this start is approved has changed, or the call did not come from a preview. Preview again."));
  }
  if (root === null) return fail(refuse("Repo is not set, so nothing was started. Name a repository.", 400, "invalid"));
  const drift = driftOf(request, planned.plan);
  if (drift) return fail(refuse(drift, 400, "invalid"));
  // Natural names belong to the preview. A real call names the previewed ids, so a removed model
  // can never resolve to another one that happens to spell the same.
  if (request.agent !== planned.plan.provider.value || (request.model !== null && request.model !== planned.plan.model.value)) {
    return fail(refuse(`the real call must name the previewed ids (agent ${planned.plan.provider.value}, model ${planned.plan.model.value ?? "harness default"}); "${request.agent}"${request.model ? ` and "${request.model}"` : ""} are not them. Preview again.`, 400, "invalid"));
  }
  if (planned.plan.workStream && request.workStream !== undefined && request.workStream !== planned.plan.workStream.value) {
    return fail(refuse(`the real call must name the previewed work stream id (${planned.plan.workStream.value ?? "null"}); "${String(request.workStream)}" is not it. Preview again.`, 400, "invalid"));
  }
  if (!trusted && guard) return fail(refuse(`${root} cannot be trusted: ${guard}`));
  // The inbox card is how a person agrees to a trust grant. Without one, `trustRepo` is only the
  // caller's word, whatever client sent it, so it is refused even for a repository already trusted.
  if (untracked && (!trusted || request.trustRepo === true)) {
    return fail(refuse(trusted
      ? "a session Mission Control does not track cannot send trustRepo. Preview again and send exactly the previewed values."
      : personMustTrust(root)));
  }
  if (!trusted && request.trustRepo !== true) {
    return fail(refuse(`${preview.repo.name} is not trusted. Starting needs trustRepo: true, which trusts it for workflows; ask the operator first.`));
  }

  const data = dispatchFromPlan(planRequest(request, root), planned);
  if (!data.success) return fail(refuse(data.error.issues.map((issue) => issue.message).join("; "), 400, "invalid"));
  // Checked against the policy as it stands: a refusal that only the pending trust would clear is expected here.
  const checked = await seams.check(data.data);
  if (!checked.ok && (trusted || checked.body.fix !== "workflow-repo-trust")) {
    const error = typeof checked.body.error === "string" ? checked.body.error : "the dispatch was refused";
    return fail(refuse(error, checked.status === 400 ? 400 : 409, checked.status === 400 ? "invalid" : "refused"));
  }
  // For a tracked session, the operator's approval in the attention inbox, bound to these exact
  // values, comes before any trust grant or task. Without one the daemon answers with the card to file.
  if (!untracked) {
    const expected = approvalContext(preview, approvalDigest(preview.confirm));
    if (request.approvalId === undefined) {
      return c.json({ approvalRequired: true, question: APPROVAL_QUESTION, context: expected, ...(verifiedSession ? { sessionId: verifiedSession } : {}) } satisfies RunTaskApprovalAsk, 202);
    }
    const unapproved = approvalProblem(deps, request.approvalId, expected);
    if (unapproved) return fail(refuse(unapproved));
    spentApprovals.add(request.approvalId);
  }
  let trustedNow = false;
  if (!trusted) {
    try {
      // The same grant `mctl trust` and the launcher make: never Live delivery, and the broad-path guard applies.
      trustedNow = changeRepositoryTrust({ op: "grant", repo: root, enableLive: false }).repoChanged;
    } catch (error) {
      return fail(refuse(error instanceof Error ? error.message : String(error)));
    }
  }
  progress.creating = true;
  const created = await seams.create(data.data);
  if (!created.ok) {
    const error = typeof created.body.error === "string" ? created.body.error : "the dispatch was refused";
    // The grant is already made: say so, so the operator sees which change took effect.
    const kept = trustedNow ? ` ${preview.repo.name} was trusted for workflows before this failed and stays trusted.` : "";
    return c.json({ ...refuse(error + kept, created.status === 400 ? 400 : 409, created.status === 400 ? "invalid" : "refused").refusal, ...(trustedNow ? { trustedRepo: true } : {}) }, created.status === 400 ? 400 : 409);
  }
  // The origin vocabulary has no MCP value and a new one needs a migration (the Operator control
  // redesign replaces origin recording), so this is the sessionless "mctl" origin. The operation
  // headers the MCP server sends (`x-mission-operation-surface: mcp`) name the surface.
  // The task is filed by now. A failed stamp must not turn that into an error: the caller would retry,
  // and the duplicate guard only remembers a start that answered.
  try {
    stampTaskOrigin(created.task.id, "mctl", null, null);
  } catch (error) {
    console.warn(`[run_task] filed a task but could not record its origin: ${error instanceof Error ? error.message : String(error)}`);
  }
  const live = deps.registry.getTask(created.task.id) ?? created.task;
  const waitingOn = waitingOnOf(deps, live);
  return c.json({
    preview: false,
    plan: planned.plan,
    task: taskSummary(live),
    ...(request.shelve ? { shelved: true } : {}),
    ...(waitingOn.length > 0 ? { waitingOn } : {}),
    ...(trustedNow ? { trustedRepo: true } : {}),
    ...(live.status === "backlog" && !request.shelve ? { waiting: true } : {}),
  } satisfies RunTaskAnswer & RunAnswer);
}
