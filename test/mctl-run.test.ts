// `mctl run`: create and start a task from the command line. Commands run through the CLI's
// injectable IO and fetch seam against a fake daemon. The fake answers catalogs from the real
// builders of `GET /dispatch/catalog/:name` and answers `POST /dispatch/run` with the real planner
// (`planRun`), so the defaults and the refusals under test are the daemon's own, not a copy.
import { BUILTIN_WORKFLOW_DEFAULTS } from "../src/shared/task.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { COMMANDS } from "../src/cli/commands/index.ts";
import { command as run, parseTimeout, summaryLines } from "../src/cli/commands/run.ts";
import type { CliIo } from "../src/cli/commands/index.ts";
import { runCli, usageText } from "../src/cli/index.ts";
import { stripAnsi } from "../src/cli/present/style.ts";
import { kindsCatalog, modelsCatalog, reposCatalog, workflowsCatalog } from "../src/server/home-dispatch/catalog.ts";
import { planRun, runStatus, type RunFacts } from "../src/server/home-dispatch/run.ts";
import { CONDUCTOR_UNAVAILABLE_DETAIL } from "../src/shared/conductor-integration.ts";
import {
  RUN_STEPS,
  RunAnswerSchema,
  RunRefusalSchema,
  RunRequestSchema,
  RunResultSchema,
  RunStatusSchema,
  type RunRefusal,
  type RunRequest,
  type RunStatus,
} from "../src/shared/home-dispatch-run.ts";
import type { Task } from "../src/shared/types.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const WORKFLOWS = [
  { id: "builtin-workflow:no-mistakes-review", name: "No Mistakes Review" },
  { id: "builtin-workflow:bug-fix-review", name: "Bug Fix Review" },
  { id: "wf-custom-1", name: "Nightly Audit" },
];
const REPOS = ["/work/mission-control", "/work/other-repo"];

/** The daemon's facts, as fixtures; the rules that read them are the real ones. */
const FACTS: RunFacts = {
  conductorEnabled: false,
  workflows: WORKFLOWS,
  configured: {},
  builtinDefaults: BUILTIN_WORKFLOW_DEFAULTS.v1,
  planStorage: "repository",
  modelChoices: (agent) => modelsCatalog().providers.find((p) => p.slug === agent)!.models.map((m) => ({ id: m.slug, label: m.name })),
  defaultAgent: () => "claude",
  defaultModel: (agent) => (agent === "claude" ? "claude-opus-5-5" : null),
  defaultEffort: (agent) => (agent === "claude" ? "high" : null),
  agentUnavailable: () => null,
  workflowNeedsLive: () => false,
  persona: () => null,
  taskName: () => null,
  callSignsInUse: () => [],
};

interface FakeDaemon {
  /** Facts the daemon's real planner reads. */
  facts: RunFacts;
  /** Every request to `/dispatch/run`, in order. */
  creates: RunRequest[];
  /** Every URL called, in order. */
  urls: string[];
  /** What the status route answers on each poll, in order; the last repeats. */
  polls: RunStatus[];
  /** Repositories the daemon refuses to start Workflow work in, with the reason. */
  untrusted: Map<string, RunRefusal>;
  /** Workspace repositories the catalog lists; the default fixture's when absent. */
  repos?: string[];
  /** The provider choices exposed by both the catalog and the run planner. */
  models?: Awaited<ReturnType<typeof liveModelChoices>>;
  /** A refusal the daemon gives after the task exists is a poll that says so; this is the one before. */
  headlessOff: boolean;
  /** Answers a status read itself, such as one that hangs or reports the gate; the scripted polls otherwise. */
  statusRead?: (init: { signal?: AbortSignal }) => Promise<Response>;
}

function status(outcome: RunStatus["outcome"], over: Partial<RunStatus> = {}): RunStatus {
  return {
    outcome,
    taskStatus: outcome === "running" ? "running" : outcome === "refused" ? "failed" : "dispatching",
    task: { id: "task-1", title: "Fix the flaky login test", callSign: "Granite", branch: "mc/fix-flaky-login" },
    ...over,
  };
}

function daemon(over: Partial<FakeDaemon> = {}): FakeDaemon {
  return { facts: FACTS, creates: [], urls: [], polls: [status("running")], untrusted: new Map(), headlessOff: false, ...over };
}

