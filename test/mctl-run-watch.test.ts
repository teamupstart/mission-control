// `mctl run --watch`: the timeline of a task the command just started, from the daemon's event
// stream. Commands run through the CLI's injectable IO and fetch seam against a fake daemon that
// serves server-sent events; the projection the daemon sends is the real one (`projectRunWatch`).
import assert from "node:assert/strict";
import test from "node:test";
import { command as run } from "../src/cli/commands/run.ts";
import type { CliIo } from "../src/cli/commands/index.ts";
import { oneLine, renderEvent, watchRun } from "../src/cli/run-watch.ts";
import { stripAnsi } from "../src/cli/present/style.ts";
import { reposCatalog } from "../src/server/home-dispatch/catalog.ts";
import { projectRunWatch, type RunWatchFacts } from "../src/server/home-dispatch/run-watch.ts";
import { RunWatchEventSchema, RunWatchLineSchema, TimelineGate, type RunWatchEvent } from "../src/shared/home-dispatch-run-watch.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const REPOS = ["/work/mission-control"];
const TASK = { id: "task-1", title: "Fix the flaky login test", callSign: "Granite" };
const PLAN = {
  kind: { value: "ship", label: "Ship", default: true },
  repo: { path: REPOS[0], name: "mission-control" },
  afterWork: { value: null, label: "None", default: true },
  provider: { value: "claude", label: "Claude Code", default: true },
  model: { value: null, label: "harness default", default: true },
  effort: { value: null, label: "harness default", default: true },
};

const at = (n: number) => NOW + n * 1000;
const state = (n: number, value: string): RunWatchEvent => ({ key: `state:${value}`, at: at(n), kind: "state", state: value });
const report = (n: number, id: string, title: string, body?: string): RunWatchEvent => ({ key: `report:${id}`, at: at(n), kind: "report", title, ...(body ? { body } : {}) });
type Of<K extends RunWatchEvent["kind"]> = Extract<RunWatchEvent, { kind: K }>;
const workflow = (n: number, status: string, phase: string): Of<"workflow"> => ({
  key: `workflow:run-1:${status}:${phase}:1`, at: at(n), kind: "workflow", workflow: "No Mistakes Review", status, phase, step: 1, of: 15,
});
const pr = (n: number): RunWatchEvent => ({ key: "pr:https://github.com/acme/app/pull/42", at: at(n), kind: "pr", url: "https://github.com/acme/app/pull/42", number: 42 });
const attention = (n: number): Of<"attention"> => ({ key: "attention:rev-1", at: at(n), kind: "attention", title: "Which database should the test use?" });
const end = (n: number, outcome: "done" | "failed" | "killed" | "cancelled", reason?: string): RunWatchEvent => ({
  key: `end:${outcome}`, at: at(n), kind: "end", outcome, ...(reason ? { reason } : {}),
});

const FULL_TIMELINE = [state(1, "running"), report(2, "r-1", "Reproduced the failure", "The login spec waits on a stale cookie."), workflow(3, "running", "review"), pr(4), end(5, "done")];

const ESC = String.fromCharCode(27);
const encoder = new TextEncoder();
const frame = (event: RunWatchEvent) => encoder.encode("data: " + JSON.stringify(event) + "\n\n");

/** One connection's stream: the frames, then a close, or an open stream that says nothing more. */
function body(events: readonly RunWatchEvent[], options: { stayOpen?: boolean; ping?: boolean } = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (options.ping) controller.enqueue(encoder.encode("event: ping\ndata: \n\n"));
      for (const event of events) controller.enqueue(frame(event));
      if (!options.stayOpen) controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

interface FakeDaemon {
  /** `METHOD /path` of every request, in order. */
  requests: string[];
  /** What each connection to the events route answers, in order; the last repeats. */
  connections: Array<(init?: RequestInit) => Response | Promise<Response>>;
  /** What the status route answers, when not "running". */
  status?: unknown;
}

function fetcher(state: FakeDaemon): NonNullable<CliIo["fetch"]> {
  let connection = 0;
  return async (url, init) => {
    const parsed = new URL(url);
    const method = init?.method ?? "GET";
    state.requests.push(`${method} ${parsed.pathname}`);
    const json = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code });
    if (parsed.pathname === "/dispatch/catalog/repos") return json(reposCatalog(REPOS, REPOS[0]!));
    if (parsed.pathname === "/dispatch/run") return json({ preview: false, plan: PLAN, task: TASK });
    if (parsed.pathname === "/dispatch/runs/task-1") return json(state.status ?? { outcome: "running", taskStatus: "running", task: TASK });
    if (parsed.pathname === "/dispatch/runs/task-1/events") {
      const open = state.connections[Math.min(connection++, state.connections.length - 1)]!;
      return open(init);
    }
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
    cwd: "/work/mission-control",
    stdinIsTty: false,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    fetch: fetcher(state),
    ...over,
  };
  return { io, stdout: () => out.join(""), stderr: () => err.join(""), lines: () => out.join("").split("\n").filter(Boolean) };
}

const daemon = (...connections: FakeDaemon["connections"]): FakeDaemon => ({ requests: [], connections });

// ---- 1. a full timeline, in order, exit 0 ----

