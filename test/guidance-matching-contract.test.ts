import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  applyGuidanceDecisionChanges, diffGuidanceReleases, firstDuplicateJsonKey, GUIDANCE_LIMITS, GuidanceMatchingSettingSchema,
  guidanceEvidencePolicy, inconsistentCatalogPages, isGuidanceId, parseGuidanceDecisions, serializeGuidanceDecisions,
  standOfSavedChoices, type GuidanceCatalogPage, type GuidanceEvidenceRule, type GuidanceCatalogRow, type GuidanceDecisionsFile,
} from "../src/shared/guidance-matching.ts";
import { DECISION_CONTEXT_MAX_CHARS } from "../src/shared/decision-asks.ts";
import { PLAN_DECISION_LIMITS } from "../src/shared/plan-decision-limits.ts";
import { GUIDANCE_DECISIONS_PATH } from "../src/shared/guidance-matching.ts";
import { isRepoSetupPath, REPO_SETUP_PATHS, repoSetupPrSignal } from "../src/shared/repo-setup.ts";
import { ShaperManifestSchema, ShaperSchema } from "../src/shared/shaping.ts";

const file = (decisions: Record<string, boolean>, extra: Partial<GuidanceDecisionsFile> = {}): GuidanceDecisionsFile => ({
  schema: 2, catalog: "fixture-catalog", reviewed_release: "v1.0.0", decisions, ...extra,
});
const row = (id: string, extra: Partial<GuidanceCatalogRow> = {}, ordinal = 0): GuidanceCatalogRow => ({
  ordinal, id, display_name: id, tree: id.split("/")[0]!, parent: null, kind: "node", selection: "tree",
  repository_criteria: `This repository is ${id}.`, task_criteria: null, repository_threshold: null, task_threshold: null, ...extra,
});

test("node IDs are folder paths of lowercase segments, at most 128 ASCII characters", () => {
  for (const good of ["technology", "technology/service/rest/go", "a.b/c_d/e-f"]) assert.ok(isGuidanceId(good), good);
  for (const bad of ["", "/a", "a/", "a//b", "a/./b", "a/../b", "A/b", "a b", "é/a", `${"a".repeat(129)}`, ".hidden"]) assert.ok(!isGuidanceId(bad), bad);
  assert.ok(isGuidanceId("a".repeat(128)));
});

test("a repeated key is found before JSON.parse can hide it", () => {
  assert.equal(firstDuplicateJsonKey('{"decisions":{"a/b":false,"a/b":true}}'), "a/b");
  assert.equal(firstDuplicateJsonKey('{"decisions":{"a/b":false,"a\\u002fb":true}}'), "a/b");
  assert.equal(firstDuplicateJsonKey('{"x":{"a":1},"y":{"a":2}}'), null);
  assert.equal(firstDuplicateJsonKey('{"a":"b\\"c","b":[{"a":1},{"a":2}]}'), null);
  assert.equal(firstDuplicateJsonKey("not json"), null);
});

test("the decisions file parser accepts a valid file and refuses each kind of bad one", () => {
  const good = JSON.stringify(file({ "technology/service/rest/go": true, "business-domain/core": false }, { description: "A Go REST service." }));
  const parsed = parseGuidanceDecisions(good);
  assert.ok(parsed.ok);
  assert.deepEqual(parseGuidanceDecisions(`\ufeff${good}`), parsed, "a byte order mark is ignored");
  const expectKind = (text: string, kind: string) => {
    const result = parseGuidanceDecisions(text);
    assert.ok(!result.ok && result.kind === kind, `${kind}: ${JSON.stringify(result)}`);
  };
  expectKind('{"schema":2,"catalog":"c","reviewed_release":"v1","decisions":{"a":false,"a":true}}', "duplicate-key");
  expectKind(JSON.stringify({ ...file({ a: true }), decisions: { a: "true" } }), "invalid");
  expectKind(JSON.stringify({ ...file({ a: true }), decisions: { a: 1 } }), "invalid");
  expectKind(JSON.stringify({ ...file({ a: true }), schema: 1 }), "invalid");
  expectKind(JSON.stringify({ ...file({ a: true }), extra: 1 }), "invalid");
  expectKind(JSON.stringify(file({ "A/b": true })), "invalid");
  expectKind(JSON.stringify(file({ a: true }, { catalog: "bad catalog" })), "invalid");
  expectKind(JSON.stringify(file({ a: true }, { description: "x".repeat(1025) })), "invalid");
  expectKind("{", "malformed");
  expectKind("x".repeat(GUIDANCE_LIMITS.decisionsFileBytes + 1), "oversize");
  const many = Object.fromEntries(Array.from({ length: 1025 }, (_, index) => [`n/${index}`, true]));
  expectKind(JSON.stringify(file(many)), "invalid");
  assert.ok(parseGuidanceDecisions(JSON.stringify(file(Object.fromEntries(Array.from({ length: 1024 }, (_, index) => [`n/${index}`, true]))))).ok);
});

