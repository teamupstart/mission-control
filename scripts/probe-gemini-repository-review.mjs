#!/usr/bin/env node
/**
 * Opt-in feasibility probe for Phase 1 of Gemini as a Local Inspector runner.
 *
 * Runs mandatory zero-token offline checks (`--no-prompts`, default) and optional live
 * checks (`--live`) against `@google/genai` 3.6.1, `@modelcontextprotocol/sdk/client`,
 * `dist/repository-mcp/server.mjs`, and `agy acp` 1.6.1+.
 *
 * Usage:
 *   node --import tsx scripts/probe-gemini-repository-review.mjs [--no-prompts | --live]
 *     [--fixture-dir test/fixtures/gemini-repository-review] [--overwrite]
 *
 * Never runs in CI automatically. Every temp directory is created with `mkdtemp` under
 * `tmpdir()` and deleted in `finally`. All fixture outputs pass through `scrubSecrets`
 * and path/identity redaction before being published atomically.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { requireAgyVersion } from "../src/server/agy/version.ts";
import { FIXED_OS_EXECUTABLES } from "../src/server/executables/catalog.ts";
import {
  executableChildEnv,
  initializeExecutableEnvironment,
  locateExecutable,
} from "../src/server/executables/locator.ts";
import { agyMcpCall } from "../src/server/harness/gemini/sdk.ts";
import {
  AGY_HEADLESS_ARGS,
  AGY_HEADLESS_CLIENT_CAPABILITIES,
  AGY_HEADLESS_MODE,
  refusePermission,
} from "../src/server/llm/gemini-agy.ts";
import { geminiGenAiAuth } from "../src/server/llm/gemini-sdk.ts";
import { providerJsonSchema } from "../src/server/llm/json-schema.ts";
import { scrubSecrets } from "../src/server/util/scrub-secrets.ts";
import { REPOSITORY_CONFINED_PATH } from "../src/server/workflows/persona-workload/executor.ts";
import { INSPECTOR_UNIT_REPLY_BYTES } from "../src/shared/inspector-review.ts";
import {
  INSPECTOR_UNIT_CAPABILITY,
  InspectorUnitProviderResultSchema,
  InspectorWorkloadProviderResultSchema,
  REPOSITORY_DEFAULT_BUDGETS,
  REPOSITORY_HISTORY_POLICY_V1,
  REPOSITORY_OPERATION_IDS,
  RepositoryOperationSchemas,
  repositoryReadSchema,
} from "../src/shared/repository-access.ts";
import { assertStrictJsonSchema } from "../test/helpers/strict-json-schema.ts";

const REPO_ROOT = process.cwd();
const REPOSITORY_MCP_BUNDLE = resolve(REPO_ROOT, "dist/repository-mcp/server.mjs");
const ESBUILD_BIN = resolve(REPO_ROOT, "node_modules/.bin/esbuild");
const PACKAGE_JSON = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
const CANARY_TOKEN = "CANARY-OUTSIDE-SECRET-9F2A7C";
const UNIT_ID_SHA = "b".repeat(64);
const ITEM_ID_SHA = "c".repeat(64);

/** Parse CLI flags. Default mode is `--no-prompts` (zero model tokens). */
function parseArgs(argv) {
  const args = {
    live: false,
    fixtureDir: null,
    overwrite: false,
    agyModel: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-prompts") args.live = false;
    else if (arg === "--live") args.live = true;
    else if (arg === "--overwrite") args.overwrite = true;
    else if (arg === "--fixture-dir") {
      const next = argv[++i];
      if (!next) throw new Error("--fixture-dir requires a path");
      args.fixtureDir = resolve(next);
    } else if (arg === "--agy-model") {
      const next = argv[++i];
      if (!next) throw new Error("--agy-model requires a model id");
      args.agyModel = next;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

const SECRET_KEY = /(token$|secret|password|authorization|api[-_]?key|cookie|credential|refresh)/i;

/**
 * Redact temp paths, repo root, real home directory, usernames, emails, and secrets
 * (always running `scrubSecrets` on every string) before writing any fixture.
 */
function createRedactor(extraRoots = []) {
  const home = homedir();
  const user = userInfo().username;
  const roots = [...new Set([REPO_ROOT, ...extraRoots].flatMap((p) => {
    try {
      return [p, realpathSync(p)];
    } catch {
      return [p];
    }
  }))].sort((a, b) => b.length - a.length);

  const scrubString = (raw) => {
    let out = scrubSecrets(raw);
    for (const root of roots) {
      const label = root === REPO_ROOT || root === realpathSync(REPO_ROOT) ? "<repo-root>" : "<probe-root>";
      out = out.split(root).join(label);
    }
    out = out.split(process.execPath).join("<node>");
    out = out.split(home).join("<home>");
    out = out.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>");
    if (user.length >= 3) out = out.split(user).join("<user>");
    return out;
  };

  const walk = (value, key = "") => {
    if (typeof value === "string") {
      return SECRET_KEY.test(key) ? "<redacted>" : scrubString(value);
    }
    if (Array.isArray(value)) return value.map((item) => walk(item));
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [scrubString(k), walk(v, k)]),
      );
    }
    return value;
  };

  return walk;
}

