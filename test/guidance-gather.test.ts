import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import test from "node:test";
import { GuidanceMatchingSettingSchema, guidanceEvidencePolicy, type GuidanceEvidence } from "../src/shared/guidance-matching.ts";
import { ShaperSchema, type ResolvedShaper, type ShapingRequest } from "../src/shared/shaping.ts";
import { collectGuidanceEvidence } from "../src/server/shaping/guidance-evidence/collector.ts";
import { gatherGuidanceEvidence, guidanceEvidenceKey } from "../src/server/shaping/guidance/gather.ts";
import type { OptedInSelector } from "../src/server/shaping/guidance/selector.ts";
import { guidanceSetupRead } from "../src/server/shaping/guidance/setup-entry.ts";
import type { CatalogToolCall } from "../src/server/shaping/guidance/catalog.ts";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const SETTING = GuidanceMatchingSettingSchema.parse({
  enabled: true, versionsTool: "versions", nodesTool: "nodes",
  evidence: { rules: [{ type: "team", files: ["service-meta.yaml"], format: "lines", keys: ["owner"] }] },
});
const SHAPER = ShaperSchema.parse({
  id: "sel", label: "Selector", stage: "select", guidanceMatching: SETTING,
  transport: { type: "mcp", server: { type: "http", url: "https://guidance.example.test/mcp" }, tool: "select" },
});
const resolved = { shaper: SHAPER, origin: "registered", stored: null, sha256: null, root: null, repositories: ["repo"] } as unknown as ResolvedShaper;
const ONE = { kind: "one", resolved, setting: SETTING, policy: guidanceEvidencePolicy(SETTING) } as unknown as OptedInSelector;

const FILES = {
  "package.json": JSON.stringify({ name: "web", dependencies: { express: "^4.0.0" } }),
  "AGENTS.md": "# Web\nA small web service.\n",
  "CODEOWNERS": "* @example-org/platform-team person@example.test\n",
  "service-meta.yaml": "owner: platform-team\n",
  "src/index.ts": "export {};\n",
  "test/index.test.ts": "export {};\n",
};

function repository(extra: Record<string, string> = {}): string {
  const dir = realpathSync(tempDir("guidance-gather-"));
  seedGitRepo(dir, { files: { ...FILES, ...extra }, message: "seed" });
  return dir;
}
const request = (path: string): Pick<ShapingRequest, "repo" | "context"> => ({
  repo: { name: "repo", path },
  context: { target: "repo-01" } as ShapingRequest["context"],
});
const emptyCatalog: CatalogToolCall = async (tool) => tool === "versions"
  ? { kind: "data", data: { guidance: { catalog: "fixture-catalog", schema_version: 2, default: "v1.0.0", versions: { "v1.0.0": "a".repeat(64) }, capabilities: { catalog: true } } } }
  : { kind: "data", data: { catalog: "fixture-catalog", schema_version: 2, version: "v1.0.0", index_sha256: "a".repeat(64), total: 0, nodes: [], next_cursor: null } };

test("setup and Gather produce byte-identical evidence for an identical checkout and policy", async () => {
  const dir = repository();
  const scope = { shared: new Map<string, unknown>() };
  const gathered = await gatherGuidanceEvidence(request(dir), { signal: new AbortController().signal, scope }, { selector: ONE });
  assert.ok(gathered);
  const reply = await guidanceSetupRead({ checkout: dir, repository: "repo" }, { repoSlot: "repo-01", page: 1 }, { selector: ONE, call: emptyCatalog });
  assert.ok(reply.configured && reply.available);
  assert.equal(JSON.stringify(reply.evidence?.package), JSON.stringify(gathered));
  assert.equal(scope.shared.get(guidanceEvidenceKey("repo-01")), gathered, "kept in the run's scope only");
  assert.ok(gathered.signals.some((signal) => signal.type === "team" && signal.value === "platform-team"), "the configured rule ran");
  assert.ok(gathered.signals.some((signal) => signal.type === "dependency" && signal.value === "express"));
  assert.doesNotMatch(JSON.stringify(gathered), /person@example\.test/, "a personal contact is never exported");
  assert.ok(JSON.stringify(gathered).length <= 16 * 1024);
});

test("a configured rule is the only source of organization-specific signals", async () => {
  const dir = repository();
  const plain = await collectGuidanceEvidence({ root: dir, repository: "repo", policy: guidanceEvidencePolicy(null), signal: new AbortController().signal });
  assert.ok(!plain.signals.some((signal) => signal.type === "team"), "without the rule there is no team signal");
});

test("with no opted-in selector Gather lists nothing, reads nothing and keeps nothing", async () => {
  const dir = repository();
  let collected = 0;
  const scope = { shared: new Map<string, unknown>() };
  const result = await gatherGuidanceEvidence(request(dir), { signal: new AbortController().signal, scope }, {
    selector: { kind: "none" }, collect: (async () => { collected++; return {} as GuidanceEvidence; }) as typeof collectGuidanceEvidence,
  });
  assert.equal(result, null);
  assert.equal(collected, 0);
  assert.equal(scope.shared.size, 0);
  assert.equal(await gatherGuidanceEvidence(request(dir), { signal: new AbortController().signal, scope }, { selector: { kind: "ambiguous", ids: ["a", "b"] } }), null);
});

test("only the reviewed description reaches the package, and a legacy facts file is never read", async () => {
  const facts = '{\n  "language": "go",\n  "description": "A legacy description",\n  "verified_at": "2020-01-01T00:00:00Z"\n}\n';
  const dir = repository({
    ".agents/repo-facts.json": facts,
    ".agents/guidance-decisions.json": `${JSON.stringify({ schema: 2, catalog: "fixture-catalog", reviewed_release: "v1.0.0", description: "The reviewed description.", decisions: {} })}\n`,
  });
  const scope = { shared: new Map<string, unknown>() };
  const stale = await gatherGuidanceEvidence(request(dir), { signal: new AbortController().signal, scope }, { selector: ONE });
  assert.equal(stale?.description, "The reviewed description.");
  assert.doesNotMatch(JSON.stringify(stale), /legacy description|2020-01-01/);
  // The decisions are unchanged whatever the facts look like.
  const reply = await guidanceSetupRead({ checkout: dir, repository: "repo" }, { repoSlot: "repo-01", page: 1 }, { selector: ONE, call: emptyCatalog });
  assert.ok(reply.configured && reply.available);
  assert.deepEqual(reply.decisions?.saved, []);
});

test("a malformed decisions file adds no description, and a missing worktree or a stopped call gathers nothing", async () => {
  const dir = repository({ ".agents/guidance-decisions.json": '{"decisions":{"a":true,"a":false}}' });
  const scope = { shared: new Map<string, unknown>() };
  const evidence = await gatherGuidanceEvidence(request(dir), { signal: new AbortController().signal, scope }, { selector: ONE });
  assert.equal(evidence?.description, undefined);
  assert.equal(await gatherGuidanceEvidence({ repo: { name: "repo" }, context: request(dir).context }, { signal: new AbortController().signal, scope }, { selector: ONE }), null);
  const stopped = new AbortController();
  stopped.abort();
  assert.equal(await gatherGuidanceEvidence(request(dir), { signal: stopped.signal, scope }, { selector: ONE }), null);
});
