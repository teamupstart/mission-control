// `mctl ls` and the presentation layer every later mctl command reuses. Commands run through the
// CLI's injectable IO and fetch seam against a fake daemon, which shapes its answer with the real
// row builder, filter and order of `GET /dispatch/sessions`.
import { resolve as resolvePath } from "node:path";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../src/cli/args.ts";
import { runCli } from "../src/cli/index.ts";
import { command as ls } from "../src/cli/commands/ls.ts";
import type { CliIo } from "../src/cli/commands/index.ts";
import { matchChoice } from "../src/cli/present/choices.ts";
import { colorFor, stripAnsi } from "../src/cli/present/style.ts";
import { displayWidth, renderTable, sanitizeCell } from "../src/cli/present/table.ts";
import { relativeTime } from "../src/cli/present/time.ts";
import {
  NOT_IN_REPOSITORY_CODE,
  SessionListQuerySchema,
  repoFilterIsPath,
  SessionListSchema,
  type SessionRow,
} from "../src/shared/home-dispatch-sessions.ts";
import { filterRows, orderRows, sessionRow, sessionRowState } from "../src/server/home-dispatch/session-list.ts";
import type { Session } from "../src/shared/types.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const MINUTE = 60_000;

/** A session fixture: only what the row builder reads. */
function session(over: Record<string, unknown>): Session {
  return {
    id: "proc:ttys001:100:1", agent: "claude", runtime: "terminal", name: "adhoc-session", state: "idle",
    repoRoot: null, gitRoot: null, gitBranch: null, task: null, meta: null, cost: null, startedAt: null,
    firstSeen: NOW - 60 * MINUTE, lastSeen: NOW - 30 * MINUTE, lastActivity: null, ...over,
  } as unknown as Session;
}

const TASK_SESSION = session({
  id: "sdk:task-session-id", agent: "claude", runtime: "sdk", name: "sdk-name", state: "working",
  repoRoot: "/work/mission-control", gitBranch: "feat/ls",
  task: { id: "task-id-1", title: "Add the ls command", kind: "ship", callSign: "Granite" },
  meta: { model: "Opus 4.8", thinkingLevel: "high", contextPct: 41 }, cost: { costUsd: 1.5 },
  startedAt: NOW - 90 * MINUTE, lastActivity: NOW - 2 * MINUTE,
});
const RESIDENT_SESSION = session({
  id: "sdk:resident-session-id", agent: "codex", runtime: "sdk", name: "Watcher", state: "idle",
  repoRoot: "/work/other-repo", gitBranch: "main",
  task: { id: "task-id-2", title: "resident loop", kind: "resident" },
  meta: { model: "GPT-5 Codex" }, lastActivity: NOW - 10 * MINUTE,
});
// Pi's shipped helper: a built-in resident the daemon classifies as a copilot (see `copilots` below).
const COPILOT_SESSION = session({
  id: "sdk:copilot-session-id", agent: "pi", runtime: "sdk", name: "pi 200", state: "idle", lastActivity: NOW - 3 * 60 * MINUTE,
  task: { id: "task-id-4", title: "helper loop", kind: "resident" },
});
// A session Mission Control discovered but did not start: never listed.
const ADHOC_SESSION = session({ id: "proc:ttys002:200:2", agent: "pi", name: "adhoc-session", state: "idle", lastActivity: NOW - 3 * 60 * MINUTE });
const ENDED_SESSION = session({
  id: "sdk:ended-id", name: "old-run", state: "exited", repoRoot: "/work/mission-control", gitBranch: "old",
  task: { id: "task-id-3", title: "Finished work", kind: "ship", callSign: "Basalt" }, lastActivity: NOW - 5 * 60 * MINUTE,
});

interface Daemon {
  sessions: Session[];
  needsYou?: string[];
  /** Repositories the fake daemon recognises, for `here`. */
  repos?: string[];
  residents?: Record<string, string>;
  /** Task ids of resident runs the daemon classifies as copilots. */
  copilots?: string[];
  /** Tasks with no session yet, listed whenever the request names kind task. */
  backlog?: SessionRow[];
}

