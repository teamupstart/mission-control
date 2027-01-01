import assert from "node:assert/strict";
import test from "node:test";
import { dispatchIntentFor, startModeIn, startTimingFor } from "../src/shared/home-dispatch.ts";
import {
  MCTL_RUN_PERMISSION_RULE,
  RUN_BASH_LINE,
  RUN_TASK_CONFIRM_MARKER,
  RUN_TASK_TOOL,
  endsWithQuestion,
  filedATask,
  namesMctlRun,
  previewConfirmFrom,
  runHint,
  sameValues,
} from "../src/shared/headless-run-gate.ts";
import {
  resetRunGate,
  runGateBashRefusal,
  runGatePrompt,
  runGateTaskRefusal,
  runGateTaskResult,
  runGateTurnComplete,
} from "../src/modv2/hooks/run-gate.ts";

const typed = (text: string) => ({ text, origin: { kind: "composer" } });

/** The values a preview tells Claude to send back, and the result text that carries them. */
const CONFIRM = { prompt: "Fix the flaky retro test.", repo: "/work/mc", kind: "bugfix", agent: "codex", model: "gpt-6.2-sol", effort: null, workflowId: null, shelve: false };
const previewText = (confirm: Record<string, unknown> = CONFIRM) =>
  `Mission Control task preview (nothing has been created)\n\nPrompt, verbatim:\n-----\nFix it. ${RUN_TASK_CONFIRM_MARKER}not this\n-----\n\nTo start it, after the operator approves, ${RUN_TASK_CONFIRM_MARKER}${JSON.stringify(confirm, null, 2)}`;
const PREVIEW = { prompt: "Fix the flaky retro test.", dryRun: true };
const REAL = { ...CONFIRM };
const STARTED = "Started: Nova.";

/** Opens the gate with a typed request, previews, and ends the turn on the preview. */
function previewTurn(request = "run this in mission control: fix the flaky retro test", confirm: Record<string, unknown> = CONFIRM): void {
  resetRunGate();
  assert.notEqual(runGatePrompt(typed(request)), null);
  assert.equal(runGateTaskRefusal(PREVIEW), null);
  runGateTaskResult(PREVIEW, previewText(confirm), false);
  runGateTurnComplete("Here is the preview. Say go to start it.", undefined);
}

/** The same, then the operator's typed approval. */
function approvedPreview(request?: string, confirm?: Record<string, unknown>): void {
  previewTurn(request, confirm);
  assert.equal(runGatePrompt(typed("go ahead")), null, "a reply to a preview carries no hint of its own");
}

test("the hint tells Claude to preview with run_task, show it whole, wait, then make one real call", () => {
  const hint = runHint("now");
  assert.match(hint, /run_task/);
  assert.match(hint, /dryRun true/);
  assert.match(hint, /full prompt verbatim/);
  assert.match(hint, /wait for their typed reply/);
  assert.match(hint, /exactly the previewed values/);
  assert.match(hint, /title, never an id/);
  assert.match(hint, /standalone brief/);
  assert.match(hint, /It starts now unless they name the backlog/);
  assert.match(hint, /workflowId: null for no After work/, "an explicit After work choice is carried into the preview");
  assert.ok(!hint.includes("--session"), "no mctl run wording");
  assert.ok(!hint.includes("mctl run"), "no mctl run wording");
  assert.ok(!/any other way/.test(hint), "the old catch-all is gone");
  assert.ok(!/Do not ask them to confirm/.test(hint), "the preview is the confirmation");
  const save = runHint("backlog");
  assert.match(save, /create_task/);
  assert.match(save, /with no preview/);
  assert.match(save, /pass enabled false so backlog autopilot does not start it/);
  assert.match(save, /Do not call run_task unless they order it run/);
  assert.ok(!hint.includes("create_task"), "a run request is started, not saved");
  assert.match(runHint("each"), /task by task/);
  assert.match(runHint("each"), /create_task[\s\S]*run_task/);
  assert.ok(!/\u2014/.test(hint), "no em dash in prose");
  assert.equal(RUN_TASK_TOOL, "mcp__mission-control__run_task");
  assert.equal(MCTL_RUN_PERMISSION_RULE, "Bash(mctl run:*)", "setup still names the rule it removes");
});

test("a clarifying question is a turn whose last line ends in a question mark", () => {
  assert.equal(endsWithQuestion("Which repository should it run in?"), true);
  assert.equal(endsWithQuestion("Looked at the repos.\n\nWhich one do you mean?  \n"), true);
  assert.equal(endsWithQuestion('Did you mean "the poller"?'), true);
  assert.equal(endsWithQuestion("Started it. Anything else?\nDone."), false);
  assert.equal(endsWithQuestion(""), false);
});

/* ---------------------------------------------------------------- the matcher */

test("the destination is the requirement: Mission Control named, with any task verb", () => {
  for (const words of [
    "Launch a task in Mission Control to fix the flaky retro test",
    "Start a task in MC for the flaky retro test",
    "Run this in Mission Control",
    "Kick off the retro fix in Mission Control",
    "Spin up a subagent in Mission Control to fix the retro test",
    "Send this to Mission Control",
    "Hand this to Mission Control",
    "Delegate the fix to mission-control",
    "Schedule a task in Mission Control to fix the retro test",
    "Mission Control, please run this",
    "Use Mission Control to run this",
    "Run the redesign as a Mission Control task",
    "Ship this in Mission Control: fix the retry test",
  ]) assert.equal(dispatchIntentFor(words), "now", words);
});

test("a long request is not cut off by a word gap", () => {
  assert.equal(
    dispatchIntentFor("Run a task in Mission Control using codex and gpt 6.2 sol to fix the flaky retro test"),
    "now",
  );
  assert.equal(
    dispatchIntentFor("Please create a new task in Mission Control, and use codex with the gpt 6.2 sol model at high effort, to fix the flaky retro test that fails on CI every Monday"),
    "backlog",
  );
  assert.equal(
    dispatchIntentFor("Run one two three four five six seven eight nine ten in Mission Control"),
    "now",
    "any distance between the verb and the name",
  );
});

