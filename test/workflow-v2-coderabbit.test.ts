import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { WorkflowCommandView } from "../src/shared/workflow.ts";
import type { CodeRabbitDeps } from "../src/server/workflows-v2/members/coderabbit.ts";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { createV2Fixture, type V2Fixture } from "./helpers/workflow-v2.ts";
import { taskOfV2 } from "./helpers/workflow-v2-trouble.ts";
import { tempDir } from "./temp-root.mjs";

// CodeRabbit in a V2 run, with a made-up tool that speaks its protocol. It never contacts anyone.
// Whatever keeps it from giving a review is a skip with a note, and no checkout is left behind.

const home = tempDir("mission-workflow-v2-coderabbit-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { runSupervisedCheck } = await import("../src/server/workflows/check-supervisor.ts");
const { ReviewCheckouts, V2_CHECKOUTS_DIR } = await import("../src/server/workflows-v2/review-checkouts.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const tool = fileURLToPath(new URL("../e2e/fixtures/fake-coderabbit.mjs", import.meta.url));
const records = join(home, "records");
mkdirSync(records);
/** Its finished lines only: the tool may still be writing, and its file is empty just after it is made. */
const calls = (): Array<{ args: string[]; cwd: string }> => (existsSync(join(records, "coderabbit.jsonl"))
  ? readFileSync(join(records, "coderabbit.jsonl"), "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line) as { args: string[]; cwd: string }) : []);
const probe: CodeRabbitDeps["probe"] = async () => ({
  command: tool, error: null,
  env: { PATH: process.env.PATH, MC_E2E_CODERABBIT_SCRIPT: join(home, "script.json"), MC_E2E_RECORD_DIR: records },
});

interface Case { script?: object; deps?: Partial<CodeRabbitDeps>; over?: Partial<WorkflowCommandView>; yaml?: string | null }

/** A session with a changed README, and a workflow that asks CodeRabbit and then Ann. */
async function reviewed({ script = {}, deps = {}, over = {}, yaml = "" }: Case = {}, prepare: (f: V2Fixture) => void = () => {}): Promise<V2Fixture> {
  rmSync(join(records, "coderabbit.jsonl"), { force: true });
  writeFileSync(join(home, "script.json"), JSON.stringify(script));
  const f = await createV2Fixture({ stages: [[{ id: "rabbit", kind: "check", slot: "coderabbit" }], ["Ann"]], parts: { codeRabbit: { probe, ...deps } } });
  f.setCommand("coderabbit", ["coderabbit", "review"], over);
  writeFileSync(join(f.repo, "README.md"), "one\ntwo\n");
  if (yaml !== null) writeFileSync(join(f.repo, ".coderabbit.yaml"), yaml);
  f.bind();
  prepare(f);
  await submit(f);
  return f;
}
async function submit(f: V2Fixture, summary?: string): Promise<void> {
  await f.submit(summary);
  await f.commandsDone();
  if (f.run().state === "working") await f.pass(11_000);
}
const left = (f: V2Fixture): string[] => [
  ...(existsSync(V2_CHECKOUTS_DIR) ? readdirSync(V2_CHECKOUTS_DIR) : []),
  ...gitIn(f.repo, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).slice(1),
];
/** It was skipped, the round went on, and nothing is left. */
function skipped(f: V2Fixture, note: RegExp): void {
  assert.deepEqual([f.row("rabbit").outcome, f.judges.open, f.run().cardKind], ["skipped", ["Ann"], null]);
  assert.match(f.row("rabbit").note!, note);
  assert.doesNotMatch(f.row("rabbit").note!, /\.\.$/, "on a Mac the reason is whole sentences already");
  assert.deepEqual(left(f), []);
}

test("nothing found: it passes, on a checkout of the round's copy that is gone afterwards", async () => {
  const f = await reviewed();
  assert.deepEqual([f.row("rabbit").outcome, f.row("rabbit").exitCode, f.judges.open], ["passed", 0, ["Ann"]]);
  assert.equal(f.row("rabbit").summary, "CodeRabbit found nothing it wants fixed.");
  const [review] = calls();
  assert.ok(review!.cwd.startsWith(realpathSync(V2_CHECKOUTS_DIR)), "never in the session's folder");
  const copy = f.store.roundOf(f.run().id, 1)!.copies.at(-1)!.repos[0]!;
  assert.deepEqual(review!.args, ["review", "--agent", "--gate", "major", "--committed", "--base-commit", copy.base]);
  assert.deepEqual(left(f), []);
});

test("the run counts it as a Command at work while its process is up, and not before or after", async () => {
  writeFileSync(join(home, "script.json"), "{}");
  const [held, up, go] = ["held-rabbit.sh", "rabbit-up", "rabbit-go"].map((name) => join(home, name)) as [string, string, string];
  writeFileSync(held, `#!/bin/sh\ntouch '${up}'\nwhile [ ! -e '${go}' ]; do sleep 0.02; done\nexec '${tool}' "$@"\n`, { mode: 0o755 });
  let signedIn = (): void => {};
  const asked = new Promise<void>((resolve) => { signedIn = resolve; });
  const f = await createV2Fixture({ stages: [[{ id: "rabbit", kind: "check", slot: "coderabbit" }]], parts: { codeRabbit: {
    probe: async (...args) => {
      await asked;
      return { ...await probe(...args), command: held };
    },
  } } });
  f.setCommand("coderabbit", ["coderabbit", "review"]);
  writeFileSync(join(f.repo, "README.md"), "one\ntwo\n");
  writeFileSync(join(f.repo, ".coderabbit.yaml"), "");
  f.bind();
  /** What the dashboard was last sent about the run, which is what the top bar adds up. */
  const sent = () => f.registry.snapshot().workflowRunSummaries.find((run) => run.id === f.run().id)?.activity;
  await f.submit();
  assert.deepEqual(sent(), { reviewers: 0, commands: 0, waiting: 1, preparing: false }, "it is due, and its tool isn't up yet");
  signedIn();
  for (let tries = 0; !existsSync(up); tries += 1) {
    assert.ok(tries < 1_000, "timed out: CodeRabbit's process is up");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(sent(), { reviewers: 0, commands: 1, waiting: 0, preparing: false });
  writeFileSync(go, "");
  await f.commandsDone();
  assert.deepEqual([f.row("rabbit").outcome, f.run().state], ["passed", "finished"]);
  assert.equal(sent(), undefined);
});

test("findings go back with their file and line, smaller ones are only counted, and the repair is reviewed again", async () => {
  const f = await reviewed({ script: { mode: "findings", findingsOnFirstReview: true } });
  const row = f.row("rabbit");
  assert.deepEqual([row.outcome, row.exitCode, f.judges.open], ["failed", 2, []]);
  assert.equal(row.summary, "CodeRabbit found 1 problem to fix. 1 smaller one is in its output.");
  assert.deepEqual(row.findings.map(({ title, path, line }) => [title, path, line]), [["Early retained finding", "README.md", 1]]);
  assert.match(f.typed.at(-1)!, /wants changes from CodeRabbit/);
  assert.match(f.typed.at(-1)!, /README\.md:1[^]*Verify the actual behavior before changing it/);
  assert.ok(!f.typed.at(-1)!.includes("Advisory retained finding"));
  assert.match(f.v2.files.read(row.outputRef)!.toString("utf8"), /\[minor\] README\.md\nAdvisory retained finding/);
  writeFileSync(join(f.repo, "README.md"), "one\nthree\n");
  await submit(f, "Fixed.");
  assert.deepEqual([f.run().round, f.row("rabbit").outcome, f.judges.open], [2, "passed", ["Ann"]]);
  assert.deepEqual(left(f), []);
});

test("a list of findings that is too long keeps its start, and says so", async () => {
  const f = await reviewed({ script: { verifiedSeverities: Array(900).fill("minor") } });
  const kept = f.v2.files.read(f.row("rabbit").outputRef)!;
  assert.equal(kept.length, 64 * 1_024);
  assert.match(kept.toString("utf8"), /^\[minor\] README\.md:1\nSynthetic minor verified finding 1\n/);
  assert.equal(f.row("rabbit").outcome, "passed");
  assert.match(f.row("rabbit").note!, /only the first 64 KB is kept/);
});

test("a severity set for the repository decides what holds the work back", async () => {
  const f = await reviewed({ script: { verifiedSeverities: ["minor"] } }, (at) => at.setCommand("coderabbit", ["coderabbit", "review"], {
    overrides: [{ repoRoot: at.repo, command: [], review: { kind: "coderabbit", baseRef: null, severity: "minor" } }],
  }));
  assert.deepEqual([f.row("rabbit").outcome, f.row("rabbit").findings.length], ["failed", 1]);
});

test("findings it couldn't verify don't hold the work back, and are a note", async () => {
  const f = await reviewed({ script: { unverified: 2, reviewedFiles: true } });
  assert.deepEqual([f.row("rabbit").outcome, f.judges.open], ["passed", ["Ann"]]);
  assert.match(f.row("rabbit").note!, /verif/);
  assert.deepEqual(left(f), []);
});

const SKIPS: Array<{ name: string; note: RegExp; prepare?: (f: V2Fixture) => void } & Case> = [
  { name: "the tool isn't on this computer", deps: { probe: async () => ({ error: "CodeRabbit CLI was not found. Install CodeRabbit >=0.9.1" }) }, note: /CLI was not found/ },
  { name: "nobody is signed in", deps: { probe: async () => ({ command: tool, env: {}, error: "CodeRabbit isn't signed in" }) }, note: /isn't signed in/ },
  { name: "the repository has no settings for it", yaml: null, note: /./ },
  { name: "the repository switched it off", yaml: "reviews:\n  auto_review:\n    enabled: false\n", note: /./ },
  { name: "Commands are switched off", prepare: () => patchWorkflowPolicy({ checksEnabled: false }), note: /switched off/ },
  { name: "the repository isn't trusted", prepare: () => patchWorkflowPolicy({ repoAllowlist: [] }), note: /allowlist/ },
  { name: "it reports a limit", script: { mode: "incomplete" }, note: /rate limit/ },
  { name: "its connection fails", script: { connectionFailures: 9 }, note: /./ },
  { name: "it says something nobody understands", script: { reviewFailure: "malformed" }, note: /./ },
  { name: "it says nothing", script: { reviewFailure: "empty" }, note: /./ },
  { name: "it is killed", script: { reviewFailure: "signal" }, note: /didn't finish: .*SIGTERM/ },
  { name: "it takes too long", script: { holdMs: 60_000 }, over: { timeoutMs: 1_000 }, note: /didn't finish/ },
  { name: "it has nothing to review", script: { mode: "no-change" }, note: /no changes/ },
  { name: "the tool can't be started", deps: { probe: async () => ({ command: "/no/such/tool", env: {}, error: null }) }, note: /./ },
  { name: "no checkout can be made", deps: { checkouts: new ReviewCheckouts(join(home, "script.json")) }, note: /couldn't run/ },
];
for (const { name, note, prepare, ...input } of SKIPS) {
  test(`${name}: it is skipped with a note, also on Block`, async () => {
    const f = await reviewed({ ...input, over: { onUnavailable: "block", ...input.over } }, prepare);
    skipped(f, note);
  });
}

test("a repair after its runs are used up goes on without it", async () => {
  const f = await reviewed({ over: { maxRuns: 1 } });
  f.judges.fail("Ann");
  await f.pass(11_000);
  await submit(f, "Fixed.");
  skipped(f, /It already ran once in this run, and one run is allowed/);
  assert.equal(calls().length, 1);
});

test("two repositories: each is reviewed in a checkout of its own, and a finding names its repository", async () => {
  const f = await reviewed({ script: { mode: "findings" } }, (at) => {
    const other = join(realpathSync(tempDir("workflow-v2-rabbit-second-")), "library");
    mkdirSync(other);
    seedGitRepo(other, { files: { "README.md": "one\n" }, message: "base", branch: "main" });
    writeFileSync(join(other, "README.md"), "two\n");
    writeFileSync(join(other, ".coderabbit.yaml"), "");
    patchWorkflowPolicy({ repoAllowlist: [at.repo, other] });
    at.registry.upsertTask({ ...taskOfV2(at, at.session().id), extraRepos: [{
      repoRoot: other, worktreePath: other, branch: "main", provider: null, worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null,
    }] });
  });
  assert.deepEqual(f.row("rabbit").findings.map((finding) => finding.path), ["repo-01/README.md", "repo-02/README.md"]);
  assert.equal(new Set(calls().map((call) => call.cwd)).size, 2);
  assert.deepEqual(left(f), []);
});

test("a checkout stays while something may still write there, and no other is made for the same review", async () => {
  let started = 0;
  const deps: Partial<CodeRabbitDeps> = {
    run: (async ({ attemptId }: { attemptId: string }, { registry }: { registry: V2Fixture["v2"]["processes"] }) => {
      started += 1;
      registry.record(attemptId, 1, "left");
      return { result: { kind: "infrastructure", reason: "it was stopped" }, emptiness: "unknown", supervisor: null };
    }) as unknown as NonNullable<CodeRabbitDeps["run"]>,
  };
  let release = (): void => {};
  const f = await reviewed({ deps }, (at) => {
    const other = join(realpathSync(tempDir("workflow-v2-rabbit-left-")), "library");
    mkdirSync(other);
    seedGitRepo(other, { files: { "README.md": "one\n" }, message: "base", branch: "main" });
    writeFileSync(join(other, "README.md"), "two\n");
    writeFileSync(join(other, ".coderabbit.yaml"), "");
    patchWorkflowPolicy({ repoAllowlist: [at.repo, other] });
    at.registry.upsertTask({ ...taskOfV2(at, at.session().id), extraRepos: [{
      repoRoot: other, worktreePath: other, branch: "main", provider: null, worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null,
    }] });
    const { processes } = at.v2;
    const gone = processes.gone.bind(processes);
    processes.gone = async (rowId) => at.store.results.get(rowId)?.process == null;
    release = () => { processes.gone = gone; };
  });
  const row = f.row("rabbit");
  try {
    assert.deepEqual([row.outcome, started, f.judges.open], ["skipped", 1, ["Ann"]]);
    assert.match(row.note!, /it was stopped[^]*still running/);
    assert.deepEqual(readdirSync(V2_CHECKOUTS_DIR), [`${row.id}-repo-01`]);
    assert.notEqual(row.process, null, "the next start finds it");
  } finally {
    release();
    f.v2.processes.clear(row.id);
  }
  await new ReviewCheckouts().sweep(f.store, f.v2.processes);
  assert.deepEqual(left(f), []);
});

test("stopping the run ends the review and removes its checkout", async () => {
  const f = await createV2Fixture({ stages: [[{ id: "rabbit", kind: "check", slot: "coderabbit" }], ["Ann"]], parts: { codeRabbit: { probe } } });
  rmSync(join(records, "coderabbit.jsonl"), { force: true });
  writeFileSync(join(home, "script.json"), JSON.stringify({ holdMs: 60_000 }));
  writeFileSync(join(f.repo, "README.md"), "one\ntwo\n");
  writeFileSync(join(f.repo, ".coderabbit.yaml"), "");
  f.bind();
  await f.submit();
  for (let tries = 0; tries < 400 && calls().length === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(left(f).length, 2, "its folder, and what Git knows of it");
  f.v2.cancel(f.run().id);
  await f.commandsDone();
  assert.deepEqual(left(f), []);
  assert.deepEqual([f.run().state, f.row("rabbit").process], ["stopped", null]);
});

/** The rows the engine holds as at work, which the count in the top bar is made from. */
const atWork = (f: V2Fixture): Set<string> => (f.v2.run as unknown as { working: Set<string> }).working;

const ENDINGS: Array<{ name: string; outcome: string; run?: CodeRabbitDeps["run"] } & Pick<Case, "script" | "over">> = [
  { name: "it passes", outcome: "passed" },
  { name: "it finds a problem", script: { mode: "findings" }, outcome: "failed" },
  { name: "it reports a limit", script: { mode: "incomplete" }, outcome: "skipped" },
  { name: "it says something nobody understands", script: { reviewFailure: "malformed" }, outcome: "skipped" },
  { name: "it takes too long", script: { holdMs: 60_000 }, over: { timeoutMs: 1_000 }, outcome: "skipped" },
  { name: "running it throws", run: async () => { throw new Error("no such process"); }, outcome: "skipped" },
];
for (const { name, script, over, run = runSupervisedCheck, outcome } of ENDINGS) {
  test(`${name}: it is at work while it runs, and never after`, async () => {
    let at: V2Fixture | null = null;
    const during: boolean[] = [];
    const f = await reviewed({ script, over, deps: {
      run: async (...args) => {
        during.push(atWork(at!).has(at!.row("rabbit").id));
        return run!(...args);
      },
    } }, (made) => { at = made; });
    assert.deepEqual([during, f.row("rabbit").outcome, [...atWork(f)]], [[true], outcome, []]);
  });
}

for (const [name, end] of [
  ["stopping the run", async (f: V2Fixture) => { f.v2.cancel(f.run().id); await f.commandsDone(); }],
  ["stopping the daemon", async (f: V2Fixture) => { await f.v2.stop(); }],
] as const) {
  test(`${name}: a review that was running is no longer at work`, async () => {
    rmSync(join(records, "coderabbit.jsonl"), { force: true });
    writeFileSync(join(home, "script.json"), JSON.stringify({ holdMs: 60_000 }));
    const f = await createV2Fixture({ stages: [[{ id: "rabbit", kind: "check", slot: "coderabbit" }]], parts: { codeRabbit: { probe } } });
    writeFileSync(join(f.repo, "README.md"), "one\ntwo\n");
    writeFileSync(join(f.repo, ".coderabbit.yaml"), "");
    f.bind();
    await f.submit();
    for (let tries = 0; tries < 400 && calls().length === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual([...atWork(f)], [f.row("rabbit").id]);
    await end(f);
    assert.deepEqual([...atWork(f)], []);
  });
}
