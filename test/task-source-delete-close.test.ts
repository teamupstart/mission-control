import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { QueueManager } from "../src/server/queue.ts";
import { BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import {
  GithubIssuesConfigSchema,
  TaskSourcesConfigSchema,
  type TaskSourceCloseInspection,
  type TaskSourceCloseRecovery,
} from "../src/shared/task-source.ts";
import { readyBacklog } from "../src/shared/backlog.ts";
import type { Task } from "../src/shared/types.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { withOverlayHost } from "./helpers/overlay-host.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-delete-close-");
const stateDir = join(home, "state");
const binDir = join(home, "bin");
const repoDir = join(home, "repo");
mkdirSync(stateDir, { recursive: true });
mkdirSync(binDir, { recursive: true });
mkdirSync(repoDir, { recursive: true });

process.env.MISSION_HOME = stateDir;

const {
  closeDb,
  openDb,
  getTask,
  deleteTask,
  upsertTaskSourceDeleteClose,
  countTaskSourceSeen,
  getTaskSourceDeleteClose,
  getCompletedTaskSourceDeleteClose,
  CURRENT_DATABASE_SCHEMA_VERSION,
} = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { setTaskSourcesConfig } = await import("../src/server/task-sources/config.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { ingestSweep } = await import("../src/server/task-sources/ingest.ts");
const { TASK_SOURCES } = await import("../src/server/task-sources/index.ts");
const { sanitizeProviderDiagnostic } = await import("../src/server/task-sources/diagnostic.ts");
const {
  deleteCloseActionResultFrom,
  deleteCloseCommentResultFrom,
  ghDeleteCloseArgs,
  ghDeleteCommentArgs,
} = await import("../src/server/task-sources/github-issues.ts");
const {
  deleteCloseBlocks,
  isAlreadyAtConfiguredJiraTarget,
  matchDeleteCloseTransition,
} = await import("../src/server/task-sources/jira.ts");
const { backlogTaskNotice } = await import("../src/web/lib/backlog-copy.ts");
const {
  inspectTaskSourceClose,
  deleteTaskWithSourceClose,
  dismissTaskSourceCloseRecovery,
} = await import("../src/server/task-sources/delete-close.ts");
const {
  BacklogDeleteModalView,
  matchingRecoveryJiraTransitionId,
} = await import("../src/web/components/BacklogDeleteModal.tsx");

const fakeGhPath = join(binDir, "fake-gh");
const fakeAcliPath = join(binDir, "fake-acli");
const ghLogPath = join(home, "gh-calls.jsonl");
const ghScriptPath = join(home, "gh-script.json");
const acliLogPath = join(home, "acli-calls.jsonl");
const acliStatePath = join(home, "acli-state.json");

writeFileSync(
  fakeGhPath,
  `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const logPath = process.env.TEST_GH_LOG;
if (logPath) fs.appendFileSync(logPath, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");
let script = {};
try { script = JSON.parse(fs.readFileSync(process.env.TEST_GH_SCRIPT, "utf8")); } catch {}
const verb = argv[0] === "issue" ? argv[1] : argv[0];
const mode = script[verb];
if (mode === "signal") {
  process.kill(process.pid, "SIGKILL");
} else if (mode === "already-closed-exit0") {
  process.stdout.write("issue is already closed\\n");
} else if (mode === "already-closed-exit1") {
  process.stderr.write("issue #42 is already closed\\n");
  process.exit(1);
} else if (mode === "sso") {
  process.stderr.write("Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.\\n");
  process.exit(1);
} else if (mode === "forbidden") {
  process.stderr.write("GraphQL: Resource not accessible by integration (HTTP 403) Authorization: Bearer ghp_secretToken1234567890\\n");
  process.exit(1);
} else if (mode === "fail") {
  process.stderr.write((script.error || "network error from fake gh") + "\\n");
  process.exit(1);
} else if (mode === "slow") {
  setTimeout(() => process.exit(0), 250);
}
`,
);
chmodSync(fakeGhPath, 0o755);

writeFileSync(
  fakeAcliPath,
  `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const logPath = process.env.TEST_ACLI_LOG;
if (logPath) fs.appendFileSync(logPath, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");
let state = {};
try { state = JSON.parse(fs.readFileSync(process.env.TEST_ACLI_STATE, "utf8")); } catch {}
const cmd = argv.slice(0, 3).join(" ");
if (state.unauthorized) {
  process.stderr.write("✗ Error: unauthorized: use 'acli jira auth login' to authenticate\\n");
  process.exit(1);
}
if (cmd === "jira auth status") {
  process.stdout.write("✓ Authenticated\\n  Site: " + (state.site || "acme.atlassian.net") + "\\n  Email: ops@acme.invalid\\n");
} else if (cmd === "jira workitem view") {
  if (state.viewError || (state.transitioned && state.confirmError)) {
    process.stderr.write("✗ Error: " + (state.viewErrorText || "cannot read issue Authorization: Bearer tok_secret999") + "\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    key: argv[3],
    self: state.self || "https://acme.atlassian.net/rest/api/3/issue/1",
    fields: {
      status: {
        name: state.status || "In Progress",
        ...(state.statusCategory ? { statusCategory: { key: state.statusCategory } } : {}),
      },
    },
    transitions: state.transitions !== undefined ? state.transitions : null,
  }) + "\\n");
} else if (cmd === "jira workitem comment") {
  if (state.comment === "signal") process.kill(process.pid, "SIGKILL");
  if (state.comment === "fail") {
    process.stderr.write("✗ Error: " + (state.commentError || "permission denied for alice@example.com") + "\\n");
    process.exit(1);
  }
  const key = argv[argv.indexOf("--key") + 1];
  process.stdout.write(JSON.stringify({ key, success: true }) + "\\n");
} else if (cmd === "jira workitem transition") {
  if (state.transition === "signal") process.kill(process.pid, "SIGKILL");
  if (state.transition === "fail") {
    process.stderr.write("✗ Error: " + (state.transitionError || "workflow refused transition") + "\\n");
    process.exit(1);
  }
  const key = argv[argv.indexOf("--key") + 1];
  const nextStatus = argv[argv.indexOf("--status") + 1];
  process.stdout.write(JSON.stringify({ key, success: true }) + "\\n");
  fs.writeFileSync(process.env.TEST_ACLI_STATE, JSON.stringify({
    ...state,
    transitioned: true,
    status: state.transition === "unchanged" ? (state.status || "In Progress") : nextStatus,
    ...(state.afterWriteSite ? { site: state.afterWriteSite } : {}),
  }));
} else {
  process.stderr.write("unsupported fake acli command\\n");
  process.exit(1);
}
`,
);
chmodSync(fakeAcliPath, 0o755);

const SAVED_ENV = {
  MISSION_GH_BIN: process.env.MISSION_GH_BIN,
  MISSION_ACLI_BIN: process.env.MISSION_ACLI_BIN,
  MISSION_JIRA_BIN: process.env.MISSION_JIRA_BIN,
  JIRA_EMAIL: process.env.JIRA_EMAIL,
  JIRA_API_TOKEN: process.env.JIRA_API_TOKEN,
  JIRA_ALLOWED_HOSTS: process.env.JIRA_ALLOWED_HOSTS,
  TEST_GH_LOG: process.env.TEST_GH_LOG,
  TEST_GH_SCRIPT: process.env.TEST_GH_SCRIPT,
  TEST_ACLI_LOG: process.env.TEST_ACLI_LOG,
  TEST_ACLI_STATE: process.env.TEST_ACLI_STATE,
};

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function setGhScript(script: Record<string, unknown>): void {
  writeFileSync(ghScriptPath, JSON.stringify(script));
}

function readGhCalls(): Array<{ argv: string[]; cwd: string }> {
  let raw: string;
  try {
    raw = readFileSync(ghLogPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; cwd: string });
}

function setAcliState(state: Record<string, unknown>): void {
  writeFileSync(acliStatePath, JSON.stringify(state));
}

function readAcliCalls(): Array<{ argv: string[]; cwd: string }> {
  let raw: string;
  try {
    raw = readFileSync(acliLogPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; cwd: string });
}

function configureSources(sources: unknown[]): void {
  setTaskSourcesConfig(TaskSourcesConfigSchema.parse({ sources }));
}

interface ScriptedReply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  throwError?: string;
}

interface SentRequest {
  url: string;
  method: string;
  body: unknown;
  redirect?: RequestRedirect;
}

async function withScriptedJiraRest<T>(
  replies: readonly ScriptedReply[],
  run: () => Promise<T>,
): Promise<{ result: T; sent: SentRequest[] }> {
  const realFetch = globalThis.fetch;
  const sent: SentRequest[] = [];
  let idx = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof init?.body === "string" ? init.body : null;
    sent.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: raw ? JSON.parse(raw) : null,
      redirect: init?.redirect,
    });
    const reply = replies[idx++] ?? { status: 500, body: { errorMessages: ["unscripted request"] } };
    if (reply.throwError) {
      throw new Error(reply.throwError);
    }
    const payload = reply.body === undefined ? null : JSON.stringify(reply.body);
    return new Response(payload, { status: reply.status, ...(reply.headers ? { headers: reply.headers } : {}) });
  }) as typeof globalThis.fetch;
  try {
    return { result: await run(), sent };
  } finally {
    globalThis.fetch = realFetch;
  }
}

function seedTask(
  registry: InstanceType<typeof Registry>,
  over: Partial<Task> = {},
): Task {
  const task = mkTask({
    id: "task-1",
    title: "Fix parser crash",
    intent: "Parser throws on empty input",
    status: "backlog",
    repoRoot: repoDir,
    source: {
      sourceId: "src-gh",
      externalId: "acme/demo#42",
      url: "https://github.com/acme/demo/issues/42",
    },
    ...over,
  });
  registry.upsertTask(task);
  return task;
}

function makeApp() {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const app = buildApp({
    registry,
    reviews: {} as unknown as ReviewManager,
    tasks,
    queues: {} as unknown as QueueManager,
  });
  return { registry, tasks, app };
}

beforeEach(() => {
  openDb().exec(
    "DELETE FROM tasks; DELETE FROM task_source_seen; DELETE FROM task_source_delete_closes; DELETE FROM task_source_writeback;",
  );
  rmSync(ghLogPath, { force: true });
  rmSync(acliLogPath, { force: true });
  setGhScript({});
  setAcliState({});
  process.env.MISSION_GH_BIN = fakeGhPath;
  process.env.MISSION_ACLI_BIN = fakeAcliPath;
  process.env.MISSION_JIRA_BIN = join(binDir, "absent-jira");
  process.env.TEST_GH_LOG = ghLogPath;
  process.env.TEST_GH_SCRIPT = ghScriptPath;
  process.env.TEST_ACLI_LOG = acliLogPath;
  process.env.TEST_ACLI_STATE = acliStatePath;
  delete process.env.JIRA_EMAIL;
  delete process.env.JIRA_API_TOKEN;
  delete process.env.JIRA_ALLOWED_HOSTS;
  applyFeatureFlagIntent({ kind: "flag", id: BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, enabled: false });
  configureSources([]);
});

// ---- Feature flag & authorization HTTP contract ----

test("HTTP routes return 404 when preview flag is off, 403 for non-operator, and work when enabled", async () => {
  const { registry, app } = makeApp();
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme Issues", repoRoot: repoDir, config: {} },
  ]);
  const task = seedTask(registry);
  const localHeaders = { host: "127.0.0.1:7317", "content-type": "application/json" };

  // Flag OFF: all three new endpoints return 404 with feature id.
  const inspectOff = await app.request(`/api/tasks/${task.id}/source-close`, { headers: localHeaders });
  assert.equal(inspectOff.status, 404);
  assert.equal((await inspectOff.json()).feature, BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID);

  const postOff = await app.request(`/api/tasks/${task.id}/delete-with-source-close`, {
    method: "POST",
    headers: localHeaders,
    body: JSON.stringify({ operationKey: "op-off" }),
  });
  assert.equal(postOff.status, 404);

  const delOff = await app.request(`/api/tasks/${task.id}/source-close`, {
    method: "DELETE",
    headers: localHeaders,
  });
  assert.equal(delOff.status, 404);

  // Enable flag live.
  applyFeatureFlagIntent({ kind: "flag", id: BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, enabled: true });

  // Agent / non-operator caller is refused with 403 on all three endpoints.
  const agentHeaders = {
    ...localHeaders,
    "x-mission-operation-actor": "agent",
  };
  for (const [method, path, body] of [
    ["GET", `/api/tasks/${task.id}/source-close`, undefined],
    ["POST", `/api/tasks/${task.id}/delete-with-source-close`, JSON.stringify({ operationKey: "op-agent" })],
    ["DELETE", `/api/tasks/${task.id}/source-close`, undefined],
  ] as const) {
    const res = await app.request(path, { method, headers: agentHeaders, body });
    assert.equal(res.status, 403, `${method} ${path} must refuse agent caller`);
  }
  assert.ok(getTask(task.id), "refused agent call must not touch task");
  assert.equal(readGhCalls().length, 0, "refused agent call must not spawn gh");

  // Local operator succeeds.
  const inspectOn = await app.request(`/api/tasks/${task.id}/source-close`, { headers: localHeaders });
  assert.equal(inspectOn.status, 200);
  const inspected = (await inspectOn.json()) as TaskSourceCloseInspection;
  assert.equal(inspected.supported, true);
  assert.equal(inspected.providerKind, "github-issues");
  assert.equal(inspected.sourceLabel, "Acme Issues");
  assert.equal(inspected.destinationLabel, "GitHub issue acme/demo#42");
});

test("ordinary local-only DELETE /api/tasks/:id never touches upstream source even when flag is on", async () => {
  const { registry, app } = makeApp();
  applyFeatureFlagIntent({ kind: "flag", id: BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, enabled: true });
  configureSources([
    {
      id: "src-gh",
      kind: "github-issues",
      label: "Acme Issues",
      repoRoot: repoDir,
      writeback: { onPrOpened: true, onCompleted: true, resolve: true },
      config: {},
    },
  ]);
  const task = seedTask(registry);

  const res = await app.request(`/api/tasks/${task.id}`, {
    method: "DELETE",
    headers: { host: "127.0.0.1:7317" },
  });
  assert.equal(res.status, 200);
  assert.equal(getTask(task.id), undefined, "local task deleted");
  assert.equal(readGhCalls().length, 0, "local delete must never call gh");
});

// ---- GitHub Issues: close with reason, without reason, errors, already-closed, unknown, retries ----

test("GitHub close with reason closes first, posts comment without leaking internals, records seen, scrubs reason", async () => {
  const { registry, tasks } = makeApp();
  configureSources([
    {
      id: "src-gh",
      kind: "github-issues",
      label: "Acme Issues",
      repoRoot: repoDir,
      // Explicit auto-writeback OFF must NOT block explicit one-time close.
      writeback: { onPrOpened: false, onCompleted: false, resolve: false },
      config: { repo: "acme/demo" },
    },
  ]);
  const task = seedTask(registry, { id: "task-secret-id-99" });

  const r = await deleteTaskWithSourceClose(
    task.id,
    {
      operationKey: "op-gh-reason",
      githubCloseReason: "not-planned",
      reason: "Duplicate of #40; out of scope for this release.",
    },
    tasks,
    registry,
  );
  assert.equal(r.ok, true);
  assert.equal(r.deleted, true);
  assert.equal(r.idempotentReplay, false);
  assert.equal(r.alreadyClosed, false);
  assert.equal(r.commentPosted, true);
  assert.equal(getTask(task.id), undefined, "local task deleted");
  assert.equal(countTaskSourceSeen("src-gh"), 1, "deduplication seen row preserved");

  // Verify order: close BEFORE comment.
  const calls = readGhCalls();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]!.argv.slice(0, 5), ["issue", "close", "42", "--repo", "github.com/acme/demo"]);
  assert.equal(calls[0]!.argv[calls[0]!.argv.indexOf("--reason") + 1], "not planned");

  assert.deepEqual(calls[1]!.argv.slice(0, 5), ["issue", "comment", "42", "--repo", "github.com/acme/demo"]);
  const commentBody = calls[1]!.argv[calls[1]!.argv.indexOf("--body") + 1]!;
  assert.match(commentBody, /Duplicate of #40; out of scope for this release\./);
  assert.equal(commentBody.includes("task-secret-id-99"), false, "never leak internal task id");
  assert.equal(commentBody.includes(repoDir), false, "never leak local filesystem path");

  // Privacy: completed receipt has scrubbed reason_text.
  const receipt = getCompletedTaskSourceDeleteClose(task.id, "op-gh-reason");
  assert.ok(receipt);
  assert.equal(receipt.reasonText, null, "reason text scrubbed after completion");
  assert.equal(receipt.closeState, "done");
  assert.equal(receipt.commentState, "done");

  // Subsequent sweep/ingest with the same externalId must NOT re-import.
  const inst = TaskSourcesConfigSchema.parse({
    sources: [{ id: "src-gh", kind: "github-issues", repoRoot: repoDir, config: {} }],
  }).sources[0]!;
  const ingested = await ingestSweep(
    inst,
    {
      items: [
        {
          ref: {
            sourceId: "src-gh",
            externalId: "acme/demo#42",
            url: "https://github.com/acme/demo/issues/42",
          },
          repoRoot: repoDir,
          title: "Fix parser crash",
          intent: "re-swept",
          priority: null,
          labels: [],
        },
      ],
      error: null,
    },
    tasks,
    { resolveRepoRoot: async (p) => ({ ok: true as const, repoRoot: p }) },
  );
  assert.equal(ingested.filed, 0, "deleted-and-closed item must not be re-imported");
  assert.equal(ingested.alreadySeen, 1);
});

