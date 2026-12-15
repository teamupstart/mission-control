// `mctl herdr`: the commands the Herdr app's panels run through their `exec`. The daemon is an
// in-memory fetch; nothing here reaches a network.
import assert from "node:assert/strict";
import test from "node:test";

import { runCli } from "../src/cli/index.ts";
import type { CliIo } from "../src/cli/commands/index.ts";
import { HerdrCliFailureSchema } from "../src/shared/herdr-tree.ts";

const TOKEN = "herdr-cli-token";
type Answer = { status: number; body?: unknown } | Error;

function cli(route: (url: string, init: RequestInit) => Answer) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Array<{ url: string; method: string; token: string | undefined; surface: string | undefined }> = [];
  const io: CliIo = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    env: { MISSION_API_TOKEN: TOKEN, MISSION_PORT: "7999" },
    cwd: "/",
    stdinIsTty: false,
    fetch: async (url, init = {}) => {
      const headers = init.headers as Record<string, string> | undefined;
      calls.push({ url, method: init.method ?? "GET", token: headers?.["x-harness-token"], surface: headers?.["x-harness-surface"] });
      const answer = route(url, init);
      if (answer instanceof Error) throw answer;
      return new Response(JSON.stringify(answer.body ?? null), { status: answer.status });
    },
  };
  return { io, out, err, calls };
}

const TREE = { seq: 4, needsYou: [], groups: [], residents: [], canStartResidents: true, dashboardUrl: "http://127.0.0.1:7999/" };
const failureOf = (out: string[]) => HerdrCliFailureSchema.parse(JSON.parse(out.join("")));

test("mctl herdr --help reports command availability without calling the daemon", async () => {
  const run = cli(() => new Error("unexpected daemon request"));
  assert.equal(await runCli(["herdr", "--help"], run.io), 0);
  assert.match(run.out.join(""), /^usage: mctl herdr tree /);
  assert.deepEqual(run.err, []);
  assert.deepEqual(run.calls, []);
});

test("mctl herdr tree prints the daemon's tree and passes --since through for the long wait", async () => {
  const run = cli(() => ({ status: 200, body: TREE }));
  assert.equal(await runCli(["herdr", "tree", "--since", "3"], run.io), 0);
  assert.deepEqual(JSON.parse(run.out.join("")), TREE);
  assert.deepEqual(run.calls[0], { url: "http://127.0.0.1:7999/dispatch/herdr/tree?since=3", method: "GET", token: TOKEN, surface: "cli" });

  const plain = cli(() => ({ status: 200, body: TREE }));
  assert.equal(await runCli(["herdr", "tree"], plain.io), 0);
  assert.equal(plain.calls[0]!.url, "http://127.0.0.1:7999/dispatch/herdr/tree");
});

test("mctl herdr tree refuses what it does not take, before calling", async () => {
  const run = cli(() => ({ status: 200, body: TREE }));
  assert.equal(await runCli(["herdr", "tree", "--since", "soon"], run.io), 2);
  assert.equal(await runCli(["herdr", "tree", "--bogus"], run.io), 2);
  assert.equal(run.calls.length, 0);
});

test("every failure is a reason on stdout for the mod and a sentence on stderr for a person, and exits 1", async () => {
  const cases: Array<[string, Answer, string, RegExp]> = [
    ["down", new Error("ECONNREFUSED"), "unreachable", /did not answer/],
    ["token", { status: 401, body: { error: "unauthorized" } }, "token", /refused the token/],
        ["headless off", { status: 404, body: { error: "off", feature: "headless-mode" } }, "preview-off", /headless-mode preview is off/],
    ["server error", { status: 500, body: { error: "boom" } }, "other", /boom/],
    ["no words", { status: 502 }, "other", /HTTP 502/],
    ["not a tree", { status: 200, body: { seq: "x" } }, "unreadable", /not one this mctl reads/],
  ];
  for (const [name, answer, reason, says] of cases) {
    const run = cli(() => answer);
    assert.equal(await runCli(["herdr", "tree"], run.io), 1, name);
    assert.equal(failureOf(run.out).reason, reason, name);
    assert.match(run.err.join(""), says, name);
  }
});

