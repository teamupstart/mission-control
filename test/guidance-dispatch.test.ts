// Cached dispatch for the opted-in guidance selector, through the real engine: the fake selector in
// `fixtures/fake-guidance-selector.mjs` stands in for `get_guidance` and counts every repository
// and task question; the clock is fake; the store is a private temp folder; the repositories are
// real Git checkouts. No network and no model.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { GuidanceMatchingSettingSchema, type GuidanceDeliveryRecord } from "../src/shared/guidance-matching.ts";
import { ShaperSchema, ShapingConfigSchema, type Shaper, type ShapingConfig, type ShapingRequest } from "../src/shared/shaping.ts";
import { shapeTask, type ShapeTaskInput } from "../src/server/shaping/engine.ts";
import { guidanceCacheStore } from "../src/server/shaping/guidance/cache.ts";
import type { GuidanceDispatchDeps } from "../src/server/shaping/guidance/dispatch.ts";
import { mcpToolArguments } from "../src/server/shaping/transports/mcp.ts";
import type { ShapingTransportCalls, TransportContext, TransportReply } from "../src/server/shaping/transports/index.ts";
import { createFakeSelector } from "./fixtures/fake-guidance-selector.mjs";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const HOUR = 60 * 60 * 1000;
const START = Date.parse("2026-12-28T09:00:00Z");
const SETTING = GuidanceMatchingSettingSchema.parse({
  enabled: true, versionsTool: "list_versions", nodesTool: "list_guidance_nodes", catalog: "fixture-catalog",
});
const selectorShaper = (setting: unknown = SETTING): Shaper => ShaperSchema.parse({
  id: "shared-context", label: "Shared context", stage: "select", guidanceMatching: setting,
  transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: "https://guidance.example.test/mcp", headers: { "x-caller-id": "{caller.user}" } } },
});
const configFor = (shaper: Shaper, user = "operator-1", patch: Record<string, unknown> = {}): ShapingConfig => ShapingConfigSchema.parse({
  caller: { user }, shapers: [shaper], overrides: { [shaper.id]: true }, ...patch,
});

const UNCONDITIONAL = {
  "v1.0.0": [
    { id: "global", kind: "global" },
    { id: "business-domain/payments" },
    { id: "technology/service/rest/go" },
    { id: "technology/frontend/java-applet" },
  ],
};
const judgeNoJava = (node: { id: string }) => !node.id.includes("java");

function repository(name = "payments-api"): string {
  const dir = join(realpathSync(tempDir("guidance-dispatch-")), name);
  mkdirSync(dir);
  seedGitRepo(dir, { files: { "package.json": JSON.stringify({ name, dependencies: { express: "^4.0.0" } }), "AGENTS.md": `# ${name}\nA Go REST service.\n` }, message: "seed" });
  return dir;
}

function saveDecisions(dir: string, decisions: Record<string, boolean>, reviewed = "v1.0.0", catalog = "fixture-catalog"): string {
  mkdirSync(join(dir, ".agents"), { recursive: true });
  const text = `${JSON.stringify({ schema: 2, catalog, reviewed_release: reviewed, decisions }, null, 2)}\n`;
  writeFileSync(join(dir, ".agents", "guidance-decisions.json"), text);
  return text;
}

interface Harness {
  fake: ReturnType<typeof createFakeSelector>;
  clock: { now: number };
  store: ReturnType<typeof guidanceCacheStore>;
  storeDir: string;
  failNext: TransportReply | null;
  transports: ShapingTransportCalls;
  launch(repos: readonly string[], extra?: { task?: string; config?: ShapingConfig; on?: boolean; labels?: string[]; maxSectionBytes?: number }): ReturnType<typeof shapeTask>;
  args(): Record<string, unknown>[];
}

function harness(options: Parameters<typeof createFakeSelector>[0] = {}, shaper: Shaper = selectorShaper()): Harness {
  const clock = { now: START };
  const fake = createFakeSelector({ judge: judgeNoJava, now: () => clock.now, releases: UNCONDITIONAL, ...options });
  const storeDir = join(realpathSync(tempDir("guidance-cache-")), "cache", "guidance");
  const store = guidanceCacheStore(storeDir);
  const h: Harness = {
    fake, clock, store, storeDir, failNext: null,
    transports: null as unknown as ShapingTransportCalls,
    launch: (repos, extra = {}) => shapeTask({
      ...taskInput(repos, extra.task, extra.labels), ...(extra.maxSectionBytes !== undefined ? { maxSectionBytes: extra.maxSectionBytes } : {}),
    }, {
      config: extra.config ?? configFor(shaper), discovered: [], enabled: true, guidanceMatching: extra.on ?? true, transports: h.transports,
      guidance: { store, now: () => clock.now, random: () => 1 },
    }),
    args: () => fake.stats.requests,
  };
  const call = async (request: ShapingRequest, entry: Shaper, ctx: TransportContext): Promise<TransportReply> => {
    if (h.failNext) { const reply = h.failNext; h.failNext = null; fake.stats.calls++; return reply; }
    const args = mcpToolArguments(request, "folded", ctx.guidanceArguments);
    try {
      return { kind: "data", data: fake.handle(args) };
    } catch (error) {
      return { kind: "failed", reason: `The tool returned an error: ${(error as Error).message}`, code: (error as { code?: string }).code };
    }
  };
  h.transports = { command: call, mcp: call, http: call, builtin: call } as ShapingTransportCalls;
  return h;
}

function taskInput(repos: readonly string[], task = "Add a refund endpoint", labels = ["payments"], harnessName = "claude"): ShapeTaskInput {
  return {
    task,
    context: {
      taskId: "t_1", title: "Refunds", kind: "ship", harness: harnessName, runtime: "sdk", afterWork: null, labels, priority: null,
      repositories: repos.map((path, at) => ({ name: basename(path), role: at === 0 ? "primary" as const : "additional" as const, branch: null, baseSha: null, path })),
    },
  };
}

const records = (run: Awaited<ReturnType<typeof shapeTask>>): GuidanceDeliveryRecord[] => run.summary?.guidance ?? [];
const ids = (run: Awaited<ReturnType<typeof shapeTask>>): string[] => run.entries.map((entry) => entry.id);

test("with the flag off a launch is exactly as today: no saved choices, evidence or cache, and no record", async () => {
  const h = harness();
  const repo = repository();
  saveDecisions(repo, { "business-domain/payments": false });
  const run = await h.launch([repo], { on: false });
  assert.equal(h.fake.stats.calls, 1);
  const sent = h.args()[0]!;
  assert.deepEqual(Object.keys(sent).sort(), ["repo", "task"], "today's request: task and repo only");
  assert.equal(existsSync(h.storeDir), false, "no cache folder");
  assert.equal(run.summary?.guidance, undefined, "no new record");
  // Today's server ignores what it was not sent: the saved no is not applied.
  assert.ok(ids(run).includes("business-domain/payments"));
});

test("with the manifest's opt-in off a launch is exactly as today", async () => {
  const shaper = selectorShaper({ ...SETTING, enabled: false });
  const h = harness({}, shaper);
  const repo = repository();
  const run = await h.launch([repo], { config: configFor(shaper) });
  assert.deepEqual(Object.keys(h.args()[0]!).sort(), ["repo", "task"]);
  assert.equal(existsSync(h.storeDir), false);
  assert.equal(run.summary?.guidance, undefined);
});

test("a call for a checkout that is absent or unreadable sends neither saved choices nor evidence, caches nothing and says so", async () => {
  for (const [name, path] of [["no checkout", null], ["an unreadable checkout", join(tempDir("guidance-absent-"), "missing")]] as const) {
    const h = harness();
    const input = taskInput([repository()]);
    const [repo] = input.context.repositories;
    const run = await shapeTask({ ...input, context: { ...input.context, repositories: [{ ...repo!, path }] } }, {
      config: configFor(selectorShaper()), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
      guidance: { store: h.store, now: () => h.clock.now, random: () => 1 },
    });
    assert.equal(h.fake.stats.calls, 1, `${name}: the selector is still called`);
    assert.deepEqual(Object.keys(h.args()[0]!).sort(), ["catalog", "repo", "task"], `${name}: only the catalog is added to today's request`);
    assert.ok(records(run)[0]!.warnings.some((warning) => warning.code === "no-checkout" && warning.message.includes("saved choices, evidence and the cache were not used")), name);
    assert.equal(existsSync(h.storeDir), false, `${name}: nothing cached`);
  }
});

test("a cold launch sends saved choices and evidence once; the warm launches after it make no call, owner-only on disk", async () => {
  const h = harness();
  const repo = repository();
  saveDecisions(repo, { "business-domain/payments": true });
  const cold = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 1);
  const sent = h.args()[0]!;
  assert.equal(sent.catalog, "fixture-catalog");
  assert.deepEqual(sent.decisions, { "business-domain/payments": true });
  assert.equal((sent.evidence as { schema: number }).schema, 1);
  assert.equal(sent.continuation, undefined);
  assert.deepEqual(ids(cold), ["global", "business-domain/payments", "technology/service/rest/go"], "globals, reviewed, inferred");
  assert.equal(h.fake.stats.repository, 2, "the saved yes is never asked");
  const [record] = records(cold);
  assert.equal(record!.source, "selector");
  assert.equal(record!.coverage, "complete");
  assert.equal(record!.counts.delivered, 3);

  const files = readdirSync(h.storeDir);
  assert.equal(files.length, 1);
  assert.equal(statSync(h.storeDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(h.storeDir, files[0]!)).mode & 0o777, 0o600);

  for (let launch = 0; launch < 19; launch++) {
    h.clock.now += HOUR;
    const warm = await h.launch([repo]);
    assert.equal(warm.section, cold.section, "a warm launch delivers the same text");
    assert.equal(records(warm)[0]!.source, "cache");
    assert.equal(records(warm)[0]!.calls, 0);
  }
  assert.equal(h.fake.stats.calls, 1, "20 launches, one selector call");
  assert.equal(h.fake.stats.repository, 2, "and no repeated repository question");
});

test("a saved no suppresses a cached yes at once, and a saved yes overrides a cached no without a repository check", async () => {
  const h = harness();
  const repo = repository();
  await h.launch([repo]);
  assert.equal(h.fake.stats.repository, 3);
  saveDecisions(repo, { "technology/service/rest/go": false });
  const rejected = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 1, "a rejection needs no call");
  assert.deepEqual(ids(rejected), ["global", "business-domain/payments"]);

  saveDecisions(repo, { "technology/frontend/java-applet": true });
  const confirmed = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 2, "a confirmed match whose body is not held needs one call");
  assert.equal(h.fake.stats.repository, 3, "but no repository question");
  assert.ok(ids(confirmed).includes("technology/frontend/java-applet"));
  const third = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 2, "and is answered from the cache afterwards");
  assert.ok(ids(third).includes("technology/frontend/java-applet"));
});

test("a conditional rule gets a fresh task check on every launch; repository results are reused and task verdicts are never kept", async () => {
  const h = harness({
    releases: { "v1.0.0": [{ id: "global", kind: "global" }, { id: "technology/http-validation", task_criteria: "The task changes HTTP validation.", task_threshold: 0.7 }] },
    taskJudge: (_node: unknown, args: { task: string }) => args.task.includes("PROMPT_MARKER validation"),
  });
  const repo = repository();
  const first = await h.launch([repo], { task: "Tighten PROMPT_MARKER validation of refunds", labels: ["LABEL_MARKER"] });
  assert.deepEqual(ids(first), ["global", "technology/http-validation"]);
  const second = await h.launch([repo], { task: "Rename a variable", labels: ["LABEL_MARKER"] });
  assert.deepEqual(ids(second), ["global"], "the verdict of the first task is not reused");
  assert.equal(h.fake.stats.calls, 2);
  assert.equal(h.fake.stats.repository, 1, "the repository question was asked once");
  assert.equal(h.fake.stats.task, 2, "each launch scored its own task");
  assert.ok(h.args()[1]!.continuation, "the second launch resumed the snapshot");
  for (const name of readdirSync(h.storeDir)) {
    const text = readFileSync(join(h.storeDir, name), "utf8");
    assert.doesNotMatch(text, /PROMPT_MARKER|LABEL_MARKER|Rename a variable/, `${name} holds no task text or folded metadata`);
    assert.doesNotMatch(text, /"selected"|"task_outstanding"|"decisions"|"evidence"/, `${name} holds no task verdict, saved choices or evidence`);
  }
});

test("240 of 300 checks: the gap is reported, backoff holds, then only the remaining 60 are asked, on the pinned release until expiry", async () => {
  const nodes = (release: string) => [{ id: "global", kind: "global", body: `Global for ${release}.\n` }, ...Array.from({ length: 300 }, (_, at) => ({ id: `technology/n${String(at).padStart(3, "0")}` }))];
  const h = harness({ releases: { A: nodes("A"), B: nodes("B"), C: nodes("C") }, default: "A", perCall: 240, judge: () => false });
  const repo = repository();
  const monday = await h.launch([repo]);
  assert.equal(h.fake.stats.repository, 240);
  const [partial] = records(monday);
  assert.equal(partial!.coverage, "partial");
  assert.equal(partial!.counts.outstanding, 60);
  assert.ok(partial!.retryAt! > START);
  assert.ok(partial!.warnings.some((warning) => warning.code === "outstanding"));
  assert.ok(existsSync(join(h.storeDir, `${readdirSync(h.storeDir).find((name) => name.endsWith(".retry.json"))}`)), "a retry file is kept");

  // B and C roll out. Before the retry time the launch uses what it has, with a warning.
  h.fake.set({ default: "C" });
  h.clock.now += 10_000;
  const held = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 1, "no call during backoff");
  assert.ok(records(held)[0]!.warnings.some((warning) => warning.code === "backoff"));
  assert.deepEqual(ids(held), ["global"]);

  h.clock.now += 60_000;
  const resumed = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 2);
  assert.equal(h.fake.stats.repository, 300, "only the remaining 60 were asked");
  assert.equal(records(resumed)[0]!.release, "A", "still the pinned release, not the new default");
  assert.equal(records(resumed)[0]!.coverage, "complete");
  assert.match(resumed.section, /Global for A/);

  h.clock.now = START + 72 * HOUR - 1000;
  const late = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 2, "just before expiry: still a warm hit");
  assert.equal(records(late)[0]!.release, "A");
  h.clock.now = START + 72 * HOUR;
  const expired = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 3, "at expiry a fresh request");
  const fresh = h.args()[2]!;
  assert.equal(fresh.continuation, undefined);
  assert.equal(fresh.assessed_since, "2026-12-31T09:00:00Z", "it skips the expired window's server scores");
  assert.equal(records(expired)[0]!.release, "C");
});

test("reads never extend a snapshot: launches every hour still expire 72 hours from the assessment", async () => {
  const h = harness();
  const repo = repository();
  await h.launch([repo]);
  for (let hour = 1; hour < 72; hour++) {
    h.clock.now = START + hour * HOUR;
    await h.launch([repo]);
  }
  assert.equal(h.fake.stats.calls, 1);
  h.clock.now = START + 72 * HOUR;
  await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 2);
});

test("a newer setup review ends the snapshot once, even when the server is then rolled back", async () => {
  const h = harness({ releases: { "v1.0.0": UNCONDITIONAL["v1.0.0"], "v1.1.0": UNCONDITIONAL["v1.0.0"] } });
  const repo = repository();
  saveDecisions(repo, {}, "v1.0.0");
  await h.launch([repo]);
  await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 1);
  saveDecisions(repo, {}, "v1.1.0");
  const refreshed = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 2, "one refresh");
  assert.equal(h.args()[1]!.continuation, undefined);
  assert.ok(records(refreshed)[0]!.warnings.some((warning) => warning.code === "refreshed"));
  // The server was rolled back: its default is still v1.0.0, older than the review.
  await h.launch([repo]);
  await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 2, "no second refresh for the same review");
});

test("a saved no on a renamed folder does nothing and is reported; the file is unchanged; restoring the folder applies it again", async () => {
  const before = [{ id: "global", kind: "global" }, { id: "technology/service/legacy" }, { id: "technology/service/rest/go" }];
  const renamed = [{ id: "global", kind: "global" }, { id: "technology/service/modern" }, { id: "technology/service/rest/go" }];
  const h = harness({ releases: { "v1.0.0": before, "v1.1.0": renamed }, default: "v1.1.0" });
  const repo = repository();
  const text = saveDecisions(repo, { "technology/service/legacy": false, "technology/service/rest/go": true });
  const run = await h.launch([repo]);
  const [record] = records(run);
  assert.deepEqual(record!.unused, ["technology/service/legacy"]);
  assert.ok(record!.warnings.some((warning) => warning.code === "unused-decisions" && warning.message.includes("technology/service/legacy")));
  assert.ok(ids(run).includes("technology/service/modern"), "the new node was assessed on its own, never given the old answer");
  assert.equal(readFileSync(join(repo, ".agents", "guidance-decisions.json"), "utf8"), text, "the file is byte for byte unchanged");

  const back = harness({ releases: { "v1.0.0": before } });
  const restored = await back.launch([repo]);
  assert.ok(!ids(restored).includes("technology/service/legacy"), "the saved no applies again at the same path");
  assert.deepEqual(records(restored)[0]!.unused, []);
});

