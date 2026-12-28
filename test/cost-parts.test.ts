import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { LLM_SPEND_ROLES } from "../src/shared/llm-spend.ts";
import { classifyPrLines, COST_PARTS, costPart, pathMatcher, prSizeBand } from "../src/shared/cost-parts.ts";

const home = tempDir("mission-cost-parts-");
process.env.MISSION_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

test("every spend role has a part, and a planning task's charges are planning whatever their role", () => {
  for (const role of LLM_SPEND_ROLES) {
    assert.ok(COST_PARTS.includes(costPart(role, "ship")), role);
    assert.equal(costPart(role, "plan"), "planning");
  }
  assert.equal(costPart(null, "ship"), "coding");
  assert.equal(costPart(null, null), "coding");
  assert.equal(costPart("written-by:a-later-version", "ship"), "overhead");
});

test("lockfiles and generated files are ignored, documentation is separate, and the rest is code", () => {
  const lines = (path: string) => {
    const counts = classifyPrLines([{ path, added: 2, removed: 1 }]);
    return Object.entries(counts).filter(([, count]) => count > 0);
  };
  for (const path of ["package-lock.json", "web/yarn.lock", "go.sum", "test/__snapshots__/a.ts", "a.snap", "public/a.min.js",
    "src/api.generated.ts", "dist/index.js", "packages/x/build/out.js", "vendor/lib.go", "vendor/README.md"]) {
    assert.deepEqual(lines(path), [["ignored", 3]], path);
  }
  for (const path of ["README.md", "docs/guide.html", "packages/x/docs/a.ts", "NOTES.MD"]) {
    assert.deepEqual(lines(path), [["documentation", 3]], path);
  }
  for (const path of ["src/a.ts", "src/distance.ts", "src/build.ts", "test/a.test.ts", "src/docs.ts", "blockchain/lock.ts"]) {
    assert.deepEqual(lines(path), [["code", 3]], path);
  }
});

test("patterns match a name anywhere, or a path from the root when they contain a slash", () => {
  const matches = (pattern: string, path: string) => pathMatcher([pattern])(path);
  assert.equal(matches("docs/archive/*.svg", "docs/archive/a.svg"), true);
  assert.equal(matches("docs/archive/*.svg", "docs/archive/old/a.svg"), false);
  assert.equal(matches("docs/**/*.svg", "docs/archive/old/a.svg"), true);
  assert.equal(matches("docs/**/*.svg", "docs/a.svg"), true, "no folder at all is one of the ways");
  assert.equal(matches("**/*.pb.go", "api.pb.go"), true);
  assert.equal(matches("**/*.pb.go", "src/rpc/api.pb.go"), true);
  assert.equal(matches("**/gen/**/*.go", "gen/a.go"), true);
  assert.equal(matches("**/api.go", "src/other-api.go"), false, "a folder ends at its slash");
  assert.equal(matches("src/**", "src/a/b.ts"), true);
  assert.equal(matches("**/", "a.ts"), false);
  assert.equal(matches("docs/archive/*.svg", "web/docs/archive/a.svg"), false);
  assert.equal(matches("a.b", "axb"), false);
  assert.equal(pathMatcher(["", "  "])("anything"), false);
});

test("size bands follow the limits, and an unanswered or documentation-only pull request has its own", () => {
  const band = (code: number, documentation = 0) => prSizeBand({ code, documentation });
  assert.deepEqual([band(1), band(300), band(301), band(1200), band(1201)], ["low", "low", "medium", "medium", "high"]);
  assert.equal(band(0, 40), "documentation");
  assert.equal(prSizeBand(null), "unknown");
  assert.equal(prSizeBand({ code: 50, documentation: 0 }, { low: 10, medium: 20 }), "high");
});

test("a pull request with more than 100 files is read page by page, and a failed page fails the answer", async () => {
  const gh = join(home, "gh");
  const log = join(home, "calls");
  // Answers like GitHub: 250 files, 100 to a page, the cursor being the next file's index.
  writeFileSync(gh, `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const after = Number(process.argv.find((arg) => arg.startsWith("after="))?.slice(6) ?? 0);
const number = process.argv.find((arg) => arg.startsWith("number=")).slice(7);
appendFileSync(${JSON.stringify(log)}, after + "\\n");
if (number === "2" && after === 100) { console.error("gh: server error (HTTP 502)"); process.exit(1); }
if (number === "3") { console.log(JSON.stringify({ data: { repository: { pullRequest: null } }, errors: [{ message: "Could not resolve" }] })); process.exit(0); }
const noList = number === "4" || (number === "5" && after === 100);
const nodes = Array.from({ length: Math.min(100, 250 - after) }, (_, i) => ({ path: "src/" + (after + i) + ".ts", additions: 1, deletions: 1 }));
console.log(JSON.stringify({ data: { repository: { pullRequest: { state: "MERGED", title: "Large", mergedAt: "2026-06-10T00:00:00Z",
  closedAt: "2026-06-11T00:00:00Z", files: noList ? null : { nodes, pageInfo: { hasNextPage: after + 100 < 250, endCursor: String(after + 100) } } } } } }));
`);
  chmodSync(gh, 0o755);
  process.env.MISSION_GH_BIN = gh;
  const { fetchPrFiles } = await import("../src/server/inspector/github.ts");
  const answer = await fetchPrFiles("acme", "widgets", 1);
  assert.equal(answer.ok, true, answer.error);
  assert.equal(answer.value?.settledAt, Date.parse("2026-06-10T00:00:00Z"));
  assert.equal(new Set(answer.value?.files.map((file) => file.path)).size, 250);
  assert.equal(classifyPrLines(answer.value!.files).code, 500);
  assert.equal(readFileSync(log, "utf8"), "0\n100\n200\n");
  for (const number of [2, 3, 4, 5]) { // 4 and 5 answer with no list at all, which is not an empty one.
    const failed = await fetchPrFiles("acme", "widgets", number);
    assert.equal(failed.ok, false);
    assert.equal(failed.value, undefined);
  }
});
