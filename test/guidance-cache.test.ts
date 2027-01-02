// The guidance cache's disk store and the pure snapshot merge: owner-only files, links and foreign
// permissions refused, corruption and tampering rejected, whole-snapshot eviction, and a reply
// merged only when every list agrees with its release.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { GUIDANCE_DISPATCH, GuidanceCoverageSchema, guidanceReleaseNewer } from "../src/shared/guidance-matching.ts";
import { guidanceCacheStore } from "../src/server/shaping/guidance/cache.ts";
import { capForRepository, mergeReply, nextRetry, planCall, resolveLocally, sha256Text, type GuidanceSnapshot } from "../src/server/shaping/guidance/snapshot.ts";
import { mcpToolArguments } from "../src/server/shaping/transports/mcp.ts";
import { SHAPING_PROTOCOL, TaskShapingSchema, type ShapingRequest } from "../src/shared/shaping.ts";
import { tempDir } from "./temp-root.mjs";

const KEY = "a".repeat(64);
const body = "Global rules.\n";
const coverage = (patch: Record<string, unknown> = {}) => GuidanceCoverageSchema.parse({
  schema: 1, catalog: "c", version: "v1.0.0", index_sha256: "b".repeat(64), scope: "s", started_at: "2026-12-28T09:00:00Z", expires_at: "2026-12-31T09:00:00Z",
  total: 3, complete: true, assessed: [{ at: "2026-12-28T09:00:00Z", yes: [1], no: [2] }], outstanding: [], task_outstanding: [], selected: [0, 1], withheld: [],
  rules: [], rules_omitted: 0, mapping: { from: 0, ids: ["global", "tech/go", "tech/java"], next: null }, mapping_from: 0, cursor: "x", ...patch,
});
const entries = [
  { id: "global", path: "global/guidance.md", body, truncated: false, ordinal: 0, sha256: sha256Text(body) },
  { id: "tech/go", path: "tech/go/guidance.md", body: "Go.\n", truncated: false, ordinal: 1, sha256: sha256Text("Go.\n") },
];
const NOW = Date.parse("2026-12-28T10:00:00Z");

function merged(): GuidanceSnapshot {
  const result = mergeReply({ coverage: coverage(), entries, resumed: null, decisions: {}, reviewedRelease: null, key: KEY, now: NOW });
  assert.ok(result.ok && result.snapshot);
  return result.snapshot;
}

test("a reply merges into a snapshot that answers a complete unconditional hit with no call", () => {
  const snapshot = merged();
  assert.deepEqual(snapshot.globals, [0]);
  assert.deepEqual(snapshot.unconditional, [1]);
  assert.equal(snapshot.deadline, Date.parse("2026-12-31T09:00:00Z"));
  const resolution = resolveLocally(snapshot, {});
  assert.deepEqual(resolution.deliverable.map((entry) => entry.id), ["global", "tech/go"]);
  assert.deepEqual(planCall(resolution, null, NOW), { call: false, backoff: false });
  // A saved yes for a node never qualified has an unknown task condition and no body: it is asked.
  assert.deepEqual(planCall(resolveLocally(snapshot, { "tech/java": true }), null, NOW), { call: true, why: "rule" });
  assert.deepEqual(resolveLocally(snapshot, { "tech/go": false }).deliverable.map((entry) => entry.id), ["global"]);
});