test("confirmed release loss discards the snapshot with a warning; a transient failure keeps completed work and delivers it", async () => {
  const h = harness({ releases: { ...UNCONDITIONAL, "v2.0.0": UNCONDITIONAL["v1.0.0"] } });
  const repo = repository();
  await h.launch([repo]);
  saveDecisions(repo, { "technology/frontend/java-applet": true });
  h.failNext = { kind: "timed_out", reason: "Timed out after 5 s." };
  const lost = await h.launch([repo]);
  assert.equal(lost.summary?.state, "degraded");
  assert.deepEqual(ids(lost), ["global", "business-domain/payments", "technology/service/rest/go"], "completed results were still delivered");
  assert.ok(records(lost)[0]!.warnings.some((warning) => warning.code === "reply-lost"));
  assert.ok(readdirSync(h.storeDir).some((name) => name.endsWith(".retry.json")));

  h.fake.set({ served: ["v2.0.0"], default: "v2.0.0" });
  const gone = await h.launch([repo]);
  assert.ok(records(gone)[0]!.warnings.some((warning) => warning.code === "release-lost"));
  assert.deepEqual(ids(gone), [], "old text is never presented as current");
  assert.equal(readdirSync(h.storeDir).filter((name) => name.endsWith(".json")).length, 0, "snapshot and retry file removed");
  const next = await h.launch([repo]);
  assert.equal(records(next)[0]!.release, "v2.0.0", "the next launch starts fresh");
});

test("a malformed decisions file suppresses node guidance even on a warm hit, and keeps globals", async () => {
  const h = harness();
  const repo = repository();
  await h.launch([repo]);
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(join(repo, ".agents", "guidance-decisions.json"), "{ not json");
  const run = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 1);
  assert.deepEqual(ids(run), ["global"]);
  assert.ok(records(run)[0]!.warnings.some((warning) => warning.code === "decisions-invalid"));
  assert.equal(run.summary?.state, "degraded");
});

test("a reply with no coverage is not used: saved choices stay authoritative, nothing is cached, and the launch warns", async () => {
  const h = harness({ coverage: false });
  const repo = repository();
  saveDecisions(repo, { "business-domain/payments": false, "technology/frontend/java-applet": true });
  const run = await h.launch([repo]);
  assert.deepEqual(ids(run), [], "none of the reply's guidance is used, not even what it chose without the saved choices");
  const [record] = records(run);
  assert.equal(record!.source, "none");
  assert.equal(record!.calls, 1);
  assert.ok(record!.warnings.some((warning) => warning.code === "not-applied" && warning.message.includes("None of its guidance was used")));
  assert.equal(run.summary?.state, "degraded");
  assert.equal(run.summary?.shapers.find((entry) => entry.id === "shared-context")?.outcome, "failed", "the call is recorded as failed, not degraded");
  assert.equal(readdirSync(h.storeDir).length, 0, "nothing cached");
});

test("a selector that stops reporting coverage leaves the snapshot's answers in force, saved choices applied", async () => {
  const h = harness();
  const repo = repository();
  await h.launch([repo]);
  saveDecisions(repo, { "technology/frontend/java-applet": true, "business-domain/payments": false });
  h.fake.set({ coverage: false });
  const run = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 2, "the saved yes needed a call, which came back without coverage");
  assert.deepEqual(ids(run), ["global", "technology/service/rest/go"], "the snapshot's answers, with the saved no applied; nothing from the reply");
  const [record] = records(run);
  assert.equal(record!.source, "cache");
  assert.ok(record!.warnings.some((warning) => warning.code === "not-applied"));
  assert.equal(run.summary?.shapers.find((entry) => entry.id === "shared-context")?.outcome, "failed", "a failed call, though the cached answers are still delivered");
  assert.ok(readdirSync(h.storeDir).some((name) => name.endsWith(".retry.json")), "the call is retried later, with backoff");
});

test("two repositories: identical copies are said once with both labels, differing text stays separate, and nothing is intersected away", async () => {
  const h = harness({
    releases: { "v1.0.0": [{ id: "global", kind: "global", body: "Shared global.\n" }, { id: "technology/go", body: "Go rules.\n" }, { id: "technology/java", body: "Java rules.\n" }] },
    judge: (node: { id: string }, args: { repo: { name: string } }) => (args.repo.name === "go-api" ? node.id === "technology/go" : node.id === "technology/java"),
  });
  const go = repository("go-api");
  const java = repository("java-api");
  const run = await h.launch([go, java]);
  assert.match(run.section, /Shared context: global \(go-api, java-api\)/);
  assert.equal(run.section.split("Shared global.").length - 1, 1, "the identical global is said once");
  assert.match(run.section, /technology\/go \(go-api\)\n+Go rules\./);
  assert.match(run.section, /technology\/java \(java-api\)\n+Java rules\./);
  assert.deepEqual(records(run).map((record) => [record.repository, record.counts.delivered]), [["go-api", 2], ["java-api", 2]]);
  assert.equal(run.summary?.overlap?.left?.length ?? 0, 0, "nothing was left out by intersection");
});

test("two identities on one machine never share entries", async () => {
  const h = harness();
  const repo = repository();
  const shaper = selectorShaper();
  await h.launch([repo], { config: configFor(shaper, "alice") });
  await h.launch([repo], { config: configFor(shaper, "bob") });
  assert.equal(h.fake.stats.calls, 2);
  await h.launch([repo], { config: configFor(shaper, "alice") });
  assert.equal(h.fake.stats.calls, 2);
  assert.equal(readdirSync(h.storeDir).length, 2);
});

test("two worktrees of one repository share its snapshot", async () => {
  const h = harness();
  const repo = repository();
  await h.launch([repo]);
  const worktree = join(realpathSync(tempDir("guidance-worktree-")), "payments-api");
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", worktree], { stdio: "pipe" });
  const run = await h.launch([worktree]);
  assert.equal(h.fake.stats.calls, 1, "pooled worktrees reuse the repository's snapshot");
  assert.equal(records(run)[0]!.source, "cache");
});

test("concurrent cold launches of one repository make one call", async () => {
  const h = harness();
  const repo = repository();
  const [a, b] = await Promise.all([h.launch([repo]), h.launch([repo])]);
  assert.equal(h.fake.stats.calls, 1);
  assert.deepEqual(ids(a), ids(b));
});

test("a launch whose cache read predates another launch's write does not ask the selector again", async () => {
  const h = harness();
  const repo = repository();
  // Holds the first launch between its read of the cache and its claim on the repository, long enough
  // for a second launch to assess the repository, save the answers and release its own claim.
  let read!: () => void;
  let resume!: () => void;
  const hasRead = new Promise<void>((done) => { read = done; });
  const gate = new Promise<void>((done) => { resume = done; });
  const readRetry = h.store.readRetry;
  let held = false;
  h.store.readRetry = async (key) => {
    const value = await readRetry(key);
    if (!held) { held = true; read(); await gate; }
    return value;
  };
  const early = h.launch([repo]);
  await hasRead;
  const other = await h.launch([repo]);
  resume();
  const run = await early;
  assert.equal(h.fake.stats.calls, 1, "the saved answers are used, not asked for again");
  assert.deepEqual(ids(run), ids(other));
});

test("a corrupt snapshot is a miss and is removed", async () => {
  const h = harness();
  const repo = repository();
  await h.launch([repo]);
  const [name] = readdirSync(h.storeDir);
  writeFileSync(join(h.storeDir, name!), "{\"store\":1}", { mode: 0o600 });
  await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 2);
});

for (const count of [20, 30, 32, 33]) {
  test(`${count} chosen entries: whole entries within 32 per repository, with any cut disclosed`, async () => {
    const nodes = [{ id: "global", kind: "global", body: "g\n" }, ...Array.from({ length: count - 1 }, (_, at) => ({ id: `technology/n${String(at).padStart(2, "0")}`, body: `rule ${at}\n` }))];
    const h = harness({ releases: { "v1.0.0": nodes } });
    const repo = repository();
    await h.launch([repo]);
    const warm = await h.launch([repo]);
    const [record] = records(warm);
    assert.equal(record!.counts.candidates, count);
    assert.equal(warm.entries.length, Math.min(count, 32));
    assert.equal(record!.counts.cut, Math.max(0, count - 32));
    assert.equal(record!.warnings.some((warning) => warning.code === "cut"), count > 32);
    assert.ok(warm.entries.every((entry) => !entry.truncated), "never cut mid-body");
  });
}

test("a cold dry run calls the selector and never writes the cache", async () => {
  const h = harness();
  const repo = repository();
  const { dryRunShaper } = await import("../src/server/shaping/engine.ts");
  const result = await dryRunShaper("shared-context", taskInput([repo]), {
    config: configFor(selectorShaper()), discovered: [], guidanceMatching: true, transports: h.transports,
    guidance: { store: h.store, now: () => h.clock.now, random: () => 1 },
  });
  assert.ok(result.ok);
  assert.equal(h.fake.stats.calls, 1);
  assert.equal(existsSync(h.storeDir) ? readdirSync(h.storeDir).length : 0, 0);
  assert.equal(result.ok && result.run.summary?.guidance?.[0]?.source, "selector-uncached");
});

test("a dry run against an existing snapshot answers from it and leaves it byte for byte", async () => {
  const h = harness();
  const repo = repository();
  const launched = await h.launch([repo]);
  const before = new Map(readdirSync(h.storeDir).map((name) => [name, readFileSync(join(h.storeDir, name), "utf8")]));
  assert.equal(before.size, 1);
  h.clock.now += HOUR;
  const { dryRunShaper } = await import("../src/server/shaping/engine.ts");
  const result = await dryRunShaper("shared-context", taskInput([repo]), {
    config: configFor(selectorShaper()), discovered: [], guidanceMatching: true, transports: h.transports,
    guidance: { store: h.store, now: () => h.clock.now, random: () => 1 },
  });
  assert.ok(result.ok);
  assert.equal(h.fake.stats.calls, 1, "the snapshot answered: no call");
  assert.equal(result.run.summary?.guidance?.[0]?.source, "cache");
  assert.equal(result.run.section, launched.section, "the cached guidance is what the dry run shows");
  const after = new Map(readdirSync(h.storeDir).map((name) => [name, readFileSync(join(h.storeDir, name), "utf8")]));
  assert.deepEqual(after, before, "the snapshot is unchanged");
});

test("a fresh task check that times out leaves its conditional rule out, keeps completed guidance and says so", async () => {
  const h = harness({
    releases: { "v1.0.0": [{ id: "global", kind: "global" }, { id: "technology/go" }, { id: "technology/http-validation", task_criteria: "The task changes HTTP validation." }] },
    taskJudge: () => true,
  });
  const repo = repository();
  const first = await h.launch([repo]);
  assert.deepEqual(ids(first), ["global", "technology/go", "technology/http-validation"]);
  h.failNext = { kind: "timed_out", reason: "Timed out after 5 s." };
  const lost = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 2, "the task check was asked");
  assert.deepEqual(ids(lost), ["global", "technology/go"], "the unchecked conditional rule is not delivered on an old verdict");
  assert.equal(lost.summary?.state, "degraded");
  const [record] = records(lost);
  assert.equal(record!.counts.taskUnanswered, 1);
  assert.ok(record!.warnings.some((warning) => warning.code === "reply-lost" && warning.message.includes("timed out")));
  assert.ok(readdirSync(h.storeDir).some((name) => name.endsWith(".retry.json")), "the failure is kept for backoff");
});

/** Nodes whose bodies are `bytes` long, after a small global. */
const sized = (count: number, bytes: number) => ({ "v1.0.0": [
  { id: "global", kind: "global", body: "g\n" },
  ...Array.from({ length: count }, (_, at) => ({ id: `technology/n${at}`, body: `${String(at).repeat(bytes - 1).slice(0, bytes - 1)}\n` })),
] });

test("the 32 KiB per-repository limit keeps whole entries below and at it, and cuts the next one visibly", async () => {
  // Three 10 KiB rules and the global fit within 32 KiB serialized; a fourth does not.
  const h = harness({ releases: sized(4, 10 * 1024) });
  const repo = repository();
  const run = await h.launch([repo]);
  const [record] = records(run);
  assert.equal(record!.counts.candidates, 5);
  assert.deepEqual(ids(run), ["global", "technology/n0", "technology/n1", "technology/n2"]);
  assert.equal(record!.counts.cut, 1);
  assert.ok(record!.warnings.some((warning) => warning.code === "cut"));
  assert.ok(run.entries.every((entry) => !entry.truncated && !entry.body.includes("[truncated")), "nothing is cut mid-body");
  const three = harness({ releases: sized(3, 10 * 1024) });
  const all = await three.launch([repository()]);
  assert.equal(records(all)[0]!.counts.cut, 0, "just below the limit nothing is cut");
  assert.equal(all.entries.length, 4);
});

test("a tighter configured total or launch ceiling leaves whole entries out, and says so", async () => {
  const h = harness({ releases: sized(3, 3 * 1024) });
  const repo = repository();
  const shaper = selectorShaper();
  const configured = await h.launch([repo], { config: configFor(shaper, "operator-1", { limits: { totalBytes: 8 * 1024 } }) });
  const [record] = records(configured);
  assert.equal(record!.ceiling?.source, "configured");
  assert.ok(record!.counts.delivered! < 4);
  assert.ok(record!.warnings.some((warning) => warning.code === "budget" && warning.message.includes("left out whole")));
  assert.ok(configured.entries.every((entry) => !entry.truncated), "an entry that does not fit is left out, never cut");
  assert.ok(Buffer.byteLength(configured.section) <= 8 * 1024);

  const ceiling = await h.launch([repo], { maxSectionBytes: 5 * 1024 });
  const [limited] = records(ceiling);
  assert.equal(limited!.ceiling?.source, "launch");
  assert.ok(limited!.warnings.some((warning) => warning.code === "budget"));
  assert.ok(ceiling.entries.every((entry) => !entry.truncated));
  assert.ok(Buffer.byteLength(ceiling.section) <= 5 * 1024);
  assert.ok(ceiling.entries.length < configured.entries.length || ceiling.entries.length <= 1);
});

test("switching the flag, and separately the integration, off and on again: off is today's launch, and the same saved choices apply after", async () => {
  const h = harness();
  const repo = repository();
  saveDecisions(repo, { "business-domain/payments": false });
  const on = await h.launch([repo]);
  assert.ok(!ids(on).includes("business-domain/payments"));
  const cached = readdirSync(h.storeDir).map((name) => readFileSync(join(h.storeDir, name), "utf8"));

  const flagOff = await h.launch([repo], { on: false });
  assert.deepEqual(Object.keys(h.args().at(-1)!).sort(), ["repo", "task"]);
  assert.equal(flagOff.summary?.guidance, undefined);
  const offShaper = selectorShaper({ ...SETTING, enabled: false });
  const integrationOff = await h.launch([repo], { config: configFor(offShaper) });
  assert.deepEqual(Object.keys(h.args().at(-1)!).sort(), ["repo", "task"]);
  assert.equal(integrationOff.summary?.guidance, undefined);
  assert.deepEqual(readdirSync(h.storeDir).map((name) => readFileSync(join(h.storeDir, name), "utf8")), cached, "the cache was not touched while off");

  const calls = h.fake.stats.calls;
  const back = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, calls, "back on: the snapshot answers again");
  assert.deepEqual(ids(back), ids(on), "and the same saved choices apply");
});

test("a router is told only the delivered IDs, and gets no saved choices or evidence", async () => {
  const h = harness();
  const repo = repository();
  const shaper = selectorShaper();
  const router = ShaperSchema.parse({ id: "router", label: "Router", stage: "route", transport: { type: "command", command: "/usr/bin/true" } });
  const routed: ShapingRequest[] = [];
  const guided = h.transports.mcp;
  h.transports = {
    ...h.transports,
    command: (async (request: ShapingRequest, _entry: Shaper, ctx: TransportContext) => {
      routed.push(request);
      assert.equal(ctx.guidanceArguments, undefined);
      return { kind: "data", data: JSON.stringify({ skills: [] }) } as TransportReply;
    }) as ShapingTransportCalls["command"],
    mcp: guided,
  };
  const config = ShapingConfigSchema.parse({ caller: { user: "operator-1" }, shapers: [shaper, router], overrides: { [shaper.id]: true, router: true } });
  const run = await h.launch([repo], { config });
  assert.equal(routed.length, 1);
  assert.deepEqual(routed[0]!.context.guidance, run.entries.map((entry) => ({ shaper: "shared-context", id: entry.id })));
  // A local router gets its repository's name and path, as it always did, and nothing new.
  assert.deepEqual(Object.keys(routed[0]!.repo).sort(), ["name", "path"]);
  assert.doesNotMatch(JSON.stringify(routed[0]), /"decisions"|"evidence"|"continuation"|"catalog"/);
});

test("two accounts signing in to one connection under the same caller never share entries; a refresh keeps the partition", async () => {
  const { rotateGuidanceSignInEpoch, forgetGuidanceSignInEpochs } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  const { connectionId } = await import("../src/server/shaping/sign-in/connection.ts");
  const shaper = ShaperSchema.parse({
    id: "shared-context", label: "Shared context", stage: "select", guidanceMatching: SETTING,
    transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: "https://guidance.example.test/mcp", headers: {}, auth: { type: "oauth", scope: "mcp:context" } } },
  });
  const h = harness({}, shaper);
  let signedIn = true;
  const launch = (repo: string) => shapeTask(taskInput([repo]), {
    config: configFor(shaper), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
    guidance: { store: h.store, now: () => h.clock.now, random: () => 1, signedIn: () => signedIn },
  });
  const repo = repository();
  const connection = connectionId({ url: "https://guidance.example.test/mcp", scope: "mcp:context", issuer: null });
  await launch(repo);
  await launch(repo);
  assert.equal(h.fake.stats.calls, 1, "one account's launches reuse its entries");
  // A restart keeps the same partition: the epoch is on disk.
  forgetGuidanceSignInEpochs();
  await launch(repo);
  assert.equal(h.fake.stats.calls, 1);

  // Signed out: nothing is read from the cache, and the epoch is closed at once.
  signedIn = false;
  const ended = rotateGuidanceSignInEpoch(connection, h.store);
  await launch(repo);
  assert.equal(h.fake.stats.calls, 2);
  await ended;

  // Another account signs in to the same connection, under the same caller identity.
  signedIn = true;
  await rotateGuidanceSignInEpoch(connection, h.store);
  const other = await launch(repo);
  assert.equal(h.fake.stats.calls, 3, "the new account does not reuse the first one's entries");
  assert.equal(records(other)[0]!.source, "selector");
  assert.equal(readdirSync(h.storeDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).length, 2, "two partitions: the first account's is never read again");
  forgetGuidanceSignInEpochs();
  await launch(repo);
  assert.equal(h.fake.stats.calls, 3, "and keeps its own after a restart");
});

