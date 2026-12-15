import { daemonBaseUrl } from "../mod/daemon-link.ts";
import { ResidentRosterAnswerSchema } from "../shared/home-dispatch-resident-profiles.ts";
import { HomeDispatchForemanSchema, HomeDispatchInboxSchema, type HomeDispatchForeman, type HomeDispatchInbox, type HomeDispatchInboxItem } from "../shared/home-dispatch.ts";
import { workflowStageProgress } from "../shared/workflow-stage-status.ts";
import type { WorkflowRunDetail } from "../shared/workflow.ts";
import { buildHerdrTree, treeResidents, type ResidentRosterLike } from "../shared/herdr-tree-build.ts";
import { HERDR_TREE_WAIT_MS, type HerdrRequestText, type HerdrTree } from "../shared/herdr-tree.ts";
import { readDaemon } from "./daemon-read.ts";
import type { CliIo } from "./commands/types.ts";

/**
 * What the Herdr app's panels can still show from a Mission Control that predates `/dispatch/herdr`.
 *
 * The installed app and its daemon update on their own schedule, and the panels run this `mctl`, so
 * a daemon without the Herdr routes must not leave them blank. Everything here is composed from
 * routes every headless daemon has: `GET /dispatch/inbox` for the tree and a request's text, and
 * `GET /api/foreman/status` for Foreman. What an older daemon cannot do is stated, not faked:
 * its requests are shown as answered in the dashboard, and a session cannot be opened.
 */

const READ_TIMEOUT_MS = 10_000;
/** How often a waiting tree read looks at the inbox again. */
const POLL_MS = 2_000;

export const LEGACY_NEEDS_NEWER_DAEMON = "this Mission Control is older than the Herdr app panels; update Mission Control to use this from the Herdr app";

type Reading<T> = { ok: true; value: T } | { ok: false; problem: string };

/** The global inbox, as every headless daemon serves it to the CLI. */
export async function readInbox(io: Pick<CliIo, "env" | "fetch">): Promise<Reading<HomeDispatchInbox>> {
  const read = await readDaemon(io, `/dispatch/inbox?repo=${encodeURIComponent("*")}`, READ_TIMEOUT_MS);
  if (!read.ok) return { ok: false, problem: read.problem };
  const parsed = HomeDispatchInboxSchema.safeParse(read.body);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, problem: "the daemon's answer is not one this mctl reads (run `mctl doctor`)" };
}

/** Foreman's presence from `/api/foreman/status`, for a daemon whose inbox does not carry it. */
export async function readForeman(io: Pick<CliIo, "env" | "fetch">): Promise<HomeDispatchForeman | null> {
  const read = await readDaemon(io, "/api/foreman/status", READ_TIMEOUT_MS);
  if (!read.ok) return null;
  const parsed = HomeDispatchForemanSchema.safeParse(read.body);
  return parsed.success ? parsed.data : null;
}

/** The resident workers for the tree, and whether this daemon can launch one. */
export interface LegacyResidents {
  residents: HerdrTree["residents"];
  canStart: boolean;
}

/**
 * The resident roster. A daemon with `mctl resident ls` serves it at `/dispatch/residents/profiles`
 * with each profile's live status and next wake, and takes `mctl resident start`, so that is read
 * first. A daemon older than that lists only the profiles at `/api/residents/profiles`: none is read
 * as running and none can be launched from the panel.
 */
export async function readResidents(io: Pick<CliIo, "env" | "fetch">): Promise<LegacyResidents> {
  const roster = await readDaemon(io, "/dispatch/residents/profiles", READ_TIMEOUT_MS);
  const parsed = roster.ok ? ResidentRosterAnswerSchema.safeParse(roster.body) : null;
  if (parsed?.success) return { residents: treeResidents(parsed.data.profiles), canStart: true };

  const read = await readDaemon(io, "/api/residents/profiles", READ_TIMEOUT_MS);
  if (!read.ok || !Array.isArray(read.body)) return { residents: [], canStart: false };
  const profiles = read.body.flatMap((entry): ResidentRosterLike[] => {
    const profile = entry as { id?: unknown; name?: unknown; archivedAt?: unknown; settings?: { execution?: { agent?: unknown; model?: unknown } } } | null;
    if (!profile || typeof profile.id !== "string" || typeof profile.name !== "string" || typeof profile.settings?.execution?.agent !== "string") return [];
    if (typeof profile.archivedAt === "number") return [];
    const model = profile.settings.execution.model;
    return [{ id: profile.id, name: profile.name, agent: profile.settings.execution.agent, model: typeof model === "string" ? model : null, status: "not-running", nextWakeAt: null }];
  });
  return { residents: treeResidents(profiles.sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1))), canStart: false };
}

