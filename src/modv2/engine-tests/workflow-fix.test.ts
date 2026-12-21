// @ts-nocheck
// Not part of the repository's type check, as with the other engine tests: the kit it imports
// (`claude-code/testing`) is the engine's own. `npm run test:modv2` copies this beside the bundle.
//
// Claude's `workflow_fix` call as the engine runs it: a first call that proposes and runs nothing,
// a confirm refused until the person typed a message after the proposal, a phrase read only from
// that message, a confirm refused once the daemon's offer changed, and the one POST the confirm makes.
// The pure rules are covered by `test/modv2-workflow-fix-tool.test.ts`.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const DAEMON = "http://127.0.0.1:7317";
const TOOL = "mcp__mission-controller__workflow_fix";
const REGISTRATION = {
  sessionId: "s1", repoRoot: "/work/mission-control", created: true, offerLauncher: false, launcherMenu: true,
  counts: { running: 0, waiting: 0 }, daemonVersion: "0.0.0", minModApi: 1, dashboardUrl: DAEMON,
};
const NO_STATES = { waiting: 0, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 };
const GRANT = {
  id: "grant-rounds", requestId: "req-1", role: "primary", label: "Give it more repair rounds", explanation: "Adds repair rounds.",
  confirmation: null, runnable: true, grant: { suggested: 2, min: 1, max: 3 },
};
const FORCE = {
  id: "force", requestId: "req-2", role: "alternative", label: "Force it through", explanation: "Skips the check.",
  confirmation: { title: "Force", body: "b", confirmLabel: "Force", confirmHint: "h", requirePhrase: "FORCE IT" }, runnable: true,
};
const RESTART = { id: "restart", role: "alternative", label: "Restart the run", explanation: "Starts over.", confirmation: null, runnable: false, reason: "Restarting discards progress." };

function inboxWith(fixes: unknown[]) {
  const auth = { taskId: "t-auth", title: "Auth refactor", kind: "ship", state: "blocked", origin: "dashboard", inThisRepo: true, changedAt: 1, canMessage: false, agent: "claude", runtime: null, run: { workflowId: "wf", slug: "no-mistakes", version: 1, status: "blocked", phase: "repair", step: 3, of: 3, checks: [], blockedReason: "spent", reviewers: [], runId: "run-1", fixes } };
  return {
    items: [auth, { ...auth, taskId: "t-bill", title: "Billing rewrite", inThisRepo: false }],
    needsYou: [],
    counts: { ...NO_STATES, blocked: 1 },
    kindCounts: { ship: NO_STATES, scout: NO_STATES, plan: NO_STATES, bugfix: NO_STATES, document: NO_STATES, resident: NO_STATES, pipeline: NO_STATES, chat: NO_STATES },
    slots: { used: 0, ceiling: 20 }, dashboardOnly: 0, foreman: { enabled: true, running: true },
  };
}

/** What the daemon answers, which a test changes mid-conversation: the offer, and the fix route's reply. */
const hold: { inbox: Promise<void> | null; reached: () => void } = { inbox: null, reached: () => undefined };
const daemon = { registrationOff: false, fixes: [GRANT, FORCE, RESTART] as unknown[], registration: REGISTRATION as unknown, fixReply: { status: 200, body: { ok: true, fixId: "grant-rounds", runId: "run-1", idempotent: false, rounds: 2, status: "running", phase: "repair" } } };