test("an epoch that cannot be kept uses no cache, and never falls back to the previous account's", async () => {
  const { rotateGuidanceSignInEpoch, guidanceSignInEpoch, forgetGuidanceSignInEpochs } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  const dir = join(realpathSync(tempDir("guidance-epoch-")), "cache");
  const store = guidanceCacheStore(dir);
  const connection = "c".repeat(32);
  const first = await guidanceSignInEpoch(connection, store);
  assert.ok(first);
  const failing = { ...store, writeEpoch: async () => false };
  await rotateGuidanceSignInEpoch(connection, failing);
  assert.equal(await guidanceSignInEpoch(connection, failing), null, "closed in memory");
  forgetGuidanceSignInEpochs();
  assert.equal(await store.readEpoch(connection), null, "the old epoch was removed from disk too");
  const next = await guidanceSignInEpoch(connection, store);
  assert.ok(next && next !== first, "a later write opens a new partition, never the old one");
});

test("a launch during a sign-out rotation waits for it with a writable cache, and never reuses the signed-out account's guidance", async () => {
  const { rotateGuidanceSignInEpoch, guidanceSignInEpoch, forgetGuidanceSignInEpochs } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  const { connectionId } = await import("../src/server/shaping/sign-in/connection.ts");
  forgetGuidanceSignInEpochs();
  const shaper = ShaperSchema.parse({
    id: "shared-context", label: "Shared context", stage: "select", guidanceMatching: SETTING,
    transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: "https://guidance.example.test/mcp", headers: {}, auth: { type: "oauth", scope: "mcp:rotation" } } },
  });
  const h = harness({}, shaper);
  const connection = connectionId({ url: "https://guidance.example.test/mcp", scope: "mcp:rotation", issuer: null });
  // The store is writable throughout; only the rotation's own write is held until released.
  let hold: Promise<void> | null = null;
  let release!: () => void;
  const store = {
    ...h.store,
    writeEpoch: async (...args: Parameters<typeof h.store.writeEpoch>) => { if (hold) await hold; return h.store.writeEpoch(...args); },
  };
  const launch = (repo: string) => shapeTask(taskInput([repo]), {
    config: configFor(shaper), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
    guidance: { store, now: () => h.clock.now, random: () => 1, signedIn: () => true },
  });
  const repo = repository();
  await launch(repo);
  const first = await guidanceSignInEpoch(connection, h.store);
  assert.equal(h.fake.stats.calls, 1, "the first account's snapshot");

  hold = new Promise<void>((done) => { release = done; });
  const rotation = rotateGuidanceSignInEpoch(connection, store);
  // A launch that starts while the rotation is still writing (even one that would still be signed in) waits for it.
  const during = launch(repo);
  let settled = false;
  void during.then(() => { settled = true; });
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(settled, false, "the launch is waiting on the rotation, not reading the old partition");
  assert.equal(h.fake.stats.calls, 1);
  hold = null;
  release();
  await rotation;
  const run = await during;
  const second = await guidanceSignInEpoch(connection, h.store);
  assert.ok(second && second !== first, "a new epoch");
  assert.equal(h.fake.stats.calls, 2, "the launch asked the selector instead of reusing the signed-out account's snapshot");
  assert.equal(records(run)[0]!.source, "selector");
  assert.equal((await h.store.readEpoch(connection))?.epoch, second, "the epoch on disk is the rotated one");
  await launch(repo);
  assert.equal(h.fake.stats.calls, 2, "and the new partition is reused after the rotation");
  forgetGuidanceSignInEpochs();
  await launch(repo);
  assert.equal(h.fake.stats.calls, 2, "also after a restart, never falling back to the first one");
});

test("an overlapping rotation never reopens the connection with an older epoch", async () => {
  const { rotateGuidanceSignInEpoch, guidanceSignInEpoch, forgetGuidanceSignInEpochs } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  forgetGuidanceSignInEpochs();
  const store = guidanceCacheStore(join(realpathSync(tempDir("guidance-epoch-overlap-")), "cache"));
  const connection = "e".repeat(32);
  const before = await guidanceSignInEpoch(connection, store);
  const one = rotateGuidanceSignInEpoch(connection, store);
  const two = rotateGuidanceSignInEpoch(connection, store);
  const read = guidanceSignInEpoch(connection, store);
  await Promise.all([one, two]);
  const epoch = await read;
  assert.ok(epoch && epoch !== before);
  assert.equal((await store.readEpoch(connection))?.epoch, epoch, "the reader got the last rotation's epoch, the one on disk");
});

test("a resolved manifest header partitions the cache on its own: same caller and repository, another declared identity, no reuse", async () => {
  const shaper = ShaperSchema.parse({
    id: "shared-context", label: "Shared context", stage: "select", guidanceMatching: SETTING,
    transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: "https://guidance.example.test/mcp", headers: { "x-declared-agent": "{caller.agent}" } } },
  });
  const h = harness({}, shaper);
  const repo = repository();
  const launchAs = (agent: string) => shapeTask(taskInput([repo], undefined, undefined, agent), {
    config: configFor(shaper, "same-user"), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
    guidance: { store: h.store, now: () => h.clock.now, random: () => 1 },
  });
  await launchAs("claude");
  assert.equal(h.fake.stats.calls, 1);
  const other = await launchAs("codex");
  assert.equal(h.fake.stats.calls, 2, "the other declared identity does not reuse the first one's entry");
  assert.equal(records(other)[0]!.source, "selector");
  assert.equal(readdirSync(h.storeDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).length, 2);
  const back = await launchAs("claude");
  assert.equal(h.fake.stats.calls, 2, "returning to the original header reuses its own entry");
  assert.equal(records(back)[0]!.source, "cache");
});

test("opted-in selectors scoped to different repositories each apply saved choices; two claiming one repository are reported and neither is called there", async () => {
  const make = (id: string, repositories: string[] = []) => ShaperSchema.parse({
    id, label: id, stage: "select", guidanceMatching: SETTING, repositories,
    transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: `https://${id}.example.test/mcp`, headers: {} } },
  });
  const go = repository("go-api");
  const java = repository("java-api");
  saveDecisions(go, { "business-domain/payments": false });
  saveDecisions(java, { "business-domain/payments": false });
  const scoped = [make("selector-a", ["go-api"]), make("selector-b", ["java-api"])];
  const h = harness();
  const config = ShapingConfigSchema.parse({ caller: { user: "u" }, shapers: scoped, overrides: { "selector-a": true, "selector-b": true } });
  const run = await h.launch([go, java], { config });
  assert.equal(h.fake.stats.calls, 2);
  assert.ok(h.args().every((args) => args.decisions && (args.decisions as Record<string, boolean>)["business-domain/payments"] === false), "each call carried its repository's saved choices");
  assert.deepEqual(records(run).map((record) => [record.shaper, record.repository, record.source]), [["selector-a", "go-api", "selector"], ["selector-b", "java-api", "selector"]]);
  assert.ok(!ids(run).includes("business-domain/payments"), "the saved no applied in both repositories");

  const both = [make("selector-a"), make("selector-b", ["java-api"])];
  const h2 = harness();
  const config2 = ShapingConfigSchema.parse({ caller: { user: "u" }, shapers: both, overrides: { "selector-a": true, "selector-b": true } });
  const ambiguous = await h2.launch([go, java], { config: config2 });
  assert.equal(h2.fake.stats.calls, 1, "only go-api's one selector was called; java-api's two were not");
  assert.ok(h2.args().every((args) => "decisions" in args), "no call went out without the saved choices");
  const javaRecords = records(ambiguous).filter((record) => record.repository === "java-api");
  assert.equal(javaRecords.length, 2);
  assert.ok(javaRecords.every((record) => record.source === "none" && record.calls === 0 && record.warnings.some((warning) => warning.code === "ambiguous")));
  assert.equal(ambiguous.summary?.state, "degraded");
  assert.ok(ambiguous.entries.every((entry) => entry.repo === "go-api"), "nothing reached java-api from either selector");
});

test("a rotation that can neither replace nor remove the old epoch fails, so the sign-in it guards is refused", async () => {
  const { rotateGuidanceSignInEpoch, guidanceSignInEpoch, forgetGuidanceSignInEpochs, GuidanceEpochKeptError } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  forgetGuidanceSignInEpochs();
  const store = guidanceCacheStore(join(realpathSync(tempDir("guidance-epoch-stuck-")), "cache"));
  const connection = "f".repeat(32);
  const old = await guidanceSignInEpoch(connection, store);
  assert.ok(old);
  const stuck = { ...store, writeEpoch: async () => false, removeEpoch: async () => false };
  await assert.rejects(rotateGuidanceSignInEpoch(connection, stuck), GuidanceEpochKeptError);
  assert.equal(await guidanceSignInEpoch(connection, stuck), null, "uncached in this run");
  // Removal that worked is reported as such, and a missing file counts as removed.
  assert.equal(await store.removeEpoch(connection), true);
  assert.equal(await store.removeEpoch(connection), true);
});

for (const [what, spoil] of [
  ["a node given two results", (coverage: Record<string, unknown>) => { (coverage.assessed as Array<{ yes: number[]; no: number[] }>)[0]!.no.push(...(coverage.assessed as Array<{ yes: number[] }>)[0]!.yes.slice(0, 1)); }],
  ["a coverage record that does not parse", (coverage: Record<string, unknown>) => { coverage.schema = 9; }],
] as const) {
  test(`an incoherent coverage reply (${what}) is not used: the snapshot's answers are delivered, it is kept unchanged, and the launch warns`, async () => {
    const h = harness();
    const repo = repository();
    const cold = await h.launch([repo]);
    assert.deepEqual(ids(cold), ["global", "business-domain/payments", "technology/service/rest/go"]);
    const snapshots = () => new Map(readdirSync(h.storeDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).map((name) => [name, readFileSync(join(h.storeDir, name), "utf8")]));
    const before = snapshots();
    // A saved yes the snapshot holds no body for needs a call; this call's reply is spoiled.
    saveDecisions(repo, { "technology/frontend/java-applet": true });
    const real = h.transports.mcp;
    h.transports = {
      ...h.transports,
      mcp: (async (request, entry, ctx) => {
        const reply = await real(request, entry, ctx);
        if (reply.kind !== "data") return reply;
        const value = structuredClone(reply.data) as { coverage: Record<string, unknown>; guidance: Array<{ id: string }> };
        spoil(value.coverage);
        return { ...reply, data: value };
      }) as ShapingTransportCalls["mcp"],
    };
    const run = await h.launch([repo]);
    assert.equal(h.fake.stats.calls, 2, "the selector was asked");
    assert.ok(!ids(run).includes("technology/frontend/java-applet"), "none of the incoherent reply's guidance is used");
    assert.deepEqual(ids(run), ["global", "business-domain/payments", "technology/service/rest/go"], "the snapshot's answers are delivered");
    const [record] = records(run);
    assert.equal(record!.source, "cache");
    assert.equal(record!.calls, 1);
    assert.ok(record!.warnings.some((warning) => warning.code === "incoherent" && /none of its guidance was used/i.test(warning.message)));
    assert.equal(run.summary?.state, "degraded");
    assert.deepEqual(snapshots(), before, "the snapshot is kept, byte for byte");
    assert.ok(readdirSync(h.storeDir).some((name) => name.endsWith(".retry.json")), "the call is retried later, with backoff");
  });
}

test("a body the selector cut is withheld, never delivered as if it were the whole rule, and the omission is reported", async () => {
  const h = harness({ releases: { "v1.0.0": [{ id: "global", kind: "global" }, { id: "technology/huge", truncated: true }, { id: "technology/small" }] } });
  const repo = repository();
  const run = await h.launch([repo]);
  assert.deepEqual(ids(run), ["global", "technology/small"]);
  assert.ok(run.entries.every((entry) => !entry.truncated));
  const [record] = records(run);
  assert.equal(record!.counts.withheld, 1);
  assert.ok(record!.warnings.some((warning) => warning.code === "withheld" && warning.message.includes("did not arrive whole")));
  const warm = await h.launch([repo]);
  assert.ok(!ids(warm).includes("technology/huge"), "nor on a later launch: a cut body is never cached");
});

test("with the integration not active for a connection, sign-in hooks create no cache file and never refuse a sign-in", async () => {
  const { guidanceSignInHooks, guidanceSignInEpoch, forgetGuidanceSignInEpochs } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  forgetGuidanceSignInEpochs();
  const root = realpathSync(tempDir("guidance-hooks-off-"));
  const dir = join(root, "cache", "guidance");
  const store = guidanceCacheStore(dir);
  const connection = "a1".repeat(16);
  const hooks = guidanceSignInHooks(async () => false, store);
  await hooks.beforeNewSignIn(connection);
  hooks.afterNewSignIn(connection);
  hooks.onSignInEnded(connection);
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(existsSync(join(root, "cache")), false, "no cache folder was created");
  // Even a store that can neither write nor remove refuses nothing while inactive.
  const broken = { ...store, writeEpoch: async () => false, removeEpoch: async () => false, dropEpoch: async () => { throw new Error("EIO"); } };
  await guidanceSignInHooks(async () => false, broken).beforeNewSignIn(connection);
  // An epoch left from an earlier active period is removed, so a later activation never reuses it.
  forgetGuidanceSignInEpochs();
  const old = await guidanceSignInEpoch(connection, store);
  assert.ok(old);
  await hooks.beforeNewSignIn(connection);
  assert.equal(await store.readEpoch(connection), null);
});

test("a launch by the previous account while a new sign-in completes cannot fill the new account's partition", async () => {
  const { guidanceSignInHooks, forgetGuidanceSignInEpochs } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  const { connectionId } = await import("../src/server/shaping/sign-in/connection.ts");
  forgetGuidanceSignInEpochs();
  const shaper = ShaperSchema.parse({
    id: "shared-context", label: "Shared context", stage: "select", guidanceMatching: SETTING,
    transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: "https://guidance.example.test/mcp", headers: {}, auth: { type: "oauth", scope: "mcp:overlap" } } },
  });
  const h = harness({}, shaper);
  const connection = connectionId({ url: "https://guidance.example.test/mcp", scope: "mcp:overlap", issuer: null });
  const hooks = guidanceSignInHooks(async () => true, h.store);
  const launch = (repo: string) => shapeTask(taskInput([repo]), {
    config: configFor(shaper), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
    guidance: { store: h.store, now: () => h.clock.now, random: () => 1, signedIn: () => true },
  });
  const repo = repository();
  await launch(repo);
  assert.equal(h.fake.stats.calls, 1, "account A's snapshot");
  const snapshotsOf = () => readdirSync(h.storeDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).sort();
  const before = snapshotsOf();

  // Account B's sign-in has rotated the epoch and is still storing its record: A's token is still usable.
  await hooks.beforeNewSignIn(connection);
  const during = await launch(repo);
  assert.equal(h.fake.stats.calls, 2, "A's launch asked the selector");
  assert.equal(records(during)[0]!.source, "selector-uncached", "and nothing it was told was cached");
  assert.deepEqual(snapshotsOf(), before, "no snapshot was written for the new epoch");

  // B's record is kept: B's first launch is cold, never A's answer.
  hooks.afterNewSignIn(connection);
  const b = await launch(repo);
  assert.equal(h.fake.stats.calls, 3);
  assert.equal(records(b)[0]!.source, "selector");
  await launch(repo);
  assert.equal(h.fake.stats.calls, 3, "B then reuses its own partition");
});

test("bodies with a wrong or missing digest are withheld from delivery and from the cache, and reported", async () => {
  const h = harness({ releases: { "v1.0.0": [
    { id: "global", kind: "global" }, { id: "technology/corrupt", digest: "wrong" }, { id: "technology/undigested", digest: "missing" }, { id: "technology/sound" },
  ] } });
  const repo = repository();
  const run = await h.launch([repo]);
  assert.deepEqual(ids(run), ["global", "technology/sound"]);
  const [record] = records(run);
  assert.equal(record!.counts.withheld, 2);
  assert.ok(record!.warnings.some((warning) => warning.code === "withheld"));
  const kept = readdirSync(h.storeDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).map((name) => readFileSync(join(h.storeDir, name), "utf8")).join("");
  assert.doesNotMatch(kept, /technology\/corrupt\/guidance|technology\/undigested\/guidance/, "neither body was cached");
  const again = await h.launch([repo]);
  assert.deepEqual(ids(again), ["global", "technology/sound"], "nor delivered on a later launch");
});

test("a reply whose assessment window has already closed is not used, and the next launch asks for a fresh one", async () => {
  // The selector's clock is 73 hours behind: every window it hands out has already closed.
  let serverNow = START - 73 * HOUR;
  const h = harness({ now: () => serverNow });
  const repo = repository();
  const stale = await h.launch([repo]);
  assert.deepEqual(ids(stale), [], "nothing from a closed window is delivered");
  const [record] = records(stale);
  assert.ok(record!.warnings.some((warning) => warning.code === "expired"));
  assert.equal(stale.summary?.state, "degraded");
  assert.equal(readdirSync(h.storeDir).filter((name) => name.endsWith(".json")).length, 0, "nothing kept, and no retry delay");
  serverNow = START;
  const fresh = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 2, "the next launch asked at once");
  assert.equal(records(fresh)[0]!.source, "selector");
  assert.deepEqual(ids(fresh), ["global", "business-domain/payments", "technology/service/rest/go"]);
});

