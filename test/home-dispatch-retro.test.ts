// Headless mode: the daemon says when a task's retro is worth running, and starts one.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { InspectorSummary, Session } from "../src/shared/types.ts";
import { mkMuxHandle, mkSession } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-home-dispatch-retro-"));
const repos = realpathSync(tempDir("mission-home-dispatch-retro-repos-"));
process.env.MISSION_HOME = home;

const { closeDb, openDb, bindTaskWorkEpisode } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { buildInbox } = await import("../src/server/home-dispatch/inbox.ts");
const { runRetro } = await import("../src/server/retro.ts");
const { requiredSkillCommand } = await import("../src/server/skills/invoke.ts");
const { setSkillsConfig, getSkillsConfig } = await import("../src/server/skills/config.ts");
const { setAppConfig } = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { skillsDirFor } = await import("../src/server/skills/reconcile.ts");
const { CLAUDE_SKILLS, skillCommand } = await import("../src/shared/harness-capabilities.ts");
const { PULL_REQUEST_SKILL, RETRO_SKILL, missionSkillDirName } = await import("../src/shared/skills.ts");
const { retroOfferReasons, retroReasonWords } = await import("../src/shared/retro-offer-rule.ts");
const { retroOffer } = await import("../src/web/lib/retro-offer.ts");
const { HomeDispatchInboxItemSchema } = await import("../src/shared/home-dispatch.ts");
const { HEADLESS_RETRO_REFUSALS, headlessRetroRefusal, isRetroResponse } = await import("../src/shared/home-dispatch-retro.ts");
const { noteKeyFor } = await import("../src/server/registry.ts");
const { retroTaskSessionId } = await import("../src/shared/retro-task.ts");

type ReviewManager = import("../src/server/reviews.ts").ReviewManager;
type QueueManager = import("../src/server/queue.ts").QueueManager;
type SdkSupervisor = import("../src/server/sdk/supervisor.ts").SdkSupervisor;
type DiscoveredSession = import("../src/server/discovery/correlate.ts").DiscoveredSession;

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
  rmSync(repos, { recursive: true, force: true });
});
openDb();

const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "content-type": "application/json" };

beforeEach(() => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
  enableSkills(true);
  installRetroSkill();
});

function installRetroSkill(): void {
  const dir = skillsDirFor(CLAUDE_SKILLS);
  mkdirSync(dir, { recursive: true });
  for (const skillId of [RETRO_SKILL, PULL_REQUEST_SKILL]) {
    try {
      symlinkSync(join(process.cwd(), "skills", skillId), join(dir, missionSkillDirName(skillId)), "dir");
    } catch {
      // Already linked by an earlier case.
    }
  }
}

function enableSkills(enabled: boolean): void {
  setSkillsConfig({ enabled, skills: { [RETRO_SKILL]: enabled, [PULL_REQUEST_SKILL]: enabled } });
}

let serial = 0;

function gitRepo(name: string): string {
  const dir = join(repos, name);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["-C", dir, "init", "-q"]);
  return realpathSync(dir);
}

function fixture(over: { send?: () => Promise<never> } = {}) {
  serial += 1;
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const typed: string[] = [];
  const supervisor = {
    send: over.send ?? (async (_id: string, turn: { text: string }) => {
      typed.push(turn.text);
      return "started" as const;
    }),
  } as unknown as SdkSupervisor;
  const app = buildApp({ registry, reviews: {} as ReviewManager, tasks, queues: {} as QueueManager, sdkSessions: supervisor });
  return { registry, tasks, typed, app, serial };
}
type Fixture = ReturnType<typeof fixture>;

/** A live SDK worker, with a running task bound to it. */
function worker(f: Fixture, cwd: string) {
  const session = f.registry.registerSdkSession({
    id: `sdk:headless-retro:${f.serial}`,
    agent: "claude",
    name: "worker",
    cwd,
    agentSessionId: `agent:headless-retro:${f.serial}`,
  });
  const task = f.tasks.create({ repoRoot: cwd, title: `Work ${f.serial}`, intent: "do it", kind: "ship", agent: "claude", backlog: true });
  f.registry.upsertTask({ ...task, status: "running", sessionId: session.id, updatedAt: Date.now() });
  return { session, task };
}

