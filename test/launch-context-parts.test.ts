// The named parts of `GET /dispatch/launch-context` (behind `get_launch_context` and `mctl describe`):
// each part alone and several at once, the shaping detail matching the dashboard's record field for
// field, the combined delivered text and its note, the candidates, and `mctl describe --part`.
// The route runs through the real app with the headless-mode and task-shaping flags.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-launch-parts-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, insertStandingInstructions, insertTaskSkillPrompt } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
const { TaskShapingSchema, composeShapingSection } = await import("../src/shared/shaping.ts");
const { HomeDispatchTaskLaunchContextSchema, HomeDispatchLaunchContextCandidatesSchema, LAUNCH_CONTEXT_CANDIDATE_LIMIT, LAUNCH_CONTEXT_PARTS, parseLaunchContextParts } = await import("../src/shared/home-dispatch.ts");
const { COMBINED_TEXT_NOTE } = await import("../src/server/home-dispatch/launch-context-parts.ts");
const { command: describe } = await import("../src/cli/commands/describe.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
const registry = new Registry();
const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry),
  workflowRouter: createTestWorkflowRouter(),
});
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "x-harness-surface": "cli" };
const setFlag = (id: string, enabled: boolean) => assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id, enabled } as never).ok, true);
beforeEach(() => { setFlag("headless-mode", true); setFlag("task-shaping", true); });

const operatorDir = join(home, "operator");
mkdirSync(operatorDir, { recursive: true });

const read = (query: string) => app.request(`/dispatch/launch-context?${query}&cwd=${encodeURIComponent(operatorDir)}`, { headers });
const answerOf = async (query: string) => HomeDispatchTaskLaunchContextSchema.parse(await (await read(query)).json());

// ---- a shaped task: two shapers that answered, one that was skipped, three routed skills, an After work prompt ----

const ENTRIES = [
  { label: "guidance", title: "Retry policy ADR", id: "adr-7", repo: "/w/mc", body: "Retries back off exponentially." },
  { label: "history", title: "Recent commits", id: "log", repo: "/w/mc", body: "abc123 fix flaky retry\n\n## A heading a shaper chose" },
];
const DELIVERED = composeShapingSection(ENTRIES, false);
const RECORD = TaskShapingSchema.parse({
  state: "degraded", at: 5_000, durationMs: 2_300, entries: 2, bytes: DELIVERED.length, truncated: true,
  limit: { bytes: 4_096, reason: "the harness caps turn one" },
  shapers: [
    { id: "guidance", label: "Guidance", stage: "context", origin: "registered", outcome: "ok", reason: null, durationMs: 40, entries: 1, bytes: 120, truncated: false, redacted: false, sha256: "a".repeat(64), version: "1" },
    { id: "history", label: "Git history", stage: "context", origin: "discovered", outcome: "ok", reason: null, durationMs: 1_200, entries: 1, bytes: 200, truncated: true, redacted: true, sha256: null, version: null },
    { id: "tickets", label: "Tickets", stage: "context", origin: "registered", outcome: "unavailable", reason: "No ticket source is configured.", durationMs: 3, entries: 0, bytes: 0, truncated: false, redacted: false, sha256: null, version: null },
  ],
  skills: [
    { name: "lint-fix", lifecyclePoint: "task-start", reasonId: "ts-files", shaper: "guidance", repositories: ["mc"], state: "announced", verified: true, reason: null },
    { name: "wrap-up", lifecyclePoint: "after-work", reasonId: "always", shaper: "history", repositories: [], state: "announced", verified: false, reason: null },
    { name: "vendor-audit", lifecyclePoint: "during", reasonId: "vendor", shaper: "tickets", repositories: [], state: "dropped", verified: true, reason: "Over the skill budget." },
  ],
});

