// The shaping engine: stage order, parallel calls, the gather-to-select hand-off, the summary cut,
// per-call timeouts and the step deadline, partial results, and every outcome. Transports are
// injected stand-ins, so nothing here starts a process or opens a socket.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  canonicalJson,
  ShaperSchema,
  ShapingConfigSchema,
  SHAPING_LIMITS,
  ShapingRequestSchema,
  ShapingResultSchema,
  SHAPING_SECTION_PREAMBLE,
  SHAPING_SKILLS_RESERVE_BYTES,
  utf8Length,
  type Shaper,
  type ShapingConfig,
  type ShapingRequest,
} from "../src/shared/shaping.ts";
import { dryRunShaper, runScope, shapeTask, type ShapeTaskInput } from "../src/server/shaping/engine.ts";
import { scrubResolved } from "../src/server/shaping/references.ts";
import type { RoutedSkillResolver } from "../src/server/shaping/skills.ts";
import { SHAPING_TRANSPORT_CALLS, type ShapingTransportCalls, type TransportContext, type TransportReply } from "../src/server/shaping/transports/index.ts";
import { tempDir } from "./temp-root.mjs";

type Handler = (request: ShapingRequest, shaper: Shaper, ctx: TransportContext) => Promise<TransportReply> | TransportReply;

const input = (repositories = 2, extra: Partial<ShapeTaskInput> = {}): ShapeTaskInput => ({
  task: "Retry failed charges",
  context: {
    taskId: "t_123", title: "Retry failed charges", kind: "ship", harness: "claude", runtime: "sdk",
    afterWork: { workflowId: "wf_1", name: "Review and merge" }, labels: ["payments"], priority: "high",
    repositories: [
      { name: "billing-api", role: "primary", branch: "task/retry", baseSha: "abc123", path: "/work/billing-api" },
      { name: "ledger", role: "additional", branch: "task/retry", baseSha: "def456", path: "/work/ledger" },
    ].slice(0, repositories) as ShapeTaskInput["context"]["repositories"],
  },
  ...extra,
});
const shaper = (id: string, stage: "gather" | "select", extra: Record<string, unknown> = {}) => ShaperSchema.parse({
  id, label: id.toUpperCase(), stage, transport: { type: "command", command: "/usr/bin/true" }, ...extra,
});
const remote = (id: string) => ShaperSchema.parse({
  id, label: id, stage: "select", transport: { type: "http", url: "https://example.test/shape" },
});
function configWith(shapers: Shaper[], patch: Record<string, unknown> = {}): ShapingConfig {
  return ShapingConfigSchema.parse({
    shapers, overrides: Object.fromEntries(shapers.map((entry) => [entry.id, true])), ...patch,
  });
}
/** Every transport answers through `handler`, whatever the shaper's transport id. */
function transports(handler: Handler): ShapingTransportCalls {
  const call = async (request: ShapingRequest, entry: Shaper, ctx: TransportContext) => handler(request, entry, ctx);
  return { command: call, mcp: call, http: call, builtin: call };
}
const data = (value: unknown): TransportReply => ({ kind: "data", data: typeof value === "string" ? value : JSON.stringify(value) });
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const run = (config: ShapingConfig, handler: Handler, taskInput = input()) =>
  shapeTask(taskInput, { config, discovered: [], transports: transports(handler), enabled: true });

/** What a run says, as the wire carries it: without the recheck a launcher asks it for. */
const wire = (run: unknown): unknown => JSON.parse(JSON.stringify(run));

test("with the flag off nothing is resolved or called", async () => {
  let calls = 0;
  const result = await shapeTask(input(), {
    config: configWith([shaper("g", "gather")]), discovered: [], enabled: false,
    transports: transports(() => { calls++; return data({}); }),
  });
  assert.deepEqual(wire(result), { summary: null, section: "", entries: [], skills: [] });
  assert.equal(calls, 0);
});

test("with no shaper that applies the run is empty and nothing is called", async () => {
  let calls = 0;
  const off = ShapingConfigSchema.parse({ shapers: [shaper("g", "gather")] });
  assert.deepEqual(wire(await run(off, () => { calls++; return data({}); })), { summary: null, section: "", entries: [], skills: [] });
  assert.equal(calls, 0);
});

test("an empty summary from a later gatherer replaces an earlier one; an omitted one does not", async () => {
  const seen: ShapingRequest[] = [];
  const config = configWith([shaper("g1", "gather"), shaper("g2", "gather"), shaper("g3", "gather"), shaper("s1", "select")]);
  await run(config, (request, entry) => {
    seen.push(request);
    if (entry.id === "g1") return data({ repo: { summary: `stale summary of ${request.repo.name}` } });
    // g2 clears it for billing-api only; g3 returns no summary at all.
    if (entry.id === "g2") return data(request.repo.name === "billing-api" ? { repo: { summary: "" } } : {});
    if (entry.id === "g3") return data({ repo: { facts: { language: "go" } } });
    return data({ guidance: [] });
  });
  const select = seen.filter((request) => request.stage === "select");
  assert.deepEqual(select.map((request) => [request.repo.name, request.repo.summary]), [
    ["billing-api", undefined],
    ["ledger", "stale summary of ledger"],
  ]);
});

test("gather settles before select starts, and selectors receive merged facts and the last summary", async () => {
  const events: string[] = [];
  const seen: ShapingRequest[] = [];
  const config = configWith([shaper("g1", "gather"), shaper("g2", "gather"), shaper("s1", "select")]);
  const result = await run(config, async (request, entry) => {
    events.push(`start ${entry.id} ${request.repo.name}`);
    seen.push(request);
    await sleep(entry.id === "g1" ? 60 : 10);
    events.push(`end ${entry.id} ${request.repo.name}`);
    if (entry.id === "g1") return data({ repo: { facts: { language: "python", framework: ["django"] }, summary: `g1 on ${request.repo.name}` } });
    if (entry.id === "g2") return data({ repo: { facts: { language: "typescript" } } });
    // The same id for both repositories, each with its own words, so both are kept.
    return data({ guidance: [{ id: "s1/shared", body: `guidance for ${request.repo.name}` }] });
  });
  const lastGatherEnd = Math.max(...events.map((event, at) => (event.startsWith("end g") ? at : -1)));
  const firstSelectStart = events.findIndex((event) => event.startsWith("start s1"));
  assert.ok(firstSelectStart > lastGatherEnd, events.join("\n"));
  const gather = seen.filter((request) => request.stage === "gather");
  assert.ok(gather.every((request) => request.repo.facts === undefined && request.repo.summary === undefined),
    "a gather request carries no facts or summary");
  const select = seen.filter((request) => request.stage === "select");
  assert.deepEqual(select.map((request) => [request.repo.name, request.repo.facts, request.repo.summary]), [
    ["billing-api", { language: "typescript", framework: ["django"] }, "g1 on billing-api"],
    ["ledger", { language: "typescript", framework: ["django"] }, "g1 on ledger"],
  ]);
  assert.equal(seen.length, 6, "one call per shaper per repository");
  assert.equal(result.summary?.state, "ok");
  assert.deepEqual(result.entries.map((entry) => [entry.repo, entry.id]), [["billing-api", "s1/shared"], ["ledger", "s1/shared"]]);
});

test("calls in a stage run in parallel", async () => {
  const config = configWith([shaper("a", "select"), shaper("b", "select"), shaper("c", "select")]);
  // Overlap, measured directly: elapsed time would also grow under a scheduler pause.
  let inFlight = 0;
  let peak = 0;
  const result = await run(config, async () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await sleep(150);
    inFlight--;
    return data({});
  });
  assert.equal(peak, Math.min(6, SHAPING_LIMITS.concurrentCalls), "six calls were in flight together, up to the bound");
  assert.deepEqual(result.summary?.shapers.map((entry) => entry.outcome), ["ok", "ok", "ok"]);
});

