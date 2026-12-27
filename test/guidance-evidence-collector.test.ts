// The guidance evidence collector against real temporary git work trees: determinism, the 16 KiB
// package budget, workspaces, roles, hostile and secret-bearing content, configured rules, and
// every way the inventory can be missing. Nothing here talks to a network or a model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { GUIDANCE_LIMITS, GuidanceEvidenceSchema, type GuidanceEvidence, type GuidanceEvidenceRule } from "../src/shared/guidance-matching.ts";
import { collectGuidanceEvidence } from "../src/server/shaping/guidance-evidence/collector.ts";
import { NODE_REPOSITORY_FILES_FS, readWorktreeFile, type RepositoryFilesFs } from "../src/server/shaping/builtin/repository-files.ts";
import { stubRun } from "../src/server/util/exec.ts";
import { FIXTURE_GIT_ENV } from "./helpers/fixture-git-env.ts";
import { tempDir } from "./temp-root.mjs";

const base = realpathSync(tempDir("mission-guidance-evidence-"));
after(() => rmSync(base, { recursive: true, force: true }));

let counter = 0;
const GIT_ENV = { ...FIXTURE_GIT_ENV, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function git(dir: string, args: string[], input?: string): string {
  return execFileSync("git", ["-C", dir, "-c", "user.email=t@test", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
    env: GIT_ENV,
    stdio: "pipe",
    ...(input !== undefined ? { input } : {}),
  }).toString();
}

function write(dir: string, files: Record<string, string>): void {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
}

/** A git work tree holding `files`, all tracked (`-f`, so an ignore file elsewhere cannot hide one). */
function repo(files: Record<string, string>, track = true): string {
  const dir = join(base, `repo-${++counter}`);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env: GIT_ENV });
  write(dir, files);
  if (track) git(dir, ["add", "-f", "-A"]);
  return dir;
}

/** Track paths that exist only in the index, which is enough for an inventory and cheap for thousands. */
function trackIndexOnly(dir: string, paths: readonly string[]): void {
  const oid = git(dir, ["hash-object", "-w", "--stdin"], "").trim();
  git(dir, ["update-index", "--add", "-z", "--index-info"], paths.map((path) => `100644 ${oid}\t${path}\0`).join(""));
}

const POLICY = { schema: 1 as const, rules: [] as GuidanceEvidenceRule[] };

async function collect(dir: string, extra: Partial<Parameters<typeof collectGuidanceEvidence>[0]> = {}): Promise<GuidanceEvidence> {
  return collectGuidanceEvidence({ root: dir, repository: "demo", policy: POLICY, signal: new AbortController().signal, ...extra });
}

function bytes(evidence: GuidanceEvidence): number {
  return Buffer.byteLength(JSON.stringify(evidence));
}

function assertValid(evidence: GuidanceEvidence): void {
  assert.equal(GuidanceEvidenceSchema.safeParse(evidence).success, true);
  assert.ok(bytes(evidence) <= GUIDANCE_LIMITS.evidenceBytes, `package is ${bytes(evidence)} bytes`);
}

const pkg = (dependencies: Record<string, string>, extra: Record<string, unknown> = {}): string => JSON.stringify({ dependencies, ...extra });

/* ------------------------------------------------------------------ determinism, shape */

test("identical trees give byte-identical packages, however often and wherever they are collected", async () => {
  const files = {
    "package.json": pkg({ react: "1", zod: "3" }, { workspaces: ["packages/*"] }),
    "packages/b/package.json": pkg({ express: "4" }),
    "packages/a/package.json": pkg({ hono: "4" }),
    "packages/a/src/index.ts": "export {};",
    "requirements.txt": "flask==3\nrequests\n",
    "main.py": "print(1)",
    "AGENTS.md": "# Guide\n\nUse the thing.\n",
  };
  const first = repo(files);
  const second = repo(files);
  const a = JSON.stringify(await collect(first));
  assert.equal(JSON.stringify(await collect(first)), a);
  assert.equal(JSON.stringify(await collect(second)), a);
  const evidence = JSON.parse(a) as GuidanceEvidence;
  assert.equal(evidence.scope.inventory, "complete");
  assert.equal(evidence.coverage.untrackedExcluded, true);
});

test("a huge tree with many manifests and non-ASCII names stays within 16 KiB and keeps a valid envelope", async () => {
  const dir = repo({});
  const manifests: Record<string, string> = {};
  const deps = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`library-number-${i}`, "1.0.0"]));
  for (let i = 0; i < 60; i++) manifests[`services/svc-${String(i).padStart(2, "0")}/package.json`] = pkg(deps);
  manifests["package.json"] = pkg({ react: "1", ...deps });
  write(dir, manifests);
  git(dir, ["add", "-f", "-A"]);
  const bulk: string[] = [];
  for (let i = 0; i < 3200; i++) bulk.push(`src/módulo-${i % 40}/ファイル-${i}.ts`, `docs/章${i % 30}/ページ-${i}.md`);
  trackIndexOnly(dir, bulk);
  const evidence = await collect(dir);
  assertValid(evidence);
  assert.equal(evidence.scope.inventory, "complete");
  assert.ok(evidence.coverage.paths >= 6400);
  assert.ok(evidence.signals.length > 0);
  assert.ok(evidence.structure.omitted.samples + evidence.structure.omitted.components > 0 || evidence.structure.samples.length > 0);
  assert.ok(bytes(evidence) > 8_000, "the fixture is large enough to press on the budget");
});

