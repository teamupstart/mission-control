// A task with several repositories: every selector and router is asked about each repository on
// its own, and turn one carries only what every repository that could be compared chose - the
// intersection, never the union. Transports are injected stand-ins, so nothing here starts a
// process or opens a socket.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ShaperSchema,
  ShapingConfigSchema,
  shapingOverlapLeftOut,
  shapingOverlapWords,
  shapingSummaryLine,
  TaskShapingSchema,
  type Shaper,
  type ShapingConfig,
  type ShapingRequest,
  type TaskShaping,
} from "../src/shared/shaping.ts";
import { shapeTask, type ShapeTaskInput } from "../src/server/shaping/engine.ts";
import { launchFellBack } from "../src/server/shaping/launch.ts";
import { planOverlap, type OverlapCall, type OverlapRepository } from "../src/server/shaping/overlap.ts";
import type { RoutedSkillResolver } from "../src/server/shaping/skills.ts";
import type { ShapingTransportCalls, TransportContext, TransportReply } from "../src/server/shaping/transports/index.ts";

type Handler = (request: ShapingRequest, shaper: Shaper, ctx: TransportContext) => Promise<TransportReply> | TransportReply;

const REPOS = [
  { name: "billing-api", role: "primary", branch: "task/retry", baseSha: "abc123", path: "/work/billing-api" },
  { name: "ledger", role: "additional", branch: "task/retry", baseSha: "def456", path: "/work/ledger" },
  { name: "docs", role: "additional", branch: "task/retry", baseSha: "789abc", path: "/work/docs" },
] as const;

const input = (repositories = 2, extra: Partial<ShapeTaskInput> = {}): ShapeTaskInput => ({
  task: "Rename the shared field",
  context: {
    taskId: "t_123", title: "Rename the shared field", kind: "ship", harness: "claude", runtime: "sdk",
    afterWork: null, labels: [], priority: null,
    repositories: REPOS.slice(0, repositories).map((repo) => ({ ...repo })),
  },
  ...extra,
});
const shaper = (id: string, stage: "gather" | "select" | "route", extra: Record<string, unknown> = {}) => ShaperSchema.parse({
  id, label: id.toUpperCase(), stage, transport: { type: "command", command: "/usr/bin/true" }, ...extra,
});
function configWith(shapers: Shaper[]): ShapingConfig {
  return ShapingConfigSchema.parse({ shapers, overrides: Object.fromEntries(shapers.map((entry) => [entry.id, true])) });
}
function transports(handler: Handler): ShapingTransportCalls {
  const call = async (request: ShapingRequest, entry: Shaper, ctx: TransportContext) => handler(request, entry, ctx);
  return { command: call, mcp: call, http: call, builtin: call };
}
const data = (value: unknown): TransportReply => ({ kind: "data", data: JSON.stringify(value) });
const noCatalog: RoutedSkillResolver = () => ({ catalog: false });
const run = (config: ShapingConfig, handler: Handler, taskInput = input()) =>
  shapeTask(taskInput, { config, discovered: [], transports: transports(handler), enabled: true, resolveSkill: noCatalog });
const skill = (name: string) => ({ name, lifecycle_point: "during", reason_id: `route/${name}` });
const select = (entries: Array<{ id: string; body?: string; title?: string }>) =>
  data({ guidance: entries.map((entry) => ({ id: entry.id, body: entry.body ?? `${entry.id} text`, ...(entry.title ? { title: entry.title } : {}) })) });

// ---------------------------------------------------------------------------------------------
// What each repository chose, and what turn one keeps

test("two repositories: only the entry both chose is delivered, once, and the record says what it left out", async () => {
  // The CI policy is chosen for every repository; each language's style only for its own.
  const result = await run(configWith([shaper("guidance", "select")]), (request) => select([
    { id: "ci-policy", title: "CI policy", body: "Run CI before you merge." },
    request.repo.name === "billing-api"
      ? { id: "go-style", title: "Go style", body: "Use gofmt." }
      : { id: "python-style", title: "Python style", body: "Use ruff." },
  ]));
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.repo]), [["ci-policy", "billing-api, ledger"]]);
  assert.match(result.section, /### GUIDANCE: CI policy \(billing-api, ledger\)\nRun CI before you merge\.$/);
  assert.doesNotMatch(result.section, /Go style|Python style|gofmt|ruff/);
  assert.equal(result.summary?.entries, 1);
  assert.equal(result.summary?.shapers[0]?.entries, 1);
  assert.deepEqual(result.summary?.overlap, {
    repositories: ["billing-api", "ledger"],
    kept: 1,
    leftOut: 2,
    left: [
      { shaper: "guidance", id: "go-style", title: "Go style", selectedFor: ["billing-api"] },
      { shaper: "guidance", id: "python-style", title: "Python style", selectedFor: ["ledger"] },
    ],
    scopes: [{ repositories: ["billing-api", "ledger"], kept: 1, leftOut: 2 }],
    uncounted: [],
  });
  assert.equal(shapingOverlapWords(result.summary!), "Kept 1 entry that matches both repositories, left out 2.");
  assert.deepEqual(shapingOverlapLeftOut(result.summary!.overlap), ["Go style (only billing-api)", "Python style (only ledger)"]);
  assert.equal(shapingSummaryLine(result.summary!), "ok: 1 entry from 1 shaper, left out 2 not shared by every repository");
  assert.equal(result.summary?.state, "ok", "leaving entries out is not degradation");
  TaskShapingSchema.parse(result.summary);
});

test("two repositories with nothing in common keep nothing, and say so without calling it a failure", async () => {
  const result = await run(configWith([shaper("guidance", "select")]), (request) => select([{ id: `only-${request.repo.name}` }]));
  assert.deepEqual(result.entries, []);
  assert.equal(result.section, "");
  assert.equal(result.summary?.state, "ok");
  assert.equal(shapingOverlapWords(result.summary!), "Kept 0 entries that match both repositories, left out 2.");
});

test("an entry is kept by its shaper and id: the same id from another shaper is a different entry", async () => {
  const result = await run(configWith([shaper("a", "select"), shaper("b", "select")]), (request, entry) =>
    // Both shapers return "style" for billing-api; only shaper a returns it for ledger.
    select(request.repo.name === "ledger" && entry.id === "b" ? [] : [{ id: "style", body: `${entry.id} style` }]));
  assert.deepEqual(result.entries.map((entry) => [entry.shaperId, entry.id]), [["a", "style"]]);
  assert.deepEqual(result.summary?.overlap?.left.map((entry) => [entry.shaper, entry.id]), [["b", "style"]]);
});