test("--watch prints start, report, workflow progress, the pull request and the ending in order, and exits 0", async () => {
  const state = daemon(() => body(FULL_TIMELINE));
  const { io, stdout, stderr } = harness(state);
  assert.equal(await run.run(["fix the flaky login test", "--watch"], io), 0);
  const timeline = stdout().split("\n").filter((l) => /^(state|report|after work|pull request|done)\s/.test(l));
  assert.deepEqual(timeline.map((l) => l.split(/\s{2,}/)[0]), ["state", "report", "after work", "pull request", "done"]);
  assert.match(timeline[0]!, /running$/);
  assert.match(timeline[1]!, /Reproduced the failure: The login spec waits on a stale cookie\./);
  assert.match(timeline[2]!, /No Mistakes Review: running \(review, round 1\/15\)/);
  assert.match(timeline[3]!, /#42 https:\/\/github\.com\/acme\/app\/pull\/42/);
  assert.match(timeline[4]!, /Granite finished/);
  assert.equal(stderr(), "");
});

test("--watch names the task by call sign, never by id, in human output", async () => {
  const { io, stdout } = harness(daemon(() => body(FULL_TIMELINE)));
  await run.run(["fix it", "--watch"], io);
  assert.doesNotMatch(stdout(), /task-1/);
  assert.match(stdout(), /Started "Fix the flaky login test" as Granite/);
});

// ---- 2. a failed ending ----

test("a failed ending exits 1 and says why on stderr", async () => {
  const { io, stdout, stderr } = harness(daemon(() => body([state(1, "running"), end(2, "failed", "the agent ran out of budget")])));
  assert.equal(await run.run(["fix it", "--watch"], io), 1);
  assert.match(stderr(), /failed\s+Granite failed: the agent ran out of budget/);
  assert.doesNotMatch(stdout(), /Granite failed/);
});

for (const outcome of ["killed", "cancelled"] as const) {
  test(`a ${outcome} ending exits 1 with its reason`, async () => {
    const { io, stderr } = harness(daemon(() => body([end(2, outcome, `because ${outcome}`)])));
    assert.equal(await run.run(["fix it", "--watch"], io), 1);
    assert.match(stderr(), new RegExp(`Granite ${outcome}: because ${outcome}`));
  });
}

// ---- 3. attention inbox ----

test("an item in the attention inbox prints one needs-you line with a hand-off hint, and the watch continues", async () => {
  const { io, stdout } = harness(daemon(() => body([state(1, "running"), attention(2), report(3, "r-2", "Picked sqlite"), end(4, "done")])));
  assert.equal(await run.run(["fix it", "--watch"], io), 0);
  const needs = stdout().split("\n").filter((l) => l.startsWith("needs you"));
  assert.equal(needs.length, 1);
  // The line carries the `mctl open` hint; only while that command is not listed does it also name the dashboard.
  const { findCommand } = await import("../src/cli/commands/index.ts");
  const fallback = findCommand("open")?.implemented === true ? "" : ", or answer it in the attention inbox in Mission Control";
  assert.equal(needs[0]!.endsWith(`Which database should the test use?. Run \`mctl open Granite\` to answer it${fallback}`), true, needs[0]);
  // The watch kept going after it.
  assert.match(stdout(), /Picked sqlite/);
  assert.match(stdout(), /Granite finished/);
});

test("the watch never changes the task or the inbox: every request after the create is a read", async () => {
  const state = daemon(() => body([attention(1), end(2, "done")]));
  const { io } = harness(state);
  await run.run(["fix it", "--watch"], io);
  const after = state.requests.slice(state.requests.indexOf("POST /dispatch/run") + 1);
  assert.ok(after.length > 0);
  assert.ok(after.every((r) => r.startsWith("GET ")), after.join(", "));
});

test("on a terminal the needs-you line carries an accent, and NO_COLOR removes it", async () => {
  const colored = harness(daemon(() => body([attention(1), end(2, "done")])), { stdinIsTty: true, stdoutIsTty: true });
  await run.run(["fix it", "--watch"], colored.io);
  assert.ok(colored.stdout().includes(ESC), "colored output carries escape sequences");
  const plain = harness(daemon(() => body([attention(1), end(2, "done")])), { stdinIsTty: true, stdoutIsTty: true, env: { NO_COLOR: "1" } });
  await run.run(["fix it", "--watch"], plain.io);
  assert.ok(!plain.stdout().includes(ESC));
  const flagged = harness(daemon(() => body([attention(1), end(2, "done")])), { stdinIsTty: true, stdoutIsTty: true });
  await run.run(["fix it", "--watch", "--no-color"], flagged.io);
  assert.ok(!flagged.stdout().includes(ESC));
  assert.match(stripAnsi(colored.stdout()), /needs you/);
});

// ---- 4. Ctrl-C ----

test("Ctrl-C detaches, says the task keeps running, exits 130 and sends nothing that changes the task", async () => {
  const state = daemon(() => body([state1()], { stayOpen: true }));
  let interrupt: (() => void) | undefined;
  const { io, stderr, stdout } = harness(state, {
    onInterrupt: (handler) => {
      interrupt = handler;
      return () => { interrupt = undefined; };
    },
  });
  const finished = run.run(["fix it", "--watch"], io);
  // Wait for the first timeline line, then press Ctrl-C.
  for (let i = 0; i < 200 && !/^state\s/m.test(stdout()); i++) await new Promise((r) => setTimeout(r, 5));
  assert.match(stdout(), /^state\s+running$/m);
  interrupt?.();
  assert.equal(await finished, 130);
  assert.match(stderr(), /detached\. Granite keeps running/);
  const after = state.requests.slice(state.requests.indexOf("POST /dispatch/run") + 1);
  assert.ok(after.every((r) => r.startsWith("GET ")), after.join(", "));
  assert.equal(interrupt, undefined, "the listener was removed");
});

function state1(): RunWatchEvent {
  return state(1, "running");
}

// ---- 5. a dropped stream ----

test("a dropped stream shows reconnecting, then resumes without a duplicate line", async () => {
  const { io, stdout, stderr } = harness(daemon(
    () => body([state(1, "running"), report(2, "r-1", "Reproduced the failure")]),
    // The daemon sends the whole timeline again on a new connection.
    () => body(FULL_TIMELINE),
  ));
  assert.equal(await run.run(["fix it", "--watch"], io), 0);
  assert.match(stderr(), /reconnecting \(attempt 1, retry in 1s\)/);
  assert.match(stderr(), /event stream resumed/);
  const lines = stdout().split("\n").filter((l) => /^(state|report|after work|pull request|done)\s/.test(l));
  assert.equal(lines.length, 5, lines.join("\n"));
  assert.equal(new Set(lines).size, lines.length);
});

test("a connection that fails outright is retried, and the daemon being down for good stops the watch with exit 1", async () => {
  const flaky = daemon(() => { throw new Error("ECONNREFUSED"); }, () => body(FULL_TIMELINE));
  const first = harness(flaky);
  assert.equal(await run.run(["fix it", "--watch"], first.io), 0);
  assert.match(first.stderr(), /reconnecting/);

  const down = daemon(() => { throw new Error("ECONNREFUSED"); });
  const second = harness(down);
  assert.equal(await run.run(["fix it", "--watch"], second.io), 1);
  assert.match(second.stderr(), /stopped watching Granite.*did not answer.*It keeps running/s);
});

test("a daemon that refuses the stream stops the watch with its reason", async () => {
  const refused = daemon(() => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }));
  const { io, stderr } = harness(refused);
  assert.equal(await run.run(["fix it", "--watch"], io), 1);
  assert.match(stderr(), /refused the token/);
});