/** A fake daemon: the real row builder, filter and order over fixtures, behind the `fetch` seam. */
function fakeDaemon(daemon: Daemon, calls: string[] = []): NonNullable<CliIo["fetch"]> {
  return async (url) => {
    calls.push(url);
    const parsed = new URL(url);
    if (parsed.pathname !== "/dispatch/sessions") return new Response("{}", { status: 404 });
    const q = parsed.searchParams;
    const query = SessionListQuerySchema.parse({
      ...(q.get("all") ? { all: true } : {}),
      ...(q.getAll("kind").length ? { kind: q.getAll("kind") } : {}),
      ...(q.get("here") ? { here: q.get("here") } : {}),
      ...(q.getAll("repo").length ? { repo: q.getAll("repo") } : {}),
      ...(q.getAll("state").length ? { state: q.getAll("state") } : {}),
      ...(q.getAll("provider").length ? { provider: q.getAll("provider") } : {}),
    });
    let hereRoot: string | null = null;
    if (query.here !== undefined) {
      hereRoot = (daemon.repos ?? []).find((r) => query.here === r || query.here!.startsWith(`${r}/`)) ?? null;
      if (hereRoot === null) {
        return Response.json({ error: "not in a repository", code: NOT_IN_REPOSITORY_CODE }, { status: 400 });
      }
    }
    const repoFilters = query.repo
      ? { names: query.repo.filter((r) => !repoFilterIsPath(r)).map((r) => r.toLowerCase()), // The kernel collapses `..` when it walks the path; the fake does that last step.
      roots: query.repo.filter(repoFilterIsPath).map((r) => resolvePath(r)) }
      : null;
    const needsYou = new Set(daemon.needsYou ?? []);
    const residentName = (taskId: string) => daemon.residents?.[taskId] ?? null;
    const residentIsCopilot = (taskId: string) => daemon.copilots?.includes(taskId) === true;
    const rows = daemon.sessions.map((s) => sessionRow(s, { residentName, residentIsCopilot, needsYou }));
    if (query.kind?.includes("task")) rows.push(...(daemon.backlog ?? []));
    return Response.json({ sessions: orderRows(filterRows(rows, query, repoFilters, hereRoot)) });
  };
}

function harness(fetch: CliIo["fetch"], over: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t), stderr: (t) => err.push(t), env: { MISSION_API_TOKEN: "test-token" },
    cwd: "/work/mission-control", stdinIsTty: false, now: () => NOW, ...(fetch ? { fetch } : {}), ...over,
  };
  return { io, out, err, text: () => out.join("") };
}

const ALL_THREE: Daemon = {
  sessions: [COPILOT_SESSION, ADHOC_SESSION, TASK_SESSION, RESIDENT_SESSION],
  residents: { "task-id-2": "Dependency Watcher", "task-id-4": "Helper" },
  copilots: ["task-id-4"],
  repos: ["/work/mission-control", "/work/other-repo"],
};

const header = (text: string) => text.split("\n")[0]!;

test("ls prints one row per session with the default columns in order, and exits 0 (criterion 1)", async () => {
  const h = harness(fakeDaemon(ALL_THREE));
  assert.equal(await runCli(["ls", "--all"], h.io), 0);
  const lines = h.text().trimEnd().split("\n");
  assert.equal(lines.length, 4);
  assert.deepEqual(header(h.text()).split(/\s{2,}/).map((c) => c.trim()).filter(Boolean),
    ["NAME", "KIND", "STATE", "PROVIDER", "MODEL", "TASK", "REPO@BRANCH", "ACTIVE", "ASK"]);
  const task = lines.find((l) => l.startsWith("Granite"))!;
  assert.match(task, /^Granite\s+task\s+working\s+Claude Code\s+Opus 4\.8\s+Add the ls command\s+mission-control@feat\/ls\s+2m ago$/);
  const resident = lines.find((l) => l.startsWith("Watcher"))!;
  assert.match(resident, /^Watcher\s+resident\s+idle\s+Codex\s+GPT-5 Codex\s+Dependency Watcher\s+other-repo@main\s+10m ago$/);
  const copilot = lines.find((l) => l.startsWith("pi 200"))!;
  assert.match(copilot, /^pi 200\s+copilot\s+idle\s+Pi\s+-\s+Helper\s+-\s+3h ago$/);
  assert.doesNotMatch(h.text(), /adhoc-session/, "an ad-hoc session is never listed");
  assert.deepEqual(h.err, []);
});

test("a session with an open attention-inbox item shows the marker and sorts first (criterion 2)", async () => {
  const h = harness(fakeDaemon({ ...ALL_THREE, needsYou: [COPILOT_SESSION.id] }));
  assert.equal(await runCli(["ls", "--all"], h.io), 0);
  const rows = h.text().trimEnd().split("\n").slice(1);
  assert.match(rows[0]!, /^pi 200\b.*needs you$/);
  assert.match(rows[1]!, /^Granite\b/, "then the working row");
  assert.doesNotMatch(rows[1]! + rows[2]!, /needs you/);
});

test("rows sort needs-you, then working, then the rest by recent activity", () => {
  const rows = [COPILOT_SESSION, RESIDENT_SESSION, TASK_SESSION, session({ id: "x1", name: "newest", state: "idle", lastActivity: NOW - 1000 })]
    .map((s) => sessionRow(s, { residentName: () => null, needsYou: new Set([COPILOT_SESSION.id]) }));
  assert.deepEqual(orderRows(rows).map((r) => r.name), ["pi 200", "Granite", "newest", "Watcher"]);
});

test("PROVIDER shows the harness display name, never the internal value (criterion 3)", async () => {
  const h = harness(fakeDaemon(ALL_THREE));
  await runCli(["ls", "--all"], h.io);
  for (const label of ["Claude Code", "Codex", "Pi"]) assert.match(h.text(), new RegExp(`\\b${label}\\b`));
  for (const raw of ["claude", "codex"]) assert.doesNotMatch(h.text(), new RegExp(`\\b${raw}\\b`));
});