test("an incoherent reply is never merged", () => {
  const bad: Array<[string, Record<string, unknown>]> = [
    ["two results for one node", { assessed: [{ at: "2026-12-28T09:00:00Z", yes: [1], no: [1] }] }],
    ["an ordinal past the release", { selected: [0, 5] }],
    ["completeness that disagrees", { complete: false }],
    ["an outstanding node that has a result", { complete: false, outstanding: [[1, 2]] }],
    ["IDs out of catalog order", { mapping: { from: 0, ids: ["tech/go", "global", "tech/java"], next: null } }],
    ["a window that ends before it starts", { expires_at: "2026-12-27T09:00:00Z" }],
  ];
  for (const [what, patch] of bad) {
    const result = mergeReply({ coverage: coverage(patch), entries, resumed: null, decisions: {}, reviewedRelease: null, key: KEY, now: NOW });
    assert.equal(result.ok, false, what);
  }
  const wrongId = mergeReply({ coverage: coverage(), entries: [{ ...entries[0]!, id: "other" }], resumed: null, decisions: {}, reviewedRelease: null, key: KEY, now: NOW });
  assert.equal(wrongId.ok, false, "an entry whose ID disagrees with the map");
  const moved = mergeReply({ coverage: coverage({ version: "v2.0.0" }), entries, resumed: merged(), decisions: {}, reviewedRelease: null, key: KEY, now: NOW });
  assert.equal(moved.ok, false, "a resume that changed release");
});

for (const [what, broken] of [
  ["does not match its digest", { ...entries[0]!, sha256: "f".repeat(64) }],
  ["has no digest", { ...entries[0]!, sha256: undefined }],
  ["was cut by the selector", { ...entries[0]!, truncated: true }],
] as const) {
  test(`a body that ${what} is withheld: neither delivered nor kept`, () => {
    const result = mergeReply({ coverage: coverage(), entries: [broken, entries[1]!], resumed: null, decisions: {}, reviewedRelease: null, key: KEY, now: NOW });
    assert.ok(result.ok);
    assert.deepEqual(result.deliver.map((entry) => entry.id), ["tech/go"]);
    assert.equal(result.withheld, 1, "counted as withheld, not as a rejection");
    assert.deepEqual(result.snapshot.bodies.map((entry) => entry.id), ["tech/go"]);
  });
}

test("a reply whose assessment window has closed is not used at all", () => {
  // The selector's own expiry has passed.
  const late = mergeReply({ coverage: coverage(), entries, resumed: null, decisions: {}, reviewedRelease: null, key: KEY, now: Date.parse("2026-12-31T09:00:00Z") });
  assert.deepEqual(late.ok ? null : { expired: late.expired }, { expired: true });
  // A selector expiry past 72 hours from the first assessment is never honoured past those 72 hours.
  const long = mergeReply({ coverage: coverage({ expires_at: "2027-01-05T09:00:00Z" }), entries, resumed: null, decisions: {}, reviewedRelease: null, key: KEY, now: Date.parse("2026-12-31T09:00:01Z") });
  assert.equal(long.ok, false);
  const inTime = mergeReply({ coverage: coverage(), entries, resumed: null, decisions: {}, reviewedRelease: null, key: KEY, now: Date.parse("2026-12-31T08:59:59Z") });
  assert.ok(inTime.ok, "one second before the window closes it is used");
});

test("retries back off from 30 seconds to 15 minutes, never sooner than four fifths of the delay", () => {
  let retry: ReturnType<typeof nextRetry> | null = null;
  const delays: number[] = [];
  for (let attempt = 0; attempt < 8; attempt++) {
    retry = nextRetry(retry, KEY, 0, () => 0);
    delays.push(retry.at);
  }
  assert.deepEqual(delays, [24_000, 48_000, 96_000, 192_000, 384_000, 720_000, 720_000, 720_000]);
  assert.equal(nextRetry(null, KEY, 0, () => 1).at, GUIDANCE_DISPATCH.retryBaseMs);
});