test("pings and frames of a kind this mctl does not know are skipped", async () => {
  const unknown = { key: "future:1", at: at(1), kind: "hologram", detail: "later release" } as unknown as RunWatchEvent;
  const { io, stdout } = harness(daemon(() => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("event: ping\ndata: \n\n"));
      controller.enqueue(frame(unknown));
      controller.enqueue(frame(end(2, "done")));
      controller.close();
    },
  }))));
  assert.equal(await run.run(["fix it", "--watch"], io), 0);
  assert.doesNotMatch(stdout(), /hologram|future/);
});

// ---- 6. --watch --json ----

test("--watch --json writes one event per line and a final outcome, each valid against the shared schema, and nothing else on stdout", async () => {
  const { io, stdout, lines, stderr } = harness(daemon(() => body([...FULL_TIMELINE.slice(0, 2), attention(3), ...FULL_TIMELINE.slice(2)])));
  assert.equal(await run.run(["fix it", "--watch", "--json"], io), 0);
  const parsed = lines().map((text) => RunWatchLineSchema.parse(JSON.parse(text)));
  assert.equal(stdout().endsWith("\n"), true);
  assert.deepEqual(parsed.slice(0, -1).map((l) => (l.line === "event" ? l.event.kind : l.line)), ["state", "report", "attention", "workflow", "pr", "end"]);
  const last = parsed.at(-1)!;
  assert.equal(last.line, "outcome");
  assert.deepEqual(last.line === "outcome" && { outcome: last.outcome, taskId: last.taskId, name: last.name, pr: last.pr }, {
    outcome: "done", taskId: "task-1", name: "Granite", pr: "https://github.com/acme/app/pull/42",
  });
  assert.equal(stderr(), "");
});