function fetcher(state: FakeDaemon): NonNullable<CliIo["fetch"]> {
  let poll = 0;
  return async (url, init) => {
    const parsed = new URL(url);
    state.urls.push(parsed.pathname + parsed.search);
    const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code });
    if (state.headlessOff) return json({ error: "This feature is disabled.", feature: "headless-mode" }, 404);
    const catalog = /^\/dispatch\/catalog\/(.+)$/.exec(parsed.pathname)?.[1];
    if (catalog === "kinds") return json(kindsCatalog());
    if (catalog === "workflows") return json(workflowsCatalog({ workflows: WORKFLOWS, configured: {}, builtinDefaults: BUILTIN_WORKFLOW_DEFAULTS.v1, planStorage: "repository" }));
    if (catalog === "models") return json(modelsCatalog(state.models));
    if (catalog === "repos") {
      const here = parsed.searchParams.get("here");
      const listed = state.repos ?? REPOS;
      const holds = listed.find((repo) => here === repo || here?.startsWith(repo + "/")) ?? null;
      const pathParam = parsed.searchParams.get("path");
      const pathHolds = pathParam === null ? undefined : (listed.find((repo) => pathParam === repo || pathParam.startsWith(repo + "/")) ?? null);
      return json(reposCatalog(listed, holds, pathHolds));
    }
    if (parsed.pathname === "/dispatch/run" && init?.method === "POST") {
      const request = RunRequestSchema.parse(JSON.parse(String(init.body)));
      state.creates.push(request);
      const models = state.models;
      const planned = planRun(request, models ? { ...state.facts, modelChoices: (agent) => models[agent] } : state.facts);
      if (!planned.ok) return json(planned.refusal, 400);
      const blocked = state.untrusted.get(request.repo);
      if (blocked) return json(blocked, 409);
      if (request.dryRun) return json({ preview: true, plan: planned.plan });
      return json({ preview: false, plan: planned.plan, task: { id: "task-1", title: "Fix the flaky login test", callSign: "Granite" } });
    }
    if (parsed.pathname === "/dispatch/runs/task-1" && state.statusRead) return state.statusRead({ signal: init?.signal ?? undefined });
    if (parsed.pathname === "/dispatch/runs/task-1") return json(state.polls[Math.min(poll++, state.polls.length - 1)]);
    return json({}, 404);
  };
}

function harness(state: FakeDaemon, over: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  let now = NOW;
  const io: CliIo = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    env: {},
    cwd: "/work/mission-control/src",
    stdinIsTty: false,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    fetch: fetcher(state),
    ...over,
  };
  return { io, out, err, stdout: () => out.join(""), stderr: () => err.join("") };
}

const TERMINAL: Partial<CliIo> = { stdinIsTty: true, stdoutIsTty: true };

// ---- 1. one create-and-start request, with only the prompt and repository set ----

test("mctl run inside a workspace repository sends one request with only the prompt and repository, and exits 0 once running", async () => {
  const state = daemon();
  const { io, stdout } = harness(state);
  assert.equal(await run.run(["fix the flaky login test"], io), 0);
  assert.equal(state.creates.length, 1);
  assert.deepEqual(state.creates[0], { prompt: "fix the flaky login test", repo: "/work/mission-control" });
  assert.match(stdout(), /Started "Fix the flaky login test" as Granite/);
});

test("the command is registered through the shared registry, and help lists it now", () => {
  assert.equal(COMMANDS.filter((c) => c.name === "run").length, 1);
  assert.equal(run.implemented, true);
  assert.match(usageText(), /^ {2}run +Create and start a task$/m);
});

// ---- 2. the summary marks defaults and shows the values the daemon resolved ----

test("the summary marks kind, After work, provider, model and effort as defaults, with the daemon's values", async () => {
  const { io, stdout } = harness(daemon());
  assert.equal(await run.run(["fix it"], io), 0);
  const text = stdout();
  assert.match(text, /kind {8}ship \(default\)/);
  assert.match(text, /repository {2}mission-control @ mc\/fix-flaky-login/);
  assert.match(text, /after work {2}No Mistakes Review \(default\)/);
  assert.match(text, /provider {4}Claude Code \(default\)/);
  assert.match(text, /model {7}Opus 5\.5 \(default\)/);
  assert.match(text, /effort {6}high \(default\)/);
  assert.match(text, /Next: mctl ls/);
  // `open` is implemented and listed now, so its hint appears; the rest are still stubs.
  assert.match(text, /Next: mctl ls, mctl open Granite/);
  assert.doesNotMatch(text, /mctl (describe|logs)/, "a hint never names a command help does not list");
});

// ---- 3. each override flag reaches the request and drops its default marker ----

test("each override flag reaches the request and the summary drops its default marker", async () => {
  const state = daemon();
  const { io, stdout } = harness(state);
  const code = await run.run(
    ["fix it", "--kind", "BUGFIX", "--after-work", "nightly audit", "--agent", "Claude Code", "--model", "sonnet 5.5", "--effort", "LOW", "--repo", "other-repo"],
    io,
  );
  assert.equal(code, 0, stdout());
  assert.deepEqual(state.creates[0], {
    prompt: "fix it",
    repo: "/work/other-repo",
    kind: "bugfix",
    workflowId: "wf-custom-1",
    agent: "claude",
    model: "claude-sonnet-5-5",
    effort: "low",
  });
  const text = stdout();
  assert.match(text, /kind {8}bugfix\n/);
  assert.match(text, /after work {2}Nightly Audit\n/);
  assert.match(text, /provider {4}Claude Code\n/);
  assert.match(text, /model {7}Sonnet 5\.5\n/);
  assert.match(text, /effort {6}low\n/);
  assert.doesNotMatch(text, /\(default\)/);
});