/** A terminal session whose pane is gone: on the board, impossible to type into. */
function paneless(f: Fixture, repo: string) {
  const discovered = {
    syntheticId: `proc:ttys91${f.serial}:${f.serial}:0`,
    agent: "claude",
    name: "finished work",
    nameSource: "process",
    cwd: repo,
    gitBranch: "feature/done",
    gitRoot: repo,
    repoRoot: repo,
    pid: 9100 + f.serial,
    tty: `ttys91${f.serial}`,
    terminals: [],
    startedAt: Date.now(),
  } as unknown as DiscoveredSession;
  f.registry.applyDiscovery([discovered]);
  const session = f.registry.getSession(discovered.syntheticId);
  assert.ok(session);
  const task = f.tasks.create({ repoRoot: repo, title: `Gone ${f.serial}`, intent: "did it", kind: "ship", agent: "claude", backlog: true });
  f.registry.upsertTask({ ...task, status: "running", sessionId: session.id, updatedAt: Date.now() });
  return { session, task };
}

const post = (f: Fixture, taskId: string) =>
  f.app.request(`/dispatch/tasks/${taskId}/retro`, { method: "POST", headers });

interface Body {
  ok: boolean;
  taskId: string;
  outcome?: string;
  message: string;
  task?: { id: string; title: string };
  submitVerified?: boolean;
  pasted?: boolean;
  code?: string;
}

function inspector(over: Partial<InspectorSummary> = {}): InspectorSummary {
  return {
    prKey: "owner/repo#1",
    url: "https://github.example/owner/repo/pull/1",
    mode: "live",
    open: 0,
    postedOpen: 0,
    round: 1,
    lastReviewedAt: 1_700_000_000_000,
    failed: false,
    reviewedHeadSha: "a".repeat(40),
    observedHeadSha: "a".repeat(40),
    cleanReviewHeadSha: "a".repeat(40),
    ...over,
  };
}

// ---- the shared rule ------------------------------------------------------------------

test("the offer rule needs a reason, a clean pull request and a non-resident", () => {
  const worthy = mkSession({ inspector: inspector(), retro: { reasons: ["corrections", "findings"] } });
  assert.deepEqual(retroOfferReasons(worthy, null), ["corrections", "findings"]);
  assert.equal(retroOfferReasons(mkSession({ inspector: inspector() }), null), null, "no reason, no offer");
  assert.equal(retroOfferReasons(mkSession({ inspector: inspector({ open: 2 }), retro: { reasons: ["corrections"] } }), null), null, "findings still open");
  assert.equal(retroOfferReasons(mkSession({ retro: { reasons: ["corrections"] } }), null), null, "no Inspector review at all");
  assert.deepEqual(retroOfferReasons(mkSession({ retro: { reasons: ["corrections"] } }), { gate: "clean" }), ["corrections"], "a clean run gate is the other arm");
});

test("the dashboard's Run retro button and the shared rule agree for every combination", () => {
  const sessions: Session[] = [
    mkSession({ inspector: inspector(), retro: { reasons: ["corrections"] } }),
    mkSession({ inspector: inspector({ open: 1 }), retro: { reasons: ["findings"] } }),
    mkSession({ retro: { reasons: ["corrections"] } }),
    mkSession({ inspector: inspector() }),
  ];
  for (const session of sessions) {
    for (const run of [null, { gate: "clean" as const }, { gate: "findings" as const }]) {
      const offer = retroOffer(session, run as never);
      const rule = retroOfferReasons(session, run as never);
      assert.equal(offer !== null, rule !== null);
      assert.deepEqual(offer?.reasons ?? null, rule);
    }
  }
});

test("reasons read in plain words, and a reason this build does not know is dropped", () => {
  assert.deepEqual(retroReasonWords(["corrections", "findings"]), ["you steered it", "it resolved Inspector findings"]);
  assert.deepEqual(retroReasonWords(["mystery" as never]), []);
});

// ---- the inbox ------------------------------------------------------------------------

/** Puts the Inspector and retro facts on a live session the way the registry's summaries would. */
function patchSession(f: Fixture, id: string, over: Partial<Session>): void {
  const sessions = (f.registry as unknown as { sessions: Map<string, Session> }).sessions;
  sessions.set(id, { ...sessions.get(id)!, ...over });
}

function itemFor(f: Fixture, taskId: string) {
  const inbox = buildInbox(
    { registry: f.registry, workflows: undefined },
    { caller: { surface: "cli", repoRoot: null }, sessionId: null, allRepos: true },
  );
  return inbox.items.find((i) => i.taskId === taskId);
}