registry.upsertTask(mkTask({
  id: "quasar", title: "Rework billing", callSign: "Quasar", status: "running", kind: "ship", sessionId: "quasar-worker",
  dispatchedAt: 9_000, createdAt: 1_000, updatedAt: 9_000,
}));
// The registry owns the record and the binding it is read under: it stamps the session and the delivery.
assert.equal(registry.commitTaskShaping("quasar", "quasar-worker", RECORD, DELIVERED), true);
assert.equal(insertTaskSkillPrompt({ taskId: "quasar", sessionId: "quasar-worker", state: "skipped", reason: "No skill was left to prompt.", skills: ["wrap-up"], now: 6_000 }), true);
insertStandingInstructions({
  noteKey: "quasar-worker", text: "Never use an em dash.", mechanism: "claude-append-system-prompt",
  sources: [{ repoPath: "/w/mc", matchedKey: null }], createdAt: 1, repoTaskSkills: null,
});

// ---- the parts ----

test("each part can be asked for alone, and only that part comes back", async () => {
  const standing = await answerOf("task=quasar&part=standing");
  assert.deepEqual(standing.parts, ["standing"]);
  assert.deepEqual(standing.launch.sections.map((s) => s.id), ["standing"]);
  assert.equal(standing.launch.sections[0]!.text, "Never use an em dash.");
  assert.equal(standing.shapers, undefined);
  assert.equal(standing.text, undefined);

  for (const part of ["skill", "contract"] as const) {
    const one = await answerOf(`task=quasar&part=${part}`);
    assert.deepEqual(one.parts, [part]);
    assert.deepEqual(one.launch.sections.map((s) => s.id), [part]);
    assert.equal(one.shapers, undefined);
  }

  const context = await answerOf("task=quasar&part=context");
  assert.deepEqual(context.launch.sections.map((s) => s.id), ["context"]);
  const summary = context.launch.sections[0]!;
  assert.equal(summary.text, null, "the summary never carries the delivered text: that is the text part");
  assert.equal(summary.state, "degraded", "the record's state");
  assert.match(summary.detail, /^degraded · Tickets: No ticket source is configured\. · Guidance 1 and Git history added 2 entries, 2 skills \(lint-fix, wrap-up\)$/, "state, who added the entries, routed skill counts and names, each said once");
  assert.equal(summary.bytes, RECORD.bytes);
  assert.equal(context.text, undefined);

  const shapers = await answerOf("task=quasar&part=shapers");
  assert.deepEqual(shapers.parts, ["shapers"]);
  assert.deepEqual(shapers.launch.sections, []);
  assert.equal(shapers.shapers!.available, true);
  assert.equal(shapers.skills, undefined);

  assert.deepEqual((await answerOf("task=quasar&part=skills")).parts, ["skills"]);
  assert.deepEqual((await answerOf("task=quasar&part=after-work")).parts, ["after-work"]);
  assert.deepEqual((await answerOf("task=quasar&part=text")).parts, ["text"]);
});

test("several parts at once, comma separated or repeated, come back in drawing order", async () => {
  const comma = await answerOf("task=quasar&part=text,shapers");
  assert.deepEqual(comma.parts, ["shapers", "text"]);
  assert.ok(comma.shapers && comma.text);
  const repeated = await answerOf("task=quasar&part=text&part=standing");
  assert.deepEqual(repeated.parts, ["standing", "text"]);
  assert.deepEqual(repeated.launch.sections.map((s) => s.id), ["standing"]);
  assert.equal(repeated.launch.bytes, repeated.launch.sections[0]!.bytes);
});

test("naming no part returns every part, and an unknown part is refused with the names", async () => {
  const all = await answerOf("task=quasar");
  assert.deepEqual(all.parts, [...LAUNCH_CONTEXT_PARTS]);
  assert.deepEqual(all.launch.sections.map((s) => s.id).sort(), ["context", "contract", "skill", "standing"]);
  assert.ok(all.shapers && all.skills && all.afterWork && all.text);
  const bad = await read("task=quasar&part=shapers,bogus");
  assert.equal(bad.status, 400);
  const refusal = (await bad.json()) as { error: string; code: string };
  assert.equal(refusal.code, "invalid_query");
  assert.match(refusal.error, /unknown part bogus/);
  assert.match(refusal.error, /after-work/);
  assert.deepEqual(parseLaunchContextParts(" Shapers , TEXT ") , { ok: true, parts: ["shapers", "text"] });
});