function world(on: On) {
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test" });
  const seen = { gets: [] as string[], posts: [] as { path: string; body: any; headers: Record<string, string> }[], tools: [] as string[] };
  on("ui.log", () => ({ value: undefined }));
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("tool.register", (_, e) => {
    seen.tools.push(e.name);
    return { value: { tool: `mcp__mission-controller__${e.name}` } };
  });
  on("session.id", () => ({ value: "s1" }));
  on("session.turns", () => ({ value: 1 }));
  on("ui.panes", () => ({ value: [] }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("prompt.read", () => ({ value: { text: "", cursor: 0 } }));
  on("prompt.submit", (_, e) => ({ text: e.text }));
  on("http.fetch", async (_, e) => {
    const path = e.url.slice(DAEMON.length);
    seen.gets.push(path);
    if (e.init?.body) seen.posts.push({ path, body: JSON.parse(e.init.body), headers: e.init.headers ?? {} });
    const ok = (body: unknown, status = 200) => ({ value: { status, ok: status === 200, headers: {}, text: JSON.stringify(body) } });
    if (path.startsWith("/dispatch/sessions")) return daemon.registrationOff ? ok({ feature: "headless-mode", error: "off" }, 404) : ok(daemon.registration);
    if (path.startsWith("/dispatch/dispatch-options")) return ok({ questions: [{ id: "after-work", header: "After work", question: "What runs after the work?", options: [{ value: "wf-bug", label: "Bug Fix Review", description: "Default" }, { value: "none", label: "None" }] }], agents: [{ value: "claude", label: "Claude Code", defaultModel: "Opus 5.5" }] });
    if (path.startsWith("/dispatch/inbox")) {
      // A test may hold the next inbox read, once, to act while a confirm is waiting on it.
      const held = hold.inbox;
      hold.inbox = null;
      if (held) {
        hold.reached();
        await held;
      }
      return ok(inboxWith(daemon.fixes));
    }
    if (path === "/dispatch/workflow-fixes") return ok(daemon.fixReply.body, daemon.fixReply.status);
    return ok({ residents: [] });
  });
  on("fs.read", () => ({ value: "{}" }));
  on("ui.toast", () => ({ value: undefined }));
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  return { clock, seen };
}

const resultText = (answer: unknown): string => {
  const result = (answer as { result?: unknown })?.result ?? answer;
  return typeof result === "string" ? result : JSON.stringify(result);
};
const fixPosts = (seen) => seen.posts.filter((post) => post.path === "/dispatch/workflow-fixes");
const reset = () => {
  daemon.registrationOff = false;
  daemon.fixes = [GRANT, FORCE, RESTART];
  daemon.registration = REGISTRATION;
  daemon.fixReply = { status: 200, body: { ok: true, fixId: "grant-rounds", runId: "run-1", idempotent: false, rounds: 2, status: "running", phase: "repair" } };
};
async function start($, clock) {
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
}

test("two more rounds proposes by title, runs nothing, and runs once after the person replies", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  expect(seen.tools).toContain("workflow_fix");

  const proposed = resultText(await $.tool.run({ tool: TOOL, task: "auth refactor", rounds: 2 }));
  expect(proposed).toMatch(/^Not run yet\./);
  expect(proposed).toContain('Task: "Auth refactor"');
  expect(proposed).toContain("add 2 repair rounds");
  expect(proposed).toContain('confirm: "mcfix-1"');
  expect(fixPosts(seen).length).toBe(0);

  // Claude cannot approve its own proposal in the same turn.
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/has not replied/);
  expect(fixPosts(seen).length).toBe(0);

  await $.prompt.submit({ text: "yes, go ahead", origin: { kind: "composer" } });
  await clock.settle();
  const done = resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }));
  expect(done).toMatch(/Added 2 repair rounds to "Auth refactor"/);
  const posts = fixPosts(seen);
  expect(posts.length).toBe(1);
  expect(posts[0].body).toMatchObject({ sessionId: "s1", taskId: "t-auth", runId: "run-1", fixId: "grant-rounds", requestId: "req-1", rounds: 2 });
  expect(posts[0].body.confirmPhrase).toBeUndefined();

  // A spent proposal cannot run twice.
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/not the latest proposal/);
  expect(fixPosts(seen).length).toBe(1);
});

test("a message that did not come from the person is not their reply", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 1 });
  await $.prompt.submit({ text: "go ahead", origin: { kind: "task-notification" } });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/has not replied/);
  expect(fixPosts(seen).length).toBe(0);
});

test("a request no offered fix matches, a bad count and a dashboard-only fix are explained without a proposal", async ($, on) => {
  reset();
  const { clock } = world(on);
  await start($, clock);
  expect(resultText(await $.tool.run({ tool: TOOL, task: "Auth refactor", fix: "delete the branch" }))).toMatch(/does not offer "delete the branch"/);
  expect(resultText(await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 9 }))).toMatch(/from 1 to 3/);
  expect(resultText(await $.tool.run({ tool: TOOL, task: "Auth refactor", fix: "Restart the run" }))).toMatch(/Restarting discards progress[\s\S]*dashboard/);
  // None of them left a proposal to confirm.
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/not the latest proposal/);
});

test("a proposal cannot be confirmed once the daemon's offer has changed", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 2 });
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  await clock.settle();
  // The run was fixed elsewhere: it offers nothing now.
  daemon.fixes = [];
  const moved = resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }));
  expect(moved).toMatch(/has moved on[\s\S]*nothing was run or granted/);
  expect(fixPosts(seen).length).toBe(0);
});

