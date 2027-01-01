import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { LlmRunner, LlmRunnerId, LlmRunOptions } from "../src/shared/llm.ts";
import type { WorkflowCommandView } from "../src/shared/workflow.ts";
import type { LocalInspectorDeps } from "../src/server/workflows-v2/members/local-inspector.ts";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { createV2Fixture, type V2Fixture } from "./helpers/workflow-v2.ts";
import { USAGE_LIMIT, taskOfV2 } from "./helpers/workflow-v2-trouble.ts";
import { tempDir } from "./temp-root.mjs";

// Local Inspector in a V2 run, over a runner that answers from the test. No model is called.

const home = tempDir("mission-workflow-v2-local-inspector-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
const { InspectorConfigSchema } = await import("../src/shared/protocol.ts");
const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { buildLocalReviewPrompt } = await import("../src/server/inspector/prompt.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

/** A URL with a made-up password. Put together here, so that this file itself isn't redacted when it is reviewed. */
const PLANTED = "planted-word";
const URL_WITH_PASSWORD = ["https://me", `${PLANTED}@example.com/x`].join(":");

const MINUTE = 60_000;
type Call = { id: LlmRunnerId; prompt: string; options: LlmRunOptions };
type Reply = object | string | Error;
const CLEAN = { summary: "Nothing to say.", findings: [], resolved: [] };
const found = (severity: string, title: string, path = "app.txt", line: number | null = 1) => ({ path, line, severity, title, body: `${title} because of this.` });
const config = InspectorConfigSchema.parse({ enabled: true, localReview: true });

interface Case { over?: Partial<WorkflowCommandView>; deps?: Partial<LocalInspectorDeps>; runner?: LlmRunnerId; sandbox?: boolean; limit?: number; repairRounds?: number }

/** A session with a change, and a workflow that asks Local Inspector and then Ann. */
async function inspected(reply: (call: Call, index: number) => Reply, { over = {}, deps = {}, runner: first = "claude", sandbox = true, limit, repairRounds }: Case = {}, prepare: (f: V2Fixture) => void = () => {}) {
  const calls: Call[] = [];
  const runner = (id: LlmRunnerId): LlmRunner => ({
    id, label: id === "claude" ? "Claude" : "Codex",
    sandbox: sandbox && id === "claude" ? { tools: ["Read", "Grep", "Glob"], enforcesDenyPaths: true } : null,
    run: async (prompt: string, options: LlmRunOptions) => {
      calls.push({ id, prompt, options });
      const said = reply(calls.at(-1)!, calls.length - 1);
      if (said instanceof Error) throw said;
      return typeof said === "string" ? said : JSON.stringify(said);
    },
  }) as unknown as LlmRunner;
  const f = await createV2Fixture({
    stages: [[{ id: "inspector", kind: "check", slot: "inspector" }], ["Ann"]],
    ...(repairRounds === undefined ? {} : { repairRounds }),
    ...(limit === undefined ? {} : { defaults: { judgeRepairPolicy: { maxRounds: limit, exhaustion: "pause" } } }),
    parts: {
      inspector: {
        runner, config: () => config, previewOn: () => true, fallback: () => null,
        execution: async () => ({ runner: { id: first }, model: { id: "a-model" }, effort: null }), ...deps,
      },
    },
  });
  f.setCommand("inspector", null, over);
  writeFileSync(join(f.repo, "app.txt"), "two\n");
  f.bind();
  prepare(f);
  await submit(f);
  return { f, calls };
}
async function submit(f: V2Fixture, summary?: string): Promise<void> {
  await f.submit(summary);
  await f.commandsDone();
  if (f.run().state === "working") await f.pass(11_000);
}
const pass = async (f: V2Fixture, ms: number): Promise<void> => { await f.pass(ms); await f.commandsDone(); };
function skipped(f: V2Fixture, note: RegExp): void {
  assert.deepEqual([f.row("inspector").outcome, f.judges.open, f.run().cardKind], ["skipped", ["Ann"], null]);
  assert.match(f.row("inspector").note!, note);
}

test("nothing found: it passes, having read the diff, the brief, the repository's rules and the request", async () => {
  const { f, calls } = await inspected(() => CLEAN, {}, (at) => {
    at.hook("UserPromptSubmit", "Make app.txt say two.");
    at.hook("Stop");
    writeFileSync(join(at.repo, "INSPECTOR.md"), "Look hard at the greetings.\n");
    writeFileSync(join(at.repo, "AGENTS.md"), "Always be brief.\n");
    writeFileSync(join(at.repo, "key.txt"), `${URL_WITH_PASSWORD}\n`);
  });
  assert.deepEqual([f.row("inspector").outcome, f.row("inspector").summary, f.judges.open], ["passed", "Nothing to say.", ["Ann"]]);
  const [{ prompt, options }] = calls as [Call];
  for (const part of ["Make app.txt say two.", "+two", "Always be brief.", "Look hard at the greetings.", "- app.txt", f.repo]) assert.ok(prompt.includes(part), part);
  assert.match(prompt, /key\.txt[^]*https:\/\/\[redacted\]/, "the file is in the diff");
  assert.ok(!prompt.includes(PLANTED), "without its secret");
  assert.deepEqual([options.grant!.tools, options.grant!.cwd], [["Read", "Grep", "Glob"], f.repo]);
  assert.equal(options.spendContext!.judgeKey, "inspector");
});

test("findings that can't be stored lose neither the result nor that it ran", async (context) => {
  context.mock.method(console, "error", () => {});
  const { f, calls } = await inspected(() => ({ ...CLEAN, findings: [found("major", "A planted one")] }), { over: { maxRuns: 1 } }, (at) => {
    const write = at.v2.files.write.bind(at.v2.files);
    at.v2.files.write = (data) => {
      if (data.includes("A planted one")) throw new Error("ENOSPC");
      return write(data);
    };
  });
  assert.equal(f.row("inspector").outcome, "failed");
  assert.match(f.row("inspector").note!, /couldn't be saved/);
  await submit(f, "Fixed.");
  skipped(f, /It already ran once in this run, and one run is allowed/);
  assert.equal(calls.length, 1);
});

test("a list of findings that is too long keeps its start in whole characters, and says so", async () => {
  // Each title is one byte longer, so whichever byte the limit falls on, one of these cuts a character.
  for (const pad of ["", "a", "aa"]) {
    const findings = Array.from({ length: 12 }, (_, index) => ({ ...found("minor", `${pad}Finding ${index}`), body: "€".repeat(3_000) }));
    const { f } = await inspected(() => ({ ...CLEAN, findings }));
    const kept = f.v2.files.read(f.row("inspector").outputRef)!;
    assert.ok(kept.length <= 64 * 1_024 && kept.length > 64 * 1_024 - 3, String(kept.length));
    assert.ok(kept.toString("utf8").endsWith("€"), "no broken character");
    assert.equal(f.row("inspector").outcome, "passed");
    assert.match(f.row("inspector").note!, /only the first 64 KB is kept/);
  }
});

test("only what reaches the severity holds the work back, and the rest is named", async () => {
  const both = { summary: "Two things.", findings: [found("minor", "A small one"), found("major", "A big one")], resolved: [] };
  const { f } = await inspected(() => both);
  assert.equal(f.row("inspector").outcome, "failed");
  assert.deepEqual(f.row("inspector").findings.map(({ title, path, line }) => [title, path, line]), [["A big one", "app.txt", 1]]);
  assert.match(f.row("inspector").summary!, /^Two things\. Smaller findings that don't hold the work back: A small one\.$/);
  assert.match(f.typed.at(-1)!, /wants changes from Local Inspector/);

  const only = await inspected(() => ({ ...CLEAN, findings: [found("major", "A big one")] }), { over: { inspectorSeverity: "blocker" } });
  assert.deepEqual([only.f.row("inspector").outcome, only.f.judges.open], ["passed", ["Ann"]]);
  const every = await inspected(() => ({ ...CLEAN, findings: [found("minor", "A small one")] }), { over: { inspectorSeverity: "minor" } });
  assert.equal(every.f.row("inspector").outcome, "failed");
});

test("a finding stays open until it says that it is gone, and one about a file nobody changed is dropped", async () => {
  const fingerprint = (prompt: string): string => /^- (\S+) - app\.txt:1 · major/m.exec(prompt)![1]!;
  const { f, calls } = await inspected(({ prompt }, index) => {
    if (index === 0) return { summary: "One.", findings: [found("major", "Still there"), found("blocker", "Elsewhere", "other.txt")], resolved: [] };
    return index === 1 ? CLEAN : { ...CLEAN, resolved: [fingerprint(prompt)] };
  });
  assert.deepEqual(f.row("inspector").findings.map((finding) => finding.title), ["Still there"]);
  writeFileSync(join(f.repo, "app.txt"), "three\n");
  await submit(f, "Fixed.");
  assert.match(calls[1]!.prompt, /Unresolved findings from earlier submissions[^]*Still there/);
  assert.deepEqual([f.run().round, f.row("inspector").outcome], [2, "failed"], "silence doesn't resolve it");
  writeFileSync(join(f.repo, "app.txt"), "four\n");
  await submit(f, "Really fixed.");
  assert.deepEqual([f.run().round, f.row("inspector").outcome, f.judges.open], [3, "passed", ["Ann"]]);
});

const SKIPS: Array<{ name: string; note: RegExp; prepare?: (f: V2Fixture) => void } & Case> = [
  { name: "its preview is off", deps: { previewOn: () => false }, note: /^Its preview is off\.$/ },
  { name: "Inspector is off", deps: { config: () => ({ ...config, enabled: false }) }, note: /^Inspector is off\.$/ },
  { name: "local review is off", deps: { config: () => ({ ...config, localReview: false }) }, note: /^Local review is off in Inspector's settings\.$/ },
  { name: "the repository isn't trusted", prepare: () => patchWorkflowPolicy({ repoAllowlist: [] }), note: /isn't on the workflow allowlist/ },
  { name: "there is nothing to review", prepare: (f) => writeFileSync(join(f.repo, "app.txt"), "one\n"), note: /^There was nothing to review\.$/ },
];
for (const { name, note, prepare, ...input } of SKIPS) {
  test(`${name}: it is skipped with a note, and no model is asked`, async () => {
    const { f, calls } = await inspected(() => CLEAN, input, prepare);
    skipped(f, note);
    assert.equal(calls.length, 0);
  });
}

test("the switch for Commands doesn't stop it, because it runs nothing", async () => {
  const { f } = await inspected(() => CLEAN, {}, () => patchWorkflowPolicy({ checksEnabled: false }));
  assert.equal(f.row("inspector").outcome, "passed");
});

test("its runs are used up: the round goes on without it", async () => {
  const { f, calls } = await inspected(() => CLEAN, { over: { maxRuns: 1 } });
  f.judges.fail("Ann");
  await f.pass(11_000);
  await submit(f, "Fixed.");
  skipped(f, /It already ran once in this run, and one run is allowed/);
  assert.equal(calls.length, 1);
});

test("it never asks you: at the judge limit it switches itself off, also on Pause", async () => {
  const { f } = await inspected(() => ({ ...CLEAN, findings: [found("major", "Never good enough")] }), { limit: 1 });
  assert.equal(f.row("inspector").outcome, "failed");
  await submit(f, "Fixed.");
  assert.deepEqual([f.run().state, f.run().cardKind, f.judges.open], ["judging", null, ["Ann"]]);
  f.judges.pass("Ann");
  assert.equal(f.run().result, "passed_with_notes");
  assert.match(f.run().notes.join("\n"), /Local Inspector/);
});

test("when no repair rounds are left it switches itself off instead of opening the card", async () => {
  const { f } = await inspected(() => ({ ...CLEAN, findings: [found("major", "Never good enough")] }), { repairRounds: 0 });
  assert.deepEqual([f.run().state, f.run().cardKind, f.judges.open], ["judging", null, ["Ann"]]);
});

test("a provider that fails is tried again, also after a restart, and then it is skipped without a card", async () => {
  const { f, calls } = await inspected(() => new Error("provider is down"));
  assert.equal(f.row("inspector").state, "retry");
  await pass(f, 16 * MINUTE);
  await f.restart();
  await f.commandsDone();
  const before = calls.length;
  for (let tries = 0; tries < 8 && f.row("inspector").state !== "done"; tries += 1) await pass(f, 16 * MINUTE);
  assert.ok(before >= 2);
  skipped(f, /It couldn't run: .*provider is down/);
  f.judges.pass("Ann");
  assert.equal(f.run().result, "passed_with_notes");
});

test("a try that fails uses no allowed run, and a provider that comes back is asked again", async () => {
  const { f } = await inspected((_call, index) => (index === 0 ? new Error("provider is down") : CLEAN), { over: { maxRuns: 1 } });
  assert.equal(f.row("inspector").state, "retry");
  await pass(f, 16 * MINUTE);
  assert.deepEqual([f.row("inspector").outcome, f.judges.open], ["passed", ["Ann"]]);
});

test("out of usage on Claude, it runs on Codex with the diff alone, and says both", async () => {
  const { f, calls } = await inspected(({ id }) => (id === "claude" ? new Error(USAGE_LIMIT) : CLEAN), {
    deps: { fallback: () => ({ runner: { id: "codex" }, model: { id: "other-model" }, effort: null }) as never },
  });
  assert.deepEqual(calls.map((call) => call.id), ["claude", "codex"]);
  assert.match(calls[1]!.prompt, /You can't open files here/);
  assert.equal(calls[1]!.options.grant, undefined);
  assert.match(f.row("inspector").note!, /ran on Codex, because Claude is out of usage/);
  assert.match(f.row("inspector").note!, /reviewed the diff alone/);
  assert.deepEqual([f.row("inspector").outcome, f.judges.open], ["passed", ["Ann"]]);
});

test("a prompt that is too long is cut in half twice, and then it is skipped", async () => {
  const { f, calls } = await inspected(() => new Error("prompt is too long: 250000 tokens > 200000 maximum"), {}, (at) => {
    writeFileSync(join(at.repo, "app.txt"), "line\n".repeat(200_000));
  });
  assert.equal(calls.length, 3);
  assert.ok(calls.every(({ prompt }) => /didn't fit[^]*app\.txt/.test(prompt)), "what is missing is named");
  skipped(f, /too long for its model, even shortened/);
});

test("an answer that can't be read is asked for again", async () => {
  const { f } = await inspected((_call, index) => (index < 2 ? "I looked at it and it is great." : CLEAN));
  await pass(f, 16 * MINUTE);
  assert.deepEqual([f.row("inspector").outcome, f.judges.open], ["passed", ["Ann"]]);
});

test("two repositories: files are named by their repository, and one it may not read is a note", async () => {
  const second = (trusted: boolean) => (at: V2Fixture): void => {
    const other = join(realpathSync(tempDir("workflow-v2-inspector-second-")), "library");
    mkdirSync(other);
    seedGitRepo(other, { files: { "lib.txt": "one\n" }, message: "base", branch: "main" });
    writeFileSync(join(other, "lib.txt"), "changed here\n");
    patchWorkflowPolicy({ repoAllowlist: trusted ? [at.repo, other] : [at.repo] });
    at.registry.upsertTask({ ...taskOfV2(at, at.session().id), extraRepos: [{
      repoRoot: other, worktreePath: other, branch: "main", provider: null, worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null,
    }] });
  };
  const both = await inspected(() => ({ ...CLEAN, findings: [found("major", "In the library", "repo-02/lib.txt")] }), {}, second(true));
  assert.deepEqual(both.f.row("inspector").findings.map((finding) => finding.path), ["repo-02/lib.txt"]);
  assert.equal(both.calls[0]!.options.grant!.additionalDirs!.length, 1);
  const parts = both.f.v2.run.details(both.f.run().id)!.rounds[0]!.results[0]!.parts;
  assert.deepEqual(parts.map((part) => [part.repoName, part.outcome]), [["app", "passed"], ["library", "failed"]]);

  const one = await inspected(() => CLEAN, {}, second(false));
  assert.ok(!one.calls[0]!.prompt.includes("changed here"));
  assert.match(one.f.row("inspector").note!, /didn't review library: This repository isn't on the workflow allowlist/);
});

test("V1's prompt is the same to the letter as before both shared their parts", () => {
  const first = { fingerprint: "f1", path: "a.ts", line: 3, severity: "minor", title: "Small", body: "Body one." } as const;
  const open = [first, { fingerprint: "f2", path: "gone.ts", line: null, severity: "blocker", title: "Big", body: "Body two." } as const];
  const base = { goal: "Do the thing.", diff: "diff --git a/a.ts b/a.ts\n+x\n", changedPaths: ["a.ts", "b.ts"] };
  const sha = (input: Parameters<typeof buildLocalReviewPrompt>[0]): string =>
    createHash("sha256").update(buildLocalReviewPrompt(input).prompt).digest("hex");
  assert.equal(sha({ ...base, open: [], round: 1 }), "b6860dfe88911535e1e6456645b3d69388f823e488b29a748839cd74296ddefd");
  assert.equal(sha({ ...base, open, round: 3 }), "cc91fc500a738d0b3539d8bb30161ab09700364b5b25744946de135d0df7587d");
  assert.equal(sha({
    goal: "g".repeat(9_000), diff: "", changedPaths: Array.from({ length: 1_001 }, (_, i) => `f${i}.ts`),
    open: Array.from({ length: 201 }, (_, i) => ({ ...first, fingerprint: `x${i}` })), round: 2,
  }), "37b21d345b020f22ed4a51e07579b38c67e0ac8926881005b2efd8c3b8042aa1");
});
