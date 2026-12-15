// `mctl kill` and `mctl complete`: end sessions from the terminal as the dashboard does. Commands run
// through the CLI's injectable IO and fetch seam against a fake daemon built from the real handlers of
// `GET /dispatch/sessions`, `GET /dispatch/sessions/:id/end-plan` and `POST /dispatch/sessions/:id/end`.
// The `/api` routes those handlers call (kill, complete, retro, end episode) are recorded stubs, so a
// test sees exactly which dashboard action a command reached, and in what order, with what body.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Hono } from "hono";
import { runCli } from "../src/cli/index.ts";
import type { CliIo, Picker } from "../src/cli/commands/index.ts";
import { initialPickerState, renderPicker } from "../src/cli/present/picker.ts";
import { pickItems } from "../src/cli/resolve/target.ts";
import { confirm, parseYesNo } from "../src/cli/present/prompt.ts";
import { CompleteModal } from "../src/web/components/CompleteModal.tsx";
import { KillModal } from "../src/web/components/KillModal.tsx";
import { retroBackstopOffer } from "../src/web/lib/retro-offer.ts";
import {
  SessionEndPlanSchema,
  SessionEndResultSchema,
  describeSessionEnd,
  shellArg,
  type SessionEndPlan,
} from "../src/shared/home-dispatch-end.ts";
import { completeSatisfyWhy } from "../src/shared/session-end-copy.ts";
import { sessionEndEligibility } from "../src/shared/session-end-actions.ts";
import { DEFAULT_COMPLETION_OUTCOME, completeAndCloseHandler } from "../src/server/complete-and-close.ts";
import { buildEndPlan, endHandler, endPlanHandler } from "../src/server/home-dispatch/session-end.ts";
import { sessionListHandler, sessionRow } from "../src/server/home-dispatch/session-list.ts";
import type { Session, Task, TaskDependency } from "../src/shared/types.ts";
import { mkMuxHandle, mkTask } from "./helpers/session-fixture.ts";
import { withOverlayHost } from "./helpers/overlay-host.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const MINUTE = 60_000;
const PREVIEW = false;

function edgeTo(taskId: string): TaskDependency {
  return {
    type: "task", taskId, title: "Prerequisite", sessionId: null, episodeId: null, agentSessionId: null,
    branch: null, prUrl: null, selectedAt: 1000, satisfiedAt: null,
  };
}

function session(over: Record<string, unknown>): Session {
  return {
    id: "proc:ttys001:100:1", agent: "claude", runtime: "terminal", name: "adhoc-session", state: "idle",
    repoRoot: null, gitRoot: null, gitBranch: null, task: null, meta: null, cost: null, startedAt: null, terminals: [],
    firstSeen: NOW - 60 * MINUTE, lastSeen: NOW - 30 * MINUTE, lastActivity: null, ...over,
  } as unknown as Session;
}

function taskSession(id: string, callSign: string, title: string, kind = "ship", over: Record<string, unknown> = {}): Session {
  return session({
    id, name: "session-" + id, task: { id: "task-" + id, title, kind, status: "running", callSign, boundToSession: true }, ...over,
  });
}

/** A resident's run: it has no call sign, so the row is named by the session's own name, and it can take a turn. */
function residentSession(name: string, title: string): Session {
  return session({
    id: "res-" + name, name, runtime: "sdk", task: { id: "task-res-" + name, title, kind: "resident", status: "running", boundToSession: true },
    retro: { reasons: [] },
  });
}

/** What the fake daemon holds, and what the dashboard routes it was asked to run. */
interface World {
  sessions: Session[];
  tasks: Task[];
  /** Every request: `METHOD path` with its JSON body. */
  requests: Array<{ method: string; path: string; body: unknown }>;
  /** The `/api` routes the handlers reached, in order: `kill`, `complete`, `retro`, `end-episode`. */
  actions: string[];
  /** What the complete route answers; a scout refuses until it is confirmed. */
  scoutProblems?: string[];
  /** The kill route answers 500 with this error. */
  killError?: string;
  /** The complete route reports that it already requested the session's closure. */
  closureRequested?: boolean;
}

function build(world: World): Hono {
  const registry = {
    getSession: (id: string) => world.sessions.find((s) => s.id === id),
    getTask: (id: string) => world.tasks.find((task) => task.id === id),
    sessionList: () => world.sessions,
    sessionsNeedingYou: () => new Set(),
    listTasks: () => world.tasks,
    listResidentRuns: () => [],
    getResidentProfile: () => undefined,
  };
  const deps = { registry } as never;
  const app = new Hono();
  app.get("/dispatch/sessions", sessionListHandler(deps));
  app.get("/dispatch/sessions/:id/end-plan", endPlanHandler(deps, app));
  app.post("/dispatch/sessions/:id/end", endHandler(deps, app));
  app.post("/api/sessions/:id/complete-and-close", completeAndCloseHandler(app, (id) => world.sessions.find((s) => s.id === id)));
  app.post("/api/sessions/:id/kill", (c) => {
    world.actions.push("kill");
    if (world.killError) return c.json({ ok: false, error: world.killError }, 500);
    return c.json({ ok: true });
  });
  app.post("/api/sessions/:id/retro", (c) => {
    world.actions.push("retro");
    return c.json({ kind: "delivered", sessionId: c.req.param("id") });
  });
  app.post("/api/managed-episodes/:id/end", (c) => {
    world.actions.push("end-episode");
    return c.json({ ok: true });
  });
  app.post("/api/tasks/:id/complete", async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    world.actions.push("complete:" + JSON.stringify(body));
    if (world.scoutProblems && body.confirmIncompleteScout !== true) {
      return c.json({ error: "no verified report", problems: world.scoutProblems, confirmIncompleteScout: true }, 409);
    }
    return c.json({ id: c.req.param("id"), sessionClosureRequested: world.closureRequested === true });
  });
  return app;
}