test("-o wide adds runtime, effort, cost, context, start time and the repository path (criterion 4)", async () => {
  const h = harness(fakeDaemon(ALL_THREE));
  assert.equal(await runCli(["ls", "--all", "-o", "wide"], h.io), 0);
  const heads = header(h.text()).split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
  assert.deepEqual(heads, ["NAME", "KIND", "STATE", "PROVIDER", "MODEL", "TASK", "REPO@BRANCH", "ACTIVE",
    "RUNTIME", "EFFORT", "COST", "CONTEXT", "STARTED", "ASK", "REPO PATH"]);
  const task = h.text().split("\n").find((l) => l.startsWith("Granite"))!;
  assert.match(task, /sdk\s+high\s+\$1\.50\s+41%\s+\d{4}-\d\d-\d\d \d\d:\d\d\s+\/work\/mission-control$/);
});

test("--json parses against the shared schema, carries session and task ids, and is all of stdout (criterion 4)", async () => {
  const h = harness(fakeDaemon({ ...ALL_THREE, needsYou: [TASK_SESSION.id] }));
  assert.equal(await runCli(["ls", "--all", "--json"], h.io), 0);
  assert.equal(h.out.length, 1);
  assert.ok(h.text().endsWith("\n"));
  const parsed = SessionListSchema.parse(JSON.parse(h.text()));
  assert.deepEqual(h.err, []);
  const task = parsed.sessions.find((r) => r.name === "Granite")!;
  assert.equal(task.sessionId, "sdk:task-session-id");
  assert.equal(task.taskId, "task-id-1");
  assert.equal(task.agent, "claude");
  assert.equal(task.provider, "Claude Code");
  assert.equal(task.kind, "task");
  assert.equal(task.needsYou, true);
  assert.equal(task.repoRoot, "/work/mission-control");
  assert.equal(parsed.sessions.find((r) => r.kind === "resident")!.task, "Dependency Watcher");
  const copilot = parsed.sessions.find((r) => r.kind === "copilot")!;
  assert.equal(copilot.taskId, "task-id-4", "--json rows carry kind, copilot for the shipped helpers");
  assert.equal(parsed.sessions.some((r) => r.kind === "ad-hoc"), false);
  // `-o json` is the same output.
  const again = harness(fakeDaemon({ ...ALL_THREE, needsYou: [TASK_SESSION.id] }));
  await runCli(["ls", "--all", "-o", "json"], again.io);
  assert.equal(again.text(), h.text());
});

test("filters narrow the list and combine as AND (criterion 5)", async () => {
  const daemon: Daemon = { ...ALL_THREE, sessions: [...ALL_THREE.sessions, ENDED_SESSION] };
  const names = async (...args: string[]) => {
    const h = harness(fakeDaemon(daemon));
    assert.equal(await runCli(["ls", "--all", "--json", ...args], h.io), 0, args.join(" "));
    return (JSON.parse(h.text()) as { sessions: SessionRow[] }).sessions.map((r) => r.name).sort();
  };
  assert.deepEqual(await names("--here"), ["Granite"], "cwd is inside mission-control");
  assert.deepEqual(await names("--repo", "other-repo"), ["Watcher"]);
  assert.deepEqual(await names("--repo", "OTHER-REPO"), ["Watcher"], "name matches in any case");
  assert.deepEqual(await names("--repo", "/work/other-repo"), ["Watcher"], "or by path");
  assert.deepEqual(await names("--repo", "other-repo", "--repo", "mission-control"), ["Granite", "Watcher"], "repeat is OR within a filter");
  assert.deepEqual(await names("--state", "working"), ["Granite"]);
  assert.deepEqual(await names("--state", "idle"), ["Watcher", "pi 200"]);
  assert.deepEqual(await names("--state", "Idle", "--state", "working"), ["Granite", "Watcher", "pi 200"]);
  assert.deepEqual(await names("--provider", "codex"), ["Watcher"]);
  assert.deepEqual(await names("--provider", "Claude Code"), ["Granite"], "display name, any case");
  assert.deepEqual(await names("--provider", "pi", "--provider", "codex"), ["Watcher", "pi 200"]);
  assert.deepEqual(await names("--here", "--state", "idle"), [], "intersection of two filters");
  assert.deepEqual(await names("--repo", "other-repo", "--provider", "codex", "--state", "idle"), ["Watcher"]);
  assert.deepEqual(await names("--repo", "other-repo", "--provider", "claude"), []);
});

test("--here outside a repository exits 2 and says so (criterion 5)", async () => {
  const h = harness(fakeDaemon(ALL_THREE), { cwd: "/tmp/not-a-repo" });
  assert.equal(await runCli(["ls", "--here"], h.io), 2);
  assert.deepEqual(h.out, []);
  assert.match(h.err.join(""), /--here needs a repository, and \/tmp\/not-a-repo is not inside one/);
});