type PullRequestState = "open" | "merged" | "closed";
type RunStages = Pick<NonNullable<HomeDispatchInboxItem["run"]>, "stages" | "stageIndex">;

/** Tasks whose run is looked up for its stages: a handful of rows, so a tree read stays a few calls. */
const MAX_RUN_LOOKUPS = 10;
const RUN_STATES = new Set(["running", "waiting", "blocked", "failed"]);

/**
 * The stages of each task's after-work run, for a daemon whose inbox leaves them out. The inbox sends
 * `stages` only for a run that is still open, so a finished run's ladder is read the way the dashboard
 * reads it: the task's session, that session's newest run, and the run's detail, folded by the same
 * `workflowStageProgress` the daemon's own inbox uses. A task that cannot be followed through those
 * three reads has no stages and no error.
 */
export async function readRunStages(io: Pick<CliIo, "env" | "fetch">, inbox: HomeDispatchInbox): Promise<Map<string, RunStages>> {
  const found = new Map<string, RunStages>();
  const wanted = inbox.items.filter((item) => item.run && !item.run.stages && RUN_STATES.has(item.state)).slice(0, MAX_RUN_LOOKUPS);
  if (wanted.length === 0) return found;
  const listed = await readDaemon(io, "/dispatch/sessions?all=1", READ_TIMEOUT_MS);
  const rows = listed.ok ? (listed.body as { sessions?: Array<{ sessionId?: unknown; taskId?: unknown }> } | null)?.sessions : undefined;
  if (!Array.isArray(rows)) return found;
  const sessionOf = new Map<string, string>();
  for (const row of rows) if (typeof row.taskId === "string" && typeof row.sessionId === "string") sessionOf.set(row.taskId, row.sessionId);

  for (const item of wanted) {
    const sessionId = sessionOf.get(item.taskId);
    if (!sessionId) continue;
    const page = await readDaemon(io, `/api/workflow-runs?session=${encodeURIComponent(sessionId)}&limit=1`, READ_TIMEOUT_MS);
    const runId = page.ok ? (page.body as { items?: Array<{ id?: unknown }> } | null)?.items?.[0]?.id : undefined;
    if (typeof runId !== "string") continue;
    const detail = await readDaemon(io, `/api/workflow-runs/${encodeURIComponent(runId)}`, READ_TIMEOUT_MS);
    if (!detail.ok || !detail.body) continue;
    try {
      const progress = workflowStageProgress(detail.body as WorkflowRunDetail);
      if (progress) found.set(item.taskId, { stages: progress.stages, stageIndex: progress.current });
    } catch {
      // A run this mctl cannot fold is shown without a pipeline.
    }
  }
  return found;
}

/** The inbox with each found run's stages put on its item, as an up-to-date daemon would send them. */
export function withRunStages(inbox: HomeDispatchInbox, stages: ReadonlyMap<string, RunStages>): HomeDispatchInbox {
  if (stages.size === 0) return inbox;
  return { ...inbox, items: inbox.items.map((item) => (item.run && stages.has(item.taskId) ? { ...item, run: { ...item.run, ...stages.get(item.taskId) } } : item)) };
}

/**
 * The state of each pull request a live session is watching, by its URL, from `GET /api/sessions`.
 * An older inbox names a task's pull request and its checks but not whether it is open, merged or
 * closed; the session that watches it does. A pull request no live session watches stays unknown.
 */