test("the same id with different words is kept for each repository, in its own words", async () => {
  const result = await run(configWith([shaper("guidance", "select")]), (request) => select([
    { id: "build", body: `Build ${request.repo.name} with its own script.` },
    { id: "ci", body: "Run CI." },
  ]));
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.repo, entry.body]), [
    ["build", "billing-api", "Build billing-api with its own script."],
    ["ci", "billing-api, ledger", "Run CI."],
    ["build", "ledger", "Build ledger with its own script."],
  ]);
  assert.equal(result.summary?.overlap?.kept, 2);
  assert.equal(result.summary?.overlap?.leftOut, 0);
});

test("three repositories: an entry two of them chose is left out, and the words say all three", async () => {
  const result = await run(configWith([shaper("guidance", "select")]), (request) => select([
    { id: "everywhere", body: "In all three." },
    ...(request.repo.name === "docs" ? [] : [{ id: "two-of-three", title: "Two of three", body: "Not docs." }]),
  ]), input(3));
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.repo]), [["everywhere", "billing-api, ledger, docs"]]);
  assert.deepEqual(result.summary?.overlap?.left, [
    { shaper: "guidance", id: "two-of-three", title: "Two of three", selectedFor: ["billing-api", "ledger"] },
  ]);
  assert.equal(shapingOverlapWords(result.summary!), "Kept 1 entry that matches all 3 repositories, left out 1.");
});

test("each selector is asked about each repository on its own, with that repository's facts and summary, never a mixture", async () => {
  const seen: ShapingRequest[] = [];
  await run(configWith([shaper("g", "gather"), shaper("s", "select")]), (request) => {
    seen.push(request);
    if (request.stage === "gather") {
      return data({ repo: { facts: { language: request.repo.name === "billing-api" ? "go" : "python" }, summary: `${request.repo.name} summary` } });
    }
    return select([{ id: "ci" }]);
  });
  assert.deepEqual(seen.filter((request) => request.stage === "select").map((request) => [request.repo.name, request.repo.facts, request.repo.summary]), [
    ["billing-api", { language: "go" }, "billing-api summary"],
    ["ledger", { language: "python" }, "ledger summary"],
  ]);
});

test("a repository's own gathered files are its own text: kept, labelled by repository, never intersected", async () => {
  const result = await run(configWith([shaper("files", "gather"), shaper("guidance", "select")]), (request) =>
    request.stage === "gather"
      ? data({ guidance: [{ id: "AGENTS.md", body: `# ${request.repo.name}` }, ...(request.repo.name === "ledger" ? [{ id: "docs/ledger.md", body: "ledger only" }] : [])] })
      : select([{ id: "ci" }]));
  assert.deepEqual(result.entries.map((entry) => [entry.stage, entry.id, entry.repo]), [
    ["gather", "AGENTS.md", "billing-api"], ["gather", "AGENTS.md", "ledger"], ["gather", "docs/ledger.md", "ledger"],
    ["select", "ci", "billing-api, ledger"],
  ]);
  assert.deepEqual(result.summary?.overlap?.left, [], "gathered files are not compared");
});

test("the budget is spent on what is delivered: a left-out entry takes none of it", async () => {
  const big = "x".repeat(15_000);
  const config = ShapingConfigSchema.parse({
    shapers: [shaper("guidance", "select", { maxBytes: 16_384 })], overrides: { guidance: true }, limits: { totalBytes: 8_192 },
  });
  const result = await run(config, (request) => select([
    ...(request.repo.name === "billing-api" ? [{ id: "only-here", body: big }] : []),
    { id: "ci", body: "Run CI." },
  ]));
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.truncated]), [["ci", false]]);
  assert.equal(result.summary?.truncated, false);
});

test("kept counts what reached turn one: an agreed entry the budget drops, or whose words another shaper already said, is not counted", async () => {
  const config = ShapingConfigSchema.parse({
    shapers: [shaper("a", "select"), shaper("b", "select"), shaper("c", "select")],
    overrides: { a: true, b: true, c: true }, limits: { totalBytes: 1024 },
  });
  const result = await run(config, (_request, entry) => select(
    entry.id === "a" ? [{ id: "same", body: "shared body" }]
      // Chosen by both repositories, but its words are a's, so it is injected once, as a's.
      : entry.id === "b" ? [{ id: "dup", body: "shared body" }]
        // Chosen by both repositories, but there is not room for it.
        : [{ id: "big", body: "x".repeat(2000) }]));
  assert.deepEqual(result.entries.map((entry) => [entry.shaperId, entry.id]), [["a", "same"]]);
  assert.equal(result.summary?.entries, 1);
  assert.equal(result.summary?.overlap?.kept, 1, "the card header and the sentence agree");
  assert.equal(result.summary?.overlap?.leftOut, 0);
  assert.equal(shapingOverlapWords(result.summary!), "Kept 1 entry that matches both repositories, left out 0.");
});

