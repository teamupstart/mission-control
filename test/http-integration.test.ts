import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import {
  FOREMAN_INSTRUCTIONS_CONFLICT_CODE,
  FOREMAN_INSTRUCTIONS_CONFLICT_MESSAGE,
  FOREMAN_INSTRUCTIONS_MAX_LENGTH,
} from "../src/shared/protocol.ts";
import type {
  ForemanInstructionsConflict,
  ForemanInstructionsView,
} from "../src/shared/protocol.ts";
import { seedGoal } from "./helpers/goal-seed.ts";

// Isolate the daemon's state dir (token + sqlite) BEFORE anything reads config.
// This is what proves the DRY refactor's single-source-of-truth runtime module:
// the token the daemon checks (config.ts -> shared/harness-runtime.mjs) must be
// the same one a client reads from the same MISSION_HOME. If those two drifted,
// every write below would 401.
process.env.MISSION_HOME = tempDir("mission-http-");

const {
  openDb,
  adoptInspectorPr,
  completeWorkCycle,
  consumePromptedGeneration,
  getQueueRow,
  loadInspectorComments,
  markWorkCycleActive,
  resolveInspectorFindings,
  updateInspectorPr,
  upsertInspectorComment,
} = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { normTty } = await import("../src/server/discovery/tty.ts");
const { getSdkSession, upsertSdkSession } = await import("../src/server/sdk/store.ts");
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { InspectorCommentStatus, Session, Task, WorkItem } from "../src/shared/types.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

openDb();
const TOKEN = ensureToken();

const registry = new Registry();
const reviews = new ReviewManager(registry);
const tasks = new TaskManager(registry);
const queues = new QueueManager(registry);
const app = buildApp({ registry, reviews, tasks, queues });

// Loopback host + the shared token are what the real dashboard and hook present.
const LOOPBACK = { host: "127.0.0.1:7317" };
const authed = { ...LOOPBACK, "content-type": "application/json", "x-harness-token": TOKEN };

/** A discovered claude session on tmux pane %3 - the join key the hook binds to. */
/**
 * A pane id no tmux server can resolve, for the cases that need a capture to FAIL.
 *
 * `%3` - what this fixture seeds by default - is an ordinary pane id, and pane ids are
 * global to a tmux server, so on any machine with tmux running it is very likely to name a
 * real pane belonging to a real shell. A test that assumed `%3` was absent therefore read
 * back a developer's actual terminal contents instead of the "no screen" it asserted, and
 * failed for reasons having nothing to do with the code under test. Non-numeric is the
 * robust choice rather than a big number: tmux's pane ids are `%<digits>`, so this one is
 * refused by the target parser itself ("can't find pane") and cannot come to exist.
 */
const UNRESOLVABLE_PANE = "%deadpane";

function seedSession(paneId = "%3"): void {
  const d: DiscoveredSession = {
    syntheticId: "sess-1",
    agent: "claude",
    name: "work",
    nameSource: "tmux",
    cwd: "/repo/app",
    gitBranch: "main",
    gitRoot: null,
    repoRoot: null,
    pid: 4242,
    tty: "ttys003",
    terminals: [mkMuxHandle({ session: "work", windowName: "w", windowIndex: 0, paneId })],
    startedAt: 0,
  };
  registry.applyDiscovery([d]);
}

async function sessions(): Promise<Session[]> {
  const res = await app.request("/api/sessions", { headers: LOOPBACK });
  assert.equal(res.status, 200);
  return (await res.json()) as Session[];
}

const pkgVersion = (
  JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as {
    version: string;
  }
).version;

test("normTty normalizes every discovery source's no-tty sentinels + strips /dev/", () => {
  // The consolidated normalizer (discovery/tty.ts) replaces three hand-rolled
  // copies. It must return null for the union of sentinels ps/tmux/wezterm emit.
  for (const empty of ["", "?", "??", "-", "  ", null, undefined]) {
    assert.equal(normTty(empty), null, `${JSON.stringify(empty)} should be no-tty`);
  }
  assert.equal(normTty("/dev/ttys028"), "ttys028");
  assert.equal(normTty("ttys003"), "ttys003");
  assert.equal(normTty("  /dev/ttys9  "), "ttys9");
});

test("/api/health surfaces the shared runtime identity + package version", async () => {
  const res = await app.request("/api/health", { headers: LOOPBACK });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    ok: boolean;
    service: string;
    version: string;
    capabilities: string[];
  };
  assert.equal(body.ok, true);
  assert.equal(body.service, "mission-control");
  assert.equal(body.version, pkgVersion);
  assert.deepEqual(body.capabilities, [
    "criterion-mapped-workflow-evidence-v1",
    "daemon-executable-environment-v1",
    "multiple-scout-reports-v1",
    "inbox-scout-reports-v1",
    "explicit-scout-files-v1",
    "workflow-coverage-mutations-v1",
    "tray-report-counts-v1",
    "inbox-figures",
    "workflow-evidence-replacements-v1",
    "workflow-text-withdrawals-v1",
  ]);
});

test("a hook event (correct token) binds to the session and drives its state", async () => {
  seedSession();
  // Fresh discovery: working, not yet instrumented.
  const before = (await sessions()).find((s) => s.id === "sess-1")!;
  assert.equal(before.instrumented, false);

  // PreToolUse -> working + a readable activity line, and marks it instrumented.
  const pre = await app.request("/hooks/PreToolUse", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" }, toolName: "Bash", cwd: "/repo/app" }),
  });
  assert.equal(pre.status, 204);
  let s = (await sessions()).find((x) => x.id === "sess-1")!;
  assert.equal(s.state, "working");
  assert.equal(s.activity, "running Bash");
  assert.equal(s.instrumented, true);

  // Stop -> idle. Proves the same env join key keeps flipping the live session.
  const stop = await app.request("/hooks/Stop", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" } }),
  });
  assert.equal(stop.status, 204);
  s = (await sessions()).find((x) => x.id === "sess-1")!;
  assert.equal(s.state, "idle");

  // Notification -> awaiting_input with the message surfaced.
  const notif = await app.request("/hooks/Notification", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" }, message: "grant file access" }),
  });
  assert.equal(notif.status, 204);
  s = (await sessions()).find((x) => x.id === "sess-1")!;
  assert.equal(s.state, "awaiting_input");
  assert.equal(s.activity, "grant file access");
});

test("a hook event with a wrong token is rejected and leaves state untouched", async () => {
  const before = (await sessions()).find((s) => s.id === "sess-1")!;
  const res = await app.request("/hooks/Stop", {
    method: "POST",
    headers: { ...LOOPBACK, "content-type": "application/json", "x-harness-token": "not-the-token" },
    body: JSON.stringify({ env: { tmuxPane: "%3" } }),
  });
  assert.equal(res.status, 401);
  const after = (await sessions()).find((s) => s.id === "sess-1")!;
  assert.equal(after.state, before.state); // unchanged - the spoofed event never applied
});

test("a statusLine reading (correct token) lands model / thinking / context on the card", async () => {
  seedSession();
  const res = await app.request("/statusline", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({
      env: { tmuxPane: "%3" },
      sessionId: "abc",
      model: { id: "claude-opus-4-8", displayName: "Opus" },
      contextWindow: { usedPercentage: 42, contextWindowSize: 200000, tokens: 84000 },
      effort: "xhigh",
      thinkingEnabled: true,
    }),
  });
  assert.equal(res.status, 204);
  const s = (await sessions()).find((x) => x.id === "sess-1")!;
  assert.equal(s.meta?.model, "Opus 4.8");
  assert.equal(s.meta?.thinkingLevel, "xhigh");
  assert.equal(s.meta?.contextPct, 42);
  assert.equal(s.meta?.source, "statusline");
});

test("a statusLine reading with a wrong token is rejected", async () => {
  const res = await app.request("/statusline", {
    method: "POST",
    headers: { ...LOOPBACK, "content-type": "application/json", "x-harness-token": "nope" },
    body: JSON.stringify({ env: { tmuxPane: "%3" }, model: { id: "claude-opus-4-8" } }),
  });
  assert.equal(res.status, 401);
});

test("an effort change waits for a passive freshness baseline", async () => {
  seedSession();
  registry.applyStatusLine({
    env: { tmuxPane: "%3" },
    cwd: null,
    sessionId: "baseline-wait",
    model: { id: "claude-opus-4-8", displayName: "Opus" },
    effort: "high",
  });
  const res = await app.request("/api/sessions/sess-1/effort", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ effort: "xhigh" }),
  });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /passive effort baseline is not ready/i);
  assert.equal(registry.getSession("sess-1")?.meta?.thinkingLevel, "high");
});

test("an effort request revalidates identity after parsing its body", async () => {
  const transcriptPath = join(process.env.MISSION_HOME!, "old-effort-session.jsonl");
  writeFileSync(transcriptPath, `${JSON.stringify({
    uuid: "old-effort",
    type: "user",
    message: { role: "user", content: "Set effort level to high" },
  })}\n`);
  seedSession();
  const bound = await app.request("/hooks/Stop", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({
      env: { tmuxPane: "%3" },
      sessionId: "old-effort-session",
      transcriptPath,
    }),
  });
  assert.equal(bound.status, 204);
  registry.applyStatusLine({
    env: { tmuxPane: "%3" },
    cwd: null,
    sessionId: "old-effort-session",
    model: { id: "claude-opus-4-8", displayName: "Opus" },
    effort: "high",
  });

  const bodyControl: { release?: () => void } = {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      bodyControl.release = () => {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ effort: "xhigh" })));
        controller.close();
      };
    },
  });
  const pending = app.request("/api/sessions/sess-1/effort", {
    method: "POST",
    headers: authed,
    body,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  registry.applyStatusLine({
    env: { tmuxPane: "%3" },
    cwd: null,
    sessionId: "new-effort-session",
    model: { id: "claude-opus-4-8", displayName: "Opus" },
    effort: "high",
  });
  bodyControl.release!();

  const res = await pending;
  assert.equal(res.status, 409);
  const result = (await res.json()) as { error: string };
  assert.match(result.error, /passive effort baseline is not ready/i);
  assert.equal(registry.getSession("sess-1")?.effortBaselineReady, false);
});

test("parseBody rejects a malformed write body with 400 (and never mutates)", async () => {
  // /api/tasks runs through the shared parseBody helper before any dispatch.
  const res = await app.request("/api/tasks", {
    method: "POST",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ intent: "" }), // missing repoRoot, empty intent
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /repoRoot|intent|expected string|Too small/i);

  const list = await app.request("/api/tasks", { headers: LOOPBACK });
  assert.deepEqual(await list.json(), []); // nothing was created
});

test("a hook carrying permission_mode surfaces it on the session", async () => {
  seedSession();
  const res = await app.request("/hooks/UserPromptSubmit", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" }, prompt: "go", permissionMode: "acceptEdits" }),
  });
  assert.equal(res.status, 204);
  const s = (await sessions()).find((x) => x.id === "sess-1")!;
  assert.equal(s.permissionMode, "acceptEdits");
});