test("--after-work none sends an explicit no workflow, and default sends nothing", async () => {
  const none = daemon();
  assert.equal(await run.run(["x", "--after-work", "none"], harness(none).io), 0);
  assert.equal(none.creates[0]!.workflowId, null);
  const plain = daemon();
  assert.equal(await run.run(["x", "--after-work", "default"], harness(plain).io), 0);
  assert.equal("workflowId" in plain.creates[0]!, false);
});

test("a model with no --agent is matched across providers and the daemon pairs it with the kind's provider", async () => {
  const state = daemon();
  const { io, stderr } = harness(state);
  assert.equal(await run.run(["x", "--model", "gpt-6-sol"], io), 2);
  assert.match(stderr(), /is not a Claude Code model/);
  assert.equal(state.creates.length, 1, "the daemon refused it before creating anything");
});

// ---- 4. an unknown kind, workflow or model exits 2 before any create request, with a did-you-mean ----

test("an unknown kind, workflow or model exits 2 before any create request, with a did-you-mean", async () => {
  for (const [flag, value, hint] of [["--kind", "shpi", "Did you mean ship"], ["--after-work", "nightly-audt", "Did you mean nightly-audit"], ["--model", "opus 5.66", "Did you mean"]] as const) {
    const state = daemon();
    const { io, stderr } = harness(state);
    assert.equal(await run.run(["x", flag, value, ...(flag === "--model" ? ["--agent", "claude"] : [])], io), 2, flag);
    assert.match(stderr(), new RegExp(hint), flag);
    assert.equal(state.creates.length, 0, `${flag}: no create request`);
  }
});

// ---- 5. refusals before creation carry the dashboard's reason ----

test("a model of another provider is refused before creation with the provider it belongs to", async () => {
  const state = daemon();
  const { io, stderr } = harness(state);
  assert.equal(await run.run(["x", "--agent", "claude", "--model", "GPT-6 Sol"], io), 2);
  assert.match(stderr(), /belongs to Codex/);
  assert.equal(state.creates.length, 0);
});

test("an After work the kind does not offer is refused with the dashboard's reason, and nothing is created", async () => {
  const state = daemon();
  const { io, stderr } = harness(state);
  assert.equal(await run.run(["x", "--kind", "scout", "--after-work", "nightly-audit"], io), 2);
  assert.match(stderr(), /After work does not apply to scout tasks: they produce no diff to review\. Nothing was created/);
  assert.equal(state.creates[0]!.kind, "scout", "the daemon judged it, from the request alone");
});

test("the pipeline kind is refused with the dashboard's unavailability reason", async () => {
  const state = daemon();
  const { io, stderr } = harness(state);
  assert.equal(await run.run(["x", "--kind", "pipeline"], io), 2);
  assert.ok(stderr().includes(CONDUCTOR_UNAVAILABLE_DETAIL), stderr());
  assert.match(stderr(), /Nothing was created/);
});

test("a call-sign collision keeps the daemon's final period before Nothing was created", async () => {
  const { io, stdout, stderr } = harness(daemon({ facts: { ...FACTS, callSignsInUse: () => ["Voyager"] } }));
  const reason = "the call sign “voyager” is already in use. It can be heard as Voyager, which another agent answers to.";
  assert.equal(await run.run(["x", "--name", "voyager", "--json"], io), 2);
  assert.equal(stderr().split("\n")[0], `mctl run: ${reason} Nothing was created`);
  assert.deepEqual(JSON.parse(stdout()), { outcome: "refused", reason });
});

for (const ending of ["", ".", "!", "?"]) {
  test(`a trust refusal ${ending === "" ? "without punctuation" : `ending in ${ending}`} has one break before the fix`, async () => {
    const reason = "This repository is not trusted for workflows";
    const state = daemon({ untrusted: new Map([["/work/mission-control", { error: reason + ending, code: "refused", fix: "workflow-repo-trust" }]]) });
    const { io, stderr } = harness(state);
    assert.equal(await run.run(["x"], io), 1);
    assert.equal(stderr(), `mctl run: ${reason}${ending || "."} Fix it with \`mctl trust grant /work/mission-control\`. Nothing was created\n`);
  });
}

// ---- 6. a refusal from the daemon after creation ----

test("a refusal after creation exits 1, prints the daemon's reason unchanged and the task's state", async () => {
  const reason = "Pause all is on, so no task launches until it is lifted";
  const state = daemon({ polls: [status("starting", { step: "prepare" }), status("refused", { reason })] });
  const { io, stderr, stdout } = harness(state);
  assert.equal(await run.run(["x"], io), 1);
  assert.ok(stderr().includes(`mctl run: ${reason}\n`), stderr());
  assert.match(stderr(), /Granite is failed/);
  assert.equal(stdout(), "");
});

// ---- 7. a launch that does not confirm within --timeout ----

test("a launch that does not confirm within --timeout exits 3 and says it is still starting", async () => {
  const state = daemon({ polls: [status("starting", { step: "launch" })] });
  const { io, stderr } = harness(state);
  assert.equal(await run.run(["x", "--timeout", "3"], io), 3);
  assert.match(stderr(), /Granite is still starting after 3s \(starting the agent\)/);
  assert.match(stderr(), /mctl ls/);
  const polls = state.urls.filter((u) => u.startsWith("/dispatch/runs/")).length;
  assert.ok(polls >= 2 && polls <= 8, `bounded polling, got ${polls}`);
});