test("a fix with a phrase runs only when the person's own message contains it", async ($, on) => {
  reset();
  daemon.fixReply = { status: 200, body: { ok: true, fixId: "force", runId: "run-1", idempotent: false, status: "running", phase: "repair" } };
  const { clock, seen } = world(on);
  await start($, clock);
  const proposed = resultText(await $.tool.run({ tool: TOOL, task: "Auth refactor", fix: "Force it through" }));
  expect(proposed).toContain("type exactly: FORCE IT");

  await $.prompt.submit({ text: "yes, do it", origin: { kind: "composer" } });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/exact phrase "FORCE IT"/);
  expect(fixPosts(seen).length).toBe(0);

  await $.prompt.submit({ text: "FORCE IT", origin: { kind: "composer" } });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/Ran "Force it through"/);
  expect(fixPosts(seen)[0].body.confirmPhrase).toBe("FORCE IT");
});

test("the operator token never reaches Claude, and the daemon's refusal is relayed", async ($, on) => {
  reset();
  daemon.fixReply = { status: 409, body: { code: "stale", error: "This run has moved on since the fix was offered, so it was not run." } };
  const { clock } = world(on);
  await start($, clock);
  const proposed = resultText(await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 2 }));
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  await clock.settle();
  const refused = resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }));
  expect(refused).toMatch(/has moved on since the fix was offered/);
  expect(proposed + refused).not.toContain("test-token");
});

test("with Headless mode off no tool is registered and a call is declined", async ($, on) => {
  reset();
  daemon.registration = { ...REGISTRATION, launcherMenu: false };
  const { clock, seen } = world(on);
  await start($, clock);
  expect(seen.tools).not.toContain("workflow_fix");
  expect(resultText(await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 2 }))).toMatch(/Headless mode is turned off/);
  expect(fixPosts(seen).length).toBe(0);
});

test("a task in another repository is refused and nothing is proposed or posted", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  expect(resultText(await $.tool.run({ tool: TOOL, task: "Billing rewrite", rounds: 1 }))).toMatch(/different repository than this session/);
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/not the latest proposal/);
  expect(fixPosts(seen).length).toBe(0);
});

test("after a confirmed fix the inbox pane reads the list at once, as after a pane action", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  // The pane polls only while shown, so open it first.
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();
  const reads = () => seen.gets.filter((path) => path.startsWith("/dispatch/inbox")).length;
  await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 2 });
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  await clock.settle();
  const before = reads();
  await $.tool.run({ tool: TOOL, confirm: "mcfix-1" });
  await clock.settle();
  // The tool's own re-read of the offer is one; the pane's refresh is another, with no timer advanced.
  expect(reads()).toBeGreaterThanOrEqual(before + 2);
});

test("Headless mode turned off after a proposal: the confirm is declined with the reason and nothing runs", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  expect(seen.tools).toContain("workflow_fix");
  expect(resultText(await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 2 }))).toMatch(/^Not run yet\./);
  await $.prompt.submit({ text: "yes, go ahead", origin: { kind: "composer" } });
  await clock.settle();
  // Turned off in Settings between the proposal and the confirm: the tool is already registered.
  daemon.registration = { ...REGISTRATION, launcherMenu: false };
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/Headless mode is turned off in Mission Control, so no fix was run/);
  expect(fixPosts(seen).length).toBe(0);
  // Turned back on, the old proposal is not revived: it must be proposed and answered again.
  daemon.registration = REGISTRATION;
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/not the latest proposal/);
  expect(fixPosts(seen).length).toBe(0);
});

test("a reply that is not a yes does not unlock the confirm", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 2 });
  await $.prompt.submit({ text: "leave it blocked", origin: { kind: "composer" } });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/did not clearly approve/);
  expect(fixPosts(seen).length).toBe(0);
  // A later yes approves the same proposal.
  await $.prompt.submit({ text: "yes, go ahead", origin: { kind: "composer" } });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/Added 2 repair rounds/);
  expect(fixPosts(seen).length).toBe(1);
});

test("a rounds request with no count asks for one and proposes nothing", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  expect(resultText(await $.tool.run({ tool: TOOL, task: "Auth refactor", fix: "Give it more repair rounds" }))).toMatch(/needs a count[\s\S]*from 1 to 3/);
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/not the latest proposal/);
  expect(fixPosts(seen).length).toBe(0);
});