test("GitHub close without reason runs only gh issue close and never posts a comment", async () => {
  const { registry, tasks } = makeApp();
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme Issues", repoRoot: repoDir, config: {} },
  ]);
  const task = seedTask(registry);

  const r = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-gh-no-reason", githubCloseReason: "completed" },
    tasks,
    registry,
  );
  assert.equal(r.ok, true);
  assert.equal(r.alreadyClosed, false);
  assert.equal(r.commentPosted, false);
  const calls = readGhCalls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.argv[1], "close");
  assert.equal(calls[0]!.argv[calls[0]!.argv.indexOf("--reason") + 1], "completed");
});

test("GitHub 403 permission failure stops before commenting, preserves local task, holds autopilot, scrubs tokens", async () => {
  const { registry, tasks } = makeApp();
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme Issues", repoRoot: repoDir, config: {} },
  ]);
  const task = seedTask(registry);
  setGhScript({ close: "forbidden" });

  const r = await deleteTaskWithSourceClose(
    task.id,
    {
      operationKey: "op-gh-403",
      reason: "Private operator reason should not appear on task.sourceClose",
    },
    tasks,
    registry,
  );
  assert.equal(r.ok, false);
  assert.equal(r.kind, "upstream");
  assert.equal(r.error.includes("ghp_secretToken1234567890"), false, "token must be scrubbed");

  // Only close was attempted; zero comment calls.
  assert.equal(readGhCalls().length, 1);
  assert.equal(readGhCalls()[0]!.argv[1], "close");

  // Local task is preserved with recoverable summary, never leaking the operator's free-text reason.
  const kept = getTask(task.id);
  assert.ok(kept, "local task must not be lost when close fails");
  assert.ok(kept.sourceClose);
  assert.equal(kept.sourceClose.status, "failed");
  assert.equal(kept.sourceClose.closeState, "failed");
  assert.equal(JSON.stringify(kept.sourceClose).includes("Private operator reason"), false);

  // Autopilot must not launch a task awaiting delete-close recovery.
  assert.deepEqual(readyBacklog([kept], null), []);

  // Dismissing recovery requires the reviewed checkpoint revision, then restores normal backlog eligibility.
  const staleDismiss = dismissTaskSourceCloseRecovery(task.id, registry, "stale-rev");
  assert.equal(staleDismiss.ok, false);
  const dismissed = dismissTaskSourceCloseRecovery(task.id, registry, r.recovery!.checkpointRevision);
  assert.equal(dismissed.ok, true);
  assert.equal(dismissed.dismissed, true);
  const restored = getTask(task.id)!;
  assert.equal(restored.sourceClose ?? null, null);
  assert.equal(readyBacklog([restored], null).length, 1);
});

test("GitHub SAML SSO refusal surfaces actionable guidance and preserves local task", async () => {
  const { registry, tasks } = makeApp();
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme Issues", repoRoot: repoDir, config: {} },
  ]);
  const task = seedTask(registry);
  setGhScript({ close: "sso" });

  const r = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-gh-sso" },
    tasks,
    registry,
  );
  assert.equal(r.ok, false);
  assert.match(r.error, /SAML SSO|gh auth refresh/i);
  assert.ok(getTask(task.id));
});

test("GitHub already-closed issue (exit 0 and exit 1) preserves closure, records supplied reason once, skips comment when blank, and recovers cleanly on comment failure or unknown outcome", async () => {
  const { registry, tasks, app } = makeApp();
  applyFeatureFlagIntent({ kind: "flag", id: BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, enabled: true });
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme Issues", repoRoot: repoDir, config: {} },
  ]);

  // 1. Both exit 0 and exit 1 already-closed answers record a supplied reason once.
  for (const [idx, mode] of (["already-closed-exit0", "already-closed-exit1"] as const).entries()) {
    const task = seedTask(registry, {
      id: `task-already-reason-${idx}`,
      source: {
        sourceId: "src-gh",
        externalId: `acme/demo#${50 + idx}`,
        url: `https://github.com/acme/demo/issues/${50 + idx}`,
      },
    });
    setGhScript({ close: mode, comment: "ok" });
    const before = readGhCalls().length;
    const r = await deleteTaskWithSourceClose(
      task.id,
      {
        operationKey: `op-already-reason-${idx}`,
        reason: `Documenting closure context #${idx}`,
      },
      tasks,
      registry,
    );
    assert.equal(r.ok, true);
    assert.equal(r.alreadyClosed, true);
    assert.equal(r.commentPosted, true);
    assert.equal(getTask(task.id), undefined);
    const added = readGhCalls().slice(before);
    assert.equal(added.length, 2, "close probe plus one comment posting the supplied reason");
    assert.equal(added[0]!.argv[1], "close");
    assert.equal(added[1]!.argv[1], "comment");
    assert.match(added[1]!.argv[added[1]!.argv.indexOf("--body") + 1]!, new RegExp(`Documenting closure context #${idx}`));
  }

  // 2. Without a supplied reason, already-closed posts zero comments.
  const blankTask = seedTask(registry, {
    id: "task-already-blank",
    source: {
      sourceId: "src-gh",
      externalId: "acme/demo#52",
      url: "https://github.com/acme/demo/issues/52",
    },
  });
  setGhScript({ close: "already-closed-exit1" });
  const beforeBlank = readGhCalls().length;
  const blankRes = await deleteTaskWithSourceClose(
    blankTask.id,
    { operationKey: "op-already-blank" },
    tasks,
    registry,
  );
  assert.equal(blankRes.ok, true);
  assert.equal(blankRes.alreadyClosed, true);
  assert.equal(blankRes.commentPosted, false);
  assert.equal(readGhCalls().length - beforeBlank, 1, "no comment when reason is omitted");

  // 3. Comment fails on an already-closed issue: local task preserved; retry posts comment only without re-closing.
  const retryTask = seedTask(registry, {
    id: "task-already-comment-fail",
    source: {
      sourceId: "src-gh",
      externalId: "acme/demo#53",
      url: "https://github.com/acme/demo/issues/53",
    },
  });
  setGhScript({ close: "already-closed-exit1", comment: "fail", error: "comment temporarily blocked" });
  const failFirst = await deleteTaskWithSourceClose(
    retryTask.id,
    { operationKey: "op-already-fail", reason: "Record why backlog item was dropped" },
    tasks,
    registry,
  );
  assert.equal(failFirst.ok, false);
  assert.equal(failFirst.recovery?.closeState, "already-closed");
  assert.equal(failFirst.recovery?.commentState, "failed");
  assert.ok(getTask(retryTask.id), "local task must be kept when comment fails on already-closed issue");

  setGhScript({ close: "already-closed-exit1", comment: "ok" });
  const beforeRetry = readGhCalls().length;
  const retryOk = await deleteTaskWithSourceClose(
    retryTask.id,
    { operationKey: "op-already-fail", reason: "Record why backlog item was dropped" },
    tasks,
    registry,
  );
  assert.equal(retryOk.ok, true);
  assert.equal(retryOk.alreadyClosed, true);
  assert.equal(retryOk.commentPosted, true);
  assert.equal(getTask(retryTask.id), undefined);
  const retryAdded = readGhCalls().slice(beforeRetry);
  assert.equal(retryAdded.length, 1, "retry must skip close and only post comment");
  assert.equal(retryAdded[0]!.argv[1], "comment");

  // 4. Unknown comment outcome on already-closed issue -> HTTP 504 with recoverable state, skip-comment settles without duplicates.
  const unkTask = seedTask(registry, {
    id: "task-already-comment-unk",
    source: {
      sourceId: "src-gh",
      externalId: "acme/demo#54",
      url: "https://github.com/acme/demo/issues/54",
    },
  });
  setGhScript({ close: "already-closed-exit0", comment: "signal" });
  const headers = { host: "127.0.0.1:7317", "content-type": "application/json" };
  const unkHttp = await app.request(`/api/tasks/${unkTask.id}/delete-with-source-close`, {
    method: "POST",
    headers,
    body: JSON.stringify({ operationKey: "op-already-unk", reason: "May have commented" }),
  });
  assert.equal(unkHttp.status, 504);
  const unkBody = await unkHttp.json();
  assert.equal(unkBody.outcomeUnknown, true);
  assert.equal(unkBody.recovery.closeState, "already-closed");
  assert.equal(unkBody.recovery.commentState, "unknown");
  assert.ok(getTask(unkTask.id));

  const beforeSkip = readGhCalls().length;
  const skipHttp = await app.request(`/api/tasks/${unkTask.id}/delete-with-source-close`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      operationKey: "op-already-unk",
      recoveryAction: "skip-comment",
      recoveryRevision: unkBody.recovery.checkpointRevision,
    }),
  });
  assert.equal(skipHttp.status, 200);
  const skipBody = await skipHttp.json();
  assert.equal(skipBody.ok, true);
  assert.equal(skipBody.alreadyClosed, true);
  assert.equal(skipBody.commentPosted, true, "skip-comment records the verified comment as delivered");
  assert.equal(readGhCalls().length, beforeSkip, "skip-comment makes zero extra provider calls");
  assert.equal(getTask(unkTask.id), undefined);
});

test("GitHub close succeeds then comment fails: retry posts comment only without re-closing", async () => {
  const { registry, tasks } = makeApp();
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme Issues", repoRoot: repoDir, config: {} },
  ]);
  const task = seedTask(registry);
  setGhScript({ close: "ok", comment: "fail", error: "temporary comment outage" });

  const first = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-gh-retry", reason: "Closing because superseded" },
    tasks,
    registry,
  );
  assert.equal(first.ok, false);
  assert.equal(first.recovery?.closeState, "done");
  assert.equal(first.recovery?.commentState, "failed");
  assert.ok(getTask(task.id), "local task kept for recovery");
  assert.equal(readGhCalls().length, 2);

  // Repair comment and retry with same operationKey.
  setGhScript({ close: "ok", comment: "ok" });
  const second = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-gh-retry", reason: "Closing because superseded" },
    tasks,
    registry,
  );
  assert.equal(second.ok, true);
  assert.equal(second.deleted, true);
  assert.equal(second.commentPosted, true);
  assert.equal(getTask(task.id), undefined);

  // Total calls across both attempts: 1 close + 2 comments (NO second close!).
  const calls = readGhCalls();
  assert.equal(calls.filter((c) => c.argv[1] === "close").length, 1);
  assert.equal(calls.filter((c) => c.argv[1] === "comment").length, 2);
});

test("GitHub unknown outcome on close -> HTTP 504 -> deliberate skip-close recovery completes cleanly", async () => {
  const { registry, app } = makeApp();
  applyFeatureFlagIntent({ kind: "flag", id: BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, enabled: true });
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme Issues", repoRoot: repoDir, config: {} },
  ]);
  const task = seedTask(registry);
  setGhScript({ close: "signal" });

  const headers = { host: "127.0.0.1:7317", "content-type": "application/json" };
  const firstRes = await app.request(`/api/tasks/${task.id}/delete-with-source-close`, {
    method: "POST",
    headers,
    body: JSON.stringify({ operationKey: "op-gh-unknown", reason: "Verified upstream" }),
  });
  assert.equal(firstRes.status, 504);
  const firstBody = await firstRes.json();
  assert.equal(firstBody.outcomeUnknown, true);
  assert.equal(firstBody.recovery.status, "unknown");
  assert.equal(firstBody.recovery.closeState, "unknown");
  assert.ok(getTask(task.id), "local task preserved on unknown outcome");

  // Operator confirms upstream is already closed and chooses skip-close so comment posts & task deletes.
  setGhScript({ close: "ok", comment: "ok" });
  const recoverRes = await app.request(`/api/tasks/${task.id}/delete-with-source-close`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      operationKey: "op-gh-unknown",
      reason: "Verified upstream",
      recoveryAction: "skip-close",
      recoveryRevision: firstBody.recovery.checkpointRevision,
    }),
  });
  assert.equal(recoverRes.status, 200);
  const recoverBody = await recoverRes.json();
  assert.equal(recoverBody.ok, true);
  assert.equal(recoverBody.deleted, true);
  assert.equal(recoverBody.commentPosted, true);
  assert.equal(getTask(task.id), undefined);
  assert.equal(readGhCalls().filter((c) => c.argv[1] === "close").length, 1);
  assert.equal(readGhCalls().filter((c) => c.argv[1] === "comment").length, 1);
});

// ---- Jira REST: live transitions, no universal assumption, comment-first retry safety, egress guard ----