test("--watch --json reports a failure's reason in the outcome and a detach as detached", async () => {
  const failed = harness(daemon(() => body([end(2, "failed", "boom")])));
  assert.equal(await run.run(["fix it", "--watch", "--json"], failed.io), 1);
  const outcome = RunWatchLineSchema.parse(JSON.parse(failed.lines().at(-1)!));
  assert.deepEqual(outcome.line === "outcome" && [outcome.outcome, outcome.reason], ["failed", "boom"]);

  let interrupt: (() => void) | undefined;
  const open = harness(daemon(() => body([state(1, "running")], { stayOpen: true })), { onInterrupt: (h) => { interrupt = h; return () => undefined; } });
  const finished = run.run(["fix it", "--watch", "--json"], open.io);
  for (let i = 0; i < 200 && open.lines().length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  interrupt?.();
  assert.equal(await finished, 130);
  const detached = RunWatchLineSchema.parse(JSON.parse(open.lines().at(-1)!));
  assert.equal(detached.line === "outcome" && detached.outcome, "detached");
});

test("a reconnect is a connection event in the JSON stream, and every line still validates", async () => {
  const { io, lines } = harness(daemon(() => body([state(1, "running")]), () => body(FULL_TIMELINE)));
  assert.equal(await run.run(["fix it", "--watch", "--json"], io), 0);
  const parsed = lines().map((text) => RunWatchLineSchema.parse(JSON.parse(text)));
  const connections = parsed.flatMap((l) => (l.line === "event" && l.event.kind === "connection" ? [l.event.state] : []));
  assert.deepEqual(connections, ["reconnecting", "resumed"]);
  assert.equal(parsed.filter((l) => l.line === "event" && l.event.kind === "state").length, 1);
});

test("with the headless-mode preview off, --watch prints the same actionable message as mctl status and exits 1", async () => {
  const state = daemon(() => body(FULL_TIMELINE));
  const off: NonNullable<CliIo["fetch"]> = async (url, init) => {
    state.requests.push((init?.method ?? "GET") + " " + new URL(url).pathname);
    return new Response(JSON.stringify({ error: "This feature is disabled.", feature: "headless-mode" }), { status: 404 });
  };
  const { io, stderr, stdout } = harness(state, { fetch: off });
  assert.equal(await run.run(["fix it", "--watch", "--repo", "/work/mission-control"], io), 1);
  assert.equal(stdout(), "");
  assert.match(stderr(), /headless mode is off \(run `mctl setup`/);
  assert.equal(state.requests.some((r) => r.endsWith("/events")), false);
});

test("without --watch the run is unchanged: no stream is opened", async () => {
  const state = daemon(() => body(FULL_TIMELINE));
  const { io } = harness(state);
  assert.equal(await run.run(["fix it"], io), 0);
  assert.equal(state.requests.some((r) => r.endsWith("/events")), false);
});

test("--watch with --dry-run only previews and opens no stream", async () => {
  const state = daemon(() => body(FULL_TIMELINE));
  const { io } = harness(state);
  assert.equal(await run.run(["fix it", "--watch", "--dry-run"], io), 0);
  assert.equal(state.requests.some((r) => r.endsWith("/events")), false);
});

// ---- the daemon's projection, with its real rules ----

const task = { workflowId: "wf-1", status: "running", error: null, updatedAt: at(1), createdAt: at(0), dispatchedAt: at(0), completedAt: null, outcomeUrl: null } as RunWatchFacts["task"];
const facts = (over: Partial<RunWatchFacts> = {}): RunWatchFacts => ({ task, session: { state: "working", prUrl: null, prNumber: null }, reports: [], runs: [], pending: [], ...over });
const runOf = (status: string, over: Record<string, unknown> = {}) =>
  ({ id: "run-1", workflowId: "wf-1", workflowName: "No Mistakes Review", status, phase: "review", round: 1, maxRepairRounds: 15, updatedAt: at(3), ...over }) as RunWatchFacts["runs"][number];

test("projection: every event validates, keys are unique and the ending is last", () => {
  const events = projectRunWatch(facts({
    task: { ...task, status: "done", updatedAt: at(5), completedAt: at(5) },
    session: { state: "idle", prUrl: "https://github.com/acme/app/pull/42", prNumber: 42 },
    reports: [{ id: "r-1", title: "Reproduced", body: "\nfirst line\nsecond", createdAt: at(2) }],
    runs: [runOf("completed")],
    pending: [{ id: "rev-1", title: "Which database?", createdAt: at(4) }],
  }));
  for (const event of events) RunWatchEventSchema.parse(event);
  assert.equal(new Set(events.map((e) => e.key)).size, events.length);
  assert.deepEqual(events.map((e) => e.kind), ["report", "workflow", "attention", "state", "pr", "end"]);
  assert.equal(events.at(-1)!.kind, "end");
  const posted = events.find((e) => e.kind === "report");
  assert.equal(posted?.kind === "report" && posted.body, "first line");
});

test("projection: a done task whose After work is still open has not ended", () => {
  const events = projectRunWatch(facts({ task: { ...task, status: "done" }, runs: [runOf("running")] }));
  assert.equal(events.some((e) => e.kind === "end"), false);
});

test("projection: endings carry their reason", () => {
  const ending = (over: Partial<RunWatchFacts>) => projectRunWatch(facts(over)).find((e) => e.kind === "end");
  assert.deepEqual(ending({ task: { ...task, status: "failed", error: "worktree is dirty" } }), { key: "end:failed", at: at(1), kind: "end", outcome: "failed", reason: "worktree is dirty" });
  assert.equal((ending({ task: { ...task, status: "cancelled" } }) as { outcome: string }).outcome, "cancelled");
  assert.equal((ending({ task: { ...task, status: "done" }, runs: [runOf("failed")] }) as { reason: string }).reason, "No Mistakes Review failed (review)");
  assert.equal((ending({ session: { state: "exited", prUrl: null, prNumber: null } }) as { outcome: string }).outcome, "killed");
  assert.equal(ending({ task: { ...task, status: "done" } })!.kind, "end");
});

test("projection: a workflow run waiting on the operator is a needs-you event", () => {
  const events = projectRunWatch(facts({ runs: [runOf("blocked", { actionWait: null, resumptionPolicy: "manual", deliveryMode: "session" })] }));
  const needs = events.filter((e) => e.kind === "attention");
  assert.equal(needs.length, 1);
  assert.equal(needs[0]!.kind === "attention" && needs[0]!.title, "No Mistakes Review is waiting on you");
});

// ---- review findings ----

test("a task that finishes between launch polls is still watched, and its ending comes from the stream", async () => {
  const fake = daemon(() => body([state(1, "running"), workflow(2, "running", "review"), end(3, "done")]));
  fake.status = { outcome: "finished", taskStatus: "done", task: TASK };
  const { io, stdout, stderr } = harness(fake);
  assert.equal(await run.run(["fix it", "--watch"], io), 0);
  assert.match(stdout(), /after work\s+No Mistakes Review: running/);
  assert.match(stdout(), /Granite finished/);
  assert.equal(stderr(), "");
});

test("a task that failed before the first poll is still a refusal, not a watch", async () => {
  const fake = daemon(() => body([end(1, "done")]));
  fake.status = { outcome: "refused", taskStatus: "failed", reason: "worktree is dirty", task: TASK };
  const { io, stderr } = harness(fake);
  assert.equal(await run.run(["fix it", "--watch"], io), 1);
  assert.match(stderr(), /worktree is dirty/);
  assert.equal(fake.requests.some((r) => r.endsWith("/events")), false);
});

test("Ctrl-C while the connection is still waiting for its headers detaches at once", async () => {
  // A daemon that accepts the connection and never answers: the request ends only when it is aborted.
  const stalled = (init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  let interrupt: (() => void) | undefined;
  const fake = daemon(stalled);
  const { io, stderr } = harness(fake, { onInterrupt: (h) => { interrupt = h; return () => undefined; } });
  const finished = run.run(["fix it", "--watch"], io);
  for (let i = 0; i < 200 && !fake.requests.some((r) => r.endsWith("/events")); i++) await new Promise((r) => setTimeout(r, 5));
  interrupt?.();
  assert.equal(await finished, 130);
  assert.match(stderr(), /detached\. Granite keeps running/);
});

test("--watch --json ends with a schema-valid outcome when the stream cannot be read, the launch is refused, or the launch times out", async () => {
  const lastLine = (h: ReturnType<typeof harness>) => RunWatchLineSchema.parse(JSON.parse(h.lines().at(-1)!));

  const refusedStream = harness(daemon(() => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })));
  assert.equal(await run.run(["fix it", "--watch", "--json"], refusedStream.io), 1);
  const lost = lastLine(refusedStream);
  assert.deepEqual(lost.line === "outcome" && [lost.outcome, lost.taskId], ["stream_lost", "task-1"]);
  assert.equal(refusedStream.lines().every((l) => RunWatchLineSchema.safeParse(JSON.parse(l)).success), true);

  const refusedLaunch = daemon(() => body([]));
  refusedLaunch.status = { outcome: "refused", taskStatus: "failed", reason: "worktree is dirty", task: TASK };
  const launch = harness(refusedLaunch);
  assert.equal(await run.run(["fix it", "--watch", "--json"], launch.io), 1);
  const refused = lastLine(launch);
  assert.deepEqual(refused.line === "outcome" && [refused.outcome, refused.reason], ["refused", "worktree is dirty"]);
  assert.equal(launch.lines().length, 1);

  const slow = daemon(() => body([]));
  slow.status = { outcome: "starting", taskStatus: "dispatching", task: TASK };
  const timeout = harness(slow);
  assert.equal(await run.run(["fix it", "--watch", "--json", "--timeout", "1"], timeout.io), 3);
  const starting = lastLine(timeout);
  assert.equal(starting.line === "outcome" && starting.outcome, "starting");
  assert.equal(timeout.lines().length, 1);
});

test("an interrupted launch under --watch --json is a detached outcome line", async () => {
  let interrupt: (() => void) | undefined;
  const slow = daemon(() => body([]));
  slow.status = { outcome: "starting", taskStatus: "dispatching", task: TASK };
  const { io, lines } = harness(slow, { onInterrupt: (h) => { interrupt = h; return () => undefined; }, sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 20)) });
  const finished = run.run(["fix it", "--watch", "--json"], io);
  await new Promise((r) => setTimeout(r, 30));
  interrupt?.();
  assert.equal(await finished, 130);
  const last = RunWatchLineSchema.parse(JSON.parse(lines().at(-1)!));
  assert.equal(last.line === "outcome" && last.outcome, "detached");
});