test("a summary is cut to 4 KiB at a line boundary before a selector sees it", async () => {
  const summary = Array.from({ length: 100 }, (_, i) => `line ${i} `.padEnd(60, "x")).join("\n");
  let received = "";
  await run(configWith([shaper("g", "gather"), shaper("s", "select")]), (request) => {
    if (request.stage === "gather") return data({ repo: { summary } });
    received = request.repo.summary ?? "";
    return data({});
  }, input(1));
  assert.ok(utf8Length(received) <= 4096 && received.length > 3000);
  assert.ok(summary.startsWith(received) && summary[received.length] === "\n", "cut exactly at a line boundary");
});

test("the request carries the complete collected input; local paths only to local shapers", async () => {
  const seen = new Map<string, ShapingRequest>();
  await run(configWith([shaper("local", "select", { version: "v1.4.0" }), remote("remote")], { caller: { user: "declared-user" } }),
    (request, entry) => { seen.set(`${entry.id} ${request.repo.name}`, request); return data({}); });
  const local = seen.get("local billing-api")!;
  assert.deepEqual(local, {
    protocol: 1, stage: "select", task: "Retry failed charges",
    repo: { name: "billing-api", path: "/work/billing-api" },
    version: "v1.4.0",
    context: {
      taskId: "t_123", title: "Retry failed charges", kind: "ship", harness: "claude", runtime: "sdk",
      afterWork: { workflowId: "wf_1", name: "Review and merge" }, labels: ["payments"], priority: "high",
      repositories: [
        { slot: "repo-01", name: "billing-api", role: "primary", branch: "task/retry", baseSha: "abc123", path: "/work/billing-api" },
        { slot: "repo-02", name: "ledger", role: "additional", branch: "task/retry", baseSha: "def456", path: "/work/ledger" },
      ],
      target: "repo-01",
      caller: { user: "declared-user", agent: "claude", conversation: "t_123" },
    },
    limits: { maxBytes: 16384, deadlineMs: local.limits.deadlineMs },
  });
  const far = seen.get("remote ledger")!;
  assert.equal(far.context.target, "repo-02", "the target is the slot of the repository the call is about");
  assert.equal(far.repo.path, undefined, "a remote shaper never gets a local path");
  assert.ok(far.context.repositories.every((repo) => repo.path === undefined));
  assert.equal(JSON.stringify(far).includes("/work/"), false);
});

test("slots follow the primary, then attachment order, whatever order dispatch listed them in", async () => {
  const seen: ShapingRequest[] = [];
  const listed = input(1);
  listed.context.repositories = [
    { name: "docs", role: "additional", branch: null, baseSha: null, path: "/work/docs" },
    { name: "billing-api", role: "primary", branch: null, baseSha: null, path: "/work/billing-api" },
    { name: "ledger", role: "additional", branch: null, baseSha: null, path: "/work/ledger" },
  ];
  await run(configWith([shaper("s", "select")]), (request) => { seen.push(request); return data({ guidance: [] }); }, listed);
  assert.deepEqual(seen[0]!.context.repositories.map((repo) => [repo.slot, repo.name]),
    [["repo-01", "billing-api"], ["repo-02", "docs"], ["repo-03", "ledger"]]);
  assert.deepEqual(seen.map((request) => [request.repo.name, request.context.target]),
    [["billing-api", "repo-01"], ["docs", "repo-02"], ["ledger", "repo-03"]], "each call names its own repository's slot");
  for (const request of seen) assert.equal(ShapingRequestSchema.safeParse(request).success, true);
});

test("two attached worktrees of one repository get requests that differ only in context.target", async () => {
  const seen: ShapingRequest[] = [];
  const twins = input(1);
  twins.context.repositories = [
    { name: "billing-api", role: "primary", branch: "main", baseSha: "abc123", path: "/work/billing-api" },
    { name: "billing-api", role: "additional", branch: "main", baseSha: "abc123", path: "/work/billing-api" },
  ];
  const result = await run(configWith([shaper("s", "select")]), (request) => {
    seen.push(request);
    return data({ guidance: [{ id: "same-id", body: `for ${request.context.target}` }] });
  }, twins);
  assert.equal(seen.length, 2);
  const [first, second] = seen;
  assert.deepEqual([first!.context.target, second!.context.target], ["repo-01", "repo-02"]);
  assert.deepEqual({ ...first, context: { ...first!.context, target: "" } }, { ...second, context: { ...second!.context, target: "" } },
    "nothing else tells them apart");
  // De-duplicated per slot, not per name: each worktree keeps its entry.
  assert.deepEqual(result.entries.map((entry) => entry.body), ["for repo-01", "for repo-02"]);
});

test("each call's timeout is the smaller of the shaper's and the time left in the step", async () => {
  const budgets: number[] = [];
  const config = configWith([shaper("quick", "select", { timeoutMs: 300 }), shaper("patient", "select", { timeoutMs: 30_000 })],
    { limits: { deadlineMs: 2_000 } });
  await run(config, (_request, _entry, ctx) => { budgets.push(ctx.timeoutMs); assert.ok(ctx.deadline > Date.now()); return data({}); }, input(1));
  assert.equal(budgets[0], 300);
  assert.ok(budgets[1]! <= 2_000 && budgets[1]! > 1_500, String(budgets[1]));
});

test("a slow call is abandoned at its timeout, and the others' entries are kept", async () => {
  const config = configWith([shaper("slow", "select", { timeoutMs: 200 }), shaper("fast", "select")]);
  let aborted = false;
  const started = Date.now();
  const result = await run(config, async (request, entry, ctx) => {
    if (entry.id === "fast") return data({ guidance: [{ id: "kept", body: "kept entry" }] });
    ctx.signal.addEventListener("abort", () => { aborted = true; });
    await sleep(5_000); // ignores its signal on purpose
    return data({});
  }, input(1));
  // Well short of the fake's 5 s, with room for a loaded machine: the launch did not wait for it.
  assert.ok(Date.now() - started < 4_000);
  assert.equal(aborted, true, "the transport is told to stop");
  assert.deepEqual(result.summary?.shapers.map((entry) => [entry.id, entry.outcome]), [["slow", "timed_out"], ["fast", "ok"]]);
  assert.equal(result.summary?.state, "degraded");
  assert.deepEqual(result.entries.map((entry) => entry.id), ["kept"]);
});

test("a transport's redacted mark is recorded for its shaper, from a data reply and from a failed one", async () => {
  const config = configWith([shaper("clean", "select"), shaper("scrubbed", "select"), shaper("scrubbed-failure", "select"), shaper("quiet-failure", "select")]);
  const result = await run(config, (_request, entry): TransportReply => {
    if (entry.id === "scrubbed") return { kind: "data", data: JSON.stringify({ guidance: [{ id: "a", body: "[ACME_TOKEN redacted] body" }] }), redacted: true };
    if (entry.id === "scrubbed-failure") return { kind: "failed", reason: "rejected [ACME_TOKEN redacted]", redacted: true };
    if (entry.id === "quiet-failure") return { kind: "failed", reason: "plain failure" };
    return data({ guidance: [] });
  }, input(1));
  assert.deepEqual(result.summary!.shapers.map((entry) => [entry.id, entry.outcome, entry.redacted]), [
    ["clean", "ok", false], ["scrubbed", "ok", true], ["scrubbed-failure", "failed", true], ["quiet-failure", "failed", false],
  ], "redaction is not degradation: the outcome does not change");
  assert.equal(result.summary!.sessionId, undefined, "the engine leaves sessionId to Phase 2");
});

test("maxSectionBytes below limits.totalBytes cuts the section and records it as truncated", async () => {
  // Distinct bodies: identical ones would be de-duplicated before the budget ever saw them.
  const config = configWith([shaper("big", "select")], { limits: { totalBytes: 32 * 1024 } });
  const handler = () => data({ guidance: [1, 2, 3].map((n) => ({ id: `e${n}`, body: `${n}`.repeat(3_000) })) });
  const full = await run(config, handler, input(1));
  assert.equal(full.summary!.truncated, false, "under the config's total all three fit");
  const capped = await run(config, handler, input(1, { maxSectionBytes: 4_000 }));
  assert.ok(utf8Length(capped.section) <= 4_000, `the section is ${utf8Length(capped.section)} bytes`);
  assert.equal(capped.summary!.truncated, true);
  assert.equal(capped.summary!.shapers[0]!.truncated, true);
  // A launch can only lower the total: a larger cap changes nothing.
  const raised = await run(config, handler, input(1, { maxSectionBytes: 1_000_000 }));
  assert.equal(raised.section, full.section);
});