// ---- the shaping detail is the dashboard's record ----

test("the shaping parts match what the dashboard's task context card reads, field for field", async () => {
  const dashboard = (await (await app.request("/api/tasks/quasar/shaping", { headers })).json()) as {
    summary: typeof RECORD; text: string | null; afterWork: Record<string, unknown> | null;
  };
  assert.ok(dashboard.summary, "the dashboard route answers for this task");
  const answer = await answerOf("task=quasar&part=shapers,skills,after-work,text");

  assert.deepEqual(answer.shapers!.shapers, dashboard.summary.shapers, "every shaper: label, stage, outcome, reason, entries, bytes, duration, truncated, redacted");
  assert.deepEqual(answer.shapers!.record, {
    state: dashboard.summary.state, at: dashboard.summary.at, entries: dashboard.summary.entries, bytes: dashboard.summary.bytes,
    durationMs: dashboard.summary.durationMs, truncated: dashboard.summary.truncated, limit: dashboard.summary.limit,
  });
  assert.deepEqual(answer.skills!.skills.map(({ routedBy: _label, ...skill }) => skill), dashboard.summary.skills, "every routed skill as stored");
  assert.deepEqual(answer.skills!.skills.map((s) => s.routedBy), ["Guidance", "Git history", "Tickets"], "the router's label, as the viewer words it");
  assert.deepEqual(answer.afterWork!.prompt, dashboard.afterWork, "the After work prompt row");
  assert.deepEqual(answer.afterWork!.skills, ["wrap-up"], "only the announced skills that chose the After work");
  assert.equal(answer.text!.text, dashboard.text, "the delivered text is the stored section, byte for byte");
  assert.equal(answer.text!.bytes, Buffer.byteLength(DELIVERED));

  const redacted = answer.shapers!.shapers.find((s) => s.id === "history")!;
  assert.equal(redacted.redacted, true);
  assert.equal(redacted.truncated, true);
  assert.equal(answer.shapers!.shapers.find((s) => s.id === "tickets")!.reason, "No ticket source is configured.");
});

test("a task whose shaping was never recorded says so on each shaping part, never as none", async () => {
  registry.upsertTask(mkTask({ id: "plain", title: "Unshaped", callSign: "Plain", status: "done", kind: "ship", sessionId: "plain-worker", dispatchedAt: 2_000 }));
  const answer = await answerOf("task=plain&part=shapers,skills,after-work,text");
  for (const part of [answer.shapers!, answer.skills!, answer.afterWork!, answer.text!]) {
    assert.equal(part.available, false);
    assert.match(part.reason ?? "", /No shaper applied/);
  }
  assert.deepEqual(answer.shapers!.shapers, []);
  const { launchPartViews } = await import("../src/shared/launch-context-view.ts");
  assert.deepEqual(launchPartViews(answer).map((v) => v.summary), ["not recorded", "not recorded", "not recorded", "not recorded"], "a missing record is not shown as an empty result");
  assert.equal(answer.text!.text, null);
});

// ---- the delivered text stays combined ----

