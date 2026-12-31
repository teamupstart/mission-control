import { lstat, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Handler } from "hono";
import { kindAfterWork } from "@shared/after-work.ts";
import { repoAllowlisted } from "@shared/allowlist.ts";
import { UNAVAILABLE_WORKFLOW_LABEL } from "@shared/dispatch-options.ts";
import { effortPickerLevels } from "@shared/harness-capabilities.ts";
import {
  HomeDispatchLauncherChoicesRequestSchema,
  HomeDispatchLauncherReposRequestSchema,
  HomeDispatchLauncherTrustRequestSchema,
  type HomeDispatchLauncherChoicesResponse,
  type HomeDispatchLauncherRepo,
  type HomeDispatchLauncherReposResponse,
  type HomeDispatchLauncherTrustResponse,
} from "@shared/home-dispatch.ts";
import { TASK_KIND_INFO, hasReviewableDiff } from "@shared/task.ts";
import { WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { workStreamColorLabel } from "@shared/work-stream.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { listAllOpenWorkStreams } from "../work-streams/store.ts";
import { parseBody } from "../http-body.ts";
import { resolveRepoRoot } from "../repos.ts";
import { existingWriterBroadEntryRefusal } from "../trust/folder-validation.ts";
import { getWorkflowPolicy } from "../workflows/config.ts";
import { repoNameOf } from "./inbox.ts";
import { runnableLauncherAgents } from "./launch-choices.ts";
import { kindRefusal, liveRunFacts } from "./run.ts";
import { conductorIntegrationEnabled } from "../pipelines/availability.ts";
import { requireHomeSession } from "./sessions.ts";
import { changeRepositoryTrust } from "./trust.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";

// What the step launcher asks the daemon, all under `/dispatch/`: the Repo step's nearby list, the
// kind's After work / Model / Effort choices, and the two trust changes. Each answer is read from the
// rules `POST /dispatch/run` applies (`planRun`'s facts, `liveDeliveryLaunchBlock`'s trust test) and
// from the policy as it stands, so the launcher never keeps a second copy of a default.

/** The most checkouts one Repo step lists, so a folder of thousands stays a short, scannable list. */
export const NEARBY_REPOS_MAX = 50;

const isDirectory = async (path: string): Promise<boolean> => {
  try { return (await stat(path)).isDirectory(); } catch { return false; }
};

/** A git checkout: a `.git` directory, or the `.git` file a linked worktree and a submodule hold. */
const hasGitEntry = async (dir: string): Promise<boolean> => {
  try { await lstat(join(dir, ".git")); return true; } catch { return false; }
};

/**
 * One list entry, keyed by the repository root the grant resolves, so the guard, the allowlist test
 * and a later grant all judge the same path. The guard is the one `mctl trust` and auto-trust ask, so
 * a refused folder is never grantable.
 */
function repoEntry(name: string, root: string, allowlist: readonly string[]): HomeDispatchLauncherRepo {
  const refusal = existingWriterBroadEntryRefusal(root);
  return { name, path: root, trusted: refusal === null && repoAllowlisted(root, root, allowlist), refusal };
}

/**
 * The checkouts directly inside `folder`, in name order, as `[name, repository root]`. Each
 * candidate is confirmed with the resolver the grant uses, so a symlink to a checkout lists that
 * checkout's root and a stale worktree (its `.git` file pointing at a moved checkout) is left out.
 * Candidates are read one at a time and the walk stops once `limit` are found, so a large folder on
 * a slow volume costs at most `limit` resolutions past the last one listed.
 */
async function checkoutsIn(folder: string, skip: ReadonlySet<string>, limit: number): Promise<Array<[string, string]>> {
  let names: string[];
  try { names = await readdir(folder); } catch { return []; }
  const found: Array<[string, string]> = [];
  const seen = new Set(skip);
  for (const name of names.filter((n) => !n.startsWith(".")).sort((a, b) => a.localeCompare(b, "en"))) {
    const path = join(folder, name);
    if (!(await isDirectory(path)) || !(await hasGitEntry(path))) continue;
    const root = await resolveRepoRoot(path);
    if (root === null || seen.has(root)) continue;
    seen.add(root);
    found.push([name, root]);
    if (found.length >= limit) break;
  }
  return found;
}

/**
 * The Repo step's list for a working directory. Inside a repository: that repository (`current`) and
 * its sibling checkouts in the parent folder. Elsewhere: the checkouts directly inside the folder.
 */
export async function nearbyRepos(cwd: string, allowlist: readonly string[]): Promise<HomeDispatchLauncherReposResponse> {
  const root = await resolveRepoRoot(cwd);
  const folder = root === null ? cwd : dirname(root);
  // One past the cap, so a longer list is known to be truncated without walking the rest.
  const found = await checkoutsIn(folder, new Set(root === null ? [] : [root]), NEARBY_REPOS_MAX + 1);
  return {
    current: root === null ? null : repoEntry(repoNameOf(root) ?? root, root, allowlist),
    nearby: found.slice(0, NEARBY_REPOS_MAX).map(([name, path]) => repoEntry(name, path, allowlist)),
    truncated: found.length > NEARBY_REPOS_MAX,
  };
}

export const launcherReposHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HomeDispatchLauncherReposRequestSchema);
  if (!parsed.ok) return parsed.res;
  const home = requireHomeSession(deps, parsed.data.sessionId);
  if (!home.ok) return c.json({ error: home.refusal.reason }, home.refusal.status);
  return c.json(await nearbyRepos(parsed.data.cwd, getWorkflowPolicy().repoAllowlist));
};