test("input.trace reaches every call of a run as ctx.trace unchanged, and appears in no summary or record", async () => {
  const trace = { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", tracestate: "mc=launch" };
  const seen: unknown[] = [];
  const config = configWith([shaper("g", "gather"), shaper("s", "select")]);
  const result = await run(config, (_request, _entry, ctx) => {
    seen.push(ctx.trace);
    return data({ guidance: [{ id: "a", body: "b" }] });
  }, input(2, { trace }));
  assert.equal(seen.length, 4, "two shapers, two repositories");
  for (const each of seen) assert.equal(each, trace, "the very same object, unchanged");
  const recorded = JSON.stringify(result);
  assert.equal(recorded.includes(trace.traceparent) || recorded.includes(trace.tracestate), false);
  const none: unknown[] = [];
  await run(config, (_request, _entry, ctx) => { none.push(ctx.trace); return data({ guidance: [] }); }, input(1));
  assert.deepEqual(none, [null, null], "no context is null, not undefined");
});

test("input.workUnitId reaches every call of a run as ctx.workUnitId, appears in no record, and an unsendable one is absent", async () => {
  const config = configWith([shaper("g", "gather"), shaper("s", "select")]);
  const seen: unknown[] = [];
  const result = await run(config, (_request, _entry, ctx) => {
    seen.push(ctx.workUnitId);
    return data({ guidance: [{ id: "a", body: "b" }] });
  }, input(2, { workUnitId: "wu_01JD5Z" }));
  assert.deepEqual(seen, ["wu_01JD5Z", "wu_01JD5Z", "wu_01JD5Z", "wu_01JD5Z"], "two shapers, two repositories");
  assert.equal(JSON.stringify(result).includes("wu_01JD5Z"), false);
  for (const absent of [undefined, null, "", "two words", "line\nbreak", "x".repeat(257)]) {
    const none: unknown[] = [];
    await run(config, (_request, _entry, ctx) => { none.push(ctx.workUnitId); return data({ guidance: [] }); }, input(1, { workUnitId: absent }));
    assert.deepEqual(none, [null, null], `${JSON.stringify(absent)} is absent`);
  }
});

test("no NUL from a shaper reply reaches an entry, the section or a selector's request", async () => {
  const seen: ShapingRequest[] = [];
  const config = configWith([shaper("g", "gather"), shaper("s", "select")]);
  const result = await run(config, (request, entry) => {
    seen.push(request);
    return data(entry.id === "g"
      ? { repo: { summary: "sum\u0000mary", facts: { lang: "type\u0000script" } }, guidance: [] }
      : { guidance: [{ id: "a\u0000b", title: "Ti\u0000tle", path: "do\u0000cs.md", body: "bo\u0000dy" }] });
  }, input(1));
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.title, entry.path, entry.body]), [["ab", "Title", "docs.md", "body"]]);
  assert.equal(result.section.includes("\u0000"), false, "the section can be a launch argument");
  const select = seen.find((request) => request.stage === "select")!;
  assert.deepEqual([select.repo.summary, select.repo.facts], ["summary", { lang: "typescript" }]);
});

test("redaction never turns a valid reply invalid: drop notes travel beside the reply, not in its notes", async () => {
  const notes = Array.from({ length: 16 }, (_, i) => `note ${i}`);
  const reply = { guidance: [{ id: "drop-sk-secret", body: "x" }, { id: "clean", body: "a clean entry" }], notes, degraded: true };
  const scrubbed = scrubResolved(structuredClone(reply), [{ name: "ACME_TOKEN", value: "sk-secret" }]);
  assert.equal(scrubbed.redacted, true);
  assert.equal((scrubbed.data as { notes: string[] }).notes.length, 16, "the reply's own notes, already at their bound, are untouched");
  assert.equal(scrubbed.notes.length, 1, "the drop is reported beside the reply");
  assert.equal(ShapingResultSchema.safeParse(scrubbed.data).success, true, "so the scrubbed reply still validates");
  const result = await run(configWith([shaper("s", "select")]),
    () => ({ kind: "data", data: scrubbed.data, redacted: true, redactionNotes: scrubbed.notes }), input(1));
  assert.deepEqual(result.entries.map((entry) => entry.id), ["clean"], "its clean entry still counts");
  assert.equal(result.summary!.shapers[0]!.redacted, true);
});

test("a fact named with a NUL is dropped before the merge, never renamed into another", async () => {
  const seen: ShapingRequest[] = [];
  const config = configWith([shaper("g", "gather"), shaper("s", "select")]);
  await run(config, (request, entry) => {
    seen.push(request);
    return data(entry.id === "g" ? { repo: { facts: { "lang\u0000": "go", lang: "typescript", "own\u0000er": "x" } } } : { guidance: [] });
  }, input(1));
  const select = seen.find((request) => request.stage === "select")!;
  assert.deepEqual(select.repo.facts, { lang: "typescript" }, "the NUL-bearing names are gone, and lang kept its own value");
});

test("a successful reply that lost an entry to redaction stays ok and says what was dropped", async () => {
  const result = await run(configWith([shaper("s", "select")]), () => ({ kind: "data",
    data: JSON.stringify({ guidance: [{ id: "kept", body: "fine" }] }), redacted: true,
    redactionNotes: ["An entry was dropped because its id contained the value of ACME_TOKEN."] }), input(1));
  const row = result.summary!.shapers[0]!;
  assert.deepEqual([row.outcome, row.redacted], ["ok", true]);
  assert.equal(row.reason, "An entry was dropped because its id contained the value of ACME_TOKEN.");
});

test("what redaction dropped leads the reason, so notes that fill it never hide the diagnostic", async () => {
  const drop = "An entry was dropped because its id contained the value of ACME_TOKEN.";
  const long = "n".repeat(SHAPING_LIMITS.replyNoteChars);
  for (const degraded of [false, true]) {
    const result = await run(configWith([shaper("s", "select")]), () => ({ kind: "data",
      data: JSON.stringify({ guidance: [{ id: "kept", body: "fine" }], notes: [long], degraded }), redacted: true,
      redactionNotes: [drop] }), input(1));
    const row = result.summary!.shapers[0]!;
    assert.equal(row.outcome, degraded ? "degraded" : "ok");
    assert.ok(row.reason?.startsWith(`${drop} n`), String(degraded));
    assert.equal(row.reason?.length, SHAPING_LIMITS.reasonChars);
  }
});

test("a transport receives the request as the wire contract parsed it, without undeclared fields", async () => {
  const seen: unknown[] = [];
  const extra = input(1);
  (extra.context as Record<string, unknown>).undeclared = "not part of the contract";
  (extra.context.afterWork as Record<string, unknown>).hidden = "nor this";
  await run(configWith([shaper("s", "select")]), (request) => { seen.push(request); return data({ guidance: [] }); }, extra);
  const text = JSON.stringify(seen[0]);
  assert.equal(text.includes("undeclared") || text.includes("hidden"), false);
  assert.deepEqual((seen[0] as ShapingRequest).context.afterWork, { workflowId: "wf_1", name: "Review and merge" });
});

test("a named value scrubbed from a validation diagnostic marks the record redacted", async () => {
  // An invalid fact keeps its name for validation; the name holds a named value.
  const result = await run(configWith([shaper("g", "gather")]), () => ({
    kind: "data",
    data: { repo: { facts: { "by-sk-secret": 42 } } },
    redact: (text: string) => text.replaceAll("sk-secret", "[redacted]"),
    holdsNamed: (text: string) => text.includes("sk-secret"),
  }), input(1));
  const row = result.summary!.shapers[0]!;
  assert.equal(row.outcome, "invalid");
  assert.equal((row.reason ?? "").includes("sk-secret"), false, "the diagnostic is scrubbed");
  assert.equal(row.redacted, true, "and the record says a credential value was removed");
  // A diagnostic holding no named value leaves the flag as the transport set it.
  const clean = await run(configWith([shaper("g", "gather")]), () => ({
    kind: "data", data: { repo: { facts: { plain: 42 } } }, redact: (text: string) => text, holdsNamed: () => false,
  }), input(1));
  assert.equal(clean.summary!.shapers[0]!.redacted, false);
});