function harness(world: World, over: Partial<CliIo> = {}) {
  const app = build(world);
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t), stderr: (t) => err.push(t), env: {}, cwd: "/work", stdinIsTty: false, now: () => NOW,
    fetch: async (url, init) => {
      const parsed = new URL(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      world.requests.push({ method: init?.method ?? "GET", path: parsed.pathname + parsed.search, body });
      return app.request(parsed.pathname + parsed.search, { method: init?.method, headers: init?.headers, body: init?.body });
    },
    ...over,
  };
  return { io, out, err };
}

/** A terminal that answers each question from a script, and records what it was asked. */
function terminal(answers: Array<string | null>) {
  const asked: string[] = [];
  const picks: Array<{ prompt: string; labels: string[] }> = [];
  const chosen: Array<number | null> = [];
  const pick: Picker = async (prompt, items) => {
    picks.push({ prompt, labels: items.map((i) => i.label) });
    return chosen.length > 0 ? chosen.shift()! : 0;
  };
  return {
    asked, picks, chosen,
    io: {
      stdinIsTty: true, stdoutIsTty: true, pick,
      ask: async (question: string) => {
        asked.push(question);
        return answers.length > 0 ? answers.shift()! : null;
      },
    } satisfies Partial<CliIo>,
  };
}

function newWorld(over: Partial<World> = {}): World {
  const tasks = [
    mkTask({ id: "task-a", title: "Phase 1: foundations" }),
    mkTask({ id: "d1", title: "Phase 2: the runtime", dependencies: [edgeTo("task-a")] }),
    mkTask({ id: "d2", title: "Phase 3: the dashboard", dependencies: [edgeTo("task-a")] }),
  ];
  return {
    sessions: [
      taskSession("a", "Nova", "Phase 1: foundations"),
      session({ id: "adhoc", name: "scratch" }),
    ],
    tasks, requests: [], actions: [], ...over,
  };
}

const posts = (w: World) => w.requests.filter((r) => r.method === "POST");

// ---- 1. kill: the failed-task warning, each blocked dependent, the suggestion, and the call only after y ----

test("kill on a task-backed session warns, names what it blocks, suggests complete, and acts only after y", async () => {
  const world = newWorld();
  const t = terminal(["y"]);
  const h = harness(world, t.io);
  assert.equal(await runCli(["kill", "nova"], h.io), 0);
  const shown = h.err.join("");
  assert.match(shown, /Kill session Nova/);
  assert.match(shown, /Phase 1: foundations will settle as failed, which blocks any task waiting on it\./);
  assert.match(shown, /Blocks 2 tasks waiting on it:\n {2}Phase 2: the runtime\n {2}Phase 3: the dashboard/);
  assert.match(shown, /run `mctl complete Nova` instead/);
  assert.match(shown, /Task-owned worktrees|Other task-owned worktrees/);
  assert.deepEqual(t.asked, ["Kill Nova? [y/N] "]);
  assert.deepEqual(world.actions, ["kill"]);
  assert.match(h.out.join(""), /^Killed Nova\. Phase 1: foundations will settle as failed\.\n$/);
  assert.ok(world.requests.findIndex((r) => r.path.includes("/end-plan")) < world.requests.findIndex((r) => r.method === "POST"), "the warning is read before the action is requested");
});

test("kill on a session with no task states no failed task and suggests nothing", async () => {
  const world = newWorld();
  const t = terminal(["yes"]);
  const h = harness(world, t.io);
  assert.equal(await runCli(["kill", "scratch"], h.io), 0);
  assert.doesNotMatch(h.err.join(""), /settle as failed|mctl complete/);
  assert.deepEqual(world.actions, ["kill"]);
});

// ---- 2. declining, or Enter at the default, changes nothing ----

test("declining, Enter at the default, or any other answer exits 1 with no action request", async () => {
  for (const answer of ["n", "", "no", "maybe"]) {
    const world = newWorld();
    const h = harness(world, terminal([answer]).io);
    assert.equal(await runCli(["kill", "nova"], h.io), 1, JSON.stringify(answer));
    assert.deepEqual(posts(world), [], "no action request for " + JSON.stringify(answer));
    assert.deepEqual(world.actions, []);
    assert.match(h.err.join(""), /not killed\. Nothing changed/);
    assert.deepEqual(h.out, []);
  }
  const world = newWorld();
  const h = harness(world, terminal(["n"]).io);
  assert.equal(await runCli(["complete", "nova"], h.io), 1);
  assert.deepEqual(posts(world), []);
});

test("cancelling the prompt exits 130 with no action request", async () => {
  const world = newWorld();
  const h = harness(world, terminal([null]).io);
  assert.equal(await runCli(["kill", "nova"], h.io), 130);
  assert.deepEqual(posts(world), []);
});

test("only an explicit yes is a yes, and the default is no", async () => {
  assert.equal(parseYesNo("y"), "yes");
  assert.equal(parseYesNo(" YES "), "yes");
  for (const text of ["", "n", "N", "yep", "sure"]) assert.equal(parseYesNo(text), "no", JSON.stringify(text));
  assert.equal(await confirm({}, "Kill?"), "cancelled");
  const asked: string[] = [];
  assert.equal(await confirm({ ask: async (q) => (asked.push(q), "") }, "Kill nova?"), "no");
  assert.deepEqual(asked, ["Kill nova? [y/N] "]);
});

// ---- 3. no terminal: --yes is required, and exit 2 names it ----