test("deep declared workspace members are components, resolved inside the tracked tree only", async () => {
  const dir = repo({
    "package.json": JSON.stringify({ workspaces: ["packages/*/*", "tools/*", "missing/*"] }),
    "packages/web/app/package.json": pkg({ react: "1" }),
    "packages/web/ui/package.json": pkg({ vue: "3" }),
    "packages/api/core/package.json": pkg({ fastify: "4" }),
    "tools/lint/package.json": pkg({}),
    "tools/notes/readme.md": "not a member",
  });
  const evidence = await collect(dir);
  assertValid(evidence);
  const paths = evidence.structure.components.map((component) => component.path);
  for (const member of ["packages/web/app", "packages/web/ui", "packages/api/core", "tools/lint"]) assert.ok(paths.includes(member), member);
  assert.ok(!paths.includes("tools/notes"));
  assert.equal(evidence.coverage.unresolvedWorkspaceGlobs, 1);
  assert.equal(evidence.coverage.memberLimitReached, false);
  assert.ok(evidence.signals.some((signal) => signal.type === "framework" && signal.value === "fastify" && signal.component === "packages/api/core"));
});

test("members beyond the limit are reported, never silently dropped", async () => {
  const files: Record<string, string> = { "package.json": JSON.stringify({ workspaces: ["pkgs/*"] }) };
  for (let i = 0; i < 140; i++) files[`pkgs/p${String(i).padStart(3, "0")}/package.json`] = pkg({ react: "1" });
  const evidence = await collect(repo(files));
  assertValid(evidence);
  assert.equal(evidence.coverage.memberLimitReached, true);
  assert.ok(evidence.coverage.inspected <= GUIDANCE_LIMITS.inspectedInputs);
});

test("test-heavy trees summarize test and e2e counts first and give their samples an eighth of the structure budget", async () => {
  const dir = repo({ "package.json": pkg({ react: "1" }), "src/app.ts": "x", "src/lib/util.ts": "x", "e2e/specs/one.spec.ts": "x" });
  const bulk: string[] = [];
  for (let i = 0; i < 1500; i++) bulk.push(`test/unit/area-${i % 20}/case-${i}.test.ts`, `e2e/specs/flow-${i}.spec.ts`);
  trackIndexOnly(dir, bulk);
  const evidence = await collect(dir);
  assertValid(evidence);
  const test = evidence.structure.components.find((component) => component.path === "test");
  const e2e = evidence.structure.components.find((component) => component.path === "e2e");
  assert.equal(test?.role, "test");
  assert.equal(test?.files, 1500);
  assert.equal(e2e?.role, "e2e");
  assert.equal(e2e?.files, 1501);
  const compactSamples = evidence.structure.samples.filter((sample) => sample.startsWith("test/") || sample.startsWith("e2e/"));
  const compactBytes = compactSamples.reduce((sum, sample) => sum + Buffer.byteLength(JSON.stringify(sample)) + 1, 0);
  assert.ok(compactBytes <= GUIDANCE_LIMITS.evidenceBudget.structure / GUIDANCE_LIMITS.testSampleShareDenominator, `${compactBytes} bytes of test samples`);
  assert.ok(evidence.structure.samples.includes("src/app.ts"));
  // Test and e2e components come right after the root, before first-party components.
  assert.deepEqual(evidence.structure.components.slice(0, 3).map((component) => component.path), [".", "e2e", "test"]);
});