test("a task whose worker was steered and whose pull request is clean carries a retro offer with its reasons", () => {
  const f = fixture();
  const { session, task } = worker(f, "/repo/offered");
  patchSession(f, session.id, { inspector: inspector(), retro: { reasons: ["corrections", "findings"] } });
  const item = itemFor(f, task.id);
  assert.deepEqual(item?.retro, {
    reasons: ["corrections", "findings"],
    because: ["you steered it", "it resolved Inspector findings"],
  });
  HomeDispatchInboxItemSchema.parse(item);
});

test("a task that does not meet the rule has no offer field at all", () => {
  const f = fixture();
  const { session, task } = worker(f, "/repo/not-offered");
  assert.equal(itemFor(f, task.id)?.retro, undefined, "nothing steered it");
  patchSession(f, session.id, { retro: { reasons: ["corrections"] }, inspector: inspector({ open: 3 }) });
  const item = itemFor(f, task.id);
  assert.ok(item);
  assert.equal("retro" in item, false, "findings are still open");
});

test("an older mod's parse of an inbox item works unchanged", () => {
  const f = fixture();
  const { session, task } = worker(f, "/repo/older-mod");
  patchSession(f, session.id, { inspector: inspector(), retro: { reasons: ["corrections"] } });
  const item = itemFor(f, task.id);
  assert.ok(item?.retro);
  // The shape an older mod parses with: the same schema before the field existed.
  const older = HomeDispatchInboxItemSchema.omit({ retro: true }).parse(item);
  assert.equal(older.taskId, task.id);
  assert.equal("retro" in older, false);
});

// ---- the route ------------------------------------------------------------------------

test("a live worker is typed the retro and the route says it was sent", async () => {
  const f = fixture();
  const { task } = worker(f, "/repo/live");
  const res = await post(f, task.id);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Body;
  assert.equal(body.ok, true);
  assert.equal(body.outcome, "sent");
  assert.equal(body.submitVerified, true);
  assert.match(body.message, /Retro sent/);
  assert.equal(f.typed.length, 1);
  assert.ok(f.typed[0]!.startsWith("/retro\n"));
});

test("a worker that cannot receive text gets a retro task filed in the backlog, and the route says so", async () => {
  const f = fixture();
  const repo = gitRepo(`paneless-${f.serial}`);
  const { task } = paneless(f, repo);
  const res = await post(f, task.id);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Body;
  assert.equal(body.outcome, "filed");
  assert.match(body.message, /retro task was filed in the backlog/);
  assert.ok(body.task);
  const filed = f.tasks.get(body.task.id);
  assert.equal(filed?.status, "backlog");
  assert.equal(f.typed.length, 0);
});

const postNow = (f: Fixture, taskId: string, body: unknown = { startNow: true }) =>
  f.app.request(`/dispatch/tasks/${taskId}/retro`, { method: "POST", headers, body: JSON.stringify(body) });

test("startNow dispatches the retro task of a worker that cannot receive text at once, and answers started", async () => {
  const f = fixture();
  const repo = gitRepo(`start-now-${f.serial}`);
  const { task } = paneless(f, repo);
  const launched: Array<{ id: string; tools: readonly string[] | undefined; hold: boolean | undefined }> = [];
  f.tasks.dispatch = async (id, options) => {
    launched.push({ id, tools: options?.missionMcp?.tools, hold: options?.overridePauseHold });
    f.registry.upsertTask({ ...f.tasks.get(id)!, status: "dispatching", updatedAt: Date.now() });
    return { ok: true as const, task: f.tasks.get(id)! };
  };
  const res = await postNow(f, task.id);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Body;
  assert.equal(body.outcome, "started");
  assert.ok(body.task);
  assert.equal(f.tasks.get(body.task.id)?.status, "dispatching", "the retro is running, not filed in the backlog");
  assert.deepEqual(launched, [{ id: body.task.id, tools: ["report_retro_outcome"], hold: false }]);
  // The request carries the machine token, so it is an agent caller: it never lifts Pause all, whatever the forward drops.
  assert.equal(f.typed.length, 0);
});

test("startNow does not change a live worker's retro: it is typed in as always", async () => {
  const f = fixture();
  const { task } = worker(f, "/repo/start-now-live");
  const body = (await (await postNow(f, task.id)).json()) as Body;
  assert.equal(body.outcome, "sent");
  assert.equal(f.typed.length, 1);
});