test("Jira REST inspects live transitions without assuming Done, comments ADF, transitions by chosen id, never duplicates on retry", async () => {
  const { registry, tasks } = makeApp();
  process.env.JIRA_EMAIL = "ops@acme.invalid";
  process.env.JIRA_API_TOKEN = "jira-secret-token";
  configureSources([
    {
      id: "src-jira",
      kind: "jira",
      label: "Acme Jira",
      repoRoot: repoDir,
      config: { queryVia: "local", site: "acme.atlassian.net", jql: "project = MC" },
    },
  ]);
  const task = seedTask(registry, {
    id: "task-jira-1",
    source: {
      sourceId: "src-jira",
      externalId: "MC-431",
      url: "https://acme.atlassian.net/browse/MC-431",
    },
  });

  // 1. Inspect live transitions (non-standard project statuses: "Won't Do", "Ready for QA").
  const liveIssueReply: ScriptedReply = {
    status: 200,
    body: {
      fields: { status: { name: "In Progress", statusCategory: { key: "indeterminate" } } },
      transitions: [
        { id: "11", name: "Ready for QA", to: { name: "QA", statusCategory: { key: "indeterminate" } } },
        { id: "41", name: "Won't Do", to: { name: "Cancelled", statusCategory: { key: "done" } } },
      ],
    },
  };
  const { result: inspected } = await withScriptedJiraRest([liveIssueReply], () =>
    inspectTaskSourceClose(task),
  );
  assert.equal(inspected.supported, true);
  assert.equal(inspected.jira?.currentStatus, "In Progress");
  assert.equal(inspected.jira?.transitions?.length, 2);
  assert.equal(inspected.jira?.transitions?.[1]?.id, "41");
  assert.equal(inspected.jira?.transitions?.[1]?.doneCategory, true);

  // 2. Invalid transition refuses at preflight BEFORE posting any comment.
  const { result: badTrans, sent: badSent } = await withScriptedJiraRest([liveIssueReply], () =>
    deleteTaskWithSourceClose(
      task.id,
      {
        operationKey: "op-jira-bad",
        jiraTargetStatus: "Done",
        reason: "Should never be posted on bad transition",
      },
      tasks,
      registry,
    ),
  );
  assert.equal(badTrans.ok, false);
  assert.match(badTrans.error, /Won't Do|Cancelled|Ready for QA/);
  assert.equal(badSent.length, 1, "preflight GET only - zero comment POSTs");
  assert.equal(badSent[0]!.method, "GET");

  // 3. Comment succeeds, transition fails -> retry skips comment (ZERO duplicate comments!).
  const { result: partial, sent: partialSent } = await withScriptedJiraRest(
    [
      liveIssueReply,
      { status: 201, body: { id: "c-1" } },
      liveIssueReply,
      { status: 400, body: { errorMessages: ["Transition blocked by validator"] } },
    ],
    () =>
      deleteTaskWithSourceClose(
        task.id,
        {
          operationKey: "op-jira-retry",
          jiraTransitionId: "41",
          jiraTargetStatus: "Cancelled",
          reason: "Line one\nLine two",
        },
        tasks,
        registry,
      ),
  );
  assert.equal(partial.ok, false);
  assert.equal(partial.recovery?.commentState, "done");
  assert.equal(partial.recovery?.closeState, "failed");
  assert.ok(getTask(task.id), "local task kept when Jira transition fails");
  assert.equal(partialSent.filter((s) => s.url.endsWith("/comment")).length, 1);

  // Verify ADF payload carries both paragraphs.
  const adfBody = partialSent.find((s) => s.url.endsWith("/comment"))!.body as {
    body: { type: string; content: Array<{ content: Array<{ text: string }> }> };
  };
  assert.equal(adfBody.body.type, "doc");
  const adfText = adfBody.body.content.map((p) => p.content.map((c) => c.text).join("")).join("\n");
  assert.match(adfText, /Line one/);
  assert.match(adfText, /Line two/);

  // Retry: preflight GET + close GET + transition POST ONLY - ZERO extra comment POSTs!
  const { result: finished, sent: retrySent } = await withScriptedJiraRest(
    [liveIssueReply, liveIssueReply, { status: 204 }],
    () =>
      deleteTaskWithSourceClose(
        task.id,
        {
          operationKey: "op-jira-retry",
          jiraTransitionId: "41",
          jiraTargetStatus: "Cancelled",
          reason: "Line one\nLine two",
        },
        tasks,
        registry,
      ),
  );
  assert.equal(finished.ok, true);
  assert.equal(finished.deleted, true);
  assert.equal(finished.commentPosted, true);
  assert.equal(retrySent.filter((s) => s.url.endsWith("/comment")).length, 0, "no duplicate comment on retry");
  assert.equal(retrySent.filter((s) => s.url.endsWith("/transitions")).length, 1);
  assert.deepEqual(retrySent.find((s) => s.url.endsWith("/transitions"))!.body, { transition: { id: "41" } });
  assert.equal(getTask(task.id), undefined);
});

test("Jira REST without reason posts zero comments, handles already-closed and unknown comment outcome", async () => {
  const { registry, tasks } = makeApp();
  process.env.JIRA_EMAIL = "ops@acme.invalid";
  process.env.JIRA_API_TOKEN = "jira-secret-token";
  configureSources([
    {
      id: "src-jira",
      kind: "jira",
      label: "Acme Jira",
      repoRoot: repoDir,
      config: { queryVia: "local", site: "acme.atlassian.net", jql: "project = MC" },
    },
  ]);

  // Already-closed Jira issue: without a reason posts zero comments and skips transition.
  const tAlreadyBlank = seedTask(registry, {
    id: "task-jira-closed-blank",
    source: { sourceId: "src-jira", externalId: "MC-99", url: "https://acme.atlassian.net/browse/MC-99" },
  });
  const doneReply: ScriptedReply = {
    status: 200,
    body: {
      fields: { status: { name: "Done", statusCategory: { key: "done" } } },
      transitions: [],
    },
  };
  const { result: alreadyBlankRes, sent: alreadyBlankSent } = await withScriptedJiraRest([doneReply], () =>
    deleteTaskWithSourceClose(
      tAlreadyBlank.id,
      {
        operationKey: "op-jira-already-blank",
        jiraTargetStatus: "Done",
      },
      tasks,
      registry,
    ),
  );
  assert.equal(alreadyBlankRes.ok, true);
  assert.equal(alreadyBlankRes.alreadyClosed, true);
  assert.equal(alreadyBlankRes.commentPosted, false);
  assert.equal(alreadyBlankSent.length, 1, "only preflight GET when no reason is supplied");

  // Already-closed Jira issue WITH a supplied reason preserves status, posts ADF comment once,
  // and recovers cleanly if commenting fails before succeeding on retry.
  const tAlreadyReason = seedTask(registry, {
    id: "task-jira-closed-reason",
    source: { sourceId: "src-jira", externalId: "MC-98", url: "https://acme.atlassian.net/browse/MC-98" },
  });
  const { result: alreadyCommentFail, sent: failSent } = await withScriptedJiraRest(
    [doneReply, { status: 403, body: { errorMessages: ["Comments temporarily restricted"] } }],
    () =>
      deleteTaskWithSourceClose(
        tAlreadyReason.id,
        {
          operationKey: "op-jira-already-reason",
          jiraTargetStatus: "Done",
          confirmAlreadyClosed: true,
          reason: "Closed manually during sprint review",
        },
        tasks,
        registry,
      ),
  );
  assert.equal(alreadyCommentFail.ok, false);
  assert.equal(alreadyCommentFail.recovery?.closeState, "already-closed");
  assert.equal(alreadyCommentFail.recovery?.commentState, "failed");
  assert.ok(getTask(tAlreadyReason.id), "local task kept when comment fails on already-closed Jira issue");
  assert.equal(failSent.filter((s) => s.url.endsWith("/transitions")).length, 0);

  const { result: alreadyCommentOk, sent: okSent } = await withScriptedJiraRest(
    [
      {
        status: 200,
        body: {
          fields: { status: { name: "Done", statusCategory: { key: "done" } } },
          transitions: [],
        },
      },
      { status: 201, body: { id: "c-98" } },
    ],
    () =>
      deleteTaskWithSourceClose(
        tAlreadyReason.id,
        {
          operationKey: "op-jira-already-reason",
          jiraTargetStatus: "Done",
          confirmAlreadyClosed: true,
          reason: "Closed manually during sprint review",
        },
        tasks,
        registry,
      ),
  );
  assert.equal(alreadyCommentOk.ok, true);
  assert.equal(alreadyCommentOk.alreadyClosed, true);
  assert.equal(alreadyCommentOk.commentPosted, true);
  assert.equal(okSent.filter((s) => s.method === "GET").length, 1, "retry re-verifies already-closed status read-only");
  assert.equal(okSent.filter((s) => s.url.endsWith("/comment")).length, 1, "retry posts the comment once");
  assert.equal(okSent.filter((s) => s.url.endsWith("/transitions")).length, 0, "retry sends zero transitions");
  assert.equal(getTask(tAlreadyReason.id), undefined);

  // Unknown comment outcome (thrown socket error) -> recovery skip-comment completes transition only.
  const tUnknown = seedTask(registry, {
    id: "task-jira-unknown",
    source: { sourceId: "src-jira", externalId: "MC-100", url: "https://acme.atlassian.net/browse/MC-100" },
  });
  const openReply: ScriptedReply = {
    status: 200,
    body: {
      fields: { status: { name: "Open", statusCategory: { key: "new" } } },
      transitions: [{ id: "31", name: "Close", to: { name: "Closed", statusCategory: { key: "done" } } }],
    },
  };
  const { result: unkRes } = await withScriptedJiraRest(
    [openReply, { status: 0, throwError: "socket hang up" }],
    () =>
      deleteTaskWithSourceClose(
        tUnknown.id,
        {
          operationKey: "op-jira-unk",
          jiraTransitionId: "31",
          jiraTargetStatus: "Closed",
          reason: "Dropped by triage",
        },
        tasks,
        registry,
      ),
  );
  assert.equal(unkRes.ok, false);
  assert.equal(unkRes.kind, "unknown-outcome");
  assert.equal(unkRes.recovery?.commentState, "unknown");

  const { result: skippedRes, sent: skippedSent } = await withScriptedJiraRest(
    [openReply, openReply, { status: 204 }],
    () =>
      deleteTaskWithSourceClose(
        tUnknown.id,
        {
          operationKey: "op-jira-unk",
          jiraTransitionId: "31",
          jiraTargetStatus: "Closed",
          recoveryAction: "skip-comment",
          recoveryRevision: unkRes.recovery!.checkpointRevision,
        },
        tasks,
        registry,
      ),
  );
  assert.equal(skippedRes.ok, true);
  assert.equal(skippedRes.commentPosted, true, "skip-comment records the verified comment as delivered");
  assert.equal(skippedRes.deleted, true);
  assert.equal(skippedSent.filter((s) => s.url.endsWith("/comment")).length, 0);
  assert.equal(skippedSent.filter((s) => s.url.endsWith("/transitions")).length, 1);
});

test("Jira REST egress guard blocks non-Cloud host unless allowlisted; local CLI-only explains credentials needed", async () => {
  const { registry } = makeApp();
  process.env.JIRA_EMAIL = "ops@acme.invalid";
  process.env.JIRA_API_TOKEN = "jira-secret-token";
  configureSources([
    {
      id: "src-jira-host",
      kind: "jira",
      label: "Custom Jira",
      repoRoot: repoDir,
      config: { queryVia: "local", site: "evil.example.net", jql: "project = MC" },
    },
    {
      id: "src-jira-cli",
      kind: "jira",
      label: "CLI Jira",
      repoRoot: repoDir,
      config: { queryVia: "local", site: "acme.atlassian.net", jql: "project = MC" },
    },
  ]);

  const tHost = seedTask(registry, {
    id: "task-egress",
    source: { sourceId: "src-jira-host", externalId: "MC-1", url: "https://evil.example.net/browse/MC-1" },
  });
  const { result: egressRes, sent: egressSent } = await withScriptedJiraRest([], () =>
    inspectTaskSourceClose(tHost),
  );
  assert.equal(egressRes.supported, false);
  assert.match(egressRes.unsupportedReason!, /JIRA_ALLOWED_HOSTS/);
  assert.equal(egressSent.length, 0, "egress guard refused before any fetch");

  // Remove REST credentials -> local mode explains REST credentials are required.
  delete process.env.JIRA_EMAIL;
  delete process.env.JIRA_API_TOKEN;
  const tCli = seedTask(registry, {
    id: "task-cli",
    source: { sourceId: "src-jira-cli", externalId: "MC-2", url: "https://acme.atlassian.net/browse/MC-2" },
  });
  const cliRes = await inspectTaskSourceClose(tCli);
  assert.equal(cliRes.supported, false);
  assert.equal(cliRes.reasonCode, "credentials_unavailable");
});

// ---- Jira acli and UpstartClaw ----

test("Jira acli supports unlisted transitions without guessing Done, confirms transition, and scrubs diagnostics", async () => {
  const { registry, tasks } = makeApp();
  configureSources([
    {
      id: "src-acli",
      kind: "jira",
      label: "Atlassian CLI Jira",
      repoRoot: repoDir,
      config: { queryVia: "acli", site: "acme.atlassian.net", jql: "project = MC" },
    },
  ]);
  const task = seedTask(registry, {
    id: "task-acli-1",
    source: {
      sourceId: "src-acli",
      externalId: "MC-77",
      url: "https://acme.atlassian.net/browse/MC-77",
    },
  });

  // 1. Unlisted transitions (transitions: null) -> must not fabricate "Done".
  setAcliState({ site: "acme.atlassian.net", status: "In Progress", transitions: null });
  const inspected = await inspectTaskSourceClose(task);
  assert.equal(inspected.supported, true);
  assert.equal(inspected.jira?.transitions, null);
  assert.equal(inspected.jira?.currentStatus, "In Progress");

  // Attempting to close without providing target status fails at preflight before any write.
  const noTarget = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-acli-notarget", reason: "Missing target" },
    tasks,
    registry,
  );
  assert.equal(noTarget.ok, false);
  assert.equal(readAcliCalls().filter((c) => c.argv[2] === "comment" || c.argv[2] === "transition").length, 0);

  // 2. Providing explicit target status comments, transitions, and confirms via workitem view.
  const closed = await deleteTaskWithSourceClose(
    task.id,
    {
      operationKey: "op-acli-ok",
      jiraTargetStatus: "Won't Do",
      reason: "Superseded by another ticket",
    },
    tasks,
    registry,
  );
  assert.equal(closed.ok, true);
  assert.equal(closed.deleted, true);
  assert.equal(closed.commentPosted, true);
  assert.equal(getTask(task.id), undefined);

  const acliCalls = readAcliCalls();
  assert.ok(acliCalls.some((c) => c.argv.slice(0, 3).join(" ") === "jira workitem comment"));
  const transCall = acliCalls.find((c) => c.argv.slice(0, 3).join(" ") === "jira workitem transition");
  assert.ok(transCall);
  assert.equal(transCall.argv[transCall.argv.indexOf("--status") + 1], "Won't Do");

  // 3. Diagnostic scrubber redacts credentials & email addresses.
  const scrubbed = sanitizeProviderDiagnostic(
    "HTTP 403 Authorization: Bearer ghp_1234567890abcdef for user alice@example.com",
  );
  assert.equal(scrubbed.includes("ghp_1234567890abcdef"), false);
  assert.equal(scrubbed.includes("alice@example.com"), false);
  assert.match(scrubbed, /\[redacted\]/);
});

test("Jira UpstartClaw is clearly reported as read-only and refuses upstream writes", async () => {
  const { registry, tasks } = makeApp();
  configureSources([
    {
      id: "src-uc",
      kind: "jira",
      label: "UpstartClaw Jira",
      repoRoot: repoDir,
      config: { queryVia: "upstartclaw", site: "acme.atlassian.net", jql: "project = MC" },
    },
  ]);
  const task = seedTask(registry, {
    id: "task-uc-1",
    source: { sourceId: "src-uc", externalId: "MC-88", url: "https://acme.atlassian.net/browse/MC-88" },
  });

  const inspected = await inspectTaskSourceClose(task);
  assert.equal(inspected.supported, false);
  assert.equal(inspected.reasonCode, "read_only_method");
  assert.match(inspected.unsupportedReason!, /read-only/i);

  const tried = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-uc" },
    tasks,
    registry,
  );
  assert.equal(tried.ok, false);
  assert.equal(tried.kind, "unsupported");
  assert.ok(getTask(task.id), "local task stays intact");
});

// ---- Missing source, unsupported provider, idempotent replay across DB restart, concurrency ----

test("missing source and unsupported provider explain clearly and preserve local task", async () => {
  const { registry, tasks } = makeApp();
  const tMissing = seedTask(registry, {
    id: "task-missing-src",
    source: { sourceId: "removed-source", externalId: "acme/demo#9", url: null },
  });
  const missingInsp = await inspectTaskSourceClose(tMissing);
  assert.equal(missingInsp.supported, false);
  assert.equal(missingInsp.reasonCode, "source_missing");

  const missingTry = await deleteTaskWithSourceClose(
    tMissing.id,
    { operationKey: "op-miss" },
    tasks,
    registry,
  );
  assert.equal(missingTry.ok, false);
  assert.equal(missingTry.kind, "unsupported");
  assert.ok(getTask(tMissing.id));

  // Emptied provider slot simulates an unsupported future provider kind.
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme", repoRoot: repoDir, config: {} },
  ]);
  const tUnsup = seedTask(registry, { id: "task-unsup" });
  const entry = TASK_SOURCES["github-issues"];
  const saved = {
    inspectDeleteClose: entry.inspectDeleteClose,
    commentDeleteClose: entry.commentDeleteClose,
    closeDeleteItem: entry.closeDeleteItem,
  };
  entry.inspectDeleteClose = null;
  entry.commentDeleteClose = null;
  entry.closeDeleteItem = null;
  try {
    const unsupInsp = await inspectTaskSourceClose(tUnsup);
    assert.equal(unsupInsp.supported, false);
    assert.equal(unsupInsp.reasonCode, "unsupported_provider");

    const unsupTry = await deleteTaskWithSourceClose(
      tUnsup.id,
      { operationKey: "op-unsup" },
      tasks,
      registry,
    );
    assert.equal(unsupTry.ok, false);
    assert.equal(unsupTry.kind, "unsupported");
    assert.ok(getTask(tUnsup.id));
  } finally {
    Object.assign(entry, saved);
  }
});

test("repeat request with same operationKey replays idempotently across DB reopen with zero provider calls", async () => {
  const { registry, tasks } = makeApp();
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme", repoRoot: repoDir, config: {} },
  ]);
  const task = seedTask(registry, { id: "task-idem" });

  const first = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-idem-1", reason: "Duplicate" },
    tasks,
    registry,
  );
  assert.equal(first.ok, true);
  assert.equal(first.idempotentReplay, false);
  assert.equal(readGhCalls().length, 2);

  // Close and reopen SQLite to prove durable completed receipt survives daemon restart.
  closeDb();
  openDb();

  const second = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-idem-1", reason: "Duplicate" },
    tasks,
    registry,
  );
  assert.equal(second.ok, true);
  assert.equal(second.deleted, true);
  assert.equal(second.idempotentReplay, true);
  assert.equal(readGhCalls().length, 2, "idempotent replay must make zero provider calls");
});

test("concurrent in-flight request for the same task is refused with conflict instead of double-writing", async () => {
  const { registry, tasks } = makeApp();
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme", repoRoot: repoDir, config: {} },
  ]);
  const task = seedTask(registry, { id: "task-race" });
  setGhScript({ close: "slow" });

  const firstPromise = deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-race-1" },
    tasks,
    registry,
  );
  const secondPromise = deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-race-2" },
    tasks,
    registry,
  );
  const [first, second] = await Promise.all([firstPromise, secondPromise]);

  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.kind, "conflict");
  assert.equal(readGhCalls().length, 1, "only one gh close subprocess ran");
});

test("local removal failure after upstream close preserves durable recovery and retries local delete only", async () => {
  const { registry, tasks } = makeApp();
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme", repoRoot: repoDir, config: {} },
  ]);
  const task = seedTask(registry, { id: "task-local-fail" });

  const realRemove = tasks.remove.bind(tasks);
  let failOnce = true;
  tasks.remove = (async (id: string, opts?: Parameters<typeof realRemove>[1]) => {
    if (failOnce) {
      failOnce = false;
      return { ok: false as const, error: "simulated local remove failure" };
    }
    return await realRemove(id, opts);
  }) as typeof tasks.remove;

  const first = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-local-fail" },
    tasks,
    registry,
  );
  assert.equal(first.ok, false);
  assert.match(first.error, /simulated local remove failure/i);
  assert.equal(first.recovery?.closeState, "done");
  assert.ok(getTask(task.id), "local task still exists");
  assert.ok(getTaskSourceDeleteClose(task.id));
  assert.equal(readGhCalls().length, 1);

  const retry = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-local-fail" },
    tasks,
    registry,
  );
  assert.equal(retry.ok, true);
  assert.equal(retry.deleted, true);
  assert.equal(getTask(task.id), undefined);
  assert.equal(readGhCalls().length, 1, "retry must not call gh again when close already succeeded");
});

// ---- Static UI render coverage for BacklogDeleteModalView ----

function renderModal(props: Parameters<typeof BacklogDeleteModalView>[0]): string {
  return renderToStaticMarkup(withOverlayHost(createElement(BacklogDeleteModalView, props)));
}

const noop = () => {};
const baseTask: Pick<Task, "id" | "title" | "source" | "sourceClose"> = {
  id: "t-ui",
  title: "Fix flaky parser",
  source: {
    sourceId: "src-gh",
    externalId: "acme/demo#42",
    url: "https://github.com/acme/demo/issues/42",
  },
  sourceClose: null,
};