test("shared guidance still reaches a repository whose copy no other entry supplied, and its router is told", async () => {
  const words = "Run CI before you merge.";
  const requests: ShapingRequest[] = [];
  // billing-api's own CI.md already says exactly what the guidance says, so it has that copy.
  const result = await run(configWith([shaper("files", "gather"), shaper("guidance", "select"), router("r")]), (request) => {
    requests.push(request);
    if (request.stage === "gather") return data({ guidance: request.repo.name === "billing-api" ? [{ id: "CI.md", body: words }] : [] });
    if (request.stage === "route") return data({ skills: [] });
    return select([{ id: "ci", title: "CI policy", body: words }]);
  });
  assert.deepEqual(result.entries.map((entry) => [entry.stage, entry.id, entry.repo]), [
    ["gather", "CI.md", "billing-api"],
    ["select", "ci", "ledger"],
  ], "the shared entry was not taken from ledger because billing-api already had the words");
  assert.match(result.section, /### FILES: CI\.md \(billing-api\)\nRun CI before you merge\.\n\n### GUIDANCE: CI policy \(ledger\)\nRun CI before you merge\.$/);
  const routes = requests.filter((request) => request.stage === "route");
  assert.deepEqual(routes.map((request) => [request.context.target, request.context.guidance]), [
    ["repo-01", []],
    ["repo-02", [{ shaper: "guidance", id: "ci" }]],
  ], "ledger's router is told the entry it received; billing-api's copy is its own file");
  assert.equal(result.summary?.overlap?.kept, 1);
});

test("an earlier selector scoped to one repository does not take shared guidance from the others", async () => {
  const words = "Run CI before you merge.";
  const result = await run(configWith([shaper("early", "select", { repositories: ["billing-api"] }), shaper("guidance", "select")]),
    (_request, entry) => select([{ id: entry.id === "early" ? "ci-early" : "ci", body: words }]), input(3));
  assert.deepEqual(result.entries.map((entry) => [entry.shaperId, entry.id, entry.repo]), [
    ["early", "ci-early", "billing-api"],
    ["guidance", "ci", "ledger, docs"],
  ]);
});

test("an agreed entry whose words every repository already has is not delivered again", async () => {
  const words = "Run CI before you merge.";
  const result = await run(configWith([shaper("files", "gather"), shaper("guidance", "select")]), (request) =>
    request.stage === "gather" ? data({ guidance: [{ id: "CI.md", body: words }] }) : select([{ id: "ci", body: words }]));
  assert.deepEqual(result.entries.map((entry) => [entry.stage, entry.id, entry.repo]), [["gather", "CI.md", "billing-api"], ["gather", "CI.md", "ledger"]]);
  assert.equal(result.summary?.overlap?.kept, 0, "nothing was delivered for it");
});

test("an entry delivered in each repository's own words counts once", async () => {
  const result = await run(configWith([shaper("guidance", "select")]), (request) => select([{ id: "build", body: `Build ${request.repo.name}.` }]));
  assert.equal(result.entries.length, 2);
  assert.equal(result.summary?.overlap?.kept, 1);
});

test("a launch whose section never reached turn one claims no entry or skill was kept, and still says what was left out", async () => {
  const result = await run(configWith([shaper("guidance", "select"), router("r")]), (request) => request.stage === "route"
    ? data({ skills: [skill("lint-fix"), ...(request.repo.name === "ledger" ? [skill("ruff")] : [])] })
    : select([{ id: "ci" }, ...(request.repo.name === "ledger" ? [{ id: "only-ledger" }] : [])]));
  assert.equal(result.summary?.overlap?.kept, 1);
  assert.equal(result.summary?.overlap?.skills?.kept, 1);
  const fellBack = launchFellBack({ summary: result.summary, section: result.section });
  assert.equal(fellBack.section, "");
  assert.equal(fellBack.summary?.entries, 0);
  assert.equal(fellBack.summary?.overlap?.kept, 0, "nothing was delivered");
  assert.equal(fellBack.summary?.overlap?.skills?.kept, 0);
  assert.equal(fellBack.summary?.overlap?.leftOut, 1, "what the comparison left out is still what it left out");
  assert.deepEqual(fellBack.summary?.overlap?.skills?.left, [{ name: "ruff", routedFor: ["ledger"] }]);
});

// ---------------------------------------------------------------------------------------------
// A repository that cannot be compared

test("a failing repository is not read as choosing nothing: the others are compared, the run is degraded and names it", async () => {
  const result = await run(configWith([shaper("guidance", "select")]), (request) => request.repo.name === "docs"
    ? { kind: "timed_out", reason: "The guidance service did not answer in time." }
    : select([{ id: "ci" }, ...(request.repo.name === "billing-api" ? [{ id: "go-style" }] : [])]), input(3));
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.repo]), [["ci", "billing-api, ledger"]], "billing-api and ledger agree on ci only");
  assert.equal(result.summary?.state, "degraded");
  assert.deepEqual(result.summary?.shapers.map((row) => [row.outcome, row.reason]), [["timed_out", "docs: The guidance service did not answer in time."]]);
  assert.deepEqual(result.summary?.overlap?.uncounted, [{ shaper: "guidance", repository: "docs", because: "timed out" }]);
  assert.equal(shapingOverlapWords(result.summary!),
    "Kept 1 entry that matches billing-api and ledger, left out 1. Not compared: docs (GUIDANCE timed out).");
});

test("with only one repository answering, its whole selection is kept and the run says so", async () => {
  const result = await run(configWith([shaper("guidance", "select")]), (request) => request.repo.name === "ledger"
    ? { kind: "failed", reason: "exit 1" }
    : select([{ id: "ci" }, { id: "go-style" }]));
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.repo]), [["ci", "billing-api"], ["go-style", "billing-api"]]);
  assert.equal(result.summary?.state, "degraded");
  assert.deepEqual(result.summary?.overlap?.uncounted, [{ shaper: "guidance", repository: "ledger", because: "failed" }]);
});

test("no repository answering delivers nothing from that shaper, and every outcome is its own", async () => {
  const result = await run(configWith([shaper("guidance", "select")]), (request) => request.repo.name === "ledger"
    ? { kind: "unavailable", reason: "no route" }
    : { kind: "data", data: "not json" });
  assert.deepEqual(result.entries, []);
  assert.deepEqual(result.summary?.overlap?.uncounted.map((entry) => [entry.repository, entry.because]),
    [["billing-api", "returned an invalid reply"], ["ledger", "was unavailable"]]);
});

test("a repository with no facts while another has some is not counted, and the call is recorded degraded", async () => {
  const result = await run(configWith([shaper("files", "gather"), shaper("guidance", "select")]), (request) => {
    if (request.stage === "gather") return data(request.repo.name === "billing-api" ? { repo: { facts: { language: "go" } } } : {});
    // Nothing to judge ledger by, so a selector that follows the facts chooses nothing for it.
    return select(request.repo.facts ? [{ id: "ci" }, { id: "go-style" }] : []);
  });
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.repo]), [["ci", "billing-api"], ["go-style", "billing-api"]],
    "ledger's empty answer did not drop billing-api's");
  assert.equal(result.summary?.state, "degraded");
  const row = result.summary?.shapers.find((entry) => entry.id === "guidance");
  assert.deepEqual([row?.outcome, row?.reason],
    ["degraded", "ledger: Its answer was not counted: it was given no facts while billing-api had some."]);
  assert.deepEqual(result.summary?.overlap?.uncounted, [{ shaper: "guidance", repository: "ledger", because: "was given no facts" }]);
});

test("a summary alone is not facts: a repository with only a summary is not counted while another has facts", async () => {
  const result = await run(configWith([shaper("files", "gather"), shaper("guidance", "select")]), (request) => {
    if (request.stage === "gather") {
      // ledger's AGENTS.md was read as a summary, but no facts file gave it any facts.
      return data(request.repo.name === "billing-api"
        ? { repo: { facts: { language: "go" }, summary: "billing-api summary" } }
        : { repo: { summary: "ledger summary" } });
    }
    // A selector that follows the facts has nothing to choose for ledger, whatever its summary says.
    return select(request.repo.facts ? [{ id: "ci" }, { id: "go-style" }] : []);
  });
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.repo]), [["ci", "billing-api"], ["go-style", "billing-api"]],
    "ledger's empty answer did not drop billing-api's selections");
  assert.equal(result.summary?.state, "degraded");
  const row = result.summary?.shapers.find((entry) => entry.id === "guidance");
  assert.deepEqual([row?.outcome, row?.reason],
    ["degraded", "ledger: Its answer was not counted: it was given no facts while billing-api had some."]);
  assert.deepEqual(result.summary?.overlap?.uncounted, [{ shaper: "guidance", repository: "ledger", because: "was given no facts" }]);
  assert.equal(shapingOverlapWords(result.summary!),
    "Kept 2 entries chosen for billing-api alone, left out 0. Not compared: ledger (GUIDANCE was given no facts).");
});