for (const [command, ...flags] of [["kill"], ["complete"], ["kill", "--json"]] as const) {
  test(`${[command, ...flags].join(" ")} without a terminal or --yes names the target once and exits 2 without acting`, async () => {
    const world = newWorld();
    const h = harness(world);
    assert.equal(await runCli([command, "nova", ...flags], h.io), 2);
    assert.equal(h.err.join("").split("\n")[0], `mctl ${command}: will not ${command} Nova without confirmation, and there is no terminal to ask on. Pass --yes to go ahead`);
    assert.deepEqual(posts(world), []);
    assert.deepEqual(h.out, []);
  });
}

test("a terminal on stdin alone still requires --yes when stdout is piped", async () => {
  const world = newWorld();
  const h = harness(world, { stdinIsTty: true });
  assert.equal(await runCli(["kill", "nova"], h.io), 2);
  assert.deepEqual(posts(world), []);
});

test("with --yes or -y the action runs anywhere, with no prompt", async () => {
  for (const flag of ["--yes", "-y"]) {
    const world = newWorld();
    const h = harness(world);
    assert.equal(await runCli(["kill", "nova", flag], h.io), 0, flag);
    assert.deepEqual(world.actions, ["kill"]);
    assert.deepEqual(h.err, [], "nothing is printed on stderr for a clean run");
  }
  const world = newWorld();
  const t = terminal([]);
  const h = harness(world, t.io);
  assert.equal(await runCli(["complete", "nova", "-y"], h.io), 0);
  assert.deepEqual(t.asked, [], "--yes skips the prompt on a terminal too");
});

// ---- 4. an ineligible target exits 1 with the dashboard's reason ----

test("complete on a session the dashboard would not offer Complete for exits 1 with the reason", async () => {
  const world = newWorld();
  const h = harness(world);
  assert.equal(await runCli(["complete", "scratch", "--yes"], h.io), 1);
  assert.match(h.err.join(""), /^mctl complete: scratch has no Mission Control task, so there is nothing to mark done\. Use `mctl kill` to close it\n$/);
  assert.deepEqual(posts(world), []);

  const ended = newWorld({ sessions: [taskSession("z", "Zed", "Old work", "ship", { state: "exited" })] });
  const e = harness(ended);
  assert.equal(await runCli(["kill", "zed", "--yes"], e.io), 1);
  assert.match(e.err.join(""), /mctl kill: Zed has already ended/);
  assert.deepEqual(posts(ended), []);
});

test("kill on a managed session refuses with the reason and points at complete", async () => {
  const managed = taskSession("m", "Moss", "Managed work", "ship", {
    managedEpisode: { id: "ep1", sessionId: "m", taskId: "task-m", name: "Moss", state: "active", checkouts: [], disposition: null, deliveryOutcome: null, observedPrState: null },
  });
  const world = newWorld({ sessions: [managed] });
  const h = harness(world);
  assert.equal(await runCli(["kill", "moss", "--yes"], h.io), 1);
  assert.match(h.err.join(""), /Moss is a managed session, which Kill does not end\. Use `mctl complete`/);
  assert.deepEqual(posts(world), []);
  // The same session is offered Complete, and ends through its episode.
  const c = harness(world);
  assert.equal(await runCli(["complete", "moss", "--yes"], c.io), 0);
  assert.deepEqual(world.actions, ["end-episode"]);
  assert.match(c.out.join(""), /Ended managed session Moss/);
});

test("a name two sessions share is ambiguous, an unknown name is a usage error, and neither acts", async () => {
  const world = newWorld({ sessions: [taskSession("a", "Nova", "One"), taskSession("b", "nova", "Two")] });
  const h = harness(world);
  assert.equal(await runCli(["kill", "NOVA", "--yes"], h.io), 2);
  assert.match(h.err.join(""), /names 2 sessions/);
  assert.equal(await runCli(["kill", "wibble", "--yes"], h.io), 2);
  assert.deepEqual(posts(world), []);
});

for (const command of ["kill", "complete"] as const) {
  test(`${command} reports a sessionless ended task by call sign, title or id without calling an action`, async () => {
    const world = newWorld({ sessions: [], tasks: [
      mkTask({ id: "a-older", callSign: "kestrel", title: "First attempt", status: "done", completedAt: NOW - 2 * MINUTE, updatedAt: NOW }),
      mkTask({ id: "z-newer", callSign: "Kestrel", title: "Retry the build", status: "failed", completedAt: NOW - MINUTE }),
      mkTask({ id: "task-cancelled", title: "Cancelled attempt", status: "cancelled", completedAt: NOW - MINUTE }),
    ] });

    for (const [target, name, status] of [
      ["KESTREL", "Kestrel", "failed"],
      ["retry THE build", "Kestrel", "failed"],
      ["First attempt", "kestrel", "done"],
      ["a-older", "kestrel", "done"],
      ["task-cancelled", "Cancelled attempt", "cancelled"],
    ] as const) {
      const h = harness(world);
      assert.equal(await runCli([command, target, "-y"], h.io), 1, target);
      assert.equal(h.err.join(""), `mctl ${command}: ${name} has already ended. Its task is ${status}.\n`);
      assert.deepEqual(h.out, []);
    }
    assert.ok(world.requests.some((request) => request.path === "/dispatch/sessions?all=1&tasks=1"));
    assert.ok(world.requests.every((request) => request.method === "GET" && request.path.startsWith("/dispatch/sessions?")));
    assert.deepEqual(world.actions, []);
  });

  test(`${command} uses the latest update when matching ended tasks have no completion timestamp`, async () => {
    const world = newWorld({ sessions: [], tasks: [
      mkTask({ id: "a-older", callSign: "Wren", title: "First attempt", status: "done", completedAt: null, updatedAt: NOW - 2 * MINUTE }),
      mkTask({ id: "z-newer", callSign: "Wren", title: "Second attempt", status: "failed", completedAt: null, updatedAt: NOW - MINUTE }),
    ] });
    const h = harness(world);
    assert.equal(await runCli([command, "Wren", "-y"], h.io), 1);
    assert.equal(h.err.join(""), `mctl ${command}: Wren has already ended. Its task is failed.\n`);
    assert.deepEqual(posts(world), []);
  });

  test(`${command} prefers a live session to an ended task and suggests a live name for a typo`, async () => {
    const world = newWorld();
    world.tasks.push(mkTask({ id: "old-nova", callSign: "Nova", title: "Earlier work", status: "done", completedAt: NOW - MINUTE }));
    const typo = harness(world);
    assert.equal(await runCli([command, "Nvoa", "-y"], typo.io), 2);
    assert.match(typo.err.join(""), /no session is named Nvoa\. Did you mean Nova\?/);
    assert.deepEqual(posts(world), []);

    world.requests.length = 0;
    const live = harness(world);
    assert.equal(await runCli([command, "Nova", "-y"], live.io), 0);
    assert.deepEqual(posts(world).map((request) => request.path), ["/dispatch/sessions/a/end"]);
    assert.ok(world.requests.every((request) => !request.path.includes("tasks=1")));
  });
}