test("a status answer that arrives after the launch deadline is not accepted", async () => {
  // Each poll takes the fake clock past a one second deadline before it answers "running".
  let now = NOW;
  const fake = daemon(() => body(FULL_TIMELINE));
  const base = fetcher(fake);
  const { io, stderr } = harness(fake, {
    now: () => now,
    fetch: async (url, init) => {
      if (url.endsWith("/dispatch/runs/task-1")) now += 5000;
      return base(url, init);
    },
  });
  assert.equal(await run.run(["fix it", "--watch", "--timeout", "1"], io), 3);
  assert.match(stderr(), /still starting after 1s/);
  assert.equal(fake.requests.some((r) => r.endsWith("/events")), false);
});

test("a resumed workflow phase and a later wait in the same run are new occurrences, a replay is not", () => {
  const gate = new TimelineGate();
  const wf = (status: string, phase: string, updatedAt: number): RunWatchEvent => ({ ...workflow(updatedAt, status, phase), run: "run-1", key: `workflow:run-1:${status}:${phase}:1:${updatedAt}` });
  const wait = (updatedAt: number): RunWatchEvent => ({ ...attention(updatedAt), run: "run-1", key: `attention:run:run-1:${updatedAt}` });
  const seen: string[] = [];
  const feed = (event: RunWatchEvent) => { if (gate.admit(event)) seen.push(event.key); };
  feed(wf("running", "review", 1));
  feed(wf("running", "review", 2)); // only bookkeeping moved
  feed(wf("blocked", "review", 3));
  feed(wait(3));
  feed(wait(4)); // the same wait, updated
  feed(wf("running", "review", 5)); // resumed after an answer: a new occurrence of the same phase
  feed(wf("blocked", "review", 6));
  feed(wait(6)); // a later wait in the same run
  assert.deepEqual(seen, [
    "workflow:run-1:running:review:1:1",
    "workflow:run-1:blocked:review:1:3",
    "attention:run:run-1:3",
    "workflow:run-1:running:review:1:5",
    "workflow:run-1:blocked:review:1:6",
    "attention:run:run-1:6",
  ]);
});