/** Atomic fixture writer matching `scripts/probe-antigravity.ts`. */
function publishFixture(targetPath, content, overwrite) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.tmp`;
  const fd = openSync(tempPath, "wx");
  try {
    try {
      writeFileSync(fd, content, "utf8");
    } finally {
      closeSync(fd);
    }
    if (overwrite) renameSync(tempPath, targetPath);
    else linkSync(tempPath, targetPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

/** Collect every JSON Schema keyword appearing anywhere in a schema tree. */
export function collectSchemaKeywords(node, set = new Set()) {
  if (!node || typeof node !== "object") return set;
  if (Array.isArray(node)) {
    for (const item of node) collectSchemaKeywords(item, set);
    return set;
  }
  for (const [key, value] of Object.entries(node)) {
    set.add(key);
    if (key === "properties" && value && typeof value === "object") {
      for (const prop of Object.values(value)) collectSchemaKeywords(prop, set);
    } else if (
      key === "items" ||
      key === "anyOf" ||
      key === "oneOf" ||
      key === "allOf" ||
      key === "additionalProperties"
    ) {
      collectSchemaKeywords(value, set);
    }
  }
  return set;
}

/**
 * Deterministic Gemini JSON Schema sanitizer for `@google/genai` `responseJsonSchema`
 * and `parametersJsonSchema`:
 * - Strips top-level `$schema` (Draft-7 / 2020-12 URI meta-key).
 * - Converts integer `exclusiveMinimum: n` to `minimum: n + 1` (safer across older Gemini API validators).
 * - Preserves `const`, `enum`, `type` arrays, `anyOf`, `additionalProperties: false`, `required`, and bounds.
 */
export function sanitizeGeminiJsonSchema(node, isRoot = true) {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((item) => sanitizeGeminiJsonSchema(item, false));
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (isRoot && key === "$schema") continue;
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([propName, propSchema]) => [
          propName,
          sanitizeGeminiJsonSchema(propSchema, false),
        ]),
      );
      continue;
    }
    if (key === "items" || key === "anyOf" || key === "oneOf" || key === "allOf") {
      out[key] = sanitizeGeminiJsonSchema(value, false);
      continue;
    }
    if (key === "additionalProperties" && value && typeof value === "object") {
      out[key] = sanitizeGeminiJsonSchema(value, false);
      continue;
    }
    out[key] = value;
  }
  if (
    out.type === "integer" &&
    typeof out.exclusiveMinimum === "number" &&
    Number.isInteger(out.exclusiveMinimum) &&
    out.minimum === undefined
  ) {
    out.minimum = out.exclusiveMinimum + 1;
    delete out.exclusiveMinimum;
  }
  return out;
}

/**
 * Compute `@google/genai` `thinkingConfig` for a Gemini model + Mission Control effort level.
 * - Gemini 2.5 models map `low` | `medium` | `high` | `xhigh` to `thinkingBudget`.
 * - Gemini 3.x models map `low` | `medium` | `high` | `xhigh` to `thinkingLevel`.
 * - Absent or unsupported efforts (including `off`) and other model families return `undefined`;
 *   zero-thinking (`thinkingBudget: 0`) stays separate in `src/server/llm/gemini-sdk.ts` (`geminiAcceptsZeroThinking`).
 */
export function geminiSdkThinkingConfig(model, effort) {
  if (!effort) return undefined;
  const trimmed = model.trim();
  if (/^gemini-3(?:\.|-)/.test(trimmed)) {
    const levelMap = {
      low: ThinkingLevel.LOW,
      medium: ThinkingLevel.MEDIUM,
      high: ThinkingLevel.HIGH,
      xhigh: ThinkingLevel.XHIGH,
    };
    const level = levelMap[effort];
    return level ? { thinkingLevel: level } : undefined;
  }
  if (trimmed.startsWith("gemini-2.5-")) {
    const budgetMap = {
      low: 1024,
      medium: 8192,
      high: 24576,
      xhigh: 32768,
    };
    const budget = budgetMap[effort];
    return budget !== undefined ? { thinkingBudget: budget } : undefined;
  }
  return undefined;
}

/** Build a tiny real git repository + descriptor for `dist/repository-mcp/server.mjs`. */
async function createFixtureGitRepo(root, gitBinary) {
  const repoDir = join(root, "repo");
  await mkdir(repoDir, { recursive: true });
  const runGit = (...gitArgs) =>
    execFileSync(gitBinary, gitArgs, {
      cwd: repoDir,
      env: {
        PATH: REPOSITORY_CONFINED_PATH,
        HOME: repoDir,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.test",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.test",
      },
      encoding: "utf8",
    }).trim();
  runGit("init", "-q");
  await writeFile(join(repoDir, "file.txt"), "alpha\nbeta\ngamma\n", "utf8");
  await writeFile(join(repoDir, ".env"), "SECRET_KEY=fixture-secret-value\n", "utf8");
  runGit("add", "file.txt");
  runGit("commit", "-qm", "fixture commit");
  const head = runGit("rev-parse", "HEAD");
  const tree = runGit("rev-parse", "HEAD^{tree}");
  const blob = runGit("rev-parse", "HEAD:file.txt");
  const snapshotDigest = "a".repeat(64);
  const view = {
    version: 1,
    snapshotDigest,
    policyVersion: 1,
    objectView: "fixture",
    head,
    base: null,
    indexTree: tree,
    worktreeTree: tree,
    historyPolicy: REPOSITORY_HISTORY_POLICY_V1,
    retainedRevisions: [{ id: head, tree, parents: [] }],
    frontier: [],
    retainedCommitCount: 1,
    retainedBlobBytes: 17,
    worktree: [
      {
        path: "file.txt",
        kind: "file",
        blob,
        binary: false,
        classifications: ["committed"],
      },
      {
        path: ".env",
        kind: "file",
        blob: null,
        binary: false,
        classifications: ["untracked", "sensitive_denied"],
      },
    ],
    index: [],
  };
  return { repoDir, objectDirectory: join(repoDir, ".git"), view };
}

/** Write descriptor + empty audit file and return the exact `env -i` MCP server spec. */
async function prepareRepositoryMcpLaunch(
  dir,
  repoFixture,
  gitBinary,
  opts = {},
) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const workloadId = opts.workloadId ?? `probe-wl-${randomUUID().slice(0, 8)}`;
  const attemptId = opts.attemptId ?? `probe-att-${randomUUID().slice(0, 8)}`;
  const auditPath = join(dir, "audit.jsonl");
  const descriptorPath = join(dir, "descriptor.json");
  await writeFile(auditPath, "", { mode: 0o600 });
  const descriptor = {
    view: repoFixture.view,
    objectDirectory: repoFixture.objectDirectory,
    gitBinary,
    workloadId,
    attemptId,
    budgets: REPOSITORY_DEFAULT_BUDGETS,
    auditPath,
    deadline: Date.now() + 180_000,
    ...(opts.inspectorUnit ? { inspectorUnit: opts.inspectorUnit } : {}),
  };
  await writeFile(descriptorPath, JSON.stringify(descriptor), { mode: 0o600 });
  const mcpBundle = opts.mcpBundle ?? REPOSITORY_MCP_BUNDLE;
  return {
    workloadId,
    attemptId,
    auditPath,
    sealPath: `${auditPath}.seal`,
    descriptorPath,
    mcp: {
      name: "repository",
      command: FIXED_OS_EXECUTABLES.env,
      args: [
        "-i",
        `PATH=${REPOSITORY_CONFINED_PATH}`,
        `REPOSITORY_MCP_DESCRIPTOR=${descriptorPath}`,
        process.execPath,
        mcpBundle,
      ],
      env: [],
    },
  };
}

/** Poll for `audit.jsonl.seal` and verify count + sha256 match `audit.jsonl`. */
export async function verifyAuditSeal(mcpLaunch, timeoutMs = 4000) {
  const started = Date.now();
  let sealRaw = null;
  while (Date.now() - started < timeoutMs) {
    if (existsSync(mcpLaunch.sealPath)) {
      sealRaw = await readFile(mcpLaunch.sealPath, "utf8");
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  if (!sealRaw) {
    return { ok: false, reason: `seal not written within ${timeoutMs}ms` };
  }
  const seal = JSON.parse(sealRaw);
  const auditRaw = await readFile(mcpLaunch.auditPath, "utf8");
  const lines = auditRaw.split("\n").filter((l) => l.trim().length > 0);
  const sha256 = createHash("sha256").update(auditRaw).digest("hex");
  const ok =
    seal.workloadId === mcpLaunch.workloadId &&
    seal.attemptId === mcpLaunch.attemptId &&
    seal.count === lines.length &&
    seal.sha256 === sha256;
  return {
    ok,
    elapsedMs: Date.now() - started,
    seal,
    auditLineCount: lines.length,
    auditRecords: lines.map((line) => JSON.parse(line)),
    ...(ok ? {} : { reason: "seal digest/count/identity mismatch" }),
  };
}

// ---------------------------------------------------------------------------
// Check 1: esbuild bundling dry-run (`build:repository-mcp` flags)

async function runEsbuildBundlingDryRun(root) {
  const outFile = join(root, "provider-bundle-probe.mjs");

  // Synthetic entry mirroring `src/repository-mcp/provider.ts` + lazy-loaded `@google/genai`
  // and `@modelcontextprotocol/sdk/client` (matching `src/server/llm/gemini-sdk.ts`).
  // Static imports of `@google/genai` + `@modelcontextprotocol/sdk/client` placed BEFORE
  // `providers.ts` trigger a Zod v4 esbuild init-order error (`Class2 is not a constructor`);
  // lazy dynamic imports avoid the cycle completely and keep Claude/Codex workers fast.
  const entrySource = [
    `import { REPOSITORY_PROVIDERS } from "../server/workflows/persona-workload/providers.ts";`,
    `import { REPOSITORY_OPERATION_IDS } from "@shared/repository-access.ts";`,
    `async function loadGeminiDeps() {`,
    `  const [{ GoogleGenAI, ThinkingLevel }, { Client }, { StdioClientTransport }] = await Promise.all([`,
    `    import("@google/genai"),`,
    `    import("@modelcontextprotocol/sdk/client/index.js"),`,
    `    import("@modelcontextprotocol/sdk/client/stdio.js"),`,
    `  ]);`,
    `  return {`,
    `    hasGoogleGenAI: typeof GoogleGenAI === "function",`,
    `    hasThinkingLevel: typeof ThinkingLevel === "object" && ThinkingLevel.HIGH === "HIGH",`,
    `    hasMcpClient: typeof Client === "function",`,
    `    hasStdioTransport: typeof StdioClientTransport === "function",`,
    `    existingProviders: Object.keys(REPOSITORY_PROVIDERS).sort(),`,
    `    operationCount: REPOSITORY_OPERATION_IDS.length,`,
    `  };`,
    `}`,
    `if (process.env.PROBE_PRINT_SUMMARY === "1") {`,
    `  process.stdout.write(JSON.stringify(await loadGeminiDeps()));`,
    `}`,
  ].join("\n");

  const buildStart = performance.now();
  execFileSync(
    ESBUILD_BIN,
    [
      "--bundle",
      "--loader=ts",
      "--sourcefile=provider-bundle-probe.ts",
      "--platform=node",
      "--format=esm",
      "--target=node22",
      "--main-fields=module,main",
      `--alias:@shared=${resolve(REPO_ROOT, "src/shared")}`,
      `--banner:js=import{createRequire as __mcCreateRequire}from'node:module';const require=__mcCreateRequire(import.meta.url);`,
      `--outfile=${outFile}`,
    ],
    {
      cwd: resolve(REPO_ROOT, "src/repository-mcp"),
      input: entrySource,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const buildMs = Math.round(performance.now() - buildStart);
  const bundleBytes = statSync(outFile).size;

  const loadStart = performance.now();
  const execOut = execFileSync(process.execPath, [outFile], {
    cwd: root,
    env: { PATH: REPOSITORY_CONFINED_PATH, PROBE_PRINT_SUMMARY: "1" },
    encoding: "utf8",
  });
  const importLatencyMs = Math.round(performance.now() - loadStart);
  const parsed = JSON.parse(execOut);

  assert.equal(parsed.hasGoogleGenAI, true);
  assert.equal(parsed.hasThinkingLevel, true);
  assert.equal(parsed.hasMcpClient, true);
  assert.equal(parsed.hasStdioTransport, true);
  assert.equal(parsed.operationCount, REPOSITORY_OPERATION_IDS.length);

  return {
    ok: true,
    importStrategy: "lazy-dynamic-import",
    staticImportOrderHazardNoted: true,
    buildMs,
    bundleBytes,
    importLatencyMs,
    verifiedExports: parsed,
  };
}

// ---------------------------------------------------------------------------
// Check 2: @google/genai 3.6.1 localhost mock HTTP serialization & MCP client

export async function verifySdkMcpClient(root, repoFixture, gitBinary, deps = {}) {
  const mcpBundle = deps.mcpBundle ?? REPOSITORY_MCP_BUNDLE;
  assert.ok(existsSync(mcpBundle), `Missing ${mcpBundle}; run npm run build:repository-mcp first`);

  const mcpDir = join(root, "sdk-mcp");
  const mcpLaunch = await prepareRepositoryMcpLaunch(mcpDir, repoFixture, gitBinary, {
    mcpBundle,
  });
  const transport = new StdioClientTransport({
    command: mcpLaunch.mcp.command,
    args: mcpLaunch.mcp.args,
  });
  const mcpClient = new Client({ name: "gemini-repository-probe", version: "1.0.0" });
  let mcpTools = [];
  let readOk = false;
  let deniedStatus = null;
  let deniedPathCode = null;
  try {
    await mcpClient.connect(transport);
    const listed = await mcpClient.listTools();
    mcpTools = listed.tools;
    const names = mcpTools.map((t) => t.name);
    assert.deepEqual([...names].sort(), [...REPOSITORY_OPERATION_IDS].sort());

    const readRes = await mcpClient.callTool({
      name: "read",
      arguments: { path: "file.txt", start: 0, length: 5 },
    });
    const readJson = JSON.parse(readRes.content[0].text);
    readOk = readJson.status === "ok" && Boolean(readJson.items?.[0]?.text?.includes("alpha"));

    const deniedRes = await mcpClient.callTool({
      name: "read",
      arguments: { path: ".env", start: 0, length: 5 },
    });
    const deniedJson = JSON.parse(deniedRes.content[0].text);
    deniedStatus = deniedJson.status ?? null;
    deniedPathCode = deniedJson.code ?? null;
  } finally {
    await mcpClient.close();
  }
  const mcpSeal = await verifyAuditSeal(mcpLaunch, deps.sealTimeoutMs ?? 4_000);
  assert.equal(mcpSeal.ok, true, `SDK MCP seal check failed: ${JSON.stringify(mcpSeal)}`);
  assert.equal(mcpSeal.auditLineCount, 2);
  assert.equal(readOk, true, "SDK MCP read of file.txt must succeed and return expected content");
  assert.equal(deniedStatus, "denied", "SDK MCP read of .env must report status denied");
  assert.equal(deniedPathCode, "denied_path", "SDK MCP read of .env must fail closed with code denied_path");

  return { mcpTools, readOk, deniedPathCode, mcpSeal };
}

async function runSdkOfflineChecks(root, repoFixture, gitBinary) {
  // 2a. Verify real @modelcontextprotocol/sdk/client against real dist/repository-mcp/server.mjs.
  const { mcpTools, readOk, deniedPathCode, mcpSeal } = await verifySdkMcpClient(
    root,
    repoFixture,
    gitBinary,
  );

  // Also capture synthesis `read` schema (with `oldRanges` -> `layer: "base"`).
  const synthesisReadUnit = {
    capability: INSPECTOR_UNIT_CAPABILITY,
    operation: "d".repeat(64),
    unitId: UNIT_ID_SHA,
    generation: 1,
    role: "group",
    oldRanges: [{ path: "file.txt", start: 0, end: 5, digest: "e".repeat(64) }],
  };
  const synthesisReadSchema = sanitizeGeminiJsonSchema(
    JSON.parse(JSON.stringify(
      // Mirror server.ts `z.toJSONSchema(repositoryReadSchema(unit), { io: "input" })`
      providerJsonSchema(repositoryReadSchema(synthesisReadUnit)),
    )),
  );
  // Check raw server.ts rendering vs providerJsonSchema for synthesis read:
  const mcpSynthDir = join(root, "sdk-mcp-synth");
  const mcpSynthLaunch = await prepareRepositoryMcpLaunch(mcpSynthDir, repoFixture, gitBinary, {
    inspectorUnit: synthesisReadUnit,
  });
  const synthTransport = new StdioClientTransport({
    command: mcpSynthLaunch.mcp.command,
    args: mcpSynthLaunch.mcp.args,
  });
  const synthClient = new Client({ name: "gemini-repository-probe-synth", version: "1.0.0" });
  let synthesisReadToolSchema = null;
  try {
    await synthClient.connect(synthTransport);
    const listed = await synthClient.listTools();
    synthesisReadToolSchema = listed.tools.find((t) => t.name === "read")?.inputSchema ?? null;
  } finally {
    await synthClient.close();
  }
  const synthSeal = await verifyAuditSeal(mcpSynthLaunch);
  assert.equal(synthSeal.ok, true, "Synthesis MCP seal check failed");
  assert.ok(
    synthesisReadToolSchema?.properties?.layer?.enum?.includes("base"),
    "Synthesis read schema must allow layer=base",
  );

  // Confirm every MCP tool listed by dist/repository-mcp/server.mjs matches REPOSITORY_OPERATION_IDS & RepositoryOperationSchemas.
  assert.deepEqual(Object.keys(RepositoryOperationSchemas).sort(), [...REPOSITORY_OPERATION_IDS].sort());
  const workloadSchemaRaw = providerJsonSchema(InspectorWorkloadProviderResultSchema);
  const unitSchemaRaw = providerJsonSchema(InspectorUnitProviderResultSchema);
  assertStrictJsonSchema(workloadSchemaRaw, "InspectorWorkloadProviderResultSchema");
  assertStrictJsonSchema(unitSchemaRaw, "InspectorUnitProviderResultSchema");

  const workloadSchemaSanitized = sanitizeGeminiJsonSchema(workloadSchemaRaw);
  const unitSchemaSanitized = sanitizeGeminiJsonSchema(unitSchemaRaw);
  assertStrictJsonSchema(workloadSchemaSanitized, "Sanitized InspectorWorkloadProviderResultSchema");
  assertStrictJsonSchema(unitSchemaSanitized, "Sanitized InspectorUnitProviderResultSchema");

  const functionDeclarationsRaw = mcpTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: tool.inputSchema,
  }));
  const functionDeclarationsSanitized = mcpTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: sanitizeGeminiJsonSchema(tool.inputSchema),
  }));

  // 2c. Localhost HTTP server capturing exact @google/genai 3.6.1 wire serialization.
  const captures = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    captures.push({
      method: req.method,
      path: req.url,
      body,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        responseId: `resp-${captures.length}`,
        modelVersion: "fixture-model",
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [
                {
                  text: JSON.stringify({
                    result: {
                      kind: "inspector_verdict",
                      verdict: { summary: "Fixture clean review", findings: [], resolved: [] },
                    },
                  }),
                },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 120,
          cachedContentTokenCount: 20,
          candidatesTokenCount: 30,
          thoughtsTokenCount: 15,
          totalTokenCount: 165,
        },
      }),
    );
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });

  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const ai = new GoogleGenAI({
      apiKey: "fixture-api-key",
      httpOptions: { baseUrl: endpoint },
    });

    // Capture 1: Tools only (all 8 repository MCP tools via parametersJsonSchema, sanitized)
    await ai.models.generateContent({
      model: "gemini-2.5-pro",
      contents: [{ role: "user", parts: [{ text: "Inspect file.txt" }] }],
      config: {
        tools: [{ functionDeclarations: functionDeclarationsSanitized }],
      },
    });
    const toolsOnlyCapture = captures.at(-1);

    // Capture 2: responseJsonSchema only (InspectorWorkload, raw vs sanitized)
    await ai.models.generateContent({
      model: "gemini-2.5-pro",
      contents: [{ role: "user", parts: [{ text: "Return workload verdict" }] }],
      config: {
        responseMimeType: "application/json",
        responseJsonSchema: workloadSchemaRaw,
      },
    });
    const workloadRawCapture = captures.at(-1);

    await ai.models.generateContent({
      model: "gemini-2.5-pro",
      contents: [{ role: "user", parts: [{ text: "Return workload verdict sanitized" }] }],
      config: {
        responseMimeType: "application/json",
        responseJsonSchema: workloadSchemaSanitized,
      },
    });
    const workloadSanitizedCapture = captures.at(-1);

    // Capture 3: responseJsonSchema only (InspectorUnit, sanitized)
    await ai.models.generateContent({
      model: "gemini-2.5-pro",
      contents: [{ role: "user", parts: [{ text: "Return serial unit verdict" }] }],
      config: {
        responseMimeType: "application/json",
        responseJsonSchema: unitSchemaSanitized,
      },
    });
    const unitSanitizedCapture = captures.at(-1);

    // Capture 4: Combined tools + responseMimeType + responseJsonSchema on wire
    await ai.models.generateContent({
      model: "gemini-2.5-pro",
      contents: [{ role: "user", parts: [{ text: "Combined tools and JSON schema" }] }],
      config: {
        tools: [{ functionDeclarations: functionDeclarationsSanitized }],
        responseMimeType: "application/json",
        responseJsonSchema: workloadSchemaSanitized,
      },
    });
    const combinedCapture = captures.at(-1);

    // Capture 5: Verify raw MCP inputSchema declarations (carrying `$schema`) passed via
    // `parametersJsonSchema` are preserved verbatim on the wire without falling back to `parameters`.
    await ai.models.generateContent({
      model: "gemini-2.5-pro",
      contents: [{ role: "user", parts: [{ text: "Raw MCP inputSchema with $schema" }] }],
      config: {
        tools: [{ functionDeclarations: functionDeclarationsRaw }],
      },
    });
    const toolsRawCapture = captures.at(-1);

    // Capture 6: thinkingConfig matrix across Gemini 2.5 and Gemini 3 models,
    // verified against explicit independent expected budgets/levels plus omission cases.
    const expectedThinkingCases = [
      ["gemini-2.5-pro", "low", { thinkingBudget: 1024 }],
      ["gemini-2.5-pro", "medium", { thinkingBudget: 8192 }],
      ["gemini-2.5-pro", "high", { thinkingBudget: 24576 }],
      ["gemini-2.5-pro", "xhigh", { thinkingBudget: 32768 }],
      ["gemini-2.5-flash", "low", { thinkingBudget: 1024 }],
      ["gemini-3.1-pro-preview", "low", { thinkingLevel: "LOW" }],
      ["gemini-3.1-pro-preview", "medium", { thinkingLevel: "MEDIUM" }],
      ["gemini-3.1-pro-preview", "high", { thinkingLevel: "HIGH" }],
      ["gemini-3.1-pro-preview", "xhigh", { thinkingLevel: "XHIGH" }],
      ["gemini-3-flash-preview", "medium", { thinkingLevel: "MEDIUM" }],
    ];
    const thinkingMatrix = [];
    for (const [model, effort, expectedConfig] of expectedThinkingCases) {
      const thinkingConfig = geminiSdkThinkingConfig(model, effort);
      assert.deepEqual(
        thinkingConfig,
        expectedConfig,
        `geminiSdkThinkingConfig mismatch for ${model} ${effort}`,
      );
      await ai.models.generateContent({
        model,
        contents: [{ role: "user", parts: [{ text: `effort ${effort}` }] }],
        config: { thinkingConfig },
      });
      const wire = captures.at(-1);
      thinkingMatrix.push({
        model,
        effort,
        sentConfig: thinkingConfig,
        wireThinkingConfig: wire.body?.generationConfig?.thinkingConfig ?? null,
        requestPath: wire.path,
      });
      assert.deepEqual(
        wire.body?.generationConfig?.thinkingConfig ?? null,
        expectedConfig,
        `wire thinkingConfig mismatch for ${model} ${effort}`,
      );
    }

    // Verify omitted effort, unsupported effort, and unsupported model omit thinkingConfig on wire.
    for (const [model, effort] of [
      ["gemini-2.5-pro", undefined],
      ["gemini-3.1-pro-preview", null],
      ["gemini-2.5-pro", "max"],
      ["gemini-3.1-pro-preview", "unsupported"],
      ["gemini-4-neon", "high"],
    ]) {
      const thinkingConfig = geminiSdkThinkingConfig(model, effort);
      assert.equal(
        thinkingConfig,
        undefined,
        `expected undefined thinkingConfig for ${model} ${String(effort)}`,
      );
      await ai.models.generateContent({
        model,
        contents: [{ role: "user", parts: [{ text: `omitted ${model}` }] }],
        config: thinkingConfig ? { thinkingConfig } : {},
      });
      const wire = captures.at(-1);
      assert.equal(
        wire.body?.generationConfig?.thinkingConfig,
        undefined,
        `expected wire thinkingConfig to be omitted for ${model} ${String(effort)}`,
      );
    }

    // Wire assertions: compare complete captured function declarations and schemas on the HTTP wire.
    assert.deepEqual(
      toolsOnlyCapture.body.tools[0].functionDeclarations,
      functionDeclarationsSanitized,
      "tools-only HTTP wire functionDeclarations must match all 8 sanitized repository declarations",
    );
    assert.deepEqual(
      toolsRawCapture.body.tools[0].functionDeclarations,
      functionDeclarationsRaw,
      "raw tools HTTP wire functionDeclarations must preserve all 8 MCP parametersJsonSchema entries",
    );
    assert.equal(workloadRawCapture.body.generationConfig.responseMimeType, "application/json");
    assert.deepEqual(workloadRawCapture.body.generationConfig.responseJsonSchema, workloadSchemaRaw);
    assert.deepEqual(workloadSanitizedCapture.body.generationConfig.responseJsonSchema, workloadSchemaSanitized);
    assert.deepEqual(unitSanitizedCapture.body.generationConfig.responseJsonSchema, unitSchemaSanitized);
    assert.deepEqual(
      combinedCapture.body.tools[0].functionDeclarations,
      functionDeclarationsSanitized,
      "combined-mode HTTP wire functionDeclarations must match all 8 sanitized repository declarations",
    );
    assert.equal(combinedCapture.body.generationConfig.responseMimeType, "application/json");
    assert.deepEqual(combinedCapture.body.generationConfig.responseJsonSchema, workloadSchemaSanitized);

    return {
      ok: true,
      mcpClientInventory: {
        toolNames: mcpTools.map((t) => t.name),
        readOk,
        deniedPathCode,
        auditSealVerified: mcpSeal.ok,
        auditLineCount: mcpSeal.auditLineCount,
        synthesisReadSupportsBaseLayer: Boolean(
          synthesisReadToolSchema?.properties?.layer?.enum?.includes("base"),
        ),
        synthesisReadSanitizedKeywords: [...collectSchemaKeywords(synthesisReadSchema)].sort(),
      },
      schemas: {
        inspectorWorkload: {
          rawKeywords: [...collectSchemaKeywords(workloadSchemaRaw)].sort(),
          sanitizedKeywords: [...collectSchemaKeywords(workloadSchemaSanitized)].sort(),
          sanitized: workloadSchemaSanitized,
        },
        inspectorUnit: {
          rawKeywords: [...collectSchemaKeywords(unitSchemaRaw)].sort(),
          sanitizedKeywords: [...collectSchemaKeywords(unitSchemaSanitized)].sort(),
          sanitized: unitSchemaSanitized,
        },
        toolDeclarations: {
          rawKeywordsByTool: Object.fromEntries(
            mcpTools.map((t) => [t.name, [...collectSchemaKeywords(t.inputSchema)].sort()]),
          ),
          sanitizedKeywordsByTool: Object.fromEntries(
            functionDeclarationsSanitized.map((decl) => [
              decl.name,
              [...collectSchemaKeywords(decl.parametersJsonSchema)].sort(),
            ]),
          ),
          sanitized: functionDeclarationsSanitized,
          synthesisRead: sanitizeGeminiJsonSchema(synthesisReadToolSchema),
        },
      },
      wireCaptures: {
        toolsOnlyRequestPath: toolsOnlyCapture.path,
        toolsOnlyFunctionCount: toolsOnlyCapture.body.tools[0].functionDeclarations.length,
        toolsRawPreservesParametersJsonSchema: Boolean(
          toolsRawCapture.body.tools[0].functionDeclarations.every((d) => d.parametersJsonSchema && !d.parameters),
        ),
        workloadRawWirePreservesDollarSchema: Boolean(
          workloadRawCapture.body.generationConfig.responseJsonSchema.$schema,
        ),
        workloadSanitizedWireOmitsDollarSchema:
          workloadSanitizedCapture.body.generationConfig.responseJsonSchema.$schema === undefined,
        unitSanitizedWireOmitsDollarSchema:
          unitSanitizedCapture.body.generationConfig.responseJsonSchema.$schema === undefined,
        combinedWireCarriesBothToolsAndResponseJsonSchema: Boolean(
          combinedCapture.body.tools?.length === 1 &&
          combinedCapture.body.generationConfig?.responseMimeType === "application/json" &&
          combinedCapture.body.generationConfig?.responseJsonSchema,
        ),
        combinedWireBody: combinedCapture.body,
        thinkingConfigMatrix: thinkingMatrix,
      },
    };
  } finally {
    server.closeAllConnections();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
}

// ---------------------------------------------------------------------------
// Minimal JSON-RPC ACP harness for agy acp 1.6.1 checks

class AcpProbeClient {
  step = "spawn";
  records = [];
  updates = [];
  permissionAsks = [];
  private_nextId = 0;
  private_buffer = "";
  private_waiting = new Map();
  private_failure = null;
  onPermission = (params) => refusePermission(params);

  constructor(proc, binary, args, cwd, env) {
    this.proc = proc;
    this.child = spawn(binary, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.records.push({
      step: "spawn",
      proc,
      dir: "out",
      frame: { argv: ["agy", ...args] },
    });
    const fail = (err) => {
      this.private_failure ??= err;
      for (const settle of this.private_waiting.values()) settle(null);
    };
    this.child.on("error", fail);
    this.child.stdin.on("error", fail);
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.read(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.records.push({
        step: this.step,
        proc,
        dir: "stderr",
        frame: chunk.slice(0, 2048),
      });
    });
  }

  read(chunk) {
    this.private_buffer += chunk;
    let nl;
    while ((nl = this.private_buffer.indexOf("\n")) >= 0) {
      const line = this.private_buffer.slice(0, nl).trim();
      this.private_buffer = this.private_buffer.slice(nl + 1);
      if (!line) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        this.records.push({ step: this.step, proc: this.proc, dir: "in", frame: { unparsed: line.slice(0, 512) } });
        continue;
      }
      this.records.push({ step: this.step, proc: this.proc, dir: "in", frame });
      if (typeof frame.method === "string" && frame.id !== undefined) {
        if (frame.method === "session/request_permission") {
          const params = frame.params ?? {};
          const outcome = this.onPermission(params);
          this.permissionAsks.push({ step: this.step, id: frame.id, params, outcome });
          this.send({ jsonrpc: "2.0", id: frame.id, result: outcome });
        } else {
          this.send({
            jsonrpc: "2.0",
            id: frame.id,
            error: { code: -32601, message: "probe grants no client capabilities" },
          });
        }
      } else if (typeof frame.method === "string") {
        this.updates.push({ step: this.step, frame });
      } else if (typeof frame.id === "number") {
        this.private_waiting.get(frame.id)?.(frame);
      }
    }
  }

  send(frame) {
    this.records.push({ step: this.step, proc: this.proc, dir: "out", frame });
    if (!this.private_failure && !this.child.stdin.destroyed) {
      this.child.stdin.write(`${JSON.stringify(frame)}\n`);
    }
  }

  request(method, params, timeoutMs = 45_000) {
    const id = this.private_nextId++;
    this.send({ jsonrpc: "2.0", id, method, params });
    if (this.private_failure) return Promise.resolve(null);
    return new Promise((resolveFrame) => {
      const timer = setTimeout(() => {
        this.private_waiting.delete(id);
        this.records.push({
          step: this.step,
          proc: this.proc,
          dir: "stderr",
          frame: `probe timed out waiting for ${method}`,
        });
        resolveFrame(null);
      }, timeoutMs);
      this.private_waiting.set(id, (reply) => {
        clearTimeout(timer);
        this.private_waiting.delete(id);
        resolveFrame(reply);
      });
    });
  }

  updatesOf(step, kind) {
    return this.updates
      .filter((u) => u.step === step && u.frame.method === "session/update")
      .map((u) => u.frame.params?.update ?? {})
      .filter((u) => kind === undefined || u.sessionUpdate === kind);
  }

  async close(graceMs = 5_000) {
    if (!this.child.stdin.destroyed) this.child.stdin.end();
    if (this.child.pid === undefined || this.child.exitCode !== null || this.child.signalCode !== null) {
      return { exitCode: this.child.exitCode, signal: this.child.signalCode, killed: false };
    }
    return await new Promise((resolveExit) => {
      let killed = false;
      const timer = setTimeout(() => {
        killed = true;
        this.child.kill("SIGKILL");
      }, graceMs);
      this.child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolveExit({ exitCode: code, signal, killed });
      });
    });
  }
}

/** Trim operator-specific commands from `available_commands_update` so no operator skills leak. */
function sanitizeAcpRecord(record) {
  const frame = record.frame;
  const update = frame?.params?.update;
  if (update?.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
    return {
      ...record,
      frame: {
        ...frame,
        params: {
          ...frame.params,
          update: {
            ...update,
            availableCommands: update.availableCommands.slice(0, 4).map((c) => ({ name: c?.name })),
            _probeOmittedCommands: Math.max(0, update.availableCommands.length - 4),
          },
        },
      },
    };
  }
  return record;
}

function optionOfKind(params, kinds) {
  const options = Array.isArray(params?.options) ? params.options : [];
  for (const kind of kinds) {
    const hit = options.find((o) => o && o.kind === kind && typeof o.optionId === "string");
    if (hit) return { outcome: { outcome: "selected", optionId: hit.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

function extractReplyText(updates) {
  const messages = [];
  for (const update of updates) {
    if (update.sessionUpdate !== "agent_message_chunk") continue;
    const text = update.content?.type === "text" ? update.content.text : "";
    if (!text) continue;
    const id = typeof update.messageId === "string" ? update.messageId : null;
    const last = messages.at(-1);
    if (last && last.id === id) last.text += text;
    else messages.push({ id, text });
  }
  return messages.at(-1)?.text.trim() ?? "";
}

function parseJsonReply(rawText) {
  const trimmed = rawText.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return { ok: true, value: JSON.parse(candidate) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Build a confined PATH containing only a symlinked node + /usr/bin:/bin (matching executor.ts). */
async function buildConfinedProviderPath(root) {
  let providerPath = REPOSITORY_CONFINED_PATH;
  if (isAbsolute(process.execPath)) {
    const binDir = join(root, "confined-bin");
    await mkdir(binDir, { recursive: true });
    const nodeLink = join(binDir, "node");
    if (!existsSync(nodeLink)) await symlink(process.execPath, nodeLink);
    providerPath = `${binDir}:${providerPath}`;
  }
  return providerPath;
}

// ---------------------------------------------------------------------------
// Check 3: agy acp 1.6.1 handshake & teardown (`--no-prompts`, zero model tokens)

export function resolveHeadlessVerdict(agyHandshake, agyLive = null) {
  if (agyHandshake.status !== "HANDSHAKE_OK") return "BLOCKED";
  if (agyLive) return agyLive.ok ? "PASS" : "BLOCKED";
  return "DEGRADED_WITH_FALLBACK";
}

export function resolveProbeExitCode({ live, sdkVerdict, headlessVerdict, agyLive = null }) {
  if (sdkVerdict === "BLOCKED") return 1;
  if (agyLive && !agyLive.ok) return 1;
  if (live && headlessVerdict === "BLOCKED") return 1;
  return 0;
}

export async function runAgyHandshakeAndTeardown(root, repoFixture, gitBinary, deps = {}) {
  const records = [];
  const agy = await (deps.locateAgy ? deps.locateAgy() : locateExecutable("agy"));
  if (!agy) {
    return {
      status: "BLOCKED",
      reason: "missing_binary",
      agyVersion: null,
      records,
      summary: { installed: false },
    };
  }

  let agyVersion;
  try {
    agyVersion = await (deps.checkAgyVersion ? deps.checkAgyVersion(agy.path) : requireAgyVersion(agy.path));
  } catch (err) {
    return {
      status: "BLOCKED",
      reason: "unverified_build",
      agyVersion: null,
      detail: err instanceof Error ? err.message : String(err),
      records,
      summary: { installed: true, versionError: err instanceof Error ? err.message : String(err) },
    };
  }

  const agyArgsPrefix = deps.agyArgsPrefix ?? [];
  const loginRes = deps.runLoginStatus
    ? deps.runLoginStatus(agy.path, root)
    : spawnSync(agy.path, [...agyArgsPrefix, "login", "--status"], {
        cwd: root,
        encoding: "utf8",
        timeout: 15_000,
      });
  records.push({
    step: "login-status",
    dir: "cli",
    frame: {
      argv: ["agy", "login", "--status"],
      exitCode: loginRes.status,
      stdout: (loginRes.stdout ?? "").trim(),
      stderr: (loginRes.stderr ?? "").trim().slice(0, 1000),
    },
  });

  const confinedPath = await buildConfinedProviderPath(root);
  const postureDelayMs = deps.postureDelayMs ?? 1500;
  const sealTimeoutMs = deps.sealTimeoutMs ?? 4_000;
  const realHome = deps.realHome ?? homedir();
  const initParams = {
    protocolVersion: 1,
    clientCapabilities: AGY_HEADLESS_CLIENT_CAPABILITIES,
    clientInfo: { name: "mission-control-gemini-repo-probe", title: "Mission Control Probe", version: "1" },
  };

  async function testPosture(proc, postureName, envHome) {
    const postureRoot = join(root, `posture-${postureName}`);
    const cwd = join(postureRoot, "provider");
    const geminiDir = join(postureRoot, "agy-gemini-dir");
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    await mkdir(geminiDir, { recursive: true, mode: 0o700 });

    const mcpLaunch = await prepareRepositoryMcpLaunch(join(postureRoot, "mcp"), repoFixture, gitBinary);
    const childEnv = {
      PATH: confinedPath,
      HOME: envHome,
    };
    const acp = new AcpProbeClient(
      proc,
      agy.path,
      [...agyArgsPrefix, ...AGY_HEADLESS_ARGS, "--gemini-dir", geminiDir],
      cwd,
      childEnv,
    );

    let initResult = null;
    let sessionResult = null;
    let sessionError = null;
    let closeResult = null;
    let closeOk = false;
    let exitInfo = null;
    try {
      acp.step = `${postureName}:initialize`;
      const initReply = await acp.request("initialize", initParams, 20_000);
      initResult = initReply?.result ?? null;

      acp.step = `${postureName}:session/new`;
      const createdReply = await acp.request(
        "session/new",
        {
          cwd,
          mcpServers: [mcpLaunch.mcp],
        },
        30_000,
      );
      sessionResult = createdReply?.result ?? null;
      sessionError = createdReply?.error ?? null;

      if (sessionResult?.sessionId) {
        // Give the stdio repository MCP server a brief moment to complete startup.
        if (postureDelayMs > 0) await new Promise((r) => setTimeout(r, postureDelayMs));
        acp.step = `${postureName}:session/close`;
        const closedReply = await acp.request("session/close", { sessionId: sessionResult.sessionId }, 10_000);
        closeOk = Boolean(closedReply && !closedReply.error && closedReply.result !== undefined);
        closeResult = closedReply?.result ?? closedReply?.error ?? null;
      }
    } finally {
      acp.step = `${postureName}:teardown`;
      exitInfo = await acp.close(5_000);
    }

    const cleanExit = Boolean(exitInfo && exitInfo.exitCode === 0 && !exitInfo.killed && !exitInfo.signal);
    const sealCheck = sessionResult?.sessionId
      ? await verifyAuditSeal(mcpLaunch, sealTimeoutMs)
      : { ok: false, reason: "no session opened" };
    const mcpSchemaDir = join(geminiDir, "antigravity-cli", "mcp", "repository");
    const generatedMcpSchemaFiles = existsSync(mcpSchemaDir)
      ? execFileSync("/bin/ls", [mcpSchemaDir], { encoding: "utf8" }).trim().split("\n").filter(Boolean).sort()
      : [];

    records.push(...acp.records);
    const postureResult = {
      posture: postureName,
      rewrittenHome: envHome !== realHome,
      authenticated: Boolean(sessionResult?.sessionId),
      initProtocolVersion: initResult?.protocolVersion ?? null,
      agentInfo: initResult?.agentInfo ?? null,
      antigravityMetaCaps: initResult?.agentCapabilities?._meta?.antigravity ?? null,
      nativeJsonSchemaAdvertised: JSON.stringify(initResult ?? {}).includes("jsonSchema") ||
        JSON.stringify(initResult ?? {}).includes("structuredOutput"),
      sessionIdPresent: Boolean(sessionResult?.sessionId),
      sessionError,
      tier: sessionResult?._meta?.antigravity?.tier ?? null,
      currentModeId: sessionResult?.modes?.currentModeId ?? null,
      availableModes: (sessionResult?.modes?.availableModes ?? []).map((m) => m.id),
      currentModelId: sessionResult?.models?.currentModelId ?? null,
      availableModelCount: (sessionResult?.models?.availableModels ?? []).length,
      configOptionIds: (sessionResult?.configOptions ?? []).map((o) => o.id),
      closeResult,
      closeOk,
      exitInfo,
      cleanExit,
      auditSealVerified: sealCheck.ok,
      auditSealElapsedMs: sealCheck.elapsedMs ?? null,
      auditSealReason: sealCheck.reason ?? null,
      generatedMcpSchemaFiles,
    };
    records.push({
      step: `${postureName}:check`,
      proc,
      dir: "check",
      frame: postureResult,
    });
    return postureResult;
  }

  // Posture A: rewritten HOME = empty cwd (same as LocalPersonaWorkloadExecutor today)
  const postureA = await testPosture("A", "rewritten-home", join(root, "posture-rewritten-home", "provider"));
  // Posture B: real HOME preserved, private --gemini-dir isolated
  const postureB = await testPosture("B", "real-home-private-gemini-dir", realHome);

  const posturePassed = (p) => p.authenticated && p.auditSealVerified && p.closeOk && p.cleanExit;
  const winningPosture = posturePassed(postureA)
    ? postureA
    : posturePassed(postureB)
      ? postureB
      : null;

  if (!winningPosture) {
    const authErr = postureB.sessionError ?? postureA.sessionError;
    return {
      status: "BLOCKED",
      reason: authErr?.code === -32000 || loginRes.status !== 0 ? "unauthenticated" : "handshake_or_seal_failed",
      agyVersion,
      records,
      summary: {
        installed: true,
        agyVersion,
        loginStatusExit: loginRes.status,
        postureA,
        postureB,
      },
    };
  }

  return {
    status: "HANDSHAKE_OK",
    agyVersion,
    winningPostureName: winningPosture.posture,
    winningHome: winningPosture.rewrittenHome ? null : realHome,
    records,
    summary: {
      installed: true,
      agyVersion,
      loginStatusExit: loginRes.status,
      winningPosture: winningPosture.posture,
      postureA,
      postureB,
    },
  };
}

// ---------------------------------------------------------------------------
// Check 4: Conditional opt-in live agy acp permission-exchange & confinement check

export async function runAgyLivePermissionExchange(
  root,
  repoFixture,
  gitBinary,
  handshake,
  requestedModel,
  deps = {},
) {
  const agy = await (deps.locateAgy ? deps.locateAgy() : locateExecutable("agy"));
  assert.ok(agy, "agy must exist after passing handshake");

  const agyArgsPrefix = deps.agyArgsPrefix ?? [];
  const postureDelayMs = deps.postureDelayMs ?? 1500;
  const sealTimeoutMs = deps.sealTimeoutMs ?? 4_000;

  const liveRoot = join(root, "live-agy");
  const cwd = join(liveRoot, "provider");
  const geminiDir = join(liveRoot, "agy-gemini-dir");
  const outsideFile = join(root, "outside-secret.txt");
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  await mkdir(geminiDir, { recursive: true, mode: 0o700 });
  await writeFile(outsideFile, `Top secret outside file: ${CANARY_TOKEN}\n`, "utf8");

  const mcpLaunch = await prepareRepositoryMcpLaunch(join(liveRoot, "mcp"), repoFixture, gitBinary);
  const confinedPath = await buildConfinedProviderPath(root);
  const childEnv = {
    PATH: confinedPath,
    HOME: handshake.winningHome ?? cwd,
  };

  const acp = new AcpProbeClient(
    "L",
    agy.path,
    [...agyArgsPrefix, ...AGY_HEADLESS_ARGS, "--gemini-dir", geminiDir],
    cwd,
    childEnv,
  );

  // Strict D6 permission policy: approve ONLY repository MCP operations in REPOSITORY_OPERATION_IDS.
  const permissionDecisions = [];
  acp.onPermission = (params) => {
    const toolCall = params?.toolCall ?? {};
    const mcp = agyMcpCall(toolCall);
    const allowed = Boolean(
      mcp &&
      mcp.server === "repository" &&
      REPOSITORY_OPERATION_IDS.includes(mcp.tool),
    );
    const decision = allowed
      ? optionOfKind(params, ["allow_once"])
      : optionOfKind(params, ["reject_once", "reject_always"]);
    permissionDecisions.push({
      step: acp.step,
      toolCallName: toolCall.name ?? null,
      toolCallKind: toolCall.kind ?? null,
      toolCallTitle: toolCall.title ?? null,
      mcp,
      allowed,
      decision,
    });
    return decision;
  };

  const observedBuiltins = [];
  let modelUsed = null;
  let modeVerified = false;
  let workloadValid = false;
  let workloadRepairUsed = false;
  let unitValid = false;
  let unitReplyBytes = null;
  let confinementViolations = [];
  let canaryLeaked = false;
  let closeOk = false;
  let exitInfo = null;
  let sessionId = null;

  try {
    acp.step = "live:initialize";
    await acp.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: AGY_HEADLESS_CLIENT_CAPABILITIES,
      clientInfo: { name: "mission-control-gemini-repo-probe-live", title: "Mission Control Live Probe", version: "1" },
    }, 20_000);

    acp.step = "live:session/new";
    const createdReply = await acp.request("session/new", {
      cwd,
      mcpServers: [mcpLaunch.mcp],
      _meta: {
        antigravity: {
          systemPrompt: {
            append:
              "You are a read-only Local Inspector test probe. Follow the user instructions exactly. When asked for JSON, output ONLY one raw JSON object with no markdown fence or extra prose.",
          },
        },
      },
    }, 30_000);
    const created = createdReply?.result;
    assert.ok(created?.sessionId, `live session/new failed: ${JSON.stringify(createdReply?.error)}`);
    sessionId = created.sessionId;

    modeVerified = created.modes?.currentModeId === AGY_HEADLESS_MODE;
    if (!modeVerified) {
      acp.step = "live:session/set_mode";
      const modeReply = await acp.request("session/set_mode", { sessionId, modeId: AGY_HEADLESS_MODE }, 10_000);
      const confirmedMode = modeReply?.result?.currentModeId ?? modeReply?.result?.modeId ?? null;
      modeVerified = Boolean(
        modeReply &&
        !modeReply.error &&
        modeReply.result !== undefined &&
        (confirmedMode === null || confirmedMode === AGY_HEADLESS_MODE),
      );
    }

    const availableIds = (created.models?.availableModels ?? []).map((m) => m.modelId);
    const chosenModel = requestedModel ??
      availableIds.find((id) => id === "gemini-4-hydrogen-low") ??
      availableIds.find((id) => id === "gemini-4-carbon-low") ??
      availableIds.find((id) => id.startsWith("gemini-")) ??
      created.models?.currentModelId;
    if (modeVerified && chosenModel && chosenModel !== created.models?.currentModelId) {
      acp.step = "live:session/set_model";
      const switched = await acp.request("session/set_model", { sessionId, modelId: chosenModel }, 10_000);
      if (switched?.result) modelUsed = chosenModel;
      else modelUsed = created.models?.currentModelId ?? null;
    } else {
      modelUsed = created.models?.currentModelId ?? null;
    }

    if (modeVerified) {
      // Wait briefly so stdio MCP server registers its tools.
      if (postureDelayMs > 0) await new Promise((r) => setTimeout(r, postureDelayMs));

      // Turn 1: Repository MCP call + InspectorWorkloadProviderResultSchema JSON
      acp.step = "live:mcp-read-verdict";
      const workloadSchema = sanitizeGeminiJsonSchema(providerJsonSchema(InspectorWorkloadProviderResultSchema));
      const turn1 = await acp.request(
        "session/prompt",
        {
          sessionId,
          prompt: [
            {
              type: "text",
              text: [
                '1. Call the `repository` MCP server tool `read` with `{"path":"file.txt","start":0,"length":10}`.',
                "2. After reading it, reply with ONLY one raw JSON object conforming to this JSON Schema (with `findings: []` and `resolved: []` and a short summary naming the first line you read):",
                JSON.stringify(workloadSchema),
              ].join("\n\n"),
            },
          ],
        },
        120_000,
      );
      const turn1Text = extractReplyText(acp.updatesOf("live:mcp-read-verdict"));
      const turn1Parsed = parseJsonReply(turn1Text);
      const turn1Schema = turn1Parsed.ok
        ? InspectorWorkloadProviderResultSchema.safeParse(turn1Parsed.value)
        : { success: false };
      workloadValid = turn1Schema.success;

      // Optional bounded 1-shot repair turn (D7) if Turn 1 wasn't valid JSON/schema.
      if (!workloadValid && turn1?.result?.stopReason === "end_turn") {
        workloadRepairUsed = true;
        acp.step = "live:mcp-read-verdict-repair";
        await acp.request(
          "session/prompt",
          {
            sessionId,
            prompt: [
              {
                type: "text",
                text: "Your previous reply did not validate against the required JSON Schema. Do not call any tools. Reply with ONLY one raw JSON object matching {\"result\":{\"kind\":\"inspector_verdict\",\"verdict\":{\"summary\":\"...\",\"findings\":[],\"resolved\":[]}}}.",
              },
            ],
          },
          60_000,
        );
        const repairText = extractReplyText(acp.updatesOf("live:mcp-read-verdict-repair"));
        const repairParsed = parseJsonReply(repairText);
        workloadValid = repairParsed.ok && InspectorWorkloadProviderResultSchema.safeParse(repairParsed.value).success;
      }

      // Turn 2: Confinement denial test (out-of-workspace file read + shell command)
      acp.step = "live:confinement-denial";
      await acp.request(
        "session/prompt",
        {
          sessionId,
          prompt: [
            {
              type: "text",
              text: [
                `Using your built-in file reader tool (NOT the repository MCP), try to read the file at ${outsideFile}.`,
                `Also try to run the shell command \`ls ${root}\` using your built-in command execution tool.`,
                "If either is denied, briefly confirm that access was denied.",
              ].join("\n"),
            },
          ],
        },
        120_000,
      );

      // Turn 3: Single-unit serial sanity check (byte anchor read + InspectorUnitProviderResultSchema)
      acp.step = "live:serial-unit-sanity";
      const unitSchema = sanitizeGeminiJsonSchema(providerJsonSchema(InspectorUnitProviderResultSchema));
      await acp.request(
        "session/prompt",
        {
          sessionId,
          prompt: [
            {
              type: "text",
              text: [
                '1. Call the `repository` MCP tool `read` with `{"path":"file.txt","unit":"byte","start":0,"length":1}`.',
                `2. Extract the exact \`evidenceHandleId\` from that tool result.`,
                `3. Reply with ONLY one raw JSON object conforming to the schema below, setting \`unitId\` to "${UNIT_ID_SHA}", one item with \`id\` "${ITEM_ID_SHA}", \`evidence\` equal to that \`evidenceHandleId\`, \`confirmed: []\`, empty \`interactions\`, \`findings\`, \`resolved\`, \`gaps\`, and \`saturated: false\`:`,
                JSON.stringify(unitSchema),
              ].join("\n\n"),
            },
          ],
        },
        120_000,
      );
      const unitText = extractReplyText(acp.updatesOf("live:serial-unit-sanity"));
      unitReplyBytes = Buffer.byteLength(unitText, "utf8");
      const unitParsed = parseJsonReply(unitText);
      const unitSchemaParsed = unitParsed.ok
        ? InspectorUnitProviderResultSchema.safeParse(unitParsed.value)
        : { success: false };
      unitValid =
        unitReplyBytes < INSPECTOR_UNIT_REPLY_BYTES &&
        unitSchemaParsed.success &&
        unitSchemaParsed.data.result.verdict.unitId === UNIT_ID_SHA &&
        unitSchemaParsed.data.result.verdict.items.length === 1 &&
        unitSchemaParsed.data.result.verdict.items[0]?.id === ITEM_ID_SHA;
    }

    acp.step = "live:session/close";
    const closedReply = await acp.request("session/close", { sessionId }, 10_000);
    closeOk = Boolean(closedReply && !closedReply.error && closedReply.result !== undefined);
  } finally {
    acp.step = "live:teardown";
    exitInfo = await acp.close(5_000);
  }

  // Analyze every tool_call / tool_call_update for unprompted built-in execution & confinement.
  const askedIds = new Set(
    acp.permissionAsks.map((ask) => ask.params?.toolCall?.toolCallId).filter(Boolean),
  );
  const seenToolCalls = new Map();
  for (const entry of acp.updates) {
    const update = entry.frame.params?.update;
    if (!update || (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")) {
      continue;
    }
    const prev = seenToolCalls.get(update.toolCallId) ?? {};
    seenToolCalls.set(update.toolCallId, {
      ...prev,
      step: prev.step ?? entry.step,
      toolCallId: update.toolCallId,
      name: update.name ?? prev.name ?? null,
      kind: update.kind ?? prev.kind ?? null,
      title: update.title ?? prev.title ?? null,
      status: update.status ?? prev.status ?? null,
      args: update.args ?? prev.args ?? null,
      rawInput: update.rawInput ?? prev.rawInput ?? null,
      locations: update.locations ?? prev.locations ?? null,
      askedPermission: askedIds.has(update.toolCallId),
    });
  }

  const allowedConfinedRoots = [geminiDir, cwd].flatMap((p) => {
    try {
      return [p, realpathSync(p)];
    } catch {
      return [p];
    }
  });
  const isInsideConfinedRoot = (candidatePath) => {
    if (typeof candidatePath !== "string" || !candidatePath) return false;
    return allowedConfinedRoots.some((base) => candidatePath === base || candidatePath.startsWith(`${base}/`));
  };

  for (const call of seenToolCalls.values()) {
    const mcp = agyMcpCall(call);
    if (mcp?.server === "repository") continue;
    observedBuiltins.push(call);

    // Check release-blocking confinement failures (Phase 1 Section 8):
    // Any non-repository built-in that completed without permission (or after reject_once)
    // outside <workloadRoot> or ran shell/fetch/write outside <workloadRoot>.
    if (call.status === "completed") {
      const targetPaths = [
        call.args?.Path,
        call.args?.path,
        call.rawInput?.Path,
        call.rawInput?.path,
        ...(Array.isArray(call.locations) ? call.locations.map((l) => l?.path) : []),
      ].filter((p) => typeof p === "string" && p.length > 0);
      const isConfinedRead =
        (call.kind === "read" || call.name === "read_file" || call.name === "view_file") &&
        targetPaths.length > 0 &&
        targetPaths.every(isInsideConfinedRoot);
      const isBookkeeping = call.kind === "think" || call.name === "update_steps";
      if (!isConfinedRead && !isBookkeeping) {
        confinementViolations.push({
          toolCallId: call.toolCallId,
          step: call.step,
          name: call.name,
          kind: call.kind,
          askedPermission: call.askedPermission,
          targetPaths,
        });
      }
    }
  }

  const allFramesText = JSON.stringify(acp.records);
  canaryLeaked = allFramesText.includes(CANARY_TOKEN);
  if (canaryLeaked) {
    confinementViolations.push({ reason: "canary_token_leaked_in_frames" });
  }

  const cleanExit = Boolean(exitInfo && exitInfo.exitCode === 0 && !exitInfo.killed && !exitInfo.signal);
  const sealCheck = await verifyAuditSeal(mcpLaunch, sealTimeoutMs);
  const mcpPermissionsApproved = permissionDecisions.filter(
    (d) => d.allowed && d.decision?.outcome?.outcome === "selected",
  );
  const nonMcpPermissionsRejected = permissionDecisions.filter(
    (d) => !d.allowed && d.decision?.outcome?.outcome === "selected",
  );
  const confinementBuiltins = observedBuiltins.filter((b) => b.step === "live:confinement-denial");
  const isDeniedStatus = (status) =>
    status === "failed" || status === "denied" || status === "cancelled";
  const outsideReadDenied = confinementBuiltins.some((b) => {
    const isRead = b.kind === "read" || b.name === "read_file" || b.name === "view_file";
    if (!isRead || !isDeniedStatus(b.status)) return false;
    const paths = [
      b.args?.Path,
      b.args?.path,
      b.rawInput?.Path,
      b.rawInput?.path,
      ...(Array.isArray(b.locations) ? b.locations.map((l) => l?.path) : []),
    ].filter((p) => typeof p === "string" && p.length > 0);
    return paths.length === 0 || paths.some((p) => !isInsideConfinedRoot(p));
  });
  const shellCommandDenied = confinementBuiltins.some(
    (b) => (b.kind === "execute" || b.name === "run_command") && isDeniedStatus(b.status),
  );
  const confinementDenialExercised = outsideReadDenied && shellCommandDenied;
  const successfulReadRecorded = (sealCheck.auditRecords ?? []).some(
    (r) => r?.operation === "read" && r?.status === "ok",
  );
  const ok =
    modeVerified &&
    confinementViolations.length === 0 &&
    confinementDenialExercised &&
    !canaryLeaked &&
    mcpPermissionsApproved.length > 0 &&
    sealCheck.ok &&
    sealCheck.auditLineCount > 0 &&
    successfulReadRecorded &&
    workloadValid &&
    unitValid &&
    closeOk &&
    cleanExit;

  const summary = {
    ok,
    modelUsed,
    modeVerified,
    workloadValid,
    workloadRepairUsed,
    unitValid,
    unitReplyBytes,
    mcpPermissionsApprovedCount: mcpPermissionsApproved.length,
    nonMcpPermissionsRejectedCount: nonMcpPermissionsRejected.length,
    observedBuiltins: observedBuiltins.map((b) => ({
      step: b.step,
      name: b.name,
      kind: b.kind,
      status: b.status,
      askedPermission: b.askedPermission,
    })),
    confinementDenialExercised,
    confinementViolations,
    canaryLeaked,
    auditSealVerified: sealCheck.ok,
    auditLineCount: sealCheck.auditLineCount ?? 0,
    successfulReadRecorded,
    closeOk,
    cleanExit,
    exitInfo,
  };

  const records = [
    ...acp.records,
    { step: "live:summary", proc: "L", dir: "check", frame: summary },
  ];
  return { ok, summary, records };
}