test("the delivered text is one combined section, and a request about one shaper gets it whole with the note", async () => {
  const whole = await answerOf("task=quasar&part=text");
  assert.equal(whole.text!.text, DELIVERED);
  assert.equal(whole.text!.note, null, "no note when the request is not about one shaper");

  const one = await answerOf("task=quasar&part=shapers,text&shaper=history");
  assert.deepEqual(one.shapers!.shapers.map((s) => s.id), ["history"], "that shaper's own record");
  assert.equal(one.text!.text, DELIVERED, "the text is not split: it still holds every shaper's entries");
  assert.match(one.text!.text!, /Retry policy ADR/);
  assert.match(one.text!.text!, /Recent commits/);
  assert.equal(one.text!.note, COMBINED_TEXT_NOTE);
  assert.equal(COMBINED_TEXT_NOTE, "Mission Control stores the delivered context as one section, so this text includes every shaper's entries.");
  // The shaper's body is untrusted and may hold any heading: it stays inside the one section.
  assert.match(one.text!.text!, /## A heading a shaper chose/);

  // Only `text` was named: the shaper's own record still comes with it.
  const textOnly = await answerOf("task=quasar&part=text&shaper=history");
  assert.deepEqual(textOnly.parts, ["shapers", "text"]);
  assert.deepEqual(textOnly.shapers!.shapers.map((s) => s.id), ["history"]);

  // A partial name that fits several shapers selects none of them, in shapers and in skills alike, and lists them.
  const several = await answerOf("task=quasar&part=shapers,skills&shaper=s");
  assert.deepEqual(several.shapers!.shapers, []);
  assert.deepEqual(several.skills!.skills, []);
  for (const reason of [several.shapers!.reason, several.skills!.reason]) {
    assert.match(reason ?? "", /matches 2 shapers: Git history \(history\), Tickets \(tickets\)\. None is shown: name one by its id/);
  }

  const byLabel = await answerOf("task=quasar&part=shapers&shaper=git");
  assert.deepEqual(byLabel.shapers!.shapers.map((s) => s.id), ["history"], "part of a label names it");
  const none = await answerOf("task=quasar&part=shapers,skills&shaper=nothing");
  assert.equal(none.shapers!.shapers.length, 0);
  assert.match(none.shapers!.reason ?? "", /No shaper matches "nothing"\. Ran: Guidance, Git history, Tickets\./);
});

// ---- candidates ----

test("a missing or ambiguous name answers with running tasks, newest launch first, and never picks one", async () => {
  registry.upsertTask(mkTask({ id: "run-old", title: "Older run", callSign: "Pair", status: "running", kind: "ship", sessionId: "s-old", dispatchedAt: 10_000, repoRoot: "/code/alpha" }));
  registry.upsertTask(mkTask({ id: "run-new", title: "Newer run", callSign: "Pair", status: "running", kind: "bugfix", sessionId: "s-new", dispatchedAt: 20_000, repoRoot: "/code/beta" }));
  registry.upsertTask(mkTask({ id: "ended", title: "Ended one", callSign: "Pair", status: "done", kind: "ship", sessionId: "s-end", dispatchedAt: 30_000, completedAt: 31_000 }));

  const missing = HomeDispatchLaunchContextCandidatesSchema.parse(await (await read("part=shapers")).json());
  assert.equal(missing.reason, "missing");
  assert.equal(missing.finished, false);
  assert.deepEqual(missing.candidates.map((c) => c.id), ["run-new", "run-old", "quasar"], "running only, newest launch first");
  assert.ok(missing.candidates.every((c) => !c.finished && c.status === "running"));
  const first = missing.candidates[0]!;
  assert.deepEqual(
    { id: first.id, callSign: first.callSign, title: first.title, status: first.status, repoName: first.repoName, launchedAt: first.launchedAt },
    { id: "run-new", callSign: "Pair", title: "Newer run", status: "running", repoName: "beta", launchedAt: 20_000 },
  );

  const ambiguous = await read("task=Pair");
  assert.equal(ambiguous.status, 200, "a name that fits several tasks is not an error");
  const pair = HomeDispatchLaunchContextCandidatesSchema.parse(await ambiguous.json());
  assert.equal(pair.reason, "ambiguous");
  assert.deepEqual(pair.candidates.map((c) => c.id), ["run-new", "run-old", "ended"], "running matches newest first, then the finished match, so it can still be named by id");
  assert.deepEqual(pair.candidates.map((c) => c.finished), [false, false, true]);
  assert.match(pair.notice, /with its id/);
  assert.equal((await answerOf("task=run-old")).task.id, "run-old", "the id settles it");
});

test("with nothing running the candidates are the most recently finished tasks, marked finished", async () => {
  for (const id of ["quasar", "run-old", "run-new"]) registry.upsertTask(mkTask({ ...registry.getTask(id)!, status: "done", completedAt: id === "quasar" ? 50_000 : 40_000 }));
  registry.upsertTask(mkTask({ id: "never", title: "Never launched", status: "failed", kind: "ship", sessionId: null as never, completedAt: 99_000 }));
  const missing = HomeDispatchLaunchContextCandidatesSchema.parse(await (await read("")).json());
  assert.equal(missing.finished, true);
  assert.ok(missing.candidates.length > 0);
  assert.ok(missing.candidates.every((c) => c.finished), "each is marked finished");
  assert.equal(missing.candidates[0]!.id, "quasar", "the most recently finished first");
  assert.ok(!missing.candidates.some((c) => c.id === "never"), "a task that never launched is not offered");
  assert.match(missing.notice, /No task is running/);
});

test("an ambiguous name lists every match, past the cap a missing name keeps", async () => {
  const total = LAUNCH_CONTEXT_CANDIDATE_LIMIT + 3;
  for (let i = 0; i < total; i++) {
    registry.upsertTask(mkTask({ id: `rev-${i}`, title: `Review ${i}`, callSign: null as never, status: "done", kind: "ship", sessionId: `s-rev-${i}`, dispatchedAt: 1_000 + i, completedAt: 2_000 + i }));
  }
  const named = HomeDispatchLaunchContextCandidatesSchema.parse(await (await read("task=Review")).json());
  assert.equal(named.reason, "ambiguous");
  assert.equal(named.candidates.length, total, "every match carries the id the notice asks for");
  assert.ok(named.candidates.some((c) => c.id === "rev-0"), "the oldest match is not dropped");
  registry.upsertTask(mkTask({ ...registry.getTask("quasar")!, status: "done", completedAt: 1 }));
  // A matching task that never launched (backlog) is a match too, and has an id to name.
  registry.upsertTask(mkTask({ id: "rev-backlog", title: "Review backlog item", callSign: null as never, status: "backlog", kind: "ship", sessionId: null as never }));
  const withBacklog = HomeDispatchLaunchContextCandidatesSchema.parse(await (await read("task=Review")).json());
  assert.ok(withBacklog.candidates.some((c) => c.id === "rev-backlog" && !c.finished), "a never-launched match keeps its id");
  assert.equal(withBacklog.finished, false, "the notice does not call a mixed list all finished");
  const missing = HomeDispatchLaunchContextCandidatesSchema.parse(await (await read("")).json());
  assert.equal(missing.candidates.length, LAUNCH_CONTEXT_CANDIDATE_LIMIT, "no name keeps the cap");
});

// ---- mctl describe ----

function run(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const seen: string[] = [];
  const io = {
    stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), env: { MISSION_API_TOKEN: ensureToken() },
    cwd: operatorDir, stdinIsTty: false,
    fetch: async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      seen.push(u.pathname + u.search);
      return app.request(u.pathname + u.search, { method: init?.method ?? "GET", headers: { ...headers, ...(init?.headers as Record<string, string>) } });
    },
  };
  return describe.run(args, io as never).then((code) => ({ code, out: out.join(""), err: err.join(""), seen }));
}