test("--timeout takes seconds, s and m, and refuses anything else with exit 2", async () => {
  assert.equal(parseTimeout("90"), 90);
  assert.equal(parseTimeout("90s"), 90);
  assert.equal(parseTimeout("2m"), 120);
  for (const bad of ["0", "-1", "abc", "1.5", "99999"]) assert.equal(parseTimeout(bad), null, bad);
  const state = daemon();
  const { io, stderr } = harness(state);
  assert.equal(await run.run(["x", "--timeout", "soon"], io), 2);
  assert.match(stderr(), /--timeout soon is not a number of seconds/);
  assert.equal(state.creates.length, 0);
});

// ---- 8. --dry-run ----

test("--dry-run creates nothing, prints a summary marked as a preview and exits 0", async () => {
  const state = daemon();
  const { io, stdout } = harness(state);
  assert.equal(await run.run(["fix it", "--dry-run", "--model", "opus 5.5", "--agent", "claude"], io), 0);
  assert.equal(state.creates.length, 1);
  assert.equal(state.creates[0]!.dryRun, true);
  assert.equal(state.urls.some((u) => u.startsWith("/dispatch/runs/")), false, "nothing to wait for");
  assert.match(stdout(), /^Preview: would start "Fix It"\. Nothing was created\./);
  assert.match(stdout(), /model {7}Opus 5\.5\n/);
  assert.match(stdout(), /effort {6}high \(default\)/);
});