test("without Mission Control named as the destination, the work is local", () => {
  for (const words of [
    "Create a task",
    "Create a task to fix the flaky retro test",
    "Spin up a subagent",
    "Spin up a subagent to look at the retro test",
    "Run the tests",
    "Launch a subagent for this",
    "File a ticket for the flaky test",
    "Add a task to the list",
    "Kick off the refactor",
  ]) assert.equal(dispatchIntentFor(words), null, words);
});

test("work on Mission Control itself is not a request to hand it work", () => {
  for (const words of [
    "Fix the Mission Control dashboard",
    "Fix the Mission Control backlog view",
    "Start Mission Control locally and check the logs",
    "Work on the Mission Control backlog view",
    "Add a retry button to Mission Control",
    "Add a task view to Mission Control",
    "Run the migration, then add logging to Mission Control",
    "Explain how the intent matcher interferes with my prompts in Mission Control",
    "Use Mission Control and run the tests",
    "users run a retro in headless mode like in the Mission Control Electron app",
    "Run the tests. Mission Control is the app we are building.",
    "run this in the MCP server",
    "What happens when I ship a change in Mission Control?",
    "Can I ship this in Mission Control?",
    "```\nrun this in Mission Control\n```",
    "> run this in Mission Control",
    "the docs say `run this in Mission Control`",
  ]) assert.equal(dispatchIntentFor(words), null, words);
});

test("asking to file work saves it", () => {
  for (const words of [
    "Add this to Mission Control",
    "Create a task in MC for the flaky retro test",
    "Create them in Mission Control",
    "Put this in Mission Control",
    "Save this to MC",
    "In Mission Control, create a task to fix the flaky retro test",
    "Could you file two bug tickets in Mission Control",
    "Log a ticket in MC: the run button does nothing",
    "Create a task in Mission Control for the launch crash",
    "Create a task in Mission Control to run the backfill and start the worker",
    "Create a task in Mission Control for a job that will run it nightly",
    "File a task in MC: restart the daemon, then run it",
    "Run the tests locally and add a task to Mission Control",
    "Add this to Mission Control. I will run the tests locally.",
    "Add this to Mission Control but don't start it",
  ]) assert.equal(startTimingFor(words), "backlog", words);
});

test("a run word given as an order starts the filed work", () => {
  for (const words of [
    "Add this to Mission Control and run it",
    "Add this to Mission Control. Run it now.",
    "Create a task in Mission Control, then start it",
    "File a ticket in MC for the flaky test and start it now",
    "Create a task in MC and send this",
    "Create a task in MC for the flaky test and start the task",
    "Add this to Mission Control and start now",
    "Add this to Mission Control and kick it off",
    "Can you create a task in MC and run it?",
  ]) assert.equal(startTimingFor(words), "now", words);
});

test("one request may save some tasks and start others", () => {
  for (const words of [
    "Add the docs task to Mission Control. Run the test fix in Mission Control.",
    "Add the docs task to Mission Control and run the test fix in Mission Control",
    "Create three tasks in Mission Control and run the first one",
  ]) {
    assert.equal(startTimingFor(words), "each", words);
    assert.equal(dispatchIntentFor(words), "backlog", `${words}: one mode reads as the safe one`);
  }
  // Tasks to start go through run_task, so the gate expects a start.
  previewTurn("Add the docs task to Mission Control and run the test fix in Mission Control");
  runGatePrompt(typed("yes"));
  assert.equal(runGateTaskRefusal(REAL), null);
});

test("it starts now unless the operator names the backlog", () => {
  assert.equal(dispatchIntentFor("Run this in Mission Control to fix the retro test"), "now");
  assert.equal(dispatchIntentFor("Run this in Mission Control to fix the queue worker"), "now", "queue as a noun is not the backlog");
  for (const words of [
    "Put this on the Mission Control backlog",
    "Put this on Mission Control's backlog",
    "Save this to the Mission Control backlog",
    "Create a task in Mission Control and shelve it",
    "Shelve this in Mission Control",
    "Save this in Mission Control for later",
    "Run this in Mission Control later",
    "Queue it in MC",
    "Park this in Mission Control",
    "Add a backlog task in Mission Control for the retro test",
  ]) assert.equal(dispatchIntentFor(words), "backlog", words);
});

test("schedule is the backlog only when a time word follows it in the same clause", () => {
  assert.equal(dispatchIntentFor("Schedule a task in Mission Control"), "now", "bare schedule starts now");
  assert.equal(dispatchIntentFor("Schedule a task in Mission Control to fix the flaky retro test"), "now");
  assert.equal(dispatchIntentFor("Schedule this in Mission Control"), "now");
  assert.equal(dispatchIntentFor("Schedule this as a Mission Control task"), "now");
  for (const tail of ["for later", "for tomorrow", "for tonight", "for next week", "for Friday", "on Monday", "on 2026-12-20", "on December 20", "on 12/20"]) {
    assert.equal(dispatchIntentFor(`Schedule a task in Mission Control ${tail}`), "backlog", tail);
  }
  assert.equal(dispatchIntentFor("Schedule this in Mission Control tomorrow"), "backlog");
  assert.equal(dispatchIntentFor("Schedule a task in Mission Control, fix the retro test tomorrow"), "now", "a time word in another clause does not count");
});

/* ------------------------------------------------------------- the Bash refusal */

test("every mctl run Claude attempts in Bash is refused, dry run or not, and the other commands are not", () => {
  for (const command of [
    'mctl run "fix it"',
    'mctl run "fix it" --dry-run',
    "mctl run --help",
    'mctl run "x" --session s1',
    '"mctl" "run" x',
    "'mctl' run x",
    "./mctl run x",
    "node bin/mctl.mjs run x",
    "cd /repo && mctl run x",
    "mctl --json run x",
    "FOO=1 mctl run x",
    "echo hi; mctl run x | cat",
    'mctl run "x"\n',
  ]) {
    assert.ok(namesMctlRun(command), command);
    assert.equal(runGateBashRefusal(command), "Start Mission Control tasks with the run_task tool.", command);
  }
  assert.equal(RUN_BASH_LINE, "Start Mission Control tasks with the run_task tool.");
  for (const command of ["mctl describe task", "mctl get tasks", "mctl ls", "mctl doctor", "mctl doctor && npm run build", "mctl ls | grep run", "echo run mctl", "npm run mctl", "git log"]) {
    assert.equal(runGateBashRefusal(command), null, command);
  }
});