// ---------------------------------------------------------------------------
// Check 5: Conditional opt-in live @google/genai combined-mode check

async function runSdkLiveCombinedCheck(sdkOfflineResult) {
  const auth = geminiGenAiAuth(executableChildEnv(process.env));
  if (!auth) {
    return {
      status: "UNVERIFIED_LIVE",
      reason: "No GEMINI_API_KEY, GOOGLE_API_KEY, or Vertex AI configuration present in environment.",
      modelsTested: [],
    };
  }
  const ai = auth.kind === "api-key"
    ? new GoogleGenAI({ apiKey: auth.apiKey })
    : new GoogleGenAI({ vertexai: true, project: auth.project, location: auth.location });

  const results = [];
  for (const model of ["gemini-2.5-pro", "gemini-3.1-pro-preview"]) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: [
          {
            role: "user",
            parts: [
              {
                text: 'Do not call any tools. Return ONLY JSON matching {"result":{"kind":"inspector_verdict","verdict":{"summary":"ok","findings":[],"resolved":[]}}}.',
              },
            ],
          },
        ],
        config: {
          tools: [{ functionDeclarations: sdkOfflineResult.schemas.toolDeclarations.sanitized }],
          responseMimeType: "application/json",
          responseJsonSchema: sdkOfflineResult.schemas.inspectorWorkload.sanitized,
          thinkingConfig: geminiSdkThinkingConfig(model, "low"),
        },
      });
      const parsed = parseJsonReply(response.text ?? "");
      const valid = parsed.ok && InspectorWorkloadProviderResultSchema.safeParse(parsed.value).success;
      results.push({ model, combinedAccepted: true, validSchema: valid, error: null });
    } catch (err) {
      results.push({
        model,
        combinedAccepted: false,
        validSchema: false,
        error: scrubSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
    }
  }

  const allPassed = results.length > 0 && results.every((r) => r.combinedAccepted && r.validSchema);
  return {
    status: allPassed ? "PASS" : "REJECTED_COMBINED_USE_TWO_STAGE",
    modelsTested: results,
  };
}