test("an unknown state or provider exits 2 with a did-you-mean and the valid choices", async () => {
  const state = harness(fakeDaemon(ALL_THREE));
  assert.equal(await runCli(["ls", "--state", "workin"], state.io), 2);
  assert.match(state.err.join(""), /unknown state workin\. Did you mean working\? Valid states: starting, idle, working,/);
  const prefix = harness(fakeDaemon(ALL_THREE));
  assert.equal(await runCli(["ls", "--provider", "cla"], prefix.io), 2, "a prefix is not a match");
  assert.match(prefix.err.join(""), /Valid providers: claude, codex, pi, gemini/);
  const flag = harness(fakeDaemon(ALL_THREE));
  assert.equal(await runCli(["ls", "--frobnicate"], flag.io), 2);
  assert.match(flag.err.join(""), /unknown flag --frobnicate/);
  const stray = harness(fakeDaemon(ALL_THREE));
  assert.equal(await runCli(["ls", "extra"], stray.io), 2);
  const bad = harness(fakeDaemon(ALL_THREE));
  assert.equal(await runCli(["ls", "-o", "yaml"], bad.io), 2);
  const none = harness(fakeDaemon(ALL_THREE));
  assert.equal(await runCli(["ls", "--repo"], none.io), 2);
});

test("--all lists every kind and no longer adds ended sessions; --state ended names them (criterion 1)", async () => {
  const daemon: Daemon = { ...ALL_THREE, sessions: [...ALL_THREE.sessions, ENDED_SESSION, session({ id: "rec", name: "parked", state: "exited", task: { id: "task-rec", title: "Parked", kind: "ship" }, managedEpisode: { state: "recoverable" } })] };
  const all = harness(fakeDaemon(daemon));
  assert.equal(await runCli(["ls", "--all"], all.io), 0);
  assert.doesNotMatch(all.text(), /Basalt|parked/, "--all adds no ended or recoverable session");
  const calls: string[] = [];
  const ended = harness(fakeDaemon(daemon, calls));
  assert.equal(await runCli(["ls", "--state", "ended"], ended.io), 0);
  assert.match(ended.text(), /^Basalt\s+task\s+ended\s+Claude Code/m);
  assert.doesNotMatch(calls[0]!, /all=1/, "ls never sends all=1");
  assert.match(calls[0]!, /state=ended/);
  const recoverable = harness(fakeDaemon(daemon));
  assert.equal(await runCli(["ls", "--state", "recoverable", "--all"], recoverable.io), 0);
  assert.match(recoverable.text(), /^parked\s+task\s+recoverable\s/m, "recoverable names itself the same way");
});

const KIND_DAEMON: Daemon = {
  sessions: [
    TASK_SESSION, RESIDENT_SESSION, COPILOT_SESSION, ADHOC_SESSION, ENDED_SESSION,
    session({ id: "sdk:shepherd", agent: "claude", runtime: "sdk", name: "Shepherd", state: "idle", lastActivity: NOW - 4 * MINUTE,
      task: { id: "task-shepherd", title: "shepherd loop", kind: "resident" } }),
    session({ id: "sdk:sidekick", agent: "claude", runtime: "sdk", name: "Sidekick", state: "idle", lastActivity: NOW - 6 * MINUTE,
      task: { id: "task-sidekick", title: "sidekick loop", kind: "resident" } }),
    session({ id: "sdk:copilot", agent: "claude", runtime: "sdk", name: "Copilot", state: "idle", lastActivity: NOW - 7 * MINUTE,
      task: { id: "task-copilot", title: "copilot loop", kind: "resident" } }),
  ],
  residents: {
    "task-id-2": "Dependency Watcher", "task-id-4": "Sidekick", "task-shepherd": "Agent Shepherd",
    "task-sidekick": "Sidekick", "task-copilot": "Copilot",
  },
  copilots: ["task-id-4", "task-sidekick", "task-copilot"],
  backlog: [{
    sessionId: "task-backlog", taskId: "task-backlog", kind: "task", name: "Saved idea", state: "backlog", agent: "claude",
    provider: "Claude Code", task: "Saved idea", needsYou: false,
  }],
};

test("kind flags select, and each flag combination sends the expected kind query (criteria 1 and 3)", async () => {
  const cases: [string[], string[]][] = [
    [[], ["task"]],
    [["--tasks"], ["task"]],
    [["--residents"], ["resident"]],
    [["--copilot"], ["copilot"]],
    [["--residents", "--copilot"], ["resident", "copilot"]],
    [["--tasks", "--residents"], ["task", "resident"]],
    [["--all"], ["task", "resident", "copilot"]],
  ];
  for (const [flags, kinds] of cases) {
    const calls: string[] = [];
    const h = harness(fakeDaemon(KIND_DAEMON, calls));
    assert.equal(await runCli(["ls", "--json", ...flags], h.io), 0, flags.join(" "));
    const url = new URL(calls[0]!);
    assert.deepEqual(url.searchParams.getAll("kind"), kinds, flags.join(" ") || "bare");
    assert.equal(url.searchParams.has("all"), false, "all=1 is never sent");
    assert.equal(url.searchParams.getAll("kind").includes("ad-hoc"), false);
  }
});