test("a retro that cannot start now is refused and leaves nothing filed in the backlog", async () => {
  const f = fixture();
  const repo = gitRepo(`start-now-refused-${f.serial}`);
  const { session, task } = paneless(f, repo);
  f.tasks.dispatch = async () => ({ ok: false as const, error: "no free agent slot" });
  const res = await postNow(f, task.id);
  assert.equal(res.status, 409);
  const body = (await res.json()) as Body;
  assert.equal(body.ok, false);
  assert.match(body.message, /could not start now: no free agent slot/);
  assert.deepEqual(f.registry.listTasks().filter((candidate) => retroTaskSessionId(candidate) === session.id), [], "no retro task is left behind");
});

test("without startNow the same worker's retro is still filed in the backlog, and a bad body is refused", async () => {
  const f = fixture();
  const repo = gitRepo(`start-now-off-${f.serial}`);
  const { task } = paneless(f, repo);
  const body = (await (await postNow(f, task.id, { startNow: false })).json()) as Body;
  assert.equal(body.outcome, "filed");
  const bad = await postNow(f, task.id, { startNow: "yes" });
  assert.equal(bad.status, 400);
});

test("a merged pull request starts the follow-up retro task, and asking again reuses it", async () => {
  const f = fixture();
  const repo = gitRepo(`merged-${f.serial}`);
  const { session, task } = worker(f, repo);
  const now = Date.now();
  f.registry.upsertTask({ ...f.tasks.get(task.id)!, status: "done", outcome: "merged", outcomeUrl: "https://github.example/o/r/pull/9", completedAt: now, updatedAt: now });
  bindTaskWorkEpisode({
    taskId: task.id,
    episodeId: `episode-${f.serial}`,
    sessionId: session.id,
    agentSessionId: session.agentSessionId!,
    branch: "feature/merged",
    prUrl: "https://github.example/o/r/pull/9",
    prHeadSha: "c".repeat(40),
    mergedAt: now,
    boundAt: now - 1_000,
    updatedAt: now,
  });
  let launches = 0;
  f.tasks.dispatch = async (id) => {
    const current = f.tasks.get(id)!;
    if (current.status === "backlog") {
      launches += 1;
      f.registry.upsertTask({ ...current, status: "dispatching", updatedAt: Date.now() });
    }
    return { ok: true as const, task: f.tasks.get(id)! };
  };
  const first = (await (await post(f, task.id)).json()) as Body;
  assert.equal(first.outcome, "started");
  assert.match(first.message, /Retro started in a new task/);
  const again = (await (await post(f, task.id)).json()) as Body;
  assert.equal(again.outcome, "started");
  assert.equal(again.task?.id, first.task?.id);
  assert.equal(launches, 1, "no second follow-up was started");
  assert.equal(f.typed.length, 0);
});

