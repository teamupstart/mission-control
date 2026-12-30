import { createHash } from "node:crypto";
import { isAbsolute, basename } from "node:path";
import type { Handler } from "hono";
import { repoAllowlisted } from "@shared/allowlist.ts";
import {
  type RunAnswer,
  type RunRefusal,
  type RunRequest,
} from "@shared/home-dispatch-run.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import {
  RUN_TASK_ADDED_AT_LAUNCH,
  RunTaskConfirmSchema,
  RunTaskRequestSchema,
  matchesPreview,
  type PreviewedTask,
  type RunTaskAnswer,
  type RunTaskPreview,
  type RunTaskRequest,
} from "@shared/home-dispatch-run-task.ts";
import { RUN_BACKLOG_LINE, RUN_NOT_ASKED_LINE, RUN_PREVIEW_LINE, RUN_UNPREVIEWED_LINE, approvesTrust } from "@shared/headless-run-gate.ts";
import { standingRequest, startTimingFor } from "@shared/home-dispatch.ts";
import { naturalKey } from "@shared/natural-names.ts";
import { parseBody } from "../http-body.ts";
import { listRepos, resolveRepoRoot } from "../repos.ts";
import { existingWriterBroadEntryRefusal } from "../trust/folder-validation.ts";
import { getWorkflowPolicy } from "../workflows/config.ts";
import { requestKeyOf, stampTaskOrigin } from "./drafts.ts";
import { repoNameOf } from "./inbox.ts";
import { nearbyRepos } from "./launcher-facts.ts";
import { dispatchFromPlan, liveRunFacts, planRun, taskSummary, waitingOnOf, type PlannedRun, type RunFacts, type RunSeams } from "./run.ts";
import { changeRepositoryTrust } from "./trust.ts";
import type { HomeDispatchDeps } from "./stub.ts";
import { callerWorkerRefusal } from "./sessions.ts";
import { typedConversation, type TypedConversation } from "./typed-request.ts";

// `POST /dispatch/run-task`: what the operator MCP tool `run_task` calls. It is `POST /dispatch/run`
// for a caller that is not a registered home session: the same planner (`planRun`), the same live
// facts, the same dashboard checks and creation (`RunSeams`), so a default or a refusal has one
// owner. It never resolves its caller through the registry, because a hand-started session is not
// tracked there; the MCP server sends the session's working directory instead.
//
// A real call starts at once: the operator's typed request is the authority, so there is no card.
// It is refused, never adjusted, when a value is not valid. A preview (`dryRun`) creates nothing.

type Failure = { status: 400 | 409; refusal: RunRefusal };
const refuse = (error: string, status: 400 | 409 = 409, code: RunRefusal["code"] = "refused"): Failure => ({ status, refusal: { error, code } });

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