// ---- 5. every Complete choice is a flag, and the default is the dialog's ----

test("complete with no flag sends the dialog's defaults: outcome completed, nothing unblocked, no scout override", async () => {
  const world = newWorld();
  const h = harness(world);
  assert.equal(await runCli(["complete", "nova", "--yes"], h.io), 0);
  assert.deepEqual(world.actions, ['complete:{"outcome":"completed"}', "kill"]);
  assert.deepEqual(posts(world)[0]!.body, { action: "complete" });
  assert.match(h.out.join(""), /^Completed Phase 1: foundations and closed Nova\.\n$/);
});

test("each choice the Complete dialog offers has a flag that reaches the daemon", async () => {
  const world = newWorld();
  const h = harness(world);
  assert.equal(await runCli(["complete", "nova", "--yes", "--outcome", "shipped in PR #193", "--unblock-dependents"], h.io), 0);
  assert.deepEqual(world.actions[0], 'complete:{"outcome":"shipped in PR #193","satisfyDependents":true}');
  assert.match(h.out.join(""), /2 dependent tasks unblocked\./);

  const retro = newWorld();
  const r = harness(retro, {});
  retro.sessions = [residentSession("Rex", "Resident work")];
  assert.equal(await runCli(["complete", "rex", "--yes", "--retro"], r.io), 0);
  assert.deepEqual(retro.actions, ["retro"], "the retro runs instead of completing, as the dialog's button does");
  assert.match(r.out.join(""), /Retro sent/);
});

test("--retro takes none of the completion choices", async () => {
  const world = newWorld();
  const h = harness(world);
  assert.equal(await runCli(["complete", "nova", "--yes", "--retro", "--unblock-dependents"], h.io), 2);
  assert.deepEqual(posts(world), []);
});

test("a scout with no verifiable report refuses until --close-without-report, as the dialog's second confirm does", async () => {
  const problems = ["scout-report.md was not submitted"];
  // Without a terminal: exit 1, the warning, and the flag that supplies the confirmation.
  const world = newWorld({ sessions: [taskSession("s", "Sky", "Find the leak", "scout")], scoutProblems: problems });
  const h = harness(world);
  assert.equal(await runCli(["complete", "sky", "--yes"], h.io), 1);
  assert.match(h.err.join(""), /No submitted scout report is ready to archive\.\nscout-report\.md was not submitted\nClose only if you do not need a verified report/);
  assert.match(h.err.join(""), /Pass --close-without-report/);
  assert.deepEqual(world.actions.filter((a) => a === "kill"), []);

  // With the flag: it closes.
  const flagged = newWorld({ sessions: [taskSession("s", "Sky", "Find the leak", "scout")], scoutProblems: problems });
  const f = harness(flagged);
  assert.equal(await runCli(["complete", "sky", "--yes", "--close-without-report"], f.io), 0);
  assert.match(flagged.actions[0]!, /"confirmIncompleteScout":true/);

  // On a terminal --yes does not answer the second question: a person does, and a no changes nothing.
  const asked = newWorld({ sessions: [taskSession("s", "Sky", "Find the leak", "scout")], scoutProblems: problems });
  const t = terminal(["y", "n"]);
  const a = harness(asked, t.io);
  assert.equal(await runCli(["complete", "sky"], a.io), 1);
  assert.deepEqual(t.asked, ["Complete & close Sky? [y/N] ", "Close Sky without a report? [y/N] "]);
  assert.deepEqual(asked.actions.filter((x) => x === "kill"), []);

  const yes = newWorld({ sessions: [taskSession("s", "Sky", "Find the leak", "scout")], scoutProblems: problems });
  const y = harness(yes, terminal(["y", "y"]).io);
  assert.equal(await runCli(["complete", "sky"], y.io), 0);
  assert.match(yes.actions.at(-2)!, /"confirmIncompleteScout":true/);
  assert.equal(yes.actions.at(-1), "kill");
});

// ---- 6. the warnings are the dialogs' own ----

