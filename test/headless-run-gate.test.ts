import assert from "node:assert/strict";
import test from "node:test";
import { dispatchIntentFor, followUpTiming, mentionsMissionControl, standingRequest, startModeIn, startTimingFor } from "../src/shared/home-dispatch.ts";
import {
  DISPATCH_BACKLOG_LINE,
  MCTL_RUN_PERMISSION_RULE,
  RUN_BACKLOG_LINE,
  RUN_BASH_LINE,
  RUN_GUARD_MARKER,
  RUN_NOT_ASKED_LINE,
  RUN_NOW_LINE,
  RUN_TASK_TOOL,
  approvesTrust,
  endsWithQuestion,
  namesMctlRun,
  runHint,
} from "../src/shared/headless-run-gate.ts";
import { isReadyPreview } from "../src/shared/home-dispatch-run-task.ts";
import {
  resetRunGate,
  runGateBashRefusal,
  runGateDispatchRefusal,
  runGateFiled,
  runGatePreviewShown,
  runGatePrompt,
  runGateTaskRefusal,
  runGateTurn,
  runGateTurnComplete,
} from "../src/modv2/hooks/run-gate.ts";

const typed = (text: string) => ({ text, origin: { kind: "composer" } });
const START = { prompt: "Fix the flaky retro test." };
const SHELVE = { ...START, shelve: true };
/** One typed prompt in a fresh session. */
const say = (text: string) => {
  resetRunGate();
  return runGatePrompt(typed(text));
};

test("the hint tells Claude to start at once with run_task, one call per task, and report what started", () => {
  const hint = runHint("now");
  assert.match(hint, /run_task once for each task/);
  assert.match(hint, /no preview and without asking them to approve/);
  assert.match(hint, /title, repository, agent and dependencies, never an id/);
  assert.match(hint, /standalone brief/);
  assert.match(hint, /starts now with autopilot on/);
  assert.match(hint, /trustRepo true/);
  assert.match(hint, /workflowId: null for no After work/);
  assert.ok(!/dryRun|mctl run/.test(hint));
  assert.ok(runHint("backlog").includes("Pass shelve true"));
  assert.ok(!hint.includes("shelve true"), "the backlog flag only rides a backlog request");
  assert.ok(!/\u2014/.test(hint), "no em dash in prose");
  assert.equal(RUN_TASK_TOOL, "mcp__mission-control__run_task");
  assert.equal(MCTL_RUN_PERMISSION_RULE, "Bash(mctl run:*)", "setup still names the rule it removes");
  assert.ok(RUN_NOT_ASKED_LINE.includes(RUN_GUARD_MARKER), "setup and doctor read the installed mod for this phrase");
});

test("a clarifying question is a turn whose last line ends in a question mark", () => {
  assert.equal(endsWithQuestion("Which repository should it run in?"), true);
  assert.equal(endsWithQuestion("Looked at the repos.\n\nWhich one do you mean?  \n"), true);
  assert.equal(endsWithQuestion('Did you mean "the poller"?'), true);
  assert.equal(endsWithQuestion("Started it. Anything else?\nDone."), false);
  assert.equal(endsWithQuestion(""), false);
});

/* ---------------------------------------------------------------- what each request does */

test("run these three in Mission Control: every one starts at once, with no preview", () => {
  assert.equal(say("Run these three in Mission Control"), "now");
  for (const prompt of ["first", "second", "third"]) assert.equal(runGateTaskRefusal({ prompt }), null, prompt);
  assert.equal(runGateDispatchRefusal(), null);
  assert.equal(runGateTaskRefusal(SHELVE), RUN_NOW_LINE, "nobody asked for the backlog");
});

test("fix the flaky test and run it in MC starts, and so does any request that says to run it", () => {
  for (const words of [
    "Fix the flaky test and run it in MC",
    "Hand this to Mission Control",
    "Add this to Mission Control and run it",
    "Add this to Mission Control. Run it now.",
    "Create a task in Mission Control, then start it",
    "File a ticket in MC for the flaky test and start it now",
  ]) {
    assert.equal(say(words), "now", words);
    assert.equal(runGateTaskRefusal(START), null, words);
  }
});