test("releases compare by semantic version, and an unreadable tag counts as newer", () => {
  assert.equal(guidanceReleaseNewer("v1.1.0", "v1.0.0"), true);
  assert.equal(guidanceReleaseNewer("v1.0.0", "v1.1.0"), false);
  assert.equal(guidanceReleaseNewer("v1.0.0", "v1.0.0-rc.1"), true);
  assert.equal(guidanceReleaseNewer("weekly", "v1.0.0"), true);
  assert.equal(guidanceReleaseNewer("v1.0.0", "v1.0.0"), false);
  // Prerelease identifiers compare one at a time, numbers as numbers.
  assert.equal(guidanceReleaseNewer("v1.0.0-rc.10", "v1.0.0-rc.2"), true);
  assert.equal(guidanceReleaseNewer("v1.0.0-rc.2", "v1.0.0-rc.10"), false);
  assert.equal(guidanceReleaseNewer("v1.0.0-rc.1.1", "v1.0.0-rc.1"), true);
  assert.equal(guidanceReleaseNewer("v1.0.0-beta", "v1.0.0-1"), true, "an alphanumeric identifier ranks above a numeric one");
  // Numbers past 2^53 compare exactly, as digits, in the version and in a prerelease.
  assert.equal(guidanceReleaseNewer("v9007199254740993.0.0", "v9007199254740992.0.0"), true);
  assert.equal(guidanceReleaseNewer("v9007199254740992.0.0", "v9007199254740993.0.0"), false);
  assert.equal(guidanceReleaseNewer("v1.0.0-rc.9007199254740993", "v1.0.0-rc.9007199254740992"), true);
  assert.equal(guidanceReleaseNewer("v10.0.0", "v9.0.0"), true, "a longer number is larger");
});

test("a section that did not reach turn one reports no guidance entry as delivered, and keeps the rest of each record", async () => {
  const { withoutDeliveredSection } = await import("../src/server/shaping/launch.ts");
  const record = {
    repository: "r", shaper: "s", release: "v1.0.0", source: "cache", calls: 0, coverage: "complete", assessedAt: 1, expiresAt: 2, retryAt: null,
    counts: { candidates: 3, delivered: 2, cut: 1, withheld: 0, outstanding: 0, taskUnanswered: 0, unused: 0 }, unused: [], warnings: [],
  };
  const summary = TaskShapingSchema.parse({ state: "ok", at: 1, durationMs: 1, entries: 2, bytes: 10, truncated: false, shapers: [], guidance: [record] });
  const rejected = withoutDeliveredSection(summary, "the pane paste would not fit");
  assert.equal(rejected.guidance?.[0]?.counts.delivered, 0);
  assert.deepEqual({ ...rejected.guidance?.[0]?.counts, delivered: 2 }, record.counts, "every other count is kept");
});

test("a FIFO where a cache file should be is never waited on: the read is a miss", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = join(realpathSync(tempDir("guidance-store-fifo-")), "cache", "guidance");
  const store = guidanceCacheStore(dir);
  assert.equal(await store.writeSnapshot(merged()), true);
  const file = join(dir, `${KEY}.json`);
  rmSync(file);
  execFileSync("mkfifo", ["-m", "600", file]);
  const read = await Promise.race([store.readSnapshot(KEY), new Promise((done) => setTimeout(() => done("blocked"), 2_000))]);
  assert.equal(read, null);
});

test("the store writes owner-only files, rejects tampering, and evicts whole least recently used snapshots", async () => {
  const dir = join(realpathSync(tempDir("guidance-store-")), "cache", "guidance");
  const store = guidanceCacheStore(dir);
  const snapshot = merged();
  assert.equal(await store.writeSnapshot(snapshot), true);
  assert.deepEqual(await store.readSnapshot(KEY), snapshot);
  // A body edited on disk no longer matches its digest: the snapshot is discarded.
  const file = join(dir, `${KEY}.json`);
  writeFileSync(file, JSON.stringify({ ...snapshot, bodies: snapshot.bodies.map((entry) => ({ ...entry, body: "tampered" })) }), { mode: 0o600 });
  assert.equal(await store.readSnapshot(KEY), null);
  assert.equal(existsSync(file), false);
  // A readable-by-others file is refused.
  await store.writeSnapshot(snapshot);
  chmodSync(file, 0o644);
  assert.equal(await store.readSnapshot(KEY), null);
  // Eviction: the 65th snapshot pushes out the least recently used, with its retry file.
  for (let at = 0; at < GUIDANCE_DISPATCH.storeSnapshots; at++) {
    const key = at.toString(16).padStart(64, "0");
    await store.writeSnapshot({ ...snapshot, key });
    utimesSync(join(dir, `${key}.json`), new Date(1_000 + at * 1000), new Date(1_000 + at * 1000));
  }
  await store.writeRetry(nextRetry(null, "0".repeat(64), 0, () => 1));
  await store.writeSnapshot({ ...snapshot, key: "e".repeat(64) });
  const names = readdirSync(dir);
  assert.equal(names.filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).length, GUIDANCE_DISPATCH.storeSnapshots);
  assert.equal(names.includes(`${"0".repeat(64)}.json`), false, "the oldest went");
  assert.equal(names.includes(`${"0".repeat(64)}.retry.json`), false, "with its retry file");
});