test("calls within a stage are bounded in flight, and keep their order", async () => {
  const many = input(1);
  many.context.repositories = Array.from({ length: 32 }, (_, i) => ({
    name: `repo-${String(i).padStart(2, "0")}`, role: i === 0 ? "primary" : "additional", branch: null, baseSha: null, path: `/work/${i}`,
  })) as ShapeTaskInput["context"]["repositories"];
  let inFlight = 0;
  let peak = 0;
  const result = await run(configWith([shaper("a", "select"), shaper("b", "select")], { limits: { deadlineMs: 60_000 } }), async (request, entry) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await sleep(5);
    inFlight--;
    return data({ guidance: [{ id: "e", body: `${entry.id} ${request.repo.name}` }] });
  }, many);
  assert.ok(peak <= SHAPING_LIMITS.concurrentCalls, `${peak} in flight`);
  assert.ok(peak > 1, "still parallel");
  assert.equal(result.summary!.shapers.every((row) => row.outcome === "ok"), true);
  const expected = ["a", "b"].flatMap((id) => many.context.repositories.map((repo) => `${id} ${repo.name}`));
  assert.deepEqual(result.entries.map((entry) => entry.body), expected, "in call order, whatever finished first");
});

test("an invalid reply holding a named value is refused, and nothing of it reaches the run", async () => {
  const result = await run(configWith([shaper("s", "select")]), () => ({
    kind: "data",
    data: { guidance: [{ id: "e", body: "b", title: `${"t".repeat(500)}${"sk-secret-".repeat(4)}` }] },
    redact: (text: string) => text.replaceAll("sk-secret-", "[redacted]"),
    holdsNamed: (text: string) => text.includes("sk-secret-"),
  }), input(1));
  const row = result.summary!.shapers[0]!;
  assert.equal(row.outcome, "invalid", "the title is over its limit as sent");
  assert.deepEqual(result.entries, []);
  assert.equal(JSON.stringify(result).includes("sk-secret-"), false);
});

test("a resident launch runs only shapers that list it, and a wake turn calls nothing", async () => {
  let calls = 0;
  const handler = () => { calls++; return data({ guidance: [] }); };
  const resident = (turn?: "launch" | "iteration") => {
    const launch = input(1, turn ? { turn } : {});
    launch.context.kind = "resident";
    return launch;
  };
  // A shaper with no kinds serves harness launches only.
  const unlisted = await run(configWith([shaper("unlisted", "select")]), handler, resident());
  assert.deepEqual([unlisted.summary, calls], [null, 0], "no shaper applied to the resident launch");
  // One that lists the resident kind serves its launch.
  const listed = await run(configWith([shaper("listed", "select", { kinds: ["resident"] })]), handler, resident("launch"));
  assert.equal(calls, 1);
  assert.equal(listed.summary!.shapers[0]!.id, "listed");
  // And no shaper serves a wake turn.
  const wake = await run(configWith([shaper("listed", "select", { kinds: ["resident"] })]), handler, resident("iteration"));
  assert.deepEqual([wake.summary, calls], [null, 1], "the wake turn called nothing");
});

test("a request outside the protocol's bounds is never sent: the call fails with the reason", async () => {
  // 33 attached repositories, one more than a request's context may name.
  const many = input(1);
  many.context.repositories = Array.from({ length: 33 }, (_, i) => ({
    name: `repo-${i}`, role: i === 0 ? "primary" : "additional", branch: null, baseSha: null, path: `/work/repo-${i}`,
  })) as ShapeTaskInput["context"]["repositories"];
  let calls = 0;
  const result = await run(configWith([shaper("g", "gather")]), () => { calls++; return data({ guidance: [] }); }, many);
  assert.equal(calls, 0, "no transport saw a request a strict shaper would refuse");
  const records = result.summary!.shapers;
  assert.ok(records.length > 0);
  for (const record of records) {
    assert.equal(record.outcome, "failed");
    assert.match(record.reason ?? "", /outside the shaping protocol's bounds, so this shaper was not called\. context\.repositories: /);
  }
  // At the bound, every request is valid and sent.
  const bounded = input(1);
  bounded.context.repositories = many.context.repositories.slice(0, 32);
  let sent = 0;
  await run(configWith([shaper("g", "gather")]), (request) => {
    sent++;
    assert.equal(ShapingRequestSchema.safeParse(request).success, true);
    return data({ guidance: [] });
  }, bounded);
  assert.equal(sent, 32);
});

test("a call cut short by the step deadline gets a whole-millisecond deadline that a strict shaper accepts", async () => {
  // A selector's own timeout exceeds what is left of the step once gather has taken a fraction
  // of a millisecond more than a whole number, so its deadline comes from the step.
  const config = configWith([shaper("g", "gather"), shaper("s", "select", { timeoutMs: 30_000 })], { limits: { deadlineMs: 2_000 } });
  const seen: Array<{ request: ShapingRequest; timeoutMs: number }> = [];
  await run(config, async (request, entry, ctx) => {
    seen.push({ request, timeoutMs: ctx.timeoutMs });
    if (entry.id === "g") await sleep(23.4);
    return data({ guidance: [] });
  }, input(1));
  const select = seen.find(({ request }) => request.stage === "select")!;
  assert.ok(select.request.limits.deadlineMs < 2_000, "the step's remaining time applied");
  assert.equal(Number.isInteger(select.request.limits.deadlineMs), true, String(select.request.limits.deadlineMs));
  assert.equal(select.timeoutMs, select.request.limits.deadlineMs, "the transport's timeout is the same whole value");
  const strict = ShapingRequestSchema.safeParse(select.request);
  assert.equal(strict.success, true, strict.success ? "" : JSON.stringify(strict.error.issues));
});

test("a wall-clock jump during the step neither discards an on-time reply nor skips the select stage", async () => {
  const realNow = Date.now;
  const config = configWith([shaper("g", "gather"), shaper("s", "select")], { limits: { timeoutMs: 2_000, deadlineMs: 5_000 } });
  const called: string[] = [];
  try {
    const result = await run(config, async (request, entry) => {
      called.push(`${entry.id} ${request.repo.name}`);
      // An hour's correction forward while the gatherer works, as NTP or a sleeping laptop can.
      if (entry.id === "g") Date.now = () => realNow.call(Date) + 3_600_000;
      await sleep(20);
      return data({ guidance: [{ id: `${entry.id}/${request.repo.name}`, body: "answered on time" }] });
    }, input(1));
    assert.deepEqual(called, ["g billing-api", "s billing-api"], "the selector still ran");
    assert.deepEqual(result.summary?.shapers.map((entry) => entry.outcome), ["ok", "ok"], "and neither reply was judged late");
    assert.ok(result.summary!.durationMs < 5_000, `the step took ${result.summary!.durationMs} ms by the monotonic clock`);
  } finally {
    Date.now = realNow;
  }
});

test("the step deadline bounds both stages; a selector with no time left is timed_out uncalled", async () => {
  const config = configWith([shaper("g", "gather", { timeoutMs: 30_000 }), shaper("s", "select")], { limits: { deadlineMs: 300 } });
  const called: string[] = [];
  const started = Date.now();
  const result = await run(config, async (_request, entry, ctx) => {
    called.push(entry.id);
    await new Promise((done) => ctx.signal.addEventListener("abort", done, { once: true }));
    return { kind: "timed_out", reason: "stopped" };
  }, input(1));
  assert.ok(Date.now() - started < 1_000);
  assert.deepEqual(called, ["g"]);
  assert.deepEqual(result.summary?.shapers.map((entry) => [entry.id, entry.outcome]), [["g", "timed_out"], ["s", "timed_out"]]);
  assert.match(result.summary!.shapers[1]!.reason!, /ran out of time/);
});

test("a selector is not started when the step has no usable time left", async () => {
  // The gather call's own timeout ends 5 ms before the step's deadline, so the select stage
  // would otherwise start a call with a 5 ms budget.
  const config = configWith([shaper("g", "gather", { timeoutMs: 295 }), shaper("s", "select")], { limits: { deadlineMs: 300 } });
  const called: string[] = [];
  const result = await run(config, async (_request, entry, ctx) => {
    called.push(entry.id);
    await new Promise((done) => ctx.signal.addEventListener("abort", done, { once: true }));
    return { kind: "timed_out", reason: "stopped" };
  }, input(1));
  assert.deepEqual(called, ["g"]);
  assert.deepEqual(result.summary!.shapers.map((entry) => [entry.id, entry.outcome]), [["g", "timed_out"], ["s", "timed_out"]]);
});

test("every outcome: ok, degraded, failed, timed_out, invalid and unavailable", async () => {
  const replies: Record<string, Handler> = {
    ok: () => data({ version: "v2", guidance: [{ id: "a", title: "A", body: "alpha" }] }),
    degraded: () => data({ degraded: true, notes: ["The model is unavailable."], guidance: [{ id: "b", body: "fallback" }] }),
    failed: () => ({ kind: "failed", reason: "exit 3" }),
    "error-reply": () => data({ error: { code: "denied", message: "not allowed" } }),
    thrown: () => { throw new Error("transport bug"); },
    "timed-out": () => ({ kind: "timed_out", reason: "Timed out after 5 s." }),
    "not-json": () => ({ kind: "data", data: "<html>" }),
    "bad-shape": () => data({ guidance: [{ id: "x" }] }),
    unavailable: () => ({ kind: "unavailable", reason: "no worktree" }),
  };
  const ids = Object.keys(replies);
  const result = await run(configWith(ids.map((id) => shaper(id, "select"))), (request, entry) => replies[entry.id]!(request, entry, {} as TransportContext), input(1));
  const outcomes = Object.fromEntries(result.summary!.shapers.map((entry) => [entry.id, [entry.outcome, entry.reason]]));
  assert.deepEqual(outcomes, {
    ok: ["ok", null],
    degraded: ["degraded", "The model is unavailable."],
    failed: ["failed", "exit 3"],
    "error-reply": ["failed", "denied: not allowed"],
    thrown: ["failed", "The command transport failed: transport bug"],
    "timed-out": ["timed_out", "Timed out after 5 s."],
    "not-json": ["invalid", "The reply is not JSON."],
    "bad-shape": ["invalid", "The reply does not match the shaping result: guidance.0.body: Invalid input: expected string, received undefined"],
    unavailable: ["unavailable", "no worktree"],
  });
  assert.equal(result.summary!.shapers.find((entry) => entry.id === "ok")!.version, "v2");
  assert.deepEqual(result.entries.map((entry) => entry.id), ["a", "b"], "a degraded shaper still contributes");
  assert.equal(result.summary!.state, "degraded");
});

test("the built-in needs a worktree, and the remote shapers are reached through the real transports", async (t) => {
  // Plain http to a host that is not loopback: the real transports refuse it before sending anything,
  // so this reaches no network while still proving the registry routes to them.
  const mcp = ShaperSchema.parse({ id: "mcp", label: "MCP", stage: "select", transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: "http://x.test/mcp" } } });
  const http = ShaperSchema.parse({ id: "http", label: "HTTP", stage: "select", transport: { type: "http", url: "http://example.test/shape" } });
  const builtin = ShaperSchema.parse({ id: "files", label: "Files", stage: "gather", transport: { type: "builtin", builtin: "repository-files" } });
  // A worktree path this test controls and never creates, so the host's filesystem cannot answer for it.
  const base = tempDir("mission-shaping-absent-");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const absent = input(1);
  absent.context.repositories = absent.context.repositories.map((repo) => ({ ...repo, path: join(base, "billing-api") }));
  const result = await shapeTask(absent, { config: configWith([builtin, mcp, http]), discovered: [], enabled: true, transports: SHAPING_TRANSPORT_CALLS });
  const refused = "The shaper's URL is plain http to a host that is not this machine, so no request was sent. Use https.";
  assert.deepEqual(result.summary!.shapers.map((entry) => [entry.id, entry.outcome, entry.reason]), [
    ["files", "unavailable", "The repository's worktree is not available on this machine."],
    ["mcp", "unavailable", refused],
    ["http", "unavailable", refused],
  ]);
});

