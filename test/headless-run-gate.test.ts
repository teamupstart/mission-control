import assert from "node:assert/strict";
import test from "node:test";
import { MCTL_RUN_COMMAND, MCTL_RUN_PERMISSION_RULE, endsWithQuestion, readMctlRuns, runHint } from "../src/shared/headless-run-gate.ts";
import { resetRunGate, runGatePrompt, runGateRefusal, runGateTurnComplete } from "../src/modv2/hooks/run-gate.ts";

const typed = (text: string) => ({ text, origin: { kind: "composer" } });

test("the permission rule covers exactly the command form the hint names", () => {
  assert.equal(MCTL_RUN_PERMISSION_RULE, "Bash(mctl run:*)");
  const hint = runHint("now", "s1");
  assert.ok(hint.includes(`${MCTL_RUN_COMMAND} "<the task, in the operator's own words>" --session s1`));
  for (const flag of ["--kind", "--after-work", "--agent", "--model", "--effort", "--repo"]) assert.ok(hint.includes(flag), flag);
  assert.match(hint, /Do not ask them to confirm first/);
  assert.match(hint, /title, never an id/);
  assert.match(hint, /standalone brief of the agreed scope/);
  assert.ok(!hint.includes("--shelve"), "the backlog flag only rides a backlog request");
  assert.ok(runHint("backlog", "s1").includes("Add --shelve"));
  assert.ok(!/—/.test(hint), "no em dash in prose");
});

test("a clarifying question is a turn whose last line ends in a question mark", () => {
  assert.equal(endsWithQuestion("Which repository should it run in?"), true);
  assert.equal(endsWithQuestion("Looked at the repos.\n\nWhich one do you mean?  \n"), true);
  assert.equal(endsWithQuestion('Did you mean "the poller"?'), true);
  assert.equal(endsWithQuestion("Started it. Anything else?\nDone."), false);
  assert.equal(endsWithQuestion(""), false);
});

test("mctl run is read as its own command, with quotes as words", () => {
  assert.deepEqual(readMctlRuns("npm test"), { runs: [], nested: false });
  assert.deepEqual(readMctlRuns("mctl ls --json"), { runs: [], nested: false });
  assert.deepEqual(readMctlRuns('mctl run "fix it" --session s1'), { runs: [{ dryRun: false, sessions: ["s1"], shelve: false }], nested: false });
  assert.deepEqual(readMctlRuns("mctl run 'fix it' --session=s1 --kind bugfix"), { runs: [{ dryRun: false, sessions: ["s1"], shelve: false }], nested: false });
  assert.deepEqual(readMctlRuns("/usr/local/bin/mctl run x --dry-run"), { runs: [{ dryRun: true, sessions: [], shelve: false }], nested: false });
  // A flag inside the quoted prompt is words.
  assert.equal(readMctlRuns("mctl run --help").runs[0]?.dryRun, true, "usage only");
  assert.equal(readMctlRuns("mctl run -h").runs[0]?.dryRun, true, "usage only");
  assert.equal(readMctlRuns('mctl run "do it" --help').runs[0]?.dryRun, false, "help is the only word or it is a run");
  assert.deepEqual(readMctlRuns('mctl run "explain --dry-run --session evil" --session s1'), { runs: [{ dryRun: false, sessions: ["s1"], shelve: false }], nested: false });
  // A chain is read command by command.
  assert.deepEqual(
    readMctlRuns('cd /tmp && mctl run "a" --session s1; mctl run b --dry-run | cat'),
    { runs: [{ dryRun: false, sessions: ["s1"], shelve: false }, { dryRun: true, sessions: [], shelve: false }], nested: false },
  );
  // Wrappers and substitutions hide a run.
  assert.equal(readMctlRuns(`bash -c 'mctl run "x" --session s1'`).nested, true);
  assert.equal(readMctlRuns('mctl run "$(mctl run y)" --session s1').nested, true);
  assert.equal(readMctlRuns("bash <<< 'mctl run x'").nested, true, "a string fed to a shell is code");
});

