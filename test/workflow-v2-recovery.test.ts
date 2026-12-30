import assert from "node:assert/strict";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createV2Fixture, type V2Fixture, type V2FixtureOptions } from "./helpers/workflow-v2.ts";
import { PASSES, USAGE_LIMIT, boundV2, nextSession, sessionGone, taskOfV2, withProviders } from "./helpers/workflow-v2-trouble.ts";
import { tempDir } from "./temp-root.mjs";

// Every wait a run has, and what ends it (plan section 5), with a restart in the middle of each.

const home = tempDir("mission-workflow-v2-recovery-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { harnessUsageBlockedUntil, USAGE_EXHAUSTION_HOLD_MS } = await import("../src/server/harness/usage-windows.ts");
const { NO_SUMMARY, REPEATED } = await import("../src/server/workflows-v2/instructions.ts");
const { LAST_COMMIT_NOTE, NO_COPY_NOTE } = await import("../src/server/workflows-v2/copy.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const typed = (f: V2Fixture, line: string): string[] => f.typed.filter((text) => text.startsWith(`[Mission Control ${line} `));
const events = (f: V2Fixture): string[] => f.store.events.all("1 = 1 ORDER BY created_at, rowid").map((event) => event.kind);
/** What the dashboard was last told about the run. */
const told = (f: V2Fixture) => f.registry.workflowRunSummaries().find((run) => run.id === f.run().id)!;
const waiting = (f: V2Fixture) => f.v2.bindingSummaries()[0]!.waiting;
/** The session took a turn. */
const turn = (f: V2Fixture): void => { f.hook("UserPromptSubmit", f.typed.at(-1) ?? "Go."); f.hook("Stop"); };
/** Half of the time, a restart, and the other half. */
async function across(f: V2Fixture, ms: number): Promise<void> {
  await f.pass(ms / 2);
  await f.restart();
  await f.pass(ms / 2);
}
/** Round 1 has failed, and the session has its findings. */
async function repairing(options: V2FixtureOptions = {}): Promise<V2Fixture> {
  const f = await boundV2(options);
  await f.submit();
  f.judges.fail("Ann");
  await f.pass(11 * SECOND);
  assert.equal(typed(f, "review").length, 1);
  turn(f);
  return f;
}

// ---- the session to finish its work ----

test("a session that never submits is reminded once, and then submitted for", async () => {
  const f = await boundV2();
  assert.equal(waiting(f)!.for, "session_work");
  await f.pass(MINUTE);
  assert.equal(f.typed.length, 0, "it is left alone for two minutes");
  await f.restart();
  await f.pass(MINUTE + SECOND);
  assert.equal(typed(f, "reminder").length, 1);
  assert.match(f.typed[0]!, /call submit_work now with a summary[\s\S]*- Ann[\s\S]*report_awaiting or report_blocker/);
  turn(f);
  assert.match(waiting(f)!.text, /If it doesn't submit, Mission Control submits for it\./);
  await across(f, 2 * MINUTE + SECOND);
  assert.equal(f.typed.length, 1);
  assert.deepEqual([f.run().state, f.run().round], ["judging", 1]);
  const round = f.store.roundOf(f.run().id, 1)!;
  assert.deepEqual([round.startedBy, round.summary], ["mission_control", f.said.reply]);
  assert.deepEqual(f.judges.open, ["Ann"]);
});

test("the one reminder counts for the whole run, and a repair is submitted for without one", async () => {
  const f = await boundV2();
  await f.pass(2 * MINUTE + SECOND);
  turn(f);
  await f.pass(2 * MINUTE + SECOND);
  f.judges.fail("Ann");
  await f.pass(11 * SECOND);
  turn(f);
  f.said.reply = null;
  await across(f, 2 * MINUTE + SECOND);
  assert.equal(typed(f, "reminder").length, 1);
  assert.deepEqual([f.run().round, f.store.roundOf(f.run().id, 2)!.summary], [2, NO_SUMMARY]);
});

test("a reminder during a repair names the round, and submitting answers it", async () => {
  const f = await repairing();
  await f.pass(2 * MINUTE + SECOND);
  assert.match(typed(f, "reminder")[0]!, new RegExp(`changes for round 1 of [\\s\\S]*get_workflow_run with run id ${f.run().id}`));
  await f.submit("Repaired.");
  assert.deepEqual([f.run().round, f.store.roundOf(f.run().id, 2)!.startedBy], [2, "session"]);
});

test("nothing is submitted while there is nothing to review", async () => {
  const f = await createV2Fixture({ stages: [["Ann"]] });
  f.bind();
  await across(f, HOUR);
  await f.pass(HOUR);
  assert.deepEqual([f.typed.length, f.store.allRuns().length], [0, 0]);
  assert.match(waiting(f)!.text, /nothing to review yet/);
  writeFileSync(join(f.repo, "new.txt"), "here\n");
  turn(f);
  await f.pass(10 * MINUTE + SECOND);
  assert.equal(typed(f, "reminder").length, 1, "it is looked at again after each turn");
});

test("a manual start waits for you, before and after the session submits", async () => {
  const f = await createV2Fixture({ stages: [["Ann"]] });
  writeFileSync(join(f.repo, "app.txt"), "two\n");
  f.bind({ triggerMode: "manual" });
  await across(f, HOUR);
  assert.deepEqual([waiting(f)!.for, f.typed.length], ["manual_start", 0]);
  await f.submit();
  await across(f, HOUR);
  assert.deepEqual([waiting(f)!.for, f.store.allRuns().length], ["manual_start", 0]);
  assert.match(waiting(f)!.text, /The session has submitted its work/);
});

test("preview types nothing: the first round is submitted for, and its findings wait for you to pass them on", async () => {
  const f = await boundV2({ defaults: { deliveryMode: "preview" } });
  await f.pass(2 * MINUTE + SECOND);
  assert.deepEqual([f.typed.length, f.run().state], [0, "judging"], "there is no reminder to wait for");
  f.judges.fail("Ann");
  await across(f, HOUR);
  assert.deepEqual([f.run().waitKind, f.run().round, f.typed.length], ["preview_delivery", 1, 0]);
});

// ---- you, and what the session said it waits for ----

test("a question, a pause, a blocker and a declared wait each hold the reminder until they end", async () => {
  const cases: Array<{ wait: string; hold: (f: V2Fixture) => void; free: (f: V2Fixture) => void }> = [
    {
      wait: "session_question",
      hold: (f) => { f.reviews.create(f.session().id, "input", "Which colour?", "Pick one.", [{ id: "c", question: "Which?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }] as never, { waitMode: "message" }); },
      free: (f) => { 
        const closing = f.reviews.closeSuperseded(f.registry.pendingReviews(f.session().id)[0]!.id)!;
        closing.persist();
        closing.publish();
       },
    },
    {
      wait: "session_paused",
      hold: (f) => { f.registry.setSessionPause(f.session().id, { phase: "frozen", stopped: true } as never); },
      free: (f) => { f.registry.setSessionPause(f.session().id, null); },
    },
    {
      wait: "session_blocker",
      hold: (f) => { assert.ok(f.registry.reportBlocker(f.session().id, { kind: "person", reason: "A review", waitingOn: "Kim", resumeWhen: "Kim answers" } as never).ok); },
      free: (f) => { f.registry.clearBlocker(f.session().id, "human"); },
    },
    {
      wait: "session_wait",
      hold: (f) => { assert.ok(f.registry.reportAwaiting(f.session().id, { what: "a build", wakeSource: "command", expectedBy: Date.now() + 3 * HOUR, referenceUrl: null, details: null } as never).ok); },
      free: (f) => { f.registry.clearAwaiting(f.session().id, "session"); },
    },
  ];
  for (const { wait, hold, free } of cases) {
    const f = await boundV2();
    hold(f);
    await across(f, HOUR);
    assert.deepEqual([waiting(f)!.for, f.typed.length], [wait, 0], wait);
    free(f);
    await f.pass(10 * MINUTE + SECOND);
    assert.equal(typed(f, "reminder").length, 1, `${wait} is over`);
  }
});

test("a declared wait that nobody ends runs out by itself", async () => {
  const f = await boundV2();
  f.registry.reportAwaiting(f.session().id, { what: "a build", wakeSource: "command", expectedBy: Date.now() + HOUR, referenceUrl: null, details: null } as never);
  await across(f, 59 * MINUTE);
  assert.equal(f.typed.length, 0);
  await f.pass(2 * MINUTE);
  assert.equal(typed(f, "reminder").length, 1);
});

test("your own message and Stop keep it quiet for ten minutes", async () => {
  const f = await boundV2();
  f.hook("UserPromptSubmit", "Why is it blue?");
  f.hook("Stop");
  await across(f, 9 * MINUTE);
  assert.deepEqual([f.typed.length, waiting(f)!.for], [0, "session_work"]);
  assert.match(waiting(f)!.text, /You were the last to write to it/);
  f.registry.noteTurnStopped(f.session().id);
  await across(f, 9 * MINUTE);
  assert.equal(f.typed.length, 0);
  await f.pass(MINUTE + 2 * SECOND);
  assert.equal(typed(f, "reminder").length, 1);
});

test("what a task was launched with isn't a message from you, and what you write later is", async () => {
  const f = await boundV2();
  f.registry.upsertTask(taskOfV2(f, f.session().id));
  f.hook("UserPromptSubmit", "Make the button green.");
  f.hook("Stop");
  await f.pass(2 * MINUTE + SECOND);
  assert.equal(typed(f, "reminder").length, 1);
  f.hook("UserPromptSubmit", "Actually, make it blue.");
  f.hook("Stop");
  await f.pass(9 * MINUTE);
  assert.equal(f.store.allRuns().length, 0);
  await f.pass(MINUTE + SECOND);
  assert.equal(f.run().state, "judging");
});

test("a session whose turns can't be seen is never submitted for, and says so", async () => {
  const f = await boundV2();
  f.said.end = "unseen";
  await across(f, 5 * HOUR);
  assert.deepEqual([f.typed.length, f.store.allRuns().length, waiting(f)!.for], [0, 0, "session_unseen"]);
  await f.submit();
  assert.equal(f.run().state, "judging", "it can still submit itself");
});

test("an error after the look for changes stops nothing, and the next sweep goes on", async (context) => {
  const logged = context.mock.method(console, "error", () => {});
  let broken = false;
  const f = await boundV2({ parts: { tend: {
    hasWork: async () => { broken = true; return true; },
    turnEnd: () => { if (broken) throw new Error("unreadable"); return { failure: null, stopped: false, at: 0 }; },
  } } });
  await f.pass(2 * MINUTE + SECOND);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /could not be looked at/);
  assert.equal(f.typed.length, 0);
  broken = false;
  await f.pass(SECOND);
  assert.equal(typed(f, "reminder").length, 1);
});

// ---- a turn that failed ----

test("a failed turn is told to go on after ten minutes, then after longer and longer", async () => {
  const f = await repairing();
  f.said.end = { failure: { kind: "failed", message: "500" }, stopped: false, at: Date.now() } as never;
  await f.pass(SECOND);
  assert.deepEqual([f.run().waitKind, typed(f, "continue").length], ["failed_turn", 0]);
  await across(f, 9 * MINUTE);
  assert.equal(typed(f, "continue").length, 0);
  await f.pass(MINUTE);
  assert.equal(typed(f, "continue").length, 1);
  // It fails again and again.
  for (const gap of [20, 40, 80]) {
    f.hook("UserPromptSubmit", f.typed.at(-1)!);
    f.hook("Stop");
    f.said.end = { failure: { kind: "failed", message: "500" }, stopped: false, at: Date.now() } as never;
    const before = typed(f, "continue").length;
    await f.pass(SECOND);
    await across(f, (gap - 1) * MINUTE);
    assert.equal(typed(f, "continue").length, before, `not before ${gap} minutes`);
    await f.pass(2 * MINUTE);
    assert.equal(typed(f, "continue").length, before + 1, `after ${gap} minutes`);
  }
  assert.equal(new Set(typed(f, "continue")).size, 4, "no two of them are the same message");
  assert.equal(typed(f, "reminder").length, 0);
  // It works again, so it starts from the beginning.
  turn(f);
  f.said.end = { failure: null, stopped: false, at: Date.now() } as never;
  await f.pass(SECOND);
  assert.deepEqual([f.store.bindings.get(f.run().bindingId)!.continueTries, f.run().waitKind], [0, "session_work"]);
  await f.pass(2 * MINUTE + SECOND);
  assert.equal(typed(f, "reminder").length, 1);
});

test("a usage limit is over a minute after it resets, or sooner if it is lifted", async () => {
  let resets: number | null = null;
  const f = await repairing({ parts: { tend: { blockedUntil: () => resets } } });
  resets = Date.now() + 5 * HOUR;
  f.said.end = { failure: { kind: "exhausted", message: "limit" }, stopped: false, at: Date.now() } as never;
  await f.pass(SECOND);
  const { waiting: limit } = f.v2.run.details(f.run().id)!;
  assert.deepEqual([limit!.text, limit!.until], ["The session hit its usage limit. It is told to go on.", resets + MINUTE]);
  await across(f, 5 * HOUR);
  assert.equal(typed(f, "continue").length, 0);
  await f.pass(MINUTE);
  assert.equal(typed(f, "continue").length, 1);

  const lifted = await repairing({ parts: { tend: { blockedUntil: () => resets } } });
  resets = Date.now() + 5 * HOUR;
  lifted.said.end = { failure: { kind: "exhausted", message: "limit" }, stopped: false, at: Date.now() } as never;
  await lifted.pass(HOUR);
  resets = null;
  await lifted.pass(SECOND);
  await lifted.pass(MINUTE + SECOND);
  assert.equal(typed(lifted, "continue").length, 1);
});

test("a usage limit whose reset nobody knows is waited out for five hours", async () => {
  // The real reading of the account, which has nothing stored here. Null means that nothing blocks it.
  const f = await repairing({ parts: { tend: { blockedUntil: harnessUsageBlockedUntil } } });
  const at = Date.now();
  f.said.end = { failure: { kind: "exhausted", message: "limit" }, stopped: false, at } as never;
  await f.pass(SECOND);
  assert.equal(f.v2.run.details(f.run().id)!.waiting!.until, at + USAGE_EXHAUSTION_HOLD_MS + MINUTE);
  await across(f, 5 * HOUR);
  assert.equal(typed(f, "continue").length, 0);
  await f.pass(MINUTE);
  assert.equal(typed(f, "continue").length, 1);
});

test("a failure from before you pressed Stop isn't read from the transcript again", async () => {
  const f = await repairing();
  f.said.end = { failure: { kind: "failed", message: "500" }, stopped: false, at: Date.now() } as never;
  await f.pass(SECOND);
  assert.equal(f.run().waitKind, "failed_turn");
  f.registry.noteTurnStopped(f.session().id);
  await across(f, 9 * MINUTE);
  assert.deepEqual([f.run().waitKind, f.store.bindings.get(f.run().bindingId)!.turnFailure], ["session_work", null]);
  assert.equal(events(f).filter((kind) => kind === "turn_failed").length, 1);
  await f.pass(2 * MINUTE);
  assert.deepEqual([typed(f, "continue").length, typed(f, "reminder").length], [0, 1], "it is quiet after ten minutes, and reminded");
  // One that comes later counts.
  turn(f);
  f.said.end = { failure: { kind: "failed", message: "500" }, stopped: false, at: Date.now() } as never;
  await f.pass(SECOND);
  assert.equal(f.run().waitKind, "failed_turn");
});

test("a failed turn that recovers by itself isn't told anything", async () => {
  const f = await repairing();
  f.said.end = { failure: { kind: "capacity", message: "529" }, stopped: false, at: Date.now() } as never;
  await f.pass(5 * MINUTE);
  turn(f);
  f.said.end = { failure: null, stopped: false, at: Date.now() } as never;
  await f.pass(6 * MINUTE);
  assert.equal(typed(f, "continue").length, 0);
});

test("a conversation that is too long waits for you, or for the task's next session", async () => {
  const f = await repairing();
  f.said.end = { failure: { kind: "context_overflow", message: "too long" }, stopped: false, at: Date.now() } as never;
  await across(f, 24 * HOUR);
  assert.deepEqual([f.run().waitKind, typed(f, "continue").length, f.run().state], ["conversation_too_long", 0, "working"]);
  f.said.end = { failure: null, stopped: false, at: Date.now() } as never;
  turn(f);
  await f.pass(2 * MINUTE + SECOND);
  assert.equal(typed(f, "reminder").length, 1, "you compacted it, and it goes on");
});

// ---- the copy ----

test("a copy that can't be taken for two minutes is replaced with the last commit, or with nothing", async () => {
  for (const readable of [true, false]) {
    const f = await boundV2();
    if (readable) {
      // An index Git can't read stops the copy of the files, and leaves the commits alone.
      writeFileSync(join(f.repo, ".git", "index"), "broken");
    } else rmSync(join(f.repo, ".git"), { recursive: true });
    await f.submit();
    assert.deepEqual([f.run().state, f.run().waitKind], ["judging", "copy"]);
    await across(f, 50 * SECOND);
    await f.pass(50 * SECOND);
    assert.equal(f.judges.asked.length, 0, "not before two minutes");
    await f.pass(30 * SECOND);
    assert.deepEqual(f.judges.open, ["Ann"]);
    const [repo] = f.store.roundOf(f.run().id, 1)!.copies[0]!.repos;
    assert.equal(repo!.note, readable ? LAST_COMMIT_NOTE : NO_COPY_NOTE);
    assert.equal(repo!.commit === "", !readable);
    f.judges.pass("Ann");
    assert.equal(f.run().result, "passed");
    assert.ok(f.run().notes.some((note) => note.includes(repo!.note!)));
  }
});

// ---- the judges ----

test("a judge that can't run is tried for an hour, across a restart, and then skipped with a note", async () => {
  const { f, calls, ...go } = await withProviders([["Ann", "Bob"]], (_id, name) => (name === "Ann" ? new Error("provider is down") : PASSES));
  await go.submit();
  const annsCalls = () => f.store.resultsOf(f.run().id).find((row) => f.run().members[row.nodeId]!.name === "Ann")!;
  assert.equal(annsCalls().state, "retry");
  assert.match(f.v2.run.details(f.run().id)!.sentence, /Ann couldn't run: .*provider is down/);
  for (const minutes of [1, 2, 4]) await go.pass(minutes * MINUTE + SECOND);
  await f.restart();
  await go.settle();
  assert.deepEqual([annsCalls().state, annsCalls().tries], ["retry", 4], "a restart doesn't start the hour again");
  for (const minutes of [8, 15, 15, 15]) {
    assert.equal(f.run().state, "judging");
    await go.pass(minutes * MINUTE + SECOND);
  }
  assert.deepEqual([f.run().state, f.run().result], ["finished", "passed_with_notes"]);
  assert.match(f.run().notes.join("\n"), /Ann was skipped\. It couldn't run: .*provider is down/);
  assert.equal(calls.filter((id) => id === "codex").length, 0, "only a usage limit moves it to Codex");
});

test("each try of a judge tells an open run page to read the run again", async () => {
  const { f, ...go } = await withProviders([["Ann"]], () => new Error("provider is down"));
  await go.submit();
  const seen = [told(f).updatedAt];
  for (const minutes of [1, 2, 4]) {
    await go.pass(minutes * MINUTE + SECOND);
    assert.match(f.v2.run.details(f.run().id)!.sentence, /Ann couldn't run/);
    seen.push(told(f).updatedAt);
  }
  assert.equal(new Set(seen).size, 4, `the page saw ${seen.join(", ")}`);
});

test("time asleep doesn't use the retries up", async () => {
  let down = true;
  const { f, ...go } = await withProviders([["Ann"]], () => (down ? new Error("no network") : PASSES));
  await go.submit();
  await go.pass(12 * HOUR);
  assert.equal(f.run().state, "judging");
  down = false;
  await go.pass(3 * MINUTE);
  assert.equal(f.run().result, "passed");
});

test("out of usage on Claude, a judge runs on Codex, and the run says so", async () => {
  const { f, calls, ...go } = await withProviders([["Ann"]], (id) => (id === "claude" ? new Error(USAGE_LIMIT) : PASSES));
  await go.submit();
  assert.deepEqual(calls, ["claude", "codex"]);
  assert.deepEqual([f.run().result, f.run().notes[0]], ["passed", "Ann ran on Codex, because Claude is out of usage."]);
});

test("a prompt that is too long is halved twice, and then the judge is skipped", async () => {
  let refusals = 1;
  const long = new Error("prompt is too long: 250000 tokens > 200000 maximum");
  const shortened = await withProviders([["Ann"]], () => (refusals-- > 0 ? long : PASSES));
  await shortened.submit();
  assert.match(shortened.f.run().notes.join(), /too long for Ann's model, so it reviewed a shortened version/);
  const never = await withProviders([["Ann", "Bob"]], (_id, name) => (name === "Ann" ? long : PASSES));
  await never.submit();
  assert.match(never.f.run().notes.join(), /Ann was skipped\. The work is too long for its model, even shortened\./);
});

test("when no judge could run the card opens, and closes when one answers", async () => {
  let down = true;
  const { f, ...go } = await withProviders([["Ann", "Bob"]], () => (down ? new Error("provider is down") : PASSES));
  await go.submit();
  for (const minutes of [1, 2, 4, 8, 15, 15, 15]) await go.pass(minutes * MINUTE + SECOND);
  assert.deepEqual([f.run().state, f.run().cardKind], ["asking", "no_judge"]);
  const card = f.card()!;
  assert.match(card.body, /\*\*Ann:\*\*[\s\S]*\*\*Bob:\*\*/);
  const since = told(f).attention!.since;
  await f.restart();
  await go.pass(11 * MINUTE);
  assert.equal(f.card()!.id, card.id, "still down, so the same card stays");
  assert.equal(told(f).attention!.since, since, "trying a judge doesn't make the card look new");
  down = false;
  await go.pass(11 * MINUTE);
  assert.deepEqual([f.run().state, f.run().result], ["finished", "passed"]);
  assert.notEqual(f.registry.getReview(card.id)?.status, "pending");
  assert.ok(events(f).includes("judges_back"));
  assert.deepEqual(f.store.resultsOf(f.run().id).map((row) => row.outcome), ["passed", "passed"], "every judge got its turn");
});

test("you can go on without a review, or stop", async () => {
  for (const choice of ["continue", "stop"] as const) {
    const { f, ...go } = await withProviders([["Ann"], ["Bob"]], () => new Error("provider is down"));
    await go.submit();
    for (let tries = 0; tries < 14; tries += 1) await go.pass(16 * MINUTE);
    assert.equal(f.run().cardKind, "no_judge");
    await f.choose(choice);
    assert.deepEqual([f.run().state, f.run().result], choice === "continue" ? ["finished", "not_reviewed"] : ["stopped", null]);
  }
});

test("the card's two choices both end the judge that is being tried again, each with its own note", async () => {
  for (const choice of ["continue", "stop"] as const) {
    let trying: AbortSignal | null = null;
    let hangs = false;
    const { f, ...go } = await withProviders([["Ann"]], (_provider, _judge, signal) => {
      if (!hangs) return new Error("provider is down");
      trying = signal;
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve(new Error("cancelled"))));
    });
    await go.submit();
    for (const minutes of [1, 2, 4, 8, 15, 15, 15]) await go.pass(minutes * MINUTE + SECOND);
    assert.deepEqual(f.card()!.decisions![0]!.options.map((option) => option.id), ["continue", "stop"], "the card offers nothing else");
    for (const other of ["accept", "try_again", "skip", "rounds_5"] as const) assert.notEqual(f.answer(other).kind, "committed", other);
    hangs = true;
    await f.pass(11 * MINUTE);
    for (let i = 0; i < 50 && !trying; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    const signal = trying as AbortSignal | null;
    assert.equal(signal?.aborted, false, "a judge is being tried while the card is open");
    await f.choose(choice);
    assert.equal(signal!.aborted, true, `${choice} leaves no model call behind`);
    await go.settle();
    const [row] = f.store.resultsOf(f.run().id);
    assert.deepEqual([row!.state, row!.outcome], ["done", "skipped"]);
    assert.match(row!.note!, choice === "continue" ? /couldn't run/ : /Not finished, because the run ended/);
    assert.deepEqual([f.run().state, f.run().result], choice === "continue" ? ["finished", "not_reviewed"] : ["stopped", null]);
  }
});

// ---- a message ----

test("a message the session doesn't take is sent again with growing gaps, and only then once", async () => {
  const f = await boundV2();
  await f.submit();
  f.judges.fail("Ann");
  f.terminal.answer = { ok: false, pasted: false, error: "the terminal is busy" };
  await f.pass(11 * SECOND);
  await across(f, HOUR);
  assert.deepEqual([f.typed.length, f.store.messagesOf(f.run().id)[0]!.state, f.run().state], [0, "waiting", "working"]);
  f.terminal.answer = { ok: true };
  await f.pass(HOUR);
  assert.equal(typed(f, "review").length, 1);
  await f.pass(MINUTE);
  assert.equal(f.typed.length, 1);
});

test("a message that may not have arrived is sent again, unless the session went on", async () => {
  for (const wentOn of [false, true]) {
    const f = await boundV2();
    await f.submit();
    f.judges.fail("Ann");
    f.terminal.answer = { ok: false, pasted: true, error: "no answer" };
    await f.pass(11 * SECOND);
    assert.equal(f.store.messagesOf(f.run().id)[0]!.state, "unsure");
    f.terminal.answer = { ok: true };
    if (wentOn) turn(f);
    await f.restart();
    await f.pass(11 * SECOND);
    assert.equal(f.typed.length, wentOn ? 1 : 2);
    if (!wentOn) assert.ok(f.typed[1]!.endsWith(REPEATED));
    assert.equal(f.store.messagesOf(f.run().id).at(-1)!.state, "sent");
  }
});

test("a transcript that grew shows that a message arrived", async () => {
  const f = await boundV2();
  await f.submit();
  f.judges.fail("Ann");
  f.terminal.answer = { ok: false, pasted: true, error: "no answer" };
  await f.pass(11 * SECOND);
  const [message] = f.store.messagesOf(f.run().id);
  const transcriptPath = join(home, "transcript.jsonl");
  writeFileSync(transcriptPath, "before\n");
  f.store.messages.update(message!.id, { anchor: { transcriptPath, transcriptOffset: 7, deliveredAt: Date.now() } as never });
  appendFileSync(transcriptPath, "after\n");
  f.terminal.answer = { ok: true };
  await f.pass(11 * SECOND);
  assert.deepEqual([f.typed.length, f.store.messages.get(message!.id)!.state], [1, "sent"]);
});

test("what another session does doesn't show that a message arrived", async () => {
  const f = await boundV2();
  f.registry.upsertTask(taskOfV2(f, f.session().id));
  await f.pass(SECOND);
  f.terminal.answer = { ok: false, pasted: true, error: "no answer" };
  await f.pass(2 * MINUTE + SECOND);
  const reminder = f.store.messages.all("kind = 'reminder'")[0]!;
  assert.deepEqual([reminder.state, reminder.sessionId], ["unsure", f.session().id]);
  f.terminal.answer = { ok: true };
  await sessionGone(f);
  f.later(MINUTE);
  nextSession(f);
  await f.pass(11 * SECOND);
  assert.notEqual(f.store.messages.get(reminder.id)!.state, "sent", "the next session never saw it");
  assert.deepEqual(f.terminal.log.at(-1), { sessionId: "next", text: `${reminder.text}\n\n${REPEATED}`, ok: true });
});

test("live delivery switched off while findings wait shows them instead", async () => {
  const f = await boundV2();
  await f.submit();
  f.judges.fail("Ann");
  patchWorkflowPolicy({ liveEnabled: false });
  await across(f, HOUR);
  assert.deepEqual([f.typed.length, f.store.messagesOf(f.run().id)[0]!.state, f.run().waitKind], [0, "preview", "preview_delivery"]);
  patchWorkflowPolicy({ liveEnabled: true });
});

// ---- a session that is gone ----

test("a run goes on in the task's next session, which gets the findings", async () => {
  const f = await repairing();
  const { id } = f.session();
  f.registry.upsertTask(taskOfV2(f, id));
  assert.equal(f.store.bindings.get(f.run().bindingId)!.taskId, "task-1");
  await sessionGone(f);
  await across(f, 20 * HOUR);
  assert.deepEqual([f.run().state, f.run().waitKind], ["working", "no_session"]);
  nextSession(f);
  await f.pass(11 * SECOND);
  assert.equal(f.store.bindings.get(f.run().bindingId)!.sessionId, "next");
  assert.equal(typed(f, "review").length, 2, "the new session hasn't seen them");
  await f.pass(24 * HOUR);
  assert.notEqual(f.run().state, "stopped");
});

test("a run without a session ends with its task, or after a day", async () => {
  const done = await repairing();
  done.registry.upsertTask(taskOfV2(done, done.session().id));
  await sessionGone(done);
  done.registry.upsertTask(taskOfV2(done, null, "done"));
  assert.deepEqual([done.run().state, done.run().endedReason], ["stopped", "Its task ended."]);

  const f = await repairing();
  await sessionGone(f);
  await across(f, 23 * HOUR);
  assert.equal(f.run().state, "working");
  await f.pass(HOUR + SECOND);
  assert.deepEqual([f.run().state, f.run().endedReason], ["stopped", "Its session was gone for a day."]);
});

test("a judged round goes on without its session, and an open card stops the clock", async () => {
  const f = await boundV2({ repairRounds: 0 });
  await f.submit();
  await sessionGone(f);
  await across(f, 30 * HOUR);
  assert.equal(f.run().state, "judging");
  f.judges.fail("Ann");
  assert.equal(f.run().cardKind, "rounds_used_up");
  await across(f, 100 * HOUR);
  assert.equal(f.run().state, "asking", "a card waits as long as you do");
  const left = () => Date.now() - f.store.bindings.get(f.run().bindingId)!.sessionLeftAt!;
  await f.choose("rounds_5");
  assert.ok(left() < 31 * HOUR, "the card's hundred hours don't count");
});