/* --------------------------------------------------------------------- previews */

test("the values a preview sends back are read from the last marker, whatever the prompt holds", () => {
  assert.deepEqual(previewConfirmFrom(previewText()), CONFIRM);
  assert.equal(previewConfirmFrom("The real call will be refused until the blocker above is resolved."), null);
  assert.equal(previewConfirmFrom(`${RUN_TASK_CONFIRM_MARKER}not json`), null);
  assert.equal(previewConfirmFrom(`${RUN_TASK_CONFIRM_MARKER}[1]`), null);
  assert.ok(sameValues({ a: 1, b: { c: [1, 2], d: null } }, { b: { d: null, c: [1, 2] }, a: 1 }), "key order does not matter");
  assert.ok(!sameValues({ a: 1 }, { a: 2 }));
  assert.ok(!sameValues({ a: [1, 2] }, { a: [2, 1] }));
  assert.ok(filedATask("Started: Nova."));
  assert.ok(filedATask("Saved to the backlog: Nova."));
  assert.ok(filedATask("Saved as waiting (not started yet): Nova. It waits on Atlas and starts when they finish."));
  assert.ok(!filedATask("The operator did not approve the start in Mission Control. Nothing was created and nothing was trusted."));
  assert.ok(!filedATask("Mission Control refused: x. Nothing was created."));
  assert.ok(!filedATask(previewText()));
});

/* ------------------------------------------------------------------------ gate */

test("the gate opens for a typed request the matcher flags, and nothing else", () => {
  resetRunGate();
  assert.equal(runGatePrompt(typed("what does this file do")), null);
  assert.ok(runGateTaskRefusal(PREVIEW), "closed");
  assert.equal(runGatePrompt(typed("create a task to fix the retro test")), null, "no Mission Control named");
  assert.ok(runGateTaskRefusal(PREVIEW), "still closed");
  assert.equal(runGatePrompt(typed("run this in Mission Control: fix the retro test")), "now");
  assert.equal(runGateTaskRefusal(PREVIEW), null, "a preview is allowed");
  assert.equal(runGatePrompt(typed("save this to the mission control backlog")), "backlog");
});

test("origin decides: slash commands, notifications, peers, scheduled and meta prompts close the gate", () => {
  for (const prompt of [
    { text: "run this in mission control", origin: { kind: "composer" }, command: { name: "x" } },
    { text: "run this in mission control", origin: { kind: "task-notification" } },
    { text: "run this in mission control", origin: { kind: "peer" } },
    { text: "run this in mission control", origin: { kind: "scheduled-trigger" } },
    { text: "run this in mission control", origin: { kind: "composer" }, isMeta: true as const },
  ]) {
    resetRunGate();
    assert.equal(runGatePrompt(typed("run this in mission control")), "now");
    assert.equal(runGatePrompt(prompt), null);
    assert.ok(runGateTaskRefusal(PREVIEW), JSON.stringify(prompt.origin));
  }
  // Remote Control is the operator too.
  resetRunGate();
  assert.equal(runGatePrompt({ text: "run this in mission control", origin: { kind: "bridge" } }), "now");
  assert.equal(runGateTaskRefusal(PREVIEW), null);
});

test("a real call needs a preview, then the operator's typed reply, then the previewed values", () => {
  resetRunGate();
  runGatePrompt(typed("run this in mission control: fix the flaky retro test"));
  assert.match(runGateTaskRefusal(REAL) ?? "", /Preview first/, "no preview yet");
  runGateTaskResult(PREVIEW, previewText(), false);
  assert.match(runGateTaskRefusal(REAL) ?? "", /has not replied to the preview/, "same turn: nobody has approved");
  runGateTurnComplete("Here is the preview. Say go to start it.", undefined);
  assert.match(runGateTaskRefusal(REAL) ?? "", /not asked|has not replied/, "between turns the gate is shut");
  assert.equal(runGatePrompt(typed("go ahead")), null);
  assert.equal(runGateTaskRefusal(REAL), null, "exactly the previewed values");
  assert.equal(runGateTaskRefusal({ ...REAL, tool: RUN_TASK_TOOL, tool_use_id: "t1", dryRun: false }), null, "the call's own bookkeeping is not a value");
  assert.match(runGateTaskRefusal({ ...REAL, model: "gpt-5" }) ?? "", /exactly the values of the last preview/);
  assert.match(runGateTaskRefusal({ ...REAL, shelve: true }) ?? "", /exactly the values/);
  assert.match(runGateTaskRefusal({ ...REAL, prompt: "Fix something else." }) ?? "", /exactly the values/);
  const { kind: _kind, ...missing } = REAL;
  assert.match(runGateTaskRefusal(missing) ?? "", /exactly the values/);
  assert.match(runGateTaskRefusal({ ...REAL, extra: 1 }) ?? "", /exactly the values/);
});

test("a preview that ends the turn without a question still waits for the typed reply", () => {
  approvedPreview();
  assert.equal(runGateTaskRefusal(REAL), null);
});

test("a reply that names Mission Control again still answers the preview", () => {
  resetRunGate();
  runGatePrompt(typed("run this in mission control: fix the flaky retro test"));
  runGateTaskResult(PREVIEW, previewText(), false);
  runGateTurnComplete("Preview shown.", undefined);
  assert.equal(runGatePrompt(typed("yes, run it in Mission Control")), null, "not a new request");
  assert.equal(runGateTaskRefusal(REAL), null);
});