test("--dry-run previews the title that an untitled task is created with", async (t) => {
  const { LLM_RUNNERS } = await import("../src/server/llm/index.ts");
  const { QueueManager } = await import("../src/server/queue.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { ReviewManager } = await import("../src/server/reviews.ts");
  const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
  for (const runner of Object.values(LLM_RUNNERS)) {
    t.mock.method(runner, "run", async () => { throw new Error("model unavailable in test"); });
  }
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const app = new Hono().post("/dispatch/run", runHandler(
    { registry, tasks, reviews: new ReviewManager(registry), queues: new QueueManager(registry) },
    {
      check: async (data) => ({ ok: true, agent: "claude", repoRoot: data.repoRoot }),
      create: async (data) => ({ ok: true, task: tasks.create({ ...data, enabled: false }) }),
    },
  ));
  const catalogs = fetcher(daemon());
  const fetch: NonNullable<CliIo["fetch"]> = async (url, init) =>
    new URL(url).pathname === "/dispatch/run" ? app.request(url, init) : catalogs(url, init);

  for (const [name, prompt] of [
    ["preamble", "Could you please fix the login redirect"],
    ["over 60 characters", "Document All Supported Authentication Flows for Local Development and CI"],
    ["multi-line", "Fix   Login Redirects\nUse the saved destination after signing in."],
  ] as const) {
    await t.test(name, async () => {
      const preview = harness(daemon(), { fetch });
      const created = harness(daemon(), { fetch });
      const args = [prompt, "--shelve", "--after-work", "none"];
      assert.equal(await run.run([...args, "--dry-run"], preview.io), 0, preview.stderr());
      assert.equal(await run.run([...args, "--json"], created.io), 0, created.stderr());
      const result = RunResultSchema.parse(JSON.parse(created.stdout()));
      assert.ok(result.task);
      const task = registry.getTask(result.task.id);
      assert.ok(task);
      assert.equal(result.task.title, task.title);
      assert.equal(preview.stdout().split("\n")[0], `Preview: would save to the backlog "${task.title}". Nothing was created.`);
    });
  }
});

test("--dry-run exits with the validation code when the request is invalid", async () => {
  const { io } = harness(daemon());
  assert.equal(await run.run(["x", "--dry-run", "--kind", "scout", "--after-work", "nightly-audit"], io), 2);
  const trust = daemon({ untrusted: new Map([["/work/mission-control", { error: "not trusted", code: "refused", fix: "workflow-repo-trust" }]]) });
  assert.equal(await run.run(["x", "--dry-run"], harness(trust).io), 1);
});

// ---- 9. outside a repository ----

test("outside a repository without --repo, a terminal gets the picker and a script exits 2", async () => {
  const outside = "/home/me";
  const script = daemon();
  const scripted = harness(script, { cwd: outside });
  assert.equal(await run.run(["x"], scripted.io), 2);
  assert.match(scripted.stderr(), /\/home\/me is not inside a workspace repository\. Name one with --repo/);
  assert.equal(script.creates.length, 0);

  const picked = daemon();
  const asked: Array<{ prompt: string; labels: string[] }> = [];
  const terminal = harness(picked, {
    ...TERMINAL,
    cwd: outside,
    pick: async (prompt, items) => { asked.push({ prompt, labels: items.map((i) => i.label) }); return 1; },
  });
  assert.equal(await run.run(["x"], terminal.io), 0);
  assert.deepEqual(asked, [{ prompt: "Which repository is this for?", labels: ["mission-control", "other-repo"] }]);
  assert.equal(picked.creates[0]!.repo, "/work/other-repo");

  const cancelled = daemon();
  const gone = harness(cancelled, { ...TERMINAL, cwd: outside, pick: async () => null });
  assert.equal(await run.run(["x"], gone.io), 130);
  assert.equal(cancelled.creates.length, 0);
});

// ---- 10. no terminal: no spinner, no prompt; --json is one object ----

test("without a terminal there is no spinner and no prompt, and --json stdout is exactly one object", async () => {
  const state = daemon({ polls: [status("starting", { step: "prepare" }), status("starting", { step: "launch" }), status("running")] });
  const { io, stdout, stderr } = harness(state);
  assert.equal(await run.run(["fix it", "--json"], io), 0);
  assert.equal(stderr(), "", "no spinner, no progress");
  assert.equal(stdout().endsWith("\n"), true);
  assert.equal(stdout().trim().split("\n").length, 1);
  const result = RunResultSchema.parse(JSON.parse(stdout()));
  assert.equal(result.outcome, "running");
  assert.equal(result.name, "Granite");
  assert.equal(result.task?.id, "task-1");
  assert.equal(result.plan!.kind.default, true);
  assert.equal(result.plan!.model.value, "claude-opus-5-5");
});

test("--json carries an override's marker and the outcomes preview, refused and starting", async () => {
  const kinded = harness(daemon());
  assert.equal(await run.run(["x", "--kind", "bugfix", "--json"], kinded.io), 0);
  const result = RunResultSchema.parse(JSON.parse(kinded.stdout()));
  assert.equal(result.plan!.kind.default, false);
  assert.equal(result.plan!.provider.default, true);

  const preview = harness(daemon());
  assert.equal(await run.run(["x", "--dry-run", "--json"], preview.io), 0);
  const previewed = RunResultSchema.parse(JSON.parse(preview.stdout()));
  assert.equal(previewed.outcome, "preview");
  assert.equal(previewed.task, undefined);

  const refusal = harness(daemon({ polls: [status("refused", { reason: "no slot" })] }));
  assert.equal(await run.run(["x", "--json"], refusal.io), 1);
  const refused = RunResultSchema.parse(JSON.parse(refusal.stdout()));
  assert.deepEqual([refused.outcome, refused.reason], ["refused", "no slot"]);

  const slow = harness(daemon({ polls: [status("starting", { step: "discover" })] }));
  assert.equal(await run.run(["x", "--json", "--timeout", "1"], slow.io), 3);
  const starting = RunResultSchema.parse(JSON.parse(slow.stdout()));
  assert.deepEqual([starting.outcome, starting.step], ["starting", "discover"]);
});

test("on a terminal a spinner on stderr names the current launch step, and clears before the summary", async () => {
  const state = daemon({ polls: [status("starting", { step: "prepare" }), status("starting", { step: "discover" }), status("running")] });
  const { io, stdout, stderr } = harness(state, TERMINAL);
  assert.equal(await run.run(["x"], io), 0);
  const drawn = stripAnsi(stderr());
  assert.match(drawn, /Granite: preparing the worktree/);
  assert.match(drawn, /Granite: waiting for the session/);
  assert.equal(stderr().endsWith("\r\x1b[K"), true, "the spinner line is cleared");
  assert.equal(stdout().includes("\x1b"), false);
});

test("Ctrl-C during the wait detaches, says the task keeps starting, and exits 130", async () => {
  const state = daemon({ polls: [status("starting", { step: "launch" })] });
  let interrupt = (): void => {};
  let removed = false;
  const { io, stderr } = harness(state, {
    onInterrupt: (handler) => { interrupt = handler; return () => { removed = true; }; },
    sleep: async () => { interrupt(); },
  });
  assert.equal(await run.run(["x"], io), 130);
  assert.match(stderr(), /detached\. Granite keeps starting/);
  assert.equal(removed, true, "the listener is removed");
});

// ---- usage, gate and streams ----

test("usage errors exit 2: no prompt, two prompts, an unknown flag", async () => {
  // With no terminal, no prompt is exit 2; two prompt arguments are exit 2 on any stream.
  for (const argv of [[], ["a", "b"], ["x", "--kinds", "ship"], ["x", "--kind"]]) {
    const state = daemon();
    const { io, stderr } = harness(state);
    assert.equal(await run.run(argv, io), 2, argv.join(" "));
    assert.match(stderr(), /usage: mctl run \[<prompt> \| -f <file> \| -\]/);
    assert.equal(state.creates.length, 0);
  }
});

test("a missing prompt on a terminal with no editor configured is exit 2, and nothing is picked", async () => {
  const { io } = harness(daemon(), { ...TERMINAL, pick: async () => { assert.fail("must not pick"); } });
  assert.equal(await run.run([], io), 2);
});

test("with headless mode off, mctl run prints mctl status's message and exits 1", async () => {
  const { io, stderr } = harness(daemon({ headlessOff: true }));
  assert.equal(await run.run(["x"], io), 1);
  assert.equal(stderr(), "mctl run: headless mode is off (run `mctl setup`, or turn on the headless-mode preview in Mission Control)\n");
});

test("a daemon that is down is exit 1", async () => {
  const { io, stderr } = harness(daemon(), { fetch: async () => { throw new Error("connect refused"); } });
  assert.equal(await run.run(["x"], io), 1);
  assert.match(stderr(), /did not answer/);
});

test("mctl run --help prints the usage line the docs carry", async () => {
  const out: string[] = [];
  assert.equal(await runCli(["run", "--help"], { stdout: (t) => out.push(t), stderr: () => {}, env: {}, cwd: "/", stdinIsTty: false }), 0);
  assert.match(out.join(""), /^usage: mctl run \[<prompt> \| -f <file> \| -\] \[--shelve\]/);
});

// ---- the daemon side: the planner and the status read ----

test("the planner marks only what the request did not set as a default", () => {
  const planned = planRun({ prompt: "x", repo: "/work/mission-control", kind: "plan", effort: "low" }, FACTS);
  assert.ok(planned.ok);
  assert.deepEqual(
    [planned.plan.kind.default, planned.plan.afterWork.default, planned.plan.provider.default, planned.plan.model.default, planned.plan.effort.default],
    [false, true, true, true, false],
  );
  assert.equal(planned.plan.kind.label, "plan");
});

test("the planner refuses what the dashboard's form would refuse, with a code the CLI maps to its exit", () => {
  const refusals: Array<[Partial<RunRequest>, RegExp]> = [
    [{ kind: "pipeline" }, new RegExp(CONDUCTOR_UNAVAILABLE_DETAIL)],
    [{ kind: "resident" }, /resident/i],
    [{ kind: "scout", workflowId: "wf-custom-1" }, /no diff to review/],
    [{ workflowId: "wf-gone" }, /no published workflow/],
    [{ agent: "claude", model: "gpt-6-sol" }, /is not a Claude Code model/],
    [{ effort: "extreme" }, /not an effort Claude Code offers/],
  ];
  for (const [over, message] of refusals) {
    const planned = planRun({ prompt: "x", repo: "/work/mission-control", ...over }, FACTS);
    assert.equal(planned.ok, false, JSON.stringify(over));
    if (!planned.ok) {
      assert.equal(planned.refusal.code, "invalid");
      assert.match(planned.refusal.error, message);
      RunRefusalSchema.parse(planned.refusal);
    }
  }
  const unavailable = planRun({ prompt: "x", repo: "/r", agent: "gemini" }, { ...FACTS, agentUnavailable: () => "Gemini is behind a preview flag" });
  assert.equal(unavailable.ok, false);
});

test("a task is starting at its launch step, running once bound, refused when it fails", () => {
  const base = { id: "t1", title: "A task", callSign: "Granite", branch: null, sessionId: null, error: null, worktreePath: null, homeName: null, terminalResourceId: null } as unknown as Task;
  assert.deepEqual(RUN_STEPS.map((step) => step), ["prepare", "launch", "discover", "handover"]);
  const steps = [
    { over: {}, step: "prepare" },
    { over: { worktreePath: "/w" }, step: "launch" },
    { over: { worktreePath: "/w", homeName: "h" }, step: "discover" },
    { over: { worktreePath: "/w", homeName: "h", terminalResourceId: "r" }, step: "handover" },
  ];
  for (const { over, step } of steps) {
    const read = RunStatusSchema.parse(runStatus({ ...base, status: "dispatching", ...over } as Task));
    assert.deepEqual([read.outcome, read.step], ["starting", step]);
  }
  const running = runStatus({ ...base, status: "running", sessionId: "s1" } as Task);
  assert.deepEqual([running.outcome, running.step], ["running", undefined]);
  const failed = runStatus({ ...base, status: "failed", error: "the agent binary is missing" } as Task);
  assert.deepEqual([failed.outcome, failed.reason], ["refused", "the agent binary is missing"]);
  const held = runStatus({ ...base, status: "backlog", error: "Pause all is on" } as Task);
  assert.deepEqual([held.outcome, held.reason], ["refused", "Pause all is on"]);
  assert.equal(runStatus({ ...base, status: "backlog" } as Task).outcome, "starting");
});

test("the wire schemas accept what the planner and the fake daemon give", () => {
  const planned = planRun({ prompt: "x", repo: "/work/mission-control" }, FACTS);
  assert.ok(planned.ok);
  RunAnswerSchema.parse({ preview: true, plan: planned.plan });
  assert.throws(() => RunRequestSchema.parse({ prompt: "x", repo: "/r", surprise: 1 }), "a request carries no field the daemon does not know");
});

test("the summary text is plain: no escape sequence, one setting a line", () => {
  const planned = planRun({ prompt: "x", repo: "/work/mission-control" }, FACTS);
  assert.ok(planned.ok);
  const lines = summaryLines(planned.plan, { id: "t", title: "T" }, false, "x");
  assert.equal(lines.length, 7);
  assert.equal(lines.some((l) => l.includes("\x1b")), false);
});

// ---- review repairs ----

import { Hono } from "hono";
import { liveModelChoices } from "../src/server/home-dispatch/catalog.ts";
import { runHandler, type RunSeams } from "../src/server/home-dispatch/run.ts";
import { shellQuote } from "../src/shared/shell-quote.ts";
import { resolveRepo } from "../src/cli/resolve/named.ts";

/** A status read that never answers until it is cancelled, as a stalled daemon would. */
const hang = (seen: { aborted: boolean }) => (init: { signal?: AbortSignal }) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => { seen.aborted = true; reject(new Error("aborted")); });
  });