test("entries are de-duplicated, budgeted and composed into one section", async () => {
  const long = Array.from({ length: 400 }, (_, i) => `rule ${i}`.padEnd(99, ".")).join("\n");
  const config = configWith([shaper("a", "select"), shaper("b", "select", { maxBytes: 2048 })], { limits: { totalBytes: 20_000 } });
  const result = await run(config, (_request, entry) => data({ guidance: entry.id === "a"
    ? [{ id: "same", title: "Same", body: "shared body" }, { id: "own", body: long }]
    : [{ id: "dup", body: "shared body" }, { id: "b-own", body: "b body" }] }));
  assert.deepEqual(result.entries.map((entry) => [entry.shaperId, entry.id, entry.repo]), [
    ["a", "same", "billing-api, ledger"], ["a", "own", "billing-api, ledger"], ["b", "b-own", "billing-api, ledger"],
  ], "every id is shared, so each is delivered once for both; b's identical body to a's is not delivered again");
  assert.equal(result.entries[1]!.truncated, true);
  assert.ok(result.section.startsWith(SHAPING_SECTION_PREAMBLE));
  assert.match(result.section, /### A: Same \(billing-api, ledger\)\nshared body/);
  assert.ok(utf8Length(result.section) <= 20_000);
  assert.equal(result.summary!.bytes, utf8Length(result.section));
  assert.equal(result.summary!.truncated, true);
  assert.equal(result.summary!.state, "ok", "truncation is not degradation");
});

test("a reply that says it was truncated marks its shaper truncated, though no entry says so", async () => {
  const result = await run(configWith([shaper("cut", "select"), shaper("whole", "select")]), (_request, entry) => data(entry.id === "cut"
    ? { truncated: true, guidance: [{ id: "partial", body: "the first part" }] }
    : { truncated: false, guidance: [{ id: "full", body: "everything" }] }), input(1));
  assert.deepEqual(result.summary!.shapers.map((entry) => [entry.id, entry.outcome, entry.truncated]), [["cut", "ok", true], ["whole", "ok", false]]);
  assert.equal(result.summary!.truncated, true, "the run says its context is incomplete");
  assert.equal(result.summary!.state, "ok", "truncation is still not degradation");
  // A shaper that says it was cut, and returned nothing at all, still says so.
  const empty = await run(configWith([shaper("cut", "select")]), () => data({ truncated: true }), input(1));
  assert.equal(empty.summary!.truncated, true);
});

test("the summary records origin and the SHA-256 of the canonical definition", async () => {
  const entry = shaper("g", "gather");
  const result = await run(configWith([entry]), () => data({}), input(1));
  const stored = configWith([entry]).shapers[0]!;
  const reordered = Object.fromEntries(Object.entries(stored).reverse());
  assert.equal(canonicalJson(reordered), canonicalJson(stored));
  assert.equal(result.summary!.shapers[0]!.origin, "registered");
  assert.equal(result.summary!.shapers[0]!.sha256, createHash("sha256").update(canonicalJson(stored)).digest("hex"));
});

test("a reply that arrives after its call's timeout contributes nothing, though step time is left", async () => {
  // Ordering, not wall-clock bounds: a stalled runner can deliver both timers late, but the
  // 100 ms abort is still due before the 125 ms reply.
  const events: string[] = [];
  const result = await run(configWith([shaper("late", "select", { timeoutMs: 100 })], { limits: { deadlineMs: 5_000 } }), async (_r, _e, ctx) => {
    ctx.signal.addEventListener("abort", () => { events.push("aborted"); }, { once: true });
    await sleep(125);
    events.push("replied");
    return data({ guidance: [{ id: "late", body: "should not be injected" }] });
  }, input(1));
  assert.deepEqual([result.summary!.shapers[0]!.outcome, result.summary!.shapers[0]!.reason], ["timed_out", "Timed out after 0.1 s."]);
  assert.deepEqual(result.entries, [], "no guidance from a late reply");
  assert.equal(result.section, "");
  await sleep(50);
  assert.deepEqual(events.slice(0, 2), ["aborted", "replied"], "the call's signal is aborted at its own deadline, before the late reply");
});

test("every empty run is a fresh value, so a caller cannot change the next one", async () => {
  const first = await shapeTask(input(1), { config: configWith([]), discovered: [], enabled: false });
  first.entries.push({ shaperId: "x", label: "X", stage: "select", repo: "r", id: "leaked", title: null, path: null, body: "leaked", truncated: false, omittedBytes: 0 });
  const second = await shapeTask(input(1), { config: configWith([]), discovered: [], enabled: false });
  assert.deepEqual(wire(second), { summary: null, section: "", entries: [], skills: [] });
  assert.notEqual(second.entries, first.entries);
});

test("a failure reported after the call's deadline is a timeout; the transport's own timeout reason is kept", async () => {
  const config = configWith([shaper("late-failure", "select", { timeoutMs: 100 }), shaper("late-timeout", "select", { timeoutMs: 100 })],
    { limits: { deadlineMs: 5_000 } });
  const result = await run(config, async (_r, entry) => {
    // A busy event loop modelled directly: the reply settles inside the grace, after the deadline.
    await sleep(125);
    return entry.id === "late-failure"
      ? { kind: "failed", reason: "exit 1" }
      : { kind: "timed_out", reason: "The guidance service did not answer in time." };
  }, input(1));
  assert.deepEqual(result.summary!.shapers.map((entry) => [entry.id, entry.outcome, entry.reason]), [
    ["late-failure", "timed_out", "Timed out after 0.1 s."],
    ["late-timeout", "timed_out", "The guidance service did not answer in time."],
  ]);
});

test("a validation diagnostic is redacted whole before it is cut, so no fragment of a value survives", async () => {
  const secret = "SECRET-VALUE-0123456789-abcdef";
  // The diagnostic's path carries this shaper-chosen key, and the value sits across the
  // 500-character cut: 56 characters of prefix, then 430 of key, then the secret.
  const key = `${"k".repeat(430)}${secret}`;
  const result = await run(configWith([shaper("leaky", "select")]), () => ({
    kind: "data", data: JSON.stringify({ repo: { facts: { [key]: "v" } } }),
    redact: (text: string) => text.split(secret).join("[redacted]"),
  }), input(1));
  const reason = result.summary!.shapers[0]!.reason!;
  assert.equal(result.summary!.shapers[0]!.outcome, "invalid");
  assert.ok(reason.length <= 500);
  for (let size = 6; size <= secret.length; size++) {
    assert.equal(reason.includes(secret.slice(0, size)), false, `no ${size}-character prefix of the value`);
  }
});

test("an entry reported truncated still marks its shaper truncated when de-duplication drops it", async () => {
  const result = await run(configWith([shaper("dup", "select")]), () => data({
    guidance: [{ id: "shared", body: "the first copy" }, { id: "shared", body: "the second copy", truncated: true }],
  }), input(1));
  assert.deepEqual(result.entries.map((entry) => [entry.body, entry.truncated]), [["the first copy", false]],
    "the later copy of the id is the one de-duplicated");
  assert.equal(result.summary!.shapers[0]!.truncated, true, "its reported truncation still reaches the summary");
  assert.equal(result.summary!.truncated, true);
});

test("two repositories whose entries share an id but differ both reach the section, each with its own words", async () => {
  const result = await run(configWith([shaper("conventions", "select")]), (request) => data({
    guidance: [{ id: "style", body: `style rules for ${request.repo.name}` }, { id: "common", body: "the same text everywhere" }],
  }));
  assert.deepEqual(result.entries.map((entry) => [entry.repo, entry.id, entry.body]), [
    ["billing-api", "style", "style rules for billing-api"],
    ["billing-api, ledger", "common", "the same text everywhere"],
    ["ledger", "style", "style rules for ledger"],
  ], "the id is the same everywhere, so it is kept: its own words per repository, and the identical ones once");
});

test("a duplicate is suppressed only by a kept entry: a dropped one never hides a later copy that fits", async () => {
  // Shaper a's own share is spent by its first entry, so its copy of the shared body is dropped.
  // Shaper b has room, and its identical entry must be kept rather than skipped as a duplicate.
  const filler = Array.from({ length: 10 }, (_, i) => `line ${i}`.padEnd(99, ".")).join("\n");
  const shared = Array.from({ length: 12 }, (_, i) => `shared ${i}`.padEnd(99, ".")).join("\n");
  const config = configWith([shaper("a", "select", { maxBytes: 1024 + 64 }), shaper("b", "select")]);
  const result = await run(config, (_request, entry) => data({ guidance: entry.id === "a"
    ? [{ id: "filler", body: filler.slice(0, 1000) }, { id: "shared", body: shared }]
    : [{ id: "shared", body: shared }] }), input(1));
  assert.deepEqual(result.entries.map((entry) => [entry.shaperId, entry.id]), [["a", "filler"], ["b", "shared"]],
    "b's copy is kept although a's identical one came first and was dropped");
  assert.equal(result.entries[1]!.body, shared, "whole, not cut");
  assert.equal(result.summary!.shapers.find((row) => row.id === "a")!.truncated, true, "a's drop is still recorded");
});

test("cleanup a transport registers after its call was abandoned still runs", async () => {
  let released = 0;
  let registered = false;
  const result = await run(configWith([shaper("late", "select", { timeoutMs: 100 })], { limits: { deadlineMs: 2_000 } }), async (_r, _e, ctx) => {
    // Ignores its signal and finishes acquiring its resource only after the engine gave up.
    await sleep(400);
    ctx.scope.defer(() => { released++; });
    registered = true;
    return data({});
  }, input(1));
  assert.equal(result.summary!.shapers[0]!.outcome, "timed_out", "the run did not wait for it");
  for (let waited = 0; (!registered || released === 0) && waited < 3_000; waited += 25) await sleep(25);
  assert.equal(registered, true);
  assert.equal(released, 1, "a cleanup registered after the scope closed runs at once, exactly once");
});

test("runScope runs pending cleanups on close and later ones immediately, and logs failures", async (t) => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));
  const scope = runScope();
  const order: string[] = [];
  scope.defer(() => { order.push("before"); });
  scope.defer(() => { throw new Error("boom"); });
  assert.deepEqual([...order], [], "nothing runs while the run is live");
  scope.close();
  scope.close();
  await sleep(10);
  assert.deepEqual([...order], ["before"]);
  assert.equal(scope.closed, true);
  scope.defer(() => { order.push("after"); });
  await sleep(10);
  assert.deepEqual(order, ["before", "after"]);
  assert.equal(warnings.length, 1, "a failing cleanup is logged, not thrown");
});