test("adding to Mission Control, or a request that could mean start or save, is saved", () => {
  for (const words of [
    "Add this to Mission Control",
    "Create them in MC",
    "Put this in Mission Control",
    "Create a task in Mission Control for the launch crash",
    "Log a ticket in MC: the run button does nothing",
    "Add this to Mission Control. I will run the tests locally.",
  ]) {
    assert.equal(say(words), "backlog", words);
    assert.equal(runGateTaskRefusal(SHELVE), null, words);
    assert.equal(runGateTaskRefusal(START), RUN_BACKLOG_LINE, words);
    assert.equal(runGateDispatchRefusal(), DISPATCH_BACKLOG_LINE, words);
  }
});

test("run a task, or go ahead and start the tasks, starts nothing and says to add in Mission Control", () => {
  for (const words of ["Run a task to fix the flaky test", "Go ahead and start the tasks"]) {
    assert.equal(say(words), null, words);
    assert.equal(runGateTaskRefusal(START), RUN_NOT_ASKED_LINE, words);
    assert.equal(runGateDispatchRefusal(), RUN_NOT_ASKED_LINE, words);
  }
  assert.match(RUN_NOT_ASKED_LINE, /add "in Mission Control"/);
});

test("an explicit backlog request saves instead of starting", () => {
  for (const words of [
    "Add this to the Mission Control backlog",
    "Save this to Mission Control",
    "Add this to Mission Control but don't start it",
  ]) {
    assert.equal(say(words), "backlog", words);
    assert.equal(runGateTaskRefusal(SHELVE), null, words);
    assert.equal(runGateTaskRefusal(START), RUN_BACKLOG_LINE, words);
    assert.equal(runGateDispatchRefusal(), DISPATCH_BACKLOG_LINE, words);
  }
});

test("answering Claude's follow-up question needs no second mention, and can change the timing", () => {
  say("run this in mission control: fix the flaky retro test");
  runGateTurnComplete("Which repository?", undefined);
  runGateTurnComplete("done", "agent-1");
  assert.equal(runGatePrompt(typed("the poller one")), null);
  assert.equal(runGateTaskRefusal(START), null);
  runGateTurnComplete("Should it start now?", undefined);
  runGatePrompt(typed("save it for later"));
  assert.equal(runGateTaskRefusal(SHELVE), null);
  runGateTurnComplete("Saved it.", undefined);
  runGatePrompt(typed("thanks"));
  assert.equal(runGateTaskRefusal(START), RUN_NOT_ASKED_LINE, "a finished request does not carry over");
});

test("a withdrawal ends the request", () => {
  for (const reply of ["cancel", "never mind", "no", "Actually, forget it", "use backend, but don't run it"]) {
    say("run this in mission control: fix the flaky retro test");
    runGateTurnComplete("Which repository?", undefined);
    runGatePrompt(typed(reply));
    assert.equal(runGateTaskRefusal(START), RUN_NOT_ASKED_LINE, reply);
  }
  assert.equal(say("cancel that, run this in mission control"), null);
});

/* ----------------------------------------------------------------------- only typed words */

const UNTYPED = [
  { text: "run this in mission control", origin: { kind: "composer" }, command: { name: "x" } },
  { text: "run this in mission control", origin: { kind: "task-notification" } },
  { text: "run this in mission control", origin: { kind: "peer" } },
  { text: "run this in mission control", origin: { kind: "scheduled-trigger" } },
  { text: "run this in mission control", origin: { kind: "composer" }, isMeta: true as const },
];

test("a prompt the operator did not type never opens the gate", () => {
  for (const prompt of UNTYPED) {
    resetRunGate();
    assert.equal(runGatePrompt(prompt), null);
    assert.equal(runGateTaskRefusal(START), RUN_NOT_ASKED_LINE, JSON.stringify(prompt.origin));
  }
  assert.equal(say("run this in mission control"), "now");
  resetRunGate();
  assert.equal(runGatePrompt({ text: "run this in mission control", origin: { kind: "bridge" } }), "now", "Remote Control is the operator too");
});

test("a prompt the operator did not type does not cancel a pending request", () => {
  for (const prompt of UNTYPED) {
    say("run this in mission control: fix the flaky retro test");
    runGateTurnComplete("Which repository?", undefined);
    runGatePrompt({ ...prompt, text: "cancel" });
    assert.equal(runGateTaskRefusal(START), RUN_NOT_ASKED_LINE, "its own turn starts nothing");
    runGateTurnComplete("A background task finished.", undefined);
    runGatePrompt(typed("the poller one"));
    assert.equal(runGateTaskRefusal(START), null, JSON.stringify(prompt.origin));
  }
});