test("a snapshot whose window closes while its call is in flight answers nothing", async () => {
  const h = harness({ releases: { "v1.0.0": [{ id: "global", kind: "global" }, { id: "technology/go" }, { id: "technology/rule", task_criteria: "The task changes rules." }] } });
  const repo = repository();
  await h.launch([repo]);
  const real = h.transports.mcp;
  h.transports = {
    ...h.transports,
    mcp: (async (request, entry, ctx) => {
      const reply = await real(request, entry, ctx);
      h.clock.now = START + 72 * HOUR; // the snapshot's window closes while the reply is on its way
      return reply;
    }) as ShapingTransportCalls["mcp"],
  };
  h.clock.now = START + 72 * HOUR - 1000;
  const run = await h.launch([repo]);
  assert.deepEqual(ids(run), [], "neither the reply nor the closed snapshot is delivered");
  assert.ok(records(run)[0]!.warnings.some((warning) => warning.code === "expired"));
});

for (const [what, failure] of [
  ["times out", { kind: "timed_out", reason: "Timed out after 5 s." }],
  ["fails", { kind: "failed", reason: "The tool returned an error: content_error: temporary" }],
  ["is unavailable", { kind: "unavailable", reason: "The server could not be reached." }],
] as const) {
  test(`a call that ${what} while the snapshot's window closes delivers nothing from that snapshot`, async () => {
    const h = harness({ releases: { "v1.0.0": [{ id: "global", kind: "global" }, { id: "technology/go" }, { id: "technology/rule", task_criteria: "The task changes rules." }] } });
    const repo = repository();
    const first = await h.launch([repo]);
    assert.deepEqual(ids(first), ["global", "technology/go", "technology/rule"]);
    h.transports = {
      ...h.transports,
      mcp: (async () => {
        h.clock.now = START + 72 * HOUR; // the window closes while the call is on its way
        return failure;
      }) as ShapingTransportCalls["mcp"],
    };
    h.clock.now = START + 72 * HOUR - 1000;
    const run = await h.launch([repo]);
    assert.deepEqual(ids(run), [], "no cached answer older than three days is delivered");
    const [record] = records(run);
    assert.ok(record!.warnings.some((warning) => warning.code === "expired"));
    assert.ok(record!.warnings.some((warning) => warning.code === "reply-lost" && warning.message.includes("had expired")));
    assert.equal(record!.retryAt, null, "no retry delay: the next launch asks for a fresh assessment");
    assert.equal(run.summary?.state, "degraded");
  });
}

test("a call that times out well inside the snapshot's window still delivers the snapshot's completed answers", async () => {
  const h = harness({ releases: { "v1.0.0": [{ id: "global", kind: "global" }, { id: "technology/go" }, { id: "technology/rule", task_criteria: "The task changes rules." }] } });
  const repo = repository();
  await h.launch([repo]);
  h.failNext = { kind: "timed_out", reason: "Timed out after 5 s." };
  h.clock.now = START + 71 * HOUR;
  const run = await h.launch([repo]);
  assert.deepEqual(ids(run), ["global", "technology/go"], "completed unconditional answers, not the unchecked task rule");
  assert.ok(!records(run)[0]!.warnings.some((warning) => warning.code === "expired"));
});

test("a snapshot the store refuses to write is reported as not cached, and the next launch asks again", async () => {
  const h = harness();
  const repo = repository();
  const refusing = { ...h.store, writeSnapshot: async () => false };
  const launch = () => shapeTask(taskInput([repo]), {
    config: configFor(selectorShaper()), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
    guidance: { store: refusing, now: () => h.clock.now, random: () => 1 },
  });
  const run = await launch();
  const [record] = records(run);
  assert.equal(record!.source, "selector-uncached", "never claimed as kept in the local cache");
  const { guidanceDeliverySentence } = await import("../src/shared/guidance-matching.ts");
  assert.match(guidanceDeliverySentence(record!, run.summary!.at), /one selector call, not cached/);
  assert.doesNotMatch(guidanceDeliverySentence(record!, run.summary!.at), /reused for/);
  assert.deepEqual(ids(run), ["global", "business-domain/payments", "technology/service/rest/go"], "the answer is still delivered");
  await launch();
  assert.equal(h.fake.stats.calls, 2, "nothing was kept, so the next launch asks again");
});

test("a stale epoch whose removal failed while the feature was off is never trusted after the next sign-in, across a restart", async () => {
  const { configureGuidanceSignInGenerations, forgetGuidanceSignInEpochs, guidanceSignInHooks } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  const { connectionId } = await import("../src/server/shaping/sign-in/connection.ts");
  const shaper = ShaperSchema.parse({
    id: "shared-context", label: "Shared context", stage: "select", guidanceMatching: SETTING,
    transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: "https://guidance.example.test/mcp", headers: {}, auth: { type: "oauth", scope: "mcp:generation" } } },
  });
  const connection = connectionId({ url: "https://guidance.example.test/mcp", scope: "mcp:generation", issuer: null });
  // The daemon's sign-in settings: the current generation, replaced on every interactive sign-in.
  let generation: string | null = "1".repeat(32);
  configureGuidanceSignInGenerations((asked) => (asked === connection ? generation : null));
  forgetGuidanceSignInEpochs();
  try {
    const h = harness({}, shaper);
    const launch = (repo: string) => shapeTask(taskInput([repo]), {
      config: configFor(shaper), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
      guidance: { store: h.store, now: () => h.clock.now, random: () => 1, signedIn: () => true },
    });
    const repo = repository();
    await launch(repo);
    await launch(repo);
    assert.equal(h.fake.stats.calls, 1, "account A's launches reuse A's snapshot");

    // The feature is switched off. Account B signs in: the service replaces the generation, and the
    // inactive hook's removal of A's epoch file fails, so the file survives.
    generation = "2".repeat(32);
    const stuck = { ...h.store, dropEpoch: async () => { throw new Error("EACCES"); } };
    await guidanceSignInHooks(async () => false, stuck).beforeNewSignIn(connection);
    assert.ok(await h.store.readEpoch(connection), "A's epoch file is still on disk");

    // A restart, and the feature is switched back on.
    forgetGuidanceSignInEpochs();
    const b = await launch(repo);
    assert.equal(h.fake.stats.calls, 2, "B's first launch asks the selector: A's surviving epoch names an older generation");
    assert.equal(records(b)[0]!.source, "selector");
    assert.equal((await h.store.readEpoch(connection))?.generation, generation, "the epoch on disk now names B's generation");
    await launch(repo);
    assert.equal(h.fake.stats.calls, 2, "and B reuses B's own snapshot");
  } finally {
    configureGuidanceSignInGenerations(() => null);
    forgetGuidanceSignInEpochs();
  }
});

test("an epoch left under no generation is never trusted once the connection is given one, and an unknown generation caches nothing", async () => {
  const { configureGuidanceSignInGenerations, forgetGuidanceSignInEpochs, guidanceSignInEpoch } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  const dir = join(realpathSync(tempDir("guidance-generation-legacy-")), "cache");
  const store = guidanceCacheStore(dir);
  const connection = "b2".repeat(16);
  let generation: string | null | undefined = null;
  configureGuidanceSignInGenerations(() => generation);
  forgetGuidanceSignInEpochs();
  try {
    // An epoch file from before generations existed: no generation field at all.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `sign-in-${connection}.json`), JSON.stringify({ store: 1, connection, epoch: "c".repeat(64) }), { mode: 0o600 });
    // The daemon gives a connection with no generation one on first use (`guidanceGeneration`), and
    // so does its next interactive sign-in: an epoch written under none is passed over either way.
    generation = "3".repeat(32);
    forgetGuidanceSignInEpochs();
    const next = await guidanceSignInEpoch(connection, store);
    assert.ok(next && next !== "c".repeat(64));
    // Settings that cannot be read, or a generation that could not be saved: nothing is cached.
    generation = undefined;
    forgetGuidanceSignInEpochs();
    assert.equal(await guidanceSignInEpoch(connection, store), null);
  } finally {
    configureGuidanceSignInGenerations(() => null);
    forgetGuidanceSignInEpochs();
  }
});

test("a repository with no facts file beside one with facts keeps the opted-in selector's answer; an ordinary selector still has the facts rule", async () => {
  const h = harness({
    releases: { "v1.0.0": [{ id: "global", kind: "global", body: "Shared global.\n" }, { id: "technology/api" }, { id: "technology/ui" }] },
    judge: (node: { id: string }, args: { repo: { name: string } }) => (args.repo.name === "platform-api" ? node.id === "technology/api" : node.id === "technology/ui"),
  });
  const api = repository("platform-api");
  const ui = repository("platform-ui");
  // A gatherer that returns flat facts for the API repository only, as when the other has no facts file.
  const gatherer = ShaperSchema.parse({ id: "facts", label: "Facts", stage: "gather", transport: { type: "command", command: "/usr/bin/true" } });
  const plain = ShaperSchema.parse({ id: "plain", label: "Plain", stage: "select", transport: { type: "command", command: "/usr/bin/true" } });
  const guided = h.transports.mcp;
  const command = (async (request: ShapingRequest, entry: Shaper) => {
    if (entry.id === "facts") return { kind: "data", data: JSON.stringify(request.repo.name === "platform-api" ? { repo: { facts: { language: "go" } } } : {}) };
    return { kind: "data", data: JSON.stringify({ guidance: [{ id: `plain/${request.repo.name}`, body: `Plain rule for ${request.repo.name}.\n` }] }) };
  }) as ShapingTransportCalls["command"];
  h.transports = { ...h.transports, command, mcp: guided };
  const shaper = selectorShaper();
  const config = ShapingConfigSchema.parse({
    caller: { user: "u" }, shapers: [gatherer, shaper, plain], overrides: { facts: true, [shaper.id]: true, plain: true },
  });
  const run = await h.launch([api, ui], { config });
  const guidance = run.entries.filter((entry) => entry.shaperId === shaper.id);
  assert.deepEqual(guidance.map((entry) => [entry.id, entry.repo]).sort(), [
    ["global", "platform-api, platform-ui"], ["technology/api", "platform-api"], ["technology/ui", "platform-ui"],
  ], "both repositories' answers delivered, the one without facts included");
  const selectorRecord = run.summary!.shapers.find((entry) => entry.id === shaper.id)!;
  assert.equal(selectorRecord.outcome, "ok", "not degraded for the missing facts");
  assert.ok(!/given no facts/.test(selectorRecord.reason ?? ""));
  assert.deepEqual(records(run).map((record) => [record.repository, record.counts.delivered]), [["platform-api", 2], ["platform-ui", 2]]);
  // An ordinary selector next to it still has the facts rule, as before (left for a follow-up).
  const plainRecord = run.summary!.shapers.find((entry) => entry.id === "plain")!;
  assert.equal(plainRecord.outcome, "degraded");
  assert.match(plainRecord.reason ?? "", /given no facts/);
});

test("a local selector's passed-through identity variable partitions its cache on its own, and only its digest is kept", async () => {
  const shaper = ShaperSchema.parse({
    id: "shared-context", label: "Shared context", stage: "select", guidanceMatching: SETTING,
    transport: { type: "mcp", tool: "get_guidance", server: { type: "stdio", command: "/usr/bin/true", args: ["--serve"], env: ["SELECTOR_IDENTITY"] } },
  });
  const h = harness({}, shaper);
  const repo = repository();
  const launchAs = (identity: string) => shapeTask(taskInput([repo]), {
    config: configFor(shaper, "same-user"), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
    guidance: { store: h.store, now: () => h.clock.now, random: () => 1, environment: { SELECTOR_IDENTITY: identity, PATH: "/usr/bin" } },
  });
  await launchAs("alice-PLAINTEXT-MARKER");
  assert.equal(h.fake.stats.calls, 1);
  const other = await launchAs("bob-PLAINTEXT-MARKER");
  assert.equal(h.fake.stats.calls, 2, "another identity does not reuse the first one's entry");
  assert.equal(records(other)[0]!.source, "selector");
  const back = await launchAs("alice-PLAINTEXT-MARKER");
  assert.equal(h.fake.stats.calls, 2, "the first identity reuses its own entry");
  assert.equal(records(back)[0]!.source, "cache");
  for (const name of readdirSync(h.storeDir)) {
    assert.doesNotMatch(readFileSync(join(h.storeDir, name), "utf8"), /PLAINTEXT-MARKER/, `${name} holds no variable value`);
  }
  // The rest of the inherited environment is not an identity: a change there keeps the partition.
  const moved = await shapeTask(taskInput([repo]), {
    config: configFor(shaper, "same-user"), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
    guidance: { store: h.store, now: () => h.clock.now, random: () => 1, environment: { SELECTOR_IDENTITY: "alice-PLAINTEXT-MARKER", PATH: "/opt/other/bin" } },
  });
  assert.equal(records(moved)[0]!.source, "cache");
});

test("the inactive sign-in hook asks to keep a sign-in in memory only when its generation is unsaved and the old epoch may survive", async () => {
  const { configureGuidanceSignInGenerations, forgetGuidanceSignInEpochs, guidanceSignInHooks, guidanceSignInEpoch } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  const store = guidanceCacheStore(join(realpathSync(tempDir("guidance-keep-in-memory-")), "cache"));
  const connection = "d4".repeat(16);
  let generation: string | null | undefined = "5".repeat(32);
  configureGuidanceSignInGenerations(() => generation);
  forgetGuidanceSignInEpochs();
  try {
    assert.ok(await guidanceSignInEpoch(connection, store), "an earlier active period left an epoch");
    const stuck = { ...store, dropEpoch: async () => false };
    const off = guidanceSignInHooks(async () => false, stuck);
    assert.equal(await off.beforeNewSignIn(connection), undefined, "generation saved: kept as always, even with the file left");
    generation = undefined;
    assert.deepEqual(await off.beforeNewSignIn(connection), { keepInMemory: true }, "generation unsaved and the file left: memory only");
    assert.equal(await guidanceSignInHooks(async () => false, store).beforeNewSignIn(connection), undefined, "generation unsaved but the file gone: kept as always");
  } finally {
    configureGuidanceSignInGenerations(() => null);
    forgetGuidanceSignInEpochs();
  }
});

test("a launch whose epoch read is in flight when a new sign-in holds the connection never reopens it, and never fills the new partition", async () => {
  const { forgetGuidanceSignInEpochs, guidanceSignInEpoch, guidanceSignInHooks } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  forgetGuidanceSignInEpochs();
  const dir = join(realpathSync(tempDir("guidance-epoch-race-")), "cache");
  const store = guidanceCacheStore(dir);
  const connection = "e5".repeat(16);
  // The reader's disk read is held until released; the hold runs meanwhile.
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  let reads = 0;
  const slowStore = { ...store, readEpoch: async (...args: Parameters<typeof store.readEpoch>) => { if (reads++ === 0) await gate; return store.readEpoch(...args); } };
  const reading = guidanceSignInEpoch(connection, slowStore);
  await new Promise((done) => setTimeout(done, 20));
  const hooks = guidanceSignInHooks(async () => true, store);
  await hooks.beforeNewSignIn(connection);
  release();
  assert.equal(await reading, null, "the in-flight reader gives up on the held connection instead of opening it");
  assert.equal(await guidanceSignInEpoch(connection, store), null, "the connection is still held until the sign-in is kept");
  const held = (await store.readEpoch(connection))?.epoch;
  hooks.afterNewSignIn(connection);
  const opened = await guidanceSignInEpoch(connection, store);
  assert.ok(opened, "released: the new sign-in's epoch opens");
  assert.equal(opened, held, "and it is the epoch the hold wrote, not one the earlier reader minted");
  forgetGuidanceSignInEpochs();
});

test("over the real MCP transport, two header-declared identities on one machine never share entries, and each reuses only its own", async () => {
  const { startGuidanceHttp } = await import("./fixtures/fake-guidance-mcp.mjs");
  const { SHAPING_TRANSPORT_CALLS } = await import("../src/server/shaping/transports/index.ts");
  const clock = { now: Date.now() };
  const selector = createFakeSelector({ judge: judgeNoJava, now: () => clock.now, releases: UNCONDITIONAL });
  const server = await startGuidanceHttp({ mode: "selector", selector });
  try {
    const shaper = ShaperSchema.parse({
      id: "shared-context", label: "Shared context", stage: "select", guidanceMatching: SETTING,
      transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: server.url, headers: { "x-caller-id": "{caller.user}" } } },
    });
    const storeDir = join(realpathSync(tempDir("guidance-identity-integration-")), "cache", "guidance");
    const store = guidanceCacheStore(storeDir);
    const repo = repository();
    const launchAs = (user: string) => shapeTask(taskInput([repo]), {
      config: configFor(shaper, user), discovered: [], enabled: true, guidanceMatching: true, transports: SHAPING_TRANSPORT_CALLS,
      guidance: { store, now: () => clock.now, random: () => 1 },
    });
    const identitiesSent = () => server.requests.filter((request) => request.method === "POST")
      .map((request) => request.headers["x-caller-id"]).filter((value, at, all) => value !== undefined && all.indexOf(value) === at);
    const calls = () => server.calls.filter((call) => call.name === "get_guidance").length;

    const a1 = await launchAs("identity-a");
    assert.equal(calls(), 1, "A's first launch asks the selector");
    assert.equal(records(a1)[0]!.source, "selector");
    const b = await launchAs("identity-b");
    assert.equal(calls(), 2, "B makes its own selector call: A's entry is not B's");
    assert.equal(records(b)[0]!.source, "selector");
    const a2 = await launchAs("identity-a");
    assert.equal(calls(), 2, "back to A: no call");
    assert.equal(records(a2)[0]!.source, "cache", "A reuses A's own cached result");
    assert.equal(a2.section, a1.section);
    assert.deepEqual(identitiesSent(), ["identity-a", "identity-b"], "the server received each identity from the manifest's header");
    assert.equal(readdirSync(storeDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).length, 2, "one partition per identity");
    for (const name of readdirSync(storeDir)) {
      assert.doesNotMatch(readFileSync(join(storeDir, name), "utf8"), /identity-[ab]/, `${name} holds a digest, never the identity`);
    }
  } finally {
    await server.close();
  }
});