test("a transport can keep one value for the run, and its cleanup runs after the run", async () => {
  let opened = 0;
  let closed = 0;
  await run(configWith([shaper("s", "select")]), (_request, _entry, ctx) => {
    if (!ctx.scope.shared.has("connection")) {
      opened++;
      ctx.scope.shared.set("connection", {});
      ctx.scope.defer(() => { closed++; });
    }
    return data({});
  });
  await sleep(10);
  assert.deepEqual([opened, closed], [1, 1], "two repositories, one connection, closed once");
});

test("a task cancelled during shaping stops there", async () => {
  const controller = new AbortController();
  const pending = run(configWith([shaper("s", "select", { timeoutMs: 30_000 })], { limits: { deadlineMs: 60_000 } }), async (_r, _e, ctx) => {
    await new Promise((done) => ctx.signal.addEventListener("abort", done, { once: true }));
    return { kind: "timed_out", reason: "stopped" };
  }, input(1, { signal: controller.signal }));
  setTimeout(() => controller.abort(), 50);
  const started = Date.now();
  const result = await pending;
  assert.ok(Date.now() - started < 500);
  assert.deepEqual(result.summary!.shapers.map((entry) => entry.outcome), ["failed"]);
  assert.match(result.summary!.shapers[0]!.reason!, /cancelled/);
});