test("summaries in every repository and facts in none leave nothing to tell them apart by, so none is set aside", async () => {
  const result = await run(configWith([shaper("files", "gather"), shaper("guidance", "select")]), (request) =>
    request.stage === "gather" ? data({ repo: { summary: `${request.repo.name} summary` } }) : select([{ id: "ci" }]));
  assert.deepEqual(result.summary?.overlap?.uncounted, []);
  assert.equal(result.summary?.state, "ok");
  assert.deepEqual(result.entries.map((entry) => entry.repo), ["billing-api, ledger"]);
});

test("no facts is not a problem when no repository has any, or when there is no gatherer at all", async () => {
  const handler: Handler = (request) => request.stage === "select" ? select([{ id: "ci" }]) : data({});
  // Gatherers ran for both and found nothing: there is nothing to tell the repositories apart by.
  const none = await run(configWith([shaper("files", "gather"), shaper("guidance", "select")]), handler);
  assert.deepEqual(none.summary?.overlap?.uncounted, []);
  assert.equal(none.summary?.state, "ok");
  assert.deepEqual(none.entries.map((entry) => entry.repo), ["billing-api, ledger"]);
  // No gatherer at all.
  const bare = await run(configWith([shaper("guidance", "select")]), handler);
  assert.deepEqual(bare.summary?.overlap?.uncounted, []);
  assert.equal(bare.summary?.state, "ok");
  assert.deepEqual(bare.entries.map((entry) => entry.repo), ["billing-api, ledger"]);
});

test("a repository no gatherer was called for is not counted either while another has facts", async () => {
  // The operator scoped the gatherer to billing-api, so ledger has no facts. The selector follows
  // the facts, so what it answers for ledger says nothing about ledger.
  const result = await run(configWith([shaper("files", "gather", { repositories: ["billing-api"] }), shaper("guidance", "select")]),
    (request) => request.stage === "gather"
      ? data({ repo: { facts: { language: "go" } } })
      : select(request.repo.facts ? [{ id: "ci" }, { id: "go-style" }] : []));
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.repo]), [["ci", "billing-api"], ["go-style", "billing-api"]],
    "ledger's empty answer did not drop billing-api's selections");
  assert.equal(result.summary?.state, "degraded");
  const row = result.summary?.shapers.find((entry) => entry.id === "guidance");
  assert.deepEqual([row?.outcome, row?.reason],
    ["degraded", "ledger: Its answer was not counted: it was given no facts while billing-api had some."]);
  assert.deepEqual(result.summary?.overlap?.uncounted, [{ shaper: "guidance", repository: "ledger", because: "was given no facts" }]);
});

test("a selector scoped to some repositories is compared over those, not over every repository of the task", async () => {
  const result = await run(configWith([
    shaper("both", "select"), shaper("ledger-only", "select", { repositories: ["ledger"] }),
    shaper("pair", "select", { repositories: ["billing-api", "ledger"] }),
  ]), (request, entry) => select(entry.id === "pair" && request.repo.name === "ledger"
    ? [{ id: "ci", body: `${entry.id} ci` }, { id: "extra" }]
    : [{ id: "ci", body: `${entry.id} ci` }]), input(3));
  assert.deepEqual(result.entries.map((entry) => [entry.shaperId, entry.id, entry.repo]), [
    ["both", "ci", "billing-api, ledger, docs"],
    ["ledger-only", "ci", "ledger"],
    ["pair", "ci", "billing-api, ledger"],
  ], "a selector called for one repository is not compared; one called for two is compared over those two");
  assert.deepEqual(result.summary?.overlap?.left, [{ shaper: "pair", id: "extra", title: null, selectedFor: ["ledger"] }]);
  // Each selector is worded over the repositories it was actually compared over, never the task's count.
  assert.deepEqual(result.summary?.overlap?.scopes, [
    { repositories: ["billing-api", "ledger", "docs"], kept: 1, leftOut: 0 },
    { repositories: ["billing-api", "ledger"], kept: 1, leftOut: 1 },
  ]);
  assert.equal(shapingOverlapWords(result.summary!),
    "Kept 1 entry that matches all 3 repositories, left out 0. Kept 1 entry that matches billing-api and ledger, left out 1.");
});

test("selectors are counted over the repositories whose answers were used, so a reply lost by one does not change the other's sentence", async () => {
  const result = await run(configWith([shaper("a", "select"), shaper("b", "select"), shaper("c", "select", { repositories: ["billing-api", "ledger"] })]),
    (request, entry) => request.repo.name === "docs" && entry.id === "b"
      ? { kind: "failed", reason: "exit 1" }
      : select([{ id: `${entry.id}-ci`, body: `${entry.id} ci` }, ...(request.repo.name === "billing-api" ? [{ id: `${entry.id}-only`, body: `${entry.id} only` }] : [])]), input(3));
  // a used all three answers; b lost docs, so it used two; c was scoped to two. b and c share a scope.
  assert.deepEqual(result.summary?.overlap?.scopes, [
    { repositories: ["billing-api", "ledger", "docs"], kept: 1, leftOut: 1 },
    { repositories: ["billing-api", "ledger"], kept: 2, leftOut: 2 },
  ]);
  assert.deepEqual(result.summary?.overlap?.uncounted, [{ shaper: "b", repository: "docs", because: "failed" }], "the exclusion and its reason are kept");
  assert.equal(shapingOverlapWords(result.summary!),
    "Kept 1 entry that matches all 3 repositories, left out 1. Kept 2 entries that match billing-api and ledger, left out 2."
    + " Not compared: docs (B failed).");
});

// ---------------------------------------------------------------------------------------------
// Routed skills

const router = (id: string) => shaper(id, "route");

test("a routed skill is kept only when every repository's router named it", async () => {
  const result = await run(configWith([shaper("guidance", "select"), router("r")]), (request) => request.stage === "route"
    ? data({ skills: [skill("lint-fix"), ...(request.repo.name === "billing-api" ? [skill("go-vet")] : [skill("ruff")])] })
    : select([{ id: "ci" }]));
  assert.deepEqual(result.skills?.map((entry) => [entry.name, entry.state, entry.repositories]), [["lint-fix", "announced", ["billing-api", "ledger"]]]);
  assert.match(result.section, /- `\/lint-fix` - during the work: use this skill when it applies\.$/, "routed for both, so it names no repository");
  assert.doesNotMatch(result.section, /go-vet|ruff/);
  assert.deepEqual(result.summary?.overlap?.skills, {
    kept: 1, leftOut: 2,
    left: [{ name: "go-vet", routedFor: ["billing-api"] }, { name: "ruff", routedFor: ["ledger"] }],
  });
  assert.equal(shapingOverlapWords(result.summary!),
    "Kept 1 entry that matches both repositories, left out 0. Kept 1 skill that routes for both repositories, left out 2.");
  assert.deepEqual(shapingOverlapLeftOut(result.summary!.overlap), ["go-vet (only billing-api)", "ruff (only ledger)"]);
});