test("an entry's title is kept with its cached body, so a warm launch's section and entries match the cold one's", async () => {
  const h = harness({ releases: { "v1.0.0": [
    { id: "global", kind: "global", title: "Global engineering rules" }, { id: "technology/service/rest/go", title: "Go REST services" },
  ] } });
  const repo = repository();
  const cold = await h.launch([repo]);
  const warm = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 1, "the second launch is a cache hit");
  assert.equal(records(warm)[0]!.source, "cache");
  assert.match(cold.section, /### Shared context: Go REST services\n/, "the heading uses the selector's title");
  assert.equal(warm.section, cold.section, "the warm section is the cold one, title included");
  assert.deepEqual(warm.entries, cold.entries);
});

test("an exception on the guidance path stays with that selector and repository; every other shaper still delivers", async () => {
  const h = harness();
  const repo = repository();
  const plain = ShaperSchema.parse({ id: "plain", label: "Plain", stage: "select", transport: { type: "command", command: "/usr/bin/true" } });
  const guided = h.transports.mcp;
  h.transports = {
    ...h.transports,
    command: (async () => ({ kind: "data", data: JSON.stringify({ guidance: [{ id: "plain/rule", body: "Plain rule.\n" }] }) })) as ShapingTransportCalls["command"],
    mcp: guided,
  };
  const shaper = selectorShaper();
  const config = ShapingConfigSchema.parse({ caller: { user: "u" }, shapers: [shaper, plain], overrides: { [shaper.id]: true, plain: true } });
  const throwing = { ...h.store, readSnapshot: async () => { throw new Error("disk exploded"); } };
  const run = await shapeTask(taskInput([repo]), {
    config, discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
    guidance: { store: throwing, now: () => h.clock.now, random: () => 1 },
  });
  assert.deepEqual(run.entries.map((entry) => entry.id), ["plain/rule"], "the other selector still delivered");
  const [record] = records(run);
  assert.ok(record!.warnings.some((warning) => warning.code === "internal"), "the launch record says guidance failed");
  assert.doesNotMatch(JSON.stringify(record), /disk exploded/, "the cause stays in the daemon's log");
  assert.equal(run.summary!.shapers.find((entry) => entry.id === shaper.id)!.outcome, "failed");
  assert.equal(run.summary!.state, "degraded");
});

test("two opted-in selectors scoped to different repositories keep declaration order in the section", async () => {
  const make = (id: string, repositories: string[]) => ShaperSchema.parse({
    id, label: id, stage: "select", guidanceMatching: SETTING, repositories,
    transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: `https://${id}.example.test/mcp`, headers: {} } },
  });
  const h = harness({ releases: { "v1.0.0": [{ id: "global", kind: "global" }] } });
  const go = repository("go-api");
  const java = repository("java-api");
  const config = ShapingConfigSchema.parse({ caller: { user: "u" }, shapers: [make("selector-a", ["go-api"]), make("selector-b", ["java-api"])], overrides: { "selector-a": true, "selector-b": true } });
  const run = await h.launch([go, java], { config });
  const order = run.entries.map((entry) => entry.shaperId);
  assert.deepEqual(order, ["selector-a", "selector-b"], "the earlier-declared selector first");
  assert.ok(run.section.indexOf("### selector-a") < run.section.indexOf("### selector-b"));
});

test("a dry run reports a repository two opted-in selectors claim as ambiguous, as a launch would, and calls neither", async () => {
  const make = (id: string) => ShaperSchema.parse({
    id, label: id, stage: "select", guidanceMatching: SETTING,
    transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: `https://${id}.example.test/mcp`, headers: {} } },
  });
  const h = harness();
  const repo = repository();
  const config = ShapingConfigSchema.parse({ caller: { user: "u" }, shapers: [make("selector-a"), make("selector-b")], overrides: { "selector-a": true, "selector-b": true } });
  const launch = await h.launch([repo], { config });
  assert.equal(h.fake.stats.calls, 0, "a launch calls neither");
  const { dryRunShaper } = await import("../src/server/shaping/engine.ts");
  const result = await dryRunShaper("selector-a", taskInput([repo]), {
    config, discovered: [], guidanceMatching: true, transports: h.transports, guidance: { store: h.store, now: () => h.clock.now, random: () => 1 },
  });
  assert.ok(result.ok);
  assert.equal(h.fake.stats.calls, 0, "nor does the dry run");
  const [dry] = result.run.summary!.guidance!;
  assert.equal(dry!.source, "none");
  assert.ok(dry!.warnings.some((warning) => warning.code === "ambiguous"));
  assert.deepEqual(dry!.warnings.map((warning) => warning.code), records(launch).find((record) => record.shaper === "selector-a")!.warnings.map((warning) => warning.code));
});

test("a saved no on a global node is applied on a warm launch, as on the one that called the selector", async () => {
  const h = harness();
  const repo = repository();
  const cold = await h.launch([repo]);
  assert.ok(ids(cold).includes("global"));
  saveDecisions(repo, { global: false });
  const warm = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 1, "answered from the snapshot");
  assert.ok(!ids(warm).includes("global"), "the saved no excludes it from the cache too");
});

test("the missing-evidence warning appears only on a launch that calls the selector", async () => {
  const h = harness();
  const repo = repository();
  const launch = () => shapeTask(taskInput([repo]), {
    config: configFor(selectorShaper()), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
    guidance: { store: h.store, now: () => h.clock.now, random: () => 1, collect: async () => { throw new Error("no git"); } },
  });
  const cold = await launch();
  assert.ok(records(cold)[0]!.warnings.some((warning) => warning.code === "no-evidence"), "said when a call ran without evidence");
  const warm = await launch();
  assert.equal(records(warm)[0]!.source, "cache");
  assert.ok(!records(warm)[0]!.warnings.some((warning) => warning.code === "no-evidence"), "not said when no repository check ran");
});

test("a warning that lists many long unused IDs stays within the record's bound, and the record still parses", async () => {
  const { GuidanceDeliveryRecordSchema, GUIDANCE_DISPATCH } = await import("../src/shared/guidance-matching.ts");
  const h = harness();
  const repo = repository();
  const gone = Object.fromEntries(Array.from({ length: 20 }, (_, at) => [`business-domain/cross-cutting/core-engineering-${String(at).padStart(2, "0")}`, true]));
  saveDecisions(repo, gone);
  const run = await h.launch([repo]);
  const [record] = records(run);
  assert.equal(record!.counts.unused, 20);
  const unused = record!.warnings.find((warning) => warning.code === "unused-decisions");
  assert.ok(unused, "the unused saved choices are reported");
  assert.ok(unused.message.length <= GUIDANCE_DISPATCH.warningChars, `${unused.message.length} characters`);
  assert.match(unused.message, /…$/, "cut visibly");
  assert.equal(GuidanceDeliveryRecordSchema.safeParse(record).success, true, "the record parses");
});

test("launches that need only their own task checks call at once, without waiting for each other", async () => {
  const h = harness({
    releases: { "v1.0.0": [{ id: "global", kind: "global" }, { id: "technology/http-validation", task_criteria: "The task changes HTTP validation.", task_threshold: 0.7 }] },
    taskJudge: () => true,
  });
  const repo = repository();
  await h.launch([repo]);
  const base = h.transports.mcp;
  let active = 0;
  let peak = 0;
  // Every call waits until all three are in their calls together, or 10 s pass: calls that waited
  // on each other never meet, and the peak stays at one.
  let allIn!: () => void;
  const together = Promise.race([new Promise<void>((done) => { allIn = done; }), new Promise<void>((done) => setTimeout(done, 10_000))]);
  const slow = (async (...args: Parameters<typeof base>) => {
    active++;
    peak = Math.max(peak, active);
    if (active === 3) allIn();
    await together;
    try { return await base(...args); } finally { active--; }
  }) as typeof base;
  h.transports = { command: slow, mcp: slow, http: slow, builtin: slow } as unknown as ShapingTransportCalls;
  const [a, b, c] = await Promise.all([h.launch([repo]), h.launch([repo]), h.launch([repo])]);
  assert.equal(h.fake.stats.calls, 4);
  assert.equal(peak, 3, "the three task-only calls ran together");
  for (const run of [a, b, c]) assert.deepEqual(ids(run), ["global", "technology/http-validation"]);
});

test("a launch cancelled while it waits for another's assessment takes no claim, so a third still waits for the first", async () => {
  const { createGuidanceCall } = await import("../src/server/shaping/guidance/dispatch.ts");
  const { guidanceEvidencePolicy } = await import("../src/shared/guidance-matching.ts");
  const h = harness();
  const repo = repository();
  const shaper = selectorShaper() as Parameters<typeof createGuidanceCall>[0]["shaper"];
  const request = {
    protocol: 1, stage: "select", task: "Add a refund endpoint", repo: { name: basename(repo) },
    context: { taskId: null, title: "", kind: "ship", harness: null, runtime: null, afterWork: null, labels: [], priority: null, repositories: [], target: "repo-01", caller: { user: "operator-1", agent: null, conversation: null } },
    limits: { maxBytes: 4096, deadlineMs: 10_000 },
  } as unknown as ShapingRequest;
  const call = (signal: AbortSignal) => createGuidanceCall({
    integration: { shaperId: shaper.id, setting: SETTING, policy: guidanceEvidencePolicy(SETTING) }, shaper, request,
    repo: { name: basename(repo), label: basename(repo), path: repo }, signal,
    deps: { store: h.store, now: () => h.clock.now, random: () => 1 },
  });
  const first = call(new AbortController().signal);
  assert.equal((await first.prepare()).kind, "call", "the first launch claims the cold assessment");
  const cancel = new AbortController();
  const second = call(cancel.signal);
  const waiting = second.prepare();
  cancel.abort();
  await waiting;
  second.release();
  const third = call(new AbortController().signal);
  let settled = false;
  const pending = third.prepare().then((value) => { settled = true; return value; });
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(settled, false, "the first launch's claim is still in force");
  first.release();
  assert.equal((await pending).kind, "call");
  third.release();
});

test("a snapshot dropped at expiry takes its backoff with it: the fresh window's first retry is 30 seconds away", async () => {
  const nodes = [{ id: "global", kind: "global" }, ...Array.from({ length: 100 }, (_, at) => ({ id: `technology/n${String(at).padStart(3, "0")}` }))];
  const h = harness({ releases: { A: nodes }, perCall: 10, judge: () => false });
  const repo = repository();
  for (let launch = 0; launch < 4; launch++) {
    await h.launch([repo]);
    h.clock.now += 20 * 60_000;
  }
  const backedOff = (await h.launch([repo]));
  assert.ok(records(backedOff)[0]!.retryAt! - h.clock.now > 60_000, "several attempts in, the wait has grown");
  h.clock.now = START + 72 * HOUR;
  const fresh = await h.launch([repo]);
  assert.equal(records(fresh)[0]!.coverage, "partial");
  assert.equal(records(fresh)[0]!.retryAt! - h.clock.now, 30_000, "a new window starts from the first step");
});

test("a malformed decisions file on a cold repository calls nothing, delivers nothing from the selector, and says so", async () => {
  const h = harness();
  const repo = repository();
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(join(repo, ".agents", "guidance-decisions.json"), "{ not json");
  const run = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 0);
  assert.deepEqual(ids(run), []);
  const warning = records(run)[0]!.warnings.find((entry) => entry.code === "decisions-invalid");
  assert.match(warning?.message ?? "", /not called, so nothing from it was delivered/);
  assert.doesNotMatch(warning?.message ?? "", /global guidance was kept/);
});

test("a changed content pin starts a new partition, and returning to the old one reuses its own", async () => {
  const two = { "v1.0.0": UNCONDITIONAL["v1.0.0"], "v1.1.0": UNCONDITIONAL["v1.0.0"] };
  const pinned = (version: string) => ShaperSchema.parse({ ...selectorShaper(), version });
  const h = harness({ releases: two });
  const repo = repository();
  const first = await h.launch([repo], { config: configFor(pinned("v1.0.0")) });
  assert.equal(records(first)[0]!.release, "v1.0.0");
  const moved = await h.launch([repo], { config: configFor(pinned("v1.1.0")) });
  assert.equal(h.fake.stats.calls, 2, "the new pin is asked, not answered from the old release");
  assert.equal(records(moved)[0]!.release, "v1.1.0");
  const back = await h.launch([repo], { config: configFor(pinned("v1.0.0")) });
  assert.equal(h.fake.stats.calls, 2);
  assert.equal(records(back)[0]!.source, "cache");
  assert.equal(records(back)[0]!.release, "v1.0.0");
});

test("a sign-out whose rotation runs late never closes or reopens a connection a newer sign-in holds", async () => {
  const { configureGuidanceSignInGenerations, forgetGuidanceSignInEpochs, guidanceSignInEpoch, guidanceSignInHooks } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  forgetGuidanceSignInEpochs();
  configureGuidanceSignInGenerations(() => "a1".repeat(16));
  const store = guidanceCacheStore(join(realpathSync(tempDir("guidance-epoch-late-sign-out-")), "cache"));
  const connection = "e6".repeat(16);
  try {
    // The sign-out's activity check is held until the new sign-in has its hold.
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    let asked = 0;
    const hooks = guidanceSignInHooks(async () => { if (asked++ === 0) await gate; return true; }, store);
    hooks.onSignInEnded(connection);
    await hooks.beforeNewSignIn(connection);
    const held = (await store.readEpoch(connection))?.epoch;
    release();
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(await guidanceSignInEpoch(connection, store), null, "still held: the late sign-out did not open it");
    assert.equal((await store.readEpoch(connection))?.epoch, held, "and it did not replace the held sign-in's epoch");
    hooks.afterNewSignIn(connection);
    assert.equal(await guidanceSignInEpoch(connection, store), held, "released: the new sign-in's own epoch opens");
  } finally {
    configureGuidanceSignInGenerations(() => null);
    forgetGuidanceSignInEpochs();
  }
});

test("the record names the limit that really set the room: a selector's own tighter limit, not a looser launch cap", async () => {
  const h = harness({ releases: sized(3, 3 * 1024) });
  const repo = repository();
  const shaper = ShaperSchema.parse({ ...selectorShaper(), maxBytes: 8 * 1024 });
  const run = await h.launch([repo], { config: configFor(shaper), maxSectionBytes: 32 * 1024 });
  const [record] = records(run);
  assert.deepEqual(record!.ceiling, { bytes: 8 * 1024, source: "configured" });
  const tighter = await h.launch([repo], { config: configFor(shaper), maxSectionBytes: 5 * 1024 });
  assert.deepEqual(records(tighter)[0]!.ceiling, { bytes: 5 * 1024, source: "launch" }, "a launch cap below both is named");
});

test("an entry another shaper already delivered in the same words is not reported as a budget cut", async () => {
  const h = harness();
  const repo = repository();
  const selector = selectorShaper();
  // A gatherer ahead of the selector that says the same rules, as today's request gets them.
  const { guidanceMatching: _optIn, ...plain } = selector;
  const gatherer = ShaperSchema.parse({ ...plain, id: "same-words", label: "Same words", stage: "gather" });
  const config = ShapingConfigSchema.parse({ caller: { user: "operator-1" }, shapers: [gatherer, selector], overrides: { [gatherer.id]: true, [selector.id]: true } });
  const run = await h.launch([repo], { config });
  const [record] = records(run);
  assert.ok(record, "the selector's record is kept");
  assert.ok(run.entries.some((entry) => entry.shaperId === gatherer.id), "the gatherer's copies were delivered");
  assert.ok(!record.warnings.some((warning) => warning.code === "budget"), "the selector's duplicates were not cut for room");
});

const signedInShaper = () => ShaperSchema.parse({
  id: "shared-context", label: "Shared context", stage: "select", guidanceMatching: SETTING,
  transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: "https://guidance.example.test/mcp", headers: {}, auth: { type: "oauth", scope: "mcp:context" } } },
});
const SIGNED_IN_CONNECTION = async () => {
  const { connectionId } = await import("../src/server/shaping/sign-in/connection.ts");
  return connectionId({ url: "https://guidance.example.test/mcp", scope: "mcp:context", issuer: null });
};