test("a file is written with sorted IDs, a two space indent and a final newline", () => {
  const text = serializeGuidanceDecisions(file({ "b/x": false, "a/y": true }, { description: "d" }));
  assert.equal(text, '{\n  "schema": 2,\n  "catalog": "fixture-catalog",\n  "reviewed_release": "v1.0.0",\n  "description": "d",\n  "decisions": {\n    "a/y": true,\n    "b/x": false\n  }\n}\n');
  const parsed = parseGuidanceDecisions(text);
  assert.ok(parsed.ok);
  assert.equal(serializeGuidanceDecisions(parsed.file), text);
});

test("applying changes keeps every saved ID not named for removal, including IDs the release lost", () => {
  const ids = new Set(["a/one", "a/two", "b/new"]);
  const review = { catalog: "fixture-catalog", release: "v1.1.0", releaseIds: ids };
  const current = file({ "a/one": true, "a/old-name": false });
  const result = applyGuidanceDecisionChanges(current, review, { set: { "a/two": false } });
  assert.ok(result.ok);
  assert.deepEqual(result.file.decisions, { "a/one": true, "a/old-name": false, "a/two": false });
  assert.equal(result.file.reviewed_release, "v1.1.0");
  const removed = applyGuidanceDecisionChanges(current, review, { remove: ["a/old-name"] });
  assert.ok(removed.ok);
  assert.deepEqual(removed.file.decisions, { "a/one": true });
  // A choice never moves: removing the old ID does not create one for a similarly named new node.
  assert.ok(!("b/new" in removed.file.decisions));
});

test("applying changes refuses what it cannot apply, and writes nothing in those cases", () => {
  const review = { catalog: "fixture-catalog", release: "v1.1.0", releaseIds: new Set(["a/one"]) };
  const kind = (current: GuidanceDecisionsFile | null, changes: Parameters<typeof applyGuidanceDecisionChanges>[2], r = review) => {
    const result = applyGuidanceDecisionChanges(current, r, changes);
    assert.ok(!result.ok);
    return result.kind;
  };
  assert.equal(kind(null, { set: { "not/in/release": true } }), "unknown-id");
  assert.equal(kind(file({ "a/one": true }), { remove: ["a/other"] }), "not-saved");
  assert.equal(kind(file({ "a/one": true }), { set: { "a/one": false }, remove: ["a/one"] }), "conflicting");
  assert.equal(kind(file({ "a/one": true }, { catalog: "another-catalog" }), { set: { "a/one": false } }), "wrong-catalog");
  assert.equal(kind(null, { description: "x".repeat(1025) }), "invalid");
  const many = Object.fromEntries(Array.from({ length: 1024 }, (_, index) => [`n/${index}`, true]));
  const ids = new Set([...Object.keys(many), "n/extra"]);
  assert.equal(kind(file(many), { set: { "n/extra": true } }, { ...review, releaseIds: ids }), "invalid");
});

test("removing a choice looks only at saved choices, never at inherited properties", () => {
  const review = { catalog: "fixture-catalog", release: "v1.0.0", releaseIds: new Set(["constructor"]) };
  const result = applyGuidanceDecisionChanges(file({}), review, { remove: ["constructor"] });
  assert.ok(!result.ok && result.kind === "not-saved");
  const saved = applyGuidanceDecisionChanges(file({ constructor: true }), review, { remove: ["constructor"] });
  assert.ok(saved.ok && !("constructor" in saved.file.decisions && Object.hasOwn(saved.file.decisions, "constructor")));
});

test("applying the same answers again changes nothing, and absent means unassessed", () => {
  const review = { catalog: "fixture-catalog", release: "v1.0.0", releaseIds: new Set(["a/one", "a/two"]) };
  const first = applyGuidanceDecisionChanges(null, review, { set: { "a/one": true } });
  assert.ok(first.ok && first.changed);
  assert.deepEqual(first.file.decisions, { "a/one": true });
  const again = applyGuidanceDecisionChanges(first.file, review, { set: { "a/one": true } });
  assert.ok(again.ok && !again.changed);
});