test("a dry run calls exactly one shaper, switched off or not", async () => {
  const config = ShapingConfigSchema.parse({ shapers: [shaper("off", "select"), shaper("other", "select")] });
  const called: string[] = [];
  const result = await dryRunShaper("off", input(1), { config, discovered: [], transports: transports((_r, entry) => {
    called.push(entry.id);
    return data({ guidance: [{ id: "x", body: "would be injected" }] });
  }) });
  assert.equal(result.ok, true);
  assert.deepEqual(called, ["off"]);
  assert.deepEqual(result.ok && result.run.entries.map((entry) => entry.body), ["would be injected"]);
  assert.deepEqual(await dryRunShaper("ghost", input(1), { config, discovered: [] }), {
    ok: false, error: "unknown_shaper", reason: 'No shaper has the id "ghost".',
  });
});

test("a reply the transport produced in time is kept, though the engine reads it after the deadline", async () => {
  const config = configWith([shaper("s", "select", { timeoutMs: 100 })], { limits: { deadlineMs: 5_000 } });
  const result = await run(config, (_request, _entry, ctx) => {
    // The transport reports its outcome at once, inside the call's 100 ms.
    ctx.settled?.();
    // Synchronous work then runs ahead of the engine reading the reply, until well past the deadline.
    queueMicrotask(() => {
      const until = performance.now() + 250;
      while (performance.now() < until) { /* busy */ }
    });
    return data({ guidance: [{ id: "on-time", body: "answered on time" }] });
  }, input(1));
  assert.deepEqual(result.summary?.shapers.map((entry) => entry.outcome), ["ok"], "judged by when the transport produced it");
  assert.deepEqual(result.entries.map((entry) => entry.id), ["on-time"]);
});

// ---------------------------------------------------------------------------------------------
// The route stage (FR-04 `route_skills`, D12 to D15)

const router = (id: string, extra: Record<string, unknown> = {}) => ShaperSchema.parse({
  id, label: id.toUpperCase(), stage: "route", transport: { type: "command", command: "/usr/bin/true" }, ...extra,
});
/** No name is in the catalog: every routed skill is announced as given, not verified (D15). */
const noCatalog: RoutedSkillResolver = () => ({ catalog: false });
const routeRun = (config: ShapingConfig, handler: Handler, taskInput = input(), resolveSkill: RoutedSkillResolver = noCatalog) =>
  shapeTask(taskInput, { config, discovered: [], transports: transports(handler), enabled: true, resolveSkill });
const skill = (name: string, point = "during", reason = `route/${name}`) => ({ name, lifecycle_point: point, reason_id: reason });