test("a cold dry run of a signed-in selector writes no epoch and gives the connection no generation; one that is not signed in never looks", async () => {
  const { configureGuidanceSignInGenerations, forgetGuidanceSignInEpochs } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  const { dryRunShaper } = await import("../src/server/shaping/engine.ts");
  const minted: boolean[] = [];
  configureGuidanceSignInGenerations((_connection, options) => { minted.push(options.mint); return options.mint ? "5".repeat(32) : null; });
  forgetGuidanceSignInEpochs();
  try {
    const shaper = signedInShaper();
    const h = harness({}, shaper);
    const repo = repository();
    const dry = (signedIn: boolean) => dryRunShaper("shared-context", taskInput([repo]), {
      config: configFor(shaper), discovered: [], guidanceMatching: true, transports: h.transports,
      guidance: { store: h.store, now: () => h.clock.now, random: () => 1, signedIn: () => signedIn },
    });
    const result = await dry(true);
    assert.ok(result.ok);
    assert.equal(h.fake.stats.calls, 1);
    assert.equal(existsSync(h.storeDir) ? readdirSync(h.storeDir).length : 0, 0, "no epoch file, no snapshot");
    assert.ok(minted.length > 0 && minted.every((mint) => mint === false), "the dry run never asked for a generation to be given");
    minted.length = 0;
    await dry(false);
    assert.deepEqual(minted, [], "a selector that is not signed in never reads the epoch");
    assert.equal(existsSync(h.storeDir) ? readdirSync(h.storeDir).length : 0, 0);
  } finally {
    configureGuidanceSignInGenerations(() => null);
    forgetGuidanceSignInEpochs();
  }
});

test("a sign-in that changes during a call made without a readable checkout delivers none of the reply", async () => {
  const { forgetGuidanceSignInEpochs, rotateGuidanceSignInEpoch } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  forgetGuidanceSignInEpochs();
  try {
    const shaper = signedInShaper();
    const h = harness({}, shaper);
    const connection = await SIGNED_IN_CONNECTION();
    const base = h.transports.mcp;
    const call = async (path: string | null, switching: boolean) => {
      const transport = (async (...args: Parameters<typeof base>) => {
        const reply = await base(...args);
        if (switching) await rotateGuidanceSignInEpoch(connection, h.store);
        return reply;
      }) as typeof base;
      const input = taskInput([repository()]);
      const [repo] = input.context.repositories;
      return shapeTask({ ...input, context: { ...input.context, repositories: [{ ...repo!, path }] } }, {
        config: configFor(shaper), discovered: [], enabled: true, guidanceMatching: true,
        transports: { command: transport, mcp: transport, http: transport, builtin: transport } as unknown as ShapingTransportCalls,
        guidance: { store: h.store, now: () => h.clock.now, random: () => 1, signedIn: () => true },
      });
    };
    for (const [name, path] of [["no checkout", null], ["an unreadable checkout", join(tempDir("guidance-gone-"), "missing")]] as const) {
      const steady = await call(path, false);
      assert.ok(ids(steady).length > 0, `${name}: the reply is delivered while the sign-in holds`);
      assert.equal(records(steady)[0]!.source, "selector-uncached");
      const crossed = await call(path, true);
      const [record] = records(crossed);
      assert.deepEqual(ids(crossed), [], `${name}: a reply that crossed the change delivers nothing`);
      assert.equal(record!.source, "none");
      assert.ok(record!.warnings.some((warning) => warning.code === "reply-lost" && warning.message.includes("sign-in to the selector changed")));
    }
  } finally {
    forgetGuidanceSignInEpochs();
  }
});

test("a sign-in that changes while a launch prepares makes its call uncached: no continuation is sent, and its reply is not written", async () => {
  const { forgetGuidanceSignInEpochs, rotateGuidanceSignInEpoch } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  forgetGuidanceSignInEpochs();
  try {
    const shaper = signedInShaper();
    const h = harness({
      releases: { "v1.0.0": [{ id: "global", kind: "global" }, { id: "technology/http-validation", task_criteria: "The task changes HTTP validation.", task_threshold: 0.7 }] },
      taskJudge: () => true,
    }, shaper);
    const connection = await SIGNED_IN_CONNECTION();
    const repo = repository();
    const launch = () => shapeTask(taskInput([repo]), {
      config: configFor(shaper), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
      guidance: { store: h.store, now: () => h.clock.now, random: () => 1, signedIn: () => true },
    });
    await launch();
    const before = readdirSync(h.storeDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name));
    assert.equal(before.length, 1, "the first account's partition");
    // The next launch needs a task check; the connection's sign-in changes after its key was taken.
    let rotated = false;
    const store = h.store;
    const readSnapshot = store.readSnapshot.bind(store);
    // Rotate right after the snapshot is loaded, before the call's arguments are built.
    (store as { readSnapshot: typeof readSnapshot }).readSnapshot = async (key) => {
      const value = await readSnapshot(key);
      if (!rotated) { rotated = true; await rotateGuidanceSignInEpoch(connection, store); }
      return value;
    };
    const second = await launch();
    (store as { readSnapshot: typeof readSnapshot }).readSnapshot = readSnapshot;
    assert.equal(h.args()[1]!.continuation, undefined, "the previous account's continuation was not sent");
    assert.equal(records(second)[0]!.source, "selector-uncached");
    assert.deepEqual(readdirSync(h.storeDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name)), before, "nothing new was written");
  } finally {
    forgetGuidanceSignInEpochs();
  }
});

test("a late reply never puts back a snapshot a confirmed loss removed meanwhile", async () => {
  const h = harness({
    releases: { "v1.0.0": [{ id: "global", kind: "global" }, { id: "technology/http-validation", task_criteria: "The task changes HTTP validation.", task_threshold: 0.7 }] },
    taskJudge: () => true,
  });
  const repo = repository();
  await h.launch([repo]);
  const snapshots = () => readdirSync(h.storeDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name));
  assert.equal(snapshots().length, 1);
  // The first task-only call is slow; a second one meets the withdrawn release and discards the snapshot.
  const base = h.transports.mcp;
  let calls = 0;
  let releaseFirst!: () => void;
  const firstHeld = new Promise<void>((done) => { releaseFirst = done; });
  let firstEntered!: () => void;
  const entered = new Promise<void>((done) => { firstEntered = done; });
  const gated = (async (...args: Parameters<typeof base>) => {
    const mine = calls++;
    if (mine === 0) {
      firstEntered();
      const reply = await base(...args);
      await firstHeld;
      return reply;
    }
    h.fake.set({ served: [] });
    return base(...args);
  }) as typeof base;
  h.transports = { command: gated, mcp: gated, http: gated, builtin: gated } as unknown as ShapingTransportCalls;
  const slow = h.launch([repo]);
  // The second launch starts only once the first is in its call, so it is never the one held.
  await entered;
  const lost = await h.launch([repo]);
  assert.ok(records(lost)[0]!.warnings.some((warning) => warning.code === "release-lost"));
  assert.equal(snapshots().length, 0, "the confirmed loss removed it");
  releaseFirst();
  const late = await slow;
  assert.equal(records(late)[0]!.source, "selector-uncached", "the late reply is used for its own launch but not kept");
  assert.equal(snapshots().length, 0, "and the withdrawn release's snapshot stays removed");
});

/** A repository whose assessment is partly done and due for its retry: the next launch resumes the cached snapshot. */
async function resumableAssessment() {
  const nodes = [{ id: "global", kind: "global" }, ...Array.from({ length: 20 }, (_, at) => ({ id: `technology/n${String(at).padStart(2, "0")}` }))];
  const h = harness({ releases: { A: nodes }, perCall: 5, judge: () => true });
  const repo = repository();
  const partial = await h.launch([repo]);
  const files = () => readdirSync(h.storeDir).filter((name) => name.endsWith(".json"));
  assert.equal(files().filter((name) => name.endsWith(".retry.json")).length, 1, "the partial assessment set a retry");
  h.clock.now = records(partial)[0]!.retryAt! + 1_000;
  const key = files().find((name) => /^[0-9a-f]{64}\.json$/.test(name))!.slice(0, 64);
  return { h, repo, files, key };
}

test("a removal that lands while a resumed snapshot is being written leaves no retry file behind", async () => {
  const { h, repo, files } = await resumableAssessment();
  const write = h.store.writeSnapshot;
  let removed = false;
  // A confirmed loss in another launch asks for the removal while the write is already under way, so
  // it takes its turn in the partition's queue right behind the write.
  h.store.writeSnapshot = async (snapshot, options) => {
    const writing = write(snapshot, options);
    await h.store.remove(snapshot.key);
    removed = true;
    return writing;
  };
  const late = await h.launch([repo]);
  assert.ok(removed, "the removal ran");
  assert.ok(records(late)[0]!.warnings.some((warning) => warning.code === "outstanding"), "the reply was still partial");
  assert.deepEqual(files(), [], "neither the snapshot nor a retry file is left");
});

test("a resumed call that times out or replies without coverage after its snapshot was removed leaves no retry file", async () => {
  for (const ending of ["timed out", "no coverage"] as const) {
    const { h, repo, files, key } = await resumableAssessment();
    const base = h.transports.mcp;
    const removedDuringCall = (async (...args: Parameters<typeof base>) => {
      const reply = await base(...args);
      await h.store.remove(key);
      assert.deepEqual(files(), [], `${ending}: removed before the call ends`);
      if (ending === "timed out") return { kind: "timed_out", reason: "Timed out after 5 s." } satisfies TransportReply;
      delete ((reply as { data: Record<string, unknown> }).data).coverage;
      return reply;
    }) as typeof base;
    h.transports = { command: removedDuringCall, mcp: removedDuringCall, http: removedDuringCall, builtin: removedDuringCall } as unknown as ShapingTransportCalls;
    const run = await h.launch([repo]);
    assert.ok(records(run)[0]!.warnings.some((warning) => warning.code === (ending === "timed out" ? "reply-lost" : "not-applied")), ending);
    assert.deepEqual(files(), [], `${ending}: no retry file is written for the removed snapshot`);
  }
});

test("a partial late reply to a removed snapshot recreates neither the snapshot nor a retry file", async () => {
  const nodes = [{ id: "global", kind: "global" }, ...Array.from({ length: 20 }, (_, at) => ({ id: `technology/n${String(at).padStart(2, "0")}` }))];
  const h = harness({ releases: { A: nodes }, perCall: 5, judge: () => true });
  const repo = repository();
  const partial = await h.launch([repo]);
  const files = () => readdirSync(h.storeDir).filter((name) => name.endsWith(".json"));
  const snapshotName = () => files().find((name) => /^[0-9a-f]{64}\.json$/.test(name));
  assert.equal(files().filter((name) => name.endsWith(".retry.json")).length, 1, "the partial assessment set a retry");
  h.clock.now = records(partial)[0]!.retryAt! + 1_000;
  // The snapshot and its retry file are removed, as a confirmed loss does, while the resumed call's
  // reply is on its way.
  const base = h.transports.mcp;
  const removedMeanwhile = (async (...args: Parameters<typeof base>) => {
    const reply = await base(...args);
    await h.store.remove(snapshotName()!.slice(0, 64));
    assert.deepEqual(files(), [], "removed before the reply arrives");
    return reply;
  }) as typeof base;
  h.transports = { command: removedMeanwhile, mcp: removedMeanwhile, http: removedMeanwhile, builtin: removedMeanwhile } as unknown as ShapingTransportCalls;
  const late = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 2);
  assert.ok(h.args()[1]!.continuation, "the second call resumed the cached snapshot");
  const [record] = records(late);
  assert.equal(record!.source, "selector-uncached", "the late reply is used for its own launch but not kept");
  assert.ok(record!.warnings.some((warning) => warning.code === "outstanding"), "the reply was still partial");
  assert.deepEqual(files(), [], "neither the snapshot nor a retry file is written back");
});

test("a sign-in that changes during the call delivers neither the reply nor the previous account's cached guidance, and keeps nothing", async () => {
  const { forgetGuidanceSignInEpochs, rotateGuidanceSignInEpoch } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  forgetGuidanceSignInEpochs();
  try {
    const shaper = signedInShaper();
    const h = harness({
      releases: { "v1.0.0": [{ id: "global", kind: "global" }, { id: "technology/http-validation", task_criteria: "The task changes HTTP validation.", task_threshold: 0.7 }] },
      taskJudge: () => true,
    }, shaper);
    const connection = await SIGNED_IN_CONNECTION();
    const repo = repository();
    const launch = () => shapeTask(taskInput([repo]), {
      config: configFor(shaper), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
      guidance: { store: h.store, now: () => h.clock.now, random: () => 1, signedIn: () => true },
    });
    const snapshots = () => readdirSync(h.storeDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).sort();
    const base = h.transports.mcp;
    // The next launch's task check is in flight when another account signs in.
    const switching = (fail: boolean) => (async (...args: Parameters<typeof base>) => {
      const reply = await base(...args);
      await rotateGuidanceSignInEpoch(connection, h.store);
      return fail ? { kind: "timed_out", reason: "Timed out after 5 s." } as const : reply;
    }) as typeof base;
    for (const fail of [false, true]) {
      // The current account's guidance is cached first, so there is something it could leak.
      h.transports = { command: base, mcp: base, http: base, builtin: base } as unknown as ShapingTransportCalls;
      const warm = await launch();
      assert.deepEqual(ids(warm), ["global", "technology/http-validation"], "the current account's guidance, cached");
      const before = snapshots();
      const call = switching(fail);
      h.transports = { command: call, mcp: call, http: call, builtin: call } as unknown as ShapingTransportCalls;
      const crossed = await launch();
      const [record] = records(crossed);
      assert.deepEqual(ids(crossed), [], `${fail ? "a lost reply" : "a reply"} that crossed the change delivers nothing, cached or new`);
      assert.equal(record!.source, "none");
      assert.ok(record!.warnings.some((warning) => warning.code === "reply-lost" && warning.message.includes("sign-in to the selector changed")));
      assert.deepEqual(snapshots(), before, "and nothing is written");
    }
  } finally {
    forgetGuidanceSignInEpochs();
  }
});

test("a sign-in that changes while a warm snapshot is read never gets the previous account's cached guidance, on a cache hit or with a malformed decisions file", async () => {
  const { forgetGuidanceSignInEpochs, rotateGuidanceSignInEpoch } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  forgetGuidanceSignInEpochs();
  try {
    const shaper = signedInShaper();
    const h = harness({}, shaper);
    const connection = await SIGNED_IN_CONNECTION();
    const repo = repository();
    const launch = () => shapeTask(taskInput([repo]), {
      config: configFor(shaper), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
      guidance: { store: h.store, now: () => h.clock.now, random: () => 1, signedIn: () => true },
    });
    const store = h.store;
    const readSnapshot = store.readSnapshot.bind(store);
    // The next read of a snapshot is paused while another account signs in, then resumes.
    const pauseNextReadForASignIn = () => {
      (store as { readSnapshot: typeof readSnapshot }).readSnapshot = async (key) => {
        (store as { readSnapshot: typeof readSnapshot }).readSnapshot = readSnapshot;
        const value = await readSnapshot(key);
        await rotateGuidanceSignInEpoch(connection, store);
        return value;
      };
    };

    const warm = await launch();
    assert.ok(ids(warm).includes("business-domain/payments"), "the first account's guidance is cached");
    assert.equal(h.fake.stats.calls, 1);
    // The next account's own answers differ, so anything of the first account's would show.
    h.fake.set({ judge: () => false });

    pauseNextReadForASignIn();
    const hit = await launch();
    assert.equal(h.fake.stats.calls, 2, "not answered from the cache: the selector was asked under the current sign-in");
    assert.deepEqual(ids(hit), ["global"], "none of the first account's matches");
    const [record] = records(hit);
    assert.equal(record!.source, "selector-uncached");
    assert.ok(record!.warnings.some((warning) => warning.code === "refreshed" && warning.message.includes("sign-in to the selector changed")));

    // Warm again under the current sign-in, then a malformed decisions file and the same change.
    h.fake.set({ judge: judgeNoJava });
    await launch();
    mkdirSync(join(repo, ".agents"), { recursive: true });
    writeFileSync(join(repo, ".agents", "guidance-decisions.json"), "{ not json");
    pauseNextReadForASignIn();
    const invalid = await launch();
    assert.deepEqual(ids(invalid), [], "not even the cached globals of the previous sign-in");
    assert.ok(records(invalid)[0]!.warnings.some((warning) => warning.code === "reply-lost" && warning.message.includes("local cache was read")));
  } finally {
    forgetGuidanceSignInEpochs();
  }
});

test("a sign-in that changes while a reply is being written to the cache delivers none of it", async () => {
  const { forgetGuidanceSignInEpochs, rotateGuidanceSignInEpoch } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  forgetGuidanceSignInEpochs();
  try {
    const shaper = signedInShaper();
    const h = harness({}, shaper);
    const connection = await SIGNED_IN_CONNECTION();
    const repo = repository();
    const store = h.store;
    const writeSnapshot = store.writeSnapshot.bind(store);
    // The write is paused while another account signs in, then completes.
    (store as { writeSnapshot: typeof writeSnapshot }).writeSnapshot = async (snapshot) => {
      const written = await writeSnapshot(snapshot);
      await rotateGuidanceSignInEpoch(connection, store);
      return written;
    };
    const run = await shapeTask(taskInput([repo]), {
      config: configFor(shaper), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
      guidance: { store, now: () => h.clock.now, random: () => 1, signedIn: () => true },
    });
    assert.equal(h.fake.stats.calls, 1);
    assert.deepEqual(ids(run), [], "the previous account's reply is not delivered to this launch");
    const [record] = records(run);
    assert.equal(record!.source, "none");
    assert.ok(record!.warnings.some((warning) => warning.code === "reply-lost" && warning.message.includes("changed before its guidance could be delivered")));
  } finally {
    forgetGuidanceSignInEpochs();
  }
});