const ghInspection: TaskSourceCloseInspection = {
  supported: true,
  reasonCode: "ok",
  unsupportedReason: null,
  taskId: "t-ui",
  taskTitle: "Fix flaky parser",
  sourceId: "src-gh",
  externalId: "acme/demo#42",
  externalUrl: "https://github.com/acme/demo/issues/42",
  providerKind: "github-issues",
  providerLabel: "GitHub Issues",
  sourceLabel: "Acme Issues",
  destinationLabel: "GitHub issue acme/demo#42",
  autoWritebackResolveEnabled: true,
  github: {
    repo: "acme/demo",
    defaultCloseReason: "not-planned",
  },
  recovery: null,
};

test("BacklogDeleteModalView renders local-only unchecked default even when auto-writeback resolve is on", () => {
  const html = renderModal({
    task: baseTask,
    inspection: ghInspection,
    loadingInspection: false,
    inspectionError: null,
    recovery: null,
    closeUpstream: false,
    githubCloseReason: "not-planned",
    jiraTransitionId: "",
    jiraTargetStatus: "",
    reason: "",
    busy: null,
    actionError: null,
    onCloseUpstreamChange: noop,
    onGithubCloseReasonChange: noop,
    onJiraTransitionIdChange: noop,
    onJiraTargetStatusChange: noop,
    onReasonChange: noop,
    onRecheck: noop,
    onDeleteLocalOnly: noop,
    onSubmitClose: noop,
    onDismissRecovery: noop,
    onClose: noop,
  });
  assert.match(html, /Delete backlog task/);
  assert.match(html, /Acme Issues/);
  assert.match(html, /acme\/demo#42/);
  assert.match(html, /Delete local task/);
  assert.match(html, /stays open upstream/);
  assert.match(html, /Source-wide automatic write-back settings never pre-select this option/);
  assert.equal(/type="checkbox"[^>]*checked/.test(html), false, "source close checkbox must default unchecked");
});

test("BacklogDeleteModalView renders GitHub checked, Jira live transitions, unsupported source, and unknown recovery", () => {
  // 1. GitHub checked with reason
  const ghChecked = renderModal({
    task: baseTask,
    inspection: ghInspection,
    loadingInspection: false,
    inspectionError: null,
    recovery: null,
    closeUpstream: true,
    githubCloseReason: "not-planned",
    jiraTransitionId: "",
    jiraTargetStatus: "",
    reason: "Duplicate of #40",
    busy: null,
    actionError: null,
    onCloseUpstreamChange: noop,
    onGithubCloseReasonChange: noop,
    onJiraTransitionIdChange: noop,
    onJiraTargetStatusChange: noop,
    onReasonChange: noop,
    onRecheck: noop,
    onDeleteLocalOnly: noop,
    onSubmitClose: noop,
    onDismissRecovery: noop,
    onClose: noop,
  });
  assert.match(ghChecked, /Close upstream &amp; delete task/);
  assert.match(ghChecked, /never deletes the upstream issue/);
  assert.match(ghChecked, /posts your reason as a comment/);
  assert.match(ghChecked, /GitHub close state/);

  // 2. Jira with live transitions (no universal transition assumed)
  const jiraHtml = renderModal({
    task: {
      ...baseTask,
      source: { sourceId: "src-jira", externalId: "MC-431", url: "https://acme.atlassian.net/browse/MC-431" },
    },
    inspection: {
      ...ghInspection,
      github: undefined,
      providerKind: "jira",
      providerLabel: "Jira",
      sourceLabel: "Acme Jira",
      externalId: "MC-431",
      destinationLabel: "Jira issue MC-431 (acme.atlassian.net)",
      externalUrl: "https://acme.atlassian.net/browse/MC-431",
      jira: {
        site: "acme.atlassian.net",
        issueKey: "MC-431",
        queryVia: "local",
        currentStatus: "In Progress",
        alreadyClosed: false,
        transitions: [
          { id: "41", name: "Won't Do", to: "Cancelled", doneCategory: true },
          { id: "11", name: "Backlog", to: "Backlog", doneCategory: false },
        ],
        configuredTargetStatus: null,
        defaultTransitionId: null,
      },
    },
    loadingInspection: false,
    inspectionError: null,
    recovery: null,
    closeUpstream: true,
    githubCloseReason: "not-planned",
    jiraTransitionId: "41",
    jiraTargetStatus: "Cancelled",
    reason: "",
    busy: null,
    actionError: null,
    onCloseUpstreamChange: noop,
    onGithubCloseReasonChange: noop,
    onJiraTransitionIdChange: noop,
    onJiraTargetStatusChange: noop,
    onReasonChange: noop,
    onRecheck: noop,
    onDeleteLocalOnly: noop,
    onSubmitClose: noop,
    onDismissRecovery: noop,
    onClose: noop,
  });
  assert.match(jiraHtml, /Won&#x27;t Do/);
  assert.match(jiraHtml, /In Progress/);
  assert.match(jiraHtml, /Leave blank to finish without posting a comment/);

  // 2b. Already-closed Jira issue still allows supplying a reason comment and states consequence accurately.
  const jiraAlreadyClosedHtml = renderModal({
    task: {
      ...baseTask,
      source: { sourceId: "src-jira", externalId: "MC-432", url: "https://acme.atlassian.net/browse/MC-432" },
    },
    inspection: {
      ...ghInspection,
      github: undefined,
      providerKind: "jira",
      providerLabel: "Jira",
      sourceLabel: "Acme Jira",
      externalId: "MC-432",
      destinationLabel: "Jira issue MC-432 (acme.atlassian.net)",
      externalUrl: "https://acme.atlassian.net/browse/MC-432",
      jira: {
        site: "acme.atlassian.net",
        issueKey: "MC-432",
        queryVia: "local",
        currentStatus: "Done",
        alreadyClosed: true,
        transitions: [],
        configuredTargetStatus: null,
        defaultTransitionId: null,
      },
    },
    loadingInspection: false,
    inspectionError: null,
    recovery: null,
    closeUpstream: true,
    githubCloseReason: "not-planned",
    jiraTransitionId: "",
    jiraTargetStatus: "",
    reason: "Confirmed resolved outside backlog",
    busy: null,
    actionError: null,
    onCloseUpstreamChange: noop,
    onGithubCloseReasonChange: noop,
    onJiraTransitionIdChange: noop,
    onJiraTargetStatusChange: noop,
    onReasonChange: noop,
    onRecheck: noop,
    onDeleteLocalOnly: noop,
    onSubmitClose: noop,
    onDismissRecovery: noop,
    onClose: noop,
  });
  assert.match(jiraAlreadyClosedHtml, /keeps its current Jira status, posts your reason as a comment/);
  assert.match(jiraAlreadyClosedHtml, /Confirmed resolved outside backlog/);

  // 3. Unsupported / read-only source hides checkbox and keeps Delete local task
  const unsupportedHtml = renderModal({
    task: baseTask,
    inspection: {
      ...ghInspection,
      github: undefined,
      supported: false,
      reasonCode: "read_only_method",
      unsupportedReason: "UpstartClaw Jira sources are read-only.",
    },
    loadingInspection: false,
    inspectionError: null,
    recovery: null,
    closeUpstream: false,
    githubCloseReason: "not-planned",
    jiraTransitionId: "",
    jiraTargetStatus: "",
    reason: "",
    busy: null,
    actionError: null,
    onCloseUpstreamChange: noop,
    onGithubCloseReasonChange: noop,
    onJiraTransitionIdChange: noop,
    onJiraTargetStatusChange: noop,
    onReasonChange: noop,
    onRecheck: noop,
    onDeleteLocalOnly: noop,
    onSubmitClose: noop,
    onDismissRecovery: noop,
    onClose: noop,
  });
  assert.match(unsupportedHtml, /UpstartClaw Jira sources are read-only/);
  assert.match(unsupportedHtml, /Delete local task/);
  assert.equal(unsupportedHtml.includes('type="checkbox"'), false);

  // 4. Unknown network outcome recovery renders explicit controls without guessing
  const unknownRecovery: TaskSourceCloseRecovery = {
    operationKey: "op-unk",
    status: "unknown",
    destinationLabel: "GitHub issue acme/demo#42",
    externalId: "acme/demo#42",
    externalUrl: "https://github.com/acme/demo/issues/42",
    providerKind: "github-issues",
    closeTarget: "not-planned",
    jiraTransitionId: null,
    reasonText: "Operator note",
    commentState: "pending",
    closeState: "unknown",
    lastError: "gh issue close did not report back",
    lastDetail: null,
    attempts: 1,
    updatedAt: 1_700_000_000_000,
    checkpointRevision: "op-unk:1:1700000000000:unknown:pending",
  };
  const recoveryHtml = renderModal({
    task: baseTask,
    inspection: { ...ghInspection, recovery: unknownRecovery },
    loadingInspection: false,
    inspectionError: null,
    recovery: unknownRecovery,
    closeUpstream: true,
    githubCloseReason: "not-planned",
    jiraTransitionId: "",
    jiraTargetStatus: "",
    reason: "Operator note",
    busy: null,
    actionError: null,
    onCloseUpstreamChange: noop,
    onGithubCloseReasonChange: noop,
    onJiraTransitionIdChange: noop,
    onJiraTargetStatusChange: noop,
    onReasonChange: noop,
    onRecheck: noop,
    onDeleteLocalOnly: noop,
    onSubmitClose: noop,
    onDismissRecovery: noop,
    onClose: noop,
  });
  assert.match(recoveryHtml, /Finish or retry source close/);
  assert.match(recoveryHtml, /Unknown - check upstream first/);
  assert.match(recoveryHtml, /Post reason &amp; delete/);
  assert.match(recoveryHtml, /Retry after checking/);
  assert.match(recoveryHtml, /Delete local task only/);
  assert.match(recoveryHtml, /Keep task/);

  // 4b. Clearing reason hides "Post reason & delete"; confirmed close + unknown comment offers "Finish without re-posting"
  const clearedReasonHtml = renderModal({
    task: baseTask,
    inspection: { ...ghInspection, recovery: unknownRecovery },
    loadingInspection: false,
    inspectionError: null,
    recovery: unknownRecovery,
    closeUpstream: true,
    githubCloseReason: "not-planned",
    jiraTransitionId: "",
    jiraTargetStatus: "",
    reason: "",
    busy: null,
    actionError: null,
    onCloseUpstreamChange: noop,
    onGithubCloseReasonChange: noop,
    onJiraTransitionIdChange: noop,
    onJiraTargetStatusChange: noop,
    onReasonChange: noop,
    onRecheck: noop,
    onDeleteLocalOnly: noop,
    onSubmitClose: noop,
    onDismissRecovery: noop,
    onClose: noop,
  });
  assert.doesNotMatch(clearedReasonHtml, /Post reason &amp; delete/);

  const unknownCommentAfterClose: TaskSourceCloseRecovery = {
    ...unknownRecovery,
    closeState: "already-closed",
    commentState: "unknown",
  };
  const finishNoRepostHtml = renderModal({
    task: baseTask,
    inspection: { ...ghInspection, recovery: unknownCommentAfterClose },
    loadingInspection: false,
    inspectionError: null,
    recovery: unknownCommentAfterClose,
    closeUpstream: true,
    githubCloseReason: "not-planned",
    jiraTransitionId: "",
    jiraTargetStatus: "",
    reason: "Operator note",
    busy: null,
    actionError: null,
    onCloseUpstreamChange: noop,
    onGithubCloseReasonChange: noop,
    onJiraTransitionIdChange: noop,
    onJiraTargetStatusChange: noop,
    onReasonChange: noop,
    onRecheck: noop,
    onDeleteLocalOnly: noop,
    onSubmitClose: noop,
    onDismissRecovery: noop,
    onClose: noop,
  });
  assert.match(finishNoRepostHtml, /Finish without re-posting/);
});

// ---- Review & durability regressions ----

test("diagnostic redaction scrubs bare Basic credentials and authToken fields", () => {
  assert.equal(sanitizeProviderDiagnostic("request failed: Basic dTpw"), "request failed: Basic [redacted]");
  assert.equal(
    sanitizeProviderDiagnostic("proxy header Basic dXNlcjpwYXNz== rejected"),
    "proxy header Basic [redacted] rejected",
  );
  assert.equal(
    sanitizeProviderDiagnostic('{"authToken":"super-secret-value","auth_token":"tok2"}'),
    '{"authToken":[redacted],"auth_token":[redacted]}',
  );
});

test("GitHub delete-close preserves Enterprise host and ignores 'already closed' in issue titles", () => {
  const cfg = GithubIssuesConfigSchema.parse({
    repo: "acme/demo",
    labelsAny: [],
    assignedToMe: false,
    unassignedOnly: false,
    milestone: null,
    priorityFrom: {},
    copyLabels: false,
    limit: 20,
    closeReason: "not-planned",
  });
  const gheRef = {
    sourceId: "src-ghe",
    externalId: "acme/demo#42",
    url: "https://github.acme.example/acme/demo/issues/42",
  };
  assert.deepEqual(ghDeleteCloseArgs(cfg, gheRef, "not-planned"), [
    "issue",
    "close",
    "42",
    "--repo",
    "github.acme.example/acme/demo",
    "--reason",
    "not planned",
  ]);
  assert.deepEqual(ghDeleteCommentArgs(cfg, gheRef, "Closing"), [
    "issue",
    "comment",
    "42",
    "--repo",
    "github.acme.example/acme/demo",
    "--body",
    "Closed from Mission Control.\n\nReason: Closing",
  ]);

  const titleWithPhrase = deleteCloseActionResultFrom(
    {
      code: 0,
      stdout: "✓ Closed issue acme/demo#42 (Fix bug where issue is already closed)\n",
      stderr: "",
      outcomeUnknown: false,
      signal: null,
      overflowed: false,
    },
    "closed as not planned",
    { repo: "acme/demo", source: "item" },
  );
  assert.equal(titleWithPhrase.error, null);
  assert.equal(titleWithPhrase.alreadyClosed, false);

  const realAlreadyClosed = deleteCloseActionResultFrom(
    {
      code: 0,
      stdout: "",
      stderr: "! Issue #42 (Some title) is already closed\n",
      outcomeUnknown: false,
      signal: null,
      overflowed: false,
    },
    "closed as not planned",
    { repo: "acme/demo", source: "item" },
  );
  assert.equal(realAlreadyClosed.error, null);
  assert.equal(realAlreadyClosed.alreadyClosed, true);
});

test("Jira site validation rejects mismatched/missing URLs, explicit transition IDs never fall back to name, and 504 REST writes are unknown", async () => {
  const { registry, tasks } = makeApp();
  process.env.JIRA_EMAIL = "ops@acme.invalid";
  process.env.JIRA_API_TOKEN = "jira-secret-token";
  configureSources([
    {
      id: "src-jira-site",
      kind: "jira",
      label: "Site B Jira",
      repoRoot: repoDir,
      config: { queryVia: "local", site: "site-b.atlassian.net", jql: "project = MC" },
    },
  ]);

  // 1. Mismatched site URL refused before any network fetch
  const mismatchTask = seedTask(registry, {
    id: "task-site-mismatch",
    source: {
      sourceId: "src-jira-site",
      externalId: "MC-431",
      url: "https://site-a.atlassian.net/browse/MC-431",
    },
  });
  const { result: inspectMismatch, sent: mismatchSent } = await withScriptedJiraRest([], () =>
    inspectTaskSourceClose(mismatchTask),
  );
  assert.equal(inspectMismatch.supported, false);
  assert.equal(inspectMismatch.reasonCode, "config_invalid");
  assert.match(inspectMismatch.unsupportedReason!, /site-a\.atlassian\.net/);
  assert.equal(mismatchSent.length, 0);

  const { result: closeMismatch, sent: closeMismatchSent } = await withScriptedJiraRest([], () =>
    deleteTaskWithSourceClose(
      mismatchTask.id,
      { operationKey: "op-mismatch", jiraTargetStatus: "Done" },
      tasks,
      registry,
    ),
  );
  assert.equal(closeMismatch.ok, false);
  assert.equal(closeMismatchSent.length, 0);
  assert.ok(registry.getTask(mismatchTask.id), "local task kept when Jira site mismatches");

  // 2. localOnly inspection for valid Jira task performs zero HTTP fetches
  const validTask = seedTask(registry, {
    id: "task-local-only-probe",
    source: {
      sourceId: "src-jira-site",
      externalId: "MC-432",
      url: "https://site-b.atlassian.net/browse/MC-432",
    },
  });
  const { result: localOnlyInfo, sent: localOnlySent } = await withScriptedJiraRest([], () =>
    inspectTaskSourceClose(validTask, undefined, { localOnly: true }),
  );
  assert.equal(localOnlyInfo.supported, true);
  assert.equal(localOnlyInfo.jira?.deferred, true);
  assert.equal(localOnlySent.length, 0, "localOnly inspection must not contact Jira");

  // 3. Explicit transition ID never falls back to matching another transition by name
  const noFallback = matchDeleteCloseTransition(
    [{ id: "52", name: "Cancelled", to: "In Progress", doneCategory: false }],
    "41",
    "Cancelled",
    { key: "MC-432", status: "In Review" },
  );
  assert.ok("problem" in noFallback, "stale transition ID must be refused instead of name fallback");
  assert.match(noFallback.problem, /transition 41/);

  // 4. Gateway 504 on REST comment is classified as unknown outcome (not definite refusal)
  const gatewayTask = seedTask(registry, {
    id: "task-jira-504",
    source: {
      sourceId: "src-jira-site",
      externalId: "MC-433",
      url: "https://site-b.atlassian.net/browse/MC-433",
    },
  });
  const { result: gwOut } = await withScriptedJiraRest(
    [
      {
        status: 200,
        body: {
          fields: { status: { name: "In Review", statusCategory: { key: "indeterminate" } } },
          transitions: [{ id: "41", name: "Won't Do", to: { name: "Cancelled", statusCategory: { key: "done" } } }],
        },
      },
      { status: 504, body: "Gateway Timeout" },
    ],
    () =>
      deleteTaskWithSourceClose(
        gatewayTask.id,
        { operationKey: "op-gw-504", jiraTransitionId: "41", jiraTargetStatus: "Cancelled", reason: "Check timeout" },
        tasks,
        registry,
      ),
  );
  assert.equal(gwOut.ok, false);
  assert.equal(gwOut.kind, "unknown-outcome");
  assert.equal(gwOut.recovery?.commentState, "unknown");
  assert.equal(gwOut.recovery?.closeState, "pending");
});

test("Jira acli rejects ambiguous listed transitions before posting a reason comment", async () => {
  const { registry, tasks } = makeApp();
  configureSources([
    {
      id: "src-acli-ambig",
      kind: "jira",
      label: "Ambiguous ACLI Jira",
      repoRoot: repoDir,
      config: { queryVia: "acli", site: "acme.atlassian.net", jql: "project = MC" },
    },
  ]);
  const task = seedTask(registry, {
    id: "task-acli-ambig",
    source: { sourceId: "src-acli-ambig", externalId: "MC-505", url: "https://acme.atlassian.net/browse/MC-505" },
  });
  setAcliState({
    site: "acme.atlassian.net",
    status: "In Progress",
    transitions: [
      { id: "31", name: "Won't Do", to: { name: "Cancelled", statusCategory: { key: "done" } } },
      { id: "32", name: "Duplicate", to: { name: "Cancelled", statusCategory: { key: "done" } } },
    ],
  });

  const res = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-acli-ambig", jiraTransitionId: "31", jiraTargetStatus: "Cancelled", reason: "Should not post" },
    tasks,
    registry,
  );
  assert.equal(res.ok, false);
  assert.match(res.error, /multiple transitions to "Cancelled"/);
  const calls = readAcliCalls();
  assert.equal(
    calls.filter((c) => c.argv.includes("comment")).length,
    0,
    "preflight must reject ambiguous acli destination before posting any comment",
  );
});

test("in-flight hold blocks autopilot, delete, bulk-delete, and dismiss; crash recovery restores interrupted checkpoint; skip validation and cleared reason work", async () => {
  const { registry, tasks, app } = makeApp();
  applyFeatureFlagIntent({ kind: "flag", id: BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, enabled: true });
  configureSources([
    {
      id: "src-gh",
      kind: "github-issues",
      label: "Acme Issues",
      repoRoot: repoDir,
      config: { repo: "acme/demo", query: "is:open", labels: [], limit: 20, closeReason: "not-planned" },
    },
  ]);

  const task = seedTask(registry, {
    id: "task-inflight-guard",
    enabled: true,
    source: { sourceId: "src-gh", externalId: "acme/demo#700", url: "https://github.com/acme/demo/issues/700" },
  });

  // 1. Invalid skip-close and skip-comment on a fresh task are rejected before any provider call.
  let called = 0;
  const badSkipClose = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-bad-skip-close", recoveryAction: "skip-close" },
    tasks,
    registry,
    {
      close: async () => {
        called += 1;
        return { error: null, outcomeUnknown: false, detail: "closed", alreadyClosed: false };
      },
    },
  );
  assert.equal(badSkipClose.ok, false);
  assert.equal(badSkipClose.kind, "conflict");
  assert.equal(called, 0);

  const badSkipComment = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-bad-skip-comment", reason: "hello", recoveryAction: "skip-comment" },
    tasks,
    registry,
    {
      close: async () => {
        called += 1;
        return { error: null, outcomeUnknown: false, detail: "closed", alreadyClosed: false };
      },
    },
  );
  assert.equal(badSkipComment.ok, false);
  assert.equal(badSkipComment.kind, "conflict");
  assert.equal(called, 0);

  // 2. While close is in flight: autopilot holds the task, pre-write checkpoint is persisted,
  //    and DELETE, bulk-delete, and dismiss all refuse with HTTP 409.
  let releaseClose: () => void = () => {};
  let signalCloseStarted!: () => void;
  const closeStarted = new Promise<void>((resolve) => {
    signalCloseStarted = resolve;
  });
  const inFlightPromise = deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-inflight", reason: "Original reason" },
    tasks,
    registry,
    {
      close: async () => {
        signalCloseStarted();
        await new Promise<void>((r) => {
          releaseClose = r;
        });
        return { error: null, outcomeUnknown: false, detail: "closed as not planned", alreadyClosed: false };
      },
      comment: async () => ({ error: "HTTP 403 comment refused", outcomeUnknown: false, detail: null }),
    },
  );
  const loopback = { host: "127.0.0.1:7317" };
  let firstAttempt!: Awaited<typeof inFlightPromise>;
  try {
    const startState = await Promise.race([
      closeStarted.then(() => "started" as const),
      inFlightPromise.then((res) => ({ early: res })),
    ]);
    assert.equal(startState, "started", "close attempt must reach injected close callback");

    const heldLive = registry.getTask(task.id)!;
    assert.equal(heldLive.sourceClose?.status, "in_progress");
    assert.equal(
      readyBacklog(registry.listTasks(), null).some((t) => t.id === task.id),
      false,
      "autopilot must not select a task while its source close is in progress",
    );
    const preCheckpoint = getTaskSourceDeleteClose(task.id)!;
    assert.equal(preCheckpoint.status, "in_progress");
    assert.equal(preCheckpoint.closeState, "unknown", "pre-write checkpoint marks in-flight step unknown");

    const delWhileRunning = await app.request(`/api/tasks/${task.id}`, { method: "DELETE", headers: loopback });
    assert.equal(delWhileRunning.status, 409);

    const bulkWhileRunning = await app.request("/api/tasks/bulk-delete", {
      method: "POST",
      headers: { ...loopback, "content-type": "application/json" },
      body: JSON.stringify({ taskIds: [task.id] }),
    });
    assert.equal(bulkWhileRunning.status, 409);

    const dismissWhileRunning = await app.request(`/api/tasks/${task.id}/source-close`, {
      method: "DELETE",
      headers: loopback,
    });
    assert.equal(dismissWhileRunning.status, 409);
  } finally {
    releaseClose?.();
    firstAttempt = await inFlightPromise;
  }
  assert.equal(firstAttempt.ok, false);
  assert.equal(registry.getTask(task.id)?.sourceClose?.status, "failed");

  // 3. Disabling the preview flag keeps existing recovery accessible (while blocking fresh tasks).
  const freshTask = seedTask(registry, {
    id: "task-fresh-flag-off",
    source: { sourceId: "src-gh", externalId: "acme/demo#701", url: "https://github.com/acme/demo/issues/701" },
  });
  applyFeatureFlagIntent({ kind: "flag", id: BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, enabled: false });
  assert.equal((await app.request(`/api/tasks/${freshTask.id}/source-close`, { headers: loopback })).status, 404);
  const recoveryInspectOff = await app.request(`/api/tasks/${task.id}/source-close`, { headers: loopback });
  assert.equal(recoveryInspectOff.status, 200, "pending recovery remains reachable when preview flag is disabled");

  // 4. Clearing the reason during recovery (`reason: ""`) skips posting the stored comment.
  let commentCallsOnRetry = 0;
  const retryCleared = await deleteTaskWithSourceClose(
    task.id,
    { operationKey: "op-inflight", reason: "" },
    tasks,
    registry,
    {
      comment: async () => {
        commentCallsOnRetry += 1;
        return { error: null, outcomeUnknown: false, detail: "commented" };
      },
    },
  );
  assert.equal(retryCleared.ok, true);
  assert.equal(commentCallsOnRetry, 0, "empty reason during recovery must clear stored reason and skip comment");
  assert.equal(getTask(task.id), undefined);
  assert.ok(getCompletedTaskSourceDeleteClose(task.id, "op-inflight"), "atomic receipt committed with delete");

  // 5. Simulated daemon crash mid-write: an in_progress row with closeState=unknown reconciles
  //    to status=unknown on Registry startup and stays excluded from autopilot.
  const crashedTask = seedTask(registry, {
    id: "task-crashed-mid-write",
    enabled: true,
    source: { sourceId: "src-gh", externalId: "acme/demo#702", url: "https://github.com/acme/demo/issues/702" },
  });
  upsertTaskSourceDeleteClose({
    taskId: crashedTask.id,
    sourceId: "src-gh",
    externalId: "acme/demo#702",
    externalUrl: "https://github.com/acme/demo/issues/702",
    providerKind: "github-issues",
    destinationLabel: "GitHub issue acme/demo#702",
    operationKey: "op-crashed",
    reasonText: "Mid-write",
    closeTarget: "not-planned",
    jiraTransitionId: null,
    commentState: "pending",
    closeState: "unknown",
    status: "in_progress",
    lastError: null,
    lastDetail: null,
    attempts: 1,
  });
  const restartedRegistry = new Registry();
  const restored = restartedRegistry.getTask(crashedTask.id)!;
  assert.equal(restored.sourceClose?.status, "unknown");
  assert.equal(
    readyBacklog(restartedRegistry.listTasks(), null).some((t) => t.id === crashedTask.id),
    false,
    "restarted task with interrupted close remains held out of autopilot",
  );

  // 6. Atomic deleteTask rollback preserves both task and recovery row when beforeCommit throws.
  assert.throws(() => {
    deleteTask(crashedTask.id, {
      beforeCommit: () => {
        throw new Error("simulated receipt commit failure");
      },
    });
  }, /simulated receipt commit failure/);
  assert.ok(getTask(crashedTask.id), "rolled-back deleteTask keeps task row");
  assert.equal(getTaskSourceDeleteClose(crashedTask.id)?.status, "unknown", "rolled-back deleteTask keeps recovery row");

  // 7. Schema version advanced for task_source_delete_closes table.
  assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 154);
});

