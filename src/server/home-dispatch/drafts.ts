import { randomUUID } from "node:crypto";
import { isAbsolute, resolve as resolvePath } from "node:path";
import type { Handler } from "hono";
import {
  HOME_DISPATCH_KINDS,
  UNAVAILABLE_WORKFLOW_LABEL,
  briefText,
  draftSummaryText,
  kindAfterWork,
} from "@shared/dispatch-options.ts";
import {
  HomeDispatchDraftConfirmSchema,
  HomeDispatchDraftCreateSchema,
  HomeDispatchDraftUpdateSchema,
  type HomeDispatchConfirmResult,
  type HomeDispatchDraftSummary,
} from "@shared/home-dispatch.ts";
import { TASK_KIND_INFO, hasReviewableDiff, taskKindAllowsBacklog, taskKindBacklogRefusal } from "@shared/task.ts";
import type { AgentType, Task, TaskKind } from "@shared/types.ts";
import { modelLabel } from "@shared/model.ts";
import { REPOSITORY_CLONE_FLAG_ID, WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { WORK_STREAM_DEFAULT_NAME, workStreamColorLabel } from "@shared/work-stream.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { getWorkStreamRow, resolveWorkStreamSelector, validateExplicitWorkStreamSelection } from "../work-streams/store.ts";
import { grillFirstDispatchBlock } from "../grill-first.ts";
import { parseBody } from "../http-body.ts";
import { openDb } from "../db.ts";
import { PlanStoreError } from "../plans/store.ts";
import { planDispatchBlock } from "../plans/skills.ts";
import { listRepos, resolveRepoRoot } from "../repos.ts";
import { prepareTaskRepositories } from "../task-repository-preparation.ts";
import { TaskDependencyError, TaskEffortUnsupportedError, TaskHarnessUnavailableError, TaskPersonaError, TaskWorkStreamError } from "../tasks.ts";
import { getWorkflowPolicy } from "../workflows/config.ts";
import { launchPick } from "./launch-choices.ts";
import { defaultPlanStorage, publishedWorkflows } from "./options.ts";
import { requireHomeSession, type HomeSessionRow } from "./sessions.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";

// Owner: P5. Drafts and starting a task (spec 7.6). A draft is the daemon's record of the
// person's picks, so the mod never holds a task half built. Starting files the task through
// the same pieces `create_task` uses (a shelved backlog row), stamps where it came from, and
// starts it through the same path as `dispatch_task`. It passes no runtime anywhere, so the
// task gets the runtime a dashboard task of its kind gets and Focus works on it (plan 4.2).

/** A draft expires this long after its last change (7.6). */
/**
 * How long a started confirm waits for the launch to bind the worker's session. `TaskManager.dispatch`
 * returns before the launch has made the session, so the id is read back from the task row, polled
 * until it appears. The wait stays well inside the mod's 10 second request deadline, because a
 * confirm that outlasts it reads as a failure for a task that has already started. A launch that
 * has not bound one by then answers without it: the task still
 * started, and the home session simply draws no band for it.
 */
export let WORKER_BIND_WAIT_MS = 4_000;
const WORKER_BIND_POLL_MS = 100;
/** For tests: a short wait, so the unbound case does not take the production wait. */
export function setWorkerBindWaitMs(ms: number): void {
  WORKER_BIND_WAIT_MS = ms;
}

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

interface Draft {
  id: string;
  sessionId: string;
  /** The repository the task runs in, or null until one is chosen. */
  repoRoot: string | null;
  kind: TaskKind;
  /** `undefined` follows the kind's default after work, `null` is None. */
  workflowId: string | null | undefined;
  words: string;
  context: string | null;
  /** The agent the person picked; `undefined` follows the kind's configured agent. */
  agent: AgentType | undefined;
  /** A model of that agent the person picked; `undefined` follows its default. */
  model: string | undefined;
  /** The chosen work stream id (`ws_...`), or `null` for Default. */
  workStreamId: string | null;
  changedAt: number;
  /** Set while a confirm is filing this draft, so a second confirm or an edit cannot race it. */
  confirming: boolean;
}

/** In memory, one per session, replaced by the next one that session creates. */
const drafts = new Map<string, Draft>();

/** Orders creates by when they started, so a slower earlier create cannot overwrite a newer draft. */
let ticketCounter = 0;

/**
 * The newest create each session has committed. It outlives the draft (a confirm removes the
 * draft, not this), and is swept with the drafts once it is older than the draft lifetime.
 */
const committedCreate = new Map<string, { ticket: number; at: number }>();

/**
 * What a confirm that filed a task answered, by draft id, so the same confirm sent again (its reply
 * was lost) is answered with the original result instead of "no such draft" or a second task.
 */
interface FiledConfirm { sessionId: string; choice: string; answer: Promise<FiledAnswer>; at: number }
interface FiledAnswer { status: 200 | 409; body: Record<string, unknown> }
const filedConfirms = new Map<string, FiledConfirm>();

/** Forget every draft. For tests, and nothing else. */
export function clearHomeDispatchDrafts(): void {
  drafts.clear();
  filedConfirms.clear();
  committedCreate.clear();
}

function liveDraft(sessionId: string, id: string | undefined): Draft | null {
  const draft = drafts.get(sessionId);
  if (!draft) return null;
  if (Date.now() - draft.changedAt > DRAFT_TTL_MS) {
    drafts.delete(sessionId);
    return null;
  }
  return id === undefined || draft.id === id ? draft : null;
}

function sweepExpired(): void {
  const now = Date.now();
  for (const [sessionId, draft] of drafts) if (now - draft.changedAt > DRAFT_TTL_MS) drafts.delete(sessionId);
  for (const [id, filed] of filedConfirms) if (now - filed.at > DRAFT_TTL_MS) filedConfirms.delete(id);
  for (const [sessionId, last] of committedCreate) if (now - last.at > DRAFT_TTL_MS) committedCreate.delete(sessionId);
}

type Failure = { ok: false; status: 400 | 403 | 404 | 409 | 503; body: Record<string, unknown> };
const fail = (status: Failure["status"], error: string, extra: Record<string, unknown> = {}): Failure => ({
  ok: false,
  status,
  body: { error, ...extra },
});

/** The wire value of a workflow pick: `none` is an explicit None, absent follows the default. */
function workflowPick(value: string | undefined): string | null | undefined {
  return value === undefined ? undefined : value === "none" ? null : value;
}

/** Why a picked Workflow cannot be filed, or null. Asked when it is picked and again when the task is filed. */
function selectionBlock(deps: HomeDispatchDeps, workflowId: string | null | undefined): Failure | null {
  if (!workflowId) return null;
  const router = deps.workflowRouter;
  if (!router) return fail(503, "Workflow manager unavailable");
  const blocked = router.launchBlock(workflowId);
  return blocked ? fail(409, blocked.message, blocked.fix ? { fix: blocked.fix } : {}) : null;
}

/** The kind checks 7.6 gives a draft: a kind with no backlog (chat) is refused with its own sentence. */
function kindRefusal(kind: TaskKind): Failure | null {
  if (!taskKindAllowsBacklog(kind)) return fail(400, taskKindBacklogRefusal(kind));
  if (!HOME_DISPATCH_KINDS.some((offered) => offered === kind)) {
    return fail(400, `a ${kind} task cannot be dispatched from a session`);
  }
  return null;
}

/**
 * The refusal for a draft with no repository. While cloning is available (the `repository-clone`
 * preview) it says how to get one from a terminal, which is the only help a headless user without
 * the checkout can act on, whether or not other repositories are indexed. With the preview off it
 * is the short sentence it has always been.
 */
function noRepositoryRefusal(): string {
  const plain = "the task needs a repo";
  return featureEnabled(REPOSITORY_CLONE_FLAG_ID) ? `${plain}: clone one with "mctl clone owner/name", or start Claude Code in a checkout` : plain;
}

/**
 * The repository a `repo` selector names (7.20): a path, or the folder name of a workspace
 * repository, matched exactly and case-insensitively. A path that is not a repository is
 * `not a repository: {path}`; a name nothing or several things match is refused with that.
 */
async function resolveRepoSelector(selector: string, session: HomeSessionRow): Promise<{ ok: true; repoRoot: string } | Failure> {
  if (isAbsolute(selector) || selector.includes("/")) {
    const path = isAbsolute(selector) ? selector : resolvePath(session.cwd, selector);
    const root = await resolveRepoRoot(path);
    return root ? { ok: true, repoRoot: root } : fail(400, `not a repository: ${path}`);
  }
  const wanted = selector.toLowerCase();
  const roots = new Set<string>();
  for (const path of await listRepos().catch(() => [] as string[])) {
    if (path.split("/").filter(Boolean).at(-1)?.toLowerCase() !== wanted) continue;
    const root = await resolveRepoRoot(path);
    if (root) roots.add(root);
  }
  const matches = [...roots].sort();
  if (matches.length === 0) return fail(400, `unknown repository ${selector}`);
  if (matches.length > 1) return fail(400, `${selector} matches ${matches.join(", ")}`);
  return { ok: true, repoRoot: matches[0]! };
}

/**
 * The summary the mod shows the person (7.6). The kind, repository, words and context are the
 * draft's own. The after-work label is read when the summary is built: with no saved pick it
 * follows the current workflow policy and plan storage, and its name comes from the currently
 * published workflows, so the same draft can read differently after those change.
 */
function summarize(deps: HomeDispatchDeps, draft: Draft): HomeDispatchDraftSummary {
  const effective = draft.workflowId === undefined
    ? kindAfterWork(draft.kind, getWorkflowPolicy().kindWorkflowDefaults, defaultPlanStorage())
    : draft.workflowId;
  const applies = hasReviewableDiff(draft.kind);
  const named = effective ? publishedWorkflows(deps).find((workflow) => workflow.id === effective)?.name : undefined;
  const afterWork = effective ? (named ?? UNAVAILABLE_WORKFLOW_LABEL) : applies ? "None" : "None (no diff)";
  const kindLabel = TASK_KIND_INFO[draft.kind].label;
  const repoRoot = draft.repoRoot ?? "";
  const needs: string[] = [];
  if (draft.words.trim() === "") needs.push("description");
  if (!draft.repoRoot) needs.push("repo");
  const workStreamsEnabled = featureEnabled(WORK_STREAMS_FLAG_ID);
  let workStreamSummary: { label: string; color?: string | null } | null | undefined;
  let workStreamName: string | undefined;
  let workStreamColor: string | null | undefined;
  if (workStreamsEnabled) {
    if (draft.workStreamId === null) {
      workStreamSummary = null;
      workStreamName = WORK_STREAM_DEFAULT_NAME;
      workStreamColor = null;
    } else {
      const row = getWorkStreamRow(draft.workStreamId);
      const label = row ? row.name : draft.workStreamId;
      const color = row ? workStreamColorLabel(row.color).toLowerCase() : null;
      workStreamSummary = { label, color };
      workStreamName = label;
      workStreamColor = color;
    }
  }
  return {
    draftId: draft.id,
    repoRoot,
    kind: draft.kind,
    kindLabel,
    afterWork,
    afterWorkApplies: applies,
    words: draft.words,
    context: draft.context,
    needs,
    brief: briefText({ words: draft.words, context: draft.context }),
    text: draftSummaryText({
      repoRoot,
      ...(workStreamsEnabled ? { workStream: workStreamSummary } : {}),
      kindLabel,
      afterWork,
      words: draft.words,
      context: draft.context,
    }),
    ...(draft.agent === undefined ? {} : { agent: draft.agent }),
    ...(draft.model === undefined ? {} : { model: modelLabel(draft.model) ?? draft.model }),
    ...(workStreamsEnabled
      ? { workStreamId: draft.workStreamId, workStreamName, workStreamColor }
      : {}),
  };
}

/** The home session a draft route acts for, or the refusal to answer with. */
function actingSession(deps: HomeDispatchDeps, sessionId: string): { ok: true; session: HomeSessionRow } | Failure {
  const home = requireHomeSession(deps, sessionId);
  return home.ok ? home : fail(home.refusal.status, home.refusal.reason);
}

/** `POST /dispatch/drafts` (7.6). `intent` only sets which confirm choice the mod preselects, so it is not stored. */
export const createDraftHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HomeDispatchDraftCreateSchema);
  if (!parsed.ok) return parsed.res;
  const body = parsed.data;
  const acting = actingSession(deps, body.sessionId);
  if (!acting.ok) return c.json(acting.body, acting.status);
  const refused = kindRefusal(body.kind);
  if (refused) return c.json(refused.body, refused.status);
  const ticket = ++ticketCounter;
  const workflowId = workflowPick(body.workflowId);
  const blocked = selectionBlock(deps, workflowId);
  if (blocked) return c.json(blocked.body, blocked.status);
  const pick = await launchPick(body.kind, body.agent, body.model || undefined);
  if ("refusal" in pick) return c.json({ error: pick.refusal }, 400);
  let repoRoot = acting.session.repoRoot;
  if (body.repo !== undefined) {
    const resolved = await resolveRepoSelector(body.repo, acting.session);
    if (!resolved.ok) return c.json(resolved.body, resolved.status);
    repoRoot = resolved.repoRoot;
  }
  let workStreamId: string | null = null;
  if (body.workStream !== undefined) {
    if (!featureEnabled(WORK_STREAMS_FLAG_ID)) return c.json({ error: "Work streams is disabled." }, 400);
    deps.workStreams?.ensureReady();
    const resolved = resolveWorkStreamSelector(body.workStream, { allowArchived: false });
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.code === "refused" ? 409 : 400);
    workStreamId = resolved.id;
  }
  if ((committedCreate.get(body.sessionId)?.ticket ?? 0) > ticket) {
    return c.json({ error: "a newer draft was started for this session" }, 409);
  }
  sweepExpired();
  const draft: Draft = {
    id: randomUUID(),
    sessionId: body.sessionId,
    repoRoot,
    kind: body.kind,
    workflowId,
    words: body.words ?? "",
    context: body.context?.trim() || null,
    agent: body.agent,
    model: pick.model,
    workStreamId,
    changedAt: Date.now(),
    confirming: false,
  };
  drafts.set(body.sessionId, draft);
  committedCreate.set(body.sessionId, { ticket, at: draft.changedAt });
  return c.json(summarize(deps, draft));
};