test("evidence left out by an extraction limit or an unreadable input is reported in the coverage", async () => {
  const quiet = await collect(repo({ "package.json": pkg({ express: "4" }), "api/openapi.yaml": "openapi: 3.0.0\npaths:\n  /a: {}\n", "src/a.ts": "x" }));
  assert.equal(quiet.coverage.extractionLimited, false);
  assert.equal(quiet.coverage.unreadableInputs, 0);

  // More dependencies than one manifest may report: the rest are left out and the package says so.
  const many = Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`dep-${String(index).padStart(2, "0")}`, "1"]));
  const heavy = await collect(repo({ "package.json": pkg(many), "src/a.ts": "x" }));
  assert.equal(heavy.coverage.extractionLimited, true);

  // The same for Python lists, which are cut before any single dependency is added: project, optional and group lists.
  const names = (count: number) => Array.from({ length: count }, (_, index) => `"lib-${String(index).padStart(2, "0")}"`).join(", ");
  const python = await collect(repo({ "pyproject.toml": `[project]\nname = "demo"\ndependencies = [${names(70)}]\n`, "src/a.py": "x" }));
  assert.equal(python.coverage.extractionLimited, true);
  const group = await collect(repo({ "pyproject.toml": `[project]\nname = "demo"\ndependencies = ["fastapi"]\n[project.optional-dependencies]\nextra = [${names(70)}]\n`, "src/a.py": "x" }));
  assert.equal(group.coverage.extractionLimited, true);
  const short = await collect(repo({ "pyproject.toml": `[project]\nname = "demo"\ndependencies = [${names(10)}]\n`, "src/a.py": "x" }));
  assert.equal(short.coverage.extractionLimited, false);
  // A workspace list longer than the cap hides members, so it is reported too.
  const workspaces = JSON.stringify({ name: "mono", workspaces: Array.from({ length: 70 }, (_, index) => `packages/p${index}`) });
  assert.equal((await collect(repo({ "package.json": workspaces, "src/a.ts": "x" }))).coverage.extractionLimited, true);

  // A setup.py is never read, so what it declares is unknown and the package says so.
  assert.equal((await collect(repo({ "setup.py": "from setuptools import setup\nsetup(install_requires=['flask'])\n", "src/a.py": "x" }))).coverage.extractionLimited, true);
  // A configured rule that names one basename matches more tracked files than the per-rule limit.
  const ruleFiles = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`${"d/".repeat(index)}service-meta.yaml`, `owner: team-${index}\n`]));
  const ruled = await collect(repo({ ...ruleFiles, "src/a.ts": "x" }), { policy: { schema: 1, rules: [{ type: "team", files: ["service-meta.yaml"], format: "lines", keys: ["owner"] }] } });
  assert.equal(ruled.coverage.extractionLimited, true);
  const fewRuleFiles = await collect(repo({ "service-meta.yaml": "owner: team-a\n", "src/a.ts": "x" }), { policy: { schema: 1, rules: [{ type: "team", files: ["service-meta.yaml"], format: "lines", keys: ["owner"] }] } });
  assert.equal(fewRuleFiles.coverage.extractionLimited, false);

  // More API definitions in one folder than are read, and more than the read limit overall.
  const crowded = await collect(repo({
    "api/openapi.yaml": "openapi: 3.0.0\npaths: {}\n", "api/openapi-v2.yaml": "openapi: 3.0.0\npaths: {}\n", "api/openapi-v3.yaml": "openapi: 3.0.0\npaths: {}\n",
  }));
  assert.equal(crowded.coverage.extractionLimited, true);
  const wide = await collect(repo(Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`svc${index}/openapi.yaml`, "openapi: 3.0.0\npaths: {}\n"]))));
  assert.equal(wide.coverage.extractionLimited, true);

  // A tracked manifest that cannot be read is counted, not silently treated as having no dependencies.
  const dir = repo({ "package.json": pkg({ express: "4" }), "src/a.ts": "x" });
  rmSync(join(dir, "package.json"));
  const unreadable = await collect(dir);
  assert.ok(unreadable.coverage.unreadableInputs >= 1);
  assert.ok(!unreadable.signals.some((signal) => signal.value === "express"));
  assertValid(unreadable);
});

test("Cargo dependencies declared for one platform are read like the others", async () => {
  const evidence = await collect(repo({
    "Cargo.toml": "[package]\nname = \"demo\"\n[dependencies]\nserde = \"1\"\n[target.'cfg(unix)'.dependencies]\naxum = \"0.7\"\n[target.'cfg(windows)'.dev-dependencies]\ntokio-test = \"0.4\"\n",
    "src/main.rs": "fn main() {}",
  }));
  const values = new Set(evidence.signals.map((signal) => `${signal.type}:${signal.value}`));
  for (const expected of ["dependency:serde", "dependency:axum"]) assert.ok(values.has(expected), expected);
  assert.ok(values.has("framework:axum") || values.has("dependency:axum"));
});

test("a Dockerfile stage alias does not hide the external image of the same name", async () => {
  const evidence = await collect(repo({
    "Dockerfile": "FROM node:20 AS node\nRUN true\nFROM node AS final\nFROM builder AS app\n",
    "src/a.ts": "x",
  }));
  const names = evidence.signals.filter((signal) => signal.type === "dependency").map((signal) => signal.value);
  assert.ok(names.includes("node"), "the first FROM names an external image");
  // `FROM node AS final` names the earlier stage `node`, and `builder` was never declared, so it is external.
  assert.ok(names.includes("builder"));
});

test("a configured rule that reads more values than one file may report says so", async () => {
  const values = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`v${index}`, `team-${index}`]));
  const rules: GuidanceEvidenceRule[] = [{ type: "team", files: ["service-meta.json"], format: "json", keys: ["owners"] }];
  const many = await collect(repo({ "service-meta.json": JSON.stringify({ owners: Object.values(values) }), "src/a.ts": "x" }), { policy: { schema: 1, rules } });
  assert.equal(many.coverage.extractionLimited, true);
  const few = await collect(repo({ "service-meta.json": JSON.stringify({ owners: ["team-a", "team-b"] }), "src/a.ts": "x" }), { policy: { schema: 1, rules } });
  assert.equal(few.coverage.extractionLimited, false);
});

test("an absolute path anywhere in a configured value or the summary is removed and counted", async () => {
  const dir = repo({
    "service-meta.yaml": "owner: /data/private-client\nname: ok\n",
    "AGENTS.md": "# Notes\nBuilds read /data/private-client/secrets and @scope/pkg stays.\n",
    "src/a.ts": "x",
  });
  const evidence = await collect(dir, { policy: { schema: 1, rules: [{ type: "team", files: ["service-meta.yaml"], format: "lines", keys: ["owner"] }] } });
  const json = JSON.stringify(evidence);
  assert.ok(!json.includes("private-client"), "no path outside the listed roots survives");
  assert.ok(json.includes("@scope/pkg"), "a scoped package name is not a path");
  assert.ok(evidence.filtered.absolutePaths >= 1);
});