test("backlogTaskNotice prioritizes source-close recovery over launch error while keeping error visible", () => {
  const taskWithErrorAndRecovery = mkTask({
    id: "task-err-and-recovery",
    status: "backlog",
    error: "Previous dispatch timed out",
    sourceClose: {
      status: "failed",
      destinationLabel: "GitHub issue acme/demo#90",
      externalId: "acme/demo#90",
      externalUrl: "https://github.com/acme/demo/issues/90",
      commentState: "skipped",
      closeState: "failed",
      lastError: "HTTP 403",
      lastDetail: null,
      updatedAt: 1_700_000_000_000,
    },
  });
  const notice = backlogTaskNotice(taskWithErrorAndRecovery, null);
  assert.equal(notice?.kind, "source-close");
  assert.match(notice?.message ?? "", /HTTP 403/);
  assert.match(notice?.message ?? "", /Previous dispatch timed out/);
});

test("already-closed Jira issues leave defaultTransitionId unselected even when resolveTransition matches a transition", async () => {
  const { registry } = makeApp();
  process.env.JIRA_EMAIL = "ops@acme.invalid";
  process.env.JIRA_API_TOKEN = "jira-secret-token";
  configureSources([
    {
      id: "src-jira-rest-done",
      kind: "jira",
      label: "REST Done Jira",
      repoRoot: repoDir,
      config: { queryVia: "local", site: "acme.atlassian.net", jql: "project = MC", resolveTransition: "Done" },
    },
    {
      id: "src-jira-acli-done",
      kind: "jira",
      label: "ACLI Done Jira",
      repoRoot: repoDir,
      config: { queryVia: "acli", site: "acme.atlassian.net", jql: "project = MC", resolveTransition: "Done" },
    },
  ]);

  // Issue is already closed in "Cancelled" (done category), while source configures resolveTransition="Done"
  // and Jira still offers a transition to "Done". Inspection must NOT pre-select that transition.
  const restTask = seedTask(registry, {
    id: "task-already-cancelled-rest",
    source: {
      sourceId: "src-jira-rest-done",
      externalId: "MC-601",
      url: "https://acme.atlassian.net/browse/MC-601",
    },
  });
  const { result: restInfo } = await withScriptedJiraRest(
    [
      {
        status: 200,
        body: {
          fields: { status: { name: "Cancelled", statusCategory: { key: "done" } } },
          transitions: [{ id: "51", name: "Done", to: { name: "Done", statusCategory: { key: "done" } } }],
        },
      },
    ],
    () => inspectTaskSourceClose(restTask),
  );
  assert.equal(restInfo.supported, true);
  assert.equal(restInfo.jira?.alreadyClosed, true);
  assert.equal(restInfo.jira?.defaultTransitionId, null);

  const acliTask = seedTask(registry, {
    id: "task-already-cancelled-acli",
    source: {
      sourceId: "src-jira-acli-done",
      externalId: "MC-602",
      url: "https://acme.atlassian.net/browse/MC-602",
    },
  });
  setAcliState({
    site: "acme.atlassian.net",
    status: "Cancelled",
    statusCategory: "done",
    transitions: [{ id: "51", name: "Done", to: { name: "Done", statusCategory: { key: "done" } } }],
  });
  const acliInfo = await inspectTaskSourceClose(acliTask);
  assert.equal(acliInfo.supported, true);
  assert.equal(acliInfo.jira?.alreadyClosed, true);
  assert.equal(acliInfo.jira?.defaultTransitionId, null);
});

