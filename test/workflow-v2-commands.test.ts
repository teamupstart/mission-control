import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { Hono } from "hono";
import type { LlmRunner } from "../src/shared/llm.ts";
import type { TaskRepoEntry } from "../src/shared/types.ts";
import type { WorkflowCheckSlot, WorkflowCommandView } from "../src/shared/workflow.ts";
import { V2_DOORS } from "../src/shared/workflow-v2/doors.ts";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { createV2Fixture, type V2Fixture, type V2FixtureOptions } from "./helpers/workflow-v2.ts";
import type { GraphMember } from "./helpers/workflow-v2-graph.ts";
import { taskOfV2 } from "./helpers/workflow-v2-trouble.ts";
import { tempDir } from "./temp-root.mjs";

// Commands in a V2 run, with real processes: every row of the plan's table 3.4, one and two
// repositories, the runs a Command is allowed, its card, and the session's two Command tools.

const home = tempDir("mission-workflow-v2-commands-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
const { WORKFLOWS_V2_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { applyFeatureFlagIntent, featureEnabled } = await import("../src/server/feature-flags/index.ts");
const { runSupervisedCheck } = await import("../src/server/workflows/check-supervisor.ts");
const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { createCommand } = await import("../src/server/workflows-v2/members/command.ts");
const { createJudge } = await import("../src/server/workflows-v2/members/judge.ts");
const { V2Evidence } = await import("../src/server/workflows-v2/evidence.ts");
const { createReviewScheduler } = await import("../src/server/llm/review-scheduler.ts");
const { registerWorkflowMcpRoutes } = await import("../src/server/workflows/mcp.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { SCOUT_SUBMISSION_CREDENTIAL_HEADER, sessionScoutCredentialDirectory, sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const { cleanUp } = await import("../src/server/workflows-v2/cleanup.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
  rmSync(sessionScoutCredentialDirectory(), { recursive: true, force: true });
});

/** A URL with a made-up password. Put together here, so that this file itself isn't redacted when it is reviewed. */
const PLANTED = "planted-word";
const URL_WITH_PASSWORD = ["https://me", `${PLANTED}@example.com/x`].join(":");

const check = (slot: WorkflowCheckSlot): GraphMember => ({ id: slot, kind: "check", slot });
const sh = (script: string): string[] => ["sh", "-c", script];
const BLOCK: Partial<WorkflowCommandView> = { onUnavailable: "block", onBudgetExhausted: "block" };

/** A bound session with a change, whose workflow runs one Command and then asks Ann. */
async function commanded(argv: string[] | null, over: Partial<WorkflowCommandView> = {}, options: V2FixtureOptions = {}): Promise<V2Fixture> {
  const f = await createV2Fixture({ stages: [[check("test")], ["Ann"]], ...options });
  f.setCommand("test", argv, over);
  writeFileSync(join(f.repo, "app.txt"), "two\n");
  f.bind();
  return f;
}
/** Submit, let the Commands run, and let findings reach the session. */
const submit = async (f: V2Fixture, summary?: string): Promise<void> => {
  await f.submit(summary);
  await f.commandsDone();
  if (f.run().state === "working") await f.pass(11_000);
};
const sendBack = async (f: V2Fixture): Promise<void> => {
  f.judges.fail("Ann");
  await f.pass(11_000);
};
const pass = async (f: V2Fixture, ms?: number): Promise<void> => { await f.pass(ms); await f.commandsDone(); };
/** Outcome, exit code and whether Ann is being asked now. */
const told = (f: V2Fixture) => [f.row("test").outcome, f.row("test").exitCode, f.judges.open.length > 0];
const outputOf = (f: V2Fixture, nodeId = "test"): string => f.v2.files.read(f.row(nodeId).outputRef)?.toString("utf8") ?? "";
const findings = (f: V2Fixture): string => f.typed.at(-1) ?? "";

/** The task attaches a second repository, with a change of its own unless `quiet`. */
function secondRepo(f: V2Fixture, quiet = false): string {
  const other = join(realpathSync(tempDir("workflow-v2-second-")), "library");
  mkdirSync(other);
  seedGitRepo(other, { files: { "lib.txt": "one\n" }, message: "base", branch: "main" });
  if (!quiet) writeFileSync(join(other, "lib.txt"), "two\n");
  patchWorkflowPolicy({ repoAllowlist: [f.repo, other] });
  const entry: TaskRepoEntry = {
    repoRoot: other, worktreePath: other, branch: "main", provider: null, worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null,
  };
  f.registry.upsertTask({ ...taskOfV2(f, f.session().id), extraRepos: [entry] });
  return other;
}

test("a V2 workflow with a Command can be published", () => {
  assert.equal(V2_DOORS.publishCommand, null);
});

test("passed: it runs in the session's own checkout, uncommitted files included, and the judges see what it said", async () => {
  const f = await commanded(sh("pwd; cat app.txt; echo ran >> ran.log"));
  await submit(f);
  assert.deepEqual(told(f), ["passed", 0, true]);
  assert.equal(outputOf(f), `${f.repo}\ntwo\n`);
  assert.equal(readFileSync(join(f.repo, "ran.log"), "utf8"), "ran\n");
  assert.match(f.row("test").summary!, /^`sh -c .*` passed after \d+ seconds?\.$/);
  const details = f.v2.run.details(f.run().id)!;
  const [result] = details.rounds[0]!.results;
  assert.deepEqual(result!.parts.map(({ repoSlot, outcome, exitCode }) => [repoSlot, outcome, exitCode]), [["repo-01", "passed", 0]]);
  assert.ok(result!.parts[0]!.ms! > 0);
  assert.equal(f.v2.fileOf(f.run().id, result!.outputKey!)?.data.toString("utf8"), outputOf(f), "its page can open the output");
  assert.equal(result!.name, "Test Command");
  f.judges.pass("Ann");
  assert.equal(f.run().result, "passed");
});

test("failed: the session gets the end of the output, and the next round runs it again", async () => {
  const f = await commanded(sh('i=0; while [ $i -lt 900 ]; do echo "line $i"; i=$((i+1)); done; printf "\\033[31mthe real problem\\033[0m\\n"; grep -q three app.txt'), { maxRuns: 2 });
  await submit(f);
  assert.deepEqual([f.run().state, ...told(f)], ["working", "failed", 1, false]);
  assert.match(findings(f), /wants changes from Test Command/);
  assert.match(findings(f), /exited 1/);
  assert.match(findings(f), /the real problem\n/, "without its colours");
  assert.ok(!findings(f).includes("line 5\n"), "only the end");
  assert.ok(outputOf(f).startsWith("line 0\n"), "the whole of it is kept");
  assert.match(findings(f), new RegExp(`read_workflow_command_output.*${f.row("test").id}.*${f.row("test").outputRef}`));
  const [finding] = f.row("test").findings;
  assert.ok(finding!.output!.length <= 4_000);

  writeFileSync(join(f.repo, "app.txt"), "three\n");
  await submit(f, "Fixed.");
  assert.deepEqual([f.run().round, ...told(f)], [2, "passed", 0, true]);
});

test("output beyond 64 KB keeps its end, and secrets are taken out", async () => {
  const f = await commanded(sh('i=0; while [ $i -lt 3000 ]; do echo "0123456789012345678901234567890123456789 $i"; i=$((i+1)); done; echo "' + URL_WITH_PASSWORD + '"; exit 3'));
  await submit(f);
  assert.ok(Buffer.byteLength(outputOf(f)) <= 64 * 1_024);
  assert.ok(Buffer.byteLength(outputOf(f)) > 60 * 1_024);
  assert.ok(outputOf(f).includes(" 2999\n"));
  assert.match(outputOf(f), /https:\/\/\[redacted\]/);
  assert.ok(!outputOf(f).includes(PLANTED) && !findings(f).includes(PLANTED));
  assert.equal(f.row("test").exitCode, 3);
});

test("timed out: it failed, with what it printed until then", async () => {
  const f = await commanded(sh("echo waiting for the server; sleep 60"), { timeoutMs: 1_500 });
  await submit(f);
  assert.deepEqual(told(f), ["failed", null, false]);
  assert.match(findings(f), /didn't finish within 2 seconds/);
  assert.match(findings(f), /waiting for the server/);
  assert.equal(f.row("test").process, null, "nothing of it is left");
});

test("killed: it runs once more, and then it failed", async () => {
  const f = await commanded(sh("echo ran >> ran.log; kill -9 $$"));
  await submit(f);
  assert.deepEqual(told(f), ["failed", null, false]);
  assert.equal(readFileSync(join(f.repo, "ran.log"), "utf8"), "ran\nran\n");
  assert.match(findings(f), /couldn't run to its end/);
  assert.match(findings(f), /killed by SIGKILL/);
  assert.doesNotMatch(findings(f), /\.\./, "on a Mac the reason is whole sentences already");
});

test("killed once: the second try counts, and both together are one run", async () => {
  const f = await commanded(sh("test -f again || { touch again; kill -9 $$; }; echo fine"), { maxRuns: 1 });
  await submit(f);
  assert.deepEqual(told(f), ["passed", 0, true]);
});

test("couldn't start: a file that isn't a program is tried twice and then failed, without using a run", async () => {
  const f = await commanded(["./app.txt"], { maxRuns: 1 });
  await submit(f);
  assert.deepEqual(told(f), ["failed", null, false]);
  f.setCommand("test", sh("echo fine"), { maxRuns: 1 });
  await submit(f, "Again.");
  assert.deepEqual(told(f), ["passed", 0, true]);
});

test("no Command set: skipped with a note, also on Block", async () => {
  for (const over of [{}, BLOCK]) {
    const f = await commanded(null, over);
    await submit(f);
    assert.deepEqual(told(f), ["skipped", null, true]);
    assert.equal(f.row("test").note, "No Command is set for this repository.");
    f.judges.pass("Ann");
    assert.equal(f.run().result, "passed_with_notes");
    assert.deepEqual(f.run().notes, ["Test Command was skipped. No Command is set for this repository."]);
    assert.equal(f.v2.run.details(f.run().id)!.sentence, "Passed with notes after round 1.", "it isn't said to have passed");
  }
});

const CANT: Array<{ name: string; argv: string[]; prepare: (f: V2Fixture) => void; says: RegExp; settle: (f: V2Fixture) => void }> = [
  {
    name: "Commands are switched off", argv: sh("echo fine"), prepare: () => patchWorkflowPolicy({ checksEnabled: false }),
    says: /switched off/, settle: () => patchWorkflowPolicy({ checksEnabled: true }),
  },
  {
    name: "the repository isn't trusted", argv: sh("echo fine"), prepare: () => patchWorkflowPolicy({ repoAllowlist: [] }),
    says: /allowlist/, settle: (f) => patchWorkflowPolicy({ repoAllowlist: [f.repo] }),
  },
  {
    name: "the tool isn't there", argv: ["no-such-tool-anywhere"], prepare: () => {},
    says: /`no-such-tool-anywhere` wasn't found/, settle: (f) => f.setCommand("test", sh("echo fine"), BLOCK),
  },
];

for (const { name, argv, prepare, says, settle } of CANT) {
  test(`${name}: Skip goes on with a note, Block asks you and Try again runs it`, async () => {
    const skips = await commanded(argv);
    prepare(skips);
    await submit(skips);
    assert.deepEqual(told(skips), ["skipped", null, true]);
    assert.match(skips.row("test").note!, says);
    settle(skips);

    const asks = await commanded(argv, BLOCK);
    prepare(asks);
    await submit(asks);
    assert.deepEqual([asks.run().state, asks.run().cardKind, asks.judges.open], ["asking", "command_cant_run", []]);
    assert.match(asks.card()!.body, says);
    settle(asks);
    await asks.choose("try_again");
    await pass(asks, 6_000);
    assert.deepEqual([asks.run().state, ...told(asks)], ["judging", "passed", 0, true]);
  });
}

test("the card's Skip leaves the Command out for the whole run, and Stop ends the run", async () => {
  const f = await commanded(["no-such-tool-anywhere"], BLOCK);
  await submit(f);
  await f.choose("skip");
  assert.deepEqual(told(f), ["skipped", null, true]);
  await sendBack(f);
  await submit(f, "Fixed.");
  assert.deepEqual([f.run().state, f.run().round, f.judges.open], ["judging", 2, ["Ann"]], "the next round doesn't ask again");
  f.judges.pass("Ann");
  assert.deepEqual(f.run().notes, ["Test Command: You skipped it for this run."]);

  const stopped = await commanded(["no-such-tool-anywhere"], BLOCK);
  await submit(stopped);
  await stopped.choose("stop");
  assert.equal(stopped.run().state, "stopped");
});

test("runs used up on Skip: the round goes on with a note", async () => {
  const f = await commanded(sh("echo ran >> ran.log; echo all good"), { maxRuns: 1 });
  await submit(f);
  await sendBack(f);
  await submit(f, "Fixed.");
  assert.deepEqual(told(f), ["skipped", null, true]);
  assert.equal(f.row("test").note, "It already ran once in this run, and one run is allowed.");
  assert.equal(readFileSync(join(f.repo, "ran.log"), "utf8"), "ran\n");
});

test("the judges read every Command of the round, and what one said earlier when it isn't run again", async () => {
  const prompts: string[] = [];
  let verdict = "fail";
  let judge!: ReturnType<typeof createJudge>;
  const f = await commanded(sh("echo all good"), { maxRuns: 1 }, {
    realJudge: ({ store, files }) => judge = createJudge({
      store, files, evidence: new V2Evidence(store, files), schedule: createReviewScheduler(),
      runner: () => ({
        id: "claude", label: "Claude", sandbox: null,
        run: async (prompt: string) => {
          prompts.push(prompt);
          return JSON.stringify({ verdict, summary: "Said.", requestedChanges: verdict === "fail" ? [{ title: "Fix", rationale: "Because." }] : [] });
        },
      }) as unknown as LlmRunner,
    }),
  });
  const commands = (prompt: string) => /# This round's Commands\n([^]*?)\n\n# /.exec(prompt)![1]!;
  await submit(f);
  await judge.settled();
  await f.pass(11_000);
  assert.match(commands(prompts[0]!), /Test Command: passed, exit code 0\n`sh -c "echo all good"` passed after [^\n]*\nall good/);
  verdict = "pass";
  await submit(f, "Fixed.");
  await judge.settled();
  assert.match(commands(prompts[1]!), /Test Command: passed, not run again since round 1, exit code 0\nIt already ran once in this run, and one run is allowed\.\n.*\nall good/);
  assert.equal(f.run().result, "passed_with_notes");
});

test("runs used up on Block: Try again allows exactly one more", async () => {
  const f = await commanded(sh("echo ran >> ran.log"), { maxRuns: 1, ...BLOCK });
  await submit(f);
  for (const [round, runs] of [[2, 2], [3, 3]] as const) {
    await sendBack(f);
    await submit(f, "Fixed.");
    assert.deepEqual([f.run().state, f.run().round], ["asking", round]);
    assert.match(f.card()!.body, /already ran .* in this run, and one run is allowed/);
    await f.choose("try_again");
    await pass(f, 6_000);
    assert.deepEqual(told(f), ["passed", 0, true]);
    assert.equal(readFileSync(join(f.repo, "ran.log"), "utf8"), "ran\n".repeat(runs));
  }
});

test("Commands of one run take turns, even in one stage", async () => {
  const f = await createV2Fixture({ stages: [[check("test"), check("lint")]] });
  const alone = sh("mkdir busy || exit 9; sleep 0.3; rmdir busy; echo done");
  f.setCommand("test", alone);
  f.setCommand("lint", alone);
  writeFileSync(join(f.repo, "app.txt"), "two\n");
  f.bind();
  await submit(f);
  assert.deepEqual([f.row("test").outcome, f.row("lint").outcome, f.run().result], ["passed", "passed", "passed"]);
});

test("two repositories: each changed one is run in turn, together they are one run, and one failure fails it", async () => {
  const f = await commanded(sh("basename $PWD; ! grep -q broken *.txt"), { maxRuns: 2 });
  const other = secondRepo(f);
  writeFileSync(join(other, "lib.txt"), "broken\n");
  await submit(f);
  const row = f.row("test");
  assert.equal(row.outcome, "failed");
  assert.deepEqual((row.parts as { repos: Array<{ repoName: string; outcome: string }> }).repos.map((part) => [part.repoName, part.outcome]), [["app", "passed"], ["library", "failed"]]);
  assert.match(findings(f), /exited 1 in library/);
  assert.match(outputOf(f), /== app: [^]*\napp\n[^]*== library: [^]*\nlibrary\n/);

  writeFileSync(join(other, "lib.txt"), "fixed\n");
  await submit(f, "Fixed.");
  assert.deepEqual(told(f), ["passed", 0, true], "the first round used one run, not two");
});

test("two repositories: what is kept of their output fits the limit in bytes, with the end of each", async () => {
  const f = await commanded([process.execPath, "-e", "process.stdout.write('\u20ac'.repeat(40_000) + require('node:path').basename(process.cwd()))"]);
  secondRepo(f);
  await submit(f);
  const kept = f.v2.files.read(f.row("test").outputRef)!;
  assert.ok(kept.length <= 64 * 1_024 && kept.length > 60 * 1_024, `${kept.length} bytes`);
  assert.match(kept.toString("utf8"), /^== app: [^]*\n\u20ac+app\n\n== library: [^]*\n\u20ac+library\n$/, "whole characters only");
});

test("two repositories: what the first left running is ended before the second starts, or a note says that it wasn't", async () => {
  for (const ends of [true, false]) {
    const f = await commanded(sh("echo fine"));
    secondRepo(f);
    const { processes } = f.v2;
    const order: string[] = [];
    const real = f.v2.run.deps.members.command!;
    f.v2.run.deps.members.command = createCommand({
      store: f.store, files: f.v2.files, processes, schedule: (work) => work(), command: () => f.library.get("test"),
      codeRabbit: async () => null, inspector: async () => null,
      run: (async ({ attemptId, leasePath }: Parameters<typeof runSupervisedCheck>[0]) => {
        order.push(`${basename(leasePath)} ${processes.recorded(attemptId) ? "beside" : "alone"}`);
        if (order.length === 1) processes.record(attemptId, 1, "left");
        return { result: { kind: "exited", exitCode: 0, output: "", truncatedBytes: 0 }, emptiness: "not-empty", supervisor: { pid: 1, startTimeTicks: "left" } };
      }) as unknown as typeof runSupervisedCheck,
    });
    const gone = processes.gone.bind(processes);
    processes.gone = async (rowId) => {
      if (ends) processes.clear(rowId);
      return ends || !processes.recorded(rowId);
    };
    try {
      await submit(f);
    } finally {
      processes.gone = gone;
      processes.clear(f.row("test").id);
      f.v2.run.deps.members.command = real;
    }
    assert.deepEqual(order, [`${basename(f.repo)} alone`, `library ${ends ? "alone" : "beside"}`]);
    assert.equal(f.row("test").outcome, "passed");
    if (ends) assert.equal(f.row("test").note, null);
    else assert.match(f.row("test").note!, /was still running after two minutes/);
  }
});

test("output that can't be stored loses neither the result nor that it ran", async (context) => {
  context.mock.method(console, "error", () => {});
  const f = await commanded(sh("echo ran >> ran.log; echo planted output; exit 3"), { maxRuns: 1 });
  const write = f.v2.files.write.bind(f.v2.files);
  f.v2.files.write = (data) => {
    if (data.includes("planted output")) throw new Error("ENOSPC");
    return write(data);
  };
  try {
    await submit(f);
    assert.deepEqual(told(f), ["failed", 3, false]);
    assert.match(findings(f), /exited 3[^]*planted output/, "the session still gets the end of it");
    assert.match(f.row("test").note!, /couldn't be saved/);
    await submit(f, "Fixed.");
    assert.match(f.row("test").note!, /It already ran once in this run, and one run is allowed/);
    assert.equal(readFileSync(join(f.repo, "ran.log"), "utf8"), "ran\n");
  } finally {
    f.v2.files.write = write;
  }
});

test("two repositories: one without a change isn't run, and one without trust is a note", async () => {
  const quiet = await commanded(sh("basename $PWD"));
  secondRepo(quiet, true);
  await submit(quiet);
  assert.equal(outputOf(quiet), "app\n");

  const untrusted = await commanded(sh("basename $PWD"));
  secondRepo(untrusted);
  patchWorkflowPolicy({ repoAllowlist: [untrusted.repo] });
  await submit(untrusted);
  assert.deepEqual(told(untrusted), ["passed", 0, true]);
  assert.match(untrusted.row("test").note!, /^Test Command didn't run in library: This repository is not on the workflow allowlist/);
});

test("two repositories: Block asks about the one that can't run, after the other has", async () => {
  const f = await commanded(sh("basename $PWD"), BLOCK);
  secondRepo(f);
  patchWorkflowPolicy({ repoAllowlist: [f.repo] });
  await submit(f);
  assert.equal(f.run().state, "asking");
  assert.match(f.card()!.body, /allowlist.*\(library\)/);
});

test("a repository's own Command, also for one of its folders, wins over the default", async () => {
  const f = await commanded(sh("echo default"));
  mkdirSync(join(f.repo, "web"));
  writeFileSync(join(f.repo, "web", "page.txt"), "new\n");
  f.setCommand("test", sh("echo default"), { overrides: [{ repoRoot: f.repo, command: sh("echo own") }] });
  await submit(f);
  assert.equal(outputOf(f), "own\n");
});

test("stopping the run, or switching the Command off, ends its process", async () => {
  for (const end of ["stop", "off"] as const) {
    const f = await commanded(sh("echo $$ > pid; sleep 60"));
    await f.submit();
    const pid = await pidOf(f);
    if (end === "stop") f.v2.cancel(f.run().id);
    else f.v2.run.setMember(f.run(), "test", false);
    await (f.v2.run.deps.members.command as ReturnType<typeof createCommand>).settled();
    assert.equal(alive(pid), false, end);
    assert.equal(f.row("test").outcome, "skipped");
    assert.equal(f.run().state, end === "stop" ? "stopped" : "judging");
  }
});

test("a run whose Command breaks inside Mission Control goes on with a note", async () => {
  const f = await commanded(sh("echo fine"));
  const real = f.v2.run.deps.members.command!;
  const store = f.store;
  f.v2.run.deps.members.command = createCommand({
    store, files: f.v2.files, processes: f.v2.processes, schedule: (work) => work(), command: () => f.library.get("test"),
    codeRabbit: async () => null, inspector: async () => null, run: (async () => { throw new Error("no more file handles"); }) as typeof runSupervisedCheck,
  });
  const quiet = console.error;
  console.error = () => {};
  try {
    await submit(f);
  } finally {
    console.error = quiet;
    f.v2.run.deps.members.command = real;
  }
  assert.deepEqual(told(f), ["skipped", null, true]);
  assert.match(f.row("test").note!, /no more file handles/);
});

test("the goal's workflow: tests and lint, then a judge, from fail over repair to pass", async () => {
  const f = await createV2Fixture({ stages: [[check("test"), check("lint")], ["Ann"]] });
  f.setCommand("test", sh("grep -q good app.txt"), { maxRuns: 2 });
  f.setCommand("lint", sh("test -f app.txt"), { maxRuns: 2 });
  writeFileSync(join(f.repo, "app.txt"), "bad\n");
  f.bind();
  await submit(f);
  assert.deepEqual([f.run().state, f.row("test").outcome, f.row("lint").outcome, f.judges.asked], ["working", "failed", "passed", []]);
  writeFileSync(join(f.repo, "app.txt"), "good\n");
  await submit(f, "Fixed.");
  assert.deepEqual([f.row("test").outcome, f.row("lint").outcome, f.judges.open], ["passed", "passed", ["Ann"]]);
  f.judges.pass("Ann");
  assert.deepEqual([f.run().result, f.run().notes], ["passed", []]);
});

test("with the preview switched off, a run that is open still runs its Commands to the end, also after a restart", async () => {
  const f = await commanded(sh("grep -q good app.txt"), { maxRuns: 2 });
  await submit(f);
  assert.deepEqual([f.run().state, f.row("test").outcome], ["working", "failed"]);
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled: false });
  try {
    // The fixture's own start turns nothing on, so the next daemon begins with the preview off too.
    await f.restart(true);
    await f.pass(0);
    assert.equal(featureEnabled(WORKFLOWS_V2_FLAG_ID), false);
    writeFileSync(join(f.repo, "app.txt"), "good\n");
    await submit(f, "Fixed.");
    assert.deepEqual([f.run().round, ...told(f)], [2, "passed", 0, true]);
    f.judges.pass("Ann");
    assert.equal(f.run().result, "passed");
  } finally {
    applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled: true });
  }
});

test("retention lets go of the output, and the result stays", async () => {
  const f = await commanded(sh("echo fine"));
  await submit(f);
  f.judges.pass("Ann");
  const ref = f.row("test").outputRef!;
  f.later(40 * 24 * 60 * 60 * 1_000);
  await cleanUp(f.v2.run, f.v2.files, { mode: "saved", limits: { rawEvidenceDays: 14, completedRunDays: 90, maxCompletedRuns: 0 } } as unknown as Parameters<typeof cleanUp>[2]);
  assert.deepEqual([f.row("test").outcome, f.row("test").outputRef, f.v2.files.read(ref)], ["passed", null, null]);
});

// ---- the session's tools ----

function tools(f: V2Fixture) {
  const release = maintainScoutSessionCredentials(f.registry);
  const app = new Hono();
  registerWorkflowMcpRoutes(app, f.registry, () => null, () => f.library, () => f.reviews, () => f.v2);
  const credential = readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(f.session().id)}`), "utf8").trim();
  const call = async (path: string, body: object) => {
    const response = await app.request(`http://localhost/mcp/workflows/${path}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-harness-token": ensureToken(), [SCOUT_SUBMISSION_CREDENTIAL_HEADER]: credential },
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { call, release };
}