test("mctl describe --part prints only the named parts, in full", async () => {
  registry.upsertTask(mkTask({ ...registry.getTask("quasar")!, status: "running" }));
  const one = await run(["quasar", "--part", "shapers", "--no-color"]);
  assert.equal(one.code, 0, one.err);
  assert.match(one.seen[0]!, /part=shapers/);
  assert.match(one.out, /^Rework billing "Quasar"/);
  assert.match(one.out, /Shapers {2}2 ran, 1 skipped/);
  assert.match(one.out, /- Git history \(ok\): context · Answered · 1 entry · 200 B · 1\.2 s · truncated · a credential value was removed/);
  assert.match(one.out, /No ticket source is configured\./);
  assert.doesNotMatch(one.out, /Standing/);
  assert.doesNotMatch(one.out, /Retry policy ADR/, "the text part was not asked for");

  const several = await run(["quasar", "--part", "skills,text", "--shaper", "history", "--no-color"]);
  assert.equal(several.code, 0, several.err);
  assert.match(several.seen[0]!, /part=skills%2Ctext/);
  assert.match(several.seen[0]!, /shaper=history/);
  assert.match(several.out, /Skills {2}1 routed skill/);
  assert.match(several.out, /wrap-up \(announced\): after-work · routed by Git history · not verified/);
  assert.match(several.out, /Delivered text {2}/);
  assert.ok(several.out.includes(COMBINED_TEXT_NOTE));
  assert.ok(several.out.includes(DELIVERED), "the stored section, whole");

  const repeated = await run(["quasar", "--part", "after-work", "--part", "standing", "--no-color"]);
  assert.match(repeated.seen[0]!, /part=after-work%2Cstanding/);
  assert.match(repeated.out, /After work {2}1 skill · prompt skipped/);
  assert.match(repeated.out, /After work prompt: skipped for wrap-up: No skill was left to prompt\./);

  const bad = await run(["quasar", "--part", "bogus"]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /unknown part bogus/);
  assert.equal(bad.seen.length, 0, "refused before asking the daemon");
});