test("mctl herdr open posts the session and exits 1 with the daemon's reason when it cannot open", async () => {
  const opened = cli(() => ({ status: 200, body: { ok: true, opened: true, terminal: "terminal-1" } }));
  assert.equal(await runCli(["herdr", "open", "s/1"], opened.io), 0);
  assert.deepEqual(opened.calls[0], { url: "http://127.0.0.1:7999/dispatch/herdr/sessions/s%2F1/open", method: "POST", token: TOKEN, surface: "cli" });

  const refused = cli(() => ({ status: 409, body: { ok: false, error: "That session has ended." } }));
  assert.equal(await runCli(["herdr", "open", "s1"], refused.io), 1);
  assert.deepEqual(JSON.parse(refused.out.join("")), { ok: false, error: "That session has ended." });

  const none = cli(() => ({ status: 200 }));
  assert.equal(await runCli(["herdr", "open"], none.io), 2);
  assert.equal(none.calls.length, 0);
});

const KEY = "a".repeat(64);
const RECEIPT = { reviewId: "rv1", taskId: "t1", sent: "Keep", at: 1 };

test("mctl herdr answer posts the board's answer with its key and prints the receipt", async () => {
  const bodies: unknown[] = [];
  const run = cli((_url, init) => {
    bodies.push(JSON.parse(String(init.body)));
    return { status: 200, body: RECEIPT };
  });
  const args = ["herdr", "answer", "--key", KEY, "--task", "t1", "--review", "rv1", "--action", "approve_plan", "--revision", "h1"];
  assert.equal(await runCli(args, run.io), 0);
  assert.deepEqual(run.calls[0], { url: "http://127.0.0.1:7999/dispatch/herdr/answers", method: "POST", token: TOKEN, surface: "cli" });
  assert.deepEqual(bodies[0], { key: KEY, answer: { action: "approve_plan", taskId: "t1", reviewId: "rv1", revisionHash: "h1" } });
  assert.deepEqual(JSON.parse(run.out.join("")), RECEIPT);
});

test("mctl herdr answer prints a refusal in the daemon's words for the board to show", async () => {
  for (const status of [409, 403]) {
    const run = cli(() => ({ status, body: { error: "the plan changed; show the new revision before approving" } }));
    assert.equal(await runCli(["herdr", "answer", "--key", KEY, "--task", "t1", "--review", "rv1", "--action", "answer", "--option", "Keep"], run.io), 1);
    assert.deepEqual(JSON.parse(run.out.join("")), { ok: false, reason: "other", error: "the plan changed; show the new revision before approving" });
  }
});

test("mctl herdr answer refuses an action it does not offer, or a missing flag, before calling", async () => {
  const run = cli(() => ({ status: 200, body: RECEIPT }));
  assert.equal(await runCli(["herdr", "answer", "--key", KEY, "--task", "t1", "--review", "rv1", "--action", "chat_first"], run.io), 2);
  assert.equal(await runCli(["herdr", "answer", "--task", "t1", "--review", "rv1", "--action", "answer"], run.io), 2);
  assert.equal(await runCli(["herdr", "answer", "--key", KEY, "--bogus", "x"], run.io), 2);
  assert.equal(await runCli(["herdr", "answer", "--key"], run.io), 2);
  assert.equal(run.calls.length, 0);
});

test("mctl herdr request --json prints one JSON object and exits 0; it never waits to be closed", async () => {
  const run = cli(() => ({ status: 200, body: { title: "Rate limiter plan", text: "# Plan\n\nUse Redis.\n" } }));
  assert.equal(await runCli(["herdr", "request", "rv 1", "--json"], run.io), 0);
  assert.equal(run.calls[0]!.url, "http://127.0.0.1:7999/dispatch/herdr/requests/rv%201");
  assert.deepEqual(JSON.parse(run.out.join("")), { title: "Rate limiter plan", text: "# Plan\n\nUse Redis.\n" });
  assert.deepEqual(run.err, []);
});

test("mctl herdr request without --json prints the title and text once and exits 0", async () => {
  const run = cli(() => ({ status: 200, body: { title: "Rate limiter plan", text: "# Plan\n\nUse Redis.\n\n" } }));
  assert.equal(await runCli(["herdr", "request", "rv1"], run.io), 0);
  assert.equal(run.out.join(""), "Rate limiter plan\n\n# Plan\n\nUse Redis.\n");
});

