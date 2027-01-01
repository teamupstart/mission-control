import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";
import { createV2Fixture, type V2Fixture } from "./helpers/workflow-v2.ts";

const home = tempDir("mission-workflow-v2-engine-");
process.env.MISSION_HOME = home;

const { closeDb } = await import("../src/server/db.ts");
const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { REPEATED } = await import("../src/server/workflows-v2/instructions.ts");

const fixture = createV2Fixture;
after(async () => {
  await (await fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const git = (repo: string, ...args: string[]): string => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

/** Submit, and let the round's copy be taken. */
async function submitted(f: V2Fixture, summary?: string): Promise<void> {
  await f.submit(summary);
  assert.equal(f.run().state, "judging");
}

test("a loop: fail, one message with every finding, repair, pass", async () => {
  const f = await fixture();
  const binding = f.bind();
  const first = await f.submit("I changed app.txt.");
  assert.match(first.message, /Round 1 is being reviewed\. End your turn now\./);
  assert.deepEqual(f.judges.open, ["Ann", "Bob"]);

  f.judges.fail("Ann");
  assert.equal(f.run().state, "judging", "the stage waits for its other judge");
  f.judges.fail("Bob");
  assert.equal(f.run().state, "working");
  assert.equal(f.typed.length, 0, "nothing is typed before the session has settled");

  await f.pass();
  assert.equal(f.typed.length, 1);
  assert.match(f.typed[0]!, new RegExp(`^\\[Mission Control review ${f.run().id}, round 1\\]`));
  for (const text of ["Fix Ann", "Ann says why.", "Fix Bob", "submit_work"]) assert.ok(f.typed[0]!.includes(text), text);

  await submitted(f, "Repaired.");
  assert.equal(f.run().round, 2);
  f.judges.pass("Ann", "Bob");
  const run = f.run();
  assert.deepEqual([run.state, run.result, run.round], ["finished", "passed", 2]);
  assert.equal(f.v2.ownership(f.noteKey)?.state, "paused", "a finished run lets go of the session");
  assert.equal(f.v2.runs()[0]!.label, "Passed");
  assert.equal(binding.id, f.v2.bindings()[0]!.id);
});

test("judges get the work as it was when the round started", async () => {
  const f = await fixture({ stages: [["Ann"], ["Bob"]] });
  f.bind();
  writeFileSync(join(f.repo, "app.txt"), "two\n");
  writeFileSync(join(f.repo, "new.txt"), "untracked\n");
  const head = git(f.repo, "rev-parse", "HEAD");
  await submitted(f);
  const copy = f.judges.rounds[0]!.round.copies[0]!.repos[0]!;
  assert.deepEqual(copy.files.map((file) => file.path).sort(), ["app.txt", "new.txt"]);
  assert.equal(git(f.repo, "rev-parse", "HEAD"), head, "the branch isn't touched");
  assert.equal(git(f.repo, "diff", "--cached", "--name-only"), "", "the index isn't touched");

  // The session edits, commits, amends and merges while the round goes on.
  writeFileSync(join(f.repo, "app.txt"), "three\n");
  git(f.repo, "add", "-A");
  git(f.repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "later");
  git(f.repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--amend", "-m", "amended");
  await f.pass();
  f.judges.pass("Ann");
  assert.deepEqual(f.judges.open, ["Bob"]);
  const later = f.judges.rounds[1]!.round.copies;
  assert.equal(later.length, 1);
  assert.deepEqual(later[0]!.repos[0], copy);
  assert.equal(git(f.repo, "show", `${copy.commit}:app.txt`), "two");
  assert.equal(git(f.repo, "rev-parse", `refs/mission-control/workflows-v2/${copy.commit}`), copy.commit);
});

test("a judge that passed is kept with Judge passes on, and asked again with it off", async () => {
  for (const skipPassedJudges of [true, false]) {
    patchWorkflowPolicy({ skipPassedJudges });
    const f = await fixture();
    f.bind();
    await submitted(f);
    f.judges.pass("Ann");
    f.judges.fail("Bob");
    await f.pass();
    await submitted(f);
    assert.deepEqual(f.judges.open, skipPassedJudges ? ["Bob"] : ["Ann", "Bob"]);
    f.judges.pass(...f.judges.open);
    assert.equal(f.run().result, "passed");
    const ann = f.store.resultsOf(f.run().id).filter((row) => f.run().members[row.nodeId]!.name === "Ann").at(-1)!;
    assert.equal(ann.reusedRound, skipPassedJudges ? 1 : null);
  }
  patchWorkflowPolicy({ skipPassedJudges: true });
});

test("a submission is understood in every state", async () => {
  const f = await fixture({ stages: [["Ann"]], repairRounds: 0 });
  assert.deepEqual(await f.submit(), { message: "Not bound.", runId: null, round: null, evidence: [] });
  f.bind();
  const command = (name: string) => [{ command: name, exitCode: 0, output: "ok", caption: name }];

  await submitted(f);
  const judging = await f.submit("again", command("a"));
  assert.match(judging.message, /Round 1 is still being reviewed\. Your evidence is kept for the next round/);
  assert.equal(f.run().round, 1);
  assert.equal(f.store.evidenceOf(f.run().bindingId)[0]!.round, null);

  f.judges.fail("Ann");
  assert.equal(f.run().state, "asking");
  assert.match((await f.submit("again", command("b"))).message, /waiting for the operator's decision/);
  await f.choose("rounds_5");
  assert.equal(f.run().state, "working");

  // The findings are still waiting to be typed, so the reply is where the session gets them.
  const early = await f.submit("again");
  assert.match(early.findings!, /Fix Ann/);
  assert.equal(f.run().round, 1);
  await f.pass();
  assert.equal(f.typed.length, 0, "what the reply carried isn't typed as well");

  await submitted(f);
  assert.equal(f.run().round, 2);
  assert.deepEqual(f.store.evidenceOf(f.run().bindingId).map((row) => row.round), [2, 2]);
  f.judges.pass("Ann");
  assert.match((await f.submit("more", command("c"))).message, /finished: Passed\. Your evidence is kept\. The operator can start another review with Review again/);
  assert.equal(f.store.allRuns().length, 1);
});

test("a workflow you start by hand keeps the submission until you do", async () => {
  const f = await fixture({ stages: [["Ann"]], defaults: { triggerMode: "manual" } });
  const binding = f.bind();
  const reply = await f.submit("Ready.");
  assert.match(reply.message, /Your work is saved\. The operator starts/);
  assert.equal(f.store.allRuns().length, 0);
  assert.equal(await f.v2.mergeGate("o/r#1"), "none");
  const row = f.store.bindings.get(binding.id)!;
  assert.equal(row.pendingSubmission?.summary, "Ready.");
  f.v2.run.startRound(row, "operator", row.pendingSubmission!.summary);
  await f.settled();
  assert.deepEqual(f.judges.open, ["Ann"]);
  assert.equal(f.store.bindings.get(binding.id)!.pendingSubmission, null);
});

test("with preview delivery nothing is typed, and the run holds the text to copy", async () => {
  const f = await fixture({ stages: [["Ann"]] });
  f.bind({ deliveryMode: "preview" });
  await submitted(f);
  f.judges.fail("Ann");
  await f.pass();
  await f.pass();
  assert.equal(f.typed.length, 0);
  const details = f.v2.run.details(f.run().id)!;
  assert.ok(details.messages.some((message) => message.state === "preview" && message.text.includes("Fix Ann")));
  await submitted(f);
  assert.equal(f.run().round, 2);
});

test("findings that wait are shown instead of typed once live delivery is switched off", async () => {
  const waiting = async () => {
    const f = await fixture({ stages: [["Ann"]] });
    const binding = f.bind();
    await submitted(f);
    f.judges.fail("Ann");
    assert.equal(f.store.messages.all("kind = 'findings'")[0]!.state, "waiting");
    return { f, binding };
  };
  const switchedOff: Array<[string, (f: V2Fixture, bindingId: string) => void]> = [
    ["the binding's delivery", (f, id) => { assert.ok(f.v2.updateBinding(id, { deliveryMode: "preview" }).ok); }],
    ["Live delivery in Settings", () => { patchWorkflowPolicy({ liveEnabled: false }); }],
    ["this repository's trust", () => { patchWorkflowPolicy({ repoAllowlist: [] }); }],
  ];
  for (const [what, off] of switchedOff) {
    const { f, binding } = await waiting();
    off(f, binding.id);
    await f.pass();
    assert.deepEqual(f.typed, [], what);
    const details = f.v2.run.details(f.run().id)!;
    assert.equal(details.waiting?.for, "preview_delivery", what);
    assert.ok(details.messages.some((message) => message.state === "preview" && message.text.includes("Fix Ann")), what);
  }

  // While the session is gone its repository isn't known, so the findings wait for it.
  const { f: gone } = await waiting();
  gone.store.bindings.update(gone.store.activeBindings()[0]!.id, { sessionId: "gone", sessionCwd: "/a/worktree" });
  await gone.pass();
  assert.equal(gone.store.messages.all("kind = 'findings'")[0]!.state, "waiting");

  // Switched off between the decision to type and the first key.
  const { f, binding } = await waiting();
  f.terminal.before = () => { f.store.bindings.update(binding.id, { deliveryMode: "preview" }); };
  await f.pass();
  assert.deepEqual(f.typed, []);
  await f.pass();
  assert.equal(f.store.messages.all("kind = 'findings'")[0]!.state, "preview");
});

test("the card names the judges this round never reached, and none you switched off", async () => {
  const f = await fixture({ stages: [["Ann"], ["Bob", "Cat"]], repairRounds: 1 });
  f.bind();
  await submitted(f);
  f.judges.pass("Ann");
  f.judges.fail("Bob");
  f.judges.fail("Cat");
  const run = f.run();
  f.store.runs.update(run.id, { members: { ...run.members, Cat: { ...run.members.Cat!, off: true }, Ann: { ...run.members.Ann!, recheck: true } } });
  await f.pass();
  await submitted(f, "Repaired.");
  f.judges.fail("Ann");
  // Bob reviewed round 1, not this repair.
  assert.match(f.card()!.body ?? "", /\*\*Not run in this round:\*\* Bob\. If you accept/);
});

test("both cards: every choice does what it says", async () => {
  // A judge's own limit asks first. More rounds raise that limit only.
  const f = await fixture({ stages: [["Ann"]], defaults: { maxRepairRounds: 20, judgeRepairPolicy: { maxRounds: 1, exhaustion: "pause" } } });
  f.bind();
  const again = async () => {
    await f.pass();
    await submitted(f);
    f.judges.fail("Ann");
  };
  await submitted(f);
  f.judges.fail("Ann");
  await again();
  assert.equal(f.run().cardKind, "judge_limit");
  assert.equal(f.card()!.status, "pending");
  assert.match(f.card()!.body, /Ann has sent the work back 2 times/);
  assert.equal(f.answer("rounds_5", undefined, "foreman").kind, "refused");
  await f.choose("rounds_5", "Look at the second line only.");
  assert.equal(Object.values(f.run().members)[0]!.limit, 6);
  assert.equal(f.run().extraRounds, 0);
  await f.pass();
  assert.ok(f.typed.at(-1)!.includes("Look at the second line only."), "your note goes with the findings");
  for (let count = 0; count < 5; count += 1) await again();
  assert.equal(f.run().cardKind, "judge_limit");
  await f.choose("switch_off");
  assert.deepEqual([f.run().state, f.run().result], ["finished", "passed_with_notes"]);
  assert.ok(f.run().notes.length > 0);

  const usedUp = async () => {
    const g = await fixture({ stages: [["Ann"], ["Bob"]], repairRounds: 0 });
    g.bind();
    await submitted(g);
    g.judges.fail("Ann");
    assert.equal(g.run().cardKind, "rounds_used_up");
    assert.match(g.card()!.body, /Not run in this round:\*\* Bob/);
    return g;
  };
  const accepted = await usedUp();
  await accepted.choose("accept");
  assert.deepEqual([accepted.run().state, accepted.run().result], ["finished", "accepted"]);
  assert.equal(accepted.card()?.status ?? "gone", "gone");
  const stopped = await usedUp();
  await stopped.choose("stop");
  assert.equal(stopped.run().state, "stopped");
  assert.equal(stopped.v2.ownership(stopped.noteKey)?.state, "active", "a stopped run still keeps its session");
  const more = await usedUp();
  await more.choose("rounds_15");
  assert.deepEqual([more.run().state, more.run().extraRounds], ["working", 15]);
});

test("a card survives a restart and the end of its session", async () => {
  const f = await fixture({ stages: [["Ann"]], repairRounds: 0 });
  f.bind();
  await submitted(f);
  f.judges.fail("Ann");
  const id = f.card()!.id;
  await f.restart();
  assert.equal(f.card()!.id, id);
  f.registry.applyDiscovery([]);
  f.v2.bound.left(f.session()?.id ?? "");
  assert.equal(f.registry.getReview(id)?.status, "pending");
  assert.equal(f.run().state, "asking");
  await f.choose("accept");
  assert.equal(f.run().result, "accepted");
});

test("stopping a run closes its card and cancels its judges", async () => {
  const f = await fixture({ stages: [["Ann"]], repairRounds: 0 });
  f.bind();
  await submitted(f);
  assert.equal(f.v2.cancel(f.run().id).ok, true);
  assert.equal(f.judges.cancelled, 1);
  assert.equal(f.run().state, "stopped");
  assert.equal(f.v2.cancel(f.run().id).ok, true, "stopping twice is fine");
});

test("a restart loses nothing: the copy, the judge, the findings and the message", async () => {
  let hang = true;
  const f = await fixture({ stages: [["Ann"]] });
  const real = f.v2.run.deps.takeCopy;
  f.v2.run.deps.takeCopy = (input) => (hang ? new Promise(() => {}) : real(input));
  f.bind();
  const { submitWork } = await import("../src/server/workflows-v2/submit.ts");
  await submitWork(f.v2.run, f.session(), { summary: "Done." }, () => "");
  assert.deepEqual([f.run().state, f.run().waitKind], ["judging", "copy"]);
  hang = false;
  await f.restart();
  assert.deepEqual(f.judges.asked, ["Ann"], "the copy is taken again and the round goes on");

  await f.restart();
  assert.deepEqual(f.judges.asked, ["Ann"], "the judge is asked again");
  f.judges.fail("Ann");

  await f.restart();
  await f.pass();
  assert.equal(f.typed.length, 1, "the findings waited in the database");

  // Between the first key and the answer: nobody knows whether it arrived.
  f.store.messages.update(f.store.messagesOf(f.run().id)[0]!.id, { state: "sending" });
  const sending = f.store.messagesOf(f.run().id)[0]!;
  f.store.messages.update(sending.id, { anchor: { ...sending.anchor, deliveredAt: Date.now() } as typeof sending.anchor });
  await f.restart();
  await f.pass();
  assert.equal(f.store.messages.get(sending.id)!.state, "unsure");
  assert.equal(f.typed.length, 2, "nothing shows that it arrived, so it is sent once more");
  assert.ok(f.typed[1]!.startsWith(f.typed[0]!) && f.typed[1]!.endsWith(REPEATED));
  await f.pass(1_000);
  assert.equal(f.typed.length, 2);
  await submitted(f);
  assert.equal(f.run().round, 2);
});

test("a message of ours never becomes the request, even after a restart", async () => {
  const f = await fixture({ stages: [["Ann"]] });
  f.hook("UserPromptSubmit", "Make the button green.");
  f.hook("Stop");
  f.bind();
  await submitted(f);
  assert.match(f.judges.rounds[0]!.round.requestText, /Make the button green/);
  f.judges.fail("Ann");
  await f.pass();
  await f.restart();
  f.hook("UserPromptSubmit", f.typed[0]!);
  f.hook("Stop");
  assert.equal(f.registry.getGoal(f.session().id)?.prompt, "Make the button green.");
  await submitted(f);
  assert.ok(!f.judges.rounds.at(-1)!.round.requestText.includes("Mission Control review"));
});

test("a request that changes counts from the next round", async () => {
  const f = await fixture({ stages: [["Ann"], ["Bob"]] });
  f.hook("UserPromptSubmit", "Make the button green.");
  f.hook("Stop");
  f.bind();
  await submitted(f);
  f.hook("UserPromptSubmit", "Actually, make it blue.");
  f.hook("Stop");
  f.judges.pass("Ann");
  assert.ok(!f.judges.rounds.at(-1)!.round.requestText.includes("blue"));
  f.judges.fail("Bob");
  await f.pass();
  await submitted(f);
  assert.ok(f.judges.rounds.at(-1)!.round.requestText.includes("blue"));
});

test("a copy that can't be taken is tried again, and the run says so", async () => {
  const f = await fixture({ stages: [["Ann"]] });
  const real = f.v2.run.deps.takeCopy;
  let failures = 2;
  f.v2.run.deps.takeCopy = (input) => (failures-- > 0 ? Promise.reject(new Error("disk is full")) : real(input));
  f.bind();
  await f.submit();
  assert.deepEqual([f.run().state, f.run().waitKind], ["judging", "copy"]);
  assert.match(JSON.stringify(f.v2.run.details(f.run().id)), /disk is full/);
  await f.pass();
  await f.pass();
  assert.deepEqual(f.judges.open, ["Ann"]);
});

test("a judge that can't run is tried again until it can", async () => {
  const f = await fixture({ stages: [["Ann"]] });
  f.bind();
  await submitted(f);
  f.judges.answer("Ann", { is: "retry", at: Date.now() + 600_000, error: "out of usage" });
  assert.equal(f.run().state, "judging");
  assert.equal(f.store.resultsOf(f.run().id)[0]!.state, "retry");
  assert.match(JSON.stringify(f.v2.run.details(f.run().id)), /out of usage/);
});

test("one owner per conversation, and Foreman leaves a V2 session alone", async () => {
  const f = await fixture({ stages: [["Ann"]] });
  f.v2.setOtherEngineOwnershipCheck(() => true);
  assert.throws(() => f.bind(), /already has an active workflow binding/);
  f.v2.setOtherEngineOwnershipCheck(() => false);
  const binding = f.bind();
  assert.throws(() => f.bind(), /already has an active workflow binding/);
  const owner = f.v2.planOwner({ sessionId: f.session().id });
  assert.deepEqual(owner, {
    owner: "workflow", engine: "v2", bindingId: binding.id, workflowVersionId: f.workflow.versionId, triggerMode: "foreman_complete",
  });
  const claim = { completionKind: "drain", marker: "m", expectedWorkCycle: null, summary: "", evidenceFingerprint: "", expectedIntent: null } as const;
  assert.deepEqual(await f.v2.claimCompletion(f.session().id, claim), { claimed: true, runId: binding.id, submissionId: null, state: "already_claimed" });
  await submitted(f);
  assert.equal((await f.v2.claimCompletion(f.session().id, claim) as { runId: string }).runId, f.run().id);
  f.judges.pass("Ann");
  assert.deepEqual(await f.v2.claimCompletion(f.session().id, claim), { claimed: false, reason: "no_binding" });
  assert.deepEqual(f.v2.planOwner({ sessionId: f.session().id }), { owner: "skill" });
});

test("a task that ends stops the run, and a reset forgets all of it", async () => {
  const f = await fixture({ stages: [["Ann"]] });
  const binding = f.bind();
  await submitted(f);
  f.store.bindings.update(binding.id, { taskId: "task-1" });
  f.v2.bound.taskEnded({ id: "task-1", status: "done" });
  assert.deepEqual([f.run().state, f.run().endedReason], ["stopped", "Its task ended."]);
  assert.equal(f.v2.ownership(f.noteKey), null);

  const g = await fixture({ stages: [["Ann"]] });
  g.bind();
  await submitted(g);
  const { commit } = g.judges.rounds[0]!.round.copies[0]!.repos[0]!;
  g.v2.reset(g.noteKey, "apply");
  assert.equal(g.store.bindings.all("note_key = ?", g.noteKey).length, 0);
  await new Promise((done) => setTimeout(done, 200));
  assert.throws(() => git(g.repo, "rev-parse", "--verify", "-q", `refs/mission-control/workflows-v2/${commit}`));
});
