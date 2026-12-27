import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  GUIDANCE_CHOICES_NOT_APPLIED_NOTICE, GUIDANCE_NOT_CONFIGURED_MESSAGE, GuidanceMatchingSettingSchema, guidanceEvidencePolicy,
  type GuidanceCatalogPage, type GuidanceCatalogRow, type GuidanceEvidence,
} from "../src/shared/guidance-matching.ts";
import { ShaperSchema, ShapingConfigSchema, type ResolvedShaper } from "../src/shared/shaping.ts";
import type { CatalogToolCall } from "../src/server/shaping/guidance/catalog.ts";
import { readDecisions } from "../src/server/shaping/guidance/decisions-store.ts";
import { optedInSelector, type OptedInSelector } from "../src/server/shaping/guidance/selector.ts";
import { guidanceSetupRead, guidanceSetupSave } from "../src/server/shaping/guidance/setup-entry.ts";
import type { TransportReply } from "../src/server/shaping/transports/types.ts";
import { tempDir } from "./temp-root.mjs";

const SETTING = GuidanceMatchingSettingSchema.parse({ enabled: true, versionsTool: "versions", nodesTool: "nodes" });
const SHAPER = ShaperSchema.parse({
  id: "sel", label: "Selector", stage: "select", guidanceMatching: SETTING,
  transport: { type: "mcp", server: { type: "http", url: "https://guidance.example.test/mcp" }, tool: "select" },
});
const resolved = { shaper: SHAPER, origin: "registered", stored: null, sha256: null, root: null, repositories: ["repo"] } as unknown as ResolvedShaper;
const ONE = { kind: "one", resolved, setting: SETTING, policy: guidanceEvidencePolicy(SETTING) } as unknown as OptedInSelector;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const row = (id: string, ordinal: number, criteria = `The repository is ${id}.`): GuidanceCatalogRow => ({
  ordinal, id, display_name: `Name of ${id}`, tree: id.split("/")[0]!, parent: null, kind: "node", selection: "tree",
  repository_criteria: criteria, task_criteria: null, repository_threshold: null, task_threshold: null,
});
interface Release { rows: GuidanceCatalogRow[]; page?: number }
type Collect = NonNullable<Parameters<typeof guidanceSetupRead>[2]>["collect"];

/** A fake catalog server with the two releases a renamed folder makes. */
function catalog(releases: Record<string, Release>, options: { default?: string | null; failPage?: number; calls?: string[] } = {}): CatalogToolCall {
  const digests = Object.fromEntries(Object.keys(releases).map((release) => [release, sha(release)]));
  return async (tool, args): Promise<TransportReply> => {
    options.calls?.push(tool);
    if (tool === "versions") {
      return { kind: "data", data: { default: null, versions: {}, guidance: {
        catalog: "fixture-catalog", schema_version: 2, default: options.default === undefined ? Object.keys(releases).at(-1) : options.default,
        versions: digests, capabilities: { catalog: true, selector: false },
      } } };
    }
    const release = releases[String(args.version)];
    if (!release) return { kind: "failed", reason: "unknown release" };
    const size = release.page ?? 2;
    const start = args.cursor === undefined ? 0 : Number(args.cursor);
    if (options.failPage !== undefined && start / size === options.failPage) return { kind: "timed_out", reason: "Timed out." };
    const end = Math.min(start + size, release.rows.length);
    return { kind: "data", data: {
      catalog: "fixture-catalog", schema_version: 2, version: String(args.version), index_sha256: digests[String(args.version)]!, total: release.rows.length,
      nodes: release.rows.slice(start, end), next_cursor: end < release.rows.length ? String(end) : null,
    } satisfies GuidanceCatalogPage };
  };
}
const V1 = { rows: [row("business-domain/payments", 0), row("technology/service/rest/go", 1), row("technology/service/rest/java", 2)] };
const V2 = { rows: [row("business-domain/billing", 0), row("technology/service/rest/go", 1, "The repository serves REST in Go."), row("technology/service/rest/java", 2)] };
const RELEASES = { "v1.0.0": V1, "v1.1.0": V2 };