/** `POST /dispatch/drafts/{id}` (7.6). A kind change without a workflow returns after work to the new kind's default. */
export const updateDraftHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HomeDispatchDraftUpdateSchema);
  if (!parsed.ok) return parsed.res;
  const body = parsed.data;
  const acting = actingSession(deps, body.sessionId);
  if (!acting.ok) return c.json(acting.body, acting.status);
  const draft = liveDraft(body.sessionId, c.req.param("id"));
  if (!draft) return c.json({ error: "no such draft" }, 404);
  if (draft.confirming) return c.json({ error: "this draft is being confirmed" }, 409);
  if (body.kind !== undefined) {
    const refused = kindRefusal(body.kind);
    if (refused) return c.json(refused.body, refused.status);
  }
  const workflowId = workflowPick(body.workflowId);
  const blocked = selectionBlock(deps, workflowId);
  if (blocked) return c.json(blocked.body, blocked.status);
  // The agent and model are checked as the draft will hold them once this change lands: a new agent
  // without a model drops the old model, which belonged to the agent it replaces.
  // Only a request that touches the kind, agent or model needs them checked, and it writes only the
  // fields it changed: a words-only update that overlaps an agent change must not put the old pick back.
  const checksPick = body.kind !== undefined || body.agent !== undefined || body.model !== undefined;
  const seen = { agent: draft.agent, model: draft.model, kind: draft.kind };
  const agentChanged = body.agent !== undefined && body.agent !== seen.agent;
  const writesModel = body.model !== undefined || agentChanged;
  const nextAgent = body.agent ?? seen.agent;
  // An empty model is an explicit Default: it clears what the draft held.
  const askedModel = body.model !== undefined ? (body.model === "" ? undefined : body.model) : (agentChanged ? undefined : seen.model);
  let nextModel: string | undefined = seen.model;
  if (checksPick) {
    const pick = await launchPick(body.kind ?? draft.kind, nextAgent, askedModel);
    if ("refusal" in pick) return c.json({ error: pick.refusal }, 400);
    nextModel = pick.model;
  }
  let repoRoot = draft.repoRoot;
  if (body.repo !== undefined) {
    const resolved = await resolveRepoSelector(body.repo, acting.session);
    if (!resolved.ok) return c.json(resolved.body, resolved.status);
    repoRoot = resolved.repoRoot;
  }
  let nextWorkStreamId = draft.workStreamId;
  if (body.workStream !== undefined) {
    if (!featureEnabled(WORK_STREAMS_FLAG_ID)) return c.json({ error: "Work streams is disabled." }, 400);
    deps.workStreams?.ensureReady();
    const resolved = resolveWorkStreamSelector(body.workStream, { allowArchived: false });
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.code === "refused" ? 409 : 400);
    nextWorkStreamId = resolved.id;
  }
  if (draft.confirming || drafts.get(body.sessionId) !== draft) {
    return c.json({ error: "this draft is being confirmed" }, 409);
  }
  if (body.kind !== undefined && body.kind !== draft.kind) {
    draft.kind = body.kind;
    draft.workflowId = undefined;
  }
  // What was checked is what is held: another update that changed the pick during the awaits above
  // would make this check stale, so the caller retries against the draft as it now stands.
  // The kind counts too when this request leaves it alone: it decides the agent an unpicked draft runs on.
  if (checksPick && (draft.agent !== seen.agent || draft.model !== seen.model || (body.kind === undefined && draft.kind !== seen.kind))) {
    return c.json({ error: "this draft changed while it was being updated; try again" }, 409);
  }
  if (workflowId !== undefined) draft.workflowId = workflowId;
  if (body.agent !== undefined) draft.agent = body.agent;
  if (writesModel) draft.model = nextModel;
  draft.repoRoot = repoRoot;
  draft.workStreamId = nextWorkStreamId;
  if (body.words !== undefined) draft.words = body.words;
  if (body.context !== undefined) draft.context = body.context.trim() || null;
  draft.changedAt = Date.now();
  return c.json(summarize(deps, draft));
};