test("read_workflow_command_output pages through a V2 Command's output", async () => {
  const f = await commanded(sh('i=0; while [ $i -lt 500 ]; do echo "zeile $i äöü"; i=$((i+1)); done; exit 1'));
  await submit(f);
  const { call, release } = tools(f);
  try {
    const run = await call("read", { runId: f.run().id });
    const [command] = run.body.commands;
    assert.deepEqual([command.name, command.round, command.outcome, command.exitCode], ["Test Command", 1, "failed", 1]);
    const ids = { runId: f.run().id, attemptId: command.attemptId, artifactId: command.artifactId };
    let text = "";
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: { status: number; body: Record<string, any> } = await call("read-command-output", { ...ids, limit: 1_001, ...(cursor ? { cursor } : {}) });
      assert.equal(page.status, 200);
      text += page.body.text;
      cursor = page.body.nextCursor;
      pages += 1;
    } while (cursor);
    assert.equal(text, outputOf(f));
    assert.ok(pages > 5);
    assert.equal((await call("read-command-output", { ...ids, artifactId: "f".repeat(64) })).status, 404);
  } finally {
    release();
  }
});

test("configure_workflow_command: a default this repository doesn't have is replaced once you agree, and its run doesn't count", async () => {
  const f = await commanded(["make", "test"], { maxRuns: 1 });
  await submit(f);
  assert.equal(f.row("test").outcome, "failed");
  assert.match(findings(f), /doesn't seem to have what the Command runs/);
  assert.match(findings(f), new RegExp(`configure_workflow_command. with runId "${f.run().id}", slot "test"`));
  const { call, release } = tools(f);
  try {
    const input = { runId: f.run().id, slot: "test", command: sh("echo own tests") };
    const asked = await call("configure-command", input);
    assert.deepEqual([asked.status, asked.body.code], [403, "unconfirmed"]);
    f.reviews.resolve(asked.body.confirmationReviewId, "answer", "Answered", "human", [
      { decisionId: asked.body.confirmation.decision.id, selected: ["configure"], other: null },
    ]);
    const done = await call("configure-command", input);
    assert.deepEqual([done.status, done.body.repoRoot, done.body.forgivenRuns], [200, f.repo, 1]);
    assert.match(done.body.next, /submit_work/);
    assert.deepEqual(f.library.get("test")!.defaultCommand, ["make", "test"], "the default stays");
    await submit(f, "Set the right Command.");
    assert.deepEqual([f.run().round, ...told(f)], [2, "passed", 0, true]);
    assert.equal(outputOf(f), "own tests\n");
  } finally {
    release();
  }
});

// ---- helpers for processes ----

async function pidOf(f: V2Fixture): Promise<number> {
  const file = join(f.repo, "pid");
  for (let tries = 0; tries < 200; tries += 1) {
    const pid = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
    if (pid > 0) return pid;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("the Command never started");
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