test("a real hook POST captures the human's ask onto the session's goal", async () => {
  // End-to-end over the wire the hook actually uses: the body is the exact shape
  // hooks/harness-hook.mjs builds, through the real route, into the real registry and db.
  seedSession();
  const prompt = "add a Goal line to every session card";
  const res = await app.request("/hooks/UserPromptSubmit", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" }, prompt, sessionId: "agent-goal-1" }),
  });
  assert.equal(res.status, 204);
  assert.equal(registry.getGoal("sess-1")?.prompt, prompt);

  // A background task reporting in arrives on this SAME route and must not displace it.
  const noise = await app.request("/hooks/UserPromptSubmit", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({
      env: { tmuxPane: "%3" },
      sessionId: "agent-goal-1",
      prompt: "<task-notification>\n<task-id>z9</task-id>\n<status>completed</status>\n</task-notification>",
    }),
  });
  assert.equal(noise.status, 204);
  assert.equal(registry.getGoal("sess-1")?.prompt, prompt, "a task notification overwrote the ask");
});

test("cycling the permission mode is rejected for a menu-controlled harness", async () => {
  // Codex changes profiles through `/permissions`, so the Shift+Tab endpoint refuses
  // before shelling out while the named-mode endpoint remains available to the card.
  registry.applyDiscovery([
    {
      syntheticId: "cx-1",
      agent: "codex",
      name: "cx",
      nameSource: "tmux",
      cwd: "/repo/cx",
      gitBranch: "main",
      gitRoot: null,
      repoRoot: null,
      pid: 9191,
      tty: "ttys009",
      terminals: [mkMuxHandle({ session: "cx", windowName: "w", windowIndex: 0, paneId: "%9" })],
      startedAt: 0,
    },
  ]);
  const res = await app.request("/api/sessions/cx-1/mode/cycle", { method: "POST", headers: authed });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /Codex changes permission modes through its picker/);
});

test("cycling the permission mode of an unknown session is a 404", async () => {
  const res = await app.request("/api/sessions/nope/mode/cycle", { method: "POST", headers: authed });
  assert.equal(res.status, 404);
});

test("reset endpoints are wired: 404 for unknown session, real errors otherwise", async () => {
  // Unknown session id -> 404 on both the preview and the execute route.
  const missPreview = await app.request("/api/sessions/nope/reset/preview", { headers: LOOPBACK });
  assert.equal(missPreview.status, 404);
  const missReset = await app.request("/api/sessions/nope/reset", {
    method: "POST",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(missReset.status, 404);

  // A real session whose cwd ("/repo/app") isn't a git repo: preview resolves
  // (200) with ok:false, and the execute route surfaces the failure as a 500.
  const preview = await app.request("/api/sessions/sess-1/reset/preview", { headers: LOOPBACK });
  assert.equal(preview.status, 200);
  const pbody = (await preview.json()) as { ok: boolean; error: string | null };
  assert.equal(pbody.ok, false);
  assert.equal(pbody.error, "not a git repository");

  const reset = await app.request("/api/sessions/sess-1/reset", {
    method: "POST",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ clear: false }),
  });
  assert.equal(reset.status, 500);
  const rbody = (await reset.json()) as { ok: boolean; error: string | null };
  assert.equal(rbody.ok, false);
  assert.equal(rbody.error, "not a git repository");
});

test("rename: 404 unknown session, 400 invalid name, and it's wired to the action", async () => {
  // Unknown session id -> 404 (never reaches validation or a shell).
  const miss = await app.request("/api/sessions/nope/rename", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ name: "x" }),
  });
  assert.equal(miss.status, 404);

  // Seed a session backed by a tmux name no real tmux server has, so the wiring
  // test below can shell out to `tmux rename-session` without any risk of hitting
  // a session the user actually has open.
  registry.applyDiscovery([
    {
      syntheticId: "ren-1",
      agent: "claude",
      name: "harness-rename-src-xyzzy",
      nameSource: "tmux",
      cwd: "/repo/app",
      gitBranch: "main",
      gitRoot: null,
      repoRoot: null,
      pid: 5252,
      tty: "ttys055",
      terminals: [mkMuxHandle({ session: "harness-rename-src-xyzzy", windowName: "w", windowIndex: 0, paneId: "%55" })],
      startedAt: 0,
    },
  ]);

  // An empty body fails the zod schema (name min length) -> 400.
  const empty = await app.request("/api/sessions/ren-1/rename", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ name: "   " }),
  });
  // A blank name trims to empty: caught by validateSessionName as a 400.
  assert.equal(empty.status, 400);

  // A tmux-illegal name ('.') is refused before any shell runs -> 400, unchanged.
  const dotted = await app.request("/api/sessions/ren-1/rename", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ name: "a.b" }),
  });
  assert.equal(dotted.status, 400);
  const dbody = (await dotted.json()) as { ok: boolean; error: string };
  assert.match(dbody.error, /tmux session name/i);
  assert.equal((await sessions()).find((s) => s.id === "ren-1")!.name, "harness-rename-src-xyzzy");

  // A name a worktree-holding task still records is refused before any shell runs.
  // That task's Reclaim kills by name (`killHome(homeName)`), so
  // taking the name would aim it at this live agent. The rule needs task state, so
  // only the route can enforce it - hence the wiring check here.
  registry.upsertTask({
    id: "stale-xyzzy",
    workUnitId: null,
    title: "T",
    intent: "done, awaiting reclaim",
    kind: "ship",
    agent: "claude",
    priority: null,
    labels: [],
    dependencies: [],
    backlogRank: null,
    enabled: true,
    model: null,
    effort: null,
    advisorModel: null,
    personaId: null,
    workflowId: null,
    source: null,
    sourceParent: null,
    pipelineRun: null,
    repoRoot: "/repo",
    baseSha: null,
    extraRepos: [],
    worktreePath: "/wt/stale-xyzzy",
    branch: null,
    provider: null,
    worktreeLeaseId: null,
    homeName: "harness-rename-taken-xyzzy",
    terminalResourceId: null,
    sessionId: null,
    scheduleId: null,
    scheduleOccurrenceId: null,
    scheduledFor: null,
    status: "done",
    outcome: null,
    outcomeUrl: null,
    error: null,
    createdAt: 0,
    updatedAt: 0,
    dispatchedAt: null,
    automaticCleanup: null,
    completedAt: null,
  } satisfies Task);
  const taken = await app.request("/api/sessions/ren-1/rename", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ name: "harness-rename-taken-xyzzy" }),
  });
  assert.equal(taken.status, 400);
  const tbody = (await taken.json()) as { ok: boolean; error: string };
  assert.match(tbody.error, /another task still holds/i);
  assert.equal((await sessions()).find((s) => s.id === "ren-1")!.name, "harness-rename-src-xyzzy");

  // A valid name reaches the action, which shells `tmux rename-session -t
  // harness-rename-src-xyzzy ...`. No such session exists, so tmux errors and the
  // route surfaces it as a 500 - proving the route -> validate -> action path is
  // wired (the success path + optimistic echo are covered in rename.test.ts).
  const ok = await app.request("/api/sessions/ren-1/rename", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ name: "harness-rename-dst-xyzzy" }),
  });
  assert.equal(ok.status, 500);
  const okBody = (await ok.json()) as { ok: boolean; error: string };
  assert.equal(okBody.ok, false);
});

test("rename: an embedded session renames through the same route, with no pane at all", async () => {
  // The regression this covers end to end at the route layer: an SDK session has
  // `terminals: []` by construction, so the old pane gate answered 400 "this session has no
  // terminal pane to rename" for every dispatched card on the fleet. There is nothing to shell
  // to here, which is why this arm can assert the SUCCESS path the tmux one above cannot.
  //
  // BOTH halves are seeded, in the order the supervisor writes them: the durable row is where
  // the name actually goes, and the card is what the route looks the session up in. A card with
  // no row is a real state (a build with no supervisor) and it is a refusal, asserted below.
  upsertSdkSession({
    id: "sdk:ren-http",
    agent: "claude",
    agentSessionId: null,
    cwd: "/repo/app",
    taskId: null,
    model: null,
    effort: null,
    permissionMode: null,
    status: "running",
    turnInProgress: false,
  });
  registry.registerSdkSession({
    id: "sdk:ren-http",
    agent: "claude",
    name: "derived from its task",
    cwd: "/repo/app",
  });

  const renamed = await app.request("/api/sessions/sdk%3Aren-http/rename", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ name: "named by hand" }),
  });
  assert.equal(renamed.status, 200);
  assert.deepEqual(await renamed.json(), { ok: true });
  assert.equal(
    (await sessions()).find((s) => s.id === "sdk:ren-http")!.name,
    "named by hand",
    "the registry echoed it onto the card rather than waiting for a poll",
  );

  // A blank name is still a 400, and the characters tmux reserves as separators are ordinary
  // display text here - there is no target spec for them to break.
  const blank = await app.request("/api/sessions/sdk%3Aren-http/rename", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ name: "   " }),
  });
  assert.equal(blank.status, 400);

  const punctuated = await app.request("/api/sessions/sdk%3Aren-http/rename", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ name: "fix: the a.b parser" }),
  });
  assert.equal(punctuated.status, 200);
  assert.equal(
    (await sessions()).find((s) => s.id === "sdk:ren-http")!.name,
    "fix: the a.b parser",
  );

  // The name is on the ROW, which is the whole reason this works: it is what a daemon restart
  // reads back, so the rename outlives the process rather than living in the registry's memory.
  assert.equal(getSdkSession("sdk:ren-http")?.displayName, "fix: the a.b parser");
});

test("rename: an embedded card with no durable row is a 500, not a rename that vanishes", async () => {
  // A card the registry knows and the store does not. The optimistic echo would happily show
  // the new name, so the route has to refuse instead of reporting a rename the next restart
  // silently undoes.
  registry.registerSdkSession({
    id: "sdk:ren-rowless",
    agent: "claude",
    name: "no row behind me",
    cwd: "/repo/app",
  });

  const r = await app.request("/api/sessions/sdk%3Aren-rowless/rename", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ name: "wishful" }),
  });
  assert.equal(r.status, 500);
  assert.equal((await r.json() as { ok: boolean }).ok, false);
  assert.equal(
    (await sessions()).find((s) => s.id === "sdk:ren-rowless")!.name,
    "no row behind me",
    "a refused rename leaves the card alone",
  );
});

// ---- Foreman session work queues ----

const jsonHeaders = { ...LOOPBACK, "content-type": "application/json" };

async function addItem(intent: string): Promise<{ id: string; revision: number }> {
  const res = await app.request("/api/sessions/sess-1/queue", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ intent }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as { id: string; revision: number };
}

test("queue CRUD round-trips: add, read back, and remove", async () => {
  seedSession();
  const item = await addItem("add the retry");

  const read = await app.request("/api/sessions/sess-1/queue", { headers: LOOPBACK });
  const queue = (await read.json()) as { items: Array<{ id: string; intent: string }> };
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0]?.intent, "add the retry");

  const del = await app.request(`/api/sessions/sess-1/queue/${item.id}`, {
    method: "DELETE",
    headers: LOOPBACK,
  });
  assert.equal(del.status, 200);
  const after = await app.request("/api/sessions/sess-1/queue", { headers: LOOPBACK });
  const empty = (await after.json()) as { items: unknown[] };
  assert.equal(empty.items.length, 0);
});

test("the queue is denormalized onto the session card", async () => {
  seedSession();
  const item = await addItem("something to do");
  const s = (await sessions()).find((x) => x.id === "sess-1")!;
  assert.equal(s.queue?.openCount, 1);
  assert.equal(s.queue?.totalCount, 1);
  await app.request(`/api/sessions/sess-1/queue/${item.id}`, { method: "DELETE", headers: LOOPBACK });
});