test("a change request allows another preview and withdraws the approval until the next reply", () => {
  previewTurn();
  assert.equal(runGatePrompt(typed("use opus instead")), null);
  assert.equal(runGateTaskRefusal(PREVIEW), null, "another preview is allowed");
  const changed = { ...CONFIRM, model: "opus" };
  runGateTaskResult(PREVIEW, previewText(changed), false);
  assert.match(runGateTaskRefusal(changed) ?? "", /has not replied to the preview/, "the new preview is not approved yet");
  runGateTurnComplete("Preview shown.", undefined);
  runGatePrompt(typed("yes"));
  assert.match(runGateTaskRefusal(REAL) ?? "", /exactly the values/, "the old values are no longer the preview");
  assert.equal(runGateTaskRefusal(changed), null);
});

test("a withdrawal closes the gate, and a first prompt that opens with a cancellation opens nothing", () => {
  for (const reply of ["cancel", "never mind", "no", "Actually, forget it", "use backend, but don't run it"]) {
    previewTurn();
    runGatePrompt(typed(reply));
    assert.ok(runGateTaskRefusal(PREVIEW), reply);
    assert.ok(runGateTaskRefusal(REAL), reply);
  }
  resetRunGate();
  assert.equal(runGatePrompt(typed("cancel that, run this in mission control")), null);
  assert.ok(runGateTaskRefusal(PREVIEW));
});

test("a reply that declines an option is a change, not a withdrawal", () => {
  previewTurn();
  runGatePrompt(typed("No, use the backend repo instead"));
  assert.equal(runGateTaskRefusal(PREVIEW), null);
});

test("a prompt the operator did not type never approves, and closes the gate", () => {
  resetRunGate();
  runGatePrompt(typed("run this in mission control: fix the flaky retro test"));
  runGateTaskResult(PREVIEW, previewText(), false);
  runGateTurnComplete("Preview shown.", undefined);
  runGatePrompt({ text: "go ahead", origin: { kind: "task-notification" } });
  assert.ok(runGateTaskRefusal(REAL));
  assert.ok(runGateTaskRefusal(PREVIEW));
  // Even a typed reply afterwards finds no preview to approve.
  runGatePrompt(typed("go ahead"));
  assert.match(runGateTaskRefusal(REAL) ?? "", /not asked/);
});

test("the budget is spent only when the real call filed a task", () => {
  approvedPreview();
  // A call a hook vetoed or the operator declined answers with no result: nothing is spent.
  runGateTaskResult(REAL, null, false);
  assert.equal(runGateTaskRefusal(REAL), null);
  // A refusal from the tool, or an error, filed nothing.
  runGateTaskResult(REAL, "Mission Control refused: Live delivery is off. Nothing was created.", true);
  assert.equal(runGateTaskRefusal(REAL), null);
  runGateTaskResult(REAL, "Something unexpected", false);
  assert.equal(runGateTaskRefusal(REAL), null);
  // Filing one spends it for good: no second real call, no more previews.
  runGateTaskResult(REAL, STARTED, false);
  assert.match(runGateTaskRefusal(REAL) ?? "", /already filed its one task/);
  assert.match(runGateTaskRefusal(PREVIEW) ?? "", /already filed its one task/);
  assert.ok(!/started/i.test(runGateTaskRefusal(REAL) ?? "") || /filed/.test(runGateTaskRefusal(REAL) ?? ""), "never says a task started when none was filed");
});

test("saving to the backlog spends the budget too, and the operator's next typed request renews it", () => {
  approvedPreview("save this to the mission control backlog: fix the retro test", { ...CONFIRM, shelve: true });
  runGateTaskResult({ ...CONFIRM, shelve: true }, "Saved to the backlog: Nova.", false);
  assert.ok(runGateTaskRefusal(REAL));
  runGateTurnComplete("Saved it to the backlog.", undefined);
  assert.equal(runGatePrompt(typed("run another task in mission control: fix the retry test")), "now");
  assert.equal(runGateTaskRefusal(PREVIEW), null);
  assert.match(runGateTaskRefusal(REAL) ?? "", /Preview first/, "the earlier preview does not carry over");
});

test("a preview that was not ready leaves nothing to approve, and a failed preview records nothing", () => {
  resetRunGate();
  runGatePrompt(typed("run this in mission control: fix the flaky retro test"));
  runGateTaskResult(PREVIEW, "Cannot start yet: no repository.\n\nThe real call will be refused until the blocker above is resolved.", false);
  runGateTurnComplete("There is no repository.", undefined);
  runGatePrompt(typed("use the mission-control repo"));
  assert.equal(runGateTaskRefusal(PREVIEW), null, "the turn continued, so a new preview is allowed");
  assert.match(runGateTaskRefusal(REAL) ?? "", /Preview first/);
  runGateTaskResult(PREVIEW, "Mission Control refused: x. Nothing was created.", true);
  assert.match(runGateTaskRefusal(REAL) ?? "", /Preview first/);
});

test("a reply to an unrelated question approves nothing, and a subagent's turn ending changes nothing", () => {
  resetRunGate();
  runGatePrompt(typed("run this in mission control: fix the flaky retro test"));
  runGateTurnComplete("Which repository?", undefined);
  runGatePrompt(typed("the poller one"));
  assert.match(runGateTaskRefusal(REAL) ?? "", /Preview first/, "no preview, so nothing to approve");
  assert.equal(runGateTaskRefusal(PREVIEW), null);
  runGateTurnComplete("done", "agent-1");
  assert.equal(runGateTaskRefusal(PREVIEW), null, "the subagent's turn ending closed nothing");
});

/* ----------------------------------------------------- review follow-ups */

test("a clock time after schedule is a request for later", () => {
  for (const tail of ["for 3 pm", "at 3pm", "at 3:30", "at 3 p.m.", "for 9 am", "for noon", "at midnight"]) {
    assert.equal(dispatchIntentFor(`Schedule a task in Mission Control ${tail}`), "backlog", tail);
  }
  assert.equal(dispatchIntentFor("Schedule a task in Mission Control to fix the 3 failing tests"), "now", "a number alone is not a time");
});

