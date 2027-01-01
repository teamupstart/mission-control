import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { LlmRunner, LlmRunOptions } from "../src/shared/llm.ts";
import type { Task } from "../src/shared/types.ts";
import { createV2Fixture, type V2FixtureOptions } from "./helpers/workflow-v2.ts";
import { tempDir } from "./temp-root.mjs";

// The real judge and the real copy, over a runner that answers from the test. No model is called.

const home = tempDir("mission-workflow-v2-judge-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
const { createJudge, readVerdict } = await import("../src/server/workflows-v2/members/judge.ts");
const { judgePrompt } = await import("../src/server/workflows-v2/prompt.ts");
const { createReviewScheduler } = await import("../src/server/llm/review-scheduler.ts");
const { V2Evidence } = await import("../src/server/workflows-v2/evidence.ts");
const { V2Files } = await import("../src/server/workflows-v2/files.ts");
const { createCopies } = await import("../src/server/workflows-v2/copy.ts");
const { StackDiffBaseError } = await import("../src/server/stacking/diff-base.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const git = (repo: string, ...args: string[]): string => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

type Call = { prompt: string; options: LlmRunOptions };

async function withJudge(replies: Array<string | Error>, options: V2FixtureOptions = {}, sandbox = true) {
  const calls: Call[] = [];
  const runner = {
    id: "claude",
    sandbox: sandbox ? { tools: ["Read", "Grep", "Glob"], enforcesDenyPaths: true } : null,
    run: async (prompt: string, given: LlmRunOptions) => {
      calls.push({ prompt, options: given });
      const reply = replies.shift() ?? new Error("no reply left");
      if (reply instanceof Error) throw reply;
      return reply;
    },
  } as unknown as LlmRunner;
  let judge: ReturnType<typeof createJudge>;
  const f = await createV2Fixture({
    stages: [["Ann"]],
    ...options,
    realJudge: ({ store, files }) => {
      judge = createJudge({
        store, files, evidence: new V2Evidence(store, files), schedule: createReviewScheduler(), runner: () => runner, canOpenFiles: () => true,
      });
      return judge;
    },
  });
  f.bind();
  const judged = async () => { await judge.settled(); await f.settled(); };
  return { f, calls, judged };
}

const pass = JSON.stringify({ verdict: "pass", summary: "Fine.", approvalDetails: { reason: "It works.", evidence: [] }, confidence: 0.9 });
const fail = JSON.stringify({
  verdict: "fail", summary: "Not yet.",
  requestedChanges: [{ title: "Say hello", rationale: "The request asks for a greeting.", path: "app.txt", line: 1, evidence: [] }],
});

test("a judge gets the request, the summary, the evidence and the diff, and its cost is booked", async () => {
  const { f, calls, judged } = await withJudge([fail, pass], { repositoryAccess: "read" });
  f.hook("UserPromptSubmit", "Make app.txt greet people.");
  f.hook("Stop");
  writeFileSync(join(f.repo, "app.txt"), "one\ntwo\n");
  writeFileSync(join(f.repo, "AGENTS.md"), "Always be brief.\n");
  writeFileSync(join(f.repo, ".env"), "TOKEN=planted\n");
  writeFileSync(join(f.repo, "shot.png"), PNG);
  await f.submit("I added a line.", [{ command: "npm test", exitCode: 0, output: "42 passed" }, { path: "shot.png", caption: "The page" }]);
  await judged();

  const [{ prompt, options }] = calls as [Call];
  const order = [
    "Guidance of Ann.", "Make app.txt greet people.", "I added a line.", "42 passed", "Always be brief.", "+two",
  ];
  for (const text of order) assert.ok(prompt.includes(text), text);
  const sections = order.map((text) => prompt.indexOf(text));
  assert.deepEqual(sections, [...sections].sort((a, b) => a - b), "the sections keep the plan's order");
  assert.ok(!prompt.includes("TOKEN=planted"), "a secret's content never reaches a judge");
  assert.match(prompt, /your first look at this work/);
  assert.deepEqual(options.images?.map((image) => [image.mimeType, image.bytes]), [["image/png", PNG.byteLength]]);
  assert.equal(options.role, "workflow:persona");
  assert.equal(options.grant?.cwd, f.repo);
  assert.deepEqual(options.grant?.tools, ["Read", "Grep", "Glob"]);
  assert.ok(options.grant?.denyPaths.includes(`/${f.repo}/**/.env`));
  const spend = options.spendContext!;
  assert.deepEqual(
    [spend.conversationKey, spend.workflowId, spend.workflowRunId, spend.round, spend.judgeName],
    [f.noteKey, f.workflow.workflowId, f.run().id, 1, "Ann"],
  );
  assert.ok(spend.callId);
  assert.ok(options.signal);

  // Its findings reach the session, and the next prompt says what it asked for before.
  assert.equal(f.run().state, "working");
  assert.deepEqual(f.store.resultsOf(f.run().id)[0]!.findings, [
    { title: "Say hello", detail: "The request asks for a greeting.", path: "app.txt", line: 1 },
  ]);
  await f.pass();
  writeFileSync(join(f.repo, "app.txt"), "hello\n");
  await f.submit("It greets now.");
  await judged();
  assert.match(calls[1]!.prompt, /Round 1: you sent it back\. Not yet\.\n- Say hello: The request asks for a greeting\./);
  assert.deepEqual([f.run().state, f.run().result], ["finished", "passed"]);
});

test("a renamed file's change reaches the judge, also when the patch has more parts than files", async () => {
  const { f, calls, judged } = await withJudge([pass]);
  const lines = (last: string) => `${Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\n")}\n${last}\n`;
  writeFileSync(join(f.repo, "old-name.txt"), lines("the end"));
  git(f.repo, "add", "-A");
  git(f.repo, "commit", "-qm", "more");
  git(f.repo, "checkout", "-qb", "work");
  git(f.repo, "mv", "old-name.txt", "new-name.txt");
  writeFileSync(join(f.repo, "new-name.txt"), lines("a changed ending"));
  // A file that becomes a link is two parts of a patch and one name.
  rmSync(join(f.repo, "app.txt"));
  symlinkSync("new-name.txt", join(f.repo, "app.txt"));
  await f.submit("Renamed.");
  await judged();
  assert.match(calls[0]!.prompt, /diff --git a\/old-name\.txt b\/new-name\.txt/);
  assert.match(calls[0]!.prompt, /\+a changed ending/);
});

test("evidence of the same name from two repositories is trimmed one by one", () => {
  const item = (round: number, letter: string) => ({
    label: "test.log", caption: letter, kind: "text" as const, exitCode: null, round, text: letter.repeat(90_000),
  });
  const { text, leftOut } = judgePrompt({
    persona: { name: "Ann", guidanceMarkdown: "Guidance." }, feedback: null, round: 2, request: "Do it.", summary: "Done.", messages: [],
    evidence: [item(1, "q"), item(2, "z")], evidenceNotes: [], commands: [], repos: [], earlier: [],
  });
  assert.deepEqual(leftOut, ["the evidence test.log"]);
  assert.ok(text.includes("z".repeat(90_000)), "the newest stays");
  assert.ok(!text.includes("q".repeat(1_000)), "the one that didn't fit isn't shown");
});

test("a judge may not pass work and only mention what its guidance fails, nor wave through a check that fails", () => {
  const { text } = judgePrompt({
    persona: { name: "Judge", guidanceMarkdown: "Fail when a comment is wrong." }, feedback: null, round: 1, request: "", summary: "",
    messages: [], evidence: [], evidenceNotes: [], commands: [], repos: [], earlier: [],
  });
  // Both rules come from judging 30 V1 reviews again: without them V2 passed work that V1 rightly failed.
  assert.match(text, /send the work back, however small the repair is\. Never pass the work and only mention such a problem/);
  assert.match(text, /isn't missing yet\. A test or check that is known to fail on this work is a problem now/);
});

test("a reply that isn't a verdict is asked for once more, and a judge that can't run never passes", async () => {
  const again = await withJudge(["I think it is fine", pass]);
  await again.f.submit();
  await again.judged();
  assert.equal(again.calls.length, 2);
  assert.equal(again.f.run().state, "finished");

  const down = await withJudge([new Error("connection lost"), pass]);
  await down.f.submit();
  await down.judged();
  const [row] = down.f.store.resultsOf(down.f.run().id);
  assert.deepEqual([row!.state, row!.outcome, down.f.run().state], ["retry", null, "judging"]);
  assert.match(row!.error!, /connection lost/);
});

test("a judge that can't open files on its provider reviews without them, and the run notes it", async () => {
  const { f, calls, judged } = await withJudge([pass], { repositoryAccess: "read" }, false);
  await f.submit();
  await judged();
  assert.equal(calls[0]!.options.grant, undefined);
  assert.deepEqual([f.run().result, f.run().notes.length], ["passed", 1], "nothing was skipped, so it is a plain pass");
  assert.match(f.run().notes[0]!, /Ann can only open files when it runs on Claude/);
});

test("a verdict is read generously, and a fail always says something", () => {
  assert.deepEqual(readVerdict('{"verdict":"fail","summary":"No tests."}'), {
    verdict: "fail", summary: "No tests.", findings: [{ title: "What the judge said", detail: "No tests." }],
  });
  assert.deepEqual(readVerdict('{"verdict":"pass","approvalDetails":{"reason":"Good"}}'), { verdict: "pass", summary: "Good" });
  assert.ok(!("verdict" in readVerdict('{"verdict":"maybe"}')));
});

test("a stacked task whose parent can't be read is compared with the last one known, then with main", async () => {
  const f = await createV2Fixture();
  const files = new V2Files(tempDir("workflow-v2-copies-"));
  const main = git(f.repo, "rev-parse", "HEAD");
  git(f.repo, "checkout", "-q", "-b", "parent");
  writeFileSync(join(f.repo, "parent.txt"), "parent\n");
  git(f.repo, "add", ".");
  git(f.repo, "commit", "-qm", "parent");
  const parent = git(f.repo, "rev-parse", "HEAD");
  git(f.repo, "checkout", "-q", "-b", "child");
  writeFileSync(join(f.repo, "child.txt"), "child\n");

  const copy = async (stackBase: () => Promise<unknown>) => {
    const take = createCopies({ registry: f.registry, files, stackBase: stackBase as unknown as NonNullable<Parameters<typeof createCopies>[0]["stackBase"]> });
    const taken = await take({
      runId: "r", round: 1, after: null, session: { id: "s", cwd: f.repo }, cwd: f.repo,
      task: { id: "t", repoRoot: f.repo, stackBaseBranch: "parent", extraRepos: [] } as unknown as Task,
    });
    return taken.repos[0]!;
  };
  const names = (repo: { files: Array<{ path: string }> }) => repo.files.map((file) => file.path);
  const unreadable = async () => { throw new StackDiffBaseError("GitHub didn't answer"); };

  const known = await copy(async () => ({ mergeBase: parent }));
  assert.deepEqual([names(known), known.note], [["child.txt"], null]);

  const lost = await copy(unreadable);
  assert.deepEqual([names(lost), lost.base], [["child.txt", "parent.txt"], main]);
  assert.match(lost.note!, /parent branch couldn't be read/);

  git(f.repo, "update-ref", "refs/remotes/origin/parent", parent);
  const last = await copy(unreadable);
  assert.deepEqual([names(last), last.base], [["child.txt"], parent]);
  assert.match(last.note!, /the last one known/);

  assert.equal(git(f.repo, "status", "--porcelain"), "?? child.txt", "a copy leaves the checkout alone");
  assert.equal(git(f.repo, "rev-parse", `refs/mission-control/workflows-v2/${last.commit}`), last.commit);
});