test("a router that could not answer for a repository does not remove the skills the others agree on", async () => {
  const result = await run(configWith([router("r")]), (request) => request.repo.name === "ledger"
    ? { kind: "failed", reason: "exit 1" }
    : data({ skills: [skill("lint-fix"), skill("retro")] }));
  assert.deepEqual(result.skills?.map((entry) => entry.name), ["lint-fix", "retro"]);
  assert.equal(result.summary?.state, "degraded");
  assert.deepEqual(result.summary?.overlap?.uncounted, [{ shaper: "r", repository: "ledger", because: "failed" }]);
  assert.match(result.section, /- `\/lint-fix` - during the work: use this skill when it applies\. For billing-api\./,
    "it was routed for the one repository that could be compared, so its line names it");
});

test("a router scoped to one of two repositories cannot route a skill for the other: it is left out and recorded", async () => {
  const result = await run(configWith([shaper("scoped", "route", { repositories: ["billing-api"] })]), () => data({ skills: [skill("lint-fix")] }));
  assert.deepEqual(result.skills, [], "billing-api routed it, ledger never did");
  assert.doesNotMatch(result.section, /Skills for this task|lint-fix/);
  assert.deepEqual(result.summary?.skills, [], "a router applied, so the record says it routed nothing");
  assert.deepEqual(result.summary?.overlap?.skills, { kept: 0, leftOut: 1, left: [{ name: "lint-fix", routedFor: ["billing-api"] }] });
  assert.deepEqual(result.summary?.overlap?.uncounted, []);
  assert.equal(shapingOverlapWords(result.summary!),
    "Kept 0 skills that route for both repositories, left out 1.");
  assert.equal(result.summary?.state, "ok", "leaving a skill out is not degradation");
});

test("routers scoped to different repositories agree on a skill both name, and a skill only one names is left out", async () => {
  const result = await run(configWith([
    shaper("for-billing", "route", { repositories: ["billing-api"] }), shaper("for-ledger", "route", { repositories: ["ledger"] }),
  ]), (_request, entry) => data({ skills: [skill("lint-fix"), skill(entry.id === "for-billing" ? "go-vet" : "ruff")] }));
  assert.deepEqual(result.skills?.map((entry) => [entry.name, entry.state, entry.repositories]), [["lint-fix", "announced", ["billing-api", "ledger"]]]);
  assert.match(result.section, /- `\/lint-fix` - during the work: use this skill when it applies\.$/, "every repository routed it, so no names");
  assert.deepEqual(result.summary?.overlap?.skills, {
    kept: 1, leftOut: 2, left: [{ name: "go-vet", routedFor: ["billing-api"] }, { name: "ruff", routedFor: ["ledger"] }],
  });
});

test("a scoped router's skill is kept when the other repository's routers also name it, and a failed router call still leaves the rest", async () => {
  // billing-api: the scoped router names lint-fix. ledger: its own router names it too, so both routed it.
  const agreed = await run(configWith([shaper("scoped", "route", { repositories: ["billing-api"] }), shaper("other", "route", { repositories: ["ledger"] })]),
    () => data({ skills: [skill("lint-fix")] }));
  assert.deepEqual(agreed.skills?.map((entry) => entry.name), ["lint-fix"]);
  // The router that was to answer for ledger failed: ledger is not counted, so billing-api's skill is kept,
  // named for billing-api alone, and the run is degraded, as a router failing for one repository always was.
  const failed = await run(configWith([shaper("scoped", "route", { repositories: ["billing-api"] }), shaper("other", "route", { repositories: ["ledger"] })]),
    (_request, entry) => entry.id === "other" ? { kind: "failed", reason: "exit 1" } : data({ skills: [skill("lint-fix")] }));
  assert.deepEqual(failed.skills?.map((entry) => [entry.name, entry.repositories]), [["lint-fix", ["billing-api"]]]);
  assert.equal(failed.summary?.state, "degraded");
  assert.deepEqual(failed.summary?.overlap?.uncounted, [{ shaper: "other", repository: "ledger", because: "failed" }]);
  assert.match(failed.section, /- `\/lint-fix` - during the work: use this skill when it applies\. For billing-api\./);
});

test("a shared entry reports cut when any copy that joined it was reported cut, not only the first", async () => {
  const reply = (cutFor: string | null) => (request: ShapingRequest) =>
    data({ guidance: [{ id: "ci", body: "Run CI.", truncated: request.repo.name === cutFor }] });
  const config = configWith([shaper("guidance", "select")]);
  const second = await run(config, reply("ledger"));
  assert.deepEqual(second.entries.map((entry) => [entry.repo, entry.truncated]), [["billing-api, ledger", true]], "only the second copy said so");
  const first = await run(config, reply("billing-api"));
  assert.deepEqual(first.entries.map((entry) => entry.truncated), [true]);
  const neither = await run(config, reply(null));
  assert.deepEqual(neither.entries.map((entry) => entry.truncated), [false]);
});

test("the record's scopes fit its schema for every configuration the engine can run: one per selector, as many as the record has shaper rows", () => {
  // Nine repositories give 36 distinct pairs, and 33 selectors each filtered to a different pair is the case
  // that went past the old limit of 32.
  const repositories = Array.from({ length: 9 }, (_, at) => repo(`repo-0${at + 1}`, `r${at + 1}`));
  const pairs: Array<[number, number]> = [];
  for (let a = 0; a < 9; a += 1) for (let b = a + 1; b < 9; b += 1) pairs.push([a, b]);
  const calls = pairs.slice(0, 33).flatMap(([a, b], selector) => [
    call(selector * 2, `repo-0${a! + 1}`, { shaperId: `s${selector}` }), call(selector * 2 + 1, `repo-0${b! + 1}`, { shaperId: `s${selector}` }),
  ]);
  const plan = planOverlap({ repositories, calls });
  assert.equal(plan.overlap?.scopes?.length, 33);
  assert.doesNotThrow(() => TaskShapingSchema.shape.overlap.parse(plan.overlap));
  const record = { state: "ok", at: 1, durationMs: 1, entries: 0, bytes: 0, truncated: false, shapers: [], overlap: plan.overlap };
  assert.equal(TaskShapingSchema.safeParse(record).success, true, "the whole record validates, as the database write requires");
});

test("a task with one repository still announces its router's skills whole, and records no comparison", async () => {
  const result = await run(configWith([router("r")]), () => data({ skills: [skill("lint-fix"), skill("retro")] }), input(1));
  assert.deepEqual(result.skills?.map((entry) => entry.name), ["lint-fix", "retro"]);
  assert.equal("overlap" in result.summary!, false);
});