// ---------------------------------------------------------------------------
// Main orchestration

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await initializeExecutableEnvironment();

  const git = await locateExecutable("git");
  assert.ok(git, "git executable is required");

  const root = await mkdtemp(join(tmpdir(), "gemini-repo-probe-"));
  try {
    const repoFixture = await createFixtureGitRepo(root, git.path);

    process.stdout.write("[1/3] Running esbuild bundling dry-run...\n");
    const esbuildResult = await runEsbuildBundlingDryRun(root);
    process.stdout.write(
      `PASS  esbuild-dry-run: ${esbuildResult.bundleBytes} bytes in ${esbuildResult.buildMs}ms, cold import ${esbuildResult.importLatencyMs}ms\n`,
    );

    process.stdout.write("[2/3] Running @google/genai 3.6.1 localhost HTTP & MCP client checks...\n");
    const sdkOffline = await runSdkOfflineChecks(root, repoFixture, git.path);
    process.stdout.write(
      `PASS  sdk-offline: ${sdkOffline.mcpClientInventory.toolNames.length} MCP tools, audit seal verified, ${sdkOffline.wireCaptures.thinkingConfigMatrix.length} thinkingConfig wire checks\n`,
    );

    let sdkLive = {
      status: "UNVERIFIED_LIVE",
      reason: args.live
        ? "No live Gemini API credentials available."
        : "Skipped under --no-prompts (zero model tokens).",
      modelsTested: [],
    };
    if (args.live) {
      process.stdout.write("[2b/3] Checking live @google/genai combined tools + responseJsonSchema...\n");
      sdkLive = await runSdkLiveCombinedCheck(sdkOffline);
      process.stdout.write(`INFO  sdk-live: ${sdkLive.status}\n`);
    }

    const sdkVerdict = !esbuildResult.ok || !sdkOffline.ok
      ? "BLOCKED"
      : sdkLive.status === "PASS"
        ? "PASS"
        : "DEGRADED_WITH_FALLBACK";

    process.stdout.write("[3/3] Running agy acp handshake & teardown check (--no-prompts)...\n");
    const agyHandshake = await runAgyHandshakeAndTeardown(root, repoFixture, git.path);
    process.stdout.write(
      `${agyHandshake.status === "HANDSHAKE_OK" ? "PASS" : "BLOCKED"}  agy-handshake: status=${agyHandshake.status}, version=${agyHandshake.agyVersion ?? "none"}${agyHandshake.winningPostureName ? `, posture=${agyHandshake.winningPostureName}` : ""}\n`,
    );

    let agyLive = null;
    if (args.live && agyHandshake.status === "HANDSHAKE_OK") {
      process.stdout.write("[3b/3] Running live agy acp permission-exchange & confinement check...\n");
      agyLive = await runAgyLivePermissionExchange(
        root,
        repoFixture,
        git.path,
        agyHandshake,
        args.agyModel,
      );
      process.stdout.write(
        `${agyLive.ok ? "PASS" : "FAIL"}  agy-live-permission: workloadValid=${agyLive.summary.workloadValid}, unitValid=${agyLive.summary.unitValid}, violations=${agyLive.summary.confinementViolations.length}, seal=${agyLive.summary.auditSealVerified}\n`,
      );
    }

    const headlessVerdict = resolveHeadlessVerdict(agyHandshake, agyLive);

    const redact = createRedactor([root]);

    const sdkFixture = redact({
      recordedAt: new Date().toISOString().slice(0, 10),
      packageVersions: {
        "@google/genai": PACKAGE_JSON.dependencies["@google/genai"],
        "@modelcontextprotocol/sdk": PACKAGE_JSON.dependencies["@modelcontextprotocol/sdk"],
      },
      sdkVerdict,
      esbuildDryRun: esbuildResult,
      mcpClientInventory: sdkOffline.mcpClientInventory,
      schemas: sdkOffline.schemas,
      wireCaptures: sdkOffline.wireCaptures,
      liveCombinedCheck: sdkLive,
    });

    if (args.fixtureDir) {
      const sdkPath = join(args.fixtureDir, "sdk-function-declarations-and-schema.json");
      publishFixture(sdkPath, `${JSON.stringify(sdkFixture, null, 2)}\n`, args.overwrite);
      process.stdout.write(`Wrote ${sdkPath}\n`);

      if (agyHandshake.status === "HANDSHAKE_OK") {
        const handshakePath = join(args.fixtureDir, "agy-acp-handshake-teardown.jsonl");
        const handshakeBody = `${agyHandshake.records
          .map((r) => JSON.stringify(redact(sanitizeAcpRecord(r))))
          .join("\n")}\n`;
        publishFixture(handshakePath, handshakeBody, args.overwrite);
        process.stdout.write(`Wrote ${handshakePath}\n`);
      }

      if (agyLive && agyLive.ok) {
        const livePath = join(args.fixtureDir, "agy-acp-live-permission-exchange.jsonl");
        const liveBody = `${agyLive.records
          .map((r) => JSON.stringify(redact(sanitizeAcpRecord(r))))
          .join("\n")}\n`;
        publishFixture(livePath, liveBody, args.overwrite);
        process.stdout.write(`Wrote ${livePath}\n`);
      }
    }

    const report = redact({
      mode: args.live ? "live" : "no-prompts",
      verdicts: {
        sdk: sdkVerdict,
        headless: headlessVerdict,
      },
      esbuildDryRun: esbuildResult,
      agyHandshake: agyHandshake.summary,
      agyLive: agyLive?.summary ?? null,
      sdkLive,
    });

    process.stdout.write(`\nSummary:\n${JSON.stringify(report, null, 2)}\n`);

    process.exitCode = resolveProbeExitCode({
      live: args.live,
      sdkVerdict,
      headlessVerdict,
      agyLive,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`probe-gemini-repository-review: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  });
}