test("a request for instructions is not a hand-off, and a polite request is", () => {
  for (const words of [
    "How do I create a task in Mission Control?",
    "How can I file a ticket in Mission Control",
    "Can I create a task in Mission Control?",
    "What does it take to create a task in Mission Control?",
    "Where do I spin up a subagent in Mission Control?",
  ]) assert.equal(dispatchIntentFor(words), null, words);
  for (const words of [
    "Could you create a task in Mission Control to fix the retro test?",
    "Can you run this in Mission Control?",
    "Would you file a ticket in Mission Control for the flaky test",
    "Please create a task in Mission Control for the flaky test",
  ]) assert.equal(dispatchIntentFor(words), words.includes("run this") ? "now" : "backlog", words);
});

test("timing words in the task's own description do not change when it starts", () => {
  assert.equal(dispatchIntentFor("Run this in Mission Control: fix the error shown when the client reconnects later"), "now");
  assert.equal(dispatchIntentFor("Run this in Mission Control, then fix the error shown tomorrow"), "now");
  assert.equal(dispatchIntentFor("Run this in Mission Control later"), "backlog", "later that ends the instruction still counts");
  assert.equal(dispatchIntentFor("Schedule this in Mission Control: fix the error shown at 3 pm"), "now", "a time inside the description is not the schedule");
});

test("the Bash refusal also reads forms the shell resolves first", () => {
  for (const command of [
    "m=mctl; $m run x",
    '"$MCTL" run x',
    "$(which mctl) run x",
    'eval "mctl run x"',
    "sh -c 'mctl run x'",
    "for i in 1 2; do mctl run x; done",
    "xargs -I{} mctl run {} < tasks.txt",
  ]) assert.ok(namesMctlRun(command), command);
  for (const command of ["cd $REPO && mctl doctor && npm run build", "mctl ls | grep run", "echo run mctl", "mctl describe task run-1"]) {
    assert.ok(!namesMctlRun(command), command);
  }
});

test("only an affirmative reply approves the preview: a revision or a question keeps the gate open without approving", () => {
  for (const reply of ["use opus instead", "which repository is that?", "make it high effort", "yes, but use opus", "what is the after work?", "wait, hold on", "the poller one"]) {
    previewTurn();
    assert.equal(runGatePrompt(typed(reply)), null, reply);
    assert.match(runGateTaskRefusal(REAL) ?? "", /has not replied to the preview|Preview first/, reply);
    assert.equal(runGateTaskRefusal(PREVIEW), null, `${reply}: the gate stays open for a revision`);
  }
  for (const reply of ["yes", "Yes, go ahead", "looks good", "LGTM", "ok", "go", "do it", "approved", "sounds good, start it"]) {
    previewTurn();
    runGatePrompt(typed(reply));
    assert.equal(runGateTaskRefusal(REAL), null, reply);
  }
});

test("the requested start mode is kept: a conflicting preview is not approvable until the operator changes it", () => {
  // A shelve request previewed as an immediate start.
  previewTurn("shelve this in mission control: fix the flaky retro test");
  runGatePrompt(typed("yes"));
  assert.match(runGateTaskRefusal(REAL) ?? "", /save it with create_task, or preview again with shelve true/);
  // The right preview is approvable.
  const shelved = { ...CONFIRM, shelve: true };
  runGateTaskResult(PREVIEW, previewText(shelved), false);
  runGateTurnComplete("Preview shown.", undefined);
  runGatePrompt(typed("yes"));
  assert.equal(runGateTaskRefusal(shelved), null);
  assert.match(runGateTaskRefusal(REAL) ?? "", /exactly the values/);
  // The reverse: no backlog asked, a shelved preview.
  previewTurn("run this in mission control: fix the flaky retro test", shelved);
  runGatePrompt(typed("yes"));
  assert.match(runGateTaskRefusal(shelved) ?? "", /did not ask for the backlog, so preview again without shelve/);
  // The operator changes it in words: the stored preview no longer matches, so it is redone.
  previewTurn("shelve this in mission control: fix the flaky retro test", shelved);
  runGatePrompt(typed("actually start it now"));
  assert.match(runGateTaskRefusal(shelved) ?? "", /did not ask for the backlog/);
  runGateTaskResult(PREVIEW, previewText(), false);
  runGateTurnComplete("Preview shown.", undefined);
  runGatePrompt(typed("yes"));
  assert.equal(runGateTaskRefusal(REAL), null, "the operator changed the mode, so a start preview is approvable");
});

test("a real call that ended without an answer may have filed a task: it needs a fresh preview and reply", () => {
  approvedPreview();
  runGateTaskResult(REAL, "Could not reach Mission Control: timeout. If this was the real call, the task may already exist: check the backlog before running this again.", true);
  assert.match(runGateTaskRefusal(REAL) ?? "", /Check the backlog/);
  // A fresh preview and the operator's reply make a new approval possible.
  assert.equal(runGateTaskRefusal(PREVIEW), null);
  runGateTaskResult(PREVIEW, previewText(), false);
  runGateTurnComplete("Preview shown.", undefined);
  runGatePrompt(typed("yes, nothing is in the backlog"));
  assert.equal(runGateTaskRefusal(REAL), null);
  // A refusal that says nothing was created keeps the approval as it was.
  runGateTaskResult(REAL, "Mission Control refused: Live delivery is off. Nothing was created.", true);
  assert.equal(runGateTaskRefusal(REAL), null);
});

test("an explicit After work choice is carried through the confirmation", () => {
  const none = { ...CONFIRM, workflowId: null };
  const review = { ...CONFIRM, workflowId: "review" };
  approvedPreview("run this in mission control with no after work: fix the flaky retro test", none);
  assert.equal(runGateTaskRefusal(none), null, "no After work, as previewed");
  assert.match(runGateTaskRefusal(review) ?? "", /exactly the values/, "the configured default cannot replace the choice");
  const { workflowId: _omitted, ...without } = none;
  assert.match(runGateTaskRefusal(without) ?? "", /exactly the values/, "an omitted After work is not the previewed one");
});