const evidence = (repository: string): GuidanceEvidence => ({
  schema: 1, repository, scope: { source: "tracked-files", inventory: "complete" },
  coverage: { paths: 1, pathsListed: 1, inspected: 0, inspectLimited: false, parseErrors: 0, truncatedInputs: 0, untrackedExcluded: true, unresolvedWorkspaceGlobs: 0, memberLimitReached: false, signalsOmitted: 0, unreadableInputs: 0, extractionLimited: false },
  structure: { rootNames: [], directoryCounts: [], samples: [], components: [], omitted: { samples: 0, components: 0, rootNames: 0, directories: 0 } },
  signals: [], filtered: { paths: 0, signals: 0, secrets: 0, contacts: 0, absolutePaths: 0 },
});

const collectEvidence: Collect = async (input) => evidence(input.repository);

function checkout(files: Record<string, string> = {}) {
  const root = realpathSync(tempDir("guidance-setup-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return { checkout: root, repository: "repo" };
}
const DECISIONS = ".agents/guidance-decisions.json";
const decisionsText = (decisions: Record<string, boolean>, release = "v1.0.0", description?: string) =>
  `${JSON.stringify({ schema: 2, catalog: "fixture-catalog", reviewed_release: release, ...(description ? { description } : {}), decisions }, null, 2)}\n`;
const READ = { repoSlot: "repo-01", page: 1 } as const;
const available = (reply: Awaited<ReturnType<typeof guidanceSetupRead>>) => {
  assert.ok(reply.configured && reply.available, JSON.stringify(reply));
  return reply;
};

test("with no opted-in selector the answer is one plain sentence and nothing is read, collected or called", async () => {
  const target = checkout({ [DECISIONS]: decisionsText({ "technology/service/rest/go": true }) });
  const calls: string[] = [];
  let collected = 0;
  const deps = { selector: { kind: "none" } as const, call: catalog(RELEASES, { calls }), collect: (async () => { collected++; return evidence("repo"); }) as Collect };
  assert.deepEqual(await guidanceSetupRead(target, READ, deps), { configured: false, message: GUIDANCE_NOT_CONFIGURED_MESSAGE });
  assert.deepEqual(calls, []);
  assert.equal(collected, 0);
  const saved = await guidanceSetupSave(target, { repoSlot: "repo-01", catalog: "fixture-catalog", release: "v1.1.0", expectedDigest: "absent", set: { "technology/service/rest/go": true } }, deps);
  assert.deepEqual(saved, { saved: false, kind: "not-configured", reason: GUIDANCE_NOT_CONFIGURED_MESSAGE });
  assert.equal(readFileSync(join(target.checkout, DECISIONS), "utf8"), decisionsText({ "technology/service/rest/go": true }));
});

test("two opted-in selectors are ambiguous, and setup runs its generic steps only", async () => {
  const reply = await guidanceSetupRead(checkout(), READ, { selector: { kind: "ambiguous", ids: ["a", "b"] } });
  assert.ok(!reply.configured);
  assert.match((reply as { message: string }).message, /More than one task shaper.*a, b/);
});

test("each switch off, with the other on, finds no selector", async () => {
  const parsed = ShapingConfigSchema.parse({ shapers: [SHAPER], overrides: { sel: true } });
  assert.equal((await optedInSelector("repo", { config: parsed, discovered: [], flagsOn: true })).kind, "one");
  assert.equal((await optedInSelector("repo", { config: parsed, discovered: [], flagsOn: false })).kind, "none", "the preview flag off");
  const off = ShapingConfigSchema.parse({ shapers: [{ ...SHAPER, guidanceMatching: { ...SETTING, enabled: false } }], overrides: { sel: true } });
  assert.equal((await optedInSelector("repo", { config: off, discovered: [], flagsOn: true })).kind, "none", "the manifest setting off");
  const { guidanceMatching: _removed, ...withoutSetting } = SHAPER;
  const unset = ShapingConfigSchema.parse({ shapers: [withoutSetting], overrides: { sel: true } });
  assert.equal((await optedInSelector("repo", { config: unset, discovered: [], flagsOn: true })).kind, "none", "no setting");
  const disabled = ShapingConfigSchema.parse({ shapers: [SHAPER], overrides: { sel: false } });
  assert.equal((await optedInSelector("repo", { config: disabled, discovered: [], flagsOn: true })).kind, "none", "the shaper off");
  const other = ShapingConfigSchema.parse({ shapers: [{ ...SHAPER, repositories: ["another"] }], overrides: { sel: true } });
  assert.equal((await optedInSelector("repo", { config: other, discovered: [], flagsOn: true })).kind, "none", "another repository");
  const two = ShapingConfigSchema.parse({ shapers: [SHAPER, { ...SHAPER, id: "sel2", label: "Two" }], overrides: { sel: true, sel2: true } });
  assert.equal((await optedInSelector("repo", { config: two, discovered: [], flagsOn: true })).kind, "ambiguous");
});

test("a configured read returns every reviewable node over all pages, with the evidence, from one release", async () => {
  const target = checkout();
  const calls: string[] = [];
  const seen: Array<{ description?: string }> = [];
  const reply = available(await guidanceSetupRead(target, READ, {
    selector: ONE, call: catalog(RELEASES, { calls }),
    collect: async (input) => { seen.push(input.description === undefined ? {} : { description: input.description }); return evidence(input.repository); },
  }));
  assert.deepEqual(reply.catalog, { name: "fixture-catalog", release: "v1.1.0", indexSha256: sha("v1.1.0"), reviewable: 3, page: 1, pages: 1 });
  assert.deepEqual(reply.nodes.map((node) => node.id), V2.rows.map((entry) => entry.id));
  assert.equal(reply.decisions?.state, "absent");
  assert.equal(reply.decisions?.digest, "absent");
  assert.equal(reply.review?.counts.unreviewed, 3);
  assert.equal(reply.evidence?.package?.repository, "repo");
  assert.equal(reply.notice, GUIDANCE_CHOICES_NOT_APPLIED_NOTICE);
  assert.deepEqual(calls, ["versions", "nodes", "nodes"], "two pages of two rows and one");
  assert.deepEqual(seen, [{}], "no description yet");
  assert.ok(!existsSync(join(target.checkout, ".agents")), "a read writes nothing");
});

test("a saved no on a renamed folder is listed with its answer and the new node is not reviewed", async () => {
  const target = checkout({ [DECISIONS]: decisionsText({ "business-domain/payments": false, "technology/service/rest/go": true }, "v1.0.0") });
  const before = readFileSync(join(target.checkout, DECISIONS), "utf8");
  const reply = available(await guidanceSetupRead(target, READ, { selector: ONE, call: catalog(RELEASES), collect: collectEvidence }));
  assert.deepEqual(reply.decisions?.saved, [
    { id: "business-domain/payments", answer: false, state: "gone", name: "Name of business-domain/payments" },
    { id: "technology/service/rest/go", answer: true, state: "current", name: "Name of technology/service/rest/go" },
  ]);
  const byId = Object.fromEntries(reply.nodes.map((node) => [node.id, node]));
  assert.equal(byId["business-domain/billing"]?.saved, undefined, "the new node is not reviewed");
  assert.equal(byId["business-domain/billing"]?.since, "new");
  assert.equal(byId["technology/service/rest/go"]?.since, "changed");
  assert.equal(byId["technology/service/rest/go"]?.saved, true);
  assert.deepEqual(reply.review?.previousRelease, { release: "v1.0.0", compared: true });
  assert.deepEqual(reply.review?.counts, { new: 1, changed: 1, gone: 1, unreviewed: 2 });
  assert.equal(readFileSync(join(target.checkout, DECISIONS), "utf8"), before, "nothing changes without confirmation");
});

test("when the last reviewed release cannot be read the comparison says so and proposes nothing from it", async () => {
  const target = checkout({ [DECISIONS]: decisionsText({ "technology/service/rest/go": true }, "v0.9.0") });
  const reply = available(await guidanceSetupRead(target, READ, { selector: ONE, call: catalog(RELEASES), collect: collectEvidence }));
  assert.equal(reply.review?.previousRelease?.compared, false);
  assert.ok(reply.nodes.every((node) => node.since === undefined));
});

test("only the reviewed description reaches the evidence, never a legacy facts description", async () => {
  const facts = JSON.stringify({ language: "go", description: "A legacy description", verified_at: "2020-01-01T00:00:00Z" }, null, 2);
  const target = checkout({
    ".agents/repo-facts.json": facts,
    [DECISIONS]: decisionsText({ "technology/service/rest/go": true }, "v1.1.0", "The reviewed description."),
  });
  const seen: Array<string | undefined> = [];
  const deps = { selector: ONE, call: catalog(RELEASES), collect: (async (input) => { seen.push(input.description); return evidence(input.repository); }) as Collect };
  await guidanceSetupRead(target, READ, deps);
  await guidanceSetupRead(target, { ...READ, description: "A proposed text." }, deps);
  assert.deepEqual(seen, ["The reviewed description.", "A proposed text."]);
  assert.equal(readFileSync(join(target.checkout, ".agents/repo-facts.json"), "utf8"), facts);
});

test("a cancelled, short or inconsistent catalog read proposes nothing and writes nothing", async () => {
  const target = checkout();
  const collect = collectEvidence;
  const cases: Array<[string, CatalogToolCall]> = [
    ["a page times out", catalog(RELEASES, { failPage: 1 })],
    ["no default release", catalog(RELEASES, { default: null })],
    ["a release with a wrong digest", async (tool, args) => {
      const reply = await catalog(RELEASES)(tool, args);
      return tool === "nodes" && reply.kind === "data" ? { kind: "data", data: { ...(reply.data as object), index_sha256: "f".repeat(64) } } : reply;
    }],
    ["a repeated cursor", async (tool) => tool === "versions" ? catalog(RELEASES)(tool, {}) : { kind: "data", data: { catalog: "fixture-catalog", schema_version: 2, version: "v1.1.0", index_sha256: sha("v1.1.0"), total: 4, nodes: [row("a", 0)], next_cursor: "same" } }],
    ["a server with no catalog", async () => ({ kind: "data", data: { default: "v1", versions: {} } })],
  ];
  for (const [name, call] of cases) {
    const reply = await guidanceSetupRead(target, READ, { selector: ONE, call, collect });
    assert.ok(reply.configured && !reply.available, name);
    assert.ok(!existsSync(join(target.checkout, ".agents")), name);
  }
  const controller = new AbortController();
  controller.abort();
  const stopped = await guidanceSetupRead(target, READ, { selector: ONE, call: catalog(RELEASES), collect, signal: controller.signal });
  assert.ok(stopped.configured && !stopped.available);
});

test("a manifest that names a catalog refuses a different one", async () => {
  const selector = { ...ONE, setting: { ...SETTING, catalog: "another-catalog" } } as OptedInSelector;
  const reply = await guidanceSetupRead(checkout(), READ, { selector, call: catalog(RELEASES), collect: collectEvidence });
  assert.ok(reply.configured && !reply.available && reply.kind === "wrong-catalog");
});

const SAVE = { repoSlot: "repo-01", catalog: "fixture-catalog", release: "v1.1.0" } as const;

test("a save writes only the confirmed changes, keeps lost IDs and never touches the flat facts file", async () => {
  const facts = '{\n  "language": "go",\n  "verified_at": "2020-01-01T00:00:00Z",\n  "description": "legacy"\n}\n';
  const target = checkout({
    ".agents/repo-facts.json": facts,
    [DECISIONS]: decisionsText({ "business-domain/payments": false, "technology/service/rest/go": true }),
  });
  const read = available(await guidanceSetupRead(target, READ, { selector: ONE, call: catalog(RELEASES), collect: collectEvidence }));
  const saved = await guidanceSetupSave(target, {
    ...SAVE, expectedDigest: read.decisions!.digest, set: { "technology/service/rest/java": false }, description: "A reviewed description.",
  }, { selector: ONE, call: catalog(RELEASES) });
  assert.ok(saved.saved && saved.changed, JSON.stringify(saved));
  assert.equal(saved.notice, GUIDANCE_CHOICES_NOT_APPLIED_NOTICE);
  const after = await readDecisions(target.checkout);
  assert.ok(after.state === "valid");
  assert.deepEqual(after.file.decisions, { "business-domain/payments": false, "technology/service/rest/go": true, "technology/service/rest/java": false });
  // billing is new and go changed in v1.1.0 and this save answered neither, so the last reviewed release stays v1.0.0.
  assert.equal(after.file.reviewed_release, "v1.0.0");
  assert.equal(after.file.description, "A reviewed description.");
  assert.equal(after.digest, saved.digest);
  assert.equal(readFileSync(join(target.checkout, ".agents/repo-facts.json"), "utf8"), facts, "byte for byte");
  assert.deepEqual(readdirSync(join(target.checkout, ".agents")).sort(), ["guidance-decisions.json", "repo-facts.json"], "no temporary file is left");
});

test("a lost ID is removed only when the save names it", async () => {
  const target = checkout({ [DECISIONS]: decisionsText({ "business-domain/payments": false, "technology/service/rest/go": true }) });
  const deps = { selector: ONE, call: catalog(RELEASES) };
  const digest = (await readDecisions(target.checkout)).digest;
  const kept = await guidanceSetupSave(target, { ...SAVE, expectedDigest: digest, set: { "technology/service/rest/java": true } }, deps);
  assert.ok(kept.saved, JSON.stringify(kept));
  const kept2 = await readDecisions(target.checkout);
  assert.ok(kept2.state === "valid" && "business-domain/payments" in kept2.file.decisions);
  const removed = await guidanceSetupSave(target, { ...SAVE, expectedDigest: kept2.digest, remove: ["business-domain/payments"] }, deps);
  assert.ok(removed.saved && removed.changed);
  const final = await readDecisions(target.checkout);
  assert.ok(final.state === "valid");
  assert.deepEqual(Object.keys(final.file.decisions).sort(), ["technology/service/rest/go", "technology/service/rest/java"]);
  const missing = await guidanceSetupSave(target, { ...SAVE, expectedDigest: final.digest, remove: ["business-domain/payments"] }, deps);
  assert.ok(!missing.saved && missing.kind === "invalid");
});

test("a file edited since the read is refused and left as the editor wrote it", async () => {
  const target = checkout({ [DECISIONS]: decisionsText({ "technology/service/rest/go": true }) });
  const stale = (await readDecisions(target.checkout)).digest;
  const edited = decisionsText({ "technology/service/rest/go": false });
  writeFileSync(join(target.checkout, DECISIONS), edited);
  const result = await guidanceSetupSave(target, { ...SAVE, expectedDigest: stale, set: { "technology/service/rest/java": true } }, { selector: ONE, call: catalog(RELEASES) });
  assert.ok(!result.saved && result.kind === "conflict");
  assert.equal(readFileSync(join(target.checkout, DECISIONS), "utf8"), edited);
});

test("a save refuses an unknown ID, a wrong catalog, a bad file and an unavailable release, and writes nothing", async () => {
  const target = checkout();
  const deps = { selector: ONE, call: catalog(RELEASES) };
  const refused = async (input: Partial<Parameters<typeof guidanceSetupSave>[1]>, d: typeof deps = deps) => {
    const result = await guidanceSetupSave(target, { ...SAVE, expectedDigest: "absent", ...input }, d);
    assert.ok(!result.saved, JSON.stringify(input));
    assert.ok(!existsSync(join(target.checkout, DECISIONS)), JSON.stringify(input));
    return result;
  };
  assert.equal((await refused({ set: { "business-domain/payments": true } })).kind, "invalid", "an ID the release does not have");
  assert.equal((await refused({ catalog: "another-catalog", set: { "technology/service/rest/go": true } })).kind, "invalid");
  assert.equal((await refused({ release: "v9.9.9", set: { "technology/service/rest/go": true } })).kind, "unavailable");
  assert.equal((await refused({ set: { "technology/service/rest/go": true } }, { ...deps, call: catalog(RELEASES, { failPage: 1 }) })).kind, "unavailable");
  const broken = checkout({ [DECISIONS]: '{"schema":2,"catalog":"fixture-catalog","reviewed_release":"v1","decisions":{"a":true,"a":false}}' });
  const before = readFileSync(join(broken.checkout, DECISIONS), "utf8");
  const result = await guidanceSetupSave(broken, { ...SAVE, expectedDigest: (await readDecisions(broken.checkout)).digest, set: { "technology/service/rest/go": true } }, deps);
  assert.ok(!result.saved && result.kind === "invalid" && /repeats a key/.test(result.reason));
  assert.equal(readFileSync(join(broken.checkout, DECISIONS), "utf8"), before);
});

test("a save never writes through a linked .agents folder or a linked decisions file", async () => {
  const outside = tempDir("guidance-outside-");
  const folder = checkout();
  symlinkSync(outside, join(folder.checkout, ".agents"));
  const viaFolder = await guidanceSetupSave(folder, { ...SAVE, expectedDigest: "absent", set: { "technology/service/rest/go": true } }, { selector: ONE, call: catalog(RELEASES) });
  assert.ok(!viaFolder.saved && viaFolder.kind === "unsafe-path", JSON.stringify(viaFolder));
  assert.deepEqual(readdirSync(outside), []);
  const linked = checkout({ ".agents/keep": "x" });
  writeFileSync(join(outside, "target.json"), "outside");
  symlinkSync(join(outside, "target.json"), join(linked.checkout, DECISIONS));
  const viaFile = await guidanceSetupSave(linked, { ...SAVE, expectedDigest: "absent", set: { "technology/service/rest/go": true } }, { selector: ONE, call: catalog(RELEASES) });
  assert.ok(!viaFile.saved, JSON.stringify(viaFile));
  assert.equal(readFileSync(join(outside, "target.json"), "utf8"), "outside");
});

test("saving what is already saved changes nothing and writes no file", async () => {
  const target = checkout({ [DECISIONS]: decisionsText({ "technology/service/rest/go": true }, "v1.1.0") });
  const before = await readDecisions(target.checkout);
  const result = await guidanceSetupSave(target, { ...SAVE, expectedDigest: before.digest, set: { "technology/service/rest/go": true } }, { selector: ONE, call: catalog(RELEASES) });
  assert.ok(result.saved && !result.changed, JSON.stringify(result));
  assert.equal((await readDecisions(target.checkout)).digest, before.digest);
});

test("a server that replies in JSON text, not structured content, reads like any other", async () => {
  const inner = catalog(RELEASES);
  const asText: CatalogToolCall = async (tool, args) => {
    const reply = await inner(tool, args);
    return reply.kind === "data" ? { kind: "data", data: JSON.stringify(reply.data) } : reply;
  };
  const reply = available(await guidanceSetupRead(checkout(), READ, { selector: ONE, call: asText, collect: collectEvidence }));
  assert.equal(reply.catalog.reviewable, 3);
});

test("decisions saved for another catalog are reported invalid, never shown as saved choices or used as the description", async () => {
  const other = JSON.stringify({ schema: 2, catalog: "another-catalog", reviewed_release: "v1.0.0", description: "Another catalog's text.", decisions: { "technology/service/rest/go": false } });
  const target = checkout({ [DECISIONS]: other });
  const seen: Array<string | undefined> = [];
  const reply = available(await guidanceSetupRead(target, READ, { selector: ONE, call: catalog(RELEASES), collect: async (input) => { seen.push(input.description); return evidence(input.repository); } }));
  assert.equal(reply.decisions?.state, "invalid");
  assert.match(reply.decisions?.reason ?? "", /another-catalog/);
  assert.deepEqual(reply.decisions?.saved, []);
  assert.ok(reply.nodes.every((node) => node.saved === undefined));
  assert.deepEqual(seen, [undefined]);
});

test("every page comes from the release page 1 reported", async () => {
  const target = checkout();
  const many: Release = { rows: Array.from({ length: 150 }, (_, index) => row(`technology/node-${String(index).padStart(3, "0")}`, index)), page: 50 };
  const releases = { "v1.0.0": many, "v1.1.0": V2 };
  const call = catalog(releases, { default: "v1.1.0" });
  const first = available(await guidanceSetupRead(target, { repoSlot: "repo-01", page: 1, release: "v1.0.0" }, { selector: ONE, call, collect: collectEvidence }));
  assert.equal(first.catalog.release, "v1.0.0");
  assert.equal(first.catalog.pages, 2);
  assert.equal(first.nodes.length, 100);
  const second = available(await guidanceSetupRead(target, { repoSlot: "repo-01", page: 2, release: "v1.0.0" }, { selector: ONE, call }));
  assert.equal(second.catalog.release, "v1.0.0");
  assert.equal(second.nodes.length, 50);
  assert.equal(second.decisions, undefined, "only page 1 carries the rest");
  const unpinned = await guidanceSetupRead(target, { repoSlot: "repo-01", page: 2 }, { selector: ONE, call });
  assert.ok(unpinned.configured && !unpinned.available && unpinned.kind === "invalid-input");
  const unknown = await guidanceSetupRead(target, { repoSlot: "repo-01", page: 2, release: "v9.0.0" }, { selector: ONE, call });
  assert.ok(unknown.configured && !unknown.available && unknown.kind === "unknown-release");
});

test("a lost ID keeps the display name its last reviewed release gave it", async () => {
  const target = checkout({ [DECISIONS]: decisionsText({ "business-domain/payments": false }, "v1.0.0") });
  const reply = available(await guidanceSetupRead(target, READ, { selector: ONE, call: catalog(RELEASES), collect: collectEvidence }));
  assert.deepEqual(reply.decisions?.saved, [{ id: "business-domain/payments", answer: false, state: "gone", name: "Name of business-domain/payments" }]);
});

test("a read stopped during the late conflict check can never look like an absent file", async () => {
  const target = checkout();
  const controller = new AbortController();
  const stopped = await readDecisions(target.checkout, (controller.abort(), controller.signal));
  assert.equal(stopped.state, "invalid");
  assert.notEqual(stopped.digest, "absent");
  const result = await guidanceSetupSave(target, { ...SAVE, expectedDigest: "absent", set: { "technology/service/rest/go": true } }, { selector: ONE, call: catalog(RELEASES), signal: controller.signal });
  assert.ok(!result.saved);
  assert.ok(!existsSync(join(target.checkout, DECISIONS)));
});

test("the last reviewed release advances only when the save answers every node the release added or changed", async () => {
  const deps = { selector: ONE, call: catalog(RELEASES) };
  const target = checkout({ [DECISIONS]: decisionsText({ "technology/service/rest/go": true }, "v1.0.0") });
  // A description-only save, and a save that defers the changed and new nodes, leave the review where it was.
  const first = await guidanceSetupSave(target, { ...SAVE, expectedDigest: (await readDecisions(target.checkout)).digest, description: "Only a description." }, deps);
  assert.ok(first.saved && first.changed);
  const afterFirst = await readDecisions(target.checkout);
  assert.ok(afterFirst.state === "valid" && afterFirst.file.reviewed_release === "v1.0.0");
  // v1.1.0 added business-domain/billing and changed technology/service/rest/go: answering both advances it.
  const second = await guidanceSetupSave(target, { ...SAVE, expectedDigest: afterFirst.digest, set: { "business-domain/billing": true, "technology/service/rest/go": true } }, deps);
  assert.ok(second.saved && second.changed);
  const afterSecond = await readDecisions(target.checkout);
  assert.ok(afterSecond.state === "valid" && afterSecond.file.reviewed_release === "v1.1.0");
  // A changed node's old answer does not count: answering only the new node leaves the release behind.
  const changedOnly = checkout({ [DECISIONS]: decisionsText({ "technology/service/rest/go": true }, "v1.0.0") });
  const partial = await guidanceSetupSave(changedOnly, { ...SAVE, expectedDigest: (await readDecisions(changedOnly.checkout)).digest, set: { "business-domain/billing": true } }, deps);
  assert.ok(partial.saved && partial.changed);
  const afterPartial = await readDecisions(changedOnly.checkout);
  assert.ok(afterPartial.state === "valid" && afterPartial.file.reviewed_release === "v1.0.0", "go changed and was not re-answered in this save");
  // Re-answering the changed node in a later save, together with the new one already saved, advances it.
  const rest = await guidanceSetupSave(changedOnly, { ...SAVE, expectedDigest: afterPartial.digest, set: { "technology/service/rest/go": true } }, deps);
  assert.ok(rest.saved);
  const afterRest = await readDecisions(changedOnly.checkout);
  assert.ok(afterRest.state === "valid" && afterRest.file.reviewed_release === "v1.1.0");
  // A first save has no earlier review to cover, so it records the release it was made against.
  const fresh = checkout();
  const created = await guidanceSetupSave(fresh, { ...SAVE, expectedDigest: "absent", set: { "technology/service/rest/java": false } }, deps);
  assert.ok(created.saved);
  const file = await readDecisions(fresh.checkout);
  assert.ok(file.state === "valid" && file.file.reviewed_release === "v1.1.0");
});

test("a file edited while the catalog was read is a conflict even when the save would change nothing", async () => {
  const target = checkout({ [DECISIONS]: decisionsText({ "technology/service/rest/go": true }, "v1.1.0") });
  const digest = (await readDecisions(target.checkout)).digest;
  const edited = decisionsText({ "technology/service/rest/go": false }, "v1.1.0");
  const inner = catalog(RELEASES);
  const editing: CatalogToolCall = async (tool, args) => {
    if (tool === "nodes") writeFileSync(join(target.checkout, DECISIONS), edited);
    return inner(tool, args);
  };
  const result = await guidanceSetupSave(target, { ...SAVE, expectedDigest: digest, set: { "technology/service/rest/go": true } }, { selector: ONE, call: editing });
  assert.ok(!result.saved && result.kind === "conflict", JSON.stringify(result));
  assert.equal(readFileSync(join(target.checkout, DECISIONS), "utf8"), edited);
});

test("two saves made against the same digest cannot both succeed", async () => {
  const target = checkout({ [DECISIONS]: decisionsText({ "technology/service/rest/go": true }, "v1.1.0") });
  const digest = (await readDecisions(target.checkout)).digest;
  const deps = { selector: ONE, call: catalog(RELEASES) };
  const results = await Promise.all([
    guidanceSetupSave(target, { ...SAVE, expectedDigest: digest, set: { "technology/service/rest/java": true } }, deps),
    guidanceSetupSave(target, { ...SAVE, expectedDigest: digest, set: { "technology/service/rest/java": false } }, deps),
  ]);
  assert.equal(results.filter((result) => result.saved).length, 1, JSON.stringify(results));
  assert.ok(results.some((result) => !result.saved && result.kind === "conflict"));
  const final = await readDecisions(target.checkout);
  assert.ok(final.state === "valid");
  assert.equal(Object.keys(final.file.decisions).length, 2, "the winner's answer is kept and nothing is lost");
});