test("a deeply nested fixture folder never becomes the product's language", async () => {
  const evidence = await collect(repo({
    "package.json": pkg({ express: "4" }),
    "src/app.ts": "x",
    "src/parser/fixtures/sample/a/b/main.py": "print(1)",
    "src/parser/fixtures/sample/a/b/other.py": "print(2)",
  }));
  assert.ok(!evidence.signals.some((signal) => signal.type === "language" && signal.value === "python"));
  assert.ok(evidence.signals.some((signal) => signal.type === "language" && signal.value === "typescript"));
});

test("a reserved floor for a non-core signal survives a flood of dependency signals", async () => {
  const manifests = Object.fromEntries(Array.from({ length: 13 }, (_, index) => [`pkg${index}/package.json`, pkg(Object.fromEntries(Array.from({ length: 40 }, (_, dep) => [`dep-${index}-${dep}`, "1"])))]));
  const evidence = await collect(repo({ ...manifests, "z/openapi.yaml": "openapi: 3.0.0\npaths:\n  /a: {}\n", "src/a.ts": "x" }));
  assert.ok(evidence.signals.some((signal) => signal.type === "api-definition"), "the API definition keeps its reserved floor");
  assertValid(evidence);
});

test("infra-only dependencies in a subfolder are the subfolder's, not the repository's stack", async () => {
  const dir = repo({
    "requirements.txt": "fastapi\nrequests\n",
    "app/main.py": "print(1)",
    "infra/package.json": pkg({ "aws-cdk-lib": "2" }),
    "infra/bin/stack.ts": "x",
  });
  const evidence = await collect(dir);
  const root = evidence.structure.components.find((component) => component.path === ".")!;
  const infra = evidence.structure.components.find((component) => component.path === "infra")!;
  assert.equal(infra.role, "infrastructure");
  assert.ok(infra.indicators.includes("cdk"));
  assert.ok(!root.indicators.includes("cdk") && !root.indicators.includes("npm"));
  const cdk = evidence.signals.find((signal) => signal.value === "aws-cdk-lib");
  assert.equal(cdk?.role, "infrastructure");
  assert.equal(cdk?.component, "infra");
  assert.ok(evidence.signals.some((signal) => signal.value === "fastapi" && signal.role === "application"));
});

test("a fixture under test/ never establishes a production stack", async () => {
  const dir = repo({
    "go.mod": "module example\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.9.0\n)\n",
    "main.go": "package main",
    "test/fixtures/legacy-app/package.json": pkg({ express: "4", "@nestjs/core": "10" }),
    "test/fixtures/legacy-app/index.js": "x",
  });
  const evidence = await collect(dir);
  const root = evidence.structure.components.find((component) => component.path === ".")!;
  assert.ok(root.indicators.includes("gin") && root.indicators.includes("go"));
  assert.ok(!root.indicators.includes("express") && !root.indicators.includes("nestjs") && !root.indicators.includes("npm"));
  const fixtureSignals = evidence.signals.filter((signal) => signal.source.startsWith("test/"));
  assert.ok(fixtureSignals.length > 0);
  assert.ok(fixtureSignals.every((signal) => signal.role === "test"));
  assert.ok(!evidence.signals.some((signal) => signal.role === "application" && ["express", "nestjs"].includes(signal.value)));
});

test("manifest extractors keep identifiers only: no versions, hosts, registries or URLs", async () => {
  const dir = repo({
    "go.mod": "module host.example/team/service\n\nrequire host.example/org/lib/v2 v2.1.0\n",
    "native/Package.swift": 'let p = Package(dependencies: [.package(url: "https://host.example/owner/swift-tool.git", from: "1.0.0")])',
    "Dockerfile": "FROM registry.example.com:5000/team/python:3.12-slim AS build\nFROM build\nFROM scratch\n",
    "pom.xml": "<project><dependencies><dependency><groupId>g</groupId><artifactId>spring-boot-starter-web</artifactId><version>3</version></dependency></dependencies></project>",
    "Gemfile": "gem 'rails', '~> 7.0'\n",
    "mix.exs": "defp deps do [{:phoenix, \"~> 1.7\"}] end",
  });
  const json = JSON.stringify(await collect(dir));
  for (const forbidden of ["host.example", "registry.example", "https://", "3.12", "1.0.0", "~> 7", "2.1.0"]) assert.ok(!json.includes(forbidden), forbidden);
  const evidence = JSON.parse(json) as GuidanceEvidence;
  const values = new Set(evidence.signals.map((signal) => `${signal.type}:${signal.value}`));
  for (const expected of ["dependency:swift-tool", "dependency:python", "dependency:org/lib", "framework:spring-boot", "framework:rails", "framework:phoenix"]) {
    assert.ok(values.has(expected), expected);
  }
});

test("an API definition is never reported as served; only a recognized client copy is marked not served", async () => {
  const dir = repo({
    "api/openapi.yaml": "openapi: 3.0.0\npaths:\n  /a: {}\n",
    "sdk/client/openapi.yaml": "openapi: 3.0.0\npaths:\n  /a: {}\n",
    // A consumed copy outside any client-named folder looks exactly like a served one.
    "api/proto/payments.proto": "syntax = \"proto3\";\nservice Payments { rpc Get(Req) returns (Res); }\n",
    "vendor-contracts/schema.graphql": "type Query { orders: [Order] }\n",
    "proto/types.proto": "message Req {}\n",
  });
  const evidence = await collect(dir);
  const api = evidence.signals.filter((signal) => signal.type === "api-definition");
  assert.ok(api.every((signal) => signal.served !== true), "served is never true");
  assert.equal("served" in (api.find((signal) => signal.source === "api/openapi.yaml") ?? {}), false);
  assert.equal(api.find((signal) => signal.source === "sdk/client/openapi.yaml")?.served, false);
  const consumed = api.find((signal) => signal.source === "api/proto/payments.proto");
  assert.equal(consumed?.value, "grpc");
  assert.equal("served" in (consumed ?? {}), false, "a consumed definition outside a client folder is unknown, not served");
  assert.equal("served" in (api.find((signal) => signal.source === "vendor-contracts/schema.graphql") ?? {}), false);
  const messages = api.find((signal) => signal.source === "proto/types.proto");
  assert.equal(messages?.value, "protobuf");
  assert.equal("served" in (messages ?? {}), false);
});