test("a cache folder that is a link or readable by others is not used", async () => {
  const root = realpathSync(tempDir("guidance-store-link-"));
  const real = join(root, "real");
  mkdirSync(real, { mode: 0o700 });
  const linked = join(root, "linked");
  symlinkSync(real, linked);
  assert.equal(await guidanceCacheStore(linked).writeSnapshot(merged()), false);
  const open = join(root, "open");
  mkdirSync(open, { mode: 0o755 });
  chmodSync(open, 0o755);
  assert.equal(await guidanceCacheStore(open).writeSnapshot(merged()), false);
});

test("the selector's own arguments are added to the request, never in place of it", () => {
  const request: ShapingRequest = {
    protocol: SHAPING_PROTOCOL, stage: "select", task: "Fix it", repo: { name: "r" },
    context: { taskId: null, title: "", kind: "ship", harness: null, runtime: null, afterWork: null, labels: [], priority: null, repositories: [], target: "repo-01", caller: { user: null, agent: null, conversation: null } },
    limits: { maxBytes: 1024, deadlineMs: 1000 },
  };
  const plain = mcpToolArguments(request, "folded");
  assert.deepEqual(Object.keys(plain).sort(), ["repo", "task"]);
  // A mistyped extra could only arrive past the type, as from a selector-side fixture: it still never replaces the request's own.
  const colliding = { catalog: "c", decisions: { a: true }, task: "replaced?", repo: { name: "x" } } as unknown as Parameters<typeof mcpToolArguments>[2];
  const guided = mcpToolArguments(request, "folded", colliding);
  assert.equal(guided.task, plain.task);
  assert.deepEqual(guided.repo, plain.repo);
  assert.equal(guided.catalog, "c");
  assert.deepEqual(guided.decisions, { a: true });
});

test("a launch record with guidance delivery parses, and one without it is unchanged", () => {
  const base = { state: "ok", at: 1, durationMs: 1, entries: 0, bytes: 0, truncated: false, shapers: [] };
  assert.equal(TaskShapingSchema.parse(base).guidance, undefined);
  const record = {
    repository: "r", shaper: "s", release: "v1.0.0", source: "cache", calls: 0, coverage: "complete", assessedAt: 1, expiresAt: 2, retryAt: null,
    counts: { candidates: 1, delivered: 1, cut: 0, withheld: 0, outstanding: 0, taskUnanswered: 0, unused: 0 }, unused: [], warnings: [],
  };
  assert.equal(TaskShapingSchema.parse({ ...base, guidance: [record] }).guidance?.[0]?.source, "cache");
});

test("the per-repository byte limit keeps an entry that lands exactly on 32 KiB and cuts one byte more, whole", () => {
  // Serialized as the cap counts it: `[` and `]`, then each `{id,path,body}` and its separator.
  const sizeOf = (body: string) => Buffer.byteLength(JSON.stringify({ id: "a", path: null, body }), "utf8") + 1;
  const room = GUIDANCE_DISPATCH.replyBytes - 2;
  const exact = "x".repeat(room - sizeOf(""));
  assert.equal(2 + sizeOf(exact), GUIDANCE_DISPATCH.replyBytes);
  const at = capForRepository([{ id: "a", path: null, body: exact }, { id: "b", path: null, body: "" }]);
  assert.deepEqual(at.kept.map((entry) => entry.id), ["a"], "exactly at the limit is kept");
  assert.equal(at.cut, 1);
  const over = capForRepository([{ id: "a", path: null, body: `${exact}x` }]);
  assert.deepEqual(over, { kept: [], cut: 1 }, "one byte over is left out whole, never cut");
});