test("a failed delivery says whether the text reached the worker's prompt box", async () => {
  const f = fixture({ send: () => Promise.reject(new Error("driver said no")) });
  const { task } = worker(f, "/repo/refused");
  const res = await post(f, task.id);
  assert.equal(res.status, 503);
  const body = (await res.json()) as Body;
  assert.equal(body.ok, false);
  assert.equal(body.pasted, false);
  assert.match(body.message, /driver said no/);
  assert.match(body.message, /Nothing reached the worker's prompt box, so it is safe to run the retro again/);
});

test("the delivery sentence differs for text in the prompt box and for an unknown state", () => {
  const typed = headlessRetroRefusal("t", { status: 503, error: "submit refused", pasted: true });
  assert.equal(typed.pasted, true);
  assert.match(typed.message, /reached the worker's prompt box but was not submitted/);
  assert.match(typed.message, /Do not run the retro again/);
  const unknown = headlessRetroRefusal("t", { status: 503, error: "lost" });
  assert.equal("pasted" in unknown, false);
  assert.match(unknown.message, /not known whether/);
  const plain = headlessRetroRefusal("t", { status: 409, error: "The source task is still running." });
  assert.equal(plain.message, "The source task is still running.", "a refusal that wrote nothing says nothing about the prompt box");
});

test("with the retro skill off the route says to run `mctl setup`", async () => {
  enableSkills(false);
  const f = fixture();
  const { task } = worker(f, "/repo/skill-off");
  const res = await post(f, task.id);
  assert.equal(res.status, 409);
  const body = (await res.json()) as Body;
  assert.equal(body.code, "skill-off");
  assert.equal(body.message, HEADLESS_RETRO_REFUSALS["skill-off"]);
  assert.match(body.message, /mctl setup/);
  assert.equal(f.typed.length, 0);
});

test("a skill refused for a live worker that predates it is coded, and worded for the headless caller", async () => {
  // The reload watermark: the skill is on, but this terminal conversation started before it was
  // and never acknowledged the reload. The route's real config has no generation, so inject the gate.
  const f = fixture();
  const { session } = worker(f, "/repo/predates");
  const terminal = { ...session, runtime: "terminal" as const, terminals: [mkMuxHandle()], startedAt: 1 };
  const predates = (live: typeof session) =>
    requiredSkillCommand(live, RETRO_SKILL, {
      config: () => ({ enabled: true, skills: { [RETRO_SKILL]: true }, defaultSkillEnabled: false, generation: 5, generationAt: Date.now() + 10_000 }),
      catalog: () => ({ readable: true, skills: [{ id: RETRO_SKILL, name: "retro", description: "", category: "shipping", enforcement: "triggered" as const }], present: new Set([RETRO_SKILL]), problems: [] }),
      acks: () => new Map([[noteKeyFor(live), 0]]),
      installProblem: () => null,
      command: skillCommand,
    });
  const refusal = predates(terminal);
  assert.equal(refusal.ok, false);
  const result = await runRetro(terminal, {
    tasks: f.tasks,
    promptBlocker: () => null,
    requireSkill: () => predates(terminal),
  });
  assert.equal(result.kind, "refused");
  assert.equal(result.kind === "refused" ? result.code : null, "worker-predates-skill");
  const worded = headlessRetroRefusal("t", { status: 409, error: "x", code: "worker-predates-skill" });
  assert.match(worded.message, /started before the retro skill was on/);
  assert.match(worded.message, /Once the worker has ended, run the retro again and it will be filed as a task/);
});

test("the headless route words a terminal worker that started before the skill was turned on, while an SDK worker delivers", async () => {
  const f = fixture();
  const { session, task } = worker(f, "/repo/predates-route");
  // The skills generation moved after this terminal worker began (what turning a skill on does to
  // the disk), and the worker never acknowledged the reload.
  const config = getSkillsConfig();
  setAppConfig(APP_CONFIG_ENTRIES.skills, { ...config, generation: config.generation + 1, generationAt: Date.now() });
  patchSession(f, session.id, { runtime: "terminal", terminals: [mkMuxHandle()], startedAt: 1 });
  const res = await post(f, task.id);
  const body = (await res.json()) as Body;
  assert.equal(res.status, 409, body.message);
  assert.equal(body.code, "worker-predates-skill", body.message);
  assert.match(body.message, /started before the retro skill was on/);
  assert.match(body.message, /Once the worker has ended, run the retro again and it will be filed as a task/);
  assert.equal(f.typed.length, 0);

  // An embedded Claude SDK worker watches its skills folders live and does not wait on `/reload-skills`.
  patchSession(f, session.id, { runtime: "sdk", terminals: [], startedAt: 1 });
  const sdkRes = await post(f, task.id);
  assert.equal(sdkRes.status, 200);
  assert.equal(f.typed.length, 1);
});

test("a missing skill link keeps its own diagnostic and is not called an old worker", async () => {
  const f = fixture();
  const { task } = worker(f, "/repo/missing-link");
  const link = join(skillsDirFor(CLAUDE_SKILLS), missionSkillDirName(RETRO_SKILL));
  rmSync(link, { force: true });
  const res = await post(f, task.id);
  const body = (await res.json()) as Body;
  assert.equal(res.status, 409);
  assert.equal(body.code, undefined);
  assert.doesNotMatch(body.message, /started before the retro skill was on/);
  const session = mkSession({ id: "live-install" });
  const refused = requiredSkillCommand(session, RETRO_SKILL, {
    config: () => ({ enabled: true, skills: { [RETRO_SKILL]: true }, defaultSkillEnabled: false, generation: 0, generationAt: 0 }),
    catalog: () => ({ readable: true, skills: [{ id: RETRO_SKILL, name: "retro", description: "", category: "shipping", enforcement: "triggered" as const }], present: new Set([RETRO_SKILL]), problems: [] }),
    acks: () => new Map<string, number>(),
    installProblem: () => null,
    sessionInstallProblem: () => "the link is missing",
    command: skillCommand,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.ok ? null : refused.reason, undefined);
  assert.equal(refused.ok ? null : refused.message, "the link is missing");
});

test("a post-merge retro refused for the pull-request skill names that skill", () => {
  const result = headlessRetroRefusal("t", { status: 409, error: "x", code: "skill-off", skillId: PULL_REQUEST_SKILL });
  assert.match(result.message, new RegExp(`The ${PULL_REQUEST_SKILL} skill is off`));
  assert.doesNotMatch(result.message, /retro skill is off/);
  assert.equal(result.skillId, PULL_REQUEST_SKILL);
  assert.match(headlessRetroRefusal("t", { status: 409, error: "x", code: "skill-off", skillId: RETRO_SKILL }).message, /mctl setup/);
});

test("an answer the dashboard route should not give is refused, not formatted", () => {
  assert.equal(isRetroResponse({ kind: "started" }), false);
  assert.equal(isRetroResponse({ kind: "queued", task: { id: "a", title: "b" } }), false);
  assert.equal(isRetroResponse({ kind: "delivered", sessionId: "s", submitVerified: true }), true);
  assert.equal(isRetroResponse({ kind: "started", task: { id: "a", title: "b" } }), true);
});

test("a resident that would otherwise qualify is never offered a memory retro", () => {
  const resident = mkSession({
    task: { id: "r1", title: "Resident", kind: "resident" } as never,
    inspector: inspector(),
    retro: { reasons: ["corrections"] },
  });
  assert.equal(retroOfferReasons(resident, null), null);
  assert.equal(retroOfferReasons(resident, { gate: "clean" }), null);
  assert.equal(retroOffer(resident, null), null);
  assert.equal(retroOffer(resident, { gate: "clean" } as never), null);
});

test("a task with no worker session is refused, and an unknown task is a 404", async () => {
  const f = fixture();
  const task = f.tasks.create({ repoRoot: "/repo/none", title: "Queued", intent: "later", kind: "ship", agent: "claude", backlog: true });
  const noWorker = await post(f, task.id);
  assert.equal(noWorker.status, 409);
  assert.equal(((await noWorker.json()) as Body).ok, false);
  assert.equal((await post(f, "no-such-task")).status, 404);
});

test("with headless mode off the route refuses", async () => {
  const f = fixture();
  const { task } = worker(f, "/repo/flag-off");
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: false }).ok, true);
  const res = await post(f, task.id);
  assert.equal(res.status, 404);
  assert.equal(((await res.json()) as { feature?: string }).feature, "headless-mode");
  const inbox = await f.app.request("/dispatch/inbox?repo=*", { headers: { ...headers, "x-harness-surface": "cli" } });
  assert.equal(inbox.status, 404, "the inbox, and so its offers, is off with the flag");
  assert.equal(f.typed.length, 0);
});