test("a snapshot whose window closes after it was read but before it is delivered delivers none of it, and says so", async () => {
  const h = harness();
  const repo = repository();
  await h.launch([repo]);
  // The deadline check as the snapshot is opened still sees it in its window; every later reading
  // of the clock is past it, as if the launch had been held up across the deadline.
  const deadline = START + 72 * HOUR;
  let armed = false;
  let reads = 0;
  const clock = () => (armed && reads++ > 0 ? deadline + 1_000 : deadline - 1_000);
  const store = h.store;
  const readSnapshot = store.readSnapshot.bind(store);
  (store as { readSnapshot: typeof readSnapshot }).readSnapshot = async (key) => {
    const value = await readSnapshot(key);
    armed = true;
    return value;
  };
  const run = await shapeTask(taskInput([repo]), {
    config: configFor(selectorShaper()), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
    guidance: { store, now: clock, random: () => 1 },
  });
  assert.equal(h.fake.stats.calls, 1, "answered from the cache, not the selector");
  assert.deepEqual(ids(run), [], "nothing past the three-day window is delivered");
  assert.ok(records(run)[0]!.warnings.some((warning) => warning.code === "expired" && warning.message.includes("before it could be delivered")));
});

test("guidance whose sign-in changes while a later stage still runs is dropped at the launch's delivery boundary", async () => {
  const { forgetGuidanceSignInEpochs, rotateGuidanceSignInEpoch } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  forgetGuidanceSignInEpochs();
  try {
    const shaper = signedInShaper();
    const h = harness({}, shaper);
    const connection = await SIGNED_IN_CONNECTION();
    const repo = repository();
    const router = ShaperSchema.parse({ id: "router", label: "Router", stage: "route", transport: { type: "command", command: "/usr/bin/true" } });
    // Another account signs in while the route stage runs, after the selector's call has settled.
    h.transports = {
      ...h.transports,
      command: (async () => {
        await rotateGuidanceSignInEpoch(connection, h.store);
        return { kind: "data", data: JSON.stringify({ skills: [] }) } as TransportReply;
      }) as ShapingTransportCalls["command"],
    };
    // The longest launch budget: on a loaded machine the default can run out before the selector is asked.
    const config = ShapingConfigSchema.parse({ caller: { user: "operator-1" }, shapers: [shaper, router], overrides: { [shaper.id]: true, router: true }, limits: { deadlineMs: 60_000 } });
    const run = await shapeTask(taskInput([repo]), {
      config, discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
      guidance: { store: h.store, now: () => h.clock.now, random: () => 1, signedIn: () => true },
    });
    assert.equal(h.fake.stats.calls, 1);
    assert.deepEqual(ids(run), [], "none of the previous account's guidance reaches the launch");
    assert.doesNotMatch(run.section, /global/);
    const [record] = records(run);
    assert.equal(record!.counts.delivered, 0);
    assert.ok(record!.warnings.some((warning) => warning.code === "reply-lost" && warning.message.includes("changed before its guidance could be delivered")));
  } finally {
    forgetGuidanceSignInEpochs();
  }
});

test("an uncached call made while a new sign-in is held, and answered after it is released, is not delivered", async () => {
  const { forgetGuidanceSignInEpochs, holdGuidanceSignInEpoch, releaseGuidanceSignInEpoch } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  forgetGuidanceSignInEpochs();
  try {
    const shaper = signedInShaper();
    const h = harness({}, shaper);
    const connection = await SIGNED_IN_CONNECTION();
    const repo = repository();
    // A new sign-in is completing: the connection has no usable epoch, so the call runs uncached,
    // under the previous account's still-usable token. The sign-in completes while the call is out.
    await holdGuidanceSignInEpoch(connection, h.store);
    const base = h.transports.mcp;
    const crossing = (async (...args: Parameters<typeof base>) => {
      const reply = await base(...args);
      releaseGuidanceSignInEpoch(connection);
      return reply;
    }) as typeof base;
    h.transports = { command: crossing, mcp: crossing, http: crossing, builtin: crossing } as unknown as ShapingTransportCalls;
    const run = await shapeTask(taskInput([repo]), {
      config: configFor(shaper), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
      guidance: { store: h.store, now: () => h.clock.now, random: () => 1, signedIn: () => true },
    });
    assert.equal(h.fake.stats.calls, 1, "the call was made, uncached");
    assert.deepEqual(ids(run), [], "its reply crossed the sign-in change, so none of it is delivered");
    assert.ok(records(run)[0]!.warnings.some((warning) => warning.code === "reply-lost" && warning.message.includes("sign-in to the selector changed")));
    assert.equal(readdirSync(h.storeDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).length, 0, "and nothing was cached");
  } finally {
    forgetGuidanceSignInEpochs();
  }
});

test("a launch that starts signed out delivers nothing from a reply that crossed a sign-in change", async () => {
  const { forgetGuidanceSignInEpochs, holdGuidanceSignInEpoch, releaseGuidanceSignInEpoch, rotateGuidanceSignInEpoch } =
    await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  // A sign-in completes after the launch prepared and before its call reads the token. Withdrawn
  // again before delivery or not, the launch never recorded whose sign-in the reply was made under.
  for (const withdrawn of [true, false]) {
    forgetGuidanceSignInEpochs();
    try {
      const shaper = signedInShaper();
      const h = harness({}, shaper);
      const connection = await SIGNED_IN_CONNECTION();
      const repo = repository();
      const base = h.transports.mcp;
      const crossing = (async (...args: Parameters<typeof base>) => {
        await holdGuidanceSignInEpoch(connection, h.store);
        releaseGuidanceSignInEpoch(connection);
        const reply = await base(...args);
        if (withdrawn) await rotateGuidanceSignInEpoch(connection, h.store);
        return reply;
      }) as typeof base;
      h.transports = { command: crossing, mcp: crossing, http: crossing, builtin: crossing } as unknown as ShapingTransportCalls;
      const run = await shapeTask(taskInput([repo]), {
        config: configFor(shaper), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
        guidance: { store: h.store, now: () => h.clock.now, random: () => 1, signedIn: () => false },
      });
      assert.equal(h.fake.stats.calls, 1);
      assert.deepEqual(ids(run), [], `withdrawn=${withdrawn}`);
      assert.ok(records(run)[0]!.warnings.some((warning) => warning.code === "reply-lost" && warning.message.includes("sign-in to the selector changed")));
      assert.equal(readdirSync(h.storeDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).length, 0, "and nothing was cached");
    } finally {
      forgetGuidanceSignInEpochs();
    }
  }
});

test("guidance whose snapshot expires while a later stage still runs is dropped at the launch's delivery boundary, and the expiry is reported", async () => {
  const h = harness();
  const repo = repository();
  const shaper = selectorShaper();
  await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 1);
  const router = ShaperSchema.parse({ id: "router", label: "Router", stage: "route", transport: { type: "command", command: "/usr/bin/true" } });
  // The selector is answered from the cache inside the window; the route stage is held past its end.
  h.clock.now = START + 72 * HOUR - 60_000;
  h.transports = {
    ...h.transports,
    command: (async () => {
      h.clock.now = START + 72 * HOUR + 1_000;
      return { kind: "data", data: JSON.stringify({ skills: [] }) } as TransportReply;
    }) as ShapingTransportCalls["command"],
  };
  const config = ShapingConfigSchema.parse({ caller: { user: "operator-1" }, shapers: [shaper, router], overrides: { [shaper.id]: true, router: true } });
  const run = await h.launch([repo], { config });
  assert.equal(h.fake.stats.calls, 1, "answered from the cache, inside its window");
  assert.deepEqual(ids(run), [], "nothing past the three-day window reaches the launch");
  assert.doesNotMatch(run.section, /global/);
  const [record] = records(run);
  assert.equal(record!.counts.delivered, 0);
  assert.ok(record!.warnings.some((warning) => warning.code === "expired" && warning.message.includes("before it could be delivered")));
});

test("one boundary decides for every repository: the one whose snapshot expired while routing ran is dropped, the other is delivered", async () => {
  const h = harness();
  const a = repository("payments-api");
  const b = repository("ledger-api");
  const shaper = selectorShaper();
  await h.launch([a]);
  h.clock.now = START + HOUR;
  await h.launch([b]);
  assert.equal(h.fake.stats.calls, 2);
  const router = ShaperSchema.parse({ id: "router", label: "Router", stage: "route", transport: { type: "command", command: "/usr/bin/true" } });
  // Both snapshots answer inside their windows; the route stage runs past the first one's end only.
  h.clock.now = START + 72 * HOUR - 30 * 60_000;
  h.transports = {
    ...h.transports,
    command: (async () => {
      h.clock.now = START + 72 * HOUR + 1_000;
      return { kind: "data", data: JSON.stringify({ skills: [] }) } as TransportReply;
    }) as ShapingTransportCalls["command"],
  };
  const config = ShapingConfigSchema.parse({ caller: { user: "operator-1" }, shapers: [shaper, router], overrides: { [shaper.id]: true, router: true } });
  const run = await h.launch([a, b], { config });
  assert.equal(h.fake.stats.calls, 2, "both answered from the cache");
  const [first, second] = records(run);
  assert.equal(first!.repository, "payments-api");
  assert.equal(first!.counts.delivered, 0, "the expired one delivers nothing");
  assert.ok(first!.warnings.some((warning) => warning.code === "expired"));
  assert.ok(second!.counts.delivered! > 0, "the one still in its window is delivered");
  assert.ok(!second!.warnings.some((warning) => warning.code === "expired"));
  assert.ok(run.entries.every((entry) => entry.repo === "ledger-api"), "only the valid repository's guidance reaches the section");
});

test("a router's skills chosen with guidance that is withdrawn before the launch are withdrawn with it", async () => {
  const { forgetGuidanceSignInEpochs, rotateGuidanceSignInEpoch } = await import("../src/server/shaping/guidance/sign-in-epoch.ts");
  forgetGuidanceSignInEpochs();
  try {
    const shaper = signedInShaper();
    const connection = await SIGNED_IN_CONNECTION();
    const router = ShaperSchema.parse({ id: "router", label: "Router", stage: "route", transport: { type: "command", command: "/usr/bin/true" } });
    const config = ShapingConfigSchema.parse({ caller: { user: "operator-1" }, shapers: [shaper, router], overrides: { [shaper.id]: true, router: true } });
    const launch = async (rotateDuringRoute: boolean) => {
      const h = harness({}, shaper);
      const repo = repository();
      h.transports = {
        ...h.transports,
        command: (async (request: ShapingRequest) => {
          assert.ok((request.context.guidance ?? []).length > 0, "the router was told the guidance IDs");
          if (rotateDuringRoute) await rotateGuidanceSignInEpoch(connection, h.store);
          return { kind: "data", data: JSON.stringify({ skills: [{ name: "lint-fix", lifecycle_point: "during", reason_id: "route/lint-fix" }] }) } as TransportReply;
        }) as ShapingTransportCalls["command"],
      };
      return shapeTask(taskInput([repo]), {
        config, discovered: [], enabled: true, guidanceMatching: true, transports: h.transports, resolveSkill: () => ({ catalog: false }),
        guidance: { store: h.store, now: () => h.clock.now, random: () => 1, signedIn: () => true },
      });
    };
    const kept = await launch(false);
    assert.deepEqual((kept.skills ?? []).map((entry) => [entry.name, entry.state]), [["lint-fix", "announced"]], "without a change the skill is announced");
    forgetGuidanceSignInEpochs();
    const withdrawn = await launch(true);
    assert.deepEqual(ids(withdrawn), [], "the guidance is withdrawn");
    assert.ok(!(withdrawn.skills ?? []).some((entry) => entry.state === "announced"), "and so is the skill chosen with it");
    assert.doesNotMatch(withdrawn.section, /lint-fix/);
    const routerCall = withdrawn.summary?.shapers.find((entry) => entry.id === "router");
    assert.match(routerCall?.reason ?? "", /chosen with guidance that was withdrawn/);
  } finally {
    forgetGuidanceSignInEpochs();
  }
});

test("guidance that goes stale while the launch's final paste check runs is withdrawn before the section is delivered", async () => {
  const { shapeLaunch } = await import("../src/server/shaping/launch.ts");
  const { HARNESSES } = await import("../src/server/harness/index.ts");
  const { mkTask } = await import("./helpers/session-fixture.ts");
  const h = harness();
  const repo = repository();
  await h.launch([repo]);
  const launch = (expireDuringCheck: boolean) => {
    h.clock.now = START + 72 * HOUR - 60_000;
    return shapeLaunch({
      task: mkTask({ id: `paste-${String(expireDuringCheck)}`, status: "dispatching", repoRoot: repo, title: "Refunds", intent: "Add a refund endpoint", agent: "claude" }),
      runtime: "terminal", delivery: HARNESSES.claude.turnOne.terminal, launch: null,
      workflowName: () => null, trace: null, workUnitId: null, turnOnes: ["do it"], stillDispatching: () => true, onShaping: () => {},
      // The paste check awaits past the engine; the snapshot's window closes while it runs.
      finalCheck: async () => { if (expireDuringCheck) h.clock.now = START + 72 * HOUR + 1_000; return null; },
    }, {
      enabled: true,
      // A copy of the run is as good as the run: its recheck travels with it to the launcher.
      shapeTask: async () => ({ ...await shapeTask(taskInput([repo]), {
        config: configFor(selectorShaper()), discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
        guidance: { store: h.store, now: () => h.clock.now, random: () => 1 },
      }) }),
    });
  };
  const kept = await launch(false);
  assert.match(kept.section, /Shared context/, "without a change the cached guidance is delivered");
  const stale = await launch(true);
  assert.equal(h.fake.stats.calls, 1, "both answered from the cache");
  assert.doesNotMatch(stale.section, /Shared context/, "none of the expired guidance reaches turn one");
  const [record] = stale.summary?.guidance ?? [];
  assert.equal(record!.counts.delivered, 0);
  assert.ok(record!.warnings.some((warning) => warning.code === "expired" && warning.message.includes("before it could be delivered")));
});

test("guidance withdrawn during the paste check frees room for a dropped entry, and the rebuilt section is checked before delivery", async () => {
  const { shapeLaunch } = await import("../src/server/shaping/launch.ts");
  const { HARNESSES } = await import("../src/server/harness/index.ts");
  const { mkTask } = await import("./helpers/session-fixture.ts");
  const h = harness({ releases: { A: [{ id: "global", kind: "global", body: `Shared context.\n${"g".repeat(3_000)}\n` }] } });
  const repo = repository();
  await h.launch([repo]);
  // A second selector, whose entry is dropped while the guidance's leaves under 1 KiB of the room.
  const notes = ShaperSchema.parse({ id: "notes", label: "Notes", stage: "select", transport: { type: "command", command: "/usr/bin/true" } });
  const transports = {
    ...h.transports,
    command: async () => ({ kind: "data", data: { guidance: [{ id: "runbook", title: "Runbook", body: `Runbook notes. ${"n".repeat(2_000)}` }] } }),
  } as ShapingTransportCalls;
  const config = ShapingConfigSchema.parse({
    caller: { user: "operator-1" }, shapers: [selectorShaper(), notes], overrides: { "shared-context": true, notes: true },
  });
  const launch = async (expire: boolean, refuseRebuilt: boolean) => {
    h.clock.now = START + 72 * HOUR - 60_000;
    const checked: string[] = [];
    const shaped = await shapeLaunch({
      task: mkTask({ id: `rebuilt-${String(expire)}-${String(refuseRebuilt)}`, status: "dispatching", repoRoot: repo, title: "Refunds", intent: "Add a refund endpoint", agent: "claude" }),
      runtime: "terminal", delivery: HARNESSES.claude.turnOne.terminal, launch: null,
      workflowName: () => null, trace: null, workUnitId: null, turnOnes: ["do it"], stillDispatching: () => true, onShaping: () => {},
      // The snapshot's window closes while the first section is being checked.
      finalCheck: async (section) => {
        checked.push(section);
        if (expire) h.clock.now = START + 72 * HOUR + 1_000;
        return refuseRebuilt && checked.length > 1 ? "it would not fit" : null;
      },
    }, {
      enabled: true,
      shapeTask: () => shapeTask({ ...taskInput([repo]), maxSectionBytes: 3_900 }, {
        config, discovered: [], enabled: true, guidanceMatching: true, transports,
        guidance: { store: h.store, now: () => h.clock.now, random: () => 1 },
      }),
    });
    return { checked, shaped };
  };

  const kept = await launch(false, false);
  assert.deepEqual(kept.checked, [kept.shaped.section], "with nothing withdrawn, the one checked section is delivered");
  assert.match(kept.shaped.section, /Shared context/);
  assert.doesNotMatch(kept.shaped.section, /Runbook notes/, "the second selector's entry did not fit");

  const rebuilt = await launch(true, false);
  assert.equal(rebuilt.checked.length, 2, "the rebuilt section is checked too");
  assert.doesNotMatch(rebuilt.checked[0]!, /Runbook notes/);
  assert.equal(rebuilt.shaped.section, rebuilt.checked[1], "what is delivered is exactly what was last checked");
  assert.doesNotMatch(rebuilt.shaped.section, /Shared context/, "none of the expired guidance");
  assert.match(rebuilt.shaped.section, /Runbook notes/, "the freed room went to the dropped entry");

  const refused = await launch(true, true);
  assert.equal(refused.shaped.section, "", "a rebuilt section that does not pass is not delivered");
  assert.equal(refused.shaped.summary?.limit?.reason, "it would not fit");
  assert.equal(refused.shaped.summary?.entries, 0);
});