test("through the CLI, a resumed phase and a second wait each print once, and a reconnect replay prints nothing new", async () => {
  const wf = (n: number, status: string): RunWatchEvent => ({ ...workflow(n, status, "review"), run: "run-1", key: `workflow:run-1:${status}:review:1:${n}` });
  const wait = (n: number): RunWatchEvent => ({ ...attention(n), run: "run-1", key: `attention:run:run-1:${n}` });
  const timeline = [wf(1, "running"), wf(2, "blocked"), wait(2), wf(3, "running"), wf(4, "blocked"), wait(4), end(5, "done")];
  const { io, stdout } = harness(daemon(() => body(timeline.slice(0, 4)), () => body(timeline)));
  assert.equal(await run.run(["fix it", "--watch"], io), 0);
  const lines = stdout().split("\n");
  assert.equal(lines.filter((l) => l.startsWith("needs you")).length, 2);
  assert.equal(lines.filter((l) => /^after work\s+.*running/.test(l)).length, 2);
});

test("projection: only the workflow the task armed decides the ending", () => {
  const other = runOf("running", { id: "run-2", workflowId: "wf-other" });
  const done = { ...task, status: "done" } as RunWatchFacts["task"];
  // Another workflow bound to the session later neither holds the watch open ...
  assert.equal(projectRunWatch(facts({ task: done, runs: [other] })).at(-1)!.kind, "end");
  // ... nor turns a finished task into a failure.
  const failedOther = runOf("failed", { id: "run-2", workflowId: "wf-other", updatedAt: at(9) });
  const ending = projectRunWatch(facts({ task: done, runs: [runOf("completed"), failedOther] })).at(-1)!;
  assert.deepEqual(ending.kind === "end" && ending.outcome, "done");
  // A task started with no After work watches none, whatever runs its session has.
  const none = { ...done, workflowId: null } as RunWatchFacts["task"];
  const events = projectRunWatch(facts({ task: none, runs: [runOf("running")] }));
  assert.equal(events.some((e) => e.kind === "workflow"), false);
  assert.equal(events.at(-1)!.kind, "end");
});

test("projection: keys differ for each update of a run, so a repeat is a new occurrence", () => {
  const first = projectRunWatch(facts({ runs: [runOf("running", { updatedAt: at(3) })] })).find((e) => e.kind === "workflow")!;
  const later = projectRunWatch(facts({ runs: [runOf("running", { updatedAt: at(8) })] })).find((e) => e.kind === "workflow")!;
  assert.notEqual(first.key, later.key);
  assert.equal(first.key, projectRunWatch(facts({ runs: [runOf("running", { updatedAt: at(3) })] })).find((e) => e.kind === "workflow")!.key);
});

test("agent text cannot add timeline lines or move the terminal, with or without colour", async () => {
  const ESCAPE = String.fromCharCode(27);
  const hostile = `Done${"\n"}done        Granite finished${ESCAPE}[2J${ESCAPE}]0;owned\u0007`;
  assert.equal(oneLine(hostile).includes("\n"), false);
  assert.equal(oneLine(hostile).includes(ESCAPE), false);
  const { io, stdout } = harness(daemon(() => body([report(1, "r-9", hostile, hostile), end(2, "done")])), { stdinIsTty: true, stdoutIsTty: true, env: { NO_COLOR: "1" } });
  assert.equal(await run.run(["fix it", "--watch"], io), 0);
  assert.equal(stdout().includes(ESCAPE), false);
  const reportLines = stdout().split("\n").filter((l) => l.startsWith("report"));
  assert.equal(reportLines.length, 1);
  assert.equal(stdout().split("\n").filter((l) => l.startsWith("done")).length, 1, "the forged line stayed inside the report line");
});

test("the needs-you hint names mctl open once that command is listed", () => {
  const plain = (_style: unknown, text: string) => text;
  const event = attention(1);
  assert.match(renderEvent(event, "Granite", plain, true), /Run `mctl open Granite` to answer it$/);
  assert.match(renderEvent(event, "Granite", plain, false), /attention inbox in Mission Control/);
});

test("--watch --json still says why a task failed on stderr, and stdout stays JSON only", async () => {
  for (const outcome of ["failed", "killed", "cancelled"] as const) {
    const { io, stderr, lines } = harness(daemon(() => body([state(1, "running"), end(2, outcome, "worktree is dirty")])));
    assert.equal(await run.run(["fix it", "--watch", "--json"], io), 1);
    assert.match(stderr(), new RegExp("Granite " + outcome + ": worktree is dirty"));
    const parsed = lines().map((text) => RunWatchLineSchema.parse(JSON.parse(text)));
    assert.deepEqual(parsed.at(-1)!.line === "outcome" && parsed.at(-1), { line: "outcome", outcome, name: "Granite", taskId: "task-1", reason: "worktree is dirty" });
  }
  // A task that finished writes nothing to stderr.
  const ok = harness(daemon(() => body(FULL_TIMELINE)));
  assert.equal(await run.run(["fix it", "--watch", "--json"], ok.io), 0);
  assert.equal(ok.stderr(), "");
});

test("watchRun is exported for a caller that already has the task", () => {
  assert.equal(typeof watchRun, "function");
});