test("catalog pages are checked as one release", () => {
  const expect = { catalog: "fixture-catalog", release: "v1.0.0", indexSha256: "a".repeat(64) };
  const page = (rows: GuidanceCatalogRow[], next: string | null, total: number): GuidanceCatalogPage => ({
    catalog: expect.catalog, schema_version: 2, version: expect.release, index_sha256: expect.indexSha256, total, nodes: rows, next_cursor: next,
  });
  const good = [page([row("a", {}, 0), row("b", {}, 1)], "c1", 3), page([row("c", {}, 2)], null, 3)];
  assert.equal(inconsistentCatalogPages(good, expect), null);
  assert.match(inconsistentCatalogPages([], expect)!, /no page/);
  assert.match(inconsistentCatalogPages([page([row("a", {}, 1)], null, 1)], expect)!, /contiguous/);
  assert.match(inconsistentCatalogPages([page([row("b", {}, 0), row("a", {}, 1)], null, 2)], expect)!, /ascending/);
  assert.match(inconsistentCatalogPages([page([row("a", {}, 0)], null, 2)], expect)!, /fewer or more/);
  assert.match(inconsistentCatalogPages([{ ...good[0]!, total: 9 }, good[1]!], expect)!, /total changed/);
  assert.match(inconsistentCatalogPages([{ ...good[0]!, index_sha256: "b".repeat(64) }, good[1]!], expect)!, /another catalog, release or digest/);
  assert.match(inconsistentCatalogPages([good[0]!], expect)!, /last page/);
});

test("a renamed folder is a new node and the old saved choice stands with its answer", () => {
  const before = { rows: [row("business-domain/payments"), row("business-domain/payments/refunds", { repository_criteria: "refunds" })] };
  const after = { rows: [row("business-domain/billing"), row("business-domain/billing/refunds", { repository_criteria: "refunds" })] };
  const diff = diffGuidanceReleases(before, after);
  assert.deepEqual(diff.added, ["business-domain/billing", "business-domain/billing/refunds"]);
  assert.deepEqual(diff.removed, ["business-domain/payments", "business-domain/payments/refunds"]);
  assert.deepEqual(diff.changed, []);
  const saved = file({ "business-domain/payments": false });
  assert.deepEqual(standOfSavedChoices(saved, after), [{ id: "business-domain/payments", answer: false, state: "gone" }]);
  assert.deepEqual(standOfSavedChoices(saved, before), [{ id: "business-domain/payments", answer: false, state: "current" }]);
  const edited = { rows: [row("business-domain/payments", { repository_criteria: "different" }), before.rows[1]!] };
  assert.deepEqual(diffGuidanceReleases(before, edited).changed, ["business-domain/payments"]);
});

const mcp = { type: "mcp", server: { type: "http", url: "https://guidance.example.test/mcp" }, tool: "select" } as const;
const base = { id: "sel", label: "Selector", stage: "select", transport: mcp } as const;
const setting = { enabled: true, versionsTool: "versions", nodesTool: "nodes" };

test("the manifest setting opts a select-stage MCP shaper in, and nothing else may carry it", () => {
  const ok = ShaperSchema.safeParse({ ...base, guidanceMatching: setting });
  assert.ok(ok.success);
  assert.ok(ShaperManifestSchema.safeParse({ ...base, guidanceMatching: setting, enabled: true }).success);
  for (const bad of [
    { ...base, stage: "gather", guidanceMatching: setting },
    { ...base, stage: "route", guidanceMatching: setting },
    { ...base, transport: { type: "http", url: "https://guidance.example.test/x" }, guidanceMatching: setting },
    { ...base, transport: { type: "builtin", builtin: "repository-files" }, stage: "gather", guidanceMatching: setting },
  ]) assert.ok(!ShaperSchema.safeParse(bad).success, JSON.stringify(bad.stage));
  assert.ok(!ShaperManifestSchema.safeParse({ ...base, stage: "route", guidanceMatching: setting }).success);
});

test("a shaper without the setting parses exactly as before, with no new key", () => {
  const plain = ShaperSchema.parse(base);
  assert.ok(!("guidanceMatching" in plain));
  assert.ok(!("guidanceMatching" in ShaperManifestSchema.parse(base)));
});