test("mctl herdr request names a missing request and wants exactly one", async () => {
  const gone = cli(() => ({ status: 404, body: { error: "no such request rv1" } }));
  assert.equal(await runCli(["herdr", "request", "rv1", "--json"], gone.io), 1);
  assert.match(gone.err.join(""), /no such request rv1/);
  assert.equal(failureOf(gone.out).reason, "other");
  assert.equal(await runCli(["herdr", "request"], gone.io), 2);
  assert.equal(await runCli(["herdr", "request", "a", "b"], gone.io), 2);
});

test("mctl herdr with no or an unknown subcommand is a usage error", async () => {
  const run = cli(() => ({ status: 200 }));
  assert.equal(await runCli(["herdr"], run.io), 2);
  assert.equal(await runCli(["herdr", "slot"], run.io), 2);
  assert.match(run.err.join(""), /usage: mctl herdr tree/);
  assert.equal(run.calls.length, 0);
});

const PAGES = { questions: [{ id: "kind", header: "Kind", question: "What kind?", options: [{ value: "ship", label: "Ship" }] }] };

test("mctl herdr options posts the cwd and kind and prints the pages", async () => {
  const bodies: unknown[] = [];
  const run = cli((_url, init) => { bodies.push(JSON.parse(String(init.body))); return { status: 200, body: PAGES }; });
  assert.equal(await runCli(["herdr", "options", "--kind", "ship", "--cwd", "/work/repo"], run.io), 0);
  assert.deepEqual(run.calls[0], { url: "http://127.0.0.1:7999/dispatch/herdr/options", method: "POST", token: TOKEN, surface: "cli" });
  assert.deepEqual(bodies[0], { cwd: "/work/repo", kind: "ship" });
  assert.deepEqual(JSON.parse(run.out.join("")), PAGES);

  const bare = cli((_url, init) => { bodies.push(JSON.parse(String(init.body))); return { status: 200, body: PAGES }; });
  assert.equal(await runCli(["herdr", "options"], bare.io), 0);
  assert.deepEqual(bodies[1], { cwd: "/" }, "with no --cwd it is where mctl was run");
});

test("mctl herdr options refuses a kind it does not offer before calling", async () => {
  const run = cli(() => ({ status: 200, body: PAGES }));
  assert.equal(await runCli(["herdr", "options", "--kind", "nonsense"], run.io), 2);
  assert.equal(await runCli(["herdr", "options", "--agent", "claude"], run.io), 2);
  assert.equal(run.calls.length, 0);
});

const TASK = { kind: "ship", words: "clean up logging", when: "backlog", repo: "mission-control" };

test("mctl herdr file posts one task and prints its id", async () => {
  const bodies: unknown[] = [];
  const run = cli((_url, init) => { bodies.push(JSON.parse(String(init.body))); return { status: 200, body: { ok: true, taskId: "mc-1", started: false } }; });
  assert.equal(await runCli(["herdr", "file", "--json", JSON.stringify(TASK)], run.io), 0);
  assert.equal(run.calls[0]!.url, "http://127.0.0.1:7999/dispatch/herdr/tasks");
  assert.deepEqual(bodies[0], TASK);
  assert.deepEqual(JSON.parse(run.out.join("")), { ok: true, taskId: "mc-1", started: false });
});

test("mctl herdr file shows a refusal, and a start that failed, in the daemon's words", async () => {
  for (const [status, body] of [[400, { error: "the task needs a repo" }], [409, { error: "launch is on hold", taskId: "mc-1", started: false }]] as const) {
    const run = cli(() => ({ status, body }));
    assert.equal(await runCli(["herdr", "file", "--json", JSON.stringify(TASK)], run.io), 1);
    assert.deepEqual(JSON.parse(run.out.join("")), { ok: false, reason: "other", error: body.error });
  }
});

test("mctl herdr file refuses a body that is not one task, before calling", async () => {
  const run = cli(() => ({ status: 200 }));
  assert.equal(await runCli(["herdr", "file"], run.io), 2);
  assert.equal(await runCli(["herdr", "file", "--json", "{not json"], run.io), 2);
  assert.equal(await runCli(["herdr", "file", "--json", JSON.stringify({ ...TASK, words: "" })], run.io), 2);
  assert.equal(await runCli(["herdr", "file", "--json", JSON.stringify({ ...TASK, extra: 1 })], run.io), 2);
  assert.equal(run.calls.length, 0);
});