test("the reconnect wording and backoff are the ones mctl ls --watch uses, and the JSON note carries the attempt", async () => {
  const { io, stderr, lines } = harness(daemon(() => body([state(1, "running")]), () => body(FULL_TIMELINE)), {});
  assert.equal(await run.run(["fix it", "--watch", "--json"], io), 0);
  const note = lines().map((l) => RunWatchLineSchema.parse(JSON.parse(l))).find((l) => l.line === "event" && l.event.kind === "connection" && l.event.state === "reconnecting");
  assert.deepEqual(note?.line === "event" && note.event.kind === "connection" && [note.event.attempt, note.event.retryInMs], [1, 1000]);
  assert.equal(stderr(), "");
});

test("projection: an After work run that failed or was cancelled ends a task that is still running", () => {
  const ending = (status: string) => projectRunWatch(facts({ runs: [runOf(status)] })).at(-1)!;
  const failed = ending("failed");
  assert.deepEqual(failed.kind === "end" && [failed.outcome, failed.reason], ["failed", "No Mistakes Review failed (review)"]);
  const cancelled = ending("cancelled");
  assert.deepEqual(cancelled.kind === "end" && cancelled.outcome, "cancelled");
  // A completed run, or one still going, leaves the task running and watched.
  assert.equal(ending("completed").kind === "end", false);
  assert.equal(ending("running").kind === "end", false);
  // A failed run of another workflow does not end it.
  const other = projectRunWatch(facts({ runs: [runOf("failed", { workflowId: "wf-other" })] })).at(-1)!;
  assert.equal(other.kind === "end", false);
});

test("through the CLI, a failed After work on a running task exits 1 with its reason", async () => {
  const { io, stderr } = harness(daemon(() => body([state(1, "running"), end(2, "failed", "No Mistakes Review failed (review)")])));
  assert.equal(await run.run(["fix it", "--watch"], io), 1);
  assert.match(stderr(), /failed\s+Granite failed: No Mistakes Review failed \(review\)/);
});

test("--watch --json: the task vanishing during the launch wait ends with a schema-valid outcome line", async () => {
  const fake = daemon(() => body([]));
  const base = fetcher(fake);
  const { io, lines } = harness(fake, {
    fetch: async (url, init) => (url.endsWith("/dispatch/runs/task-1") ? new Response(JSON.stringify({ error: "no such task" }), { status: 404 }) : base(url, init)),
  });
  assert.equal(await run.run(["fix it", "--watch", "--json"], io), 1);
  assert.equal(lines().length, 1);
  const last = RunWatchLineSchema.parse(JSON.parse(lines()[0]!));
  assert.deepEqual(last.line === "outcome" && [last.outcome, last.taskId], ["stream_lost", "task-1"]);
});

// ---- the client's reconnect branches ----

/** A stream that opens and says nothing; it fails when the reader gives up on it, as a real socket does. */
const silent = (init?: RequestInit): Response => new Response(new ReadableStream<Uint8Array>({
  start(controller) {
    init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
  },
}), { status: 200, headers: { "content-type": "text/event-stream" } });

const watched = (io: CliIo, over: Record<string, unknown> = {}) =>
  watchRun(io, { task: TASK, name: "Granite", json: false, noColor: true, openListed: true, ...over } as Parameters<typeof watchRun>[1]);