test("the setting is strict: unknown keys, missing tools, bad names and repeated rule types are refused", () => {
  const parse = (value: unknown) => GuidanceMatchingSettingSchema.safeParse(value).success;
  assert.ok(parse(setting));
  assert.ok(!parse({ ...setting, extra: true }));
  assert.ok(!parse({ enabled: true, versionsTool: "versions" }));
  assert.ok(!parse({ ...setting, nodesTool: "bad name" }));
  assert.ok(!parse({ ...setting, enabled: "yes" }));
  const rule = { type: "team", files: ["service-meta.yaml"], format: "lines", keys: ["owner"] };
  assert.ok(parse({ ...setting, evidence: { rules: [rule] } }));
  assert.ok(!parse({ ...setting, evidence: { rules: [rule, rule] } }), "one rule per type");
  assert.ok(!parse({ ...setting, evidence: { rules: [{ ...rule, type: "manifest" }] } }), "a built-in type is not configurable");
  assert.ok(!parse({ ...setting, evidence: { rules: [{ ...rule, files: ["../escape"] }] } }));
  assert.ok(!parse({ ...setting, evidence: { rules: [{ ...rule, files: ["/abs"] }] } }));
  assert.ok(!parse({ ...setting, evidence: { rules: [{ ...rule, pattern: ".*" }] } }), "no operator-written patterns");
  for (const glob of ["*.owners.yaml", "svc/?.yaml", "svc/[ab].yaml", "{a,b}.yaml"]) {
    assert.ok(!parse({ ...setting, evidence: { rules: [{ ...rule, files: [glob] }] } }), `a glob is refused: ${glob}`);
  }
  const owners = { type: "team", files: ["CODEOWNERS"], format: "owners", keys: ["owners"] };
  assert.ok(!parse({ ...setting, evidence: { rules: [owners] } }), "an owners rule needs the prefix that makes a token an identifier");
  assert.ok(parse({ ...setting, evidence: { rules: [{ ...owners, valuePrefix: "@example-org/" }] } }));
  assert.ok(!parse({ ...setting, evidence: { rules: Array.from({ length: 17 }, (_, index) => ({ ...rule, type: `team-${index}` })) } }));
});

test("the evidence policy is built from the setting alone, so setup and Gather share it", () => {
  const rule: GuidanceEvidenceRule = { type: "team", files: ["service-meta.yaml"], format: "lines", keys: ["owner"] };
  assert.deepEqual(guidanceEvidencePolicy(null), { schema: 1, rules: [] });
  assert.deepEqual(guidanceEvidencePolicy({ evidence: { rules: [rule] } }), { schema: 1, rules: [rule] });
  assert.deepEqual(guidanceEvidencePolicy(GuidanceMatchingSettingSchema.parse(setting)), { schema: 1, rules: [] });
});

test("no new source names an organization, a tool, a header, a URL or a catalog", () => {
  const roots = ["src/shared/guidance-matching.ts", "src/server/shaping/guidance", "src/server/shaping/guidance-evidence"];
  const files: string[] = [];
  const walk = (path: string) => {
    let entries: string[];
    try { entries = readdirSync(path); } catch { files.push(path); return; }
    for (const entry of entries) walk(join(path, entry));
  };
  for (const entry of roots) walk(join(process.cwd(), entry));
  assert.ok(files.length >= 4, "the sources were found");
  for (const path of files.filter((name) => name.endsWith(".ts"))) {
    const text = readFileSync(path, "utf8");
    assert.doesNotMatch(text, /upstart|bifrost|shared-agentic|get_guidance|route_skills/i, path);
    assert.doesNotMatch(text, /https?:\/\/(?!(?:example|guidance\.example)\.test)/, path);
  }
});

test("a grouped review card stays within what the shared question card accepts", () => {
  assert.equal(GUIDANCE_LIMITS.reviewGroupOptions, PLAN_DECISION_LIMITS.options);
  assert.equal(GUIDANCE_LIMITS.reviewGroupContextChars, DECISION_CONTEXT_MAX_CHARS);
});

test("previous setup run detection is unchanged: the decisions file is not a setup path", () => {
  assert.ok(!isRepoSetupPath(GUIDANCE_DECISIONS_PATH));
  assert.ok(isRepoSetupPath(".agents/repo-facts.json"));
  assert.ok(!(REPO_SETUP_PATHS.exact as readonly string[]).includes(GUIDANCE_DECISIONS_PATH));
  assert.equal(repoSetupPrSignal({ url: "https://github.com/o/r/pull/1", files: [{ path: GUIDANCE_DECISIONS_PATH }] }, []), null);
});