/* ------------------------------------------------------------------ the inventory */

test("without git the package is unavailable and no directory is walked", async () => {
  const dir = repo({ "package.json": pkg({ react: "1" }) });
  const calls: string[] = [];
  const spy: RepositoryFilesFs = {
    realpath: (target) => { calls.push(`realpath ${target}`); return NODE_REPOSITORY_FILES_FS.realpath(target); },
    lstat: (target) => { calls.push(`lstat ${target}`); return NODE_REPOSITORY_FILES_FS.lstat(target); },
    open: (target, flags) => { calls.push(`open ${target}`); return NODE_REPOSITORY_FILES_FS.open(target, flags); },
  };
  const missing = async () => ({ ...stubRun({ stdout: "", stderr: "git not found", code: 1 }), childPid: null });
  const evidence = await collect(dir, { deps: { run: missing as never, fs: spy } });
  assertValid(evidence);
  assert.equal(evidence.scope.inventory, "unavailable");
  assert.equal(evidence.scope.reason, "git-unavailable");
  assert.deepEqual(evidence.signals, []);
  assert.deepEqual(evidence.structure.components, []);
  assert.deepEqual(calls, [], "no filesystem call at all");
  const throws = async () => { throw new Error("spawn failed"); };
  assert.equal((await collect(dir, { deps: { run: throws as never } })).scope.reason, "git-unavailable");
});

test("the collector never lists a directory: no readdir, glob or walk appears in its sources", () => {
  const folder = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "server", "shaping", "guidance-evidence");
  for (const name of readdirSync(folder)) {
    const source = readFileSync(join(folder, name), "utf8");
    assert.ok(!/\b(readdir|readdirSync|opendir|opendirSync|scandir|globSync)\b|\bfs\.glob|\bglob\(/.test(source), `${name} lists a directory`);
  }
});

test("nothing a repository configures runs while it is inventoried", async () => {
  const dir = repo({ "package.json": pkg({ react: "1" }) });
  const marker = join(dir, "..", `ran-${counter}`);
  const script = join(base, `hook-${counter}.sh`);
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  git(dir, ["config", "core.fsmonitor", script]);
  git(dir, ["config", "core.hooksPath", base]);
  git(dir, ["config", "core.pager", script]);
  git(dir, ["config", "core.sshCommand", script]);
  git(dir, ["config", "diff.external", script]);
  const evidence = await collect(dir);
  assert.equal(evidence.scope.inventory, "complete");
  assert.equal(existsSync(marker), false);
});