test("the kinds list exactly what the spec names, and no mode lists the ad-hoc session (criterion 1)", async () => {
  const names = async (...args: string[]) => {
    const h = harness(fakeDaemon(KIND_DAEMON));
    assert.equal(await runCli(["ls", "--json", ...args], h.io), 0, args.join(" "));
    return (JSON.parse(h.text()) as { sessions: SessionRow[] }).sessions.map((r) => r.name).sort();
  };
  assert.deepEqual(await names(), ["Granite", "Saved idea"], "running and backlog tasks");
  assert.deepEqual(await names("--residents"), ["Watcher", "Shepherd"].sort());
  assert.deepEqual(await names("--copilot"), ["Copilot", "Sidekick", "pi 200"].sort());
  assert.deepEqual(await names("--residents", "--copilot"), ["Copilot", "Shepherd", "Sidekick", "Watcher", "pi 200"]);
  assert.deepEqual(await names("--all"), ["Copilot", "Granite", "Saved idea", "Shepherd", "Sidekick", "Watcher", "pi 200"]);
  assert.deepEqual(await names("--state", "ended"), ["Basalt"], "the ended task session, named by state");
  for (const args of [[], ["--residents"], ["--copilot"], ["--all"], ["--state", "ended"]]) {
    assert.equal((await names(...args)).includes("adhoc-session"), false, `${args.join(" ") || "bare"} never lists ad-hoc`);
  }
});

test("--all with a kind flag exits 2 and says to drop it (criterion 3)", async () => {
  for (const flag of ["--tasks", "--residents", "--copilot"]) {
    const calls: string[] = [];
    const h = harness(fakeDaemon(KIND_DAEMON, calls));
    assert.equal(await runCli(["ls", "--all", flag], h.io), 2, flag);
    assert.deepEqual(h.out, []);
    assert.match(h.err.join(""), new RegExp(`--all already lists every kind; drop ${flag}`));
    assert.deepEqual(calls, [], "it never reached the daemon");
  }
});

test("--here keeps its AND with the kind selection: a resident with no repository is not here (criterion 2)", async () => {
  const names = async (...args: string[]) => {
    const h = harness(fakeDaemon({ ...KIND_DAEMON, repos: ["/work/mission-control", "/work/other-repo"] }));
    assert.equal(await runCli(["ls", "--json", "--here", ...args], h.io), 0, args.join(" "));
    return (JSON.parse(h.text()) as { sessions: SessionRow[] }).sessions.map((r) => r.name).sort();
  };
  assert.deepEqual(await names(), ["Granite"], "running tasks here; the backlog task has no repository");
  assert.deepEqual(await names("--all"), ["Granite"], "residents and copilots outside the repository are not here");
  const state = harness(fakeDaemon(KIND_DAEMON));
  assert.equal(await runCli(["ls", "--json", "--residents", "--state", "idle"], state.io), 0);
  assert.deepEqual((JSON.parse(state.text()) as { sessions: SessionRow[] }).sessions.map((r) => r.name).sort(), ["Shepherd", "Watcher"]);
});

test("a backlog task reads task / backlog, and KIND follows NAME in default and wide tables (criterion 4)", async () => {
  for (const wide of [[], ["-o", "wide"]]) {
    const h = harness(fakeDaemon(KIND_DAEMON));
    assert.equal(await runCli(["ls", "--all", ...wide], h.io), 0);
    const heads = header(h.text()).split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
    assert.deepEqual(heads.slice(0, 3), ["NAME", "KIND", "STATE"]);
    assert.match(h.text(), /^Saved idea\s+task\s+backlog\s/m);
    assert.match(h.text(), /^Sidekick\s+copilot\s/m);
  }
});

test("row state maps the harness state, and a recoverable episode wins over exited", () => {
  assert.equal(sessionRowState({ state: "working" }), "working");
  assert.equal(sessionRowState({ state: "exited" }), "ended");
  assert.equal(sessionRowState({ state: "exited", managedEpisode: { state: "recoverable" } } as never), "recoverable");
  assert.equal(sessionRowState({ state: "idle", managedEpisode: { state: "live" } } as never), "idle");
});

test("at 80 columns no line is longer than 80, wide or not, with or without colour (criterion 7)", async () => {
  const long = session({
    id: "sdk:long", name: "a-very-long-session-name-that-keeps-going", state: "awaiting_review", runtime: "sdk",
    repoRoot: "/work/a-repository-with-a-rather-long-name", gitBranch: "feature/a-branch-name-that-is-also-quite-long",
    task: { id: "t", title: "A task title that is much longer than any terminal would want to show", kind: "ship" },
    meta: { model: "Opus 4.8 (1M context, extended)", thinkingLevel: "high", contextPct: 99 }, cost: { costUsd: 123.456 },
    lastActivity: NOW - 5 * MINUTE, startedAt: NOW - 100 * MINUTE,
  });
  const daemon: Daemon = { sessions: [long, ...ALL_THREE.sessions], needsYou: ["sdk:long"], residents: ALL_THREE.residents };
  for (const wide of [[], ["-o", "wide"]]) {
    for (const tty of [false, true]) {
      const h = harness(fakeDaemon(daemon), { columns: 80, stdoutIsTty: tty });
      assert.equal(await runCli(["ls", "--all", ...wide], h.io), 0);
      for (const line of h.text().trimEnd().split("\n")) {
        assert.ok([...stripAnsi(line)].length <= 80, `${stripAnsi(line).length} wide: ${stripAnsi(line)}`);
      }
      assert.match(stripAnsi(h.text()), /…/, "flexible columns end in an ellipsis");
    }
  }
  // No terminal width, no truncation: a pipe gets whole values.
  const piped = harness(fakeDaemon(daemon));
  await runCli(["ls", "--all"], piped.io);
  assert.match(piped.text(), /A task title that is much longer than any terminal would want to show/);
});