test("editing an item requires a matching revision (CAS), and bumps it", async () => {
  seedSession();
  const item = await addItem("first draft");

  const ok = await app.request(`/api/sessions/sess-1/queue/${item.id}`, {
    method: "PATCH",
    headers: jsonHeaders,
    body: JSON.stringify({ intent: "second draft", revision: item.revision }),
  });
  assert.equal(ok.status, 200);
  const updated = (await ok.json()) as { intent: string; revision: number };
  assert.equal(updated.intent, "second draft");
  assert.equal(updated.revision, item.revision + 1);

  // The same (now stale) revision must not apply twice.
  const stale = await app.request(`/api/sessions/sess-1/queue/${item.id}`, {
    method: "PATCH",
    headers: jsonHeaders,
    body: JSON.stringify({ intent: "third draft", revision: item.revision }),
  });
  assert.equal(stale.status, 409);

  await app.request(`/api/sessions/sess-1/queue/${item.id}`, { method: "DELETE", headers: LOOPBACK });
});

test("editing an item Foreman already sent is a 409, not a silent no-op", async () => {
  // Without this the UI would happily let someone edit an item that is already
  // typed into a pane, and report success.
  seedSession();
  const item = await addItem("in flight already");
  const sent = await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "in_progress" }),
  });
  assert.equal(sent.status, 200);

  const res = await app.request(`/api/sessions/sess-1/queue/${item.id}`, {
    method: "PATCH",
    headers: jsonHeaders,
    body: JSON.stringify({ intent: "too late", revision: item.revision }),
  });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /in_progress/);

  // ...and removing it is refused too - the agent is working on it right now.
  const del = await app.request(`/api/sessions/sess-1/queue/${item.id}`, {
    method: "DELETE",
    headers: LOOPBACK,
  });
  assert.equal(del.status, 409);

  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "cancelled" }),
  });
  await app.request(`/api/sessions/sess-1/queue/${item.id}`, { method: "DELETE", headers: LOOPBACK });
});

test("reorder persists the authored order", async () => {
  seedSession();
  const a = await addItem("alpha");
  const b = await addItem("bravo");
  const c = await addItem("charlie");

  const res = await app.request("/api/sessions/sess-1/queue/order", {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ ids: [c.id, a.id, b.id] }),
  });
  assert.equal(res.status, 200);

  const read = await app.request("/api/sessions/sess-1/queue", { headers: LOOPBACK });
  const queue = (await read.json()) as { items: Array<{ intent: string }> };
  assert.deepEqual(
    queue.items.map((i) => i.intent),
    ["charlie", "alpha", "bravo"],
  );

  for (const i of [a, b, c]) {
    await app.request(`/api/sessions/sess-1/queue/${i.id}`, { method: "DELETE", headers: LOOPBACK });
  }
});

test("approve clears a proposed item, and is refused for anything else", async () => {
  seedSession();
  const item = await addItem("needs an OK");

  // A `queued` item was never drafted, so there is nothing to approve.
  const early = await app.request(`/api/sessions/sess-1/queue/${item.id}/approve`, {
    method: "POST",
    headers: LOOPBACK,
  });
  assert.equal(early.status, 409);

  // `proposed` with no drafted text is not an approvable item either: Approve means
  // "type THIS", so with nothing to read there is nothing to consent to. The window
  // is real - a fix round parks the item at `proposed` and the draft is written in
  // the same breath, but only a server that enforces this can't be raced by a card.
  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "proposed" }),
  });
  const draftless = await app.request(`/api/sessions/sess-1/queue/${item.id}/approve`, {
    method: "POST",
    headers: LOOPBACK,
  });
  assert.equal(draftless.status, 409, "a proposed item with no draft can't be approved");

  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "proposed", proposedPayload: "needs an OK" }),
  });
  const ok = await app.request(`/api/sessions/sess-1/queue/${item.id}/approve`, {
    method: "POST",
    headers: LOOPBACK,
  });
  assert.equal(ok.status, 200);

  const read = await app.request("/api/sessions/sess-1/queue", { headers: LOOPBACK });
  const queue = (await read.json()) as { items: Array<{ approvedAt: number | null }> };
  assert.ok(queue.items[0]?.approvedAt, "approve records consent");

  await app.request(`/api/sessions/sess-1/queue/${item.id}`, { method: "DELETE", headers: LOOPBACK });
});

test("a queue is not orphaned while its session is still inside the exit linger", async () => {
  // `exited` is PROVISIONAL: applyDiscovery marks any session missing from a single
  // sweep as exited and only evicts it 8s later, cancelling that timer if it comes
  // back. Reading the state as "gone" ignores the very guard the linger provides.
  //
  // The cost of getting this wrong is unrecoverable: one hiccuping `ps` sweep marks
  // every session exited, and the worker's orphan sweep - which runs several times
  // a second - escalates every in-flight item across the sessions. The next poll un-marks
  // the sessions, but escalation is terminal and has no undo.
  //
  // This drives /api/queues?orphaned=1, which IS what the worker's sweep calls.
  seedSession();
  const item = await addItem("add the retry");
  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "in_progress" }),
  });

  const orphaned = async (): Promise<string[]> => {
    const r = await app.request("/api/queues?orphaned=1", { headers: LOOPBACK });
    return ((await r.json()) as Array<{ noteKey: string }>).map((q) => q.noteKey);
  };

  assert.deepEqual(await orphaned(), [], "a live session's queue is never orphaned");

  // One sweep misses the session: it's marked exited, and the 8s eviction is armed.
  registry.applyDiscovery([]);
  assert.deepEqual(
    await orphaned(),
    [],
    "a single missed poll must not hand an in-flight item to the orphan sweep",
  );

  // The session reappears on the next poll, which cancels the eviction - and also
  // stops that timer from firing into later tests.
  seedSession();
  assert.deepEqual(await orphaned(), []);

  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "cancelled" }),
  });
  await app.request(`/api/sessions/sess-1/queue/${item.id}`, { method: "DELETE", headers: LOOPBACK });
});

test("a fix round keeps round 0's scope - the agent that COMMITS isn't punished for it", async () => {
  // The item's evidence is its CUMULATIVE work, because that's what the verifier is
  // asked: the prompt hands it the original intent and asks whether that intent was
  // satisfied. Re-anchoring on every send made that question unanswerable, and only
  // for agents that commit - which is to say, it punished the good citizen.
  //
  // Trace the real thing: round 0 is delivered at abc1234; the agent implements the
  // feature AND commits, so HEAD becomes def5678; verify raises one blocking gap and
  // round 1 is sent. Re-anchoring round 1 to def5678 would scope the diff to the fix
  // alone and move the transcript window past the work that satisfied the intent - so
  // the verifier, asked "was the intent satisfied?", would honestly answer no, mint
  // fresh gaps for work already done, and ride the round budget to escalation.
  //
  // A non-committing agent never moves HEAD, so the bug was invisible to it. This
  // drives the real route -> QueueManager -> registry -> db, because the re-anchor
  // lived in the write itself and a fake markSent could never have shown it.
  seedSession();
  const item = await addItem("add the retry");

  const send = async (baseSha: string, transcriptAnchor: number) => {
    await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ state: "sending" }),
    });
    const r = await app.request(`/api/sessions/sess-1/queue/${item.id}/sent`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ baseSha, transcriptAnchor }),
    });
    assert.equal(r.status, 200);
    return (await r.json()) as { baseSha: string | null; transcriptAnchor: number | null };
  };

  // Round 0: delivered at abc1234, with the transcript ending at byte 100.
  const round0 = await send("abc1234", 100);
  assert.equal(round0.baseSha, "abc1234");
  assert.equal(round0.transcriptAnchor, 100);

  // The agent works, COMMITS (HEAD moves to def5678), and the transcript grows.
  // Verify finds a gap, so round 1 goes out - captured at the NEW head.
  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "in_progress" }),
  });
  const round1 = await send("def5678", 9_000);

  assert.equal(round0.baseSha, "abc1234");
  assert.equal(
    round1.baseSha,
    "abc1234",
    "round 1 must still be judged against round 0's base, or the committed work vanishes from the diff",
  );
  assert.equal(
    round1.transcriptAnchor,
    100,
    "and against round 0's transcript anchor, or the work vanishes from the window too",
  );

  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "verified" }),
  });
  await app.request(`/api/sessions/sess-1/queue/${item.id}`, { method: "DELETE", headers: LOOPBACK });
});

test("an item write moves the queue's updatedAt, so an open panel learns about a draft", async () => {
  // The card's summary is a compact projection - counts and the in-flight state -
  // and the panel refetches off it. `queued -> proposed` moves NONE of those:
  // `proposed` is neither in-flight nor terminal, so openCount and inFlightState
  // both sit still and the summary comes out byte-identical. In dry-run - the
  // DEFAULT mode - that meant a round-0 draft never appeared, and since Approve is
  // the only thing that advances a dry-run queue, the whole batch wedged until the
  // human happened to collapse and re-expand the card.
  //
  // Timestamping the queue row on any item write is what makes "an item changed"
  // observable without teaching the summary every state.
  seedSession();
  const item = await addItem("add the retry");

  const summary = async () => {
    const s = (await sessions()).find((x) => x.id === "sess-1");
    return s?.queue ?? null;
  };

  const before = await summary();
  assert.ok(before, "the card carries a queue summary");

  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "proposed", proposedPayload: "add the retry" }),
  });

  const after = await summary();
  assert.equal(after?.openCount, before?.openCount, "the counts genuinely don't move…");
  assert.equal(after?.inFlightState, before?.inFlightState, "…and neither does the in-flight state");
  assert.ok(
    (after?.updatedAt ?? 0) > (before?.updatedAt ?? 0),
    "so updatedAt must move, or the panel never refetches and the draft is invisible",
  );

  await app.request(`/api/sessions/sess-1/queue/${item.id}`, { method: "DELETE", headers: LOOPBACK });
});

test("a drafted item stores the exact text Approve consents to, and drops it on send", async () => {
  // From round 1 the drafted payload is the rendered FIX PROMPT, not the item's
  // intent - so if it isn't stored and shown, Approve is consent to text the human
  // never read. It has to survive the round trip, and it has to disappear the
  // moment the item stops being a draft, or the card advertises a prompt Foreman
  // is no longer about to type.
  seedSession();
  const item = await addItem("add the retry");
  const draft = "Foreman reviewed the work you just finished and found it incomplete. …";

  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "proposed", round: 1, proposedPayload: draft }),
  });

  const read = async () => {
    const r = await app.request("/api/sessions/sess-1/queue", { headers: LOOPBACK });
    const q = (await r.json()) as { items: Array<{ id: string; proposedPayload: string | null }> };
    return q.items.find((i) => i.id === item.id);
  };

  assert.equal((await read())?.proposedPayload, draft, "the draft survives the round trip");

  // Leaving `proposed` clears it - here, the send the human approved.
  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "sending" }),
  });
  assert.equal((await read())?.proposedPayload, null, "a draft belongs to `proposed` and nothing else");

  // Terminalize before removing: an in-flight item is deliberately un-removable
  // (it's already typed into a pane), so a bare DELETE here would be refused and
  // silently leave it holding the single-flight index for every later test.
  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "cancelled" }),
  });
  await app.request(`/api/sessions/sess-1/queue/${item.id}`, { method: "DELETE", headers: LOOPBACK });
});