test("a directory that is not a work tree is not a checkout", async () => {
  const dir = join(base, `plain-${++counter}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), pkg({ react: "1" }));
  const evidence = await collect(dir);
  assertValid(evidence);
  assert.equal(evidence.scope.inventory, "unavailable");
  assert.equal(evidence.scope.reason, "not-a-checkout");
  assert.ok(!JSON.stringify(evidence).includes("react"), "no file of a plain directory is read");
});

test("untracked files are never listed or read", async () => {
  const dir = repo({ "package.json": pkg({ react: "1" }) });
  write(dir, {
    "untracked-notes.txt": "x",
    "extra/package.json": pkg({ "untracked-only-dependency": "1" }),
    "AGENTS.md": "untracked summary text",
  });
  const evidence = await collect(dir);
  const json = JSON.stringify(evidence);
  assert.equal(evidence.coverage.untrackedExcluded, true);
  for (const leaked of ["untracked-notes", "untracked-only-dependency", "untracked summary", "extra/"]) assert.ok(!json.includes(leaked), leaked);
  assert.equal(evidence.summary, undefined);
});

test("more than 25,000 tracked paths is a partial inventory that still proves the priority manifests", async () => {
  const dir = repo({ "zz/package.json": pkg({ "late-listed-dependency": "1" }) });
  const bulk: string[] = [];
  for (let i = 0; i < 25_100; i++) bulk.push(`a/${i}.txt`);
  trackIndexOnly(dir, bulk);
  const evidence = await collect(dir);
  assertValid(evidence);
  assert.equal(evidence.scope.inventory, "partial");
  assert.equal(evidence.scope.reason, "path-limit");
  assert.ok(evidence.signals.some((signal) => signal.type === "manifest" && signal.source === "zz/package.json"));
  assert.ok(evidence.signals.some((signal) => signal.value === "late-listed-dependency"));
});

test("a listing past 2 MiB is cut at a whole path and reported as the byte limit", async () => {
  const dir = repo({ "zz/package.json": pkg({ react: "1" }) });
  const bulk: string[] = [];
  for (let i = 0; i < 12_000; i++) bulk.push(`d${i % 40}/${String(i).padStart(6, "0")}-${"n".repeat(180)}.txt`);
  trackIndexOnly(dir, bulk);
  const evidence = await collect(dir);
  assertValid(evidence);
  assert.equal(evidence.scope.inventory, "partial");
  assert.equal(evidence.scope.reason, "byte-limit");
  assert.ok(evidence.coverage.paths < 12_000 && evidence.coverage.paths > 1000);
  assert.ok(evidence.signals.some((signal) => signal.source === "zz/package.json"));
});

test("a stopped signal gives a valid partial package: before the run, and in the middle of it", async () => {
  const dir = repo({
    "package.json": pkg({ react: "1" }, { workspaces: ["packages/*"] }),
    "packages/a/package.json": pkg({ vue: "3" }),
    "AGENTS.md": "# Guide\n",
  });
  const early = new AbortController();
  early.abort();
  const before = await collect(dir, { signal: early.signal });
  assertValid(before);
  assert.equal(before.scope.inventory, "unavailable");
  assert.equal(before.scope.reason, "stopped");

  const mid = new AbortController();
  const stopping: RepositoryFilesFs = {
    ...NODE_REPOSITORY_FILES_FS,
    open: async (target, flags) => {
      mid.abort();
      return NODE_REPOSITORY_FILES_FS.open(target, flags);
    },
  };
  const during = await collect(dir, { signal: mid.signal, deps: { fs: stopping } });
  assertValid(during);
  assert.equal(during.scope.inventory, "partial");
  assert.equal(during.scope.reason, "stopped");
  assert.ok(during.signals.some((signal) => signal.type === "manifest"), "names found before the stop are kept");
  assert.ok(!during.signals.some((signal) => signal.value === "vue"));

  const timeout = new AbortController();
  timeout.abort(new DOMException("timed out", "TimeoutError"));
  assert.equal((await collect(dir, { signal: timeout.signal })).scope.reason, "timeout");
  assert.equal((await collect(dir, { deadline: 1000, deps: { now: () => 5000 } })).scope.reason, "timeout");
});

/* ------------------------------------------------------------------ hostile content */

test("links, submodules, odd names and non-regular files are never read or named", async () => {
  const outside = join(base, `outside-${++counter}`);
  write(outside, {
    "owners.txt": "* @leaked/outside-team\n",
    "other/package.json": pkg({ "outside-dependency": "1" }),
    "agents.md": "# outside summary\n",
  });
  const dir = repo({
    "package.json": JSON.stringify({ workspaces: ["linked-dir", "plain-dir"] }),
    "linked-dir/package.json": pkg({ "inner-dependency": "1" }),
    "plain-dir/package.json": pkg({ "plain-dependency": "1" }),
    "AGENTS.md": "# real summary\n",
    "docs/CODEOWNERS": "* @real/team\n",
    "..hidden/file.ts": "x",
    "weird\nname.ts": "x",
    "ctl\u0007char.ts": "x",
    "a/..b/c.ts": "x",
  });
  // A tracked link to a file outside the work tree.
  symlinkSync(join(outside, "owners.txt"), join(dir, ".github-owners"));
  git(dir, ["add", "-f", ".github-owners"]);
  // A submodule entry.
  git(dir, ["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor-sub`]);
  // After tracking, the parent directory, AGENTS.md and CODEOWNERS are swapped for links and a pipe.
  renameSync(join(dir, "linked-dir"), join(dir, "linked-dir-real"));
  symlinkSync(join(outside, "other"), join(dir, "linked-dir"));
  rmSync(join(dir, "AGENTS.md"));
  symlinkSync(join(outside, "agents.md"), join(dir, "AGENTS.md"));
  rmSync(join(dir, "docs/CODEOWNERS"));
  try { execFileSync("mkfifo", [join(dir, "docs/CODEOWNERS")]); } catch { writeFileSync(join(dir, "docs/CODEOWNERS"), "* @real/team\n"); }

  const evidence = await collect(dir);
  assertValid(evidence);
  assert.equal(evidence.scope.inventory, "complete");
  const json = JSON.stringify(evidence);
  for (const leaked of ["outside-dependency", "outside summary", "leaked", "outside-team", "inner-dependency", "vendor-sub", ".github-owners", "weird", "ctl"]) {
    assert.ok(!json.includes(leaked), leaked);
  }
  assert.equal(evidence.summary, undefined, "a link in place of AGENTS.md is not read");
  // `..hidden` is an ordinary name, not a traversal: it is listed and never resolved against anything.
  assert.ok(evidence.structure.rootNames.includes("..hidden/"));
  assert.equal(evidence.filtered.paths, 4, "the link, the submodule and the two odd names");
  assert.ok(evidence.signals.some((signal) => signal.value === "plain-dependency"), "an ordinary member is still read");
});