/** The request `planRun` reads: an absent or null model and effort are the harness default. */
function planRequest(request: RunTaskRequest, repo: string): RunRequest {
  const { cwd: _cwd, trustRepo: _trust, sessionId: _session, toolUseId: _call, model, effort, repo: _repo, ...rest } = request;
  return { ...rest, repo, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** How long a second identical call reads as a retry of the first. */
const RETRY_WINDOW_MS = 10 * 60_000;
/** How many of the operator's latest typed messages may hold the request a start answers. */
const REQUEST_MESSAGES = 5;

/**
 * One call's identity: the request as it was made, with every setting it named. It is stored on the task
 * it files, so a retry finds that task after a daemon restart, and any changed setting is a new task.
 */
function requestKey(request: RunTaskRequest, repo: string, asked: string | null): string {
  const { dryRun: _dryRun, shelve, ...made } = planRequest(request, repo);
  return createHash("sha256").update(JSON.stringify({ ...made, shelve: shelve === true, asked })).digest("hex");
}

/** The values a call resolves to: what a preview showed, and what a real call would do. */
function previewedTask(planned: PlannedRun, request: RunTaskRequest): PreviewedTask {
  const { kind, repo, provider, model, effort, afterWork, priority, labels, callSign, attached, persona, workStream, dependsOn } = planned.plan;
  const values = [request.prompt, repo.path, kind.value, provider.value, model.value, effort.value, afterWork.value, priority?.value, labels, callSign, attached?.map((other) => other.path), persona?.id, workStream?.value];
  return { key: JSON.stringify(values), dependsOn: dependsOn?.map((task) => task.id) ?? [], shelve: request.shelve === true };
}

/**
 * The ready previews by the id of the call that asked for each, which the transcript names once the
 * operator has answered. A restart forgets them, and the task is then previewed again.
 */
const previews = new Map<string, PreviewedTask>();
const PREVIEWS_KEPT = 500;
function rememberPreview(call: string, task: PreviewedTask): void {
  previews.set(call, task);
  if (previews.size > PREVIEWS_KEPT) previews.delete(previews.keys().next().value!);
}

/** The id of the newest typed message that asked for Mission Control work: asking again is a new request, not a retry. */
function originatingRequest(conversation: TypedConversation | null): string | null {
  const at = conversation?.typed.findLastIndex((message) => startTimingFor(message) !== null) ?? -1;
  return at < 0 ? null : conversation!.ids[at]!;
}

/** Why what the operator typed does not allow this real call, or `null`. An unreadable conversation refuses nothing. */
function requestRefusal(conversation: TypedConversation | null, shelve: boolean): string | null {
  if (conversation === null) return null;
  const timing = standingRequest(conversation.typed.slice(Math.max(conversation.retired, conversation.typed.length - REQUEST_MESSAGES)));
  if (timing === null) return RUN_NOT_ASKED_LINE;
  if (conversation.previewOwed) return RUN_PREVIEW_LINE;
  return timing === "backlog" && !shelve ? RUN_BACKLOG_LINE : null;
}

/** The task an earlier attempt of this same call filed, if one is still standing. */
function alreadyFiled(deps: HomeDispatchDeps, key: string) {
  const since = Date.now() - RETRY_WINDOW_MS;
  return deps.registry.listTasks().find((task) =>
    task.createdAt >= since && task.status !== "cancelled" && task.status !== "failed" && requestKeyOf(task.id) === key);
}

/** How long a start waits for a prerequisite's agent to come up; the MCP call gives up at 60 seconds. */
const LAUNCH_WAIT_MS = 45_000;

/**
 * The prerequisites still launching once the wait is over. A new dependency may only point at a
 * backlog task or one with a live, observable session, and a task started a moment ago has neither.
 */
async function stillLaunching(deps: HomeDispatchDeps, ids: readonly string[]): Promise<string[]> {
  const launching = () => ids.filter((id) => {
    const status = deps.registry.getTask(id)?.status;
    return (status === "dispatching" || status === "running") &&
      !deps.registry.sessionList().some((session) => session.task?.id === id && session.state !== "exited" && session.hooksSeen);
  });
  const deadline = Date.now() + LAUNCH_WAIT_MS;
  while (launching().length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250));
  return launching();
}

/** Identical calls in flight run one after another, so the second finds what the first filed. */
const inFlight = new Map<string, Promise<unknown>>();
async function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (inFlight.get(key) ?? Promise.resolve()).then(work, work);
  inFlight.set(key, next);
  try {
    return await next;
  } finally {
    if (inFlight.get(key) === next) inFlight.delete(key);
  }
}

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
}): RunTaskPreview {
  const { request, planned, root, repoDefault, trusted, guard, nearby, waitingOn, unmerged } = args;
  const { repo: _repo, ...plan } = planned.plan;
  const blockers: string[] = [];
  if (root === null) blockers.push("Repo is not set. Name a repository, or run this from inside one.");
  if (root !== null && !trusted && guard) blockers.push(`this repository cannot be trusted: ${guard}`);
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
        : { state: "untrusted", label: guard ? `not trusted, and cannot be: ${guard}` : "not trusted; starting will trust it" };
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
    ...(root !== null && !trusted ? { trustRepo: true } : {}),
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
    confirm,
  };
}