test("output has no escape sequence under NO_COLOR, --no-color or a non-terminal stdout; a terminal gets colour (criterion 7)", async () => {
  const daemon: Daemon = { ...ALL_THREE, needsYou: [TASK_SESSION.id] };
  const run = async (over: Partial<CliIo>, args: string[] = []) => {
    const h = harness(fakeDaemon(daemon), over);
    assert.equal(await runCli(["ls", "--all", ...args], h.io), 0);
    return h.text();
  };
  const ESC = String.fromCharCode(27);
  assert.ok((await run({ stdoutIsTty: true })).includes(ESC), "a terminal gets colour");
  assert.ok(!(await run({ stdoutIsTty: false })).includes(ESC));
  assert.ok(!(await run({ stdoutIsTty: true, env: { MISSION_API_TOKEN: "t", NO_COLOR: "1" } })).includes(ESC));
  assert.ok(!(await run({ stdoutIsTty: true }, ["--no-color"])).includes(ESC));
  assert.ok(!(await run({ stdoutIsTty: true }, ["--json"])).includes(ESC));
  assert.equal(colorFor({ env: { NO_COLOR: "" }, stdoutIsTty: true }), true, "an empty NO_COLOR does not count");
  assert.equal(colorFor({ env: { TERM: "dumb" }, stdoutIsTty: true }), false);
});

test("an unreachable daemon, a refused token and headless mode off print what mctl status prints, and exit 1 (criterion 8)", async () => {
  const cases: [string, NonNullable<CliIo["fetch"]>][] = [
    ["unreachable", async () => { throw new Error("ECONNREFUSED"); }],
    ["token refused", async () => Response.json({ error: "unauthorized" }, { status: 401 })],
    ["headless off", async () => Response.json({ error: "This feature is disabled.", feature: "headless-mode" }, { status: 404 })],
    ["server error", async () => new Response("boom", { status: 500 })],
  ];
  for (const [label, fetch] of cases) {
    const status = harness(fetch);
    const listing = harness(fetch);
    assert.equal(await runCli(["status"], status.io), 1, label);
    assert.equal(await runCli(["ls"], listing.io), 1, label);
    assert.deepEqual(listing.out, [], label);
    const problem = (lines: string[], name: string) => lines.join("").replace(`mctl ${name}: `, "");
    assert.equal(problem(listing.err, "ls"), problem(status.err, "status"), label);
    assert.ok(problem(listing.err, "ls").length > 20, label);
    // Also in JSON mode: stdout stays empty and the failure is on stderr.
    const json = harness(fetch);
    assert.equal(await runCli(["ls", "--json"], json.io), 1, label);
    assert.deepEqual(json.out, []);
  }
});

test("a daemon answer this mctl cannot read is a failure, not an empty list", async () => {
  const h = harness(async () => Response.json({ sessions: [{ nope: true }] }));
  assert.equal(await runCli(["ls"], h.io), 1);
  assert.match(h.err.join(""), /not one this mctl reads/);
});

test("no sessions prints one line suggesting the next step and exits 0 (criterion 9)", async () => {
  const none = harness(fakeDaemon({ sessions: [] }));
  assert.equal(await runCli(["ls"], none.io), 0);
  assert.equal(none.text(), "No live sessions. Start one with `mctl run`, or from Dispatch in Mission Control.\n");
  const filtered = harness(fakeDaemon(ALL_THREE));
  assert.equal(await runCli(["ls", "--repo", "nowhere", "--state", "idle"], filtered.io), 0);
  assert.equal(filtered.text(), "No sessions match --repo nowhere --state idle. Drop a filter to see more, or use --state ended to include ended sessions.\n");
  const named = harness(fakeDaemon(ALL_THREE));
  assert.equal(await runCli(["ls", "--residents", "--repo", "nowhere", "--state", "ended"], named.io), 0);
  assert.equal(named.text(), "No sessions match --residents --repo nowhere --state ended. Drop a filter to see more.\n", "ended is already named, so no hint to add it");
  const json = harness(fakeDaemon({ sessions: [] }));
  assert.equal(await runCli(["ls", "--all", "--json"], json.io), 0);
  assert.deepEqual(JSON.parse(json.text()), { sessions: [] });
});