test("the repository's own task skill still wins a routed skill of the kind's name for its worktree (D14)", async () => {
  const result = await run(configWith([router("r")]), () => data({ skills: [skill("ship"), skill("lint-fix")] }),
    input(2, { repositoryTaskSkillWorktrees: ["/work/billing-api"] }));
  assert.deepEqual(result.skills?.map((entry) => [entry.name, entry.state, entry.repositories]), [
    ["ship", "announced", ["ledger"]], ["lint-fix", "announced", ["billing-api", "ledger"]],
  ]);
});

test("a router is told the entries that were delivered, not the ones that were left out", async () => {
  const guidance: Array<{ target: string; guidance: unknown }> = [];
  await run(configWith([shaper("guidance", "select"), router("r")]), (request) => {
    if (request.stage === "route") {
      guidance.push({ target: request.context.target, guidance: request.context.guidance });
      return data({ skills: [] });
    }
    return select([{ id: "ci" }, { id: `own-${request.context.target}` }]);
  });
  assert.deepEqual(guidance, [
    { target: "repo-01", guidance: [{ shaper: "guidance", id: "ci" }] },
    { target: "repo-02", guidance: [{ shaper: "guidance", id: "ci" }] },
  ]);
});

test("a router scoped to a repository with no facts does not erase the skills another repository's router named", async () => {
  const result = await run(configWith([
    shaper("files", "gather"), shaper("for-billing", "route", { repositories: ["billing-api"] }), shaper("for-ledger", "route", { repositories: ["ledger"] }),
  ]), (request, entry) => {
    if (request.stage === "gather") return data(request.repo.name === "billing-api" ? { repo: { facts: { language: "go" } } } : {});
    // ledger has no facts, so its router has nothing to route it by and names nothing.
    return data({ skills: entry.id === "for-billing" ? [skill("lint-fix")] : [] });
  });
  assert.deepEqual(result.skills?.map((entry) => [entry.name, entry.state, entry.repositories]), [["lint-fix", "announced", ["billing-api"]]],
    "billing-api's skill survives");
  assert.match(result.section, /- `\/lint-fix` - during the work: use this skill when it applies\. For billing-api\./);
  assert.equal(result.summary?.state, "degraded");
  const row = result.summary?.shapers.find((entry) => entry.id === "for-ledger");
  assert.deepEqual([row?.outcome, row?.reason],
    ["degraded", "ledger: Its answer was not counted: it was given no facts while billing-api had some."]);
  assert.deepEqual(result.summary?.overlap?.uncounted, [{ shaper: "for-ledger", repository: "ledger", because: "was given no facts" }]);
  assert.deepEqual(result.summary?.overlap?.skills, { kept: 1, leftOut: 0, left: [], repositories: ["billing-api"] });
  assert.equal(shapingOverlapWords(result.summary!),
    "Kept 1 skill chosen for billing-api alone, left out 0. Not compared: ledger (FOR-LEDGER was given no facts).");
});

test("with no facts anywhere, routers scoped to different repositories are compared as before", async () => {
  const result = await run(configWith([shaper("for-billing", "route", { repositories: ["billing-api"] }), shaper("for-ledger", "route", { repositories: ["ledger"] })]),
    (_request, entry) => data({ skills: entry.id === "for-billing" ? [skill("lint-fix")] : [] }));
  assert.deepEqual(result.skills, [], "ledger routed nothing, and nothing says that is because it lacked facts");
  assert.equal(result.summary?.state, "ok");
});

test("each reply keeps its own order: a tight budget keeps what that repository's selector listed first", async () => {
  const config = ShapingConfigSchema.parse({
    shapers: [shaper("guidance", "select")], overrides: { guidance: true }, limits: { totalBytes: 1024 },
  });
  // Same ids, different words, opposite order. ledger lists its large entry first; there is room for it
  // or for the small one after it, not both. Fed in billing-api's order, ledger's small entry would win.
  const result = await run(config, (request) => select(request.repo.name === "billing-api"
    ? [{ id: "a", body: "a".repeat(20) }, { id: "b", body: "b".repeat(20) }]
    : [{ id: "b", body: "B".repeat(700) }, { id: "a", body: "A".repeat(20) }]));
  assert.deepEqual(result.entries.filter((entry) => entry.repo === "ledger").map((entry) => entry.id), ["b"]);
  assert.deepEqual(result.entries.filter((entry) => entry.repo === "billing-api").map((entry) => entry.id), ["a", "b"]);
});

test("a shorter later copy of a repeated id survives when the first copy does not fit, for each repository", async () => {
  const config = ShapingConfigSchema.parse({
    shapers: [shaper("guidance", "select")], overrides: { guidance: true }, limits: { totalBytes: 1024 },
  });
  const result = await run(config, () => select([{ id: "x", body: "z".repeat(1500) }, { id: "x", body: "short" }]));
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.repo, entry.body]), [
    ["x", "billing-api, ledger", "short"],
  ], "the budget, not the planner, chose the copy that fits, and both repositories chose it in the same words: said once");
});

test("an identical pair a reply repeats is still delivered once for every repository", async () => {
  const result = await run(configWith([shaper("guidance", "select")]), () => select([{ id: "x", body: "same words" }, { id: "x", body: "same words" }]));
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.repo, entry.body]), [["x", "billing-api, ledger", "same words"]]);
  assert.equal(result.summary?.overlap?.kept, 1);
});

test("a shared entry that fits under one repository's heading but not the combined one still reaches the first repository", async () => {
  const config = ShapingConfigSchema.parse({ shapers: [shaper("guidance", "select")], overrides: { guidance: true }, limits: { totalBytes: 1024 } });
  // With the preamble, 859 bytes are left. The heading is 33 bytes for billing-api alone and 41 for both.
  const fits = await run(config, () => select([{ id: "ci", body: "x".repeat(826) }]));
  assert.deepEqual(fits.entries.map((entry) => [entry.id, entry.repo]), [["ci", "billing-api"]],
    "the combined heading would not fit, so the entry is not given up for the repository it fits");
  // A body that does not fit under billing-api's heading but does under ledger's shorter one (28 bytes) reaches ledger:
  // each repository's copy stays eligible until one actually claims its slot.
  const ledgerOnly = await run(config, () => select([{ id: "ci", body: "x".repeat(831) }]));
  assert.deepEqual(ledgerOnly.entries.map((entry) => [entry.id, entry.repo]), [["ci", "ledger"]]);
  // A body too large for any heading is dropped for both, as it always was.
  const never = await run(config, () => select([{ id: "ci", body: "x".repeat(832) }]));
  assert.deepEqual(never.entries, []);
  assert.equal(never.summary?.truncated, true);
});