test("editing a drafted item drops the draft it invalidated, along with the approval", async () => {
  // The human approved the OLD text; the edit makes both the consent and the
  // drafted prompt stale, and a card still showing the old draft would be lying
  // about what Approve would send.
  seedSession();
  const item = await addItem("add the retry");
  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "proposed", proposedPayload: "add the retry" }),
  });
  await app.request(`/api/sessions/sess-1/queue/${item.id}/approve`, { method: "POST", headers: LOOPBACK });

  const r = await app.request("/api/sessions/sess-1/queue", { headers: LOOPBACK });
  const before = ((await r.json()) as { items: Array<{ id: string; revision: number }> }).items.find(
    (i) => i.id === item.id,
  )!;

  const edited = await app.request(`/api/sessions/sess-1/queue/${item.id}`, {
    method: "PATCH",
    headers: jsonHeaders,
    body: JSON.stringify({ intent: "add the retry AND a test", revision: before.revision }),
  });
  assert.equal(edited.status, 200);

  const after = await app.request("/api/sessions/sess-1/queue", { headers: LOOPBACK });
  const item2 = ((await after.json()) as {
    items: Array<{ id: string; approvedAt: number | null; proposedPayload: string | null }>;
  }).items.find((i) => i.id === item.id);
  assert.equal(item2?.approvedAt, null, "the edit spends the approval");
  assert.equal(item2?.proposedPayload, null, "and the draft it consented to");

  await app.request(`/api/sessions/sess-1/queue/${item.id}`, { method: "DELETE", headers: LOOPBACK });
});