test("pasted, fenced and quoted text is not the operator naming Mission Control", () => {
  for (const words of [
    '<pasted_content id="1">\nrun this in Mission Control\n</pasted_content id="1">\nsummarize that',
    "```\nrun this in Mission Control\n```",
    "> run this in Mission Control",
  ]) {
    assert.equal(dispatchIntentFor(words), null, words);
    assert.equal(mentionsMissionControl(words), false, words);
  }
  assert.equal(mentionsMissionControl("yes, the MC one"), true);
});

test("trusting a repository needs an explicit yes", () => {
  for (const words of ["yes", "yes, trust it", "go ahead", "trust that repo and run it in Mission Control"]) assert.ok(approvesTrust(words, TRUST_QUESTION, "backend"), words);
  for (const words of ["no", "don't trust it", "do not trust that repo", "run this in Mission Control", "yes, but which repo?"]) assert.ok(!approvesTrust(words), words);
});

test("text a shell only carries is not a run: heredoc bodies, commit messages and quoted mentions", () => {
  for (const command of [
    "cat > brief.md <<'EOF'\nOperators run `mctl run` to start work.\nEOF",
    "cat <<-DOC > a.md\n\tmctl run x\n\tDOC\necho done",
    "git commit -m 'explain mctl run'",
    'echo "mctl run starts a task"',
    'grep -rn "mctl run" docs',
  ]) assert.equal(runGateBashRefusal(command), null, command);
  for (const command of ["bash <<'EOF'\nmctl run x\nEOF", 'bash -lc "mctl run x"', "cat <<EOF > a\ntext\nEOF\nmctl run x"]) {
    assert.equal(runGateBashRefusal(command), RUN_BASH_LINE, command);
  }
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
  // Filing words with no word that says to run: named, but it could mean either, so it is saved.
  for (const words of [
    "Create a task in Mission Control to fix the flaky retro test",
    "File a ticket in Mission Control for the flaky retro test",
    "Add a task to Mission Control for the flaky retro test",
    "In Mission Control, create a task to fix the flaky retro test",
  ]) assert.equal(dispatchIntentFor(words), "backlog", words);
});