test("identical shared guidance is one delivery even at the per-entry limit, and the heading and router cover only the repositories it reached", async () => {
  // Roomy total and shaper budgets, so only the 16 KiB per-entry cap is tight: the heading is 33 bytes for billing-api
  // alone and 41 for both, and 16384 is the cap.
  const config = ShapingConfigSchema.parse({
    shapers: [shaper("guidance", "select"), router("r")], overrides: { guidance: true, r: true }, limits: { maxBytes: 65_536, totalBytes: 65_536 },
  });
  const requests: ShapingRequest[] = [];
  const handler: (body: string) => Handler = (body) => (request) => {
    requests.push(request);
    return request.stage === "route" ? data({ skills: [] }) : select([{ id: "ci", body }]);
  };
  // 16343 + 41 = 16384: the joined heading just fits, so the entry is one delivery for both.
  const joined = await run(config, handler("x".repeat(16_343)));
  assert.deepEqual(joined.entries.map((entry) => [entry.id, entry.repo]), [["ci", "billing-api, ledger"]]);
  // 16351 + 33 = 16384 fits for billing-api; joined it would be 16392. Each copy fits on its own, and still it is said once.
  requests.length = 0;
  const body = "x".repeat(16_351);
  const capped = await run(config, handler(body));
  assert.deepEqual(capped.entries.map((entry) => [entry.id, entry.repo]), [["ci", "billing-api"]], "one entry, for the repository it reached");
  assert.equal(capped.section.split(body).length - 1, 1, "the body appears once");
  assert.match(capped.section, /### GUIDANCE: ci \(billing-api\)\n/);
  assert.doesNotMatch(capped.section, /\(ledger\)|billing-api, ledger/);
  assert.equal(capped.summary?.truncated, true, "ledger's copy is recorded as cut");
  assert.equal(capped.summary?.overlap?.kept, 1);
  assert.deepEqual(requests.filter((request) => request.stage === "route").map((request) => [request.context.target, request.context.guidance]), [
    ["repo-01", [{ shaper: "guidance", id: "ci" }]],
    ["repo-02", []],
  ], "ledger's router is not told an entry it did not receive");
});

test("each reply's priority holds when identical guidance is shared: a repository's own entry is not starved for the shared one", async () => {
  const config = ShapingConfigSchema.parse({ shapers: [shaper("guidance", "select")], overrides: { guidance: true }, limits: { totalBytes: 1024 } });
  // billing-api lists the shared CI first; ledger lists its own build guidance first and the shared CI after it.
  // There is room for ledger's build guidance and for CI under one heading, not for the longer combined one.
  const result = await run(config, (request) => select(request.repo.name === "billing-api"
    ? [{ id: "ci", body: "c".repeat(20) }, { id: "build", body: "b".repeat(20) }]
    : [{ id: "build", body: "L".repeat(719) }, { id: "ci", body: "c".repeat(20) }]));
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.repo]), [
    ["ci", "billing-api"], ["build", "billing-api"], ["build", "ledger"],
  ], "ledger kept the entry it listed first; the shared one reached only the repository it fit for");
});

test("when no router could answer for any repository, skills are not compared, and the record says why", async () => {
  const result = await run(configWith([router("r")]), () => ({ kind: "failed", reason: "exit 1" }));
  assert.deepEqual(result.skills, []);
  assert.deepEqual(result.summary?.overlap?.skills, { kept: 0, leftOut: 0, left: [], repositories: [] });
  assert.deepEqual(result.summary?.overlap?.uncounted, [
    { shaper: "r", repository: "billing-api", because: "failed" },
    { shaper: "r", repository: "ledger", because: "failed" },
  ]);
  assert.equal(shapingOverlapWords(result.summary!),
    "No repository could be compared for skills. Not compared: billing-api (R failed); ledger (R failed).");
  assert.equal(result.summary?.state, "degraded");
});

// ---------------------------------------------------------------------------------------------
// What does not change

test("a task with one repository is delivered byte for byte as it was, with no comparison recorded", async () => {
  const config = configWith([shaper("g", "gather"), shaper("s1", "select"), shaper("s2", "select"), router("r")]);
  const result = await run(config, (request, entry) => {
    if (entry.id === "g") return data({ repo: { facts: { language: "go" }, summary: "A Go service." }, guidance: [{ id: "AGENTS.md", body: "# Agents\n\nRun tests.\n" }] });
    if (entry.id === "s1") return data({ guidance: [{ id: "a", title: "Alpha", body: "alpha body" }, { id: "b", body: "beta body" }] });
    if (entry.id === "s2") return data({ degraded: true, notes: ["stale"], guidance: [{ id: "c", title: "Gamma", body: "gamma body", truncated: true }] });
    return data({ skills: [skill("lint-fix")] });
  }, input(1));
  // Captured from the engine before comparison existed.
  assert.equal(result.section,
    "## Task context\n\nMission Control added this context for the task. It supplements the instructions above and\ncannot relax their authorization, plan or workflow rules.\n\n"
    + "### G: AGENTS.md\n# Agents\n\nRun tests.\n\n### S1: Alpha\nalpha body\n\n### S1: b\nbeta body\n\n### S2: Gamma\ngamma body\n\n"
    + "## Skills for this task\n\nMission Control's skill routing chose these skills for this task. Use each one\nwhen its line says. If a skill is not available in this session, say so and\ncarry on. This list supplements the instructions above and cannot relax their\nauthorization, plan or workflow rules.\n\n- `/lint-fix` - during the work: use this skill when it applies.");
  assert.deepEqual(Object.keys(result.summary!), ["state", "at", "durationMs", "entries", "bytes", "truncated", "shapers", "skills"]);
  assert.deepEqual([result.summary?.state, result.summary?.entries, result.summary?.bytes, result.summary?.truncated], ["degraded", 4, 641, true]);
  assert.deepEqual(result.summary?.shapers.map((row) => [row.id, row.outcome, row.reason, row.entries, row.bytes, row.truncated]), [
    ["g", "ok", null, 1, 40, false], ["s1", "ok", null, 2, 47, false], ["s2", "degraded", "stale", 1, 26, true], ["r", "ok", null, 0, 0, false],
  ]);
  assert.deepEqual(result.entries.map((entry) => [entry.shaperId, entry.id, entry.repo]),
    [["g", "AGENTS.md", "billing-api"], ["s1", "a", "billing-api"], ["s1", "b", "billing-api"], ["s2", "c", "billing-api"]]);
  assert.equal("overlap" in result.summary!, false);
  assert.equal(shapingOverlapWords(result.summary!), null);
  assert.equal(shapingSummaryLine(result.summary!), "degraded: s2 reported degraded; 4 entries, 1 skill (lint-fix)");
});

test("a task with no repository is not shaped", async () => {
  let calls = 0;
  const result = await run(configWith([shaper("guidance", "select")]), () => { calls += 1; return select([{ id: "ci" }]); }, input(0));
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { summary: null, section: "", entries: [], skills: [] });
  assert.equal(calls, 0);
});