/**
 * Files the draft as a shelved backlog task, the way `create_task` does: the same repository
 * preparation, creation policy and Workflow checks. No runtime is chosen anywhere here, and
 * the origin is stamped in the same tick as the row, before anything else can read it.
 */
async function fileTask(
  deps: HomeDispatchDeps,
  draft: Draft,
  session: HomeSessionRow,
  start: boolean,
): Promise<{ ok: true; task: Task } | Failure> {
  const prepared = await prepareTaskRepositories({
    primary: draft.repoRoot!,
    extras: [],
    kind: draft.kind,
    agent: draft.agent,
    shortNameSelectors: "none",
  });
  if (!prepared.ok) return fail(prepared.status, prepared.error);
  let policy;
  try {
    policy = deps.tasks.prepareCreationPolicy({ kind: draft.kind, workflowId: draft.workflowId });
  } catch (error) {
    if (error instanceof PlanStoreError) return fail(409, error.message);
    throw error;
  }
  if (policy.workflowId) {
    const router = deps.workflowRouter;
    if (!router) return fail(503, "Workflow manager unavailable");
    const blocked = router.launchBlock(
      policy.workflowId,
      start ? { agent: prepared.agent, repoRoot: prepared.repoRoot } : undefined,
    );
    if (blocked) return fail(409, blocked.message, blocked.fix ? { fix: blocked.fix } : {});
  }
  if (start) {
    const block = planDispatchBlock({ kind: draft.kind, agent: prepared.agent })
      ?? grillFirstDispatchBlock({ kind: draft.kind, agent: prepared.agent, grillFirst: policy.grillFirst });
    if (block) return fail(409, block);
  }
  if (draft.workStreamId !== null) {
    const checked = validateExplicitWorkStreamSelection(draft.workStreamId, {
      ensureReady: () => deps.workStreams?.ensureReady(),
    });
    if (!checked.ok) {
      if (checked.reason === "archived") {
        const name = checked.streamName ?? draft.workStreamId;
        return fail(
          409,
          `Cannot file task: work stream ${name} was archived after this draft was prepared. Nothing was created (not redirected to Default).`,
          { code: "work_stream_archived", streamName: name },
        );
      }
      return fail(checked.status, checked.error, { code: `work_stream_${checked.reason}` });
    }
  }
  try {
    const task = deps.tasks.create({
      repoRoot: prepared.repoRoot,
      extraRepoRoots: prepared.extraRepoRoots,
      intent: briefText({ words: draft.words, context: draft.context }),
      kind: draft.kind,
      agent: prepared.agent,
      ...(draft.model === undefined ? {} : { model: draft.model }),
      workflowId: policy.workflowId,
      enabled: false,
      backlog: true,
    }, undefined, undefined, policy, undefined, true, draft.workStreamId !== null ? { explicit: draft.workStreamId } : undefined);
    stampTaskOrigin(task.id, "home-session", session.repoRoot, session.sessionId);
    return { ok: true, task };
  } catch (error) {
    if (error instanceof TaskDependencyError || error instanceof PlanStoreError) return fail(409, error.message);
    if (error instanceof TaskWorkStreamError) return fail(error.status, error.message);
    if (
      error instanceof TaskEffortUnsupportedError ||
      error instanceof TaskHarnessUnavailableError ||
      error instanceof TaskPersonaError
    ) return fail(400, error.message);
    throw error;
  }
}