test("unknown outcomes require explicit retry-unknown, completed replays survive flag-off, gh auth is checked on full inspect, and Jira reopen/acli-mismatch/302 are guarded", async () => {
  const { registry, tasks, app } = makeApp();
  const loopbackJson = { host: "127.0.0.1:7317", "content-type": "application/json" };
  applyFeatureFlagIntent({ kind: "flag", id: BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, enabled: true });
  configureSources([
    {
      id: "src-gh",
      kind: "github-issues",
      label: "Acme Issues",
      repoRoot: repoDir,
      config: { repo: "acme/demo" },
    },
    {
      id: "src-jira",
      kind: "jira",
      label: "Acme Jira",
      repoRoot: repoDir,
      config: { queryVia: "local", site: "acme.atlassian.net", jql: "project = MC" },
    },
    {
      id: "src-acli",
      kind: "jira",
      label: "ACLI Jira",
      repoRoot: repoDir,
      config: { queryVia: "acli", site: "acme.atlassian.net", jql: "project = MC" },
    },
  ]);

  // 1. Default retry after an unknown comment returns the stored unknown outcome without re-posting;
  //    explicit `retry-unknown` runs the retry and completes.
  const tUnk = seedTask(registry, {
    id: "task-default-vs-retry-unknown",
    source: { sourceId: "src-gh", externalId: "acme/demo#801", url: "https://github.com/acme/demo/issues/801" },
  });
  let commentCalls = 0;
  const unk1 = await deleteTaskWithSourceClose(
    tUnk.id,
    { operationKey: "op-unk-explicit", reason: "Check once" },
    tasks,
    registry,
    {
      close: async () => ({ error: null, outcomeUnknown: false, detail: "closed", alreadyClosed: false }),
      comment: async () => {
        commentCalls += 1;
        return { error: "timed out", outcomeUnknown: true, detail: null };
      },
    },
  );
  assert.equal(unk1.ok, false);
  assert.equal(unk1.kind, "unknown-outcome");
  assert.equal(commentCalls, 1);

  const accDefault = await deleteTaskWithSourceClose(
    tUnk.id,
    { operationKey: "op-unk-explicit", reason: "Check once", recoveryAction: "default" },
    tasks,
    registry,
    {
      comment: async () => {
        commentCalls += 1;
        return { error: null, outcomeUnknown: false, detail: "commented" };
      },
    },
  );
  assert.equal(accDefault.ok, false);
  assert.equal(accDefault.kind, "unknown-outcome");
  assert.equal(commentCalls, 1, "default retry must never re-run an unknown step");

  const deliberate = await deleteTaskWithSourceClose(
    tUnk.id,
    {
      operationKey: "op-unk-explicit",
      reason: "Check once",
      recoveryAction: "retry-unknown",
      recoveryRevision: unk1.recovery!.checkpointRevision,
    },
    tasks,
    registry,
    {
      comment: async () => {
        commentCalls += 1;
        return { error: null, outcomeUnknown: false, detail: "commented" };
      },
    },
  );
  assert.equal(deliberate.ok, true);
  assert.equal(commentCalls, 2);

  // 2. Completed receipt still replays idempotently after preview flag is turned off.
  applyFeatureFlagIntent({ kind: "flag", id: BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, enabled: false });
  const replayOff = await app.request(`/api/tasks/${tUnk.id}/delete-with-source-close`, {
    method: "POST",
    headers: loopbackJson,
    body: JSON.stringify({ operationKey: "op-unk-explicit" }),
  });
  assert.equal(replayOff.status, 200);
  assert.equal((await replayOff.json()).idempotentReplay, true);
  applyFeatureFlagIntent({ kind: "flag", id: BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, enabled: true });

  // 3. GitHub `localOnly: true` skips `gh auth status`, while full inspect fails cleanly when unauthenticated.
  const tGhAuth = seedTask(registry, {
    id: "task-gh-auth-check",
    source: { sourceId: "src-gh", externalId: "acme/demo#802", url: "https://github.com/acme/demo/issues/802" },
  });
  setGhScript({ auth: "fail", error: "not logged into github.com" });
  const beforeLocal = readGhCalls().length;
  const ghLocal = await inspectTaskSourceClose(tGhAuth, undefined, { localOnly: true });
  assert.equal(ghLocal.supported, true);
  assert.equal(ghLocal.github?.deferred, true);
  assert.equal(readGhCalls().length, beforeLocal, "localOnly GitHub inspect must not invoke gh");

  const ghFull = await inspectTaskSourceClose(tGhAuth);
  assert.equal(ghFull.supported, false);
  assert.equal(ghFull.reasonCode, "credentials_unavailable");
  assert.match(ghFull.unsupportedReason!, /gh auth login/);
  const authCall = readGhCalls().at(-1)!;
  assert.deepEqual(authCall.argv, ["auth", "status", "--active", "--hostname", "github.com"]);
  setGhScript({});

  // 4. Jira `skip-comment` records comment as `done` so a subsequent failed close never re-posts it,
  //    and a reopened Jira issue invalidates a cached `already-closed` state before deleting.
  const tJiraReopen = seedTask(registry, {
    id: "task-jira-reopen",
    source: { sourceId: "src-jira", externalId: "MC-803", url: "https://acme.atlassian.net/browse/MC-803" },
  });
  process.env.JIRA_EMAIL = "ops@acme.invalid";
  process.env.JIRA_API_TOKEN = "jira-secret-token";
  // First attempt: issue already Done, comment fails with 403.
  const firstReopen = await withScriptedJiraRest(
    [
      {
        status: 200,
        body: { fields: { status: { name: "Done", statusCategory: { key: "done" } } }, transitions: [] },
      },
      { status: 403, body: "comment forbidden" },
    ],
    () =>
      deleteTaskWithSourceClose(
        tJiraReopen.id,
        { operationKey: "op-reopen", confirmAlreadyClosed: true, reason: "Note" },
        tasks,
        registry,
      ),
  );
  assert.equal(firstReopen.result.ok, false);
  assert.equal(firstReopen.result.recovery?.closeState, "already-closed");

  // Retry: issue was reopened to In Progress upstream -> refused before posting comment or deleting.
  const secondReopen = await withScriptedJiraRest(
    [
      {
        status: 200,
        body: {
          fields: { status: { name: "In Progress", statusCategory: { key: "indeterminate" } } },
          transitions: [{ id: "41", name: "Close", to: { name: "Done", statusCategory: { key: "done" } } }],
        },
      },
    ],
    () =>
      deleteTaskWithSourceClose(
        tJiraReopen.id,
        { operationKey: "op-reopen", reason: "Note" },
        tasks,
        registry,
      ),
  );
  assert.equal(secondReopen.result.ok, false);
  assert.equal(secondReopen.result.recovery?.closeState, "pending");
  assert.equal(secondReopen.sent.filter((s) => s.method === "POST").length, 0);
  assert.ok(getTask(tJiraReopen.id));

  // 5. Jira acli rejects explicit transition ID when transitions are unlisted, and treats exit-0
  //    transition with disagreeing confirming read as unknown rather than definite refusal.
  const tAcliUnlisted = seedTask(registry, {
    id: "task-acli-unlisted-id",
    source: { sourceId: "src-acli", externalId: "MC-804", url: "https://acme.atlassian.net/browse/MC-804" },
  });
  setAcliState({ site: "acme.atlassian.net", status: "In Progress", transitions: null });
  const badExplicitId = await deleteTaskWithSourceClose(
    tAcliUnlisted.id,
    { operationKey: "op-acli-id", jiraTransitionId: "41", jiraTargetStatus: "Done" },
    tasks,
    registry,
  );
  assert.equal(badExplicitId.ok, false);
  assert.match(badExplicitId.error, /explicit transition id 41/i);

  setAcliState({ site: "acme.atlassian.net", status: "In Progress", transitions: null, transition: "unchanged" });
  const unchangedAcli = await deleteTaskWithSourceClose(
    tAcliUnlisted.id,
    { operationKey: "op-acli-unchanged", jiraTargetStatus: "Done" },
    tasks,
    registry,
  );
  assert.equal(unchangedAcli.ok, false);
  assert.equal(unchangedAcli.kind, "unknown-outcome");

  // 6. Jira REST sets `redirect: "manual"` and refuses a 302 login redirect instead of claiming success.
  const tRedirect = seedTask(registry, {
    id: "task-jira-302",
    source: { sourceId: "src-jira", externalId: "MC-805", url: "https://acme.atlassian.net/browse/MC-805" },
  });
  const { result: redirectRes, sent: redirectSent } = await withScriptedJiraRest(
    [
      {
        status: 200,
        body: {
          fields: { status: { name: "In Review", statusCategory: { key: "indeterminate" } } },
          transitions: [{ id: "41", name: "Close", to: { name: "Done", statusCategory: { key: "done" } } }],
        },
      },
      { status: 302, body: "" },
    ],
    () =>
      deleteTaskWithSourceClose(
        tRedirect.id,
        { operationKey: "op-jira-302", jiraTransitionId: "41", jiraTargetStatus: "Done", reason: "Redirect check" },
        tasks,
        registry,
      ),
  );
  assert.equal(redirectRes.ok, false);
  assert.match(redirectRes.error, /HTTP 302/);
  assert.ok(redirectSent.every((s) => s.redirect === "manual"), "all Jira REST calls must pass redirect: 'manual'");
  assert.ok(getTask(tRedirect.id), "302 redirect refusal must keep task in backlog");

  // 7. Jira observed non-done-category closure ("Accepted") is revalidated even AFTER the comment
  //    has succeeded (`commentState: "done"`, e.g. local removal failed), never posting a duplicate
  //    comment when the issue is reopened upstream.
  const tAccepted = seedTask(registry, {
    id: "task-jira-accepted",
    source: { sourceId: "src-jira", externalId: "MC-806", url: "https://acme.atlassian.net/browse/MC-806" },
  });
  const acceptedReply: ScriptedReply = {
    status: 200,
    body: {
      fields: { status: { name: "Accepted", statusCategory: { key: "indeterminate" } } },
      transitions: [],
    },
  };
  let failRemovalOnce = true;
  const flakyRemoveTasks = Object.assign(Object.create(tasks), {
    remove: async (
      id: string,
      opts?: { allowInFlightSourceClose?: boolean; beforeCommit?: () => void },
    ) => {
      if (failRemovalOnce) {
        failRemovalOnce = false;
        return { ok: false as const, error: "simulated local removal failure" };
      }
      return tasks.remove(id, opts);
    },
  }) as typeof tasks;

  const firstAccepted = await withScriptedJiraRest([acceptedReply, { status: 201, body: { id: "c-806" } }], () =>
    deleteTaskWithSourceClose(
      tAccepted.id,
      { operationKey: "op-accepted", jiraTargetStatus: "Accepted", reason: "Verify accepted" },
      flakyRemoveTasks,
      registry,
    ),
  );
  assert.equal(firstAccepted.result.ok, false);
  assert.equal(firstAccepted.result.recovery?.closeState, "already-closed");
  assert.equal(firstAccepted.result.recovery?.commentState, "done");
  assert.equal(firstAccepted.result.recovery?.closeTarget, "Accepted");
  assert.equal(firstAccepted.sent.filter((s) => s.method === "POST").length, 1);
  assert.ok(getTask(tAccepted.id));

  // Issue reopened upstream while commentState is already "done": retry must retain local task
  // and post ZERO additional comments.
  const reopenedAccepted = await withScriptedJiraRest(
    [
      {
        status: 200,
        body: {
          fields: { status: { name: "In Progress", statusCategory: { key: "indeterminate" } } },
          transitions: [{ id: "41", name: "Accept", to: { name: "Accepted", statusCategory: { key: "indeterminate" } } }],
        },
      },
    ],
    () =>
      deleteTaskWithSourceClose(
        tAccepted.id,
        { operationKey: "op-accepted", reason: "Verify accepted" },
        tasks,
        registry,
      ),
  );
  assert.equal(reopenedAccepted.result.ok, false);
  assert.equal(reopenedAccepted.result.recovery?.closeState, "pending");
  assert.equal(reopenedAccepted.result.recovery?.commentState, "done");
  assert.equal(reopenedAccepted.sent.filter((s) => s.method === "POST").length, 0);
  assert.ok(getTask(tAccepted.id));

  // Once back in "Accepted", retry deletes local task without posting a second comment.
  const retryAccepted = await withScriptedJiraRest([acceptedReply], () =>
    deleteTaskWithSourceClose(
      tAccepted.id,
      { operationKey: "op-accepted", jiraTargetStatus: "Accepted", reason: "Verify accepted" },
      tasks,
      registry,
    ),
  );
  assert.equal(retryAccepted.result.ok, true);
  assert.equal(retryAccepted.result.alreadyClosed, true);
  assert.equal(retryAccepted.result.commentPosted, true);
  assert.equal(retryAccepted.sent.filter((s) => s.method === "POST").length, 0);
  assert.equal(getTask(tAccepted.id), undefined);
});