export const runTaskHandler = (deps: HomeDispatchDeps, seams: RunSeams): Handler => async (c) => {
  const parsed = await parseBody(c, RunTaskRequestSchema);
  if (!parsed.ok) return parsed.res;
  const request = parsed.data;
  const fail = (failure: Failure) => c.json(failure.refusal, failure.status);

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
  const conversation = request.dryRun ? null : typedConversation(request);
  const key = request.dryRun || root === null ? null : requestKey(request, root, originatingRequest(conversation));
  // A retry's call sign is already held by the task the first attempt filed, so it is not asked for again.
  const retried = key !== null && request.callSign !== undefined && alreadyFiled(deps, key) !== undefined;
  const planned = planRun(planRequest(retried ? { ...request, callSign: undefined } : request, root ?? request.cwd), facts);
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
  const preview = previewOf({ request, planned, root, repoDefault, trusted, guard, nearby, waitingOn: unfinished, unmerged });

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
    if (preview.ready && request.toolUseId) rememberPreview(request.toolUseId, previewedTask(planned, request));
    return c.json(preview);
  }

  // A real call. Everything below refuses; nothing substitutes.
  // Workers first: a launch brief is a typed message to its session, and may well name Mission Control.
  const worker = callerWorkerRefusal(deps, c, { sessionId: request.sessionId ?? "", cwd: request.cwd });
  if (worker) return c.json({ error: `${worker.reason}, so nothing was created. Use create_task to save it to the backlog.`, code: "refused" } satisfies RunRefusal, 403);
  if (root === null) return fail(refuse("Repo is not set, so nothing was created. Name a repository.", 400, "invalid"));
  const unasked = requestRefusal(conversation, request.shelve === true);
  if (unasked) return fail(refuse(unasked));
  const retryKey = key!;
  const answerFiled = () => {
    const earlier = alreadyFiled(deps, retryKey);
    return earlier && c.json({ preview: false, plan: planned.plan, task: taskSummary(earlier), alreadyFiled: true } satisfies RunTaskAnswer & RunAnswer);
  };
  const retry = answerFiled();
  if (retry) return retry;
  // The request's turn filed its work and ended: what calls now is not the operator.
  if (conversation?.spent) return fail(refuse(RUN_NOT_ASKED_LINE));
  if (conversation?.approved) {
    const covered = conversation.approved.flatMap((call) => previews.get(call) ?? []);
    if (!matchesPreview(covered, previewedTask(planned, request))) return fail(refuse(RUN_UNPREVIEWED_LINE));
  }
  if (!trusted) {
    if (guard) return fail(refuse(`${root} cannot be trusted: ${guard}. Nothing was created.`));
    if (request.trustRepo !== true) {
      return fail(refuse(`${preview.repo.name} is not trusted, so nothing was created. Ask the operator, and after they say yes call again with trustRepo: true, which trusts it for workflows.`));
    }
    // Another checkout with the same name makes the name ambiguous, so the exact path has to have been named.
    const others = (await listRepos()).filter((other) => other !== root);
    const shared = others.some((other) => basename(other) === basename(root!));
    const last = conversation?.tied ? conversation.typed.at(-1) : undefined;
    const exact = shared && !`${conversation?.asked ?? ""} ${last ?? ""}`.includes(root);
    if (last === undefined || exact || !approvesTrust(last, conversation!.asked, shared ? root : (preview.repo.name ?? ""), others.map((other) => repoNameOf(other) ?? basename(other)))) {
      const what = shared ? root : preview.repo.name;
      return fail(refuse(`${what} is not trusted and no typed yes to trusting it was found, so nothing was created. Ask the operator "Should I trust ${what}?" and call again after they say yes, or have them trust it in Settings > Workflows.`));
    }
  }

  const starting = await stillLaunching(deps, prerequisites.map((dep) => dep.id));
  if (starting.length > 0) {
    const names = prerequisites.filter((dep) => starting.includes(dep.id)).map((dep) => dep.name).join(", ");
    return fail(refuse(`${names} is still starting, so nothing was created. Call run_task again in a moment.`));
  }

  const data = dispatchFromPlan(planRequest(request, root), planned);
  if (!data.success) return fail(refuse(data.error.issues.map((issue) => issue.message).join("; "), 400, "invalid"));
  // Checked against the policy as it stands: a refusal that only the pending trust would clear is expected here.
  const checked = await seams.check(data.data);
  if (!checked.ok && (trusted || checked.body.fix !== "workflow-repo-trust")) {
    const error = typeof checked.body.error === "string" ? checked.body.error : "the dispatch was refused";
    return fail(refuse(error, checked.status === 400 ? 400 : 409, checked.status === 400 ? "invalid" : "refused"));
  }
  return inTurn(retryKey, async () => {
  const concurrent = answerFiled();
  if (concurrent) return concurrent;
  // The wait can be long, and the operator may have called it off meanwhile: ask again before anything is written.
  if (c.req.raw.signal.aborted) return fail(refuse("The call was cancelled, so nothing was created."));
  const withdrawn = requestRefusal(typedConversation(request), request.shelve === true);
  if (withdrawn) return fail(refuse(withdrawn));
  let trustedNow = false;
  if (!trusted) {
    try {
      // The same grant `mctl trust` and the launcher make: never Live delivery, and the broad-path guard applies.
      trustedNow = changeRepositoryTrust({ op: "grant", repo: root, enableLive: false }).repoChanged;
    } catch (error) {
      return fail(refuse(error instanceof Error ? error.message : String(error)));
    }
  }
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
  stampTaskOrigin(created.task.id, "mctl", null, null, retryKey);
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
  });
};
