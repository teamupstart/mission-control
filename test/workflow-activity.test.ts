import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { LlmRunner } from "../src/shared/llm.ts";
import { InspectorConfigSchema } from "../src/shared/protocol.ts";
import { workflowActivityTip, workflowActivityTotals } from "../src/shared/workflow-activity.ts";
import type { WorkflowRunActivity } from "../src/shared/workflow.ts";
import type { RoundContext } from "../src/server/workflows-v2/members/member.ts";
import type { ResultRow } from "../src/server/workflows-v2/store.ts";
import { createV2Fixture, type V2Fixture, type V2FixtureOptions } from "./helpers/workflow-v2.ts";
import { tempDir } from "./temp-root.mjs";

// How much is running in workflows: the sum over every run, what the top bar says about it, and
// what a V2 run says of itself, checked against the calls and processes that are really up.
// V1's own half is in `workflow-engine.test.ts`.

const home = tempDir("mission-workflow-activity-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
const { createReviewScheduler } = await import("../src/server/llm/review-scheduler.ts");
const { V2Evidence } = await import("../src/server/workflows-v2/evidence.ts");
const { createCommand } = await import("../src/server/workflows-v2/members/command.ts");
const { createJudge } = await import("../src/server/workflows-v2/members/judge.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const at = (over: Partial<WorkflowRunActivity>) => ({ activity: { reviewers: 0, commands: 0, waiting: 0, preparing: false, ...over } });

test("the figure counts runs with something running, and leaves out what only waits", () => {
  assert.deepEqual(workflowActivityTotals([]), { runs: 0, withMembers: 0, reviewers: 0, commands: 0, preparing: 0, waiting: 0 });
  assert.equal(workflowActivityTotals([{}, at({ waiting: 4 })]).runs, 0);
  assert.deepEqual(
    workflowActivityTotals([at({ reviewers: 4 }), at({ commands: 1, waiting: 2 }), at({ preparing: true }), at({ waiting: 1 }), {}]),
    { runs: 3, withMembers: 2, reviewers: 4, commands: 1, preparing: 1, waiting: 3 },
  );
});

test("the tooltip names what is running, in how many runs, and what is held back", () => {
  const tip = (...runs: Array<ReturnType<typeof at>>) => workflowActivityTip(workflowActivityTotals(runs));
  assert.equal(tip(at({ reviewers: 1 })), "1 reviewer is running in 1 workflow run. Open Runs");
  assert.equal(
    tip(at({ reviewers: 3 }), at({ commands: 1, waiting: 2 })),
    "3 reviewers and 1 Command are running in 2 workflow runs. 2 more are waiting for a free slot or a retry. Open Runs",
  );
  assert.equal(tip(at({ preparing: true })), "1 workflow run is getting ready for review. Open Runs");
  assert.equal(
    tip(at({ commands: 1 }), at({ preparing: true, waiting: 1 })),
    "1 Command is running in 1 workflow run. 1 run is getting ready for review. 1 more is waiting for a free slot or a retry. Open Runs",
  );
  // One run can do both, so the runs that prepare can't just be taken off the total.
  assert.equal(
    tip(at({ commands: 1, preparing: true })),
    "1 Command is running in 1 workflow run. 1 run is getting ready for review. Open Runs",
  );
});

/** Model calls that go on until the test ends them, so what is running is known exactly. */
class Held {
  private readonly open: Array<(reply: string | Error) => void> = [];
  get running(): number { return this.open.length; }
  readonly runner = {
    id: "claude", label: "Claude", sandbox: null,
    run: (_prompt: string, { signal }: { signal?: AbortSignal }) => new Promise<string>((resolve, reject) => {
      const end = (reply: string | Error): void => {
        this.open.splice(this.open.indexOf(end), 1);
        if (reply instanceof Error) reject(reply);
        else resolve(reply);
      };
      this.open.push(end);
      signal?.addEventListener("abort", () => end(new Error("stopped")), { once: true });
    }),
  } as unknown as LlmRunner;
  end(reply: string | Error = PASS): void { this.open[0]!(reply); }
}
const PASS = JSON.stringify({ verdict: "pass", summary: "Fine." });

async function held(options: V2FixtureOptions, atOnce: number | (() => number) = 3) {
  const calls = new Held();
  const f = await createV2Fixture({
    ...options,
    realJudge: ({ store, files }) => createJudge({
      store, files, evidence: new V2Evidence(store, files), schedule: createReviewScheduler(typeof atOnce === "number" ? atOnce : atOnce()), runner: () => calls.runner, fallback: () => null,
    }),
  });
  writeFileSync(join(f.repo, "app.txt"), "two\n");
  f.bind();
  return { f, calls };
}
/** What the dashboard was last sent about the run, which is what the top bar adds up. */
const sent = (f: V2Fixture): WorkflowRunActivity | undefined => f.registry.snapshot().workflowRunSummaries.find((run) => run.id === f.run().id)?.activity;
const now = (reviewers: number, commands: number, waiting: number, preparing = false): WorkflowRunActivity => ({ reviewers, commands, waiting, preparing });
async function until(check: () => boolean, what: string): Promise<void> {
  for (let tries = 0; !check(); tries += 1) {
    assert.ok(tries < 500, `timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("V2: judges count while their call runs, and wait while they have no slot", async () => {
  const { f, calls } = await held({ stages: [["Ann", "Bob", "Cy"]] }, 2);
  await f.submit();
  await until(() => calls.running === 2, "two judges are asked");
  assert.deepEqual(sent(f), now(2, 0, 1));
  calls.end();
  await until(() => f.store.resultsOf(f.run().id).filter((row) => row.state === "done").length === 1 && calls.running === 2, "the third has the free slot");
  assert.deepEqual(sent(f), now(2, 0, 0));
  calls.end();
  await until(() => sent(f)?.reviewers === 1, "one is left");
  assert.equal(calls.running, 1);
  calls.end();
  await until(() => f.run().state === "finished", "the run ends");
  assert.equal(sent(f), undefined);
});

test("V2: a judge between two tries waits, and stopping the run leaves nothing at work", async () => {
  const { f, calls } = await held({ stages: [["Ann"]] });
  await f.submit();
  await until(() => calls.running === 1, "Ann is asked");
  calls.end(new Error("the provider hung up"));
  await until(() => f.row("Ann").state === "retry", "Ann is tried later");
  assert.deepEqual(sent(f), now(0, 0, 1));
  await f.pass(30 * 60_000);
  await until(() => calls.running === 1, "Ann is asked again");
  assert.deepEqual(sent(f), now(1, 0, 0));
  f.v2.run.stopRun(f.run().id, "Enough.");
  assert.equal(sent(f), undefined);
  await until(() => calls.running === 0, "her call was stopped");
  assert.equal(sent(f), undefined, "and its end changes nothing");
});

test("V2: after a restart the count is worked out again from what really runs", async () => {
  let slots = 2;
  const { f, calls } = await held({ stages: [["Ann", "Bob", "Cy"]] }, () => slots);
  await f.submit();
  await until(() => calls.running === 2, "two judges are asked");
  assert.deepEqual(sent(f), now(2, 0, 1));
  // The next daemon has one slot, so a figure left over from this one would be wrong.
  slots = 1;
  await f.restart(true);
  await until(() => calls.running === 1 && sent(f)?.reviewers === 1, "one judge is asked again");
  assert.deepEqual(sent(f), now(1, 0, 2));
  for (const waiting of [1, 0]) {
    calls.end();
    await until(() => calls.running === 1 && sent(f)?.waiting === waiting && sent(f)?.reviewers === 1, "the next has the slot");
  }
  calls.end();
  await until(() => f.run().state === "finished", "the run ends");
  assert.equal(sent(f), undefined);
});

test("V2: Commands of one run take turns, so one counts and the other waits", async () => {
  const { f } = await held({ stages: [[{ id: "test", kind: "check", slot: "test" }, { id: "lint", kind: "check", slot: "lint" }]] });
  const up = (name: string): string[] => ["sh", "-c", `touch ${name}.up; while [ ! -e ${name}.go ]; do sleep 0.02; done`];
  f.setCommand("test", up("test"));
  f.setCommand("lint", up("lint"));
  const file = (name: string): string => join(f.repo, name);
  await f.submit();
  await until(() => existsSync(file("test.up")), "the first Command's process is up");
  assert.equal(existsSync(file("lint.up")), false);
  assert.deepEqual(sent(f), now(0, 1, 1));
  writeFileSync(file("test.go"), "");
  await until(() => existsSync(file("lint.up")), "the second one's is up");
  assert.deepEqual(sent(f), now(0, 1, 0));
  writeFileSync(file("lint.go"), "");
  await f.commandsDone();
  assert.equal(f.run().state, "finished");
  assert.equal(sent(f), undefined);
});

test("V2: Local Inspector is a reviewer, and the copy before it counts as preparing", async () => {
  const calls = new Held();
  const { f } = await held({
    stages: [[{ id: "inspector", kind: "check", slot: "inspector" }]],
    parts: { inspector: {
      runner: () => calls.runner, fallback: () => null, previewOn: () => true,
      config: () => InspectorConfigSchema.parse({ enabled: true, localReview: true }),
      execution: async () => ({ runner: { id: "claude" }, model: { id: "a-model" }, effort: null }),
    } },
  });
  const submitted = f.submit();
  await until(() => f.store.allRuns().length > 0, "the round starts");
  assert.deepEqual(sent(f), now(0, 0, 0, true));
  await submitted;
  await until(() => calls.running === 1, "Local Inspector is asked");
  assert.deepEqual(sent(f), now(1, 0, 0));
  calls.end(JSON.stringify({ summary: "Nothing to say.", findings: [], resolved: [] }));
  await f.commandsDone();
  assert.equal(sent(f), undefined);
});

test("V2: a step is the session's own work, so it never counts", async () => {
  const { runSummary } = await import("../src/server/workflows-v2/view.ts");
  const { f, calls } = await held({ stages: [["Ann"]] });
  await f.submit();
  await until(() => calls.running === 1, "Ann is asked");
  const run = f.run();
  const row = f.row("Ann");
  const summary = (kind: "judge" | "step") => runSummary(run, f.store.bindings.get(run.bindingId)!, f.v2.run.named(run.workflowVersionId),
    [{ ...row, kind }], run.updatedAt, { copying: false, rows: new Set([row.id]) }).activity;
  assert.deepEqual(summary("judge"), now(1, 0, 0));
  assert.equal(summary("step"), undefined);
  calls.end();
  await until(() => f.run().state === "finished", "the run ends");
});

for (const [kind, create] of [["judge", createJudge], ["Command", createCommand]] as const) {
  test(`V2: a ${kind} whose outcome can't be written is still no longer at work`, async () => {
    const said: boolean[] = [];
    // It isn't in this graph, so it ends at once, with an outcome that then can't be stored.
    const member = create({} as Parameters<typeof createJudge>[0] & Parameters<typeof createCommand>[0]);
    member.start({ id: "row", nodeId: "gone" } as ResultRow, {
      version: { graph: { nodes: [], edges: [] } },
      settle: () => { throw new Error("the disk is full"); },
      atWork: (_row: ResultRow, on: boolean) => { said.push(on); },
    } as unknown as RoundContext);
    await assert.rejects(member.settled(), /the disk is full/);
    assert.deepEqual(said, [false]);
  });
}

test("V2: a judge that fails, and whose next try can't be written either, is no longer at work and can be asked again", async () => {
  const said: boolean[] = [];
  let asked = 0;
  const member = createJudge({
    resolve: () => { asked += 1; throw new Error("no such model"); },
    store: { results: { get: () => { throw new Error("the disk is full"); } } },
  } as unknown as Parameters<typeof createJudge>[0]);
  for (const times of [1, 2]) {
    member.start({ id: "row", nodeId: "Ann" } as ResultRow, {
      version: { graph: { nodes: [{ id: "Ann", kind: "persona" }], edges: [] } },
      atWork: (_row: ResultRow, on: boolean) => { said.push(on); },
    } as unknown as RoundContext);
    await assert.rejects(member.settled(), /the disk is full/);
    assert.deepEqual([asked, said], [times, Array(times).fill(false)]);
  }
});