test("Foreman actor, stale recovery revisions, unlisted Jira comment ordering, gh comment refusals, dispatch/assign holds, and modal already-closed guards", async () => {
  const { registry, tasks, app } = makeApp();
  applyFeatureFlagIntent({ kind: "flag", id: BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, enabled: true });
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme Issues", repoRoot: repoDir, config: {} },
    {
      id: "src-acli",
      kind: "jira",
      label: "Atlassian CLI Jira",
      repoRoot: repoDir,
      config: { queryVia: "acli", site: "acme.atlassian.net", jql: "project = MC" },
    },
    {
      id: "src-jira",
      kind: "jira",
      label: "Acme Jira",
      repoRoot: repoDir,
      config: { queryVia: "local", site: "acme.atlassian.net", jql: "project = MC" },
    },
  ]);

  // 1. Foreman-declared requests are refused with 403 on GET, POST, and DELETE source-close routes.
  const tForeman = seedTask(registry, { id: "task-foreman-denied" });
  const foremanHeaders = {
    host: "127.0.0.1:7317",
    "content-type": "application/json",
    "x-mission-operation-actor": "foreman",
  };
  assert.equal(
    (await app.request(`/api/tasks/${tForeman.id}/source-close`, { headers: foremanHeaders })).status,
    403,
  );
  assert.equal(
    (
      await app.request(`/api/tasks/${tForeman.id}/delete-with-source-close`, {
        method: "POST",
        headers: foremanHeaders,
        body: JSON.stringify({ operationKey: "op-foreman" }),
      })
    ).status,
    403,
  );
  assert.equal(
    (await app.request(`/api/tasks/${tForeman.id}/source-close`, { method: "DELETE", headers: foremanHeaders })).status,
    403,
  );
  assert.equal(readGhCalls().length, 0);
  assert.ok(getTask(tForeman.id));

  // 2. Explicit unknown-outcome recovery actions bind to checkpointRevision: a stale window
  //    checking Reason A cannot mark Reason B as delivered.
  const tRev = seedTask(registry, {
    id: "task-rev-binding",
    source: { sourceId: "src-gh", externalId: "acme/demo#901", url: "https://github.com/acme/demo/issues/901" },
  });
  const firstUnk = await deleteTaskWithSourceClose(
    tRev.id,
    { operationKey: "op-rev", reason: "Reason A" },
    tasks,
    registry,
    {
      close: async () => ({ error: null, outcomeUnknown: false, detail: "closed", alreadyClosed: false }),
      comment: async () => ({ error: "timed out A", outcomeUnknown: true, detail: null }),
    },
  );
  assert.equal(firstUnk.ok, false);
  const revA = firstUnk.recovery!.checkpointRevision;

  // Second window retries with Reason B and also gets unknown outcome -> checkpoint advances.
  const secondUnk = await deleteTaskWithSourceClose(
    tRev.id,
    { operationKey: "op-rev", reason: "Reason B", recoveryAction: "retry-unknown", recoveryRevision: revA },
    tasks,
    registry,
    {
      comment: async () => ({ error: "timed out B", outcomeUnknown: true, detail: null }),
    },
  );
  assert.equal(secondUnk.ok, false);
  const revB = secondUnk.recovery!.checkpointRevision;
  assert.notEqual(revB, revA);

  // First window submits skip-comment using stale revA (or missing revision) -> rejected with current recovery!
  const missingRev = await deleteTaskWithSourceClose(
    tRev.id,
    { operationKey: "op-rev", recoveryAction: "skip-comment" },
    tasks,
    registry,
  );
  assert.equal(missingRev.ok, false);
  assert.equal(missingRev.kind, "conflict");
  assert.equal(missingRev.recovery?.checkpointRevision, revB);
  assert.equal(missingRev.recovery?.reasonText, "Reason B");

  const staleRev = await deleteTaskWithSourceClose(
    tRev.id,
    { operationKey: "op-rev", recoveryAction: "skip-comment", recoveryRevision: revA },
    tasks,
    registry,
  );
  assert.equal(staleRev.ok, false);
  assert.equal(staleRev.kind, "conflict");
  assert.equal(staleRev.recovery?.checkpointRevision, revB);
  assert.ok(getTask(tRev.id));

  // Confirming against the latest revision revB succeeds.
  const settledRev = await deleteTaskWithSourceClose(
    tRev.id,
    { operationKey: "op-rev", recoveryAction: "skip-comment", recoveryRevision: revB },
    tasks,
    registry,
  );
  assert.equal(settledRev.ok, true);
  assert.equal(getTask(tRev.id), undefined);

  // 3. Unlisted Jira acli runs transition BEFORE commenting so an unreachable status posts zero
  //    comments; listed comment-first uses non-claiming wording ("Closing note from Mission Control.").
  assert.deepEqual(deleteCloseBlocks("Duplicate", true), [
    "Closing note from Mission Control.",
    "Reason: Duplicate",
  ]);
  assert.deepEqual(deleteCloseBlocks("Duplicate", false), [
    "Closed from Mission Control.",
    "Reason: Duplicate",
  ]);
  const tUnlistedFail = seedTask(registry, {
    id: "task-acli-unlisted-fail",
    source: { sourceId: "src-acli", externalId: "MC-902", url: "https://acme.atlassian.net/browse/MC-902" },
  });
  setAcliState({ site: "acme.atlassian.net", status: "In Progress", transitions: null, transition: "fail" });
  const beforeUnlisted = readAcliCalls().length;
  const unlistedFailed = await deleteTaskWithSourceClose(
    tUnlistedFail.id,
    { operationKey: "op-acli-bad-status", jiraTargetStatus: "Nonexistent", reason: "Should not comment" },
    tasks,
    registry,
  );
  assert.equal(unlistedFailed.ok, false);
  assert.equal(unlistedFailed.recovery?.commentState, "pending");
  assert.equal(unlistedFailed.recovery?.closeState, "failed");
  const afterUnlisted = readAcliCalls().slice(beforeUnlisted);
  assert.equal(
    afterUnlisted.filter((c) => c.argv.slice(0, 3).join(" ") === "jira workitem comment").length,
    0,
    "failed unlisted Jira transition must not leave an orphan comment",
  );

  // When unlisted transition succeeds, transition runs BEFORE comment.
  setAcliState({ site: "acme.atlassian.net", status: "In Progress", transitions: null });
  const beforeUnlistedOk = readAcliCalls().length;
  const unlistedOk = await deleteTaskWithSourceClose(
    tUnlistedFail.id,
    { operationKey: "op-acli-bad-status", jiraTargetStatus: "Won't Do", reason: "Moved cleanly" },
    tasks,
    registry,
  );
  assert.equal(unlistedOk.ok, true);
  const okCalls = readAcliCalls()
    .slice(beforeUnlistedOk)
    .map((c) => c.argv.slice(0, 3).join(" "));
  assert.ok(
    okCalls.indexOf("jira workitem transition") >= 0 &&
      okCalls.indexOf("jira workitem comment") > okCalls.indexOf("jira workitem transition"),
    `expected transition before comment for unlisted acli, got: ${okCalls.join(" -> ")}`,
  );

  // 4. GitHub `gh issue comment` refusal mentioning "already closed" is a refusal, never delivery.
  const commentRefusal = deleteCloseCommentResultFrom(
    {
      code: 1,
      stdout: "",
      stderr: "GraphQL: cannot comment because issue is already closed",
      outcomeUnknown: false,
      overflowed: false,
    },
    "commented",
    { repo: "acme/demo", source: "configured" },
  );
  assert.ok(commentRefusal.error, "nonzero gh issue comment mentioning already closed must be refused");
  assert.equal(commentRefusal.outcomeUnknown, false);

  const tGhCommentRefused = seedTask(registry, {
    id: "task-gh-comment-refused",
    source: { sourceId: "src-gh", externalId: "acme/demo#903", url: "https://github.com/acme/demo/issues/903" },
  });
  setGhScript({ close: "ok", comment: "fail", error: "cannot comment: issue is already closed" });
  const refusedComment = await deleteTaskWithSourceClose(
    tGhCommentRefused.id,
    { operationKey: "op-gh-comment-refused", reason: "Important note" },
    tasks,
    registry,
  );
  assert.equal(refusedComment.ok, false);
  assert.equal(refusedComment.recovery?.closeState, "done");
  assert.equal(refusedComment.recovery?.commentState, "failed");
  assert.ok(getTask(tGhCommentRefused.id));
  setGhScript({});

  // 5. matchDeleteCloseTransition rejects an explicit transition ID whose destination changed.
  const mismatched = matchDeleteCloseTransition(
    [{ id: "41", name: "Reopen", to: "In Progress", doneCategory: false }],
    "41",
    "Done",
    { key: "MC-904", status: "In Review" },
  );
  assert.ok("problem" in mismatched);
  assert.match(mismatched.problem, /moves to "In Progress", not the selected "Done"/);

  // 6. TaskManager.dispatch and TaskManager.assign both refuse tasks with a source-close hold
  //    or in-flight close.
  const tHeld = seedTask(registry, {
    id: "task-dispatch-assign-hold",
    source: { sourceId: "src-gh", externalId: "acme/demo#905", url: "https://github.com/acme/demo/issues/905" },
  });
  let releaseClose!: () => void;
  const closeBlocked = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  let closeStarted!: () => void;
  const closeEntered = new Promise<void>((resolve) => {
    closeStarted = resolve;
  });
  const inFlightPromise = deleteTaskWithSourceClose(
    tHeld.id,
    { operationKey: "op-hold-check" },
    tasks,
    registry,
    {
      close: async () => {
        closeStarted();
        await closeBlocked;
        return { error: "temporary error", outcomeUnknown: false, detail: null, alreadyClosed: false };
      },
    },
  );
  let settledHold!: Awaited<typeof inFlightPromise>;
  try {
    const startState = await Promise.race([
      closeEntered.then(() => "started" as const),
      inFlightPromise.then((res) => ({ early: res })),
    ]);
    assert.equal(startState, "started", "hold fixture must enter the injected close callback");
    const dispInFlight = await tasks.dispatch(tHeld.id);
    assert.equal(dispInFlight.ok, false);
    assert.match(dispInFlight.error ?? "", /unfinished upstream source close/i);
    const assignInFlight = await tasks.assign(tHeld.id, "sess-nonexistent");
    assert.equal(assignInFlight.ok, false);
    assert.match(assignInFlight.error ?? "", /unfinished upstream source close/i);
    const cancelInFlight = await tasks.cancel(tHeld.id);
    assert.equal(cancelInFlight.ok, false);
    assert.match(cancelInFlight.error ?? "", /source close.*in progress/i);
    await assert.rejects(() => tasks.complete(tHeld.id, "done"), /source close.*in progress/i);
    assert.equal(registry.getTask(tHeld.id)?.status, "backlog");
  } finally {
    releaseClose();
    settledHold = await inFlightPromise;
  }
  assert.equal(settledHold.ok, false);
  // Recovery state still holds dispatch and assign after the in-flight call exits.
  const dispRecovery = await tasks.dispatch(tHeld.id);
  assert.equal(dispRecovery.ok, false);
  assert.match(dispRecovery.error ?? "", /unfinished upstream source close/i);
  const assignRecovery = await tasks.assign(tHeld.id, "sess-nonexistent");
  assert.equal(assignRecovery.ok, false);
  assert.match(assignRecovery.error ?? "", /unfinished upstream source close/i);

  // 7. BacklogDeleteModalView hides Jira transition/target fields when alreadyClosed (even if
  //    Reopen is offered) and keeps "Finish without re-posting" enabled when gh auth expired.
  const noop = (): void => {};
  const renderModal = (props: Parameters<typeof BacklogDeleteModalView>[0]): string =>
    renderToStaticMarkup(withOverlayHost(createElement(BacklogDeleteModalView, props)));
  const alreadyClosedWithReopenInspection: TaskSourceCloseInspection = {
    taskId: tHeld.id,
    taskTitle: "Already Done with Reopen",
    sourceId: "src-jira",
    externalId: "MC-906",
    externalUrl: "https://acme.atlassian.net/browse/MC-906",
    sourceLabel: "Acme Jira",
    providerKind: "jira",
    providerLabel: "Jira",
    destinationLabel: "Jira issue MC-906 (acme.atlassian.net)",
    supported: true,
    reasonCode: "ok",
    unsupportedReason: null,
    autoWritebackResolveEnabled: false,
    recovery: null,
    jira: {
      site: "acme.atlassian.net",
      issueKey: "MC-906",
      queryVia: "local",
      currentStatus: "Done",
      alreadyClosed: true,
      transitions: [{ id: "99", name: "Reopen", to: "In Progress", doneCategory: false }],
      configuredTargetStatus: null,
      defaultTransitionId: null,
    },
  };
  const freshAlreadyClosedHtml = renderModal({
    task: tHeld,
    inspection: alreadyClosedWithReopenInspection,
    loadingInspection: false,
    inspectionError: null,
    recovery: null,
    closeUpstream: true,
    githubCloseReason: "not-planned",
    jiraTransitionId: "",
    jiraTargetStatus: "",
    reason: "",
    busy: null,
    actionError: null,
    onCloseUpstreamChange: noop,
    onGithubCloseReasonChange: noop,
    onJiraTransitionIdChange: noop,
    onJiraTargetStatusChange: noop,
    onReasonChange: noop,
    onRecheck: noop,
    onDeleteLocalOnly: noop,
    onSubmitClose: noop,
    onDismissRecovery: noop,
    onClose: noop,
  });
  assert.doesNotMatch(freshAlreadyClosedHtml, /<select/);
  assert.doesNotMatch(freshAlreadyClosedHtml, /Reopen/);
  assert.match(freshAlreadyClosedHtml, /Confirm closed &amp; delete task/);

  const jiraAlreadyClosedRecovery: TaskSourceCloseRecovery = {
    operationKey: "op-jira-already-rec",
    status: "failed",
    destinationLabel: "Jira issue MC-906 (acme.atlassian.net)",
    externalId: "MC-906",
    externalUrl: "https://acme.atlassian.net/browse/MC-906",
    providerKind: "jira",
    closeTarget: "",
    jiraTransitionId: null,
    reasonText: "Note",
    commentState: "failed",
    closeState: "pending",
    lastError: "temporary failure",
    lastDetail: null,
    attempts: 1,
    updatedAt: 1_700_000_000_000,
    checkpointRevision: "op-jira-already-rec:1:1700000000000:pending:failed",
  };
  const recoveryAlreadyClosedHtml = renderModal({
    task: tHeld,
    inspection: { ...alreadyClosedWithReopenInspection, recovery: jiraAlreadyClosedRecovery },
    loadingInspection: false,
    inspectionError: null,
    recovery: jiraAlreadyClosedRecovery,
    closeUpstream: true,
    githubCloseReason: "not-planned",
    jiraTransitionId: "",
    jiraTargetStatus: "",
    reason: "Note",
    busy: null,
    actionError: null,
    onCloseUpstreamChange: noop,
    onGithubCloseReasonChange: noop,
    onJiraTransitionIdChange: noop,
    onJiraTargetStatusChange: noop,
    onReasonChange: noop,
    onRecheck: noop,
    onDeleteLocalOnly: noop,
    onSubmitClose: noop,
    onDismissRecovery: noop,
    onClose: noop,
  });
  assert.doesNotMatch(recoveryAlreadyClosedHtml, /<select/);
  assert.doesNotMatch(recoveryAlreadyClosedHtml, /Reopen/);

  const ghExpiredRecovery: TaskSourceCloseRecovery = {
    operationKey: "op-gh-expired",
    status: "unknown",
    destinationLabel: "GitHub issue acme/demo#907",
    externalId: "acme/demo#907",
    externalUrl: "https://github.com/acme/demo/issues/907",
    providerKind: "github-issues",
    closeTarget: "not-planned",
    jiraTransitionId: null,
    reasonText: "Checked upstream",
    commentState: "unknown",
    closeState: "done",
    lastError: "gh comment timed out",
    lastDetail: "closed",
    attempts: 1,
    updatedAt: 1_700_000_000_000,
    checkpointRevision: "op-gh-expired:1:1700000000000:done:unknown",
  };
  const ghExpiredHtml = renderModal({
    task: tHeld,
    inspection: {
      ...alreadyClosedWithReopenInspection,
      jira: undefined,
      providerKind: "github-issues",
      providerLabel: "GitHub Issues",
      supported: false,
      reasonCode: "credentials_unavailable",
      unsupportedReason: "GitHub CLI is not authenticated for github.com",
      recovery: ghExpiredRecovery,
    },
    loadingInspection: false,
    inspectionError: null,
    recovery: ghExpiredRecovery,
    closeUpstream: true,
    githubCloseReason: "not-planned",
    jiraTransitionId: "",
    jiraTargetStatus: "",
    reason: "Checked upstream",
    busy: null,
    actionError: null,
    onCloseUpstreamChange: noop,
    onGithubCloseReasonChange: noop,
    onJiraTransitionIdChange: noop,
    onJiraTargetStatusChange: noop,
    onReasonChange: noop,
    onRecheck: noop,
    onDeleteLocalOnly: noop,
    onSubmitClose: noop,
    onDismissRecovery: noop,
    onClose: noop,
  });
  assert.match(ghExpiredHtml, /<button[^>]*>Finish without re-posting<\/button>/);
  assert.doesNotMatch(ghExpiredHtml, /disabled=""[^>]*>Finish without re-posting<\/button>/);
  assert.match(ghExpiredHtml, /disabled=""[^>]*>Retry after checking<\/button>/);
  assert.match(ghExpiredHtml, /Saved close reason to verify upstream/);
  assert.match(ghExpiredHtml, /Checked upstream/);
  assert.match(ghExpiredHtml, /Check whether the saved close reason comment already landed/);

  // 8. Oversized source-close POST body is rejected with HTTP 413 before parsing;
  //    Jira confirmAlreadyClosed accepts configured non-done target status ("Accepted");
  //    matchDeleteCloseTransition matches destination `to` rather than a misnamed transition.
  const oversizedRes = await app.request(`/api/tasks/${tForeman.id}/delete-with-source-close`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ operationKey: "op-huge", extra: "x".repeat(32_000) }),
  });
  assert.equal(oversizedRes.status, 413);

  const byDest = matchDeleteCloseTransition(
    [
      { id: "10", name: "Cancelled", to: "In Progress", doneCategory: false },
      { id: "20", name: "Drop", to: "Cancelled", doneCategory: true },
    ],
    null,
    "Cancelled",
    { key: "MC-908", status: "In Review" },
  );
  assert.ok("transition" in byDest);
  assert.equal(byDest.transition.id, "20");

  configureSources([
    {
      id: "src-jira-configured",
      kind: "jira",
      label: "Configured Target Jira",
      repoRoot: repoDir,
      config: { queryVia: "local", site: "acme.atlassian.net", jql: "project = MC", resolveTransition: "Accepted" },
    },
  ]);
  process.env.JIRA_EMAIL = "ops@acme.invalid";
  process.env.JIRA_API_TOKEN = "jira-secret-token";
  const tConfigured = seedTask(registry, {
    id: "task-jira-configured-already",
    source: {
      sourceId: "src-jira-configured",
      externalId: "MC-909",
      url: "https://acme.atlassian.net/browse/MC-909",
    },
  });
  const confirmConfigured = await withScriptedJiraRest(
    [
      {
        status: 200,
        body: {
          fields: { status: { name: "Accepted", statusCategory: { key: "indeterminate" } } },
          transitions: [],
        },
      },
    ],
    () =>
      deleteTaskWithSourceClose(
        tConfigured.id,
        { operationKey: "op-configured-already", confirmAlreadyClosed: true },
        tasks,
        registry,
      ),
  );
  assert.equal(confirmConfigured.result.ok, true);
  assert.equal(confirmConfigured.result.alreadyClosed, true);
  assert.equal(getTask(tConfigured.id), undefined);
});

test("GitHub 504/stderr titles, Jira strict 201/204 + same-origin GET redirects + read-error checkpoint preservation + stale Done transition guard", async () => {
  const { registry, tasks } = makeApp();
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme Issues", repoRoot: repoDir, config: {} },
    {
      id: "src-jira",
      kind: "jira",
      label: "Acme Jira",
      repoRoot: repoDir,
      config: { queryVia: "local", site: "acme.atlassian.net", jql: "project = MC" },
    },
  ]);
  process.env.JIRA_EMAIL = "ops@acme.invalid";
  process.env.JIRA_API_TOKEN = "jira-secret-token";

  // 1. Ambiguous GitHub HTTP 504 / connection reset failures are unknown outcomes on both
  //    close and comment; definite 403 remains retryable refusal.
  const gh504Close = deleteCloseActionResultFrom(
    { code: 1, stdout: "", stderr: "HTTP 504: Gateway Timeout", outcomeUnknown: false, overflowed: false },
    "closed as not planned",
    { repo: "acme/demo", source: "configured" },
  );
  assert.equal(gh504Close.outcomeUnknown, true);
  assert.ok(gh504Close.error);

  const gh504Comment = deleteCloseCommentResultFrom(
    { code: 1, stdout: "", stderr: "Post https://api.github.com: 502 Bad Gateway", outcomeUnknown: false, overflowed: false },
    "commented",
    { repo: "acme/demo", source: "configured" },
  );
  assert.equal(gh504Comment.outcomeUnknown, true);
  assert.ok(gh504Comment.error);

  const gh403Comment = deleteCloseCommentResultFrom(
    { code: 1, stdout: "", stderr: "HTTP 403: Resource not accessible", outcomeUnknown: false, overflowed: false },
    "commented",
    { repo: "acme/demo", source: "configured" },
  );
  assert.equal(gh403Comment.outcomeUnknown, false);
  assert.ok(gh403Comment.error);

  // 2. GitHub CLI v2.101+ writes `✓ Closed issue ... (This issue is already closed)` to stderr:
  //    must NOT be misclassified as alreadyClosed.
  const stderrClosedTitle = deleteCloseActionResultFrom(
    {
      code: 0,
      stdout: "",
      stderr: "✓ Closed issue acme/demo#42 (This issue is already closed)\n",
      outcomeUnknown: false,
      overflowed: false,
    },
    "closed as not planned",
    { repo: "acme/demo", source: "configured" },
  );
  assert.equal(stderrClosedTitle.error, null);
  assert.equal(stderrClosedTitle.alreadyClosed, false);

  // 3. Jira REST: same-origin GET redirect follows cleanly, cross-origin GET redirect stops,
  //    and unexpected 200 OK (proxy sign-in page) on comment or transition POST is unknown (never success).
  const tSameOrigin = seedTask(registry, {
    id: "task-jira-same-origin-get",
    source: { sourceId: "src-jira", externalId: "MC-910", url: "https://acme.atlassian.net/browse/MC-910" },
  });
  const sameOriginGet = await withScriptedJiraRest(
    [
      { status: 302, headers: { location: "/rest/api/3/issue/MC-910?fields=status&expand=transitions&canonical=1" } },
      {
        status: 200,
        body: {
          fields: { status: { name: "In Review", statusCategory: { key: "indeterminate" } } },
          transitions: [{ id: "41", name: "Close", to: { name: "Done", statusCategory: { key: "done" } } }],
        },
      },
    ],
    () => inspectTaskSourceClose(tSameOrigin),
  );
  assert.equal(sameOriginGet.result.supported, true);
  assert.equal(sameOriginGet.result.jira?.currentStatus, "In Review");
  assert.equal(sameOriginGet.sent.length, 2);
  assert.equal(sameOriginGet.sent[1]!.method, "GET");
  assert.equal(
    sameOriginGet.sent[1]!.url,
    "https://acme.atlassian.net/rest/api/3/issue/MC-910?fields=status&expand=transitions&canonical=1",
  );
  assert.ok(sameOriginGet.sent.every((s) => s.redirect === "manual"));

  const crossOriginGet = await withScriptedJiraRest(
    [{ status: 302, headers: { location: "https://evil.example/steal" } }],
    () => inspectTaskSourceClose(tSameOrigin),
  );
  assert.equal(crossOriginGet.result.supported, false);
  assert.equal(crossOriginGet.sent.length, 1, "cross-origin GET redirect must never be followed");

  // Proxy 200 OK HTML login page on comment POST -> unknown outcome, local task preserved!
  const tProxy200 = seedTask(registry, {
    id: "task-jira-proxy-200",
    source: { sourceId: "src-jira", externalId: "MC-911", url: "https://acme.atlassian.net/browse/MC-911" },
  });
  const openIssueReply: ScriptedReply = {
    status: 200,
    body: {
      fields: { status: { name: "In Review", statusCategory: { key: "indeterminate" } } },
      transitions: [{ id: "41", name: "Close", to: { name: "Done", statusCategory: { key: "done" } } }],
    },
  };
  const comment200 = await withScriptedJiraRest(
    [openIssueReply, { status: 200, body: "<html>sign in</html>" }],
    () =>
      deleteTaskWithSourceClose(
        tProxy200.id,
        { operationKey: "op-proxy-200-comment", jiraTransitionId: "41", jiraTargetStatus: "Done", reason: "Check 201" },
        tasks,
        registry,
      ),
  );
  assert.equal(comment200.result.ok, false);
  assert.equal(comment200.result.kind, "unknown-outcome");
  assert.match(comment200.result.error, /HTTP 200 instead of 201 Created/);
  assert.ok(getTask(tProxy200.id));

  // Proxy 200 OK on transition POST -> unknown outcome, local task preserved!
  const tProxy200Trans = seedTask(registry, {
    id: "task-jira-proxy-200-trans",
    source: { sourceId: "src-jira", externalId: "MC-912", url: "https://acme.atlassian.net/browse/MC-912" },
  });
  const trans200 = await withScriptedJiraRest(
    [openIssueReply, openIssueReply, { status: 200, body: "<html>sign in</html>" }],
    () =>
      deleteTaskWithSourceClose(
        tProxy200Trans.id,
        { operationKey: "op-proxy-200-trans", jiraTransitionId: "41", jiraTargetStatus: "Done" },
        tasks,
        registry,
      ),
  );
  assert.equal(trans200.result.ok, false);
  assert.equal(trans200.result.kind, "unknown-outcome");
  assert.match(trans200.result.error, /HTTP 200 instead of 204 No Content/);
  assert.ok(getTask(tProxy200Trans.id));

  // 4. Temporary Jira status-read failure (503) during already-closed retry preserves
  //    `closeState: "already-closed"` rather than resetting it to `"pending"`.
  const tReadFail = seedTask(registry, {
    id: "task-jira-recheck-503",
    source: { sourceId: "src-jira", externalId: "MC-913", url: "https://acme.atlassian.net/browse/MC-913" },
  });
  const doneReply: ScriptedReply = {
    status: 200,
    body: { fields: { status: { name: "Done", statusCategory: { key: "done" } } }, transitions: [] },
  };
  const firstFail = await withScriptedJiraRest([doneReply, { status: 403, body: "comment blocked" }], () =>
    deleteTaskWithSourceClose(
      tReadFail.id,
      { operationKey: "op-recheck-503", confirmAlreadyClosed: true, reason: "Keep closed checkpoint" },
      tasks,
      registry,
    ),
  );
  assert.equal(firstFail.result.ok, false);
  assert.equal(firstFail.result.recovery?.closeState, "already-closed");

  const readFailRetry = await withScriptedJiraRest([{ status: 503, body: "jira outage" }], () =>
    deleteTaskWithSourceClose(
      tReadFail.id,
      { operationKey: "op-recheck-503", confirmAlreadyClosed: true, reason: "Keep closed checkpoint" },
      tasks,
      registry,
    ),
  );
  assert.equal(readFailRetry.result.ok, false);
  assert.equal(
    readFailRetry.result.recovery?.closeState,
    "already-closed",
    "transient 503 status-read error must keep closeState as already-closed",
  );

  // 5. Stale transition ID cannot move an issue that already moved to Done upstream without
  //    fresh confirmation.
  const tStaleDone = seedTask(registry, {
    id: "task-jira-stale-done",
    source: { sourceId: "src-jira", externalId: "MC-914", url: "https://acme.atlassian.net/browse/MC-914" },
  });
  const staleDoneRes = await withScriptedJiraRest(
    [
      {
        status: 200,
        body: {
          fields: { status: { name: "Done", statusCategory: { key: "done" } } },
          transitions: [{ id: "41", name: "Cancel", to: { name: "Cancelled", statusCategory: { key: "done" } } }],
        },
      },
    ],
    () =>
      deleteTaskWithSourceClose(
        tStaleDone.id,
        { operationKey: "op-stale-done", jiraTransitionId: "41", jiraTargetStatus: "Cancelled" },
        tasks,
        registry,
      ),
  );
  assert.equal(staleDoneRes.result.ok, false);
  assert.match(staleDoneRes.result.error, /already in "Done" upstream/i);
  assert.equal(staleDoneRes.sent.filter((s) => s.method === "POST").length, 0);
  assert.ok(getTask(tStaleDone.id));

  // 6. Jira response omitting `fields.status.name` preserves `already-closed` checkpoint (readFailed);
  //    configured transition name matching current status is NOT treated as already closed when its
  //    destination differs (or when transitions are unlisted).
  const missingStatusRetry = await withScriptedJiraRest([{ status: 200, body: { fields: {}, transitions: [] } }], () =>
    deleteTaskWithSourceClose(
      tReadFail.id,
      { operationKey: "op-recheck-503", confirmAlreadyClosed: true, reason: "Keep closed checkpoint" },
      tasks,
      registry,
    ),
  );
  assert.equal(missingStatusRetry.result.ok, false);
  assert.equal(missingStatusRetry.result.recovery?.closeState, "already-closed");

  assert.equal(
    isAlreadyAtConfiguredJiraTarget("Review", "Review", [
      { id: "10", name: "Review", to: "Done", doneCategory: true },
    ]),
    false,
    "transition named 'Review' moving to 'Done' must not mark an issue in 'Review' as already closed",
  );
  assert.equal(
    isAlreadyAtConfiguredJiraTarget("Accepted", "Accepted", []),
    true,
    "listed transitions with no name override accept matching configured status",
  );
  assert.equal(
    isAlreadyAtConfiguredJiraTarget("Review", "Review", null),
    false,
    "unlisted transitions must not guess that configured resolveTransition is a status",
  );
});