test("one backlog vocabulary: a reply names the backlog in the words the matcher does", () => {
  for (const words of ["park it", "shelve it", "queue this", "put it on the backlog", "save it for later", "add it to the Mission Control backlog"]) {
    assert.equal(startModeIn(words), "backlog", words);
  }
  assert.equal(dispatchIntentFor("Save this in Mission Control for later"), "backlog", "the matcher reads the same words");
  for (const words of ["start it now", "run it immediately", "not the backlog", "instead of the backlog", "don't shelve it"]) assert.equal(startModeIn(words), "now", words);
  for (const words of ["yes", "nothing is in the backlog", "the backlog view is fine", "use opus"]) assert.equal(startModeIn(words), null, words);
});

test("review repairs: negated start, timed schedule replies, negated backlog, how-to questions", () => {
  assert.equal(startModeIn("Use backend and keep it queued. No need to start it now."), null);
  assert.equal(startModeIn("don't start it now"), null);
  assert.equal(startModeIn("start it now"), "now");
  assert.equal(startModeIn("sounds good, start it"), "now", "an order to run changes a saved request");
  assert.equal(startModeIn("schedule it for tomorrow"), "backlog");
  assert.equal(dispatchIntentFor("In Mission Control, schedule this, then fix the test tomorrow"), "now");
  assert.equal(dispatchIntentFor("Run this in Mission Control now instead of saving it to the backlog"), "now");
  assert.equal(dispatchIntentFor("How do I save this to the Mission Control backlog?"), null);
  assert.equal(dispatchIntentFor("Save this to the Mission Control backlog"), "backlog");
});

test("review repairs: a conditional reply and a revision leave nothing approved, and quoted fragments do not hide mctl run", () => {
  previewTurn();
  runGatePrompt(typed("yes, after CI passes"));
  assert.notEqual(runGateTaskRefusal(REAL), null);
  // A revision drops the preview it answered, so a following "yes" approves nothing until a new preview.
  previewTurn();
  runGatePrompt(typed("use opus instead"));
  runGateTurnComplete("Did you mean Opus 4.6?", undefined);
  runGatePrompt(typed("yes"));
  assert.match(runGateTaskRefusal(REAL) ?? "", /Preview first|preview/i);
  assert.equal(runGateBashRefusal('mctl "r"un "fix it"'), RUN_BASH_LINE);
  assert.equal(runGateBashRefusal("mctl r\\un fix"), RUN_BASH_LINE);
  assert.equal(runGateBashRefusal("mctl doctor"), null);
});

test("review repairs 2: imperative requests stay eligible, and a continuation cannot hide mctl run", () => {
  assert.equal(dispatchIntentFor("Do me a favor and run this in Mission Control"), "now");
  assert.equal(dispatchIntentFor("Isolate the flaky test and run it in Mission Control"), "now");
  assert.equal(dispatchIntentFor("Do I run this in Mission Control?"), null);
  assert.equal(dispatchIntentFor("Is it possible to run this in Mission Control?"), null);
  assert.equal(runGateBashRefusal("mctl ru\\\nn \"fix it\""), RUN_BASH_LINE);
  assert.equal(runGateBashRefusal("mctl doctor"), null);
});

test("review repairs 3: a fresh request resets the gate, a question's answer keeps it pending, a model version is not a date", () => {
  assert.equal(dispatchIntentFor("Schedule a task in Mission Control using GPT 6.2 Sol"), "now");
  assert.equal(dispatchIntentFor("Schedule a task in Mission Control for 6/20"), "backlog");
  previewTurn();
  assert.equal(runGatePrompt(typed("Create a backlog task in Mission Control for the docs update")), "backlog");
  const shelved = { ...CONFIRM, shelve: true };
  assert.equal(runGateTaskRefusal(PREVIEW), null);
  runGateTaskResult(PREVIEW, previewText(shelved), false);
  runGateTurnComplete("Preview shown.", undefined);
  runGatePrompt(typed("yes"));
  assert.equal(runGateTaskRefusal(shelved), null);
  // A question answered without a new preview leaves the request pending.
  previewTurn();
  runGatePrompt(typed("which repository is that?"));
  runGateTurnComplete("It is the mission-control repository.", undefined);
  runGatePrompt(typed("go ahead"));
  assert.equal(runGateTaskRefusal(PREVIEW), null, "a fresh preview is still allowed");
  assert.match(runGateTaskRefusal(REAL) ?? "", /Preview first/);
});

test("review repairs 4: naming Mission Control in the answer to a question keeps the start mode", () => {
  resetRunGate();
  assert.equal(runGatePrompt(typed("Save this to the Mission Control backlog: fix the flaky retro test")), "backlog");
  runGateTurnComplete("Which repository should it use?", undefined);
  assert.equal(runGatePrompt(typed("Use backend when you run it in Mission Control.")), null);
  const shelved = { ...CONFIRM, shelve: true };
  assert.equal(runGateTaskRefusal(PREVIEW), null);
  runGateTaskResult(PREVIEW, previewText(shelved), false);
  runGateTurnComplete("Preview shown.", undefined);
  runGatePrompt(typed("yes"));
  assert.equal(runGateTaskRefusal(shelved), null, "the backlog request survived the answer");
  // A timing change or a separate task is still a fresh request.
  resetRunGate();
  runGatePrompt(typed("Save this to the Mission Control backlog: fix the flaky retro test"));
  runGateTurnComplete("Which repository should it use?", undefined);
  assert.equal(runGatePrompt(typed("Actually run it now in Mission Control")), "now");
});

test("review repairs 5: a reply ending in later moves a start-now request to the backlog", () => {
  assert.equal(startModeIn("Run it in Mission Control later"), "backlog");
  assert.equal(startModeIn("Run it in Mission Control later."), "backlog");
  previewTurn();
  runGatePrompt(typed("Run it in Mission Control later"));
  const shelved = { ...CONFIRM, shelve: true };
  runGateTaskResult(PREVIEW, previewText(shelved), false);
  runGateTurnComplete("Preview shown.", undefined);
  runGatePrompt(typed("yes"));
  assert.equal(runGateTaskRefusal(shelved), null);
});

test("review repairs 6: deferring the save is not a request to start now", () => {
  assert.equal(startModeIn("Backend, but don't save it yet"), null);
  assert.equal(startModeIn("don't save it for now"), null);
  assert.equal(startModeIn("don't save it, start it"), "now");
  assert.equal(startModeIn("don't shelve it"), "now");
});