test("adding to a drained queue re-arms the wrap-up ask", async () => {
  // Without this the SECOND drain is silent and the human waits forever for a
  // question that already fired once.
  seedSession();
  const first = await addItem("do a thing");
  await app.request(`/api/sessions/sess-1/queue/${first.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "verified" }),
  });
  const asked = await app.request("/api/sessions/sess-1/queue/wrapup/asked", {
    method: "POST",
    headers: LOOPBACK,
  });
  assert.equal(asked.status, 200);
  assert.ok(((await asked.json()) as { wrapupAskedAt: number | null }).wrapupAskedAt);

  const second = await addItem("and another");
  const read = await app.request("/api/sessions/sess-1/queue", { headers: LOOPBACK });
  const queue = (await read.json()) as { wrapupAskedAt: number | null };
  assert.equal(queue.wrapupAskedAt, null, "new work re-arms the ask");

  for (const i of [first, second]) {
    await app.request(`/api/sessions/sess-1/queue/${i.id}`, { method: "DELETE", headers: LOOPBACK });
  }
});

test("the drain ask can be raised on a session that has NO queue items", async () => {
  // The `prompted` trigger's whole premise is a session with no work queue, and the
  // Ship it? card it raises renders off `wrapupAskedAt` on the queue ROW. This endpoint
  // used to 404 without a row, which would have made the trigger verify the work,
  // decide to ask, and then silently drop the question.
  seedSession();
  const asked = await app.request("/api/sessions/sess-1/queue/wrapup/asked", {
    method: "POST",
    headers: LOOPBACK,
  });
  assert.equal(asked.status, 200);
  const queue = (await asked.json()) as { wrapupAskedAt: number | null; items: unknown[] };
  assert.ok(queue.wrapupAskedAt, "the ask has somewhere to live");
  assert.deepEqual(queue.items, [], "and creating that row invented no work");
});

test("a prompted ask clears a PREVIOUS episode's answer; the drain ask never does", async () => {
  // The card renders only on `wrapupAskedAt !== null && wrapupAnswer === null`, and an
  // answer is cleared nowhere else but a new queue item. So a second prompted episode
  // landing on a row that already carries an answer - its own earlier auto-send, or a
  // human's drain answer - would be stamped and then invisibly swallowed, with
  // `promptedGoal` already retiring the episode so nothing ever asks again.
  seedSession();
  await app.request("/api/sessions/sess-1/queue/wrapup", {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ answer: "ship directly" }),
  });

  // The drain path sends no body, and must leave the answer it just collected alone.
  const drain = await app.request("/api/sessions/sess-1/queue/wrapup/asked", {
    method: "POST",
    headers: LOOPBACK,
  });
  assert.equal(
    ((await drain.json()) as { wrapupAnswer: string | null }).wrapupAnswer,
    "ship directly",
    "the drain ask must not clobber the answer to the ask it is raising",
  );

  const prompted = await app.request("/api/sessions/sess-1/queue/wrapup/asked", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ clearAnswer: true }),
  });
  assert.equal(prompted.status, 200);
  const q = (await prompted.json()) as { wrapupAskedAt: number | null; wrapupAnswer: string | null };
  assert.ok(q.wrapupAskedAt, "the new question is stamped");
  assert.equal(q.wrapupAnswer, null, "and the stale answer went with it, so the card renders");
});

test("the prompted endpoint consumes exact work-cycle generations and raises its ask atomically", async () => {
  seedSession();
  const agentSessionId = "agent-prompted-generation";
  const goal = "preserve the existing Manual workflow binding";
  const prompt = await app.request("/hooks/UserPromptSubmit", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" }, sessionId: agentSessionId, prompt: goal }),
  });
  assert.equal(prompt.status, 204);
  seedGoal(registry, "sess-1", {
    prompt: goal,
    text: goal,
    objective: goal,
    focus: goal,
    relationship: "initial",
    rationale: "Initial objective",
    objectiveVersion: 1,
    promptRevision: 1,
    resolvedPromptRevision: 1,
    pendingPrompts: [],
    source: "heuristic",
  }, Date.now());
  const stop = await app.request("/hooks/Stop", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" }, sessionId: agentSessionId }),
  });
  assert.equal(stop.status, 204);

  const first = registry.getSession("sess-1")!;
  const currentGoal = registry.getGoal("sess-1")!;
  assert.equal(first.workCycle?.generation, 1);
  const expectedIntent = {
    objective: currentGoal.objective,
    objectiveVersion: currentGoal.objectiveVersion,
    promptRevision: currentGoal.promptRevision,
    episodeKey: `intent:${currentGoal.objectiveVersion}:${currentGoal.promptRevision}`,
  };
  const logicalKey = first.workCycle!.logicalKey;

  const consumed = await app.request("/api/sessions/sess-1/queue/wrapup/prompted", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ logicalKey, generation: 1, expectedIntent }),
  });
  assert.equal(consumed.status, 200);
  const firstQueue = (await consumed.json()) as {
    promptedConsumedGeneration: number | null;
    promptedGoal: string | null;
    wrapupAskedAt: number | null;
  };
  assert.equal(firstQueue.promptedConsumedGeneration, 1);
  assert.equal(firstQueue.promptedGoal, null, "new writes do not use the legacy fallback");

  const duplicate = await app.request("/api/sessions/sess-1/queue/wrapup/prompted", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ logicalKey, generation: 1, expectedIntent }),
  });
  assert.equal(duplicate.status, 409, "one completed generation can be consumed only once");

  // A later work start invalidates the old result before that work has completed.
  const work = await app.request("/hooks/PreToolUse", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" }, sessionId: agentSessionId, toolName: "Bash" }),
  });
  assert.equal(work.status, 204);
  const stale = await app.request("/api/sessions/sess-1/queue/wrapup/prompted", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ logicalKey, generation: 1, expectedIntent }),
  });
  assert.equal(stale.status, 409, "a stale verifier result cannot consume across active work");

  const secondStop = await app.request("/hooks/Stop", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" }, sessionId: agentSessionId }),
  });
  assert.equal(secondStop.status, 204);
  await app.request("/api/sessions/sess-1/queue/wrapup", {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ answer: "ship directly" }),
  });

  const res = await app.request("/api/sessions/sess-1/queue/wrapup/prompted", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ logicalKey, generation: 2, expectedIntent, ask: true }),
  });
  assert.equal(res.status, 200);
  const queue = (await res.json()) as {
    promptedConsumedGeneration: number | null;
    wrapupAskedAt: number | null;
    wrapupAnswer: string | null;
  };
  assert.equal(queue.promptedConsumedGeneration, 2);
  assert.ok(queue.wrapupAskedAt, "the Ship it? card is raised with the generation consume");
  assert.equal(queue.wrapupAnswer, null, "the previous generation's answer cannot hide the new card");
});

test("an undelivered direct handoff is corrected over its own route, and only that transition", async () => {
  seedSession();
  const agentSessionId = "agent-prompted-undelivered";
  const goal = "ship the retry directly";
  const prompt = await app.request("/hooks/UserPromptSubmit", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" }, sessionId: agentSessionId, prompt: goal }),
  });
  assert.equal(prompt.status, 204);
  seedGoal(registry, "sess-1", {
    prompt: goal,
    text: goal,
    objective: goal,
    focus: goal,
    relationship: "initial",
    rationale: "Initial objective",
    objectiveVersion: 1,
    promptRevision: 1,
    resolvedPromptRevision: 1,
    pendingPrompts: [],
    source: "heuristic",
  }, Date.now());
  const stop = await app.request("/hooks/Stop", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" }, sessionId: agentSessionId }),
  });
  assert.equal(stop.status, 204);

  const session = registry.getSession("sess-1")!;
  const currentGoal = registry.getGoal("sess-1")!;
  const logicalKey = session.workCycle!.logicalKey;
  const expectedIntent = {
    objective: currentGoal.objective,
    objectiveVersion: currentGoal.objectiveVersion,
    promptRevision: currentGoal.promptRevision,
    episodeKey: `intent:${currentGoal.objectiveVersion}:${currentGoal.promptRevision}`,
  };

  // Nothing to correct yet: the route can only ever narrow a handoff that exists.
  const early = await app.request("/api/sessions/sess-1/queue/wrapup/prompted/undelivered", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ logicalKey, generation: 1 }),
  });
  assert.equal(early.status, 409, "a correction cannot create a decision nothing decided");

  const consumed = await app.request("/api/sessions/sess-1/queue/wrapup/prompted", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      logicalKey,
      generation: 1,
      expectedIntent,
      directHandoff: "direct-ship",
      decision: { outcome: "direct_handoff", summary: "typing the shipping instruction", gaps: [] },
    }),
  });
  assert.equal(consumed.status, 200);
  const marked = (await consumed.json()) as { promptedDecision: { outcome: string } | null };
  assert.equal(marked.promptedDecision?.outcome, "direct_handoff");

  const wrongGeneration = await app.request("/api/sessions/sess-1/queue/wrapup/prompted/undelivered", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ logicalKey, generation: 2 }),
  });
  assert.equal(wrongGeneration.status, 409, "only the generation that recorded it may correct it");

  const corrected = await app.request("/api/sessions/sess-1/queue/wrapup/prompted/undelivered", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ logicalKey, generation: 1 }),
  });
  assert.equal(corrected.status, 200);
  const queue = (await corrected.json()) as {
    promptedConsumedGeneration: number | null;
    promptedDecision: { outcome: string; summary: string } | null;
    promptedDirectHandoff: { kind: string } | null;
  };
  assert.equal(queue.promptedDecision?.outcome, "direct_handoff_undelivered");
  assert.equal(queue.promptedDecision?.summary, "typing the shipping instruction");
  // The generation stays consumed and the latch stays latched: the correction tells the
  // truth about a delivery, it does not re-arm the trigger that would type it again.
  assert.equal(queue.promptedConsumedGeneration, 1);
  assert.equal(queue.promptedDirectHandoff?.kind, "direct-ship");

  const again = await app.request("/api/sessions/sess-1/queue/wrapup/prompted/undelivered", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ logicalKey, generation: 1 }),
  });
  assert.equal(again.status, 409, "the correction is idempotent, so a best-effort retry is safe");
});

test("only an answer naming the current direct handoff can record its recovery receipt", async () => {
  seedSession();
  const key = "agent-wrapup-answer-replay";
  const bound = await app.request("/hooks/UserPromptSubmit", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" }, sessionId: key, prompt: "Finish the task" }),
  });
  assert.equal(bound.status, 204);
  const now = Date.now();
  const answer = (body: object) => app.request("/api/sessions/sess-1/queue/wrapup", {
    method: "PUT", headers: jsonHeaders, body: JSON.stringify(body),
  });
  const handoff = (generation: number) => ({ logicalKey: key, generation });
  for (const generation of [1, 2]) {
    markWorkCycleActive(key, now - 5);
    completeWorkCycle(key, now - 5, now - 5);
    assert.equal(consumePromptedGeneration({
      noteKey: key, generation, sessionCwd: "/repo/app", ask: false,
      directHandoff: { kind: "direct-ship", episodeKey: `episode-${generation}` },
      decision: { outcome: "direct_handoff", summary: "Done.", gaps: [] },
      now: now - 1,
    }), true);
    if (generation === 1) {
      assert.equal((await answer({ answer: "First handoff", expectedDirectHandoff: handoff(1) })).status, 200);
      assert.ok((getQueueRow(key)?.directHandoffDeliveredAt ?? 0) >= now);
    }
  }
  assert.equal(getQueueRow(key)?.directHandoffDeliveredAt, null, "a new decision retires the previous receipt");

  assert.equal((await answer({ answer: "Old card answer" })).status, 200);
  assert.equal(getQueueRow(key)?.wrapupAnswer, "Old card answer", "existing card clients can still save");
  assert.equal(getQueueRow(key)?.directHandoffDeliveredAt, null, "a card replay cannot confirm a direct handoff");

  for (const expectedDirectHandoff of [
    handoff(1),
    { logicalKey: "other-conversation", generation: 2 },
  ]) {
    assert.equal((await answer({ answer: "Stale handoff", expectedDirectHandoff })).status, 409);
  }
  assert.equal(getQueueRow(key)?.wrapupAnswer, "Old card answer");
  assert.equal(getQueueRow(key)?.directHandoffDeliveredAt, null);

  assert.equal((await answer({
    answer: "Current handoff",
    expectedDirectHandoff: handoff(2),
  })).status, 200);
  assert.equal(getQueueRow(key)?.wrapupAnswer, "Current handoff");
  assert.ok((getQueueRow(key)?.directHandoffDeliveredAt ?? 0) >= now);

  queues.markWrapupAsked(key, Date.now(), { clearAnswer: true });
  assert.equal((await answer({ answer: "Current handoff", expectedDirectHandoff: handoff(2) })).status, 409);
  assert.equal(getQueueRow(key)?.wrapupAnswer, null, "a later ask stays open after a delayed receipt");
});

test("a second in-flight item is refused with a clean 409, not a raw 500", async () => {
  // The single-flight index is the enforcement and must stay that way - but the
  // raw ERR_SQLITE_ERROR escaping the route meant the daemon logged a stack trace
  // and answered an opaque 500, so a caller couldn't tell "you broke the
  // invariant" from "the daemon fell over".
  seedSession();
  const a = await addItem("first");
  const b = await addItem("second");
  const first = await app.request(`/api/sessions/sess-1/queue/${a.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "in_progress" }),
  });
  assert.equal(first.status, 200);

  const second = await app.request(`/api/sessions/sess-1/queue/${b.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "sending" }),
  });
  assert.equal(second.status, 409);
  assert.match(((await second.json()) as { error: string }).error, /already in flight/);

  // And the invariant actually held - the refusal wasn't cosmetic.
  const read = await app.request("/api/sessions/sess-1/queue", { headers: LOOPBACK });
  const queue = (await read.json()) as { items: Array<{ state: string }> };
  const inFlight = queue.items.filter((i) =>
    ["sending", "awaiting_pickup", "in_progress", "verifying"].includes(i.state),
  );
  assert.equal(inFlight.length, 1);

  for (const i of [a, b]) {
    await app.request(`/api/sessions/sess-1/queue/${i.id}/state`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ state: "cancelled" }),
    });
    await app.request(`/api/sessions/sess-1/queue/${i.id}`, { method: "DELETE", headers: LOOPBACK });
  }
});

test("the leased heartbeat makes exactly one worker the leader", async () => {
  const first = await app.request("/api/foreman/heartbeat", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ workerId: "worker-a" }),
  });
  assert.equal(first.status, 200);
  assert.equal(((await first.json()) as { leader: boolean }).leader, true);

  // A second worker must NOT get the lease - this is the whole point: two workers
  // would double-send a work instruction into a live agent.
  const second = await app.request("/api/foreman/heartbeat", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ workerId: "worker-b" }),
  });
  const b = (await second.json()) as { leader: boolean; holder: string };
  assert.equal(b.leader, false);
  assert.equal(b.holder, "worker-a");

  // The leader renewing is still the leader.
  const renew = await app.request("/api/foreman/heartbeat", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ workerId: "worker-a" }),
  });
  assert.equal(((await renew.json()) as { leader: boolean }).leader, true);
});

test("releasing the lease lets the standby take over at once", async () => {
  await app.request("/api/foreman/heartbeat", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ workerId: "worker-a" }),
  });
  const rel = await app.request("/api/foreman/heartbeat/release", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ workerId: "worker-a" }),
  });
  assert.equal(rel.status, 204);

  const taken = await app.request("/api/foreman/heartbeat", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ workerId: "worker-b" }),
  });
  assert.equal(((await taken.json()) as { leader: boolean }).leader, true);
});

test("foremanStatus reports running only while a leader's lease is live", async () => {
  await app.request("/api/foreman/heartbeat/release", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ workerId: "worker-b" }),
  });
  const off = await app.request("/api/foreman/status", { headers: LOOPBACK });
  const offBody = (await off.json()) as Record<string, unknown>;
  assert.equal(offBody.running, false);
  assert.equal(offBody.instructionsSource, "builtin");
  for (const documentKey of ["text", "defaultText", "etag"]) {
    assert.equal(documentKey in offBody, false, `${documentKey} stays off the status poll`);
  }

  await app.request("/api/foreman/heartbeat", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ workerId: "worker-c" }),
  });
  const on = await app.request("/api/foreman/status", { headers: LOOPBACK });
  assert.equal(((await on.json()) as { running: boolean }).running, true);
});

test("Foreman status exposes only the leader's bounded planner health and a retry signal", async () => {
  await app.request("/api/foreman/heartbeat", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ workerId: "worker-c" }),
  });
  const health = await app.request("/api/foreman/planner/health", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      workerId: "worker-c",
      state: "degraded",
      runner: "codex",
      model: "gpt-5.6-terra",
      failureCount: 3,
      lastError: "codex exited 1: schema validation failed",
      nextRetryAt: 123_456,
    }),
  });
  assert.equal(health.status, 204);

  const status = await app.request("/api/foreman/status", { headers: LOOPBACK });
  assert.deepEqual((await status.json() as { planner: unknown }).planner, {
    state: "degraded",
    runner: "codex",
    model: "gpt-5.6-terra",
    failureCount: 3,
    lastError: "codex exited 1: schema validation failed",
    nextRetryAt: 123_456,
  });

  const standby = await app.request("/api/foreman/planner/health", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      workerId: "standby",
      state: "healthy",
      runner: "claude",
      model: "claude-sonnet-5",
      failureCount: 0,
      lastError: null,
      nextRetryAt: null,
    }),
  });
  assert.equal(standby.status, 409, "a standby overwrote the active planner projection");

  const retry = await app.request("/api/foreman/planner/retry", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({}),
  });
  assert.equal(retry.status, 200);
  const requested = (await retry.json()) as {
    retryGeneration: number;
    retryClaimedBy: string | null;
    projectionEpoch: string;
  };
  assert.ok(requested.retryGeneration > 0);
  assert.equal(requested.retryClaimedBy, null);
  const control = await app.request("/api/foreman/planner/control", { headers: LOOPBACK });
  assert.deepEqual(await control.json(), requested);

  const standbyClaim = await app.request("/api/foreman/planner/control/claim", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      workerId: "standby",
      retryGeneration: requested.retryGeneration,
    }),
  });
  assert.deepEqual(await standbyClaim.json(), { claimed: false });

  const leaderClaim = await app.request("/api/foreman/planner/control/claim", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      workerId: "worker-c",
      retryGeneration: requested.retryGeneration,
    }),
  });
  assert.deepEqual(await leaderClaim.json(), { claimed: true });
  const claimedControl = await app.request("/api/foreman/planner/control", {
    headers: LOOPBACK,
  });
  assert.equal(
    ((await claimedControl.json()) as { retryClaimedBy: string | null }).retryClaimedBy,
    "worker-c",
  );

  // A worker-only restart must not replay a generation the previous worker consumed.
  await app.request("/api/foreman/heartbeat/release", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ workerId: "worker-c" }),
  });
  await app.request("/api/foreman/heartbeat", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ workerId: "worker-d" }),
  });
  const replay = await app.request("/api/foreman/planner/control/claim", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      workerId: "worker-d",
      retryGeneration: requested.retryGeneration,
    }),
  });
  assert.deepEqual(await replay.json(), { claimed: false });

  // A new click is a new generation and belongs to the new live leader exactly once.
  const nextRetry = await app.request("/api/foreman/planner/retry", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({}),
  });
  const nextRequested = (await nextRetry.json()) as {
    retryGeneration: number;
    retryClaimedBy: string | null;
  };
  assert.ok(nextRequested.retryGeneration > requested.retryGeneration);
  assert.equal(nextRequested.retryClaimedBy, null);
  const nextClaim = await app.request("/api/foreman/planner/control/claim", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      workerId: "worker-d",
      retryGeneration: nextRequested.retryGeneration,
    }),
  });
  assert.deepEqual(await nextClaim.json(), { claimed: true });
});

test("the queue endpoints 404 for an unknown session", async () => {
  const read = await app.request("/api/sessions/nope/queue", { headers: LOOPBACK });
  assert.equal(read.status, 404);
  const add = await app.request("/api/sessions/nope/queue", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ intent: "x" }),
  });
  assert.equal(add.status, 404);
});

test("Codex queue writes require launch-scoped hook authorization", async () => {
  const codex: DiscoveredSession = {
    syntheticId: "sess-codex",
    agent: "codex",
    name: "other",
    nameSource: "tmux",
    cwd: "/repo/app",
    gitBranch: "main",
    gitRoot: null,
    repoRoot: null,
    pid: 4243,
    tty: "ttys004",
    terminals: [mkMuxHandle({ session: "other", windowName: "w", windowIndex: 0, paneId: "%4" })],
    startedAt: 0,
  };
  registry.applyDiscovery([codex]);

  const res = await app.request("/api/sessions/sess-codex/queue", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ intent: "run through Foreman" }),
  });
  assert.equal(res.status, 409);
  assert.match(((await res.json()) as { error: string }).error, /Start Codex through Mission Control/);

  const empty = await app.request("/api/sessions/sess-codex/queue", { headers: LOOPBACK });
  assert.equal(await empty.json(), null);

  const hooked = await app.request("/hooks/Stop", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({
      agent: "codex",
      sessionId: "codex-launched",
      cwd: "/repo/app",
      env: { tmuxPane: "%4" },
    }),
  });
  assert.equal(hooked.status, 204);

  const accepted = await app.request("/api/sessions/sess-codex/queue", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ intent: "run through Foreman" }),
  });
  assert.equal(accepted.status, 200);
  assert.equal(((await accepted.json()) as { intent: string }).intent, "run through Foreman");

  const read = await app.request("/api/sessions/sess-codex/queue", { headers: LOOPBACK });
  assert.equal(((await read.json()) as { items: WorkItem[] }).items[0]?.intent, "run through Foreman");
});

test("an item-scoped route refuses a session that doesn't own the item", async () => {
  // `:id` was decoration: every item route addressed the item globally, so an
  // unknown session - or a DIFFERENT one - could drive any item across the sessions. Item
  // ids survive a re-attach, so a tab holding a pre-re-attach list (SSE dropped, or
  // backgrounded, so no refresh fired) would click Remove under session A and delete
  // the item out of session B's live queue.
  seedSession();
  const item = await addItem("belongs to sess-1");

  const routes: Array<[string, string, unknown]> = [
    [`/api/sessions/nope/queue/${item.id}`, "PATCH", { intent: "x", revision: item.revision }],
    [`/api/sessions/nope/queue/${item.id}`, "DELETE", null],
    [`/api/sessions/nope/queue/${item.id}/approve`, "POST", null],
    [`/api/sessions/nope/queue/${item.id}/state`, "PUT", { state: "cancelled" }],
    [`/api/sessions/nope/queue/${item.id}/sent`, "POST", { baseSha: "abc1234" }],
    [`/api/sessions/nope/queue/${item.id}/recover`, "POST", null],
  ];
  for (const [path, method, body] of routes) {
    const res = await app.request(path, {
      method,
      headers: body ? jsonHeaders : LOOPBACK,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(res.status, 404, `${method} ${path} must not address an item globally`);
  }

  // And the item is untouched by any of it.
  const read = await app.request("/api/sessions/sess-1/queue", { headers: LOOPBACK });
  const q = (await read.json()) as { items: Array<{ intent: string; state: string }> };
  assert.equal(q.items.length, 1);
  assert.equal(q.items[0]?.state, "queued");

  await app.request(`/api/sessions/sess-1/queue/${item.id}`, { method: "DELETE", headers: LOOPBACK });
});

test("the orphan sweep's by-key route drives an item whose session is gone", async () => {
  // The session-scoped routes now insist the session resolves - and the sweep's whole
  // subject is a queue whose session does NOT. It used to borrow the session route by
  // passing the note key as the session id, which worked only because that route
  // ignored the segment: the sweep was relying on the bug above.
  seedSession();
  await app.request("/hooks/Stop", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" }, sessionId: "sweep-me", cwd: "/repo/app" }),
  });
  const item = await addItem("in flight when the session vanished");
  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "in_progress" }),
  });

  const wrongKey = await app.request(`/api/queues/not-this-queue/items/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "escalated" }),
  });
  assert.equal(wrongKey.status, 404, "ownership is checked against the key the caller named");

  const res = await app.request(`/api/queues/sweep-me/items/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "escalated", escalationReason: "the session vanished" }),
  });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { state: string }).state, "escalated");

  await app.request(`/api/sessions/sess-1/queue/${item.id}`, { method: "DELETE", headers: LOOPBACK });
});

test("/sent and /reattach validate their bodies instead of hand-checking them", async () => {
  // A negative `transcriptAnchor` doesn't reach `readSync` - the transcript route
  // guards `since >= 0` - it falls through to the default head+tail window, so the
  // verify scope silently degrades from "this item's turns" to "the default 60-turn
  // head+tail window".
  // A verifier judging work it was never scoped to invents gaps, which is exactly the
  // quiet fail-open the evidence-first design exists to avoid.
  seedSession();
  const item = await addItem("check the anchor");

  const negative = await app.request(`/api/sessions/sess-1/queue/${item.id}/sent`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ baseSha: "abc1234", transcriptAnchor: -1 }),
  });
  assert.equal(negative.status, 400);

  const ok = await app.request(`/api/sessions/sess-1/queue/${item.id}/sent`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ baseSha: "abc1234", transcriptAnchor: 0 }),
  });
  assert.equal(ok.status, 200, "0 is a real anchor - an empty transcript at delivery");
  assert.equal(((await ok.json()) as { transcriptAnchor: number }).transcriptAnchor, 0);

  const noKey = await app.request("/api/sessions/sess-1/queue/reattach", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({}),
  });
  assert.equal(noKey.status, 400);

  const hugeKey = await app.request("/api/sessions/sess-1/queue/reattach", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ noteKey: "k".repeat(5000) }),
  });
  assert.equal(hugeKey.status, 400, "an unbounded key reaches a SQL lookup and a Set probe");

  await app.request(`/api/sessions/sess-1/queue/${item.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "cancelled" }),
  });
  await app.request(`/api/sessions/sess-1/queue/${item.id}`, { method: "DELETE", headers: LOOPBACK });
});