export async function readPullRequestStates(io: Pick<CliIo, "env" | "fetch">): Promise<Map<string, PullRequestState>> {
  const found = new Map<string, PullRequestState>();
  const listed = await readDaemon(io, "/api/sessions", READ_TIMEOUT_MS);
  const rows = listed.ok ? listed.body : null;
  if (!Array.isArray(rows)) return found;
  for (const row of rows as Array<{ prUrl?: unknown; prState?: unknown }>) {
    if (typeof row.prUrl === "string" && (row.prState === "open" || row.prState === "merged" || row.prState === "closed")) found.set(row.prUrl, row.prState);
  }
  return found;
}

/** The inbox with each single pull request's state put on its item as `prs`, as an up-to-date daemon sends it. */
export function withPullRequestStates(inbox: HomeDispatchInbox, states: ReadonlyMap<string, PullRequestState>): HomeDispatchInbox {
  return {
    ...inbox,
    items: inbox.items.map((item) => {
      if (!item.pr || item.prs) return item;
      // The daemon reports checks only while the pull request is open, so checks alone say "open".
      const state = states.get(item.pr.url) ?? (item.pr.checks ? "open" : undefined);
      if (!state) return item;
      return { ...item, prs: [{ number: item.pr.number, url: item.pr.url, repoName: item.repoName ?? "", state, checks: item.pr.checks }] };
    }),
  };
}

/** A small stable counter from the tree's content, so two separate `mctl` runs agree on "unchanged". */
function seqOf(tree: Omit<HerdrTree, "seq">): number {
  const text = JSON.stringify(tree);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash;
}

/**
 * The inbox regrouped as the panels' tree. A request is always `dashboard`: this daemon has no
 * board route to settle one inline, and `mctl` is refused plans and reviews, so the row points at
 * the dashboard instead of offering buttons that would fail. Sessions are empty for the same reason.
 */
export function legacyTree(inbox: HomeDispatchInbox, dashboardUrl: string, { residents, canStart }: LegacyResidents = { residents: [], canStart: false }): HerdrTree {
  const items = inbox.items.map((item) => (item.pending ? { ...item, pending: { ...item.pending, dashboardOnly: true } } : item));
  const tree = buildHerdrTree({ ...inbox, items }, [], { show: () => null, waitingSince: () => null }, { seq: 0, dashboardUrl, residents, canStartResidents: canStart });
  const { seq: _seq, ...rest } = tree;
  return { ...rest, seq: seqOf(rest) };
}

/** The tree now, or when `since` is given, once it differs from that counter or the wait runs out. */
export async function readLegacyTree(io: Pick<CliIo, "env" | "fetch">, since: number | null): Promise<Reading<HerdrTree>> {
  const dashboardUrl = `${daemonBaseUrl(io.env)}/`;
  const deadline = Date.now() + HERDR_TREE_WAIT_MS;
  // Stages change slowly and cost three reads a task, so they are read once per call, not per poll.
  let stages: Map<string, RunStages> | null = null;
  for (;;) {
    const inbox = await readInbox(io);
    if (!inbox.ok) return inbox;
    stages ??= await readRunStages(io, inbox.value);
    const withStages = withRunStages(inbox.value, stages);
    const tree = legacyTree(withPullRequestStates(withStages, await readPullRequestStates(io)), dashboardUrl, await readResidents(io));
    if (since === null || tree.seq !== since || Date.now() + POLL_MS >= deadline) return { ok: true, value: tree };
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** A request's text, from the inbox's pending request on its task. */
export async function readLegacyRequest(io: Pick<CliIo, "env" | "fetch">, reviewId: string): Promise<Reading<HerdrRequestText | null>> {
  const inbox = await readInbox(io);
  if (!inbox.ok) return inbox;
  const item = inbox.value.items.find((candidate) => candidate.pending?.reviewId === reviewId);
  const pending = item?.pending;
  if (!item || !pending) return { ok: true, value: null };
  const options = (pending.options ?? []).map((option) => `- ${option}`);
  const text = [pending.question, pending.summary, options.length > 0 ? `Options:\n${options.join("\n")}` : null]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
  return { ok: true, value: { title: item.title, text: text || "Open the dashboard to read this request." } };
}