test("no row is named by an id alone in human output (criterion 10)", async () => {
  const unnamed = session({ id: "sdk:0a1b2c3d", name: "named-by-session", state: "idle", lastActivity: NOW });
  const h = harness(fakeDaemon({ ...ALL_THREE, sessions: [...ALL_THREE.sessions, unnamed] }));
  await runCli(["ls", "--all", "-o", "wide"], h.io);
  for (const row of [TASK_SESSION, RESIDENT_SESSION, ADHOC_SESSION, unnamed]) {
    assert.ok(!h.text().includes(row.id), `${row.id} stays in --json`);
    assert.ok(!h.text().includes((row.task as { id?: string } | null)?.id ?? "no-task-id"));
  }
  const rows = SessionListSchema.parse({ sessions: [TASK_SESSION, RESIDENT_SESSION, ADHOC_SESSION].map((s) => sessionRow(s, { residentName: () => null, needsYou: new Set() })) });
  for (const row of rows.sessions) assert.notEqual(row.name, row.sessionId);
});

test("docs/cli.md documents the command and mctl ls --help matches it (criterion 11)", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const doc = readFileSync(`${root}docs/cli.md`, "utf8");
  const help = harness(undefined);
  assert.equal(await runCli(["ls", "--help"], help.io), 0);
  assert.equal(help.text(), `usage: ${ls.usage}\n\n${ls.summary}\n`);
  assert.ok(doc.includes(ls.usage), "the usage line is in the doc");
  assert.ok(doc.includes(ls.summary), "the summary is in the doc");
  assert.match(readFileSync(`${root}docs/README.md`, "utf8"), /\(cli\.md\)/);
  for (const flag of ["--tasks", "--residents", "--copilot", "--all", "--here", "--repo", "--state", "--provider", "--json", "-o wide", "--no-color"]) {
    assert.ok(doc.includes(flag), `${flag} is documented`);
  }
  assert.doesNotMatch(doc, /\u2014/, "no em dash in project prose");
  const listed = await runCli(["--help"], help.io);
  assert.equal(listed, 0);
  assert.match(help.text(), /^  ls\s+List the live sessions/m);
});

test("the presentation layer: tables fit and never wrap, times are relative, choices match exactly, flags parse", () => {
  const columns = [{ header: "NAME", flexible: true }, { header: "STATE" }, { header: "TASK", flexible: true }];
  const rows = [["averyveryverylongname", "idle", "another long cell"], ["short", "working", "-"]];
  const fitted = renderTable(columns, rows, { maxWidth: 30 });
  for (const line of fitted) assert.ok([...line].length <= 30, line);
  assert.match(fitted[1]!, /…/);
  assert.match(fitted[1]!, /idle/, "fixed columns keep their text");
  assert.deepEqual(renderTable(columns, rows).map((l) => l.trimEnd() === l), [true, true, true], "no trailing spaces");
  // An absurdly narrow terminal still never overflows.
  for (const line of renderTable(columns, rows, { maxWidth: 12 })) assert.ok([...line].length <= 12, line);

  assert.equal(relativeTime(NOW - 4000, NOW), "just now");
  assert.equal(relativeTime(NOW - 45_000, NOW), "45s ago");
  assert.equal(relativeTime(NOW - 2 * MINUTE, NOW), "2m ago");
  assert.equal(relativeTime(NOW - 3 * 60 * MINUTE, NOW), "3h ago");
  assert.equal(relativeTime(NOW - 50 * 60 * MINUTE, NOW), "2d ago");
  assert.equal(relativeTime(NOW + MINUTE, NOW), "just now");

  const choices = [{ slug: "claude", label: "Claude Code" }, { slug: "codex", label: "Codex" }];
  const claude = matchChoice("provider", "CLAUDE CODE", choices);
  assert.equal(claude.ok && claude.slug, "claude");
  const codex = matchChoice("provider", "Codex", choices);
  assert.equal(codex.ok && codex.slug, "codex");
  const miss = matchChoice("provider", "codx", choices);
  assert.equal(miss.ok, false);
  assert.match(miss.ok ? "" : miss.message, /Did you mean codex\?.*Valid providers: claude, codex/);

  const parsed = parseArgs(["-o", "wide", "--repo=a", "--repo", "b", "--all"], [
    { name: "output", short: "o", takesValue: true },
    { name: "repo", takesValue: true, repeatable: true },
    { name: "all", takesValue: false },
  ]);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.ok && parsed.args.values.get("repo"), ["a", "b"]);
  assert.deepEqual(parsed.ok && parsed.args.values.get("output"), ["wide"]);
  assert.ok(parsed.ok && parsed.args.flags.has("all"));
  assert.equal(parseArgs(["-o", "a", "-o", "b"], [{ name: "output", short: "o", takesValue: true }]).ok, false, "a single-value flag is given once");
});