test("a model the dashboard discovered is offered by the catalog and accepted by the planner", async () => {
  const discovered = { id: "gpt-9-discovered", label: "GPT-9 Discovered" };
  const service = { getCatalogs: async () => ({ claude: { choices: [{ id: "claude-opus-5-5", label: "Opus 5.5" }] }, codex: { choices: [discovered] }, pi: { choices: [] }, gemini: { choices: [] }, factory: { choices: [] } }) };
  const live = await liveModelChoices({ modelCatalogs: service as never });
  assert.deepEqual(live.codex, [discovered]);
  const provider = modelsCatalog(live).providers.find((p) => p.slug === "codex")!;
  assert.deepEqual(provider.models.map((m) => m.slug), ["gpt-9-discovered"]);
  const facts: RunFacts = { ...FACTS, modelChoices: (agent) => live[agent] };
  assert.equal(planRun({ prompt: "x", repo: "/r", agent: "codex", model: "gpt-9-discovered" }, facts).ok, true);
  const refused = planRun({ prompt: "x", repo: "/r", agent: "claude", model: "gpt-9-discovered" }, facts);
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.refusal.error, /is not a Claude Code model/, "still paired with its own provider");
  const shipped = await liveModelChoices({ modelCatalogs: { getCatalogs: async () => { throw new Error("probe failed"); } } as never });
  assert.ok(shipped.claude.length > 0, "a failed read falls back to the shipped choices");
});