/** The choices for a kind: `planRun`'s own facts, so what is offered is what a run accepts. */
export async function launcherChoices(deps: HomeDispatchDeps, kind: HomeDispatchLauncherChoicesResponse["kind"]): Promise<HomeDispatchLauncherChoicesResponse> {
  const facts = await liveRunFacts(deps);
  const applies = hasReviewableDiff(kind);
  const defaultId = kindAfterWork(kind, facts.configured, facts.builtinDefaults, facts.planStorage);
  const known = new Set(facts.workflows.map((workflow) => workflow.id));
  const afterWork = !applies ? [] : [
    ...(defaultId !== null && !known.has(defaultId) ? [{ value: defaultId, label: UNAVAILABLE_WORKFLOW_LABEL, default: true, needsLive: false }] : []),
    ...facts.workflows.map((workflow) => ({ value: workflow.id as string | null, label: workflow.name, default: workflow.id === defaultId, needsLive: facts.workflowNeedsLive(workflow.id) })),
    { value: null, label: "None", default: defaultId === null, needsLive: false },
  ].sort((a, b) => Number(b.default) - Number(a.default));
  const agents = (await runnableLauncherAgents(kind)).map((agent) => {
    const defaultModel = facts.defaultModel(agent.value, kind);
    return {
      value: agent.value,
      label: agent.label,
      defaultModel,
      defaultEfforts: [...effortPickerLevels(agent.value, defaultModel)] as string[],
      defaultEffort: facts.defaultEffort(agent.value, kind, defaultModel),
      models: facts.modelChoices(agent.value).map((model) => ({
        id: model.id,
        label: model.label,
        efforts: [...effortPickerLevels(agent.value, model.id)] as string[],
        defaultEffort: facts.defaultEffort(agent.value, kind, model.id),
      })),
    };
  });
  let workStreams: HomeDispatchLauncherChoicesResponse["workStreams"];
  if (featureEnabled(WORK_STREAMS_FLAG_ID)) {
    workStreams = deps.workStreams
      ? deps.workStreams.listAllOpenSummaries().map((stream) => ({
          id: stream.id,
          name: stream.name,
          color: stream.color,
          colorName: workStreamColorLabel(stream.color).toLowerCase(),
          active: stream.counts.active,
          needsYou: stream.needsYou,
        }))
      : listAllOpenWorkStreams().map((record) => ({
          id: record.id,
          name: record.name,
          color: record.color,
          colorName: workStreamColorLabel(record.color).toLowerCase(),
          active: 0,
          needsYou: 0,
        }));
  }
  return {
    kind,
    kindLabel: TASK_KIND_INFO[kind].label,
    afterWorkApplies: applies,
    afterWork,
    agents,
    liveEnabled: getWorkflowPolicy().liveEnabled,
    ...(workStreams !== undefined ? { workStreams } : {}),
  };
}

export const launcherChoicesHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HomeDispatchLauncherChoicesRequestSchema);
  if (!parsed.ok) return parsed.res;
  const home = requireHomeSession(deps, parsed.data.sessionId);
  if (!home.ok) return c.json({ error: home.refusal.reason }, home.refusal.status);
  const { kind } = parsed.data;
  // A kind a run does not start from here is refused with the sentence `POST /dispatch/run` gives it
  // (`kindRefusal` is the one owner), without running the rest of the run's validation.
  const ineligible = kindRefusal(kind, conductorIntegrationEnabled());
  if (ineligible) return c.json({ error: ineligible }, 400);
  return c.json(await launcherChoices(deps, kind));
};

/**
 * `POST /dispatch/launcher/trust`: trusts one repository (never touching Live delivery) or turns
 * Live delivery on (touching nothing else). Applied by the one change `mctl trust` uses, against the
 * policy as it stands. A folder the guard refuses is answered 409 with the guard's sentence.
 */
export const launcherTrustHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HomeDispatchLauncherTrustRequestSchema);
  if (!parsed.ok) return parsed.res;
  const home = requireHomeSession(deps, parsed.data.sessionId);
  if (!home.ok) return c.json({ error: home.refusal.reason }, home.refusal.status);
  const request = parsed.data;
  try {
    if (request.op === "enable-live") {
      const { policy, liveChanged, repoChanged } = changeRepositoryTrust({ op: "enable-live" });
      return c.json({ liveEnabled: policy.liveEnabled, repoTrusted: null, repoChanged, liveChanged } satisfies HomeDispatchLauncherTrustResponse);
    }
    const root = await resolveRepoRoot(request.repo);
    if (root === null) return c.json({ error: `${request.repo} is not in a git repository`, code: "not-a-repo" }, 400);
    const guarded = existingWriterBroadEntryRefusal(root);
    if (guarded) return c.json({ error: guarded, code: "guarded" }, 409);
    const { policy, liveChanged, repoChanged } = changeRepositoryTrust({ op: "grant", repo: root, enableLive: false });
    return c.json({ liveEnabled: policy.liveEnabled, repoTrusted: repoAllowlisted(root, root, policy.repoAllowlist), repoChanged, liveChanged } satisfies HomeDispatchLauncherTrustResponse);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error), code: "refused" }, 409);
  }
};
