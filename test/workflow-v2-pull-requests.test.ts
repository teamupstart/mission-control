import assert from "node:assert/strict";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { Hono } from "hono";
import type { V1WorkflowRouteDeps } from "../src/server/workflows/routes.ts";
import type { WorkflowRunPage } from "../src/shared/workflow.ts";
import { noteKeyOf } from "../src/server/foreman/queue-apply.ts";
import { createV2Fixture } from "./helpers/workflow-v2.ts";
import { routed } from "./helpers/workflow-v2-router.ts";
import { OPEN_PR, attached, git, secondRepo, stepsV2, type StepFixture } from "./helpers/workflow-v2-steps.ts";
import { tempDir } from "./temp-root.mjs";

// How V2 finds the pull request of its work, what it does when GitHub can't say, how a run ends,
// and what a session reads before it writes one (phase 5, section 5, steps 6 to 9).

const home = tempDir("mission-workflow-v2-pull-requests-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
const { MERGED_NOTE } = await import("../src/server/workflows-v2/decide.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { registerV1WorkflowRoutes } = await import("../src/server/workflows/routes.ts");
const { encodeWorkflowRunCursor } = await import("../src/server/workflows/store.ts");
const { completedWorkflowPrFor } = await import("../src/server/foreman/worker.ts");
const { checkoutsOf, repoRootOfSlot, slotOfRepoRoot } = await import("../src/server/workflows-v2/checkouts.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const commit = (root: string) => { git(root, "add", "-A"); git(root, "commit", "-qm", "work"); };
const ended = (f: StepFixture) => [f.run().state, f.run().result];

async function passed(f: StepFixture): Promise<void> {
  await f.submit("Done.");
  f.judges.pass(...f.judges.open);
  await f.pass(11 * SECOND);
}

/** The step was sent and its turn is over, with GitHub as `github` left it. */
async function asked(github: (f: StepFixture) => void, options: Parameters<typeof stepsV2>[1] = {}): Promise<StepFixture> {
  const f = await stepsV2([["Ann"], [OPEN_PR]], options);
  await passed(f);
  github(f);
  await f.turn();
  return f;
}

test("which pull requests count: open, merged during the run, or with exactly this work", async () => {
  const counts = async (put: (f: StepFixture) => void, expected: boolean, why: string) => {
    const f = await asked(put);
    assert.equal(f.run().state, expected ? "finished" : "step", why);
  };
  await counts((f) => f.github.put(f.repo), true, "an open one");
  await counts((f) => f.github.put(f.repo, { state: "merged", mergedAt: Date.now() + 1, headSha: "0".repeat(40) }), true, "merged after the run started");
  await counts((f) => { commit(f.repo); f.github.put(f.repo, { state: "merged", mergedAt: 1 }); }, true, "merged with the checkout's own head");
  await counts((f) => f.github.put(f.repo, { state: "merged", mergedAt: 1, headSha: "0".repeat(40) }), false, "an old one on a branch used again");
  await counts((f) => f.github.put(f.repo, { state: "closed" }), false, "a closed one");
});

test("the branch the checkout is on now is the one that counts", async () => {
  const f = await asked((made) => {
    made.github.put(made.repo, { state: "open", number: 3 });
    git(made.repo, "branch", "-m", "renamed");
  });
  assert.equal(f.run().state, "step", "the old name's pull request isn't this branch's");
  await f.turn(() => { f.github.put(f.repo, { state: "open", number: 4 }); });
  assert.deepEqual([...ended(f), f.run().prs[0]?.number], ["finished", "passed", 4]);
});

test("GitHub down: tried again with growing waits, then the run finishes with a note and no card", async () => {
  const f = await asked((made) => { made.github.down = true; });
  const waiting = f.v2.run.details(f.run().id)!.waiting!;
  assert.equal(waiting.for, "github");
  assert.ok(waiting.until! > Date.now());
  const askedOnce = f.github.asked;
  await f.pass(5 * SECOND);
  assert.equal(f.github.asked, askedOnce, "it waits for its time");
  await f.pass(2 * HOUR);
  for (let count = 0; count < 12 && f.run().state === "step"; count += 1) await f.pass(16 * MINUTE);
  assert.deepEqual(ended(f), ["finished", "passed_with_notes"]);
  assert.ok(f.run().notes.includes("Open: Pull request not confirmed, because GitHub couldn't be reached."), f.run().notes.join("\n"));
  assert.equal(f.card(), null);

  const back = await asked((made) => { made.github.down = true; });
  back.github.down = false;
  back.github.put(back.repo);
  await back.pass(2 * MINUTE);
  assert.deepEqual(ended(back), ["finished", "passed"]);
});

test("GitHub's limit used up: V2 waits for the time it gives, and that costs no try", async () => {
  const f = await asked((made) => { made.github.pausedUntil = Date.now() + 3 * HOUR; });
  const until = f.github.pausedUntil!;
  assert.deepEqual([f.v2.run.details(f.run().id)!.waiting?.for, f.v2.run.details(f.run().id)!.waiting?.until], ["github", until]);
  const before = f.github.asked;
  await f.pass(HOUR);
  await f.pass(HOUR);
  assert.equal(f.github.asked, before);
  f.github.pausedUntil = null;
  f.github.put(f.repo);
  await f.pass(HOUR + MINUTE);
  assert.deepEqual(ended(f), ["finished", "passed"]);
});

test("no GitHub repository, or nothing to publish: the step is skipped at once", async () => {
  const local = await stepsV2([["Ann"], [OPEN_PR]]);
  local.github.elsewhere.add(local.repo);
  await passed(local);
  assert.deepEqual([...ended(local), local.typed.length, local.github.asked], ["finished", "passed_with_notes", 0, 0]);
  assert.ok(local.run().notes.includes("Open: app has no GitHub repository, so it has no pull request."));

  const same = await stepsV2([["Ann"], [OPEN_PR]]);
  git(same.repo, "checkout", "-q", "--", ".");
  await passed(same);
  assert.deepEqual([...ended(same), same.typed.length], ["finished", "passed_with_notes", 0]);
  assert.ok(same.run().notes.includes("Open: There was nothing to publish."));
  assert.equal(same.card(), null);
});

test("two repositories: the run waits for both, and the card names the one that is missing", async () => {
  const lib = secondRepo();
  const f = await stepsV2([["Ann"], [OPEN_PR]], { task: { extraRepos: [attached(lib)] } });
  await passed(f);
  f.github.put(f.repo);
  for (let count = 0; count < 4; count += 1) { await f.turn(); await f.pass(3 * MINUTE); }
  assert.deepEqual([f.run().state, f.run().cardKind], ["finished", "no_pull_request"]);
  assert.ok(f.run().notes.includes("Open: No pull request appeared for lib."));
  assert.match(f.card()!.body ?? "", /\*\*There already\*\*\n\n- \[repo-01, #7\]\(https:\/\/github\.com\/acme\/app\/pull\/7\) is open/);
  await f.choose("close");
  assert.deepEqual([f.run().state, f.run().cardKind], ["finished", null]);
});

test("a repository without GitHub doesn't hold up one that has it", async () => {
  const lib = secondRepo();
  const f = await stepsV2([["Ann"], [OPEN_PR]], { task: { extraRepos: [attached(lib)] } });
  f.github.elsewhere.add(lib);
  await passed(f);
  assert.ok(!f.typed[0]!.includes(lib), "the session isn't asked for one that can't exist");
  f.github.put(f.repo);
  await f.turn();
  assert.equal(f.run().state, "finished");
  assert.deepEqual(f.run().notes.filter((note) => note.includes("no GitHub")), ["Open: lib has no GitHub repository, so it has no pull request."]);
});

test("a repository that can't be read isn't one with nothing to publish", async (t) => {
  t.mock.method(console, "error", () => {});
  const away = async (): Promise<StepFixture> => {
    const f = await stepsV2([["Ann"], [OPEN_PR]]);
    await f.submit("Done.");
    renameSync(f.repo, `${f.repo}-away`);
    f.judges.pass("Ann");
    await f.pass(11 * SECOND);
    assert.deepEqual([f.run().state, f.typed.length], ["step", 1], "the session is asked anyway");
    return f;
  };
  const back = await away();
  renameSync(`${back.repo}-away`, back.repo);
  back.github.put(back.repo);
  await back.turn();
  assert.deepEqual([back.run().state, back.run().prs.length], ["finished", 1]);

  const gone = await away();
  await gone.turn();
  for (let count = 0; count < 20 && gone.run().state === "step"; count += 1) await gone.pass(20 * MINUTE);
  assert.deepEqual(ended(gone), ["finished", "passed_with_notes"]);
  assert.ok(gone.run().notes.includes("Open: Pull request not confirmed, because the repository couldn't be read."), gone.run().notes.join("\n"));
});

/** What Mission Control's own poller found for the bound session. */
const polled = (f: StepFixture, prState: "open" | "merged") =>
  Object.assign(f.registry.getSession(f.session().id)!, { prUrl: "https://github.com/acme/app/pull/7", prState });

test("a merge before the judges passed the work ends the run as Not reviewed, and an older merge doesn't", async () => {
  const f = await stepsV2([["Ann"], [OPEN_PR]]);
  polled(f, "open");
  await f.submit("Done.");
  await f.pass(6 * SECOND);
  polled(f, "merged");
  await f.pass(6 * SECOND);
  assert.deepEqual(ended(f), ["finished", "not_reviewed"]);
  assert.ok(f.run().notes.includes(MERGED_NOTE));

  // Review again starts a new run of the merged work, and the old pull request says nothing about it.
  const again = f.v2.run.startRound(f.store.bindings.get(f.run().bindingId)!, "operator", "Look at it again.");
  assert.equal(again.state, "judging");
  await f.settled();
  f.judges.pass("Ann");
  await f.pass(11 * SECOND);
  assert.equal(f.run().state, "step");

  const earlier = await stepsV2([["Ann"], [OPEN_PR]]);
  polled(earlier, "merged");
  await earlier.submit("Done.");
  await earlier.pass(6 * SECOND);
  assert.deepEqual([earlier.run().state, earlier.run().prs], ["judging", []]);
});

test("a finished run leaves later work alone, for Foreman too, and notes what the judges never saw", async () => {
  const f = await stepsV2([["Ann"], [OPEN_PR]], { task: true });
  await passed(f);
  commit(f.repo);
  writeFileSync(join(f.repo, "app.txt"), "three\n");
  commit(f.repo);
  writeFileSync(join(f.repo, "left.txt"), "not committed\n");
  f.github.put(f.repo);
  await f.turn();
  assert.deepEqual(ended(f), ["finished", "passed"]);
  assert.deepEqual(f.run().notes, ["app: 2 commits came after the last review and weren't judged.", "app: some files aren't committed."]);

  for (let count = 0; count < 3; count += 1) { await f.turn(); await f.pass(30 * MINUTE); }
  assert.deepEqual([f.store.allRuns().length, f.typed.length, f.card()], [1, 1, null], "no reminder, no new run, no card");

  const session = { ...f.session(), prUrl: "https://github.com/acme/app/pull/7", prState: "open" as const };
  // Foreman asks the daemon for the session's runs, and gets this one next to V1's.
  const { router, v1 } = await routed(f);
  const app = new Hono();
  registerV1WorkflowRoutes(app, {
    workflowManager: () => v1, workflowRouter: () => router, requireFeature: () => async (_c, next) => { await next(); },
    isOperatorDashboardRequest: () => true,
  } as Partial<V1WorkflowRouteDeps> as V1WorkflowRouteDeps);
  const listed = async (query: string) =>
    (await (await app.request(`/api/workflow-runs?${query}`)).json() as WorkflowRunPage).items;
  const runs = () => listed(`session=${encodeURIComponent(noteKeyOf(f.session()))}&limit=200`);
  assert.deepEqual((await runs()).map((run) => [run.id, run.engine]), [[f.run().id, "v2"]]);
  assert.deepEqual(await listed(`session=${encodeURIComponent(noteKeyOf(f.session()))}&status=running`), []);
  assert.deepEqual(await listed("session=somebody-else"), []);
  assert.equal(await completedWorkflowPrFor({ workflowRuns: runs } as never, session as never), true);
  const missing = { ...session, task: { ...session.task!, repoPrs: [{ repoRoot: "/lib", primary: false, prUrl: null, prState: null, mergedAt: null }] } };
  assert.equal(await completedWorkflowPrFor({ workflowRuns: runs } as never, missing as never), false);
  // An older V1 run that published nothing changes nothing. A run that is still going, or a binding
  // that is over, does.
  const [done] = await runs();
  const answer = (...given: unknown[]) => completedWorkflowPrFor({ workflowRuns: async () => given } as never, session as never);
  const older = { ...done!, id: "older", engine: "v1", publishedPrKey: null };
  assert.equal(await answer(older), false);
  assert.equal(await answer(older, done), true);
  assert.equal(await answer({ ...done!, id: "going", status: "running" }, done), false);
  assert.equal(await answer({ ...done!, bindingState: "archived" }), false);
});

test("one session's runs come in pages of the size asked for, both engines together, newest first", async () => {
  type Listed = { id: string; engine: "v1" | "v2"; status: string; updatedAt: number };
  const runs = (engine: "v1" | "v2", ...times: number[]): Listed[] => times.map((updatedAt) => ({ id: `${engine}-${updatedAt}`, engine, status: "completed", updatedAt }));
  const v1Runs = runs("v1", 9, 6, 5, 1);
  const app = new Hono();
  registerV1WorkflowRoutes(app, {
    workflowManager: () => ({
      runPage: async ({ limit, cursor }: { limit: number; cursor: { updatedAt: number } | null }) => {
        const rest = v1Runs.filter((run) => !cursor || run.updatedAt < cursor.updatedAt);
        const items = rest.slice(0, limit);
        const last = items.at(-1);
        return { items, nextCursor: rest.length > limit && last ? encodeWorkflowRunCursor(last) : null };
      },
    }),
    workflowRouter: () => ({ runs: () => runs("v2", 8, 7, 4, 3) }),
    requireFeature: () => async (_c: unknown, next: () => Promise<void>) => { await next(); }, isOperatorDashboardRequest: () => true,
  } as unknown as V1WorkflowRouteDeps);
  for (const limit of [1, 2, 3, 200]) {
    const seen: string[] = [];
    for (let cursor: string | null = "", pages = 0; cursor !== null; pages += 1) {
      assert.ok(pages < 10);
      const page = await (await app.request(`/api/workflow-runs?session=s&limit=${limit}${cursor && `&cursor=${cursor}`}`)).json() as WorkflowRunPage;
      assert.ok(page.items.length <= limit);
      seen.push(...page.items.map((run) => run.id));
      cursor = page.nextCursor;
    }
    assert.deepEqual(seen, ["v1-9", "v2-8", "v2-7", "v1-6", "v1-5", "v2-4", "v2-3", "v1-1"], `pages of ${limit}`);
  }
});

test("a slot and its repository name each other, and nothing else gets one", async () => {
  const lib = secondRepo();
  const third = secondRepo();
  const f = await stepsV2([["Ann"], [OPEN_PR]], { task: { extraRepos: [attached(lib), attached(third)] } });
  const task = f.registry.getTask(f.session().task!.id)!;
  const slots = (await checkoutsOf(f.repo, task)).map((checkout) => checkout.slot);
  assert.deepEqual(slots, ["repo-01", "repo-02", "repo-03"]);
  assert.deepEqual(slots.map((slot) => repoRootOfSlot(task, slot)), [task.repoRoot, lib, third]);
  assert.deepEqual(slots.map((slot) => slotOfRepoRoot(task, repoRootOfSlot(task, slot)!)), slots);
  assert.deepEqual([repoRootOfSlot(task, "repo-04"), slotOfRepoRoot(task, "/not-attached"), repoRootOfSlot(null, "repo-01")], [null, null, null]);
});

test("a pull request of a repository the task doesn't have is left out of the run, not recorded as repo-01", async () => {
  const lib = secondRepo();
  const third = secondRepo();
  const f = await stepsV2([["Ann"], [OPEN_PR]], { task: { extraRepos: [attached(lib), attached(third)] } });
  await passed(f);
  const entry = (repoRoot: string, number: number) => ({ repoRoot, primary: false, prUrl: `https://github.com/acme/app/pull/${number}`, prState: "open" as const, mergedAt: null, feedback: null });
  const live = f.registry.getSession(f.session().id)!;
  live.task = { ...live.task!, repoPrs: [entry(third, 9), entry("/not-attached", 10)] };
  await f.pass(1_000);
  assert.deepEqual(f.run().prs.map((pr) => [pr.repoSlot, pr.number]), [["repo-03", 9]]);
});

/** The poller's answer for the session's own branch, as the real one hands it to the Registry. */
function found(f: StepFixture, state: "open" | "merged"): void {
  const episode = f.registry.workEpisodeForSession(f.session().id)!;
  f.registry.reconcilePrs(new Map([[f.session().id, {
    url: "https://github.com/acme/app/pull/7", number: 7, state, checks: "passing", branch: "main", agentSessionId: `native-${f.session().id.slice(2)}`,
    episodeId: episode.episodeId, createdAt: episode.startedAt, mergedAt: state === "merged" ? Date.now() : null, headSha: "head", worktreeHeadSha: "head",
  }]]) as never, new Set());
}

test("a real task isn't completed while its run is open, and ending it stops its run", async () => {
  const start = async (id: string) => {
    const f = await stepsV2([["Ann"], [OPEN_PR]], { task: { id } });
    const killed: string[] = [];
    const tasks = new TaskManager(f.registry, { resetWouldDestroyWork: async () => null, kill: async (session) => { killed.push(session.id); return { ok: true }; } });
    f.registry.bindTaskToWorkEpisode(id, f.session().id);
    found(f, "open");
    await f.submit("Done.");
    await f.pass(6 * SECOND);
    return { f, tasks };
  };
  const { f, tasks } = await start("merges");
  assert.deepEqual([f.run().state, f.run().prs[0]?.state], ["judging", "open"]);
  found(f, "merged");
  assert.equal(f.registry.getTask("merges")!.status, "running", "its run is still open");
  await f.pass(6 * SECOND);
  assert.deepEqual(ended(f), ["finished", "not_reviewed"]);
  assert.equal(f.registry.getTask("merges")!.status, "done", "and then the merge completes it");
  await tasks.stop();

  const other = await start("is-cancelled");
  await other.tasks.cancel("is-cancelled");
  assert.equal(other.f.registry.getTask("is-cancelled")!.status, "cancelled");
  await other.f.settled();
  assert.deepEqual([other.f.run().state, other.f.v2.bindings().length], ["stopped", 0]);
  await other.tasks.stop();
});

test("what a session reads before it writes a pull request is never refused, in any state of its run", async () => {
  const f = await stepsV2([["Ann", "Bob"], [OPEN_PR]], { repairRounds: 1 });
  const read = () => f.v2.pullRequests.read(f.session(), { repoSlot: "repo-01" } as never);
  const problems = async () => [f.v2.pullRequests.createProblem(f.session(), "repo-01"), await f.v2.pullRequests.editProblem(f.session(), {} as never)];
  assert.equal((await read()).workflow, false, "nothing to add before the first round");

  const states = new Set<string>();
  const check = async (): Promise<string> => {
    states.add(f.run().state);
    const answer = await read();
    assert.equal(answer.workflow, true);
    assert.ok(answer.writing);
    assert.deepEqual(await problems(), [null, null], f.run().state);
    return (answer as { publicationRequirements: string[] }).publicationRequirements.join("\n");
  };
  await f.submit("Done.", [{ command: "npm test", exitCode: 0, output: "ok", caption: "It works" }]);
  await check();
  f.judges.pass("Ann");
  f.judges.fail("Bob");
  assert.match(await check(), /These passed it: Ann\.\nList these findings as still open: Bob: Fix Bob\./);
  await f.pass(11 * SECOND);
  await f.submit("Repaired.");
  f.judges.fail("Bob");
  assert.equal(f.run().state, "asking");
  await check();
  await f.choose("accept");
  await f.pass(11 * SECOND);
  assert.equal(f.run().state, "step");
  assert.match(await check(), /the operator accepted the work before every judge had passed it/);
  f.github.put(f.repo);
  await f.turn();
  await check();
  assert.deepEqual([...states], ["judging", "working", "asking", "step", "finished"]);
  const last = await read() as { evidence: Array<{ caption: string; kind: string }> };
  assert.deepEqual(last.evidence.map(({ caption, kind }) => [caption, kind]), [["It works", "text"]]);

  const stopped = await stepsV2([["Ann"]]);
  await stopped.submit("Done.");
  stopped.v2.run.stopRun(stopped.run().id, "You stopped it.");
  assert.equal((await stopped.v2.pullRequests.read(stopped.session(), { repoSlot: "repo-01" } as never)).workflow, true);
});