test("secrets, personal contacts, URLs and absolute paths never reach the package, and are counted", async () => {
  const dir = repo({
    ".env": "TOKEN=abc",
    "keys/server.pem": "x",
    "id_rsa": "x",
    "credentials.json": "{}",
    ".ssh/config": "x",
    "secrets/db.txt": "x",
    "package.json": pkg({ react: "1", "someone@example.com": "1" }),
    "src/index.ts": "x",
    "AGENTS.md": [
      "# Guide",
      "Reach me: jane.doe@example.com or +1 415 555 0132 or (415) 555-0132.",
      "Docs live at https://wiki.example.net/page and www.example.org/path.",
      "Key AKIAABCDEFGHIJKLMNOP and token = ghp_abcdefghijklmnopqrstuvwxyz0123456789.",
      "Build in /Users/jane/work/project and C:\\Users\\jane\\proj, config at ~/.config/tool.",
      "Plain sentence that stays.",
    ].join("\n"),
  });
  const evidence = await collect(dir, {
    description: "Owned by pat@example.com, see https://intranet.example.net/x, built under /home/pat/build.",
  });
  assertValid(evidence);
  const json = JSON.stringify(evidence);
  for (const forbidden of [
    "jane", "example.com", "example.net", "example.org", "555", "AKIA", "ghp_", "/Users", "/home", "C:\\", "~/.config", "http", "www.",
    ".env", "server.pem", "id_rsa", "credentials", ".ssh", "db.txt", "TOKEN", "pat@",
  ]) assert.ok(!json.includes(forbidden), forbidden);
  assert.ok(evidence.summary?.includes("Plain sentence that stays."));
  assert.ok(evidence.filtered.paths >= 6, "secret files and sensitive folders");
  assert.ok(evidence.filtered.secrets >= 2);
  assert.ok(evidence.filtered.contacts >= 6);
  assert.ok(evidence.filtered.absolutePaths >= 3);
  assert.ok(evidence.filtered.signals >= 1, "the e-mail shaped package name is refused");
  assert.ok(evidence.description?.length);
});

test("the checkout's own location is removed wherever the text repeats it", async () => {
  const dir = repo({ "AGENTS.md": "# Guide\nThe checkout is {ROOT}/src and nothing else.\n".replace("{ROOT}", "") });
  write(dir, { "AGENTS.md": `# Guide\nThe checkout is ${dir}/src.\n` });
  git(dir, ["add", "-f", "AGENTS.md"]);
  const evidence = await collect(dir, { repository: dir });
  const json = JSON.stringify(evidence);
  assert.ok(!json.includes(dir));
  assert.ok(evidence.filtered.absolutePaths >= 1);
  assertValid(evidence);
});

test("an ownership file is reported as present and never as who owns what, without a configured rule", async () => {
  const dir = repo({
    ".github/CODEOWNERS": [
      "# comment @someone/commented-out",
      "* @acme/platform-team @bob person@example.com",
      "/docs/ @acme/docs-team @alice-smith",
    ].join("\n"),
  });
  const evidence = await collect(dir);
  const owners = evidence.signals.filter((signal) => signal.type === "owner");
  assert.deepEqual(owners.map((signal) => [signal.value, signal.source]), [["ownership-file", ".github/CODEOWNERS"]]);
  const json = JSON.stringify(evidence);
  for (const identifier of ["acme", "platform-team", "docs-team", "bob", "alice", "person@", "commented-out"]) assert.ok(!json.includes(identifier), identifier);
  // An ownership file naming no owner is not reported: the gap stays visible.
  const empty = await collect(repo({ CODEOWNERS: "# nobody yet\n/docs/\n" }));
  assert.equal(empty.signals.filter((signal) => signal.type === "owner").length, 0);
});

test("a configured owners rule reports only the owners that carry its prefix", async () => {
  const dir = repo({
    ".github/CODEOWNERS": [
      "# comment @acme/commented-out",
      "* @acme/platform-team @bob person@example.com",
      "/docs/ @acme/docs-team @alice-smith @other/team",
    ].join("\n"),
  });
  const evidence = await collect(dir, { policy: { schema: 1, rules: [{ type: "team", files: ["CODEOWNERS", ".github/CODEOWNERS"], format: "owners", keys: ["owners"], valuePrefix: "@acme/" }] } });
  assert.deepEqual(evidence.signals.filter((signal) => signal.type === "team").map((signal) => signal.value).sort(), ["@acme/docs-team", "@acme/platform-team"]);
  const json = JSON.stringify(evidence);
  for (const dropped of ["bob", "alice", "person@", "commented-out", "@other/team"]) assert.ok(!json.includes(dropped), dropped);
});

/* ------------------------------------------------------------------ configured rules */

const RULES: GuidanceEvidenceRule[] = [
  { type: "team", files: ["service-meta.yaml"], format: "lines", keys: ["owner"] },
  { type: "tier", files: ["config/service-meta.json"], format: "json", keys: ["service.tier", "service.names"], valuePrefix: "t" },
];

test("configured rules are the only organization-specific signals, read declaratively", async () => {
  const files = {
    "package.json": pkg({ react: "1" }),
    "service-meta.yaml": "name: demo\nowner: 'team-alpha'  # comment\nowner_email: ops@example.com\n",
    "svc/a/service-meta.yaml": "owner = team-beta\n",
    "config/service-meta.json": JSON.stringify({ service: { tier: "t1", names: ["t-one", "other"] }, owner: "ignored" }),
    "other/service-meta.json": JSON.stringify({ service: { tier: "t9" } }),
  };
  const dir = repo(files);
  const configured = await collect(dir, { policy: { schema: 1, rules: RULES } });
  assertValid(configured);
  const pick = (type: string) => configured.signals.filter((signal) => signal.type === type).map((signal) => `${signal.value}@${signal.source}`).sort();
  assert.deepEqual(pick("team"), ["team-alpha@service-meta.yaml", "team-beta@svc/a/service-meta.yaml"]);
  assert.deepEqual(pick("tier"), ["t-one@config/service-meta.json", "t1@config/service-meta.json"]);
  assert.ok(!JSON.stringify(configured).includes("ops@example.com"));

  const plain = await collect(dir);
  assert.ok(!plain.signals.some((signal) => signal.type === "team" || signal.type === "tier"), "with no rules there is nothing organization-specific");
  assert.ok(!JSON.stringify(plain).includes("team-alpha"));
  assert.ok(plain.coverage.inspected < configured.coverage.inspected);
});