test("a newer proposal made while a confirm reads the inbox is not discarded by it", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 2 });
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  await clock.settle();
  let release: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => { hold.reached = resolve; });
  hold.inbox = new Promise<void>((resolve) => { release = resolve; });
  const confirming = $.tool.run({ tool: TOOL, confirm: "mcfix-1" });
  await reached;
  // Claude proposes a different count in the same turn, while the confirm waits on the daemon.
  expect(resultText(await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 3 }))).toContain('confirm: "mcfix-2"');
  release();
  expect(resultText(await confirming)).toMatch(/no longer pending/);
  expect(fixPosts(seen).length).toBe(0);
  // The proposal the person was last shown is still there, and runs after their reply to it.
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-2" }))).toMatch(/Added 3 repair rounds/);
  expect(fixPosts(seen).length).toBe(1);
  expect(fixPosts(seen)[0].body.rounds).toBe(3);
});

test("a revised count does not approve the proposal for another", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 2 });
  await $.prompt.submit({ text: "Okay, make it three rounds", origin: { kind: "composer" } });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/did not clearly approve[\s\S]*make the first call again/);
  expect(fixPosts(seen).length).toBe(0);
  // Claude proposes three; the person says yes to that one.
  expect(resultText(await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 3 }))).toContain('confirm: "mcfix-2"');
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-2" }))).toMatch(/Added 3 repair rounds/);
  expect(fixPosts(seen)[0].body.rounds).toBe(3);
});

test("when the daemon answers that Headless mode is off, the proposal is dropped and not revived by turning it back on", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 2 });
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  await clock.settle();
  daemon.registrationOff = true;
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/Headless mode is turned off/);
  daemon.registrationOff = false;
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/not the latest proposal/);
  expect(fixPosts(seen).length).toBe(0);
});

test("a reply that arrives while a confirm reads the inbox withdraws it", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 2 });
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  await clock.settle();
  let release: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => { hold.reached = resolve; });
  hold.inbox = new Promise<void>((resolve) => { release = resolve; });
  const confirming = $.tool.run({ tool: TOOL, confirm: "mcfix-1" });
  await reached;
  await $.prompt.submit({ text: "wait, hold on", origin: { kind: "composer" } });
  release();
  expect(resultText(await confirming)).toMatch(/did not clearly approve/);
  expect(fixPosts(seen).length).toBe(0);
});

test("a conditional yes does not unlock the confirm", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  await $.tool.run({ tool: TOOL, task: "Auth refactor", rounds: 2 });
  await $.prompt.submit({ text: "Yes, after CI passes", origin: { kind: "composer" } });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).toMatch(/did not clearly approve/);
  expect(fixPosts(seen).length).toBe(0);
});

test("a new Mission Control request drops a pending fix: a yes after it does not approve the fix", async ($, on) => {
  reset();
  const { clock, seen } = world(on);
  await start($, clock);
  expect(resultText(await $.tool.run({ tool: TOOL, task: "auth refactor", rounds: 2 }))).toMatch(/^Not run yet\./);
  await $.prompt.submit({ text: "run this in mission control: fix the flaky retry test", origin: { kind: "composer" } });
  await clock.settle();
  await $.prompt.submit({ text: "yes, go ahead", origin: { kind: "composer" } });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mcfix-1" }))).not.toMatch(/Added 2 repair rounds/);
  expect(fixPosts(seen).length).toBe(0);
});

test("workflow_fix lists evidence-only moves but can propose and confirm Skip judge", async ($, on) => {
  reset();
  daemon.fixes = [
    { ...RESTART, id: "run-again", label: "Run again", input: "evidence-packet", reason: "Needs an evidence packet." },
    { id: "skip-judge", requestId: "skip-id", label: "Skip judge and continue", role: "primary", explanation: "", confirmation: null, runnable: true },
  ];
  daemon.fixReply.body = { ok: true, fixId: "skip-judge", runId: "run-1", idempotent: false, status: "running", phase: "review" };
  const { clock, seen } = world(on);
  await start($, clock);
  expect(resultText(await $.tool.run({ tool: TOOL, task: "Auth refactor" }))).toContain("Needs an evidence packet.");
  expect(resultText(await $.tool.run({ tool: TOOL, task: "Auth refactor", fix: "run-again" }))).toContain("dashboard");
  const offer = resultText(await $.tool.run({ tool: TOOL, task: "Auth refactor", fix: "skip-judge" }));
  expect(offer).toContain("Skip judge and continue");
  expect(fixPosts(seen)).toEqual([]);
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  await clock.settle();
  await $.tool.run({ tool: TOOL, confirm: "mcfix-1" });
  expect(fixPosts(seen)[0].body).toMatchObject({ fixId: "skip-judge", requestId: "skip-id" });
});