test("/api/sessions/:id/inject validates its body and 404s an unknown session", async () => {
  seedSession();
  const empty = await app.request("/api/sessions/sess-1/inject", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ text: "" }),
  });
  assert.equal(empty.status, 400);

  const missing = await app.request("/api/sessions/nope/inject", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ text: "hello" }),
  });
  assert.equal(missing.status, 404);
});

test("/mcp/status validates the shared EnvSchema and updates activity on success", async () => {
  // Happy path: valid EnvSchema body -> 204, activity line updates on the session.
  const ok = await app.request("/mcp/status", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: "%3" }, activity: "reviewing the diff" }),
  });
  assert.equal(ok.status, 204);
  const s = (await sessions()).find((x) => x.id === "sess-1")!;
  assert.equal(s.activity, "reviewing the diff");

  // Invalid env (tmuxPane must be a string) -> parseBody 400 from the hoisted schema.
  const bad = await app.request("/mcp/status", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ env: { tmuxPane: 123 }, activity: "x" }),
  });
  assert.equal(bad.status, 400);
});

test("the standards route reads the repo's contract from the git TOPLEVEL, not the session's cwd", async () => {
  // The whole seam: route -> repoRootOf (a real `git rev-parse --show-toplevel`) ->
  // readStandards. The paths come from a diff, and git emits those relative to the
  // toplevel wherever it was invoked from - so a session sitting in a monorepo
  // package (the ordinary case) used to look for the root AGENTS.md one level down,
  // find nothing, and hand the verifier an empty bundle with `truncated: false`.
  // Nothing said so: it judged against the repo's main contract without it.
  const repo = realpathSync(tempDir("mission-standards-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: "pipe" });
  git("init", "-q");
  mkdirSync(join(repo, "packages", "app", "src"), { recursive: true });
  writeFileSync(join(repo, "AGENTS.md"), "# the repo's contract");
  writeFileSync(join(repo, "packages", "app", "CLAUDE.md"), "# the package's own");

  // A session whose cwd is the PACKAGE, not the toplevel.
  registry.applyDiscovery([
    {
      syntheticId: "sess-nested",
      agent: "claude",
      name: "nested",
      nameSource: "tmux",
      cwd: join(repo, "packages", "app"),
      gitBranch: "main",
      gitRoot: repo,
      repoRoot: repo,
      pid: 4343,
      tty: "ttys009",
      terminals: [mkMuxHandle({ session: "work", windowName: "w", windowIndex: 1, paneId: "%9" })],
      startedAt: 0,
    },
  ]);

  const r = await app.request("/api/sessions/sess-nested/standards", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ paths: ["packages/app/src/a.ts"] }),
  });
  assert.equal(r.status, 200);
  const bundle = (await r.json()) as { docs: Array<{ path: string; text: string }> };
  const paths = bundle.docs.map((d) => d.path).sort();

  assert.ok(paths.includes("AGENTS.md"), "the repo's main contract must reach the verifier");
  assert.ok(paths.includes("packages/app/CLAUDE.md"), "and so must the package's own");
});

test("the standards request carries its paths in a BODY, so a big refactor still arrives", async () => {
  // The list comes from a patch capped at 1.2MB. As `path=` query params, a few
  // hundred URL-encoded source paths overrun Node's 16KB default maxHeaderSize: the
  // daemon rejects the request line, the worker's `.catch` turns that into an empty
  // bundle, and `truncated: false` means the prompt doesn't even print its "some
  // standards docs were omitted" line - so the verifier judges the item against the
  // repo's contract having read NONE of it, and nothing says so.
  const repo = realpathSync(tempDir("mission-standards-big-"));
  execFileSync("git", ["-C", repo, "init", "-q"], { stdio: "pipe" });
  writeFileSync(join(repo, "AGENTS.md"), "# the repo's contract");

  registry.applyDiscovery([
    {
      syntheticId: "sess-big",
      agent: "claude",
      name: "big",
      nameSource: "tmux",
      cwd: repo,
      gitBranch: "main",
      gitRoot: repo,
      repoRoot: repo,
      pid: 4444,
      tty: "ttys010",
      terminals: [mkMuxHandle({ session: "work", windowName: "w", windowIndex: 2, paneId: "%10" })],
      startedAt: 0,
    },
  ]);

  // 400 deep paths - comfortably past 16KB once every `/` becomes `%2F`.
  const many = Array.from(
    { length: 400 },
    (_, i) => `src/server/foreman/deeply/nested/module-${i}/implementation-file-${i}.ts`,
  );
  assert.ok(
    many.map((p) => `path=${encodeURIComponent(p)}`).join("&").length > 16_384,
    "the fixture must actually be past the header limit, or this test proves nothing",
  );

  const r = await app.request("/api/sessions/sess-big/standards", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ paths: many }),
  });
  assert.equal(r.status, 200);
  const bundle = (await r.json()) as { docs: Array<{ path: string }>; truncated: boolean };
  assert.ok(
    bundle.docs.some((d) => d.path === "AGENTS.md"),
    "the repo's contract reaches the verifier however many files the item touched",
  );
  assert.equal(bundle.truncated, false, "nothing was dropped, so nothing may claim it was");

  rmSync(repo, { recursive: true, force: true });
});