test("review hardening: revision-checked dismiss, completion hold, Jira missing-status inspect, explicit transition guard, skip-comment transition retry, and modal recovery helpers", async () => {
  const { registry, tasks, app } = makeApp();
  configureSources([
    { id: "src-gh", kind: "github-issues", label: "Acme Issues", repoRoot: repoDir, config: {} },
    {
      id: "src-jira",
      kind: "jira",
      label: "Acme Jira",
      repoRoot: repoDir,
      config: { queryVia: "local", site: "acme.atlassian.net", jql: "project = MC" },
    },
    {
      id: "src-acli",
      kind: "jira",
      label: "Acme ACLI Jira",
      repoRoot: repoDir,
      config: { queryVia: "acli", site: "acme.atlassian.net", jql: "project = MC" },
    },
  ]);
  process.env.JIRA_EMAIL = "ops@acme.invalid";
  process.env.JIRA_API_TOKEN = "jira-secret-token";
  const loopback = { host: "127.0.0.1:7317" };
  const loopbackJson = { ...loopback, "content-type": "application/json" };

  // 1. Dismissing recovery over HTTP requires the reviewed checkpointRevision and rejects stale
  //    windows with 409 + the latest recovery snapshot; completing a source-close-held task is 409.
  const tHeld = seedTask(registry, {
    id: "task-dismiss-rev-and-complete",
    source: { sourceId: "src-gh", externalId: "acme/demo#920", url: "https://github.com/acme/demo/issues/920" },
  });
  setGhScript({ close: "fail", error: "temporary failure" });
  const firstFail = await deleteTaskWithSourceClose(
    tHeld.id,
    { operationKey: "op-rev-check", reason: "Closing" },
    tasks,
    registry,
  );
  assert.equal(firstFail.ok, false);
  const firstRev = firstFail.recovery!.checkpointRevision;

  // Completing a backlog task held by sourceClose (with requireStopped=false) must be refused (409).
  const completeHeld = await app.request(`/api/tasks/${tHeld.id}/complete`, {
    method: "POST",
    headers: loopbackJson,
    body: JSON.stringify({ outcome: "force done", requireStopped: false }),
  });
  assert.equal(completeHeld.status, 409);
  assert.equal(getTask(tHeld.id)?.status, "backlog");

  // A second retry advances the checkpointRevision to a newer unknown outcome.
  setGhScript({ close: "fail", error: "HTTP 504: Gateway Timeout" });
  const secondFail = await deleteTaskWithSourceClose(
    tHeld.id,
    { operationKey: "op-rev-check", reason: "Closing" },
    tasks,
    registry,
  );
  assert.equal(secondFail.ok, false);
  const newerRev = secondFail.recovery!.checkpointRevision;
  assert.notEqual(newerRev, firstRev);

  const dismissMissingRev = await app.request(`/api/tasks/${tHeld.id}/source-close`, {
    method: "DELETE",
    headers: loopback,
  });
  assert.equal(dismissMissingRev.status, 409);
  const dismissStaleRev = await app.request(
    `/api/tasks/${tHeld.id}/source-close?recoveryRevision=${encodeURIComponent(firstRev)}`,
    { method: "DELETE", headers: loopback },
  );
  assert.equal(dismissStaleRev.status, 409);
  const staleBody = (await dismissStaleRev.json()) as { recovery?: TaskSourceCloseRecovery };
  assert.equal(staleBody.recovery?.checkpointRevision, newerRev);
  assert.ok(getTaskSourceDeleteClose(tHeld.id), "stale dismissal must keep newer checkpoint");

  const dismissCurrentRev = await app.request(
    `/api/tasks/${tHeld.id}/source-close?recoveryRevision=${encodeURIComponent(newerRev)}`,
    { method: "DELETE", headers: loopback },
  );
  assert.equal(dismissCurrentRev.status, 200);
  assert.equal(getTaskSourceDeleteClose(tHeld.id), null);
  setGhScript({});

  // 2. Jira REST inspection rejects HTTP 200 `{}` (missing status) as upstream_error while
  //    keeping a valid status with empty transitions supported.
  const tInspectStatus = seedTask(registry, {
    id: "task-jira-inspect-missing-status",
    source: { sourceId: "src-jira", externalId: "MC-921", url: "https://acme.atlassian.net/browse/MC-921" },
  });
  const missingStatusInspect = await withScriptedJiraRest([{ status: 200, body: {} }], () =>
    inspectTaskSourceClose(tInspectStatus),
  );
  assert.equal(missingStatusInspect.result.supported, false);
  assert.equal(missingStatusInspect.result.reasonCode, "upstream_error");

  const validEmptyTransitions = await withScriptedJiraRest(
    [
      {
        status: 200,
        body: { fields: { status: { name: "In Review", statusCategory: { key: "indeterminate" } } }, transitions: [] },
      },
    ],
    () => inspectTaskSourceClose(tInspectStatus),
  );
  assert.equal(validEmptyTransitions.result.supported, true);
  assert.equal(validEmptyTransitions.result.jira?.currentStatus, "In Review");
  assert.deepEqual(validEmptyTransitions.result.jira?.transitions, []);

  // 3. Explicit jiraTransitionId paired with jiraTargetStatus equal to live status must NOT
  //    shortcut to alreadyClosed on either Jira REST or Jira acli.
  const tMismatchRest = seedTask(registry, {
    id: "task-jira-mismatch-rest",
    source: { sourceId: "src-jira", externalId: "MC-922", url: "https://acme.atlassian.net/browse/MC-922" },
  });
  const mismatchRest = await withScriptedJiraRest(
    [
      {
        status: 200,
        body: {
          fields: { status: { name: "In Review", statusCategory: { key: "indeterminate" } } },
          transitions: [{ id: "41", name: "Close", to: { name: "Done", statusCategory: { key: "done" } } }],
        },
      },
    ],
    () =>
      deleteTaskWithSourceClose(
        tMismatchRest.id,
        { operationKey: "op-mismatch-rest", jiraTransitionId: "41", jiraTargetStatus: "In Review" },
        tasks,
        registry,
      ),
  );
  assert.equal(mismatchRest.result.ok, false);
  assert.equal(mismatchRest.sent.filter((s) => s.method === "POST").length, 0);
  assert.ok(getTask(tMismatchRest.id));

  const tMismatchAcli = seedTask(registry, {
    id: "task-jira-mismatch-acli",
    source: { sourceId: "src-acli", externalId: "MC-923", url: "https://acme.atlassian.net/browse/MC-923" },
  });
  setAcliState({
    site: "acme.atlassian.net",
    status: "In Review",
    statusCategory: "indeterminate",
    transitions: [{ id: "41", name: "Close", to: { name: "Done", statusCategory: { key: "done" } } }],
  });
  const mismatchAcli = await deleteTaskWithSourceClose(
    tMismatchAcli.id,
    { operationKey: "op-mismatch-acli", jiraTransitionId: "41", jiraTargetStatus: "In Review" },
    tasks,
    registry,
  );
  assert.equal(mismatchAcli.ok, false);
  assert.ok(getTask(tMismatchAcli.id));

  // 4. Jira `skip-comment` followed by a failing transition retains `commentState === "done"` so
  //    the next retry runs ONLY the transition and never re-posts the comment.
  const tSkipCommentFail = seedTask(registry, {
    id: "task-jira-skip-comment-then-fail",
    source: { sourceId: "src-jira", externalId: "MC-924", url: "https://acme.atlassian.net/browse/MC-924" },
  });
  const openIssue924: ScriptedReply = {
    status: 200,
    body: {
      fields: { status: { name: "In Review", statusCategory: { key: "indeterminate" } } },
      transitions: [{ id: "41", name: "Close", to: { name: "Done", statusCategory: { key: "done" } } }],
    },
  };
  const commentUnknown = await withScriptedJiraRest([openIssue924, { status: 504, body: "gateway timeout" }], () =>
    deleteTaskWithSourceClose(
      tSkipCommentFail.id,
      { operationKey: "op-skip-fail", jiraTransitionId: "41", jiraTargetStatus: "Done", reason: "Verified note" },
      tasks,
      registry,
    ),
  );
  assert.equal(commentUnknown.result.ok, false);
  assert.equal(commentUnknown.result.recovery?.commentState, "unknown");
  const commentUnknownRev = commentUnknown.result.recovery!.checkpointRevision;

  const skipThenFailClose = await withScriptedJiraRest(
    [openIssue924, openIssue924, { status: 400, body: { errorMessages: ["Transition blocked"] } }],
    () =>
      deleteTaskWithSourceClose(
        tSkipCommentFail.id,
        {
          operationKey: "op-skip-fail",
          jiraTransitionId: "41",
          jiraTargetStatus: "Done",
          recoveryAction: "skip-comment",
          recoveryRevision: commentUnknownRev,
        },
        tasks,
        registry,
      ),
  );
  assert.equal(skipThenFailClose.result.ok, false);
  assert.equal(skipThenFailClose.result.recovery?.commentState, "done");
  assert.equal(skipThenFailClose.result.recovery?.closeState, "failed");
  assert.equal(
    skipThenFailClose.sent.filter((s) => s.method === "POST" && s.url.includes("/comment")).length,
    0,
  );

  const retryAfterSkipFail = await withScriptedJiraRest(
    [openIssue924, openIssue924, { status: 204 }],
    () =>
      deleteTaskWithSourceClose(
        tSkipCommentFail.id,
        { operationKey: "op-skip-fail", jiraTransitionId: "41", jiraTargetStatus: "Done" },
        tasks,
        registry,
      ),
  );
  assert.equal(retryAfterSkipFail.result.ok, true);
  assert.equal(retryAfterSkipFail.result.commentPosted, true);
  assert.equal(
    retryAfterSkipFail.sent.filter((s) => s.method === "POST" && s.url.includes("/comment")).length,
    0,
    "retry after skip-comment + failed transition must never post a duplicate comment",
  );
  assert.equal(
    retryAfterSkipFail.sent.filter((s) => s.method === "POST" && s.url.includes("/transitions")).length,
    1,
  );
  assert.equal(getTask(tSkipCommentFail.id), undefined);

  // 5. Modal recovery helpers: GitHub local-delete-only recovery stays enabled when gh auth expired,
  //    and saved Jira transition ID is restored only when its live destination still matches.
  const noop = () => {};
  const localDeleteRecovery: TaskSourceCloseRecovery = {
    operationKey: "op-local-del-only",
    status: "failed",
    destinationLabel: "GitHub issue acme/demo#925",
    externalId: "acme/demo#925",
    externalUrl: "https://github.com/acme/demo/issues/925",
    providerKind: "github-issues",
    closeTarget: "not-planned",
    jiraTransitionId: null,
    reasonText: null,
    commentState: "skipped",
    closeState: "done",
    lastError: "Closed acme/demo#925 upstream, but deleting the local task failed: locked",
    lastDetail: "closed as not planned",
    attempts: 1,
    updatedAt: Date.now(),
    checkpointRevision: "op-local-del-only:1:100:done:skipped",
  };
  const localDeleteHtml = renderModal({
    task: tHeld,
    inspection: {
      taskId: tHeld.id,
      taskTitle: tHeld.title,
      sourceId: "src-gh",
      externalId: "acme/demo#925",
      externalUrl: "https://github.com/acme/demo/issues/925",
      sourceLabel: "Acme Issues",
      providerKind: "github-issues",
      providerLabel: "GitHub Issues",
      destinationLabel: "GitHub issue acme/demo#925",
      autoWritebackResolveEnabled: false,
      supported: false,
      reasonCode: "credentials_unavailable",
      unsupportedReason: "GitHub CLI is not authenticated for github.com",
      recovery: localDeleteRecovery,
    },
    loadingInspection: false,
    inspectionError: null,
    recovery: localDeleteRecovery,
    closeUpstream: true,
    githubCloseReason: "not-planned",
    jiraTransitionId: "",
    jiraTargetStatus: "",
    reason: "",
    busy: null,
    actionError: null,
    onCloseUpstreamChange: noop,
    onGithubCloseReasonChange: noop,
    onJiraTransitionIdChange: noop,
    onJiraTargetStatusChange: noop,
    onReasonChange: noop,
    onRecheck: noop,
    onDeleteLocalOnly: noop,
    onSubmitClose: noop,
    onDismissRecovery: noop,
    onClose: noop,
  });
  assert.match(localDeleteHtml, /<button[^>]*>Retry local delete<\/button>/);
  assert.doesNotMatch(localDeleteHtml, /disabled=""[^>]*>Retry local delete<\/button>/);

  assert.equal(
    matchingRecoveryJiraTransitionId(
      [{ id: "41", name: "Close", to: "In Progress", doneCategory: false }],
      { jiraTransitionId: "41", closeTarget: "Done" },
    ),
    "",
    "transition ID whose live destination drifted must not be auto-restored",
  );
  assert.equal(
    matchingRecoveryJiraTransitionId(
      [{ id: "41", name: "Close", to: "Done", doneCategory: true }],
      { jiraTransitionId: "41", closeTarget: "Done" },
    ),
    "41",
    "transition ID whose live destination still matches saved target restores cleanly",
  );
});