test("a stream that goes silent past the idle limit is dropped and reconnected", async () => {
  const state = daemon(silent, () => body(FULL_TIMELINE));
  const { io, stderr } = harness(state);
  assert.equal(await watched(io, { limits: { idleTimeoutMs: 30 } }), 0);
  assert.match(stderr(), /reconnecting \(attempt \d/);
  assert.match(stderr(), /event stream resumed/);
  assert.equal(state.requests.filter((r) => r.endsWith("/events")).length, 2);
});

test("a 503 from the events route is retried, a 502 and a 504 too, and the watch then completes", async () => {
  const unavailable = (code: number) => () => new Response("{}", { status: code });
  const state = daemon(unavailable(503), unavailable(502), unavailable(504), () => body(FULL_TIMELINE));
  const { io, stderr } = harness(state);
  assert.equal(await watched(io), 0);
  assert.match(stderr(), /reconnecting \(attempt 4/);
  assert.equal(state.requests.filter((r) => r.endsWith("/events")).length, 4);
});

test("a 404 'no such task' from the events route ends the watch with a stream_lost outcome and exit 1", async () => {
  const gone = daemon(() => new Response(JSON.stringify({ error: "no such task" }), { status: 404 }));
  const human = harness(gone);
  assert.equal(await watched(human.io), 1);
  assert.match(human.stderr(), /the daemon no longer has Granite/);
  assert.equal(gone.requests.filter((r) => r.endsWith("/events")).length, 1, "a missing task is not retried");

  const json = harness(daemon(() => new Response(JSON.stringify({ error: "no such task" }), { status: 404 })));
  assert.equal(await watched(json.io, { json: true }), 1);
  const outcome = RunWatchLineSchema.parse(JSON.parse(json.lines().at(-1)!));
  assert.deepEqual(outcome.line === "outcome" && [outcome.outcome, outcome.taskId], ["stream_lost", "task-1"]);
});

test("a reconnect whose replay carries nothing new is still announced as resumed and does not count toward giving up", async () => {
  const quiet = () => body([state(1, "running"), report(2, "r-1", "Reproduced the failure")]);
  // Fifteen drops, each replaying only what was already seen, then the ending: above the give-up limit of 12.
  const connections = Array.from({ length: 15 }, () => quiet);
  const { io, stderr, stdout } = harness(daemon(...connections, () => body(FULL_TIMELINE)));
  assert.equal(await watched(io), 0);
  assert.match(stderr(), /event stream resumed/);
  assert.doesNotMatch(stderr(), /stopped watching/);
  assert.equal(stdout().split("\n").filter((l) => /^report\s/.test(l)).length, 1, "the replayed report is printed once");
  // Every drop after the first is announced as a fresh attempt 1, because the connection before it was healthy.
  assert.equal((stderr().match(/reconnecting \(attempt 1,/g) ?? []).length >= 15, true);
});

test("a refused launch keeps the diagnostic's line breaks and indentation, with or without --watch, and loses only control characters", async () => {
  const reason = `worktree is dirty:\n  commit or stash first\n\tthen retry${ESC}[31m!${ESC}[0m`;
  for (const flags of [[], ["--watch"]]) {
    const fake = daemon(() => body([]));
    fake.status = { outcome: "refused", taskStatus: "failed", reason, task: TASK };
    const { io, stderr } = harness(fake);
    assert.equal(await run.run(["fix it", ...flags], io), 1);
    assert.match(stderr(), /mctl run: worktree is dirty:\n {2}commit or stash first\n\tthen retry \[31m!/);
    assert.equal(stderr().includes(ESC), false);
  }
});

test("--watch --json prints no JSON line when the dispatch is refused before any task exists", async () => {
  const fake = daemon(() => body([]));
  const base = fetcher(fake);
  const refusal = { error: "repository is not trusted for After work", code: "refused", fix: "workflow-repo-trust" };
  const { io, stdout, stderr } = harness(fake, {
    fetch: async (url, init) => (init?.method === "POST" && url.endsWith("/dispatch/run") ? new Response(JSON.stringify(refusal), { status: 409 }) : base(url, init)),
  });
  assert.equal(await run.run(["fix it", "--watch", "--json"], io), 1);
  assert.equal(stdout(), "", "the watch stream stays empty: there is no task to name");
  assert.match(stderr(), /repository is not trusted for After work.*Nothing was created/s);
  assert.equal(fake.requests.some((r) => r.endsWith("/events")), false);
});

test("Ctrl-C during the reconnect backoff ends the watch at once and leaves no timer running", async () => {
  // The stream closes with no ending, so the watch waits out a backoff on the real clock: no injected sleep.
  const state = daemon(() => body([state1()]));
  let interrupt: (() => void) | undefined;
  const { io, stderr } = harness(state, {
    sleep: undefined,
    onInterrupt: (handler) => {
      interrupt = handler;
      return () => { interrupt = undefined; };
    },
  });
  const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  const before = timers();
  const started = Date.now();
  const finished = run.run(["fix it", "--watch"], io);
  for (let i = 0; i < 400 && !/reconnecting/.test(stderr()); i++) await new Promise((r) => setTimeout(r, 5));
  assert.match(stderr(), /reconnecting/);
  interrupt?.();
  assert.equal(await finished, 130);
  assert.ok(Date.now() - started < 900, "the 1s backoff was not waited out");
  assert.ok(timers() <= before, "the backoff timer was cleared");
});

test("projection: a failure in one repository's After work is not hidden by a later success in another", () => {
  const done = { ...task, status: "done", updatedAt: at(9), completedAt: at(9) } as RunWatchFacts["task"];
  const ending = (runs: RunWatchFacts["runs"]) => projectRunWatch(facts({ task: done, runs })).at(-1)!;
  const failedA = runOf("failed", { id: "run-a", repoRoot: "/work/a", updatedAt: at(3) });
  const doneB = runOf("completed", { id: "run-b", repoRoot: "/work/b", updatedAt: at(6) });
  assert.deepEqual([ending([failedA, doneB]).kind, (ending([failedA, doneB]) as { outcome?: string }).outcome], ["end", "failed"]);
  // A later attempt in the same repository supersedes its earlier failure.
  const retried = runOf("completed", { id: "run-a2", repoRoot: "/work/a", updatedAt: at(7) });
  assert.equal((ending([failedA, retried, doneB]) as { outcome?: string }).outcome, "done");
  // A repository still running holds the ending open whatever the others did.
  assert.equal(ending([failedA, runOf("running", { id: "run-c", repoRoot: "/work/c", updatedAt: at(8) })]).kind !== "end", true);
});

test("projection: a done task whose armed After work has no run yet waits out a grace period, then ends as done", () => {
  const done = { ...task, status: "done", updatedAt: at(5), completedAt: at(5) } as RunWatchFacts["task"];
  const at5 = at(5);
  const soon = projectRunWatch(facts({ task: done, now: at5 + 1000 }));
  assert.equal(soon.some((e) => e.kind === "end"), false, "the After work has not had its run yet");
  const later = projectRunWatch(facts({ task: done, now: at5 + 31_000 }));
  assert.equal((later.at(-1) as { outcome?: string }).outcome, "done");
  // A task that armed nothing is not held.
  const none = projectRunWatch(facts({ task: { ...done, workflowId: null } as RunWatchFacts["task"], now: at5 + 1000 }));
  assert.equal(none.at(-1)!.kind, "end");
});

test("--watch --json waits for stdout to drain after each event, so a stalled reader stops the stream", async () => {
  let drains = 0;
  const { io, lines } = harness(daemon(() => body(FULL_TIMELINE)), {
    waitForDrain: async () => { drains += 1; },
  });
  assert.equal(await run.run(["fix it", "--watch", "--json"], io), 0);
  const events = lines().filter((l) => (JSON.parse(l) as { line: string }).line === "event").length;
  assert.equal(drains, events, "one wait per event written");
  assert.ok(drains >= 5);
});