test("the foreman instructions route is exact, source-aware, CAS-protected, and bounded", async () => {
  // GLOBAL, not per-session: these are one setting for the operator, not a property of
  // whichever session is under review. Empty versus unset, exact bytes, and stale-write refusal
  // all meet at this route, so exercise them as one document lifecycle.
  const readView = async (): Promise<ForemanInstructionsView> => {
    const response = await app.request("/api/foreman/instructions", { headers: LOOPBACK });
    assert.equal(response.status, 200);
    return (await response.json()) as ForemanInstructionsView;
  };
  const put = (body: unknown, headers: Record<string, string> = jsonHeaders) =>
    app.request("/api/foreman/instructions", {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });
  const personasBefore = structuredClone(registry.snapshot().personas);
  const personaEvents: unknown[] = [];
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "persona_upsert") personaEvents.push(event);
  });

  const read = await app.request("/api/foreman/instructions", { headers: LOOPBACK });
  assert.equal(read.status, 200);
  const initial = (await read.json()) as ForemanInstructionsView & { default?: unknown };
  assert.equal(initial.source, "builtin");
  assert.equal(initial.text, initial.defaultText, "untouched, so the default applies");
  assert.equal("default" in initial, false, "the old response name is retired");

  const exact = " \r\n# Operator\r\n\r\nEscalate auth changes. Café 😀\t \n";
  const written = await put({
    expectedEtag: initial.etag,
    text: exact,
  });
  assert.equal(written.status, 200);
  const custom = (await written.json()) as ForemanInstructionsView;
  assert.equal(custom.source, "custom");
  assert.equal(custom.text, exact);
  assert.equal(custom.defaultText, initial.defaultText);
  assert.notEqual(custom.etag, initial.etag);

  const stale = await put({
    expectedEtag: initial.etag,
    text: "Stale overwrite",
  });
  assert.equal(stale.status, 409);
  assert.deepEqual((await stale.json()) as ForemanInstructionsConflict, {
    error: FOREMAN_INSTRUCTIONS_CONFLICT_MESSAGE,
    code: FOREMAN_INSTRUCTIONS_CONFLICT_CODE,
    current: custom,
  });
  assert.deepEqual(await readView(), custom, "a stale request performs no write");

  const invalidBodies: unknown[] = [
    { expectedEtag: custom.etag, text: "both", reset: true },
    { expectedEtag: custom.etag },
    { expectedEtag: "", text: "empty ETag" },
    { expectedEtag: custom.etag, text: "unknown key", extra: true },
    { expectedEtag: custom.etag, reset: false },
    { expectedEtag: custom.etag, text: "x".repeat(FOREMAN_INSTRUCTIONS_MAX_LENGTH + 1) },
  ];
  for (const invalid of invalidBodies) {
    const refused = await put(invalid);
    assert.equal(refused.status, 400, `strict refusal for ${Object.keys(invalid as object)}`);
  }
  assert.deepEqual(await readView(), custom, "malformed requests perform no write");

  const clearedResponse = await put({ expectedEtag: custom.etag, text: "" });
  assert.equal(clearedResponse.status, 200);
  const cleared = (await clearedResponse.json()) as ForemanInstructionsView;
  assert.equal(cleared.source, "none");
  assert.equal(cleared.text, "", "empty is a choice, not unset");

  const sameAsDefaultResponse = await put({
    expectedEtag: cleared.etag,
    text: initial.defaultText,
  });
  const sameAsDefault = (await sameAsDefaultResponse.json()) as ForemanInstructionsView;
  assert.equal(sameAsDefaultResponse.status, 200);
  assert.equal(sameAsDefault.source, "custom");
  assert.notEqual(sameAsDefault.etag, initial.etag);

  const resetResponse = await put({ expectedEtag: sameAsDefault.etag, reset: true });
  assert.equal(resetResponse.status, 200);
  const reset = (await resetResponse.json()) as ForemanInstructionsView;
  assert.equal(reset.source, "builtin");
  assert.equal(reset.text, initial.defaultText, "reset restores the built-in document");
  assert.equal(reset.etag, initial.etag, "identical built-in state has a stable ETag");

  const highUnicode = "😀".repeat(FOREMAN_INSTRUCTIONS_MAX_LENGTH / 2);
  assert.equal(highUnicode.length, FOREMAN_INSTRUCTIONS_MAX_LENGTH);
  const unicodeResponse = await put({ expectedEtag: reset.etag, text: highUnicode });
  assert.equal(unicodeResponse.status, 200, "legal high-Unicode text clears the byte guard");
  const unicode = (await unicodeResponse.json()) as ForemanInstructionsView;
  assert.equal(unicode.text, highUnicode);

  const escapedHighUnicode = "\u1234".repeat(FOREMAN_INSTRUCTIONS_MAX_LENGTH);
  const escapedBody = `{"expectedEtag":${JSON.stringify(unicode.etag)},"text":"${
    "\\u1234".repeat(FOREMAN_INSTRUCTIONS_MAX_LENGTH)
  }"}`;
  const escapedResponse = await app.request("/api/foreman/instructions", {
    method: "PUT",
    headers: jsonHeaders,
    body: escapedBody,
  });
  assert.equal(escapedResponse.status, 200, "a max-length escaped document clears the byte guard");
  const escaped = (await escapedResponse.json()) as ForemanInstructionsView;
  assert.equal(escaped.text, escapedHighUnicode);

  const oversized = await put({
    expectedEtag: escaped.etag,
    text: "x".repeat(FOREMAN_INSTRUCTIONS_MAX_LENGTH * 7),
  });
  assert.equal(oversized.status, 413);
  assert.deepEqual(await readView(), escaped, "the stream limit refuses before mutation");

  const restoredResponse = await put({ expectedEtag: escaped.etag, reset: true });
  const restored = (await restoredResponse.json()) as ForemanInstructionsView;
  assert.equal(restoredResponse.status, 200);
  assert.equal(restored.source, "builtin");

  // Neither verb is reachable from a page the user merely visits.
  for (const method of ["GET", "PUT"]) {
    const rebound = await app.request("/api/foreman/instructions", {
      method,
      headers: { host: "evil.example.com", "content-type": "application/json" },
      body: method === "PUT"
        ? JSON.stringify({ expectedEtag: restored.etag, text: "rebound overwrite" })
        : undefined,
    });
    assert.equal(rebound.status, 403, `${method} must be loopback-gated`);
  }
  assert.deepEqual(await readView(), restored, "non-loopback requests perform no write");

  unsubscribe();
  assert.deepEqual(registry.snapshot().personas, personasBefore);
  assert.deepEqual(personaEvents, [], "standing-guidance writes emit no Persona SSE event");
});

test("a reorder moves the queue's change token, so a second tab learns about it", async () => {
  // `SessionQueueSummary` projects counts and the in-flight item but never `seq`, so
  // a reorder is byte-identical to it and `syncSessionsForQueue`'s equality check
  // short-circuits. Without touching the row, the tab that dragged looks right (it
  // refetches itself) while every other reader keeps rendering the old order - and
  // on an idle queue nothing ever heals it.
  seedSession();
  const a = await addItem("first");
  const b = await addItem("second");
  const token = async (): Promise<number> =>
    (await sessions()).find((s) => s.id === "sess-1")!.queue!.updatedAt;

  const before = await token();
  const r = await app.request("/api/sessions/sess-1/queue/order", {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ ids: [b.id, a.id] }),
  });
  assert.equal(r.status, 200);

  assert.ok((await token()) > before, "a reorder has to be observable to other tabs");
  const q = (await (await app.request("/api/sessions/sess-1/queue", { headers: LOOPBACK })).json()) as {
    items: Array<{ id: string }>;
  };
  assert.deepEqual(q.items.map((i) => i.id), [b.id, a.id], "and it actually reordered");

  for (const i of [a, b]) {
    await app.request(`/api/sessions/sess-1/queue/${i.id}`, { method: "DELETE", headers: LOOPBACK });
  }
});

test("a /clear orphans the queue, and re-attaching it is offered where it can succeed", async () => {
  // The whole point of leaving waiting items intact when a session goes: resuming a
  // batch. `noteKeyFor` is `agentSessionId ?? id`, so a /clear mints a new key and
  // the old queue belongs to nobody - the card offers a re-attach hint keyed on cwd.
  //
  // Terminal items on the TARGET must not block it. They can't collide on the
  // single-flight index (it only covers in-flight states) and nobody is waiting on
  // them, so refusing over them would 409 exactly the case that is safe - and the
  // card would be showing a button that always fails.
  seedSession();
  const hook = (sessionId: string) =>
    app.request("/hooks/Stop", {
      method: "POST",
      headers: authed,
      body: JSON.stringify({ env: { tmuxPane: "%3" }, sessionId, cwd: "/repo/app" }),
    });

  // The session identifies itself as agent session "before-clear" and gets a queue.
  await hook("before-clear");
  await addItem("resume me");
  const stranded = await app.request("/api/sessions/sess-1/queue", { headers: LOOPBACK });
  assert.equal(((await stranded.json()) as { noteKey: string }).noteKey, "before-clear");

  // /clear: same pane, brand-new agent session id. The queue is now orphaned.
  await hook("after-clear");
  const s = (await sessions()).find((x) => x.id === "sess-1")!;
  assert.equal(s.orphanedQueue?.noteKey, "before-clear", "the card must be told it's there");
  assert.equal(s.orphanedQueue?.itemCount, 1);

  // A finished batch already sitting on the new key must not block the re-attach.
  const done = await addItem("already finished");
  await app.request(`/api/sessions/sess-1/queue/${done.id}/state`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ state: "verified" }),
  });

  const r = await app.request("/api/sessions/sess-1/queue/reattach", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ noteKey: "before-clear" }),
  });
  assert.equal(r.status, 200, "terminal items can't collide, so this has to be allowed");

  const after = await app.request("/api/sessions/sess-1/queue", { headers: LOOPBACK });
  const q = (await after.json()) as {
    noteKey: string;
    items: Array<{ id: string; intent: string; seq: number }>;
  };
  assert.equal(q.noteKey, "after-clear");
  assert.ok(
    q.items.some((i) => i.intent === "resume me"),
    "the stranded work resumes on the live session",
  );
  // Re-attached items are renumbered onto the END of the finished batch. Both runs
  // start their seq at 0, so preserving the source numbering collides - and
  // `listQueueItems` orders by seq with an arbitrary tiebreak, which would leave the
  // resumed work interleaved among items that are already done.
  assert.deepEqual(
    q.items.map((i) => i.intent),
    ["already finished", "resume me"],
    "the resumed work lands after the batch that's already done, not among it",
  );
  assert.equal(new Set(q.items.map((i) => i.seq)).size, q.items.length, "and every seq is distinct");

  for (const i of q.items) {
    await app.request(`/api/sessions/sess-1/queue/${i.id}/state`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ state: "cancelled" }),
    });
    await app.request(`/api/sessions/sess-1/queue/${i.id}`, { method: "DELETE", headers: LOOPBACK });
  }
});

test("/api/sessions/:id/pane serves the child's screen, and 404s an unknown session", async () => {
  // The route Foreman's reviewer reads the pending ask from (see `ReviewInput.pane`): an ask
  // that is BLOCKING on the user is not in the transcript until it returns, so this is the only
  // place it exists.
  // Seeded with a pane id tmux REFUSES rather than the fixture's ordinary `%3`, which on a
  // machine with tmux running names a real pane and made this capture return a developer's
  // shell instead of failing. See `UNRESOLVABLE_PANE`.
  seedSession(UNRESOLVABLE_PANE);

  const miss = await app.request("/api/sessions/nope/pane", { headers: LOOPBACK });
  assert.equal(miss.status, 404, "an unknown session is not a null pane - say so");

  // The seeded session names a tmux pane that isn't there, which is exactly how a real capture
  // fails (the pane died, tmux is gone). It must read back as "no screen" rather than a 500:
  // every caller's fallback is the transcript alone, which is the pre-existing behaviour and a
  // safe one - failing the request would turn a lost improvement into a lost review.
  const res = await app.request("/api/sessions/sess-1/pane", { headers: LOOPBACK });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { text: null });
});

// ---- the adoption ledger, read two ways -------------------------------------------------

// `GET /api/inspector/prs` answers two different questions off one table, and the parameter
// is the whole difference. Without it: the Inspector settings panel's list, capped, ordered
// by review recency. With `adoptedSince`: the ship log's rows - every pull request adopted
// since an instant, newest adoption first, uncapped, matching the column the Line's Shipped
// count is made of.
//
// Both readings are pinned here rather than only the new one, because the risk in adding a
// parameter to a live route is the default path moving underneath the two settings panels
// that already poll it.