test("the gate opens for a typed request the matcher flags, and nothing else", () => {
  resetRunGate();
  assert.equal(runGatePrompt(typed("what does this file do")), null);
  assert.ok(runGateRefusal("mctl run x --session s1", "s1"), "closed");
  assert.equal(runGatePrompt(typed("run this in mission control: fix it")), "now");
  assert.equal(runGateRefusal('mctl run "fix it" --session s1', "s1"), null);
  assert.equal(runGatePrompt(typed("save this to the mission control backlog")), "backlog");
  assert.equal(runGateRefusal('mctl run "x" --shelve --session s1', "s1"), null);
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
    assert.ok(runGateRefusal("mctl run x --session s1", "s1"), JSON.stringify(prompt.origin));
  }
  // Remote Control is the operator too.
  resetRunGate();
  assert.equal(runGatePrompt({ text: "run this in mission control", origin: { kind: "bridge" } }), "now");
  assert.equal(runGateRefusal("mctl run x --session s1", "s1"), null);
});

test("a clarifying question keeps the turn open for the typed reply, once", () => {
  resetRunGate();
  runGatePrompt(typed("run this in mission control"));
  runGateTurnComplete("Which repo?", undefined);
  assert.ok(runGateRefusal("mctl run x --session s1", "s1"), "the question's turn is over");
  assert.equal(runGatePrompt(typed("the poller one")), null, "a reply carries no hint of its own");
  assert.equal(runGateRefusal("mctl run x --session s1", "s1"), null);
  runGateTurnComplete("Started it.", undefined);
  runGatePrompt(typed("thanks"));
  assert.ok(runGateRefusal("mctl run x --session s1", "s1"));
  // A subagent's turn ending changes nothing.
  runGatePrompt(typed("run this in mission control"));
  runGateTurnComplete("done", "agent-1");
  assert.equal(runGateRefusal("mctl run x --session s1", "s1"), null);
});

test("usage-only help passes in a closed or open gate and never spends the one run", () => {
  resetRunGate();
  assert.equal(runGateRefusal("mctl run --help", "s1"), null, "closed gate");
  runGatePrompt(typed("run this in mission control: fix it"));
  assert.equal(runGateRefusal("mctl run --help", "s1"), null, "open gate, no session needed");
  assert.equal(runGateRefusal("mctl run 'fix it' --session s1", "s1"), null, "the one run is still available");
});

test("the run must name this session, and a dry run always passes", () => {
  resetRunGate();
  assert.equal(runGateRefusal("mctl run x --dry-run", "s1"), null, "closed gate, dry run");
  runGatePrompt(typed("run this in mission control"));
  assert.match(runGateRefusal("mctl run x --session other", "s1") ?? "", /--session s1/);
  assert.match(runGateRefusal("mctl run x", "s1") ?? "", /--session s1/);
  assert.match(runGateRefusal("mctl run x --session s1 --session other", "s1") ?? "", /--session s1/);
  assert.ok(runGateRefusal("mctl run x --session s1", null), "no session registered, so the run cannot be attributed");
  assert.match(runGateRefusal(`sh -c 'mctl run x --session s1'`, "s1") ?? "", /directly/);
  assert.equal(runGateRefusal("mctl run x --session s1 && mctl run y --dry-run", "s1"), null);
  assert.equal(runGateRefusal("mctl status", "s1"), null);
});

test("a refusal is one sentence that sends Claude back to the operator", () => {
  resetRunGate();
  const line = runGateRefusal("mctl run x --session s1", "s1")!;
  assert.match(line, /ask them/);
  assert.equal(line.split(/(?<=\.)\s/).length, 1);
});

test("quoting the command name or a literal backtick changes nothing", () => {
  assert.equal(readMctlRuns('"mctl" "run" x --session s1').runs.length, 1, "a quoted name is still a run");
  assert.equal(readMctlRuns("mctl run 'use `code` here' --session s1").nested, false, "a backtick in single quotes is text");
  assert.equal(readMctlRuns('mctl run "$(echo x)" --session s1').nested, true);
});

test("a backlog request must carry --shelve", () => {
  assert.ok(readMctlRuns('mctl run x --shelve --session s1').runs[0]?.shelve);
});

