import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createV2Fixture } from "./helpers/workflow-v2.ts";
import { OPEN_PR, attached, git, secondRepo, step, stepsV2, type StepFixture } from "./helpers/workflow-v2-steps.ts";
import { tempDir } from "./temp-root.mjs";

// What a step asks for, how V2 knows that it is done, and what happens when it isn't: every row of
// the two tables in docs/plans/workflows-v2/plan.md, section 3.8, and phase 5, section 5.

const home = tempDir("mission-workflow-v2-steps-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const commit = (root: string) => { git(root, "add", "-A"); git(root, "commit", "-qm", "work"); };
const rowOf = (f: StepFixture, id: string) => f.store.resultsOf(f.run().id).filter((row) => row.nodeId === id).at(-1)!;
const ended = (f: StepFixture) => [f.run().state, f.run().result];

/** Submit, and have every judge that is asked pass the work. */
async function passed(f: StepFixture): Promise<void> {
  await f.submit("Done.");
  f.judges.pass(...f.judges.open);
  await f.pass(11 * SECOND);
}

test("a step whose turn finishes: the words are sent once, unchanged, and its turn ends it", async () => {
  const words = "Look at it twice.\n\n- Keep `this` as it is.  ";
  const f = await stepsV2([["Ann"], [step("Look", "session_turn", { promptMarkdown: words })]]);
  await passed(f);
  assert.equal(f.run().state, "step");
  const [text, ...rest] = f.news();
  assert.equal(rest.length, 0);
  assert.match(text!, /^\[Mission Control step \w{8}\]\n.* asks you for its next step: Look\. Do it now\./);
  assert.ok(text!.includes(words.trim()), "the step's own words aren't changed");
  assert.doesNotMatch(text!, /commit this work|pull request/, "a step that needs neither isn't told about them");

  // Its turn is still going, so the run waits however long it takes.
  f.later(SECOND);
  f.hook("UserPromptSubmit", text);
  assert.equal(f.v2.run.details(f.run().id)!.sentence, "The session is doing the step Look.");
  for (let count = 0; count < 5; count += 1) await f.pass(5 * MINUTE);
  assert.equal(f.run().state, "step");
  f.hook("Stop");
  await f.pass(11 * SECOND);
  assert.deepEqual(ended(f), ["finished", "passed"]);
  assert.equal(f.news().length, 0);
});

test("a step whose turn finishes: submitting ends it too", async () => {
  const f = await stepsV2([["Ann"], [step("Look", "session_turn")]]);
  await passed(f);
  const reply = await f.submit("I looked.");
  assert.match(reply.message, /added to this round/);
  assert.deepEqual(ended(f), ["finished", "passed"]);
});

test("a step that never started is sent again twice, and then the run goes on with a note", async () => {
  const f = await stepsV2([["Ann"], [step("Look", "session_turn")]]);
  await passed(f);
  for (let count = 0; count < 6; count += 1) await f.pass(3 * MINUTE);
  const sent = f.news();
  assert.equal(sent.length, 3, "once, and twice again");
  assert.equal(new Set(sent).size, 3, "each is a message of its own");
  assert.deepEqual(ended(f), ["finished", "passed_with_notes"]);
  assert.deepEqual(f.run().notes.filter((note) => note.startsWith("Look")), ["Look: The session never started on it."]);
  assert.equal(f.card(), null);
});

test("a new commit ends its step, and an old one doesn't", async () => {
  const f = await stepsV2([["Ann"], [step("Save", "repo_commit")]]);
  commit(f.repo);
  await passed(f);
  assert.match(f.news()[0]!, /You may commit this work without asking\. Don't push it\./);
  await f.turn();
  assert.equal(f.run().state, "step", "the commit from before the step doesn't count");
  await f.turn(() => { writeFileSync(join(f.repo, "app.txt"), "three\n"); commit(f.repo); });
  assert.deepEqual(ended(f), ["finished", "passed"]);
});

test("without its commit a step is reminded twice, and then the run goes on with a note", async () => {
  const f = await stepsV2([["Ann"], [step("Save", "repo_commit")]]);
  await passed(f);
  f.news();
  for (let count = 0; count < 4; count += 1) {
    await f.turn();
    await f.pass(3 * MINUTE);
  }
  const reminders = f.news();
  assert.equal(reminders.length, 2);
  for (const text of reminders) assert.match(text, /^\[Mission Control step reminder \w{8}\]\nYou stopped, but the step Save isn't done yet\. Mission Control found no new commit\./);
  assert.deepEqual(ended(f), ["finished", "passed_with_notes"]);
  assert.ok(f.run().notes.includes("Save: No new commit was made."));
  assert.equal(f.card(), null, "only a missing pull request is worth a card");
});

test("a pull request step is sent though one is open, and its turn has to end first", async () => {
  const f = await stepsV2([["Ann"], [OPEN_PR]], { steps: { followCi: () => true } });
  const url = f.github.put(f.repo);
  await passed(f);
  const [text] = f.news();
  assert.match(text!, /open or update its pull request without asking\. Don't merge anything/);
  assert.match(text!, new RegExp(`- repo-01: app, branch work, in ${f.repo}`));
  assert.match(text!, /get_pull_request_policy/);
  assert.match(text!, /get_pull_request_writing/);
  assert.match(text!, /## Follow the checks/, "Track CI failures is on");
  assert.equal(f.run().state, "step", "the last repairs may not be pushed yet");

  await f.turn();
  assert.deepEqual(ended(f), ["finished", "passed"]);
  assert.deepEqual(f.run().prs, [{ repoSlot: "repo-01", url, number: 7, state: "open" }]);
  assert.deepEqual(f.adopted, [url], "Inspector gets it");
});

test("without its pull request a step is reminded twice, then the run finishes and a card tells you", async () => {
  const f = await stepsV2([["Ann"], [OPEN_PR]]);
  await passed(f);
  const [asked] = f.news();
  assert.doesNotMatch(asked!, /Follow the checks/, "Track CI failures is off");
  for (let count = 0; count < 4; count += 1) {
    await f.turn();
    await f.pass(3 * MINUTE);
  }
  const reminders = f.news();
  assert.equal(reminders.length, 2);
  for (const text of reminders) assert.match(text, /found no open pull request for:\n- repo-01: app, branch work/);
  assert.deepEqual([...ended(f), f.run().cardKind], ["finished", "passed_with_notes", "no_pull_request"]);
  assert.ok(f.run().notes.includes("Open: No pull request appeared for app."));
  const card = f.card()!;
  assert.match(card.body ?? "", /has finished, but no pull request is open\. No pull request appeared for app\. The session was reminded twice\./);
  assert.deepEqual(card.decisions![0]!.options.map((option) => option.id), ["ask_again", "close"]);
  assert.equal(f.v2.ownership(f.noteKey)?.state, "paused", "the run doesn't hold the session");

  // Ask again: the same words once more, and the run stays finished.
  await f.choose("ask_again");
  await f.pass(11 * SECOND);
  const again = f.news();
  assert.equal(again.length, 1);
  assert.match(again[0]!, /No pull request appeared the last time, so the operator asks you again\./);
  assert.ok(again[0]!.includes("Do Open well."));
  assert.deepEqual([f.run().state, f.run().cardKind, f.store.allRuns().length], ["finished", null, 1]);
  const url = f.github.put(f.repo);
  await f.turn();
  assert.deepEqual(f.run().prs.map((pr) => pr.url), [url], "a finished run still picks it up");
});

test("the card closes by itself when the pull request appears", async () => {
  const f = await stepsV2([["Ann"], [OPEN_PR]]);
  await passed(f);
  for (let count = 0; count < 4; count += 1) { await f.turn(); await f.pass(3 * MINUTE); }
  const card = f.card()!;
  assert.equal(card.status, "pending");
  const url = f.github.put(f.repo);
  await f.turn();
  await f.pass(11 * MINUTE);
  assert.equal(f.run().cardKind, null);
  assert.notEqual(f.registry.getReview(card.id)?.status, "pending");
  assert.deepEqual([f.run().prs[0]?.url, f.adopted], [url, [url]]);
});

test("a skill that can't be used: the words go out without it, with a note", async () => {
  const skilled = step("Open", "pull_request", { requiredSkillId: "pull-request" });
  const works = await stepsV2([["Ann"], [skilled]]);
  await passed(works);
  assert.match(works.news()[0]!, /^\/pull-request\n\n\[Mission Control step /, "a skill's command comes first");

  const f = await stepsV2([["Ann"], [skilled]], { steps: { skillCommand: () => ({ ok: false, message: "Skills are off." }) } });
  f.github.put(f.repo);
  await passed(f);
  assert.match(f.news()[0]!, /^\[Mission Control step /);
  await f.turn();
  assert.deepEqual(ended(f), ["finished", "passed"]);
  assert.ok(f.run().notes.includes("Open: Its skill couldn't be used, so it was sent without it: Skills are off."));
});

test("preview delivery: the text is on the run page, nothing is typed, and the turn you start with it counts", async () => {
  const f = await stepsV2([["Ann"], [OPEN_PR]], { bind: { deliveryMode: "preview" } });
  await passed(f);
  const details = f.v2.run.details(f.run().id)!;
  assert.deepEqual([details.state, details.waiting?.for, details.messages.at(-1)?.state], ["step", "preview_delivery", "preview"]);
  assert.match(details.messages.at(-1)!.text, /Do Open well\./);
  assert.ok(details.actions.includes("skip-step"));
  for (let count = 0; count < 6; count += 1) await f.pass(5 * MINUTE);
  assert.equal(f.typed.length, 0);
  assert.equal(f.run().state, "step", "nobody is reminded of what they weren't sent");
  f.github.put(f.repo);
  await f.turn();
  assert.deepEqual(ended(f), ["finished", "passed"]);
});

test("a session whose turns can't be seen: its commit, a new pull request, submitting or you end the step", async () => {
  const unseen = async (kind: "repo_commit" | "pull_request" | "session_turn") => {
    const f = await stepsV2([["Ann"], [step("Do", kind)]]);
    await passed(f);
    f.said.end = "unseen";
    f.later(SECOND);
    f.hook("UserPromptSubmit", f.typed.at(-1));
    await f.pass(5 * MINUTE);
    assert.equal(f.run().state, "step", kind);
    return f;
  };
  const saved = await unseen("repo_commit");
  commit(saved.repo);
  saved.hook("Stop");
  await saved.pass(MINUTE);
  assert.deepEqual(ended(saved), ["finished", "passed"]);

  const opened = await unseen("pull_request");
  opened.hook("Stop");
  opened.github.put(opened.repo);
  await opened.pass(2 * MINUTE);
  assert.deepEqual(ended(opened), ["finished", "passed"]);

  const submitted = await unseen("session_turn");
  await submitted.submit("I did.");
  assert.deepEqual(ended(submitted), ["finished", "passed"]);

  const skipped = await unseen("session_turn");
  assert.equal(skipped.v2.run.skipStep(skipped.run()), true);
  assert.deepEqual(ended(skipped), ["finished", "passed_with_notes"]);
  assert.ok(skipped.run().notes.includes("Do: You skipped it."));
  assert.equal(skipped.v2.run.skipStep(skipped.run()), false, "there is none to skip any more");
});

test("judges after a step get a new copy in the same round, with what the session attached during it", async () => {
  const f = await stepsV2([["Ann"], [step("Gather", "session_turn")], ["Bob"]]);
  await passed(f);
  assert.match(f.news()[0]!, /Judges look at the work again after this step\. Attach what they should see with submit_work/);
  const before = f.store.roundOf(f.run().id, 1)!.copies[0]!.repos[0]!.commit;
  writeFileSync(join(f.repo, "app.txt"), "found and fixed\n");
  await f.submit("Here it is.", [{ command: "npm test", exitCode: 0, output: "ok", caption: "It works" }]);
  await f.settled();
  assert.deepEqual([f.run().state, f.run().round, f.judges.open], ["judging", 1, ["Bob"]]);
  const copies = f.judges.rounds.at(-1)!.round.copies;
  assert.equal(copies.length, 2);
  assert.notEqual(copies[1]!.repos[0]!.commit, before);
  assert.equal(git(f.repo, "show", `${copies[1]!.repos[0]!.commit}:app.txt`), "found and fixed");
  assert.deepEqual(f.v2.run.deps.evidence.forRound(f.run(), 1).map((item) => item.caption), ["It works"]);
  f.judges.pass("Bob");
  assert.deepEqual(ended(f), ["finished", "passed"]);
});

test("a step runs again in every round that reaches it", async () => {
  const f = await stepsV2([[step("Gather", "session_turn")], ["Ann"]]);
  await f.submit("Done.");
  await f.pass(11 * SECOND);
  await f.turn();
  f.judges.fail("Ann");
  await f.pass(11 * SECOND);
  await f.submit("Repaired.");
  await f.pass(11 * SECOND);
  assert.deepEqual([f.run().state, f.run().round, rowOf(f, "Gather").round], ["step", 2, 2]);
  assert.equal(f.news().filter((text) => text.includes("Do Gather well.")).length, 2);
});

test("one message covers every repository the work changed, with its slot, branch and base", async () => {
  const lib = secondRepo();
  const same = secondRepo("same");
  git(same, "checkout", "-q", "--", ".");
  const f = await stepsV2([["Ann"], [OPEN_PR]], { task: { extraRepos: [attached(lib), attached(same)], stackParentTaskId: "task-0", stackBaseBranch: "parent" } });
  await passed(f);
  const [text, ...rest] = f.news();
  assert.equal(rest.length, 0);
  assert.ok(text!.includes(`The repositories you changed:\n- repo-01: app, branch work, in ${f.repo}\n- repo-02: lib, branch work, in ${lib}`), text);
  assert.ok(!text!.includes(same), "a repository it left alone isn't named");
  assert.match(text!, /For repo-01 \(app\):[\s\S]*requested base branch `parent`\.[\s\S]*For repo-02 \(lib\):/, "the stacked base belongs to the first");
  f.github.put(f.repo);
  await f.turn();
  assert.equal(f.run().state, "step", "the other one has none yet");
  f.github.put(lib);
  await f.turn();
  assert.deepEqual(ended(f), ["finished", "passed"]);
  assert.deepEqual(f.run().prs.map((pr) => pr.repoSlot), ["repo-01", "repo-02"]);
});

test("a step survives a restart, and the task's next session is asked for it", async () => {
  const f = await stepsV2([["Ann"], [OPEN_PR]], { task: true });
  await passed(f);
  assert.equal(f.news().length, 1);
  await f.restart();
  await f.pass(11 * SECOND);
  assert.equal(f.news().length, 0, "a message that arrived isn't sent again");
  f.registry.applyDiscovery([]);
  f.v2.bound.left(f.run().bindingId && f.store.bindings.get(f.run().bindingId)!.sessionId!);
  await f.pass(MINUTE);
  assert.equal(f.v2.run.details(f.run().id)!.waiting?.for, "no_session");
  const { nextSession } = await import("./helpers/workflow-v2-trouble.ts");
  nextSession(f);
  await f.pass(11 * SECOND);
  await f.pass(11 * SECOND);
  assert.match(f.news()[0] ?? "", /Do Open well\./);
});

test("skills chosen for after the work run once, when a run's first round starts", async () => {
  const f = await stepsV2([["Ann"]]);
  const asked: string[] = [];
  Object.assign(f.v2.run.deps, { workSubmitted: (id: string) => asked.push(id) });
  await f.submit("Done.");
  f.judges.fail("Ann");
  await f.pass(11 * SECOND);
  await f.submit("Repaired.");
  assert.deepEqual(asked, [f.session().id]);
});