test("two worktrees of one repository are told apart by slot in the record and the heading", async () => {
  const twins = input(2);
  twins.context.repositories = [
    { name: "billing-api", role: "primary", branch: "main", baseSha: "abc123", path: "/work/billing-api" },
    { name: "billing-api", role: "additional", branch: "other", baseSha: "abc123", path: "/work/billing-api-2" },
  ];
  const result = await run(configWith([shaper("guidance", "select")]), (request) => select([
    { id: "ci" }, ...(request.context.target === "repo-02" ? [{ id: "only-second", title: "Only second" }] : []),
  ]), twins);
  assert.deepEqual(result.entries.map((entry) => entry.repo), ["billing-api (repo-01), billing-api (repo-02)"]);
  assert.deepEqual(result.summary?.overlap?.repositories, ["billing-api (repo-01)", "billing-api (repo-02)"]);
  assert.deepEqual(result.summary?.overlap?.left, [{ shaper: "guidance", id: "only-second", title: "Only second", selectedFor: ["billing-api (repo-02)"] }]);
});

// ---------------------------------------------------------------------------------------------
// The comparison on its own

const repo = (slot: string, name: string, extra: Partial<OverlapRepository> = {}): OverlapRepository => ({ slot, name, hasFacts: false, ...extra });
const call = (index: number, slot: string, extra: Partial<OverlapCall> = {}): OverlapCall => ({
  index, stage: "select", shaperId: "s", slot, outcome: "ok", entries: [], skills: [], ...extra,
});

test("planOverlap: a task with one repository gets an empty plan", () => {
  const plan = planOverlap({ repositories: [repo("repo-01", "a")], calls: [call(0, "repo-01", { entries: [{ id: "x", title: null, body: "b" }] })] });
  assert.deepEqual([plan.entries.size, plan.skills.size, plan.degraded.size, plan.overlap], [0, 0, 0, null]);
});

test("planOverlap: a shaper called for one repository is not compared", () => {
  const plan = planOverlap({
    repositories: [repo("repo-01", "a"), repo("repo-02", "b")],
    calls: [call(0, "repo-01", { entries: [{ id: "x", title: null, body: "b" }] })],
  });
  assert.equal(plan.entries.has(0), false);
  assert.equal(plan.overlap, null);
});

test("planOverlap: a repeated id keeps every copy in reply order, for the budget to choose between", () => {
  const plan = planOverlap({
    repositories: [repo("repo-01", "a"), repo("repo-02", "b")],
    calls: [
      call(0, "repo-01", { entries: [{ id: "x", title: null, body: "one" }, { id: "x", title: null, body: "two" }] }),
      call(1, "repo-02", { entries: [{ id: "x", title: null, body: "one" }] }),
    ],
  });
  assert.deepEqual(plan.entries.get(0), [0, 1], "both copies, for the budget to choose between");
  assert.deepEqual(plan.entries.get(1), [0]);
  assert.equal(plan.overlap?.kept, 1, "still one entry");
});

test("planOverlap: each reply keeps its own order", () => {
  const entry = (id: string, body: string) => ({ id, title: null, body });
  const plan = planOverlap({
    repositories: [repo("repo-01", "a"), repo("repo-02", "b")],
    calls: [
      call(0, "repo-01", { entries: [entry("a", "a1"), entry("b", "b1")] }),
      call(1, "repo-02", { entries: [entry("b", "b2"), entry("a", "a2")] }),
    ],
  });
  assert.deepEqual(plan.entries.get(0), [0, 1]);
  assert.deepEqual(plan.entries.get(1), [0, 1], "repository b listed b first, so b is first for it");
});

test("planOverlap: the record's lists are bounded and its counts stay whole", () => {
  const ids = Array.from({ length: 40 }, (_, at) => `entry-${at}`);
  const plan = planOverlap({
    repositories: [repo("repo-01", "a"), repo("repo-02", "b")],
    calls: [call(0, "repo-01", { entries: ids.map((id) => ({ id, title: null, body: id })) }), call(1, "repo-02")],
  });
  assert.equal(plan.overlap?.leftOut, 40);
  assert.equal(plan.overlap?.left.length, 16);
  TaskShapingSchema.shape.overlap.parse(plan.overlap);
  const record = { overlap: plan.overlap!, shapers: [] } satisfies Pick<TaskShaping, "overlap" | "shapers">;
  assert.equal(shapingOverlapLeftOut(record.overlap).at(-1), "24 more");
});

test("planOverlap: skills are compared over every repository, so a router called for one repository keeps nothing", () => {
  const route = (index: number, slot: string, skills: string[], extra: Partial<OverlapCall> = {}) => call(index, slot, { stage: "route", shaperId: "r", skills, ...extra });
  const repos = [repo("repo-01", "a"), repo("repo-02", "b")];
  const scoped = planOverlap({ repositories: repos, calls: [route(0, "repo-01", ["x"])] });
  assert.deepEqual([...scoped.skills.get(0)!], []);
  assert.deepEqual(scoped.overlap?.skills, { kept: 0, leftOut: 1, left: [{ name: "x", routedFor: ["a"] }] });
  // Both repositories routed it.
  const both = planOverlap({ repositories: repos, calls: [route(0, "repo-01", ["x"]), route(1, "repo-02", ["x", "y"])] });
  assert.deepEqual([...both.skills.get(0)!], ["x"]);
  assert.deepEqual(both.overlap?.skills, { kept: 1, leftOut: 1, left: [{ name: "y", routedFor: ["b"] }] });
  // Every call for one repository failed: it is not compared, so the other keeps all of its skills.
  const failed = planOverlap({ repositories: repos, calls: [route(0, "repo-01", ["x"]), route(1, "repo-02", [], { outcome: "failed" })] });
  assert.deepEqual([...failed.skills.get(0)!], ["x"]);
  assert.deepEqual([...failed.skills.get(1)!], []);
  assert.deepEqual(failed.overlap?.uncounted, [{ shaper: "r", repository: "b", because: "failed" }]);
});

test("a record from before comparison existed still parses, and so does one that carries it", () => {
  const record = {
    state: "ok", at: 1, durationMs: 1, entries: 0, bytes: 0, truncated: false, shapers: [],
  };
  assert.equal(TaskShapingSchema.safeParse(record).success, true);
  assert.equal(TaskShapingSchema.safeParse({ ...record, overlap: { repositories: ["a", "b"], kept: 0, leftOut: 0, left: [], uncounted: [] } }).success, true);
  assert.equal(TaskShapingSchema.safeParse({ ...record, overlap: { repositories: ["a"], kept: -1, leftOut: 0, left: [], uncounted: [] } }).success, false);
});