test("shell spellings that still run mctl run are read as runs", () => {
  const live = (command: string) => readMctlRuns(command).runs.filter((run) => !run.dryRun).length;
  assert.equal(live("echo `mctl run x --session other`"), 1, "a backtick runs its inside as a command");
  assert.equal(readMctlRuns("echo `mctl run x --session other`").nested, true);
  assert.equal(live('"mctl" run x --session s1'), 1);
  assert.equal(live("mct\\l run x --session s1"), 1);
  assert.equal(live('mctl "run" x --session s1'), 1);
  assert.equal(live("mc\\\ntl run x --session s1"), 1, "a backslash-newline joins the word");
  assert.equal(live('mctl ru\\\nn x --session s1'), 1);
  assert.equal(live('mctl run x --session s1 # --dry-run'), 1);
  assert.equal(readMctlRuns('mctl run x --session s1 # --dry-run').runs[0]?.dryRun, false, "a comment is not a flag");
  assert.equal(readMctlRuns('mctl run x --session s1 # --shelve').runs[0]?.shelve, false);
  assert.equal(readMctlRuns("mctl run 'a#b' --session s1").runs[0]?.sessions[0], "s1", "a quoted hash is text");
  assert.equal(readMctlRuns("mctl run x --session s1 --kind a#b").runs[0]?.dryRun, false, "an embedded hash does not start a comment");
});

test("a run in a loop or function, or behind a wrapper, is unreadable", () => {
  for (const command of [
    "for i in 1 2; do mctl run x --session s1; done",
    "while true; do mctl run x --session s1; done",
    "f() { mctl run x --session s1; }; f; f",
    "xargs mctl run x --session s1",
    "sudo mctl run x --session s1",
    "env FOO=1 nohup mctl run x --session s1",
  ]) assert.equal(readMctlRuns(command).nested, true, command);
  assert.equal(readMctlRuns("FOO=1 mctl run x --session s1").nested, false, "an assignment before the command is fine");
  assert.equal(readMctlRuns("if true; then mctl run x --session s1; fi").nested, false);
});

test("mentioning mctl run in commands that only print or search it is not a run", () => {
  for (const command of [
    'echo "mctl run is nice"',
    'grep -rn "mctl run" docs',
    'git commit -m "document mctl run"',
    "grep mctl run docs/headless-mode.md",
    "echo mctl run is how you start one",
    "rg 'mctl run'",
  ]) assert.deepEqual(readMctlRuns(command), { runs: [], nested: false }, command);
});

test("the hint keeps secrets out of the task", () => {
  assert.match(runHint("now", "s1"), /secret, token, password or credential/);
});

test("function-looking words in the task text are words, and a real definition is not", () => {
  assert.equal(readMctlRuns('mctl run "Fix validate() so it handles empty input" --session s1').nested, false);
  assert.equal(readMctlRuns("mctl run 'make foo() work' --session s1").nested, false);
  assert.equal(readMctlRuns("f() { mctl run x --session s1; }; f").nested, true);
  assert.equal(readMctlRuns("function f { mctl run x --session s1; }; f").nested, true);
  assert.equal(readMctlRuns("f () { mctl run x --session s1; }; f; f").nested, true, "a space before the parentheses");
  assert.equal(readMctlRuns("if true; then for i in 1 2; do mctl run x --session s1; done; fi").nested, true);
  assert.equal(readMctlRuns("time for i in 1 2; do mctl run x --session s1; done").nested, true);
  assert.equal(readMctlRuns('C="mctl run x --session s1"; $C').nested, true, "a variable that expands to the command");
  assert.equal(readMctlRuns("X=mctl; $X run x --session s1").nested, true);
  assert.equal(readMctlRuns("echo mctl run x --session s1 | sh").nested, true, "printed words piped into a shell");
  assert.equal(readMctlRuns("echo mctl run x --session s1 > /tmp/a.sh; sh /tmp/a.sh").nested, true);
  assert.equal(readMctlRuns("echo mctl run is fine && node script.js").nested, false);
});