function textOf(html: string): string {
  return html
    .replace(/<!--.*?-->/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

test("the kill warning is the Kill dialog's text for the same session", () => {
  const live = taskSession("a", "Nova", "Phase 1: foundations");
  const world = newWorld({ sessions: [live] });
  const plan = buildEndPlan({ registry: { listTasks: () => world.tasks, listResidentRuns: () => [], getResidentProfile: () => undefined } } as never, live, "kill", PREVIEW);
  const lines = describeSessionEnd(SessionEndPlanSchema.parse(plan));
  const dialog = textOf(renderToStaticMarkup(withOverlayHost(createElement(KillModal, { session: live, onClose: () => {} }))));
  // The dialog's two paragraphs, word for word.
  assert.ok(dialog.includes(lines[1]!), "the process and worktree paragraph: " + lines[1]);
  assert.ok(dialog.includes(lines[2]!), "the failed-task paragraph: " + lines[2]);
});

test("the complete warning is the Complete dialog's text for the same session", () => {
  const live = taskSession("a", "Nova", "Phase 1: foundations");
  const world = newWorld({ sessions: [live] });
  const plan = buildEndPlan({ registry: { listTasks: () => world.tasks, listResidentRuns: () => [], getResidentProfile: () => undefined } } as never, live, "complete", PREVIEW);
  const lines = describeSessionEnd(SessionEndPlanSchema.parse(plan));
  const html = renderToStaticMarkup(withOverlayHost(createElement(CompleteModal, { session: live, tasks: world.tasks, onClose: () => {} })));
  const dialog = textOf(html);
  assert.ok(dialog.includes(lines[1]!), "the task paragraph: " + lines[1]);
  assert.ok(dialog.includes("They stay blocked until a pull request from this work is merged."), "the dialog's own line is present");
  assert.ok(lines.some((l) => l.includes("They stay blocked until a pull request from this work is merged.")));
  for (const title of ["Phase 2: the runtime", "Phase 3: the dashboard"]) {
    assert.ok(dialog.includes(title) && lines.some((l) => l.includes(title)), title);
  }
});

test("a resident's retro text is the dialog's offer text, and a built-in resident has none", () => {
  const resident = residentSession("Rex", "Resident work");
  const world = newWorld({ sessions: [resident] });
  const registry = { listTasks: () => world.tasks, listResidentRuns: () => [], getResidentProfile: () => undefined };
  const plan = buildEndPlan({ registry } as never, resident, "complete", PREVIEW);
  assert.equal(plan.resident, true);
  const text = describeSessionEnd(plan).join("\n");
  const offer = retroBackstopOffer(resident)!;
  assert.equal(plan.retroOffered, offer !== null);
  const sentence = offer.tooltip.split(" Offered because")[0]!.split(" The task stays open")[0]!;
  assert.ok(text.includes(sentence), "the CLI says what the dialog's tooltip says");
  assert.match(text, /Add --retro to run the retro first instead of completing/);

  const builtin = buildEndPlan({ registry: { ...registry, listResidentRuns: () => [{ taskId: "task-res-Rex", profileId: "builtin:x" }], getResidentProfile: () => ({ builtin: true }) } } as never, resident, "complete", PREVIEW);
  assert.equal(builtin.retroOffered, false);
});

// ---- 7. the picker lists only sessions eligible for the command ----

test("the picker offers only the sessions the command may act on", async () => {
  const managed = taskSession("m", "Moss", "Managed", "ship", {
    managedEpisode: { id: "ep1", sessionId: "m", taskId: "task-m", name: "Moss", state: "active", checkouts: [], disposition: null, deliveryOutcome: null, observedPrState: null },
  });
  const sessions = [taskSession("a", "Nova", "Phase 1: foundations"), session({ id: "adhoc", name: "scratch" }), managed, taskSession("z", "Zed", "Old", "ship", { state: "exited" })];

  const completing = newWorld({ sessions });
  const c = terminal(["y"]);
  assert.equal(await runCli(["complete"], harness(completing, c.io).io), 0);
  assert.deepEqual(c.picks[0]!.labels.sort(), ["Moss", "Nova"], "no task-less and no ended session");
  assert.equal(c.picks[0]!.prompt, "Complete which session?");

  const killing = newWorld({ sessions });
  const k = terminal(["y"]);
  assert.equal(await runCli(["kill"], harness(killing, k.io).io), 0);
  assert.deepEqual(k.picks[0]!.labels.sort(), ["Nova", "scratch"], "no managed and no ended session");
  assert.deepEqual(killing.actions, ["kill"]);

  // Cancelling the picker is 130 and acts on nothing.
  const cancelled = newWorld({ sessions });
  const t = terminal([]);
  t.chosen.push(null);
  assert.equal(await runCli(["kill"], harness(cancelled, t.io).io), 130);
  assert.deepEqual(posts(cancelled), []);

  // With no terminal and no target: exit 2 naming the argument.
  const none = harness(newWorld({ sessions }));
  assert.equal(await runCli(["kill", "--yes"], none.io), 2);
  assert.match(none.err.join(""), /missing <session>/);
});

// ---- 8. a resident is ended with these commands ----

test("complete on a resident performs Complete & close, and says what it does to the retro", async () => {
  const resident = residentSession("Rex", "Resident work");
  const world = newWorld({ sessions: [resident] });
  const t = terminal(["y"]);
  const h = harness(world, t.io);
  assert.equal(await runCli(["complete", "rex"], h.io), 0);
  const shown = h.err.join("");
  assert.match(shown, /Complete task Rex/);
  assert.match(shown, /Retro \(optional\): Ask this resident to review its conversation/);
  assert.match(shown, /Completing now skips it\. Add --retro/);
  assert.deepEqual(world.actions, ['complete:{"outcome":"completed"}', "kill"], "Complete & close, in the dialog's order");
  assert.match(h.out.join(""), /Completed Resident work and closed Rex\./);

  const killed = newWorld({ sessions: [residentSession("Rex", "Resident work")] });
  assert.equal(await runCli(["kill", "rex", "--yes"], harness(killed).io), 0, "a resident is also killed with mctl kill");
  assert.deepEqual(killed.actions, ["kill"]);
});

// ---- output contract ----

test("--json prints the result object on stdout alone, and the warning stays on stderr", async () => {
  const world = newWorld();
  const t = terminal(["y"]);
  const h = harness(world, t.io);
  assert.equal(await runCli(["complete", "nova", "--json"], h.io), 0);
  const result = SessionEndResultSchema.parse(JSON.parse(h.out.join("")));
  assert.equal(result.ok, true);
  assert.equal(result.outcome, "completed");
  assert.equal(result.task?.title, "Phase 1: foundations");
  assert.equal(h.out.length, 1);
  assert.match(h.err.join(""), /Complete task Nova/);
});

test("a daemon that is down, refuses, or answers an action refusal exits 1 with its words", async () => {
  const down = harness(newWorld(), { fetch: async () => { throw new Error("connect refused"); } });
  assert.equal(await runCli(["kill", "nova", "--yes"], down.io), 1);
  assert.match(down.err.join(""), /did not answer/);

  const off = harness(newWorld(), { fetch: async () => new Response(JSON.stringify({ error: "This feature is disabled.", feature: "headless-mode" }), { status: 404 }) });
  assert.equal(await runCli(["complete", "nova", "--yes"], off.io), 1);
  assert.match(off.err.join(""), /headless mode is off/);
});

test("help lists both commands and the usage lines name every flag", async () => {
  const h = harness(newWorld());
  assert.equal(await runCli(["--help"], h.io), 0);
  assert.match(h.out.join(""), /^ {2}complete {2}/m);
  assert.match(h.out.join(""), /^ {2}kill {2}/m);
  const c = harness(newWorld());
  assert.equal(await runCli(["complete", "--help"], c.io), 0);
  for (const flag of ["--yes", "--outcome", "--unblock-dependents", "--close-without-report", "--retro", "--json"]) assert.ok(c.out.join("").includes(flag), flag);
  assert.equal(await runCli(["kill", "nova", "--outcome", "x"], harness(newWorld()).io), 2, "kill has no completion choices");
});

test("eligibility is the dashboard's: the same rule with the preview on and off", () => {
  const bound = taskSession("a", "Nova", "Work");
  const unbound = session({ id: "u", name: "u", task: { id: "t", title: "T", kind: "ship", status: "running" } });
  assert.deepEqual([sessionEndEligibility(bound, false).canComplete, sessionEndEligibility(bound, true).canComplete], [true, true]);
  assert.deepEqual([sessionEndEligibility(unbound, false).canComplete, sessionEndEligibility(unbound, true).canComplete], [true, false]);
  assert.equal(sessionEndEligibility(session({ id: "x", name: "x" }), false).canComplete, false);
});

test("the plan route refuses an unknown action and an unknown session", async () => {
  const world = newWorld();
  const h = harness(world);
  const bad = await h.io.fetch!("http://127.0.0.1:1/dispatch/sessions/a/end-plan?action=nuke", { method: "GET" });
  assert.equal(bad.status, 400);
  const missing = await h.io.fetch!("http://127.0.0.1:1/dispatch/sessions/nope/end-plan?action=kill", { method: "GET" });
  assert.equal(missing.status, 404);
  const plan: SessionEndPlan = SessionEndPlanSchema.parse(await (await h.io.fetch!("http://127.0.0.1:1/dispatch/sessions/a/end-plan?action=kill", { method: "GET" })).json());
  assert.equal(plan.dependents.length, 2);
});

// ---- daemon-side failures and the dialog's ordering ----

test("a kill the daemon cannot make exits 1 with the daemon's error and prints nothing on stdout", async () => {
  const world = newWorld({ killError: "the agent would not stop" });
  const h = harness(world);
  assert.equal(await runCli(["kill", "nova", "--yes"], h.io), 1);
  assert.match(h.err.join(""), /^mctl kill: the agent would not stop\n$/);
  assert.deepEqual(h.out, []);
});

test("an action the daemon refuses as not eligible exits 1 with its reason", async () => {
  // The session changed between the read and the action: the list still offers it, the action route says no.
  const world = newWorld();
  const h = harness(world);
  const real = h.io.fetch!;
  let first = true;
  h.io.fetch = async (url, init) => {
    if (first && url.includes("/dispatch/sessions?all=1")) {
      first = false;
      return real(url, init);
    }
    if (init?.method === "POST") {
      world.requests.push({ method: "POST", path: new URL(url).pathname, body: undefined });
      return new Response(JSON.stringify({ ok: false, action: "kill", sessionId: "a", name: "Nova", error: "Nova has already ended" }), { status: 409 });
    }
    return real(url, init);
  };
  assert.equal(await runCli(["kill", "nova", "--yes"], h.io), 1);
  assert.match(h.err.join(""), /^mctl kill: Nova has already ended\n$/);
  assert.deepEqual(h.out, []);
});

test("complete records the task before it stops the session, and a failed stop is reported after the task is done", async () => {
  const world = newWorld({ killError: "stop refused" });
  const h = harness(world);
  assert.equal(await runCli(["complete", "nova", "--yes"], h.io), 1);
  assert.equal(world.actions[0], 'complete:{"outcome":"completed"}', "the task is recorded first");
  assert.equal(world.actions[1], "kill");
  assert.match(h.err.join(""), /task marked done, but the session could not be closed: stop refused/);
  assert.deepEqual(h.out, []);
});

test("when completion already requested the session's closure, no second kill is made", async () => {
  const world = newWorld({ closureRequested: true });
  const h = harness(world);
  assert.equal(await runCli(["complete", "nova", "--yes"], h.io), 0);
  assert.deepEqual(world.actions, ['complete:{"outcome":"completed"}']);
  assert.match(h.out.join(""), /Completed Phase 1: foundations and closed Nova\./);
});

// ---- the plan's terminal-home and worktree facts ----

function planFor(world: World, live: Session, action: "kill" | "complete") {
  const registry = { listTasks: () => world.tasks, listResidentRuns: () => [], getResidentProfile: () => undefined };
  return SessionEndPlanSchema.parse(buildEndPlan({ registry } as never, live, action, PREVIEW));
}

test("kill says its terminal home closes only for a verified sole-pane multiplexer session", () => {
  const world = newWorld();
  const plain = planFor(world, taskSession("a", "Nova", "Phase 1: foundations"), "kill");
  assert.equal(plain.killsTerminalHome, false);
  assert.doesNotMatch(describeSessionEnd(plain).join("\n"), /closes its terminal session/);

  const mux = taskSession("a", "Nova", "Phase 1: foundations", "ship", { terminals: [mkMuxHandle()] });
  const plan = planFor(world, mux, "kill");
  assert.equal(plan.killsTerminalHome, true);
  const text = describeSessionEnd(plan).join("\n");
  assert.match(text, /and closes its terminal session only if this is its sole pane and that can be verified\. Other panes and windows are preserved/);
  // The dialog says the same for the same session.
  const dialog = textOf(renderToStaticMarkup(withOverlayHost(createElement(KillModal, { session: mux, onClose: () => {} }))));
  assert.ok(dialog.includes("closes its terminal session only if this is its sole pane"));
});

test("complete states the worktree retention only when the task owns worktrees", () => {
  const live = taskSession("a", "Nova", "Phase 1: foundations");
  const bare = newWorld();
  assert.doesNotMatch(describeSessionEnd(planFor(bare, live, "complete")).join("\n"), /follow retention/);

  const held = newWorld();
  held.tasks[0] = mkTask({ id: "task-a", title: "Phase 1: foundations", worktreePath: "/work/wt/task-a" });
  const plan = planFor(held, live, "complete");
  assert.equal(plan.hasWorktrees, true);
  assert.match(describeSessionEnd(plan).join("\n"), /Other task-owned worktrees follow retention\. The retention window starts when the last tracked session using the worktrees leaves\./);
  const html = renderToStaticMarkup(withOverlayHost(createElement(CompleteModal, { session: live, tasks: held.tasks, onClose: () => {} })));
  assert.ok(textOf(html).includes("Other task-owned worktrees follow retention."));
});

test("--retro on a session that is not offered a retro is refused and nothing runs", async () => {
  const world = newWorld();
  const h = harness(world);
  assert.equal(await runCli(["complete", "nova", "--yes", "--retro"], h.io), 1);
  assert.match(h.err.join(""), /^mctl complete: Nova is not offered a retro\n$/);
  assert.deepEqual(world.actions, []);
  assert.deepEqual(h.out, []);
});

// ---- Inspector round 1 ----

function managedSession(over: Record<string, unknown> = {}): Session {
  return taskSession("m", "Moss", "Managed work", "ship", {
    managedEpisode: {
      id: "ep1", sessionId: "m", taskId: "task-m", name: "Moss", state: "active", checkouts: [],
      disposition: null, deliveryOutcome: null, observedPrState: null, ...over,
    },
  });
}

test("--retro shows the retro's effects and asks to run it, never to complete and close", async () => {
  const world = newWorld({ sessions: [residentSession("Rex", "Resident work")] });
  const t = terminal(["y"]);
  const h = harness(world, t.io);
  assert.equal(await runCli(["complete", "rex", "--retro"], h.io), 0);
  const shown = h.err.join("");
  assert.match(shown, /Run a retro for Rex/);
  assert.match(shown, /Ask this resident to review its conversation/);
  assert.match(shown, /The task stays open and this resident stays alive/);
  assert.doesNotMatch(shown, /Marks .* done|Complete & close|Completing now skips it/);
  assert.deepEqual(t.asked, ["Run a retro for Rex? [y/N] "]);
  assert.deepEqual(world.actions, ["retro"]);

  const declined = newWorld({ sessions: [residentSession("Rex", "Resident work")] });
  assert.equal(await runCli(["complete", "rex", "--retro"], harness(declined, terminal(["n"]).io).io), 1);
  assert.deepEqual(posts(declined), []);
});

test("a managed session refuses --outcome and --unblock-dependents instead of dropping them", async () => {
  // With --yes there is no plan to read, so the daemon refuses and nothing ends.
  const world = newWorld({ sessions: [managedSession()] });
  const h = harness(world);
  assert.equal(await runCli(["complete", "moss", "--yes", "--outcome", "shipped"], h.io), 1);
  assert.match(h.err.join(""), /managed session, which ends through its episode and takes none of --outcome/);
  assert.deepEqual(world.actions, []);
  assert.equal(await runCli(["complete", "moss", "--yes", "--unblock-dependents"], harness(world).io), 1);
  assert.deepEqual(world.actions, []);

  // On a terminal the command stops before the prompt.
  const t = terminal(["y"]);
  const i = harness(world, t.io);
  assert.equal(await runCli(["complete", "moss", "--outcome", "shipped"], i.io), 2);
  assert.deepEqual(t.asked, []);
  assert.deepEqual(world.actions, []);
});

test("a managed end carries the disposition the person confirmed, and asks again when it changes", async () => {
  const live = managedSession();
  const world = newWorld({ sessions: [live] });
  // Delivery lands while the terminal waits for the first answer.
  const answers = ["y", "y"];
  const asked: string[] = [];
  const h = harness(world, {
    stdinIsTty: true, stdoutIsTty: true,
    ask: async (q: string) => {
      asked.push(q);
      if (asked.length === 1) (live.managedEpisode as unknown as Record<string, unknown>).deliveryOutcome = "Pull request merged";
      return answers.shift() ?? null;
    },
  });
  assert.equal(await runCli(["complete", "moss"], h.io), 0);
  const shown = h.err.join("");
  assert.match(shown, /It will end as: Ended without shipping\./);
  assert.match(shown, /would now end as Completed, not Ended without shipping\. Review it again/);
  assert.match(shown, /It will end as: Completed\./);
  assert.equal(asked.length, 2, "the person is asked a second time about the new end");
  const sent = posts(world).filter((r) => r.path.endsWith("/end")).map((r) => r.body as { expectedDisposition?: string });
  assert.deepEqual(sent.map((b) => b.expectedDisposition), ["Ended without shipping", "Completed"]);
  assert.deepEqual(world.actions, ["end-episode"], "the episode ends once, after the second yes");

  // Declining the second question ends nothing.
  const other = managedSession();
  const w2 = newWorld({ sessions: [other] });
  const a2 = ["y", "n"];
  let n = 0;
  const h2 = harness(w2, {
    stdinIsTty: true, stdoutIsTty: true,
    ask: async () => {
      n += 1;
      if (n === 1) (other.managedEpisode as unknown as Record<string, unknown>).deliveryOutcome = "Pull request merged";
      return a2.shift() ?? null;
    },
  });
  assert.equal(await runCli(["complete", "moss"], h2.io), 1);
  assert.deepEqual(w2.actions, []);
});

test("--unblock-dependents shows the dialog's unblock warning, not the stays-blocked line", async () => {
  const world = newWorld();
  const h = harness(world, terminal(["y"]).io);
  assert.equal(await runCli(["complete", "nova", "--unblock-dependents"], h.io), 0);
  const shown = h.err.join("");
  assert.match(shown, /Unblocks the 2 tasks waiting on it:\n {2}Phase 2: the runtime\n {2}Phase 3: the dashboard/);
  assert.match(shown, /Mission Control has not seen a merge for this work, so those tasks may be cut from a branch without its commits\./);
  assert.doesNotMatch(shown, /They stay blocked/);
  // The text is the dialog's text for a ticked box.
  const live = taskSession("a", "Nova", "Phase 1: foundations");
  const plan = planFor(world, live, "complete");
  assert.ok(describeSessionEnd(plan, { satisfyDependents: true }).includes(completeSatisfyWhy(true, plan.prState)));
});

test("the suggested complete command is one shell argument even for a name with spaces", async () => {
  assert.equal(shellArg("Nova"), "Nova");
  assert.equal(shellArg("Release Review"), "'Release Review'");
  assert.equal(shellArg("it's"), "'it'\\''s'");
  const world = newWorld({ sessions: [taskSession("a", "Release Review", "Phase 1: foundations")] });
  const h = harness(world, terminal(["n"]).io);
  await runCli(["kill", "release review"], h.io);
  assert.match(h.err.join(""), /run `mctl complete 'Release Review'` instead/);
});

test("the dashboard and the CLI share one complete-and-close operation and one outcome default", async () => {
  const world = newWorld();
  const app = build(world);
  const reply = await app.request("/api/sessions/a/complete-and-close", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(reply.status, 200);
  assert.deepEqual(world.actions, ['complete:{"outcome":"' + DEFAULT_COMPLETION_OUTCOME + '"}', "kill"]);
  const none = await app.request("/api/sessions/adhoc/complete-and-close", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(none.status, 409);
  // The dialog no longer sequences the two calls itself.
  const source = readFileSync(new URL("../src/web/components/CompleteModal.tsx", import.meta.url), "utf8");
  assert.match(source, /api\.completeAndClose\(/);
  assert.doesNotMatch(source, /api\.completeTask\(|api\.kill\(/);
});

test("a managed session that will end without shipping is worded and confirmed as ending, not completing", async () => {
  const world = newWorld({ sessions: [managedSession()] });
  const t = terminal(["y"]);
  const h = harness(world, t.io);
  assert.equal(await runCli(["complete", "moss"], h.io), 0);
  const shown = h.err.join("");
  assert.match(shown, /End session Moss without shipping/);
  assert.doesNotMatch(shown, /Complete task Moss/);
  assert.deepEqual(t.asked, ["End Moss without shipping? [y/N] "]);
  // Delivered work reads as the dialog's Complete.
  const delivered = newWorld({ sessions: [managedSession({ deliveryOutcome: "Pull request merged" })] });
  const t2 = terminal(["y"]);
  assert.equal(await runCli(["complete", "moss"], harness(delivered, t2.io).io), 0);
  assert.deepEqual(t2.asked, ["Complete & close Moss? [y/N] "]);
});

test("rows that share a name lead with the session id, so a width cut cannot make two rows look the same", async () => {
  const a = taskSession("a", "Nova", "Phase 1: foundations", "ship", { gitBranch: "feat/one", repoRoot: "/work/app", gitRoot: "/work/app" });
  const b = taskSession("b", "Nova", "Phase 1: foundations", "ship", { gitBranch: "feat/two", repoRoot: "/work/app", gitRoot: "/work/app" });
  const c = taskSession("c", "Moss", "Other", "ship");
  const rows = [a, b, c].map((s) => sessionRow(s, { residentName: () => null, needsYou: new Set(), managedCompletion: PREVIEW }));
  const items = pickItems(rows, NOW);
  assert.match(items[0]!.detail!, /^id a, /);
  assert.match(items[1]!.detail!, /^id b, /);
  assert.doesNotMatch(items[2]!.detail!, /^id /, "a unique name needs no id");
  // Cut hard to a narrow terminal, the id still shows on both lines of the picker.
  const lines = renderPicker("Kill which session?", initialPickerState(items), 28);
  assert.ok(lines.some((l) => l.includes("id a")) && lines.some((l) => l.includes("id b")), lines.join("\n"));
});

test("a long shared name cannot push the session id out of a narrow picker line", () => {
  const long = "Nova-with-a-very-long-call-sign-that-fills-the-line";
  const rows = ["a", "b"].map((id) => sessionRow(taskSession(id, long, "Phase 1: foundations"), { residentName: () => null, needsYou: new Set(), managedCompletion: PREVIEW }));
  const lines = renderPicker("Kill which session?", initialPickerState(pickItems(rows, NOW)), 50);
  assert.ok(lines.every((l) => l.length <= 49), "every line fits");
  assert.ok(lines.some((l) => l.includes("id a")) && lines.some((l) => l.includes("id b")), lines.join("\n"));
});