test("only selectors opted in to guidance matching, while the flags are on, make a sign-in connection's epoch active", async () => {
  const { guidanceSignInConnections } = await import("../src/server/shaping/sign-in/index.ts");
  const { connectionId } = await import("../src/server/shaping/sign-in/connection.ts");
  const { ShapingConfigSchema, ShaperSchema } = await import("../src/shared/shaping.ts");
  const server = (scope: string) => ({ type: "http", url: "https://guidance.example.test/mcp", headers: {}, auth: { type: "oauth", scope } });
  const setting = { enabled: true, versionsTool: "list_versions", nodesTool: "list_guidance_nodes" };
  const opted = ShaperSchema.parse({ id: "opted", label: "o", stage: "select", guidanceMatching: setting, transport: { type: "mcp", tool: "g", server: server("mcp:opted") } });
  const plain = ShaperSchema.parse({ id: "plain", label: "p", stage: "select", transport: { type: "mcp", tool: "g", server: server("mcp:plain") } });
  const off = ShaperSchema.parse({ id: "off", label: "f", stage: "select", guidanceMatching: { ...setting, enabled: false }, transport: { type: "mcp", tool: "g", server: server("mcp:off") } });
  const config = ShapingConfigSchema.parse({ shapers: [opted, plain, off] });
  const id = (scope: string) => connectionId({ url: "https://guidance.example.test/mcp", scope, issuer: null });
  assert.deepEqual([...guidanceSignInConnections(config, [], true)], [id("mcp:opted")]);
  assert.deepEqual([...guidanceSignInConnections(config, [], false)], [], "with the flags off no connection is active");
});

test("one rule says which shapers take part in guidance matching, for setup, dispatch and the sign-in epoch", async () => {
  const { optsInToGuidanceMatching } = await import("../src/shared/guidance-matching.ts");
  const on = { enabled: true };
  assert.equal(optsInToGuidanceMatching({ stage: "select", transport: { type: "mcp" }, guidanceMatching: on }), true);
  assert.equal(optsInToGuidanceMatching({ stage: "select", transport: { type: "mcp" }, guidanceMatching: { enabled: false } }), false);
  assert.equal(optsInToGuidanceMatching({ stage: "select", transport: { type: "mcp" } }), false);
  assert.equal(optsInToGuidanceMatching({ stage: "select", transport: { type: "http" }, guidanceMatching: on }), false);
  assert.equal(optsInToGuidanceMatching({ stage: "route", transport: { type: "mcp" }, guidanceMatching: on }), false);
});

test("a conditional snapshot write never undoes a removal queued before it, and replaces only the snapshot it names", async () => {
  const dir = join(realpathSync(tempDir("guidance-store-conditional-")), "cache", "guidance");
  const store = guidanceCacheStore(dir);
  const first = merged();
  assert.equal(await store.writeSnapshot(first), true);
  const expected = { release: first.release, startedAt: first.startedAt };
  assert.equal(await store.writeSnapshot({ ...first, cursor: "next" }, { onlyIf: expected }), true, "the named snapshot is replaced");
  assert.equal(await store.writeSnapshot(first, { onlyIf: { ...expected, release: "v9.9.9" } }), false, "another release is not replaced");
  // A confirmed loss removes the snapshot while a late reply's write is already on its way.
  const removing = store.remove(KEY);
  const writing = store.writeSnapshot(first, { onlyIf: expected });
  await removing;
  assert.equal(await writing, false, "the removal that came first stands");
  assert.equal(await store.readSnapshot(KEY), null);
});