test("a here-document body is input, not commands, and a quoted operator hides nothing", () => {
  const body = "mctl run x --session other\nmore text";
  assert.deepEqual(readMctlRuns(`cat <<'EOF'\n${body}\nEOF`), { runs: [], nested: false });
  assert.deepEqual(readMctlRuns(`gh pr create --body-file - <<"EOF"\n${body}\nEOF`), { runs: [], nested: false });
  assert.deepEqual(readMctlRuns(`cat <<\\EOF\n${body}\nEOF`), { runs: [], nested: false });
  assert.deepEqual(readMctlRuns(`cat <<-EOF\n\t${body}\n\tEOF`), { runs: [], nested: false });
  assert.equal(readMctlRuns(`cat <<EOF\n$(mctl run x --session other)\nEOF`).nested, true, "an unquoted body still substitutes");
  // The command after the body is still read.
  assert.equal(readMctlRuns(`cat <<'EOF'\nhello\nEOF\nmctl run x --session s1`).runs.length, 1);
  // A quoted or commented operator is not a here-document, so the lines after it are commands.
  assert.equal(readMctlRuns(`echo "<<EOF"\nmctl run x --session other\nEOF`).runs.length, 1);
  assert.equal(readMctlRuns(`echo hi # <<EOF\nmctl run x --session other\nEOF`).runs.length, 1);
  assert.equal(readMctlRuns("cat <<< 'mctl run x'\nmctl run y --session s1").runs.length, 1, "a here-string is not a here-document");
});

test("a here-document handed to a shell or interpreter is a script that runs", () => {
  const live = (command: string) => readMctlRuns(command).runs.length;
  assert.equal(live("bash <<'EOF'\nmctl run x --session other\nEOF"), 1);
  assert.equal(live("cat <<'EOF' | sh\nmctl run x --session other\nEOF"), 1);
  assert.equal(live("sh -s <<EOF\nmctl run x --session other\nEOF"), 1);
  assert.equal(live("cat <<'EOF'\nmctl run x --session other\nEOF"), 0, "a text consumer still gets a literal body");
});

test("a mention and an unrelated command in one call do not make a run", () => {
  for (const command of [
    "rg 'mctl run' docs && node scripts/check-doc-links.mjs",
    "grep -rn \"mctl run\" docs; python3 script.py",
    "echo mctl run is fine && bash build.sh",
    "git commit -m 'document mctl run' && sh deploy.sh",
  ]) assert.deepEqual(readMctlRuns(command), { runs: [], nested: false }, command);
  // What reaches an evaluator is still refused.
  assert.equal(readMctlRuns("printf 'mctl run x' | sh").nested, true);
  assert.equal(readMctlRuns("echo 'mctl run x' > /tmp/a.sh; bash /tmp/a.sh").nested, true);
  assert.equal(readMctlRuns("bash -c 'mctl run x'").nested, true);
});

test("a dot that names the current directory is not the source command", () => {
  for (const command of ["rg 'mctl run' .", "grep -rn \"mctl run\" . && echo done", "echo mctl run is here | grep -c ."]) {
    assert.deepEqual(readMctlRuns(command), { runs: [], nested: false }, command);
  }
  assert.equal(readMctlRuns(". ./a.sh; echo 'mctl run x' > a.sh").nested, true, "a dot as the command word still sources a file");
  assert.equal(readMctlRuns("echo 'mctl run x' > a.sh; . ./a.sh").nested, true);
});

test("flags are read the way the CLI reads them, whatever the quoting", () => {
  const read = (command: string) => readMctlRuns(command).runs[0]!;
  assert.deepEqual(read('mctl run x --session="s1"').sessions, ["s1"]);
  assert.deepEqual(read("mctl run x --session 's1'").sessions, ["s1"]);
  assert.deepEqual(read('mctl run x "--session" s1').sessions, ["s1"]);
  assert.equal(read('mctl run x "--dry-run" --session s1').dryRun, true);
  assert.deepEqual(read("mctl run x --kind --session --session s1").sessions, ["s1"], "a value that looks like a flag is a value");
  assert.deepEqual(read("mctl run x --session s1 -- --session other").sessions, ["s1"], "-- ends the flags");
  assert.equal(read('mctl run "explain --dry-run" --session s1').dryRun, false, "words inside a prompt are not flags");
});