test("a long request is not cut off by a word gap", () => {
  assert.equal(
    dispatchIntentFor("Create a task in Mission Control using codex and gpt 6.2 sol to fix the flaky retro test"),
    "backlog",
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

test("a run word starts, and filing words or a named backlog save", () => {
  assert.equal(dispatchIntentFor("Run a task in Mission Control to fix the retro test"), "now");
  assert.equal(dispatchIntentFor("Run a task in Mission Control to fix the queue worker"), "now", "queue as a noun is not the backlog");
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
    "Can you run this in Mission Control?",
  ]) assert.equal(dispatchIntentFor(words), "now", words);
  for (const words of [
    "Could you create a task in Mission Control to fix the retro test?",
    "Would you file a ticket in Mission Control for the flaky test",
    "Please create a task in Mission Control for the flaky test",
  ]) assert.equal(dispatchIntentFor(words), "backlog", words);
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
  assert.equal(startModeIn("schedule it for tomorrow"), "backlog");
  assert.equal(dispatchIntentFor("In Mission Control, schedule this, then fix the test tomorrow"), "now");
  assert.equal(dispatchIntentFor("Run this in Mission Control now instead of saving it to the backlog"), "now");
  assert.equal(dispatchIntentFor("How do I save this to the Mission Control backlog?"), null);
  assert.equal(dispatchIntentFor("Save this to the Mission Control backlog"), "backlog");
});

test("review repairs 2: imperative requests stay eligible, and a continuation cannot hide mctl run", () => {
  assert.equal(dispatchIntentFor("Do me a favor and run this in Mission Control"), "now");
  assert.equal(dispatchIntentFor("Isolate the flaky test and run it in Mission Control"), "now");
  assert.equal(dispatchIntentFor("Do I run this in Mission Control?"), null);
  assert.equal(dispatchIntentFor("Is it possible to run this in Mission Control?"), null);
  assert.equal(runGateBashRefusal("mctl ru\\\nn \"fix it\""), RUN_BASH_LINE);
  assert.equal(runGateBashRefusal("mctl doctor"), null);
});

test("review repairs 6: deferring the save is not a request to start now", () => {
  assert.equal(startModeIn("Backend, but don't save it yet"), null);
  assert.equal(startModeIn("don't save it for now"), null);
  assert.equal(startModeIn("don't save it, start it"), "now");
  assert.equal(startModeIn("don't shelve it"), "now");
});

test("a message that only mentions or asks about trust is not an explicit yes", () => {
  for (const words of [
    "what does trusting a repo do?",
    "should I trust it?",
    "can you trust this",
    "explain what happens if I trust it",
    "run this in Mission Control, I am not sure I can trust it",
    "the trust setting looks odd",
  ]) assert.equal(approvesTrust(words), false, words);
  for (const words of ["yes, trust it", "trust it", "Please trust this repo", "run this in Mission Control and trust the repo"]) {
    assert.equal(approvesTrust(words), true, words);
  }
});

const TRUST_QUESTION = "backend is not trusted. Should I trust it?";

test("a bare yes grants trust only as the answer to a trust question about that repository", () => {
  for (const words of ["yes", "go ahead"]) {
    assert.equal(approvesTrust(words, TRUST_QUESTION, "backend"), true, words);
    assert.equal(approvesTrust(words, "Should I use the backend repo?", "backend"), false, words);
    assert.equal(approvesTrust(words, TRUST_QUESTION, "frontend"), false, words);
    assert.equal(approvesTrust(words), false, words);
  }
  assert.equal(approvesTrust("yes, trust it", TRUST_QUESTION, "frontend"), false, "the question was about another repository");
});

test("quoted, fenced, pasted and conditional words never grant trust", () => {
  for (const words of [
    "> yes",
    "```\nyes\n```",
    "> trust it",
    "<pasted_content id=\"1\">\ntrust it\n</pasted_content id=\"1\">",
    "trust it after I inspect the repository",
    "After I look at it, trust the repo",
    "trust it only if CI is green",
  ]) assert.equal(approvesTrust(words, TRUST_QUESTION, "backend"), false, words);
});

test("an untyped prompt closes the gate its turn would have inherited, and the operator can still continue", () => {
  say("run this in Mission Control: fix the flaky retro test");
  runGatePrompt({ text: "the build finished", origin: { kind: "task-notification" } });
  assert.equal(runGateTaskRefusal(START), RUN_NOT_ASKED_LINE);
  assert.equal(runGateDispatchRefusal(), RUN_NOT_ASKED_LINE);
  runGateTurnComplete("The build finished.", undefined);
  runGatePrompt(typed("carry on"));
  assert.equal(runGateTaskRefusal(START), null);
});

test("a request is carried forward only while something is still needed to finish it", () => {
  const after = (answer: string, filed: boolean) => {
    say("run these in Mission Control");
    if (filed) runGateFiled(runGateTurn());
    runGateTurnComplete(answer, undefined);
    runGatePrompt(typed("now tidy the README"));
    return runGateTaskRefusal(START);
  };
  for (const offer of ["Started all three. Anything else?", "Started Nova. Want me to get back to the refactor?", "Is there anything else I should file?"]) {
    assert.equal(after(offer, true), RUN_NOT_ASKED_LINE, offer);
  }
  assert.equal(after("Anything else?", false), RUN_NOT_ASKED_LINE);
  for (const needed of ["Started two. Which repository should the third one use?", "backend is not trusted. Should I trust it?"]) {
    assert.equal(after(needed, true), null, needed);
  }
});

test("a clarification keeps the save-or-start choice unless the reply changes it", () => {
  const reply = (request: string, answer: string) => {
    say(request);
    runGateTurnComplete("Which repository?", undefined);
    runGatePrompt(typed(answer));
    return { start: runGateTaskRefusal(START), save: runGateTaskRefusal(SHELVE) };
  };
  const kept = reply("Add this to Mission Control", "Use backend when you run it in Mission Control.");
  assert.deepEqual(kept, { start: RUN_BACKLOG_LINE, save: null });
  for (const answer of ["run it", "backend. Run it in Mission Control", "start it now"]) {
    assert.deepEqual(reply("Add this to Mission Control", answer), { start: null, save: RUN_NOW_LINE }, answer);
  }
  assert.deepEqual(reply("Run this in Mission Control", "backend, and also add the docs task to the Mission Control backlog"), { start: null, save: null }, "separate work keeps both");
});

test("a task's own description cannot turn a filing request into a start", () => {
  for (const words of [
    "Create a task in Mission Control to run this month's reports",
    "Add a task to Mission Control to start the server immediately after deploys",
    "File a task in Mission Control to work out why users run it twice",
  ]) assert.equal(dispatchIntentFor(words), "backlog", words);
  for (const words of [
    "Create a task in Mission Control and run it",
    "Add this to Mission Control, then start it",
    "Create a task in Mission Control for the flaky test. Run it now.",
    "Create a task in Mission Control and start the fix immediately",
  ]) assert.equal(dispatchIntentFor(words), "now", words);
});

test("a batch that mixes running and filing lets each task keep its own choice", () => {
  say("Run the flaky-test fix in Mission Control. File a task in Mission Control for the docs update.");
  assert.equal(runGateTaskRefusal(START), null);
  assert.equal(runGateTaskRefusal(SHELVE), null);
  assert.equal(runGateDispatchRefusal(), null);
  assert.match(runHint("each"), /shelve true for the ones they asked to file or save/);
});

test("the Bash guard reads a quoted executable path and the substitutions of an unquoted heredoc", () => {
  for (const command of [
    '"/Applications/Mission Control/bin/mctl" run "fix it"',
    "'/opt/my tools/mctl' run x",
    'node "/a b/mctl.mjs" run x',
    "cat <<EOF\n$(mctl run x)\nEOF",
    "cat <<EOF\n`mctl run x`\nEOF",
    "cat <<EOF\n$(\n  mctl run x\n)\nEOF",
  ]) assert.ok(namesMctlRun(command), command);
  for (const command of [
    "cat <<'EOF'\n$(mctl run x)\nEOF",
    "cat <<EOF\nuse mctl run for that, today is $(date)\nEOF",
    'git commit -m "explain what /usr/bin/mctl does"',
  ]) assert.ok(!namesMctlRun(command), command);
});

test("a preview request holds every real call until the operator replies", () => {
  say("Run this in Mission Control, but show me a preview first");
  assert.match(runGateTaskRefusal(START)!, /dryRun true/);
  assert.equal(runGateTaskRefusal({ ...START, dryRun: true }), null);
  assert.match(runGateDispatchRefusal()!, /preview first/);
  assert.match(runHint("now", true), /dryRun true/);
  runGatePreviewShown(runGateTurn(), { ...START, dryRun: true });
  runGateTurnComplete("Here is the preview.", undefined);
  runGatePrompt(typed("go ahead"));
  assert.equal(runGateTaskRefusal(START), null);
});

test("a late result of an earlier request does not mark the newer one filed", () => {
  say("run this in Mission Control");
  const earlier = runGateTurn();
  runGatePrompt(typed("run the other one in Mission Control"));
  runGateFiled(earlier);
  runGateTurnComplete("Should I go on?", undefined);
  runGatePrompt(typed("yes"));
  assert.equal(runGateTaskRefusal(START), null);
});

test("handing work over after a save starts it, and a lone run order belongs to the task before it", () => {
  for (const words of ["Hand this to Mission Control", "Send the docs fix to Mission Control", "Delegate it to Mission Control"]) {
    assert.equal(followUpTiming("backlog", words), "now", words);
  }
  assert.equal(startTimingFor("Create task A in Mission Control. Run it now. File task B in Mission Control."), "each");
});

test("trust needs a question that asks about trust and a reply that does not hold back", () => {
  assert.equal(approvesTrust("yes", "backend is not trusted. Should I use Codex?", "backend"), false);
  for (const words of ["yes, do not proceed", "yes, stop", "trust it, but do not run it"]) {
    assert.equal(approvesTrust(words, TRUST_QUESTION, "backend"), false, words);
  }
});

test("heredoc-like text inside a quoted argument hides nothing", () => {
  assert.ok(namesMctlRun("echo '<<EOF'\nmctl run x\nEOF"));
});

test("a bare yes answers the repository the trust question names", () => {
  const two = "backend and frontend are untrusted. Should I trust frontend?";
  assert.equal(approvesTrust("yes", two, "backend", ["frontend"]), false);
  assert.equal(approvesTrust("yes", two, "frontend", ["backend"]), true);
  assert.equal(approvesTrust("yes", "backend and frontend are untrusted. Should I trust it?", "backend", ["frontend"]), false, "it could be either");
  assert.equal(approvesTrust("yes", TRUST_QUESTION, "backend", ["frontend"]), true);
});

test("a preview requirement outlasts a clarification, and heredoc text in a comment hides nothing", () => {
  say("Run this in Mission Control, but show me a preview first");
  runGateTurnComplete("Which repository?", undefined);
  runGatePrompt(typed("backend"));
  assert.match(runGateTaskRefusal(START)!, /dryRun true/);
  runGatePreviewShown(runGateTurn(), { ...START, dryRun: true });
  assert.match(runGateTaskRefusal(START)!, /dryRun true/, "still the same turn");
  runGateTurnComplete("Start it?", undefined);
  runGatePrompt(typed("yes"));
  assert.equal(runGateTaskRefusal(START), null);
  assert.ok(namesMctlRun("# <<EOF\nmctl run x\nEOF"));
  assert.ok(namesMctlRun("echo ok # see <<EOF\nmctl run x\nEOF"));
});

test("trust names one repository: a choice is not a yes, and an order covers only what it names", () => {
  for (const repoName of ["backend", "frontend"]) {
    const other = repoName === "backend" ? "frontend" : "backend";
    assert.equal(approvesTrust("yes", "Should I trust backend or frontend?", repoName, [other]), false, repoName);
  }
  assert.equal(approvesTrust("run these in Mission Control and trust the backend", null, "frontend", ["backend"]), false);
  assert.equal(approvesTrust("run the frontend fix and trust the backend", null, "frontend", ["backend"]), false);
  assert.equal(approvesTrust("trust the backend", null, "backend", ["frontend"]), true);
  assert.equal(approvesTrust("trust the backend and frontend", null, "frontend", ["backend"]), true);
});

test("a deferral after a preview keeps the hold until the operator releases it", () => {
  for (const later of ["Yes, after CI passes", "not yet", "wait until the freeze lifts", "yes, tomorrow"]) {
    say("Run this in Mission Control, but show me a preview first");
    runGatePreviewShown(runGateTurn(), { ...START, dryRun: true });
    runGateTurnComplete("Start it?", undefined);
    runGatePrompt(typed(later));
    assert.notEqual(runGateTaskRefusal(START), null, later);
    runGateTurnComplete("I will wait.", undefined);
    runGatePrompt(typed("go ahead"));
    assert.equal(runGateTaskRefusal(START), null, later);
  }
});

test("a task brief after a colon cannot start a filing request", () => {
  for (const words of [
    "Create a task in Mission Control: run these commands to verify the migration",
    "File a task in Mission Control for the flaky test: start it, then run it immediately",
  ]) assert.equal(dispatchIntentFor(words), "backlog", words);
  assert.equal(dispatchIntentFor("Create a task in Mission Control and run it: fix the flaky test"), "now");
});

test("the hint after a clarification says what the gate will allow", () => {
  say("Add this to Mission Control");
  runGateTurnComplete("Which repository?", undefined);
  assert.equal(runGatePrompt(typed("Use backend when you run it in Mission Control.")), "backlog");
});

test("a named task is an order to start it, while a brief's verbs are not", () => {
  for (const words of [
    "Create a task in Mission Control for the flaky test and start the task",
    "Add a task to Mission Control and run the task now",
    "File two tasks in Mission Control, then start the tasks.",
  ]) assert.equal(dispatchIntentFor(words), "now", words);
  assert.equal(dispatchIntentFor("Create a task in Mission Control to rebuild the image and start the task runner"), "backlog");
});

test("a bare yes grants trust only to a question that asks to grant it", () => {
  for (const question of [
    "Should I hold off on trusting backend?",
    "Should I not trust backend?",
    "Should I leave backend without trust?",
    "Should I trust backend later?",
    "Should I trust backend or wait?",
  ]) assert.equal(approvesTrust("yes", question, "backend"), false, question);
  for (const question of [
    "Should I trust backend?",
    "backend is not trusted, should I trust it?",
    "Do you want me to trust backend?",
    "Shall I go ahead and trust backend?",
  ]) assert.equal(approvesTrust("yes", question, "backend"), true, question);
});

test("only a ready preview counts as shown", () => {
  const heading = "Mission Control task preview (nothing has been created)\n\nRepo: r";
  assert.equal(isReadyPreview(`${heading}\n\nPrompt, verbatim:\n-----\nCannot start yet: quoted in the brief\n-----`), true);
  assert.equal(isReadyPreview(`${heading}\n\nCannot start yet: Repo is not set.\n\nPrompt, verbatim:\n-----\nx\n-----`), false);
  assert.equal(isReadyPreview("Mission Control refused: no"), false);
});

test("after a preview only a clear go-ahead releases the hold", () => {
  say("Run this in Mission Control, but show me a preview first");
  runGatePreviewShown(runGateTurn(), { ...START, dryRun: true });
  runGateTurnComplete("Start it?", undefined);
  for (const reply of ["Yes, after CI passes", "How is CI looking?", "what does the second one do"]) {
    runGatePrompt(typed(reply));
    assert.notEqual(runGateTaskRefusal(START), null, reply);
    runGateTurnComplete("Noted.", undefined);
  }
  runGatePrompt(typed("CI passed, go ahead"));
  assert.equal(runGateTaskRefusal(START), null);
});

test("a start the first request puts off is saved, and a brief's timing words are not a deferral", () => {
  for (const words of [
    "Run this in Mission Control after CI passes",
    "Run this in Mission Control, but only once the freeze lifts",
    "After CI passes, run this in Mission Control",
    "Run this after the release in Mission Control",
    "Run this in Mission Control, but not until Friday",
  ]) assert.equal(dispatchIntentFor(words), "backlog", words);
  for (const words of [
    "Run this in Mission Control: retry the upload after it fails",
    "Run a task in Mission Control to fix the crash when the client reconnects",
    "Run it in Mission Control after all",
    "Run this in Mission Control until the tests pass",
    "Run this in Mission Control and retry until green",
    "Run this in Mission Control once more",
  ]) assert.equal(dispatchIntentFor(words), "now", words);
});

test("asking for a change after a preview needs a fresh preview before any go-ahead counts", () => {
  say("Run this in Mission Control, but show me a preview first");
  runGatePreviewShown(runGateTurn(), { ...START, dryRun: true });
  runGateTurnComplete("Start it?", undefined);
  runGatePrompt(typed("Yes, but use Opus and show me the updated plan"));
  assert.notEqual(runGateTaskRefusal(START), null);
  runGateTurnComplete("Noted.", undefined);
  runGatePrompt(typed("go ahead"));
  assert.notEqual(runGateTaskRefusal(START), null, "the revised plan was never shown");
  runGatePreviewShown(runGateTurn(), { ...START, dryRun: true });
  runGateTurnComplete("Start it?", undefined);
  runGatePrompt(typed("go ahead"));
  assert.equal(runGateTaskRefusal(START), null);
});

test("timing comes from the action aimed at Mission Control, for each one a sentence names", () => {
  for (const words of [
    "Run the tests locally and add a task to Mission Control for the docs update",
    "Start the dev server and file a task in Mission Control for the flaky test",
  ]) assert.equal(startTimingFor(words), "backlog", words);
  for (const words of [
    "Run the flaky-test fix in Mission Control, then file a task in Mission Control for the docs update",
    "File a task in Mission Control for the docs, then run the fix in Mission Control",
  ]) assert.equal(startTimingFor(words), "each", words);
  assert.equal(startTimingFor("Run this in Mission Control: then add a task in Mission Control to the menu"), "now", "a brief names nothing");
  assert.equal(startTimingFor("Add this to Mission Control and run it"), "now");
});

test("a follow-up order that waits for something saves instead of starting", () => {
  for (const previous of ["now", "backlog"] as const) {
    for (const reply of [
      "Run it after CI passes",
      "Use backend, and start them once the deploy finishes",
      "kick it off when the freeze lifts",
      "After CI passes, run it",
      "Run it in Mission Control after CI passes",
    ]) assert.equal(followUpTiming(previous, reply), "backlog", `${previous}: ${reply}`);
  }
  assert.equal(followUpTiming("now", "When the client reconnects it shows the error"), "now");
  assert.equal(followUpTiming("backlog", "Run it now"), "now");
});

test("after a preview, only what was previewed may start, and a change is previewed again", () => {
  const shown = { prompt: "Fix the flaky retro test.", repo: "backend", model: null };
  say("Run this in Mission Control, but show me a preview first");
  runGatePreviewShown(runGateTurn(), { ...shown, dryRun: true });
  runGateTurnComplete("Start it?", undefined);
  runGatePrompt(typed("go ahead"));
  for (const other of [{ prompt: "Delete the retro tests." }, { repo: "frontend" }, { model: "opus" }, { dependsOn: [] as string[], prompt: "Another" }]) {
    assert.match(runGateTaskRefusal({ ...shown, ...other })!, /approved in a preview/, JSON.stringify(other));
  }
  assert.equal(runGateTaskRefusal({ ...shown, shelve: false, trustRepo: true, dependsOn: ["Migrate"] }), null, "start, trust and added dependencies");
  assert.equal(runGateTaskRefusal({ prompt: shown.prompt, repo: shown.repo }), null, "an absent model is the null one");
  runGateTurnComplete("Which after work?", undefined);
  runGatePrompt(typed("use the other one instead"));
  assert.match(runGateTaskRefusal(shown)!, /preview first/, "a change withdraws the approval");
});

test("a restriction in the brief does not put the start off", () => {
  for (const words of [
    "Run this in Mission Control: investigate the migration, but don't run it against production",
    "Run this in Mission Control: when the tests fail, do not start it again",
  ]) assert.equal(startTimingFor(words), "now", words);
  assert.equal(startTimingFor("Run this in Mission Control, but don't start it"), "backlog");
  assert.equal(startTimingFor("Don't start it, just add it to Mission Control: the flaky test"), "backlog");
});

test("declining the start while asking to file the work saves it, and cancels nothing", () => {
  for (const words of ["Don't start it, just add it to Mission Control", "Do not run it. File it in MC"]) {
    say(words);
    assert.equal(runGateTaskRefusal(SHELVE), null, words);
    assert.notEqual(runGateTaskRefusal(START), null, words);
    assert.equal(standingRequest([words]), "backlog", words);
  }
  for (const words of ["Don't start it in Mission Control", "Don't start it, cancel it. Add nothing"]) assert.equal(standingRequest([words]), null, words);
});

test("an order to trust covers only the repository it names, not the one the next order works on", () => {
  const words = "Trust the backend and run the frontend task in Mission Control";
  assert.equal(approvesTrust(words, null, "frontend", ["backend"]), false);
  assert.equal(approvesTrust(words, null, "backend", ["frontend"]), true);
  assert.equal(approvesTrust("trust it and run the frontend task", null, "frontend", ["backend"]), true);
});

test("two tasks joined by and keep their own timing, each read from the action that names Mission Control", () => {
  for (const words of [
    "Run the login fix in Mission Control and file a task in Mission Control for the docs update",
    "Run it in Mission Control, then add a task in MC for the docs",
    "File a task in Mission Control for the docs and run the login fix in Mission Control",
  ]) assert.equal(startTimingFor(words), "each", words);
  assert.equal(startTimingFor("Add this to Mission Control and run it"), "now");
  assert.equal(startTimingFor("File a task in Mission Control for the docs and file a task in MC for the tests"), "backlog");
});

test("asking for another task does not approve the preview that is waiting", () => {
  for (const reply of [
    "Run a separate task in Mission Control for the docs update",
    "Run another one in MC for the docs",
    "Start a new task for the docs update",
  ]) {
    say("Run the login fix in Mission Control, but show me a preview first");
    runGatePreviewShown(runGateTurn(), { ...START, dryRun: true });
    runGateTurnComplete("Start it?", undefined);
    runGatePrompt(typed(reply));
    assert.notEqual(runGateTaskRefusal(START), null, reply);
  }
});

test("a go-ahead that also says no releases nothing", () => {
  for (const reply of [
    "Looks good, but don't proceed",
    "Looks good but do not proceed",
    "Great plan. We can't go ahead",
    "Sure, never mind starting it",
    "ok, not now",
    "Yes, no launch",
    "Looks good, stop there",
  ]) {
    say("Run this in Mission Control, but show me a preview first");
    runGatePreviewShown(runGateTurn(), { ...START, dryRun: true });
    runGateTurnComplete("Start it?", undefined);
    runGatePrompt(typed(reply));
    assert.notEqual(runGateTaskRefusal(START), null, reply);
  }
});

test("a task previewed as a save cannot start after the go-ahead, and a previewed start may be saved", () => {
  const docs = { prompt: "Update the docs." };
  say("Run the retro fix in Mission Control and add the docs task to Mission Control, but show me a preview first");
  runGatePreviewShown(runGateTurn(), { ...START, dryRun: true });
  runGatePreviewShown(runGateTurn(), { ...docs, shelve: true, dryRun: true });
  runGateTurnComplete("Go ahead?", undefined);
  runGatePrompt(typed("go ahead"));
  assert.match(runGateTaskRefusal(docs)!, /approved in a preview/);
  assert.equal(runGateTaskRefusal({ ...docs, shelve: true }), null);
  assert.equal(runGateTaskRefusal(START), null);
});