/** Adopt a PR at `adoptedAt`, the way the hook path does: nothing observed, no title. */
function adoptAt(number: number, adoptedAt: number, title: string | null = null): void {
  adoptInspectorPr({
    key: `owner/repo#${number}`,
    url: `https://github.com/owner/repo/pull/${number}`,
    owner: "owner",
    repo: "repo",
    number,
    repoRoot: "/repo",
    cwd: "/repo",
    sessionId: "sess-1",
    source: "hook",
    state: "open",
    headSha: null,
    reviewPosture: null,
    round: 0,
    lastReviewedAt: null,
    lastError: null,
    failCount: 0,
    lastFailKind: null,
    nextAttemptAt: null,
    lastAttemptSha: null,
    mergedAt: null,
    mergeBlock: null,
    observedHeadSha: null,
    observedState: null,
    observedAt: null,
    headRefName: null,
    title,
    adoptedAt,
    updatedAt: adoptedAt,
  });
}

test("/api/inspector/prs windows the ledger by adoption when asked, and not otherwise", async () => {
  openDb().exec("DELETE FROM inspector_prs");
  const day = 24 * 60 * 60 * 1000;
  const now = 1_800_000_000_000;
  adoptAt(11, now - 2 * day);
  adoptAt(12, now - 1 * day, "Give the adoption ledger PR titles");
  adoptAt(13, now - 30 * day);
  // The oldest adoption is the most recently REVIEWED one, which is what separates the two
  // orderings. Without this the test would pass on either.
  updateInspectorPr("owner/repo#13", { lastReviewedAt: now, round: 1 }, now);

  const windowed = await app.request(`/api/inspector/prs?adoptedSince=${now - 7 * day}`, {
    headers: LOOPBACK,
  });
  assert.equal(windowed.status, 200);
  const rows = (await windowed.json()) as Array<{ number: number; title: string | null }>;
  assert.deepEqual(
    rows.map((r) => r.number),
    [12, 11],
    "adopted inside the window, newest adoption first - the review does not hoist #13",
  );
  assert.equal(rows[0]?.title, "Give the adoption ledger PR titles");
  assert.equal(rows[1]?.title, null, "a PR no poll has reached yet is untitled on the wire");

  // Absent, the route is what it always was: review-recency order, so the row a review just
  // touched leads even though it was adopted a month ago.
  const plain = await app.request("/api/inspector/prs", { headers: LOOPBACK });
  assert.equal(plain.status, 200);
  const all = (await plain.json()) as Array<{ number: number }>;
  assert.deepEqual(all.map((r) => r.number), [13, 12, 11]);
});

test("/api/inspector/prs refuses an adoptedSince it cannot read, rather than guessing", async () => {
  // `Number("")` is 0, and so is `Number("  ")` and `Number("\n")`. 0 here means "the entire
  // ledger since the epoch" - the most expensive answer the route has, handed back for a
  // typo or an unset variable someone interpolated. Every one of these has to be a 400, not
  // a full-table scan and not a silent fall-through to the capped default, either of which
  // would look like it worked.
  for (const bad of [
    "",
    "  ",
    "\n",
    "abc",
    "-1",
    "1.5",
    "NaN",
    "Infinity",
    "9e99",
    "1_000",
    " 5 ",
    "0x10",
    "1e3",
    // Well-formed digits, and still past 2^53 - where the number stops being the one the
    // caller wrote. The shape check cannot catch this; the exactness check is what does.
    "99999999999999999",
    "999999999999999999999999",
  ]) {
    const res = await app.request(`/api/inspector/prs?adoptedSince=${encodeURIComponent(bad)}`, {
      headers: LOOPBACK,
    });
    assert.equal(res.status, 400, `adoptedSince=${JSON.stringify(bad)} should be refused`);
  }
  // And 0 sent deliberately is a legitimate bound - "everything ever adopted".
  const epoch = await app.request("/api/inspector/prs?adoptedSince=0", { headers: LOOPBACK });
  assert.equal(epoch.status, 200);
  assert.equal(((await epoch.json()) as unknown[]).length, 3);
});

// `POST /api/inspector/resolve-findings` is the operator's way out of a finding that has
// genuinely been addressed and that nothing else can close - the review round only resolves
// fingerprints the model lists, and it stops running once the head has been reviewed.

/** One finding on one PR, in whichever state counts as open. */
function seedFinding(prKey: string, fingerprint: string, status: InspectorCommentStatus): void {
  upsertInspectorComment({
    id: `id-${fingerprint}`,
    prKey,
    fingerprint,
    path: "src/example.ts",
    line: 1,
    title: `Issue ${fingerprint}`,
    body: "detail",
    severity: "major",
    round: 1,
    status,
    replies: 0,
    answeredCommentId: null,
    createdAt: 1,
    updatedAt: 1,
  });
}

test("/api/inspector/resolve-findings closes every open finding and clears the stale block", async () => {
  openDb().exec("DELETE FROM inspector_prs; DELETE FROM inspector_comments");
  const now = 1_800_000_000_000;
  adoptAt(21, now);
  const key = "owner/repo#21";
  updateInspectorPr(key, { mergeBlock: "findings", round: 5, headSha: "head-1" }, now);
  // All three statuses the tally counts as open, because all three stick the same way: a
  // posted finding, a dry-run preview, and a round whose response was lost.
  seedFinding(key, "aaa", "open");
  seedFinding(key, "bbb", "drafted");
  seedFinding(key, "ccc", "posting");
  seedFinding(key, "ddd", "resolved");

  const res = await app.request("/api/inspector/resolve-findings", {
    method: "POST",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ prKey: key }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { resolved: 3 }, "the already-resolved row is not recounted");

  assert.deepEqual(
    loadInspectorComments(key).map((c) => c.status),
    ["resolved", "resolved", "resolved", "resolved"],
  );
  // The recorded reason was derived from the ledger this just changed, and `recordBlock`
  // only rewrites it when the answer CHANGES - so left alone it would go on saying "the
  // Inspector has open findings" about a pull request that no longer has any.
  const rows = (await (
    await app.request("/api/inspector/prs", { headers: LOOPBACK })
  ).json()) as Array<{ key: string; mergeBlock: string | null }>;
  assert.equal(rows.find((r) => r.key === key)?.mergeBlock, null);
});

test("/api/inspector/resolve-findings leaves a block reason it did not answer", async () => {
  openDb().exec("DELETE FROM inspector_prs; DELETE FROM inspector_comments");
  const now = 1_800_000_000_000;
  adoptAt(24, now);
  const key = "owner/repo#24";
  // `mergeVerdict` reports only the FIRST failing gate, and several are checked ahead of
  // `findings`. A push landing since the last review reads `not-reviewed` while the previous
  // head's findings are still open - so this resolve is a real edit that does not make
  // `not-reviewed` any less true.
  updateInspectorPr(key, { mergeBlock: "not-reviewed", round: 5, headSha: "head-1" }, now);
  seedFinding(key, "aaa", "open");

  const res = await app.request("/api/inspector/resolve-findings", {
    method: "POST",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ prKey: key }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { resolved: 1 });

  const rows = (await (
    await app.request("/api/inspector/prs", { headers: LOOPBACK })
  ).json()) as Array<{ key: string; mergeBlock: string | null }>;
  assert.equal(
    rows.find((r) => r.key === key)?.mergeBlock,
    "not-reviewed",
    "blanking this would report no known block on a PR that is waiting for a review",
  );
});

test("/api/inspector/resolve-findings refuses a CLOSED pull request, and touches nothing", async () => {
  openDb().exec("DELETE FROM inspector_prs; DELETE FROM inspector_comments");
  const now = 1_800_000_000_000;
  adoptAt(22, now);
  const key = "owner/repo#22";
  // Retired: out of the sweep for good. Its findings are the record of what the Inspector
  // said about work that has already landed, and resolving them can unblock nothing.
  updateInspectorPr(key, { state: "closed", mergedAt: now, round: 5 }, now);
  seedFinding(key, "aaa", "open");

  const res = await app.request("/api/inspector/resolve-findings", {
    method: "POST",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ prKey: key }),
  });
  // 409 rather than 404: the row exists and the caller named it correctly - they are asking
  // to rewrite history, which is a different refusal from "no such pull request".
  assert.equal(res.status, 409);

  assert.deepEqual(
    loadInspectorComments(key).map((c) => c.status),
    ["open"],
    "the historical record is left exactly as the Inspector wrote it",
  );
});

// The route's check is the message; THIS is the enforcement. A UI guard does not bind a
// direct caller, and does not survive a pull request closing between the panel's poll and
// the operator's click - so the writer refuses too, whoever reaches it.
test("resolveInspectorFindings itself refuses a closed pull request, not just the route", () => {
  openDb().exec("DELETE FROM inspector_prs; DELETE FROM inspector_comments");
  const now = 1_800_000_000_000;
  adoptAt(23, now);
  const key = "owner/repo#23";
  seedFinding(key, "aaa", "open");
  seedFinding(key, "bbb", "drafted");

  // Open: it resolves, so the assertion below is about the state and not about a typo.
  assert.equal(resolveInspectorFindings(key, now), 2);

  openDb().exec("DELETE FROM inspector_comments");
  seedFinding(key, "ccc", "open");
  updateInspectorPr(key, { state: "closed" }, now);
  assert.equal(resolveInspectorFindings(key, now), 0, "a retired pull request is refused");
  assert.deepEqual(loadInspectorComments(key).map((c) => c.status), ["open"]);

  // And a key the ledger never adopted resolves nothing rather than throwing.
  assert.equal(resolveInspectorFindings("owner/repo#999", now), 0);
});

test("/api/inspector/resolve-findings refuses a pull request the ledger never adopted", async () => {
  openDb().exec("DELETE FROM inspector_prs; DELETE FROM inspector_comments");
  // A miss is a mistyped or stale key, and "resolved 0 findings" would read as "there were
  // none" for a pull request nobody is tracking at all.
  const res = await app.request("/api/inspector/resolve-findings", {
    method: "POST",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ prKey: "owner/repo#404" }),
  });
  assert.equal(res.status, 404);

  const empty = await app.request("/api/inspector/resolve-findings", {
    method: "POST",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ prKey: "" }),
  });
  assert.equal(empty.status, 400, "an empty key is rejected by the schema, not looked up");
});

test("a Codex hook that reports its rollout through a session's private home is read as the operator's path", async (t) => {
  const { sessionSkillsRoot } = await import("../src/server/skills/session-bundle.ts");
  const { operatorCodexHome } = await import("../src/server/harness/codex/resident-home.ts");
  const applied: Array<{ transcriptPath: string | null }> = [];
  t.mock.method(registry, "applyHook", (evt: { transcriptPath: string | null }) => { applied.push(evt); });
  const rollout = join("sessions", "2026", "12", "10", "rollout-2026-12-10T10-00-00-abc.jsonl");
  for (const transcriptPath of [join(sessionSkillsRoot(), "launch-abc", "codex", rollout), "/elsewhere/rollout.jsonl"]) {
    const res = await app.request("/hooks/Stop", {
      method: "POST",
      headers: authed,
      body: JSON.stringify({ agent: "codex", env: { tmuxPane: "%9" }, sessionId: "codex-thread", transcriptPath }),
    });
    assert.equal(res.status, 204);
  }
  assert.deepEqual(applied.map((evt) => evt.transcriptPath), [join(operatorCodexHome(), rollout), "/elsewhere/rollout.jsonl"]);
});