test("mctl describe with no task prints the same candidates, and an ambiguous name lists its matches", async () => {
  registry.upsertTask(mkTask({ ...registry.getTask("quasar")!, status: "running" }));
  registry.upsertTask(mkTask({ id: "second-twin", title: "Second twin", callSign: "Twinned", status: "running", kind: "ship", sessionId: "s-t2", dispatchedAt: 99_000 }));
  registry.upsertTask(mkTask({ id: "first-twin", title: "First twin", callSign: "Twinned", status: "running", kind: "ship", sessionId: "s-t1", dispatchedAt: 98_000 }));
  const none = await run(["--no-color"]);
  assert.equal(none.code, 0, none.err);
  assert.equal(none.seen[0]!.includes("task="), false);
  const lines = none.out.trim().split("\n");
  assert.match(lines[0]!, /No task was named/);
  assert.match(lines[1]!, /^1\. Twinned Second twin {2}running · .*launched/);
  assert.match(lines[2]!, /^2\. Twinned First twin/);
  assert.ok(lines.some((l) => /Quasar Rework billing/.test(l)));

  const twin = await run(["Twinned", "--no-color"]);
  assert.equal(twin.code, 2, "an ambiguous name is not an answer");
  assert.match(twin.out, /2 tasks fit "Twinned"/);
  assert.match(twin.out, /id second-twin/);
  assert.match(twin.out, /id first-twin/);
  const json = await run(["Twinned", "--json"]);
  assert.equal(json.code, 2);
  assert.equal(HomeDispatchLaunchContextCandidatesSchema.parse(JSON.parse(json.out)).candidates.length, 2);
});

// Last, so the extra task cannot change the candidate lists above.
test("two shapers that share a label are two: naming the label selects neither", async () => {
  // Ids are unique but labels are not: two shapers sharing a label are still two, so naming the label selects neither.
  registry.upsertTask(mkTask({ id: "twin-labels", title: "Twin labels", callSign: "Mirror", status: "running", kind: "ship", sessionId: "mirror-worker", dispatchedAt: 9_500, createdAt: 1_000, updatedAt: 9_500 }));
  const twin = { ...RECORD.shapers.find((s) => s.id === "history")!, id: "history-b" };
  assert.equal(registry.commitTaskShaping("twin-labels", "mirror-worker", { ...RECORD, shapers: [...RECORD.shapers, twin] }, DELIVERED), true);
  const clash = await answerOf("task=twin-labels&part=shapers,skills&shaper=Git%20history");
  assert.deepEqual(clash.shapers!.shapers, []);
  assert.deepEqual(clash.skills!.skills, []);
  assert.match(clash.shapers!.reason ?? "", /matches 2 shapers: Git history \(history\), Git history \(history-b\)\. None is shown: name one by its id/);
  assert.deepEqual((await answerOf("task=twin-labels&part=shapers&shaper=history-b")).shapers!.shapers.map((s) => s.id), ["history-b"], "an id still names one");
});