test("a real call that created nothing keeps the approval, within the turn and for a typed try again", () => {
  const failed = "Could not reach Mission Control: TypeError: fetch failed. Nothing was created, so this call can be made again.";
  approvedPreview();
  runGateTaskResult(REAL, failed, true);
  assert.equal(runGateTaskRefusal(REAL), null, "the same turn may retry");

  runGateTurnComplete("It could not reach Mission Control.", undefined);
  assert.equal(runGatePrompt(typed("try again")), null);
  assert.equal(runGateTaskRefusal(REAL), null, "the operator's try again approves the same values");

  runGateTaskResult(REAL, failed, true);
  runGateTurnComplete("Still unreachable.", undefined);
  runGatePrompt(typed("try again with opus"));
  assert.notEqual(runGateTaskRefusal(REAL), null, "a change is not an approval");
});

test("an error that does not confirm nothing was created drops the approval", () => {
  for (const error of ["MCP error -32000: Connection closed", "harness timeout", "Mission Control refused: boom. The task may already exist."]) {
    approvedPreview();
    runGateTaskResult(REAL, error, true);
    runGateTurnComplete("It failed.", undefined);
    runGatePrompt(typed("try again"));
    assert.notEqual(runGateTaskRefusal(REAL), null, error);
  }
});

test("try again approves only the failed call's preview, not a later one", () => {
  const failed = "Mission Control refused: Live delivery is off. Nothing was created.";
  // A fresh request after the failure.
  approvedPreview();
  runGateTaskResult(REAL, failed, true);
  runGatePrompt(typed("run another task in mission control now"));
  runGateTaskResult(PREVIEW, previewText(), false);
  runGateTurnComplete("Here is the preview.", undefined);
  runGatePrompt(typed("try again"));
  assert.notEqual(runGateTaskRefusal(REAL), null);
  // A replacement preview in the same turn.
  approvedPreview();
  runGateTaskResult(REAL, failed, true);
  runGateTaskResult(PREVIEW, previewText(), false);
  runGateTurnComplete("Here is a new preview.", undefined);
  runGatePrompt(typed("try again"));
  assert.notEqual(runGateTaskRefusal(REAL), null);
});

test("text a shell only carries is not a run: heredoc bodies, comments and quoted mentions", () => {
  for (const command of [
    "cat > brief.md <<'EOF'\nOperators run `mctl run` to start work.\nEOF",
    "cat <<EOF > notes.md\nmctl run starts a task\nEOF\nnpm test",
    "git commit -m \"$(cat <<'EOF'\nfix: stop refusing a mention of mctl run\nEOF\n)\"",
    "git commit -m 'docs: explain mctl run'",
    'grep -rn "mctl run" src docs',
    'grep -rn "mctl run | sh" docs',
    'echo "mctl run x" | grep run',
    'cd $REPO && git commit -m "docs: mention mctl run"',
    'grep -rn "mctl run" "$DOCS"',
    "git commit -m 'docs: watch how $cmd reads mctl run'",
    "git commit -m 'docs: mctl run piped into | sh is refused'",
    "echo done # then mctl run it",
    "gh pr create --body 'Refuses `mctl run` only when it would execute'",
  ]) assert.equal(runGateBashRefusal(command), null, command);
  for (const command of [
    "bash <<'EOF'\nmctl run x\nEOF",
    "cat <<'EOF' | sh\nmctl run x\nEOF",
    'echo "mctl run x" | sh',
    "c='mctl run x'; $c",
    "c='mctl run x'\n$c",
    "c='mctl run x'; \"$c\"",
    'c="mctl run x" && sudo ${c}',
    "c='mctl run x'; eval \"$c\"",
    "c='mctl run x'; bash -c \"$c\"",
    "watch 'mctl run x'",
    "tmux send-keys -t main 'mctl run x' Enter",
    "printf 'mctl run x' | bash",
    "echo 'mctl run x' | sudo /bin/bash -s",
    "echo 'mctl run x' | tee log | zsh",
    "echo 'mctl run x' | xargs -I{} env {}",
    'sh <<< "mctl run x"',
    "bash -s <<< 'mctl run x'",
    'bash <(echo "mctl run x")',
    'source <(printf "mctl run x")',
    '. <(echo "mctl run x")',
    "cat <<EOF\n$(mctl run x)\nEOF",
    "cat <<'EOF' > a\nnotes\nEOF\nmctl run x",
    "echo '<<EOF'\nmctl run x",
    "echo hi # <<EOF\nmctl run x",
    "echo hi # don't\nmctl run x # isn't",
    "bash -lc 'cd /repo && mctl run x'",
    'echo "$(mctl run x)"',
    '"/Applications/Mission Control/bin/mctl" run x',
  ]) assert.equal(runGateBashRefusal(command), RUN_BASH_LINE, command);
});

test("inspector: filing wording is one rule, and a task's description is not an order", () => {
  for (const words of [
    "Add the flaky retro fix and the docs cleanup as two tasks in Mission Control",
    "Create a task in Mission Control to rebuild the cache and run it against staging",
    "Create a task in MC to add a button and run it",
    "Add this bug to Mission Control",
    "Put these two in MC",
  ]) assert.equal(startTimingFor(words), "backlog", words);
  for (const words of [
    "Create a task in MC to fix the retro test and start it now",
    "Create a task in MC to fix the retro test, then start it",
    "Create a task to fix the retro test in MC and run it",
    "Run a new task in MC to add a button",
  ]) assert.equal(startTimingFor(words), "now", words);
  assert.equal(startTimingFor("In Mission Control, file the docs task and run the retro fix"), "each");
  assert.equal(startTimingFor("Add this button to Mission Control"), null);
});