test("a relative --repo path is anchored at the caller's directory, segments kept, before it is sent", async () => {
  const calls: string[] = [];
  const h = harness(fakeDaemon(ALL_THREE, calls), { cwd: "/work" });
  assert.equal(await runCli(["ls", "--repo", "./other-repo", "--repo", "../work/mission-control", "--repo", "plain-name", "--repo", "~/code/x"], h.io), 0);
  const sent = new URL(calls[0]!).searchParams.getAll("repo");
  assert.deepEqual(sent.slice(0, 3), ["/work/./other-repo", "/work/../work/mission-control", "plain-name"], "paths are absolute with their segments kept for the daemon, names untouched");
  const withHome = harness(fakeDaemon(ALL_THREE, calls), { cwd: "/work", env: { MISSION_API_TOKEN: "t", HOME: "/home/me" } });
  await runCli(["ls", "--repo", "~/code/x"], withHome.io);
  assert.deepEqual(new URL(calls[1]!).searchParams.getAll("repo"), ["/home/me/code/x"]);
  // End to end: the relative path now finds the repository's sessions.
  const found = harness(fakeDaemon(ALL_THREE), { cwd: "/work" });
  await runCli(["ls", "--all", "--json", "--repo", "./other-repo"], found.io);
  assert.deepEqual((JSON.parse(found.text()) as { sessions: SessionRow[] }).sessions.map((r) => r.name), ["Watcher"]);
});

test("wide output at 80 columns keeps the whole needs-you marker", async () => {
  const h = harness(fakeDaemon({ ...ALL_THREE, sessions: [TASK_SESSION], needsYou: [TASK_SESSION.id] }), { columns: 80 });
  assert.equal(await runCli(["ls", "--all", "-o", "wide"], h.io), 0);
  for (const line of h.text().trimEnd().split("\n")) assert.ok([...line].length <= 80, line);
  assert.match(h.text().split("\n")[1]!, /needs you/);
  assert.match(h.text().split("\n")[0]!, /\bASK\b/);
});

test("tables measure terminal columns, so double-width text never overflows, and clusters stay whole", () => {
  assert.equal(displayWidth("abc"), 3);
  assert.equal(displayWidth("日本語"), 6);
  assert.equal(displayWidth("e\u0301"), 1, "a combining accent adds no column");
  assert.equal(displayWidth("👩\u200d💻"), 2, "an emoji sequence is one cluster");
  const columns = [{ header: "NAME", flexible: true }, { header: "STATE" }];
  const lines = renderTable(columns, [["日本語のセッション名前です", "idle"], ["👩\u200d💻👩\u200d💻👩\u200d💻👩\u200d💻", "idle"]], { maxWidth: 20 });
  for (const line of lines) assert.ok(displayWidth(line) <= 20, line + " is " + displayWidth(line));
  assert.match(lines[1]!, /…/);
  assert.ok(!lines[2]!.includes("\u200d" + "…"), "no half cluster before the ellipsis");
});

test("control characters in a cell never reach the terminal", async () => {
  const ESC = String.fromCharCode(27);
  assert.equal(sanitizeCell("a\nb\tc" + ESC + "[31mred"), "a b c [31mred");
  const hostile = session({ id: "sdk:h", name: "evil" + ESC + "]0;pwned\u0007\nname", state: "idle", lastActivity: NOW, repoRoot: "/work/x\ty", gitBranch: "b", task: { id: "t-h", title: "t", kind: "ship" } });
  for (const over of [{}, { stdoutIsTty: true, env: { MISSION_API_TOKEN: "t", NO_COLOR: "1" } }]) {
    const h = harness(fakeDaemon({ sessions: [hostile] }), over);
    assert.equal(await runCli(["ls", "--all", "-o", "wide"], h.io), 0);
    const lines = h.text().trimEnd().split("\n");
    assert.equal(lines.length, 2, "one header and one row, however the name is spelled");
    for (const char of h.text()) assert.ok(char === "\n" || char.codePointAt(0)! >= 0x20, "no control character but the line feeds");
  }
});

test("wide output that cannot fit leaves extra columns out and says so, instead of cutting every value", async () => {
  const asking = session({ id: "sdk:a", name: "asker", state: "awaiting_input", runtime: "sdk", lastActivity: NOW, startedAt: NOW - MINUTE, repoRoot: "/work/r", gitBranch: "main", meta: { model: "Opus 4.8" }, task: { id: "t-a", title: "ask", kind: "ship" } });
  const h = harness(fakeDaemon({ sessions: [asking], needsYou: [asking.id] }), { columns: 80 });
  assert.equal(await runCli(["ls", "--all", "-o", "wide"], h.io), 0);
  const [head, row] = h.text().trimEnd().split("\n");
  for (const line of [head!, row!]) assert.ok([...line].length <= 80, line);
  assert.match(row!, /awaiting input/, "the state keeps its whole value");
  assert.match(row!, /needs you/);
  assert.doesNotMatch(row!, /awai\u2026|20\u2026/);
  assert.doesNotMatch(head!, /STARTED|REPO PATH/);
  assert.match(h.err.join(""), /80 columns is too narrow for -o wide; left out .*STARTED/);
  // With room, nothing is dropped and nothing is said.
  const roomy = harness(fakeDaemon({ sessions: [asking] }), { columns: 200 });
  await runCli(["ls", "--all", "-o", "wide"], roomy.io);
  assert.match(roomy.text(), /STARTED/);
  assert.deepEqual(roomy.err, []);
});

test("flag emoji count as two columns", () => {
  assert.equal(displayWidth("\u{1F1FA}\u{1F1F8}"), 2);
});