test("a removal that arrives after a conditional write has checked the held snapshot is not undone by the write", async () => {
  const dir = join(realpathSync(tempDir("guidance-store-race-")), "cache", "guidance");
  const store = guidanceCacheStore(dir);
  const first = merged();
  assert.equal(await store.writeSnapshot(first), true);
  // The store reads `startedAt` only to compare it with the snapshot it has just loaded, so the
  // removal is asked for at exactly that point: after the check, before the replacement.
  let removing: Promise<unknown> | null = null;
  const expected = {
    release: first.release,
    get startedAt() { removing ??= store.remove(KEY); return first.startedAt; },
  };
  const written = await store.writeSnapshot({ ...first, cursor: "next" }, { onlyIf: expected });
  assert.ok(removing, "the removal was asked for during the check");
  await removing;
  assert.equal(written, true, "the check saw the named snapshot, so the replacement went first");
  assert.equal(await store.readSnapshot(KEY), null, "and the removal still stands");
});

test("a snapshot's retry time is written only with the snapshot it belongs to", async () => {
  const dir = join(realpathSync(tempDir("guidance-store-retry-")), "cache", "guidance");
  const store = guidanceCacheStore(dir);
  const first = merged();
  const retry = nextRetry(null, KEY, 0, () => 1);
  assert.equal(await store.writeSnapshot(first, { retry }), true);
  assert.deepEqual(await store.readRetry(KEY), retry);
  // A write that names another snapshot changes neither the held one's retry time nor the snapshot.
  const other = { release: "v9.9.9", startedAt: first.startedAt };
  const later = nextRetry(retry, KEY, 0, () => 1);
  assert.equal(await store.writeSnapshot(first, { onlyIf: other, retry: later }), false);
  assert.equal(await store.writeRetry(later, { onlyIf: other }), false);
  assert.equal(await store.writeSnapshot(first, { onlyIf: other, retry: null }), false);
  assert.deepEqual(await store.readRetry(KEY), retry);
  assert.equal(await store.writeSnapshot(first, { onlyIf: first, retry: null }), true);
  assert.equal(await store.readRetry(KEY), null, "a complete snapshot takes its retry time with it");
  // Once the snapshot is removed, no retry time is written for it.
  const removing = store.remove(KEY);
  const writing = store.writeRetry(retry, { onlyIf: first });
  await removing;
  assert.equal(await writing, false);
  assert.equal(await store.readRetry(KEY), null);
  // A removal that lands just before the conditional write of both leaves neither behind.
  assert.equal(await store.writeSnapshot(first, { retry }), true);
  const removed = store.remove(KEY);
  const late = store.writeSnapshot(first, { onlyIf: first, retry });
  await removed;
  assert.equal(await late, false);
  assert.equal(await store.readSnapshot(KEY), null);
  assert.equal(await store.readRetry(KEY), null);
});

test("a conditional snapshot write leaves a held snapshot of the same release but another start time alone", async () => {
  const dir = join(realpathSync(tempDir("guidance-store-start-")), "cache", "guidance");
  const store = guidanceCacheStore(dir);
  const first = merged();
  // A newer assessment of the same release has replaced the one the late reply resumed.
  // The store's timestamps carry no milliseconds.
  const newer = { ...first, startedAt: new Date(Date.parse(first.startedAt) + 60_000).toISOString().replace(".000Z", "Z") };
  assert.equal(await store.writeSnapshot(newer), true);
  const held = await store.readSnapshot(KEY);
  assert.ok(held);
  assert.equal(held.release, first.release);
  assert.notEqual(held.startedAt, first.startedAt);
  const written = await store.writeSnapshot({ ...first, cursor: "late" }, { onlyIf: { release: first.release, startedAt: first.startedAt } });
  assert.equal(written, false);
  assert.deepEqual(await store.readSnapshot(KEY), held, "the held snapshot is unchanged");
});

test("one reading of a selector's error name serves the tool-error and structured-error paths alike", async () => {
  const { guidanceErrorName } = await import("../src/shared/guidance-matching.ts");
  assert.equal(guidanceErrorName("unknown_version: release v1 is not served"), "unknown_version");
  assert.equal(guidanceErrorName("  invalid_cursor: stale"), "invalid_cursor", "leading whitespace reads the same on both paths");
  assert.equal(guidanceErrorName("Unknown_version: capitalised is not a contract name"), null);
  assert.equal(guidanceErrorName("no name here"), null);
});