/**
 * Records where a task came from (spec 2.4). `origin_repo` is the caller's own repository even
 * when the task targets another, so the task shows in that session's pane (7.6).
 */
export function stampTaskOrigin(
  taskId: string,
  surface: "home-session" | "mctl",
  originRepo: string | null,
  originSessionId: string | null,
  requestKey: string | null = null,
): void {
  openDb()
    .prepare(`UPDATE tasks SET origin_surface = ?, origin_repo = ?, origin_session_id = ?, origin_request_key = ? WHERE id = ?`)
    .run(surface, originRepo, originSessionId, requestKey, taskId);
}

/** The `run_task` call that filed a task, as `stampTaskOrigin` recorded it. */
export function requestKeyOf(taskId: string): string | null {
  const row = openDb().prepare(`SELECT origin_request_key FROM tasks WHERE id = ?`).get(taskId) as { origin_request_key: string | null } | undefined;
  return row?.origin_request_key ?? null;
}

/**
 * `POST /dispatch/drafts/{id}/confirm` (7.6). Cancel, and any confirm that files a task (even if
 * the start then fails), delete the draft. A refusal before the task exists (a missing field, or
 * a refusal from filing) keeps the draft and releases its claim, so the same draft can be retried.
 */
export const confirmDraftHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HomeDispatchDraftConfirmSchema);
  if (!parsed.ok) return parsed.res;
  const body = parsed.data;
  const acting = actingSession(deps, body.sessionId);
  if (!acting.ok) return c.json(acting.body, acting.status);
  const draftId = c.req.param("id") ?? "";
  // A confirm that already filed this draft answers again with its original result, so a retry after
  // a lost reply neither fails as "no such draft" nor files the task twice.
  const filedBefore = filedConfirms.get(draftId);
  if (filedBefore && filedBefore.sessionId === body.sessionId) {
    if (filedBefore.choice !== body.choice) return c.json({ error: "this draft was already confirmed with another choice" }, 409);
    // Still starting: the retry waits for the one start in flight and gets its result, never a second filing.
    const answered = await filedBefore.answer;
    return c.json(answered.body, answered.status);
  }
  const draft = liveDraft(body.sessionId, draftId);
  if (!draft) return c.json({ error: "no such draft" }, 404);
  if (draft.confirming) return c.json({ error: "this draft is being confirmed" }, 409);

  /** Removes this draft only, never a newer one the session has created since. */
  const spend = () => { if (drafts.get(body.sessionId) === draft) drafts.delete(body.sessionId); };
  const result = (taskId: string | null, started: boolean, workerSessionId?: string): HomeDispatchConfirmResult =>
    ({ choice: body.choice, taskId, started, ...(started && workerSessionId ? { workerSessionId } : {}) });
  /** Remembers, from the moment the task exists, what this confirm will answer: pending until the start settles. */
  const rememberFiled = (answer: Promise<FiledAnswer>) => {
    filedConfirms.set(draft.id, { sessionId: body.sessionId, choice: body.choice, answer, at: Date.now() });
  };
  const answerFiled = (answered: FiledAnswer) => c.json(answered.body, answered.status);
  if (body.choice === "cancel") {
    spend();
    return c.json(result(null, false));
  }
  if (draft.words.trim() === "") return c.json({ error: "the task needs a description" }, 400);
  if (!draft.repoRoot) return c.json({ error: noRepositoryRefusal() }, 400);

  // Claimed before the first await, so a second confirm cannot file the same draft again. A
  // refusal before the task exists releases the claim, so the person can fix it and retry.
  draft.confirming = true;
  let filed: Awaited<ReturnType<typeof fileTask>>;
  try {
    filed = await fileTask(deps, draft, acting.session, body.choice === "start");
  } catch (error) {
    draft.confirming = false;
    throw error;
  }
  if (!filed.ok) {
    draft.confirming = false;
    return c.json(filed.body, filed.status);
  }
  // The task exists from here on, so the draft is spent whatever the start does.
  spend();
  if (body.choice === "backlog") {
    const answered: FiledAnswer = { status: 200, body: result(filed.task.id, false) };
    rememberFiled(Promise.resolve(answered));
    return answerFiled(answered);
  }

  // The same call `dispatch_task` makes. Not the operator's, so a launch hold still stands.
  // An exception from the launch must not hide the task id: the task is already filed. The pending
  // answer is remembered before the launch begins, so a retry while it runs shares its one result.
  const launched: Promise<FiledAnswer> = deps.tasks.dispatch(filed.task.id, { overrideDisabled: true })
    .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }))
    .then(async (started): Promise<FiledAnswer> => started.ok
      ? { status: 200, body: result(filed.task.id, true, await workerSessionOf(deps, filed.task.id, started.task.sessionId)) }
      : { status: 409, body: { error: started.error, taskId: filed.task.id, started: false } });
  rememberFiled(launched);
  return answerFiled(await launched);
};

/** The worker session the launch bound to the task: already on the row, or polled for up to `WORKER_BIND_WAIT_MS`. */
async function workerSessionOf(deps: HomeDispatchDeps, taskId: string, known: string | null | undefined): Promise<string | undefined> {
  if (known) return known;
  const deadline = Date.now() + WORKER_BIND_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, WORKER_BIND_POLL_MS));
    const bound = deps.registry.getTask(taskId)?.sessionId;
    if (bound) return bound;
  }
  return undefined;
}