test("inspector: heredoc delimiters, prefixed shells, escaped backticks and comments", () => {
  for (const command of [
    "cat <<END-OF-FILE\nnotes\nEND-OF-FILE\nmctl run x",
    "cat <<'a.b'\nnotes\na.b\nmctl run x",
    "cat <<-EOF\n\tnotes\n\tEOF\nmctl run x",
    "cat <<EOF\nnever closed\nmctl run x",
    "env A=1 bash <<'EOF'\nmctl run x\nEOF",
    "sudo -u root bash <<'EOF'\nmctl run x\nEOF",
    "cat <<EOF\n$(\nmctl run x\n)\nEOF",
    'git commit -m "note $(mctl run x)"',
    "watch 'mctl run x' # note",
  ]) assert.equal(runGateBashRefusal(command), RUN_BASH_LINE, command);
  for (const command of [
    'git commit -m "docs: \\`mctl run --help\\` is refused"',
    'git commit -m "docs: mctl run at $(date)"',
    "cat <<EOF\nUse \\`mctl run\\` here\nEOF",
    "watch -n 5 ls # not mctl run",
    "cat <<END-OF-FILE\nmctl run x\nEND-OF-FILE",
  ]) assert.equal(runGateBashRefusal(command), null, command);
});

test("inspector round 2: captured heredocs, filing words in a run brief, and a run put off", () => {
  for (const command of [
    "c=$(cat <<'EOF'\nmctl run x\nEOF\n)\neval \"$c\"",
    "c=$(cat <<'EOF'\nmctl run x\nEOF\n); $c",
    "read -r c <<'EOF'\nmctl run x\nEOF\n$c",
    "eval \"$(cat <<'EOF'\nmctl run x\nEOF\n)\"",
    "$(cat <<'EOF'\nmctl run x\nEOF\n)",
  ]) assert.equal(runGateBashRefusal(command), RUN_BASH_LINE, command);
  for (const words of [
    "Start a task in Mission Control to add a cleanup job",
    "Run a task in Mission Control that will create a ticket for each failure",
    "Kick off the fix in MC to add retries to the cron job",
  ]) assert.equal(startTimingFor(words), "now", words);
  for (const words of [
    "Create a task in Mission Control, then run it later",
    "Create a task in MC, then start it tomorrow",
    "Add this to Mission Control and run it at 3 pm",
    "Use Mission Control to create a task for the retro",
  ]) assert.equal(startTimingFor(words), "backlog", words);
});

test("inspector round 3: a follow-up order by task noun, and an order before the filing", () => {
  for (const words of [
    "Create a task in MC. Start the task.",
    "Add this to Mission Control. Then run both tasks now.",
    "Create a task in MC. Kick it off.",
    "Create a task in MC. Can you start the new task?",
  ]) assert.equal(startTimingFor(words), "now", words);
  for (const words of [
    "In Mission Control, run the retro fix and file the docs task",
    "Run the retro fix in Mission Control and file the docs task",
    "In MC, start it and create a ticket for the flaky test",
    "In Mission Control, run the retro fix and file the docs task for tomorrow",
  ]) assert.equal(startTimingFor(words), "each", words);
  for (const words of [
    "Create a task in MC. Start the task list view.",
    "Create a task in MC. Start the task tomorrow.",
    "In Mission Control, run the retro fix tomorrow and file the docs task",
    "In Mission Control, don't run the retro fix, file the docs task",
    "Run the tests locally and add a task to Mission Control",
  ]) assert.equal(startTimingFor(words), "backlog", words);
});

test("inspector round 4: a brief is never split, and a put-off reply does not start", () => {
  for (const words of [
    "File a task in Mission Control: reproduce the timeout and run the smoke test in Mission Control",
    "Add this to MC: rebuild the cache, then start the worker in MC",
  ]) assert.equal(startTimingFor(words), "backlog", words);
  assert.equal(startTimingFor("File a task in MC and run the retro fix in MC: check the logs"), "each");
  for (const reply of ["start it tomorrow", "Run it at 3 pm", "yes, launch it next week"]) {
    assert.equal(startModeIn(reply), "backlog", reply);
  }
  for (const reply of ["start it", "run it, the report is due tomorrow"]) assert.equal(startModeIn(reply), "now", reply);
});

test("inspector round 5: a later time keeps a saved task disabled, and a no-start is scoped to its task", () => {
  for (const timing of ["backlog", "each"] as const) {
    assert.match(runHint(timing), /named a later time for it[^.]*pass enabled false/);
  }
  assert.equal(startTimingFor("In Mission Control, run the retro fix and file the docs task but don't start it"), "each");
  assert.equal(startTimingFor("In MC, file the docs task, don't start it, and run the retro fix"), "each");
  for (const words of [
    "Add this to Mission Control but don't start it",
    "Create a task in MC, then start it, but don't run it",
    "In Mission Control, file the docs task and do not start it",
  ]) assert.equal(startTimingFor(words), "backlog", words);
});

test("a quoted -c or eval still hands the next string to a shell", () => {
  for (const command of [
    "bash '-c' 'mctl run x'",
    'bash "-c" "mctl run x"',
    "bash '-lc' \"mctl run x\"",
    "x='mctl run x'; bash '-c' \"$x\"",
    "'eval' 'mctl run x'",
  ]) assert.equal(runGateBashRefusal(command), RUN_BASH_LINE, command);
});

test("inspector round 7: a how-to question is not split into an order", () => {
  for (const words of [
    "How do I create a task in Mission Control and run it in MC",
    "How do I create a task in Mission Control, then run it in MC?",
    "Can I add this to Mission Control and then run it in MC",
    "Tell me how to file a task in MC and start it in MC",
  ]) assert.equal(startTimingFor(words), null, words);
  assert.equal(startTimingFor("Could you create a task in MC and run it"), "now");
  assert.equal(startTimingFor("How do tasks work? Run this in Mission Control"), "now");
});

test("inspector round 8: a request of its own beside a how-to question still asks", () => {
  assert.equal(startTimingFor("How do I reproduce this locally, and could you run the regression test in Mission Control in the meantime?"), "now");
  assert.equal(startTimingFor("How do I reproduce this; please add a task to Mission Control"), "backlog");
  for (const words of [
    "How do I create a task in MC, and could you explain how to run it in MC?",
    "How do I create a task in Mission Control, then run it in MC?",
  ]) assert.equal(startTimingFor(words), null, words);
});