test("guidance going stale during a rebuilt section's check is withdrawn too, and every rebuild is checked before delivery", async () => {
  const { shapeLaunch } = await import("../src/server/shaping/launch.ts");
  const { HARNESSES } = await import("../src/server/harness/index.ts");
  const { mkTask } = await import("./helpers/session-fixture.ts");
  const h = harness();
  const payments = repository();
  const billing = repository("billing-api");
  // Assessed an hour apart, so each repository's snapshot window closes on its own.
  await h.launch([payments]);
  h.clock.now = START + HOUR;
  await h.launch([billing]);
  // Entries that never go stale, so every rebuild still has a section to check.
  const notes = ShaperSchema.parse({ id: "notes", label: "Notes", stage: "select", transport: { type: "command", command: "/usr/bin/true" } });
  const transports = {
    ...h.transports,
    command: async () => ({ kind: "data", data: { guidance: [{ id: "runbook", title: "Runbook", body: "Runbook notes." }] } }),
  } as ShapingTransportCalls;
  const config = ShapingConfigSchema.parse({
    caller: { user: "operator-1" }, shapers: [selectorShaper(), notes], overrides: { "shared-context": true, notes: true },
  });
  h.clock.now = START + 72 * HOUR - 60_000;
  const checked: string[] = [];
  const shaped = await shapeLaunch({
    task: mkTask({ id: "successive", status: "dispatching", repoRoot: payments, title: "Refunds", intent: "Add a refund endpoint", agent: "claude" }),
    runtime: "terminal", delivery: HARNESSES.claude.turnOne.terminal, launch: null,
    workflowName: () => null, trace: null, workUnitId: null, turnOnes: ["do it"], stillDispatching: () => true, onShaping: () => {},
    // One repository's window closes during the first check, the other's during the second.
    finalCheck: async (section) => {
      checked.push(section);
      if (checked.length === 1) h.clock.now = START + 72 * HOUR + 1_000;
      if (checked.length === 2) h.clock.now = START + 73 * HOUR + 1_000;
      return null;
    },
  }, {
    enabled: true,
    shapeTask: () => shapeTask(taskInput([payments, billing]), {
      config, discovered: [], enabled: true, guidanceMatching: true, transports,
      guidance: { store: h.store, now: () => h.clock.now, random: () => 1 },
    }),
  });

  assert.equal(h.fake.stats.calls, 2, "the launch over both repositories answered from the cache");
  const guidanceHeadings = (section: string) => section.split("\n").filter((line) => line.startsWith("### Shared context:"));
  assert.equal(checked.length, 3, "the first section and both rebuilds were checked");
  assert.ok(guidanceHeadings(checked[0]!).length > 0);
  assert.ok(guidanceHeadings(checked[0]!).every((line) => line.endsWith("(payments-api, billing-api)")), "both repositories' guidance at first");
  assert.ok(guidanceHeadings(checked[1]!).length > 0);
  assert.ok(guidanceHeadings(checked[1]!).every((line) => line.endsWith("(billing-api)")), "then only the one still in its window");
  assert.equal(shaped.section, checked[2], "what is delivered is exactly what was last checked");
  assert.deepEqual(guidanceHeadings(shaped.section), [], "neither repository's expired guidance is delivered");
  assert.match(shaped.section, /Runbook notes/);
  assert.deepEqual(shaped.summary?.guidance?.map((delivery) => delivery.counts.delivered), [0, 0]);
});

test("a launch the engine ends itself, cancelled or out of budget during preparation, sets no retry time: the next launch asks at once", async () => {
  const nodes = [{ id: "global", kind: "global" }, ...Array.from({ length: 20 }, (_, at) => ({ id: `technology/n${String(at).padStart(2, "0")}` }))];
  for (const ending of ["cancelled", "budget"] as const) {
    const h = harness({ releases: { A: nodes }, perCall: 5, judge: () => false });
    const repo = repository();
    const partial = await h.launch([repo]);
    const retryFiles = () => readdirSync(h.storeDir).filter((name) => name.endsWith(".retry.json"));
    const retryOf = () => JSON.parse(readFileSync(join(h.storeDir, retryFiles()[0]!), "utf8")) as { attempts: number; at: number };
    const before = retryOf();
    assert.equal(before.attempts, 1, `${ending}: the partial assessment set one retry`);
    assert.ok(records(partial)[0]!.retryAt! > h.clock.now);
    // Past the retry time, a launch is ended by the engine while it is still preparing.
    h.clock.now = before.at + 1_000;
    const cancel = new AbortController();
    const stalling = async (...args: Parameters<NonNullable<GuidanceDispatchDeps["collect"]>>) => {
      if (ending === "cancelled") cancel.abort();
      else await new Promise((done) => setTimeout(done, 400));
      const { collectGuidanceEvidence } = await import("../src/server/shaping/guidance-evidence/collector.ts");
      return collectGuidanceEvidence(...args);
    };
    const config = configFor(selectorShaper(), "operator-1", ending === "budget" ? { limits: { deadlineMs: 200 } } : {});
    const ended = await shapeTask({ ...taskInput([repo]), ...(ending === "cancelled" ? { signal: cancel.signal } : {}) }, {
      config, discovered: [], enabled: true, guidanceMatching: true, transports: h.transports,
      guidance: { store: h.store, now: () => h.clock.now, random: () => 1, collect: stalling },
    });
    assert.equal(h.fake.stats.calls, 1, `${ending}: the selector was not asked`);
    assert.deepEqual(retryOf(), before, `${ending}: the retry state is exactly as it was`);
    assert.ok(!(records(ended)[0]?.warnings ?? []).some((warning) => warning.code === "reply-lost"), `${ending}: not recorded as a selector failure`);
    // The next launch is past the retry time, so it asks at once.
    const next = await h.launch([repo]);
    assert.equal(h.fake.stats.calls, 2, `${ending}: the next launch asks the selector at once`);
    assert.equal(records(next)[0]!.calls, 1);
  }
});

test("over the real MCP transport, each launch on a warm snapshot gets its own task check: a failing task leaves the conditional rule out, a passing one brings it back, and no verdict is kept", async () => {
  const { startGuidanceHttp } = await import("./fixtures/fake-guidance-mcp.mjs");
  const { SHAPING_TRANSPORT_CALLS } = await import("../src/server/shaping/transports/index.ts");
  const clock = { now: Date.now() };
  const selector = createFakeSelector({
    now: () => clock.now,
    releases: { "v1.0.0": [
      { id: "global", kind: "global", body: "Global rules.\n" },
      { id: "technology/service/rest/go", body: "Go REST rules.\n" },
      { id: "technology/http-validation", body: "Validate HTTP input.\n", task_criteria: "The task changes HTTP validation.", task_threshold: 0.7 },
    ] },
    judge: () => true,
    taskJudge: (_node: unknown, args: { task: string }) => args.task.includes("validation"),
  });
  const server = await startGuidanceHttp({ mode: "selector", selector });
  try {
    const shaper = ShaperSchema.parse({
      id: "shared-context", label: "Shared context", stage: "select", guidanceMatching: SETTING,
      transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: server.url, headers: { "x-caller-id": "{caller.user}" } } },
    });
    const storeDir = join(realpathSync(tempDir("guidance-fresh-task-integration-")), "cache", "guidance");
    const store = guidanceCacheStore(storeDir);
    const repo = repository();
    const launch = (task: string) => shapeTask(taskInput([repo], task, []), {
      config: configFor(shaper), discovered: [], enabled: true, guidanceMatching: true, transports: SHAPING_TRANSPORT_CALLS,
      guidance: { store, now: () => clock.now, random: () => 1 },
    });
    const sent = () => server.calls.filter((call) => call.name === "get_guidance").map((call) => call.arguments as Record<string, unknown>);

    const first = await launch("Tighten the HTTP validation of refund requests");
    assert.deepEqual(ids(first), ["global", "technology/service/rest/go", "technology/http-validation"], "cold: the passing task gets the conditional rule");
    assert.equal(sent()[0]!.continuation, undefined, "the first call is cold");

    const second = await launch("Rename a variable in the refund handler");
    assert.deepEqual(ids(second), ["global", "technology/service/rest/go"], "warm: the failing task leaves the conditional rule out");
    assert.ok(sent()[1]!.continuation, "the second call resumes the cached snapshot");

    const third = await launch("Add validation for the refund amount");
    assert.deepEqual(ids(third), ["global", "technology/service/rest/go", "technology/http-validation"], "warm: a passing task brings it back");
    assert.ok(sent()[2]!.continuation, "the third call resumes the same snapshot");

    assert.equal(sent().length, 3, "one call per launch: each needs its own task check");
    assert.equal(selector.stats.task, 3, "the task check ran on every launch");
    assert.equal(selector.stats.repository, 2, "the repository questions were asked once, on the cold launch");
    const files = readdirSync(storeDir);
    assert.equal(files.filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).length, 1, "one snapshot for the repository");
    for (const name of files) {
      assert.doesNotMatch(readFileSync(join(storeDir, name), "utf8"), /Tighten|Rename a variable|refund amount|"selected"|"task_outstanding"/, `${name} holds no task text or verdict`);
    }
  } finally {
    await server.close();
  }
});

test("the snapshot's deadline is exclusive as the call delivers: a millisecond before it the guidance goes out, at it none does", async () => {
  const { createGuidanceCall } = await import("../src/server/shaping/guidance/dispatch.ts");
  const { guidanceEvidencePolicy } = await import("../src/shared/guidance-matching.ts");
  const shaper = selectorShaper() as Parameters<typeof createGuidanceCall>[0]["shaper"];
  const deadline = START + 72 * HOUR;
  // The call is driven on its own: through a launch, the launch's own delivery boundary would
  // withhold at the deadline too, and hide a wrong comparison here.
  for (const [atDelivery, delivered] of [[deadline - 1, true], [deadline, false]] as const) {
    const h = harness();
    const repo = repository();
    let request: ShapingRequest | null = null;
    const send = h.transports.mcp;
    h.transports = { ...h.transports, mcp: (async (sent, entry, ctx) => { request = sent; return send(sent, entry, ctx); }) as ShapingTransportCalls["mcp"] };
    const cold = await h.launch([repo]);
    // Opened a millisecond inside the window; every later reading of the clock is `atDelivery`.
    let armed = false;
    let reads = 0;
    const readSnapshot = h.store.readSnapshot.bind(h.store);
    (h.store as { readSnapshot: typeof readSnapshot }).readSnapshot = async (key) => {
      const value = await readSnapshot(key);
      armed = true;
      return value;
    };
    const call = createGuidanceCall({
      integration: { shaperId: shaper.id, setting: SETTING, policy: guidanceEvidencePolicy(SETTING) }, shaper, request: request!,
      repo: { name: basename(repo), label: basename(repo), path: repo }, signal: new AbortController().signal,
      deps: { store: h.store, now: () => (armed && reads++ > 0 ? atDelivery : deadline - 1), random: () => 1 },
    });
    const prepared = await call.prepare();
    call.release();
    assert.ok(prepared.kind === "skip", "answered from the cache, so no call is needed");
    assert.deepEqual(prepared.outcome.entries.map((entry) => entry.id), delivered ? ids(cold) : []);
    assert.equal(prepared.outcome.record.warnings.some((warning) => warning.code === "expired" && warning.message.includes("before it could be delivered")), !delivered);
  }
});

test("the snapshot's deadline is exclusive at the launch's delivery boundary too", async () => {
  const deadline = START + 72 * HOUR;
  for (const [atBoundary, delivered] of [[deadline - 1, true], [deadline, false]] as const) {
    const h = harness();
    const repo = repository();
    const shaper = selectorShaper();
    const cold = await h.launch([repo]);
    const router = ShaperSchema.parse({ id: "router", label: "Router", stage: "route", transport: { type: "command", command: "/usr/bin/true" } });
    // The call's own check passes inside the window; the route stage then moves the clock.
    h.clock.now = deadline - 60_000;
    h.transports = {
      ...h.transports,
      command: (async () => {
        h.clock.now = atBoundary;
        return { kind: "data", data: JSON.stringify({ skills: [] }) } as TransportReply;
      }) as ShapingTransportCalls["command"],
    };
    const config = ShapingConfigSchema.parse({ caller: { user: "operator-1" }, shapers: [shaper, router], overrides: { [shaper.id]: true, router: true } });
    const run = await h.launch([repo], { config });
    assert.equal(h.fake.stats.calls, 1, "answered from the cache");
    assert.deepEqual(ids(run), delivered ? ids(cold) : []);
    assert.equal(records(run)[0]!.warnings.some((warning) => warning.code === "expired"), !delivered);
  }
});

test("a launch cancelled while the selector is being asked delivers the cached answers, counts the call, keeps the retry state and lets the next launch ask at once", async () => {
  const nodes = [{ id: "global", kind: "global" }, ...Array.from({ length: 20 }, (_, at) => ({ id: `technology/n${String(at).padStart(2, "0")}` }))];
  const h = harness({ releases: { A: nodes }, perCall: 5, judge: () => true });
  const repo = repository();
  const partial = await h.launch([repo]);
  assert.ok(ids(partial).length > 1 && ids(partial).length < nodes.length, "global guidance and some completed results, not all");
  const files = (suffix: RegExp) => readdirSync(h.storeDir).filter((name) => suffix.test(name)).map((name) => readFileSync(join(h.storeDir, name), "utf8"));
  const retry = () => files(/\.retry\.json$/);
  const snapshot = () => files(/^[0-9a-f]{64}\.json$/);
  const before = { retry: retry(), snapshot: snapshot() };
  assert.equal(before.retry.length, 1, "the partial assessment set a retry");

  // Past the retry time the selector is asked again, and the launch is cancelled while it holds the call.
  h.clock.now = (JSON.parse(before.retry[0]!) as { at: number }).at + 1_000;
  const cancel = new AbortController();
  let asked = 0;
  const held = (async () => {
    asked++;
    cancel.abort();
    return new Promise<TransportReply>(() => {});
  }) as ShapingTransportCalls["mcp"];
  const run = await shapeTask({ ...taskInput([repo]), signal: cancel.signal }, {
    config: configFor(selectorShaper()), discovered: [], enabled: true, guidanceMatching: true,
    transports: { command: held, mcp: held, http: held, builtin: held } as unknown as ShapingTransportCalls,
    guidance: { store: h.store, now: () => h.clock.now, random: () => 1 },
  });
  assert.equal(asked, 1, "the selector was asked");
  assert.deepEqual(ids(run), ids(partial), "what the cache already answers is delivered");
  const [record] = records(run);
  assert.equal(record!.calls, 1);
  assert.equal(record!.source, "cache");
  assert.ok(record!.warnings.some((warning) => warning.code === "deadline" && warning.message.includes("before the selector answered")));
  assert.ok(!record!.warnings.some((warning) => warning.code === "reply-lost"), "not recorded as a selector failure");
  assert.deepEqual(retry(), before.retry, "no retry time is set for it");
  assert.deepEqual(snapshot(), before.snapshot, "and nothing is written");

  const next = await h.launch([repo]);
  assert.equal(h.fake.stats.calls, 2, "the next launch asks at once");
  assert.equal(records(next)[0]!.calls, 1);
});

// A confirmed loss reaches dispatch two ways: a data reply carrying `error`, read by the engine, and
// an MCP tool error, read by the transport. Each case leads with whitespace, so a path that stopped
// using the shared reading of the error name would keep the lost snapshot.
test("a confirmed loss in a structured error reply, led by whitespace, discards the snapshot and says why", async () => {
  const h = harness();
  const repo = repository();
  await h.launch([repo]);
  saveDecisions(repo, { "technology/frontend/java-applet": true });
  h.failNext = { kind: "data", data: JSON.stringify({ error: "  unknown_version: release v1.0.0 is not served" }) };
  const lost = await h.launch([repo]);
  assert.ok(records(lost)[0]!.warnings.some((warning) => warning.code === "release-lost" && warning.message.includes("(unknown_version)")));
  assert.equal(lost.summary?.shapers[0]?.outcome, "failed");
  assert.deepEqual(ids(lost), []);
  assert.equal(readdirSync(h.storeDir).filter((name) => name.endsWith(".json")).length, 0, "the snapshot is removed");
});

test("a confirmed loss in an MCP tool error, led by whitespace, discards the snapshot and says why", async () => {
  const { startGuidanceHttp } = await import("./fixtures/fake-guidance-mcp.mjs");
  const { SHAPING_TRANSPORT_CALLS } = await import("../src/server/shaping/transports/index.ts");
  const clock = { now: Date.now() };
  const selector = createFakeSelector({ judge: judgeNoJava, now: () => clock.now, releases: UNCONDITIONAL });
  const answer = selector.handle.bind(selector);
  let lost = false;
  selector.handle = (args) => {
    if (lost) throw new Error("  invalid_cursor: the continuation cannot be resumed");
    return answer(args);
  };
  const server = await startGuidanceHttp({ mode: "selector", selector });
  try {
    const shaper = ShaperSchema.parse({
      id: "shared-context", label: "Shared context", stage: "select", guidanceMatching: SETTING,
      transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: server.url, headers: { "x-caller-id": "{caller.user}" } } },
    });
    const storeDir = join(realpathSync(tempDir("guidance-tool-error-")), "cache", "guidance");
    const store = guidanceCacheStore(storeDir);
    const repo = repository();
    const launch = () => shapeTask(taskInput([repo]), {
      config: configFor(shaper), discovered: [], enabled: true, guidanceMatching: true, transports: SHAPING_TRANSPORT_CALLS,
      guidance: { store, now: () => clock.now, random: () => 1 },
    });
    await launch();
    assert.equal(readdirSync(storeDir).filter((name) => name.endsWith(".json")).length, 1, "a snapshot is cached");
    saveDecisions(repo, { "technology/frontend/java-applet": true });
    lost = true;
    const run = await launch();
    assert.ok(records(run)[0]!.warnings.some((warning) => warning.code === "release-lost" && warning.message.includes("(invalid_cursor)")));
    assert.equal(run.summary?.shapers[0]?.outcome, "failed");
    assert.deepEqual(ids(run), []);
    assert.equal(readdirSync(storeDir).filter((name) => name.endsWith(".json")).length, 0, "the snapshot is removed");
  } finally {
    await server.close();
  }
});