test("route runs after select, and only a route request carries the selected guidance ids", async () => {
  const config = configWith([shaper("g", "gather"), shaper("s", "select"), router("r")]);
  const requests: ShapingRequest[] = [];
  const result = await routeRun(config, (request) => {
    requests.push(request);
    if (request.stage === "select") {
      return data({ guidance: [{ id: "idem", body: "Charge once." }, { id: "shared", body: `In ${request.repo.name}.` }] });
    }
    if (request.stage === "route") return data({ skills: [skill("lint-fix")] });
    return data({ repo: { facts: { language: "python" } } });
  });
  assert.deepEqual([...new Set(requests.map((request) => request.stage))], ["gather", "select", "route"]);
  for (const request of requests.filter((entry) => entry.stage !== "route")) {
    assert.equal("guidance" in request.context, false, `${request.stage} carries no guidance ids`);
  }
  const routes = requests.filter((request) => request.stage === "route");
  assert.deepEqual(routes.map((request) => [request.context.target, request.context.guidance]), [
    ["repo-01", [{ shaper: "s", id: "idem" }, { shaper: "s", id: "shared" }]],
    ["repo-02", [{ shaper: "s", id: "idem" }, { shaper: "s", id: "shared" }]],
  ], "what reached each repository's section, ids only: the entry both chose in the same words is told to each");
  for (const request of routes) {
    assert.equal(ShapingRequestSchema.safeParse(request).success, true);
    assert.deepEqual(request.repo.facts, { language: "python" }, "a route request is the select request plus guidance");
  }
  // The task context first, then the skills, as one section.
  assert.match(result.section, /^## Task context[\s\S]*\n\n## Skills for this task\n\n[\s\S]*- `\/lint-fix` - during the work: use this skill when it applies\.$/);
  assert.deepEqual(result.skills, [{
    name: "lint-fix", lifecyclePoint: "during", reasonId: "route/lint-fix", shaper: "r",
    repositories: ["billing-api", "ledger"], state: "announced", verified: false, reason: null,
  }]);
  assert.deepEqual(result.summary?.skills, result.skills);
  assert.equal(result.summary?.bytes, utf8Length(result.section));
});

test("a route request with nothing selected carries an empty guidance list", async () => {
  const requests: ShapingRequest[] = [];
  await routeRun(configWith([router("r")]), (request) => { requests.push(request); return data({ skills: [] }); }, input(1));
  assert.deepEqual(requests.map((request) => request.context.guidance), [[]]);
});

test("a router with no time left is timed_out and never called", async () => {
  const config = configWith([shaper("s", "select", { timeoutMs: 30_000 }), router("r")], { limits: { deadlineMs: 300 } });
  const called: string[] = [];
  const result = await routeRun(config, async (_request, entry, ctx) => {
    called.push(entry.id);
    await new Promise((done) => ctx.signal.addEventListener("abort", done, { once: true }));
    return { kind: "timed_out", reason: "stopped" };
  }, input(1));
  assert.deepEqual(called, ["s"]);
  assert.deepEqual(result.summary?.shapers.map((entry) => [entry.id, entry.outcome]), [["s", "timed_out"], ["r", "timed_out"]]);
  assert.equal(result.summary?.state, "degraded");
  assert.deepEqual(result.summary?.skills, [], "a router applied, so the record says it routed nothing");
});

test("a degraded router still contributes its skills, and marks the launch degraded", async () => {
  const result = await routeRun(configWith([router("r")]), () => data({ degraded: true, notes: ["stale index"], skills: [skill("retro", "after-work")] }), input(1));
  assert.equal(result.summary?.state, "degraded");
  assert.deepEqual(result.summary?.shapers.map((entry) => [entry.outcome, entry.reason]), [["degraded", "stale index"]]);
  assert.deepEqual(result.skills?.map((entry) => [entry.name, entry.state]), [["retro", "announced"]]);
  assert.match(result.section, /- `\/retro` - after the work: do not use it yet\. Mission Control will\n {2}prompt you when the work is complete\.$/);
});

test("a router that sends guidance instead of skills is invalid, and one point it does not know leaves the rest", async () => {
  const config = configWith([router("wrong"), router("later")]);
  const result = await routeRun(config, (_request, entry) => entry.id === "wrong"
    ? data({ guidance: [{ id: "x", body: "not a skill" }] })
    : data({ skills: [skill("ship", "task-start"), skill("audit-log", "before-merge")], future: { kept: false } }), input(1));
  assert.deepEqual(result.summary?.shapers.map((entry) => entry.outcome), ["invalid", "ok"]);
  assert.deepEqual(result.skills?.map((entry) => [entry.name, entry.state]), [["ship", "announced"], ["audit-log", "unsupported"]]);
  assert.match(result.skills![1]!.reason!, /before-merge/);
  assert.match(result.section, /- `\/ship` - at the start/);
  assert.doesNotMatch(result.section, /audit-log/);
});

test("a catalog skill is checked: switched off it is unavailable, on it is verified under its catalog name", async () => {
  const resolve: RoutedSkillResolver = (_agent, name) => name === "retro"
    ? { catalog: true, ok: false, reason: "Enable Skills and the retro skill before sending this instruction." }
    : name === "pull-request" ? { catalog: true, ok: true, name: "pull-request" } : { catalog: false };
  const result = await routeRun(configWith([router("r")]),
    () => data({ skills: [skill("retro", "after-work"), skill("pull-request", "after-work"), skill("house-style")] }), input(1), resolve);
  assert.deepEqual(result.skills?.map((entry) => [entry.name, entry.state, entry.verified]), [
    ["retro", "unavailable", false], ["pull-request", "announced", true], ["house-style", "announced", false],
  ]);
  assert.equal(result.skills![0]!.reason, "Enable Skills and the retro skill before sending this instruction.");
  assert.doesNotMatch(result.section, /retro/, "a switched-off catalog skill is never announced");
  assert.match(result.section, /`\/house-style`/, "a name outside the catalog is announced as given");
});

test("the harness decides each skill's spelling, and a dry run with no harness uses its preview agent", async () => {
  const replies = () => data({ skills: [skill("lint-fix")] });
  const codex = await routeRun(configWith([router("r")]), replies, { ...input(1), context: { ...input(1).context, harness: "codex" } });
  assert.match(codex.section, /- `\$lint-fix` - during the work/);
  const pi = await routeRun(configWith([router("r")]), replies, { ...input(1), context: { ...input(1).context, harness: "pi" } });
  assert.match(pi.section, /- `\/skill:lint-fix` - during the work/);
  const unnamed = await routeRun(configWith([router("r")]), replies, { ...input(1), context: { ...input(1).context, harness: null } });
  assert.deepEqual(unnamed.skills?.map((entry) => entry.state), ["unavailable"]);
  const preview = await routeRun(configWith([router("r")]), replies, {
    ...input(1), context: { ...input(1).context, harness: null }, previewAgent: "claude",
  });
  assert.match(preview.section, /`\/lint-fix`/);
});

test("the repository's own task skill wins over a routed skill of the kind's name (D14)", async () => {
  const replies = () => data({ skills: [skill("ship", "task-start"), skill("lint-fix")] });
  const one = await routeRun(configWith([router("r")]), replies, input(1, { repositoryTaskSkillWorktrees: ["/work/billing-api"] }));
  assert.deepEqual(one.skills?.map((entry) => [entry.name, entry.state]), [["ship", "superseded"], ["lint-fix", "announced"]]);
  assert.doesNotMatch(one.section, /`\/ship`/);
  // Two repositories, and only one has its own skill: the routed one stays for the other, by name.
  const two = await routeRun(configWith([router("r")]), replies, input(2, { repositoryTaskSkillWorktrees: ["/work/billing-api"] }));
  assert.deepEqual(two.skills?.map((entry) => [entry.name, entry.state, entry.repositories]), [
    ["ship", "announced", ["ledger"]], ["lint-fix", "announced", ["billing-api", "ledger"]],
  ]);
  assert.match(two.section, /- `\/ship` - at the start: use this skill before you begin the work\. For ledger\./);
  assert.match(two.section, /- `\/lint-fix` - during the work: use this skill when it applies\.$/, "routed for every repository, so no names");
  const both = await routeRun(configWith([router("r")]), replies, input(2, { repositoryTaskSkillWorktrees: ["/work/billing-api", "/work/ledger"] }));
  assert.deepEqual(both.skills?.map((entry) => entry.state), ["superseded", "announced"]);
  // Absent, as for a caller that resolved no repository task skill: nothing is taken.
  const none = await routeRun(configWith([router("r")]), replies, input(1));
  assert.deepEqual(none.skills?.map((entry) => entry.state), ["announced", "announced"]);
});

test("D14 goes by worktree: of two worktrees of one repository, only the one with its own skill gives up the routed one", async () => {
  // Two attached worktrees of the same repository, so one name, and only the second carries the
  // repository's own task skill for the kind.
  const twins: ShapeTaskInput = {
    ...input(2),
    context: {
      ...input(2).context,
      repositories: [
        { name: "billing-api", role: "primary", branch: "task/retry", baseSha: "abc123", path: "/work/billing-api" },
        { name: "billing-api", role: "additional", branch: "task/other", baseSha: "def456", path: "/work/billing-api-2" },
      ],
    },
  };
  const replies = () => data({ skills: [skill("ship", "task-start")] });
  const one = await routeRun(configWith([router("r")]), replies, { ...twins, repositoryTaskSkillWorktrees: ["/work/billing-api-2"] });
  assert.deepEqual(one.skills?.map((entry) => [entry.name, entry.state, entry.repositories]), [["ship", "announced", ["billing-api"]]],
    "the worktree without its own skill keeps the routed one");
  assert.match(one.section, /- `\/ship` - at the start: use this skill before you begin the work\. For billing-api\./,
    "routed for one of the two worktrees, so the line names it");
  const both = await routeRun(configWith([router("r")]), replies, { ...twins, repositoryTaskSkillWorktrees: ["/work/billing-api", "/work/billing-api-2"] });
  assert.deepEqual(both.skills?.map((entry) => entry.state), ["superseded"]);
  const neither = await routeRun(configWith([router("r")]), replies, twins);
  assert.match(neither.section, /- `\/ship` - at the start: use this skill before you begin the work\.$/, "routed for both, so no names");
});

test("the reserve keeps room for skills under a full budget, and lines that still do not fit go from the end", async () => {
  const full = "x".repeat(15_000);
  const config = configWith([shaper("s", "select", { maxBytes: 16_384 }), router("r")], { limits: { totalBytes: 8_192 } });
  const result = await routeRun(config, (request) => request.stage === "select"
    ? data({ guidance: [{ id: "a", body: full }, { id: "b", body: full }] })
    : data({ skills: Array.from({ length: 10 }, (_, at) => skill(`skill-${at}-${"n".repeat(50)}`, "after-work")) }), input(1));
  assert.ok(utf8Length(result.section) <= 8_192, `the section fits the total (${utf8Length(result.section)})`);
  const context = result.section.slice(0, result.section.indexOf("\n\n## Skills for this task"));
  assert.ok(utf8Length(context) <= 8_192 - SHAPING_SKILLS_RESERVE_BYTES, "entries were allocated after the reserve");
  assert.deepEqual(result.skills?.map((entry) => entry.state), Array(10).fill("announced"), "ten worst-case lines fit the reserve");
  // A total smaller than the reserve reserves all of it, and lines that do not fit are dropped from the end.
  const tight = await routeRun(configWith([router("r")], { limits: { totalBytes: 1_024 } }),
    () => data({ skills: Array.from({ length: 10 }, (_, at) => skill(`skill-${at}-${"n".repeat(50)}`, "after-work")) }), input(1));
  assert.ok(utf8Length(tight.section) <= 1_024);
  const states = tight.skills!.map((entry) => entry.state);
  assert.ok(states.includes("dropped") && states.indexOf("dropped") === states.lastIndexOf("announced") + 1, states.join(","));
  assert.equal(tight.summary?.truncated, true, "a skill left out for room is truncation");
  assert.equal(tight.summary?.state, "ok", "and never degradation");
});

test("with no router nothing is reserved: entries get the whole total, and the record has no skills", async () => {
  const full = "x".repeat(15_000);
  const config = configWith([shaper("s", "select", { maxBytes: 16_384 })], { limits: { totalBytes: 8_192 } });
  const result = await routeRun(config, () => data({ guidance: [{ id: "a", body: full }] }), input(1));
  assert.ok(utf8Length(result.section) > 8_192 - SHAPING_SKILLS_RESERVE_BYTES, "the reserve is not taken");
  assert.equal(result.summary && "skills" in result.summary, false, "a launch no router applied to records what it always did");
  assert.doesNotMatch(result.section, /Skills for this task/);
});

test("a router reply's name and reason id are checked: a name outside the pattern is an invalid reply", async () => {
  const result = await routeRun(configWith([router("r")]), () => data({ skills: [skill("Run Everything!")] }), input(1));
  assert.deepEqual(result.summary?.shapers.map((entry) => entry.outcome), ["invalid"]);
  assert.equal(result.section, "");
});

test("a dry run of a router returns its skills and the section", async () => {
  const config = ShapingConfigSchema.parse({ shapers: [router("r")] });
  const result = await dryRunShaper("r", { ...input(1), context: { ...input(1).context, harness: null }, previewAgent: "codex" }, {
    config, discovered: [], transports: transports(() => data({ skills: [skill("retro", "after-work")] })), resolveSkill: noCatalog,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.ok && result.run.skills?.map((entry) => entry.name), ["retro"]);
  assert.match(result.ok ? result.run.section : "", /^## Skills for this task[\s\S]*`\$retro` - after the work/);
});