// ---- withdrawn once started -----------------------------------------------------------

test("once a retro has started the task is no longer offered one, including after a restart", async () => {
  const f = fixture();
  const { session, task } = worker(f, "/repo/withdrawn");
  f.registry.recordRetroCorrections(session.id);
  assert.deepEqual(f.registry.getSession(session.id)?.retro?.reasons, ["corrections"]);
  patchSession(f, session.id, { inspector: inspector() });
  assert.ok(itemFor(f, task.id)?.retro, "offered before the retro starts");

  const res = await post(f, task.id);
  assert.equal(((await res.json()) as Body).outcome, "sent");
  assert.equal(f.registry.getSession(session.id)?.retro, undefined, "the session projection withdraws it for the dashboard too");
  assert.equal(itemFor(f, task.id)?.retro, undefined);

  // A daemon restart: a new registry reads the same database and meets the same session again.
  const restarted = new Registry();
  restarted.registerSdkSession({
    id: session.id,
    agent: "claude",
    name: "worker",
    cwd: "/repo/withdrawn",
    agentSessionId: session.agentSessionId!,
  });
  restarted.recordRetroCorrections(session.id);
  assert.equal(restarted.getSession(session.id)?.retro, undefined, "still withdrawn after a restart");
});

test("a refused retro does not withdraw the offer", async () => {
  enableSkills(false);
  const f = fixture();
  const { session, task } = worker(f, "/repo/still-offered");
  f.registry.recordRetroCorrections(session.id);
  assert.equal((await post(f, task.id)).status, 409);
  assert.deepEqual(f.registry.getSession(session.id)?.retro?.reasons, ["corrections"]);
});

test("the daemon's own retro route also withdraws the offer, so the dashboard behaves the same", async () => {
  const f = fixture();
  const { session } = worker(f, "/repo/dashboard");
  f.registry.recordRetroCorrections(session.id);
  const res = await f.app.request(`/api/sessions/${session.id}/retro`, { method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json" } });
  assert.equal(res.status, 200);
  assert.equal(f.registry.getSession(session.id)?.retro, undefined);
});

