// @ts-nocheck
// Not part of the repository's type check, as with `inbox.test.ts` beside it: the kit it imports
// (`claude-code/testing`) is the engine's own. The engine type-checks it under `claude plugin test`.
//
// The inbox pane beside the Herdr app's Mission Control panels. The panels list every session in
// the same window, so a session in one of the app's terminals draws no pane of its own while the
// daemon says the panels are installed. The hooks registered with `on` stand for the engine and the
// daemon, so nothing reaches a real daemon and no model is called. The decision itself is
// `boardReplacesInbox`, covered in `test/home-dispatch-sessions.test.ts`.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const INBOX_PANE = "mission-control-inbox";
const ON_BOARD = /Mission Control board in the Herdr app/;

const registration = (herdrAppBoard: boolean) => ({
  sessionId: "s1",
  repoRoot: null,
  created: true,
  offerLauncher: false,
  herdrAppBoard,
  counts: { running: 1, waiting: 0 },
  daemonVersion: "0.0.0",
  minModApi: 1,
  dashboardUrl: "http://127.0.0.1:7317",
});

const INBOX = {
  items: [{ taskId: "fix", title: "fix-auth-bug", kind: "ship", state: "running", origin: "dashboard", changedAt: 1, canMessage: true, agent: "claude", runtime: "sdk" }],
  needsYou: [],
  counts: { waiting: 0, blocked: 0, ready: 0, running: 1, queued: 0, shelved: 0, failed: 0 },
  slots: { used: 1, ceiling: 4 },
  dashboardOnly: 0,
};

/**
 * The engine and a daemon whose answer the test changes: `daemon.board` is what registration
 * says, and `daemon.restart()` fails the next inbox read, as a restarted daemon that forgot the
 * session does, so the mod registers again and reads the answer anew.
 */
function world(on: On, env: Record<string, string>) {
  const opened: unknown[] = [];
  const closed: unknown[] = [];
  const shown = new Set<string>();
  const daemon = { board: true, forgotten: false, restart() { this.forgotten = true; } };
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test", ...env });
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("session.id", () => ({ value: "s1" }));
  on("session.turns", () => ({ value: 0 }));
  on("ui.open", (_, e) => {
    opened.push(e);
    shown.add(e.id);
    return { value: { isPlaced: true } };
  });
  on("ui.close", (_, e) => {
    closed.push(e);
    shown.delete(e.id);
    return { value: undefined };
  });
  on("ui.panes", () => ({ value: [...shown].map((id) => ({ id, isShown: true })) }));
  on("http.fetch", (_, e) => {
    let body = null;
    if (e.url.includes("/dispatch/sessions")) body = registration(daemon.board);
    else if (e.url.includes("/dispatch/inbox")) {
      body = daemon.forgotten ? null : INBOX;
      daemon.forgotten = false;
    } else if (e.url.includes("/dispatch/residents")) body = { residents: [] };
    return { value: { status: body ? 200 : 404, ok: body !== null, headers: {}, text: JSON.stringify(body ?? { error: "no route" }) } };
  });
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  return { clock, opened, closed, shown, daemon };
}

const HERDR_APP = { HC_TERMINAL_ID: "t1" };

test("in a Herdr app terminal with the board there, the session draws no inbox pane and says where its sessions are", async ($, on) => {
  const { clock, opened } = world(on, HERDR_APP);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  const toggled = await $.command.run({ command: "mission-control-inbox", args: "" });
  const focused = await $.command.run({ command: "mission-control-focus", args: "" });
  await clock.settle();
  expect(opened.length).toBe(0);
  expect(toggled.text).toMatch(ON_BOARD);
  expect(focused.text).toMatch(ON_BOARD);
});

test("outside the Herdr app the same answer leaves the inbox pane as it was", async ($, on) => {
  const { clock, opened } = world(on, {});
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();
  expect(opened.length).toBe(1);
});

test("an open pane gives way when the board appears, and comes back as the person left it when the board goes", async ($, on) => {
  const { clock, opened, closed, shown, daemon } = world(on, HERDR_APP);
  daemon.board = false;
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();
  expect(shown.has(INBOX_PANE)).toBe(true);

  // The board is added; the next registration hears of it and takes the pane down.
  daemon.board = true;
  daemon.restart();
  await clock.advance(60_000);
  await clock.settle();
  expect(closed.some((e) => e.id === INBOX_PANE)).toBe(true);
  expect(shown.has(INBOX_PANE)).toBe(false);
  expect((await $.command.run({ command: "mission-control-focus", args: "" })).text).toMatch(ON_BOARD);

  // The preview is turned off: the pane the person had open opens again.
  const before = opened.length;
  daemon.board = false;
  daemon.restart();
  await clock.advance(60_000);
  await clock.settle();
  expect(opened.length).toBeGreaterThan(before);
  expect(shown.has(INBOX_PANE)).toBe(true);
});