for (const { id, label, discovered } of [
  { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", discovered: true },
  { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", discovered: false },
]) {
  test(`mctl run uses the ${discovered ? "discovered" : "shipped"} catalog label in text and JSON`, async () => {
    const shipped = await liveModelChoices({});
    const models = discovered ? { ...shipped, codex: [{ id, label }] } : shipped;
    const args = ["run", "fix it", "--agent", "codex", "--model", label];
    const rendered = harness(daemon({ models }));
    assert.equal(await runCli(args, rendered.io), 0, rendered.stderr());
    assert.equal(rendered.stdout().split("\n").map((line) => line.trimStart()).find((line) => line.startsWith("model ")), `model       ${label}`);

    const json = harness(daemon({ models }));
    assert.equal(await runCli([...args, "--json"], json.io), 0, json.stderr());
    const result = RunResultSchema.parse(JSON.parse(json.stdout()));
    assert.deepEqual(result.plan?.model, { value: id, label, default: false });
  });
}

test("--json prints one refused object for a refusal before any plan exists, and keeps the exit code", async () => {
  const state = daemon({ untrusted: new Map([["/work/mission-control", { error: "not trusted", code: "refused", fix: "workflow-repo-trust" }]]) });
  const trust = harness(state);
  assert.equal(await run.run(["x", "--json"], trust.io), 1);
  const refused = RunResultSchema.parse(JSON.parse(trust.stdout()));
  assert.deepEqual([refused.outcome, refused.reason, refused.fix, refused.plan, refused.task], ["refused", "not trusted", "workflow-repo-trust", undefined, undefined]);
  assert.equal(trust.stdout().trim().split("\n").length, 1);

  const bad = harness(daemon());
  assert.equal(await run.run(["x", "--json", "--kind", "scout", "--after-work", "nightly-audit"], bad.io), 2);
  assert.equal(RunResultSchema.parse(JSON.parse(bad.stdout())).outcome, "refused");
});

test("a status read is bounded by the wait window and cancelled by Ctrl-C", async () => {
  const seen = { aborted: false };
  const slow = daemon({ statusRead: hang(seen) });
  const started = Date.now();
  const bounded = harness(slow, { now: () => Date.now(), sleep: async () => {} });
  assert.equal(await run.run(["x", "--timeout", "1"], bounded.io), 3);
  assert.ok(Date.now() - started < 3500, "a 1 second window is not held open by the 5 second read timeout");

  const cancelled = { aborted: false };
  let interrupt = (): void => {};
  const held = daemon({ statusRead: hang(cancelled) });
  const { io, stderr } = harness(held, { onInterrupt: (handler) => { interrupt = handler; return () => {}; } });
  const finished = run.run(["x"], io);
  setTimeout(() => interrupt(), 20);
  assert.equal(await finished, 130);
  assert.equal(cancelled.aborted, true, "the request in flight was cancelled");
  assert.match(stderr(), /detached/);
});

test("headless mode turning off mid-wait is not reported as a missing task", async () => {
  const gate = daemon({ statusRead: async () => new Response(JSON.stringify({ error: "This feature is disabled.", feature: "headless-mode" }), { status: 404 }) });
  const off = harness(gate);
  assert.equal(await run.run(["x"], off.io), 1);
  assert.match(off.stderr(), /headless mode is off/);
  assert.match(off.stderr(), /was created and keeps starting/);
  assert.doesNotMatch(off.stderr(), /no longer has/);

  const gone = daemon({ statusRead: async () => new Response(JSON.stringify({ error: "no such task" }), { status: 404 }) });
  const missing = harness(gone);
  assert.equal(await run.run(["x"], missing.io), 1);
  assert.match(missing.stderr(), /no longer has Granite/);
});

test("a task that already finished is a success, not a refusal", async () => {
  const state = daemon({ polls: [status("finished", { taskStatus: "done" })] });
  const text = harness(state);
  assert.equal(await run.run(["x"], text.io), 0);
  assert.match(text.stdout(), /Granite has already finished/);
  const json = harness(daemon({ polls: [status("finished", { taskStatus: "done" })] }));
  assert.equal(await run.run(["x", "--json"], json.io), 0);
  assert.equal(RunResultSchema.parse(JSON.parse(json.stdout())).outcome, "finished");
  const done = runStatus({ id: "t", title: "T", status: "done", sessionId: null, error: null } as unknown as Task);
  assert.equal(done.outcome, "finished");
});

test("the trust hint quotes a path with spaces as one argument", async () => {
  assert.equal(shellQuote("/work/mission-control"), "/work/mission-control");
  assert.equal(shellQuote("/work/my repo"), "'/work/my repo'");
  assert.equal(shellQuote("/work/it's"), "'/work/it'\\''s'");
  // End to end: a workspace repository whose path holds a space, refused for trust with a fix.
  const spaced = "/work/my repo";
  const state = daemon({ repos: [spaced], untrusted: new Map([[spaced, { error: "not trusted", code: "refused", fix: "workflow-repo-trust" }]]) });
  const { io, stderr } = harness(state);
  assert.equal(await run.run(["x", "--repo", spaced], io), 1);
  assert.equal(state.creates.length, 1, "the daemon was asked, and refused");
  assert.match(stderr(), /mctl trust grant '\/work\/my repo'/);
});

test("a real run prepares the repository once; only a preview runs the standalone check", async () => {
  const calls: string[] = [];
  const seams: RunSeams = {
    check: async () => { calls.push("check"); return { ok: true, agent: "claude", repoRoot: "/r" }; },
    create: async () => { calls.push("create"); return { ok: false, status: 409, body: { error: "stop here" } }; },
  };
  const app = new Hono().post("/run", runHandler({ workflows: undefined, modelCatalogs: undefined } as never, seams));
  const post = (body: unknown) => app.request("/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  await post({ prompt: "x", repo: "/r", workflowId: null });
  assert.deepEqual(calls, ["create"]);
  calls.length = 0;
  await post({ prompt: "x", repo: "/r", workflowId: null, dryRun: true });
  assert.deepEqual(calls, ["check"]);
});

test("a retired repository slug is refused, never matched to another checkout that shares its name", async () => {
  const repos = [{ slug: "api-3k9x2a", name: "api", path: "/other/api", default: false }];
  const fetch: NonNullable<CliIo["fetch"]> = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/dispatch/catalog/repos") return new Response(JSON.stringify({ repos, retired: ["api"] }));
    return new Response("{}", { status: 404 });
  };
  const state = daemon();
  const { io, stderr } = harness(state, { fetch });
  assert.equal(await run.run(["x", "--repo", "api"], io), 2);
  assert.match(stderr(), /repo api was the slug of an item that is no longer listed/);
  assert.equal(state.creates.length, 0, "nothing was sent to the other checkout");
  const current = harness(daemon(), { fetch: async (url) => (new URL(url).pathname === "/dispatch/catalog/repos" ? new Response(JSON.stringify({ repos, retired: ["api"] })) : new Response("{}", { status: 404 })) });
  const named = await resolveRepo(current.io, "api-3k9x2a");
  assert.equal(named.ok, true, "the current slug still resolves");
});

test("--session sends the calling home session in the request, and without it none is sent", async () => {
  const withSession = daemon();
  const a = harness(withSession);
  assert.equal(await run.run(["fix it", "--session", "home-1"], a.io), 0);
  assert.equal(withSession.creates[0]!.sessionId, "home-1");

  const without = daemon();
  const b = harness(without);
  assert.equal(await run.run(["fix it"], b.io), 0);
  assert.equal("sessionId" in without.creates[0]!, false);
});

test("--session with no value is a usage error and nothing is sent", async () => {
  const state = daemon();
  const { io } = harness(state);
  assert.equal(await run.run(["fix it", "--session", "  "], io), 2);
  assert.equal(state.creates.length, 0);
});

test("mctl run --help documents --session", () => {
  assert.match(run.usage, /--session <id>/);
});