test("a rule value the export policy would change is refused whole, not rewritten", async () => {
  const dir = repo({
    "service-meta.yaml": "owner: https://tracker.example.net/team\n",
    "other/service-meta.yaml": "owner: lead@example.com\n",
    "third/service-meta.yaml": "owner: fine-team\n",
  });
  const evidence = await collect(dir, { policy: { schema: 1, rules: [RULES[0]!] } });
  assert.deepEqual(evidence.signals.filter((signal) => signal.type === "team").map((signal) => signal.value), ["fine-team"]);
  assert.ok(evidence.filtered.signals >= 2);
});

test("a malformed or truncated input is a parse error and a truncation, never a throw", async () => {
  const dir = repo({
    "package.json": "{ not json",
    "service-meta.json": "{ broken",
    "big/package.json": JSON.stringify({ dependencies: Object.fromEntries(Array.from({ length: 6000 }, (_, i) => [`package-${i}`, "1.0.0"])) }),
    "pyproject.toml": "[project\nbroken",
  });
  const evidence = await collect(dir, { policy: { schema: 1, rules: [{ type: "team", files: ["service-meta.json"], format: "json", keys: ["owner"] }] } });
  assertValid(evidence);
  assert.ok(evidence.coverage.parseErrors >= 3);
  assert.ok(evidence.coverage.truncatedInputs >= 1);
});

/* ------------------------------------------------------------------ no organization names */

test("no organization, tool or catalog is named in the collector or its tests", () => {
  const forbidden = [["ups", "tart"], ["bif", "rost"], ["shared-", "agentic"]].map((parts) => parts.join(""));
  const folder = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "server", "shaping", "guidance-evidence");
  const here = fileURLToPath(import.meta.url);
  const files = [...readdirSync(folder).map((name) => join(folder, name)), here];
  for (const file of files) {
    const text = readFileSync(file, "utf8").toLowerCase();
    for (const word of forbidden) assert.ok(!text.includes(word), `${file} names ${word}`);
  }
});

/* ------------------------------------------------------------------ the protected read */

test("noLinks follows no link at all, including one that stays inside the work tree", async () => {
  const dir = repo({ "real/file.txt": "inside\n", "plain.txt": "plain\n" });
  symlinkSync(join(dir, "real/file.txt"), join(dir, "alias.txt"));
  symlinkSync(join(dir, "real"), join(dir, "alias-dir"));
  assert.deepEqual(await readWorktreeFile(dir, "alias.txt", 1024), { ok: true, text: "inside\n", truncated: false });
  assert.deepEqual(await readWorktreeFile(dir, "alias-dir/file.txt", 1024), { ok: true, text: "inside\n", truncated: false });
  assert.deepEqual(await readWorktreeFile(dir, "alias.txt", 1024, undefined, undefined, { noLinks: true }), { ok: false, skip: "outside-worktree" });
  assert.deepEqual(await readWorktreeFile(dir, "alias-dir/file.txt", 1024, undefined, undefined, { noLinks: true }), { ok: false, skip: "outside-worktree" });
  assert.deepEqual(await readWorktreeFile(dir, "plain.txt", 1024, undefined, undefined, { noLinks: true }), { ok: true, text: "plain\n", truncated: false });
});

test("the summary is the leading lines of AGENTS.md at a line boundary", async () => {
  const lines = Array.from({ length: 800 }, (_, i) => `line ${i} of the guide`);
  const dir = repo({ "AGENTS.md": lines.join("\n") });
  const evidence = await collect(dir);
  assertValid(evidence);
  const summary = evidence.summary ?? "";
  assert.ok(Buffer.byteLength(summary) <= GUIDANCE_LIMITS.summaryBytes);
  assert.ok(lines.join("\n").startsWith(summary));
  assert.ok(summary.endsWith("of the guide"), "ends on a whole line");
  assert.equal(evidence.coverage.truncatedInputs, 1);
});

test("a long description and a long summary together stay inside the text budget, the description first", async () => {
  const dir = repo({ "AGENTS.md": Array.from({ length: 300 }, (_, i) => `"quoted" line ${i} with \\ escapes`).join("\n") });
  const description = "d".repeat(900);
  const evidence = await collect(dir, { description });
  assertValid(evidence);
  assert.equal(evidence.description, description);
  const text = Buffer.byteLength(JSON.stringify({ summary: evidence.summary, description: evidence.description }));
  assert.ok(text <= GUIDANCE_LIMITS.evidenceBudget.text, `${text} text bytes`);
});

test("odd repository names still give a valid envelope", async () => {
  const dir = repo({ "package.json": pkg({ react: "1" }) });
  for (const name of ["", "x".repeat(400), "https://host.example/a/b", "line\nbreak"]) {
    const evidence = await collect(dir, { repository: name });
    assertValid(evidence);
    assert.ok(evidence.repository.length >= 1 && evidence.repository.length <= 256);
  }
});
