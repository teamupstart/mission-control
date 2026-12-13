// @ts-nocheck
// Not part of the repository's type check, as with `inbox.test.ts` beside it: the kit it imports
// (`claude-code/testing`) is the engine's own. The engine type-checks it under `claude plugin test`.
//
// The keyboard shortcuts as the engine runs them: each chord `mctl setup` binds runs one of these
// hidden commands, which reads the list, opens the inbox full screen on the session it numbers and
// moves the keyboard there. The hooks registered with `on` stand for the engine, the daemon and the
// person's keybindings file, so nothing reaches a real daemon and no model is called. Numbering,
// stepping and the sheet's rows are covered by `test/modv2-shortcuts.test.ts`.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const KEYBINDINGS_PATH = "/home/test/.claude/keybindings.json";

const pane = (surface: "terminal" | "desktop", placement: "dock" | "full" = "full") =>
  ({
    plugin: "mission-controller",
    surface,
    component: "Pane",
    requestId: "mission-control-inbox",
    props: { title: "Inbox", isFocused: true, bodyColumns: 48, placement, scroll: { offset: 0, bodyRows: 30 }, view: {} },
  }) as const;

const registration = (keyboardShortcuts: boolean, launcherMenu = false) => ({
  sessionId: "s1",
  repoRoot: null,
  created: true,
  offerLauncher: false,
  keyboardShortcuts,
  launcherMenu,
  counts: { running: 2, waiting: 0 },
  daemonVersion: "0.0.0",
  minModApi: 1,
  dashboardUrl: "http://127.0.0.1:7317",
});

// "late" changed last, so the plain pane lists it first; launch order makes "early" session 1.
const session = (taskId: string, title: string, startedAt: number, changedAt: number) => ({
  taskId, title, kind: "ship", state: "running", origin: "dashboard", changedAt, startedAt, canMessage: true, agent: "claude", runtime: "sdk",
});
const INBOX = {
  items: [session("late", "late-session", 200, 9), session("early", "early-session", 100, 1)],
  needsYou: [],
  counts: { waiting: 0, blocked: 0, ready: 0, running: 2, queued: 0, shelved: 0, failed: 0 },
  slots: { used: 2, ceiling: 4 },
  dashboardOnly: 0,
};

const transcript = (text: string) => ({
  sessionId: "live",
  messages: [{ id: "m1", role: "assistant", text, tools: [], ts: 1 }],
  next: 1,
  canMessage: true,
  state: "running",
  elapsedMs: 0,
  costUsd: null,
  subagents: [],
});

const KEYBINDINGS = JSON.stringify({
  bindings: [
    { context: "Chat", bindings: { "ctrl+x i": "command:mission-key-inbox", "ctrl+x 1": "command:mission-session-1", "ctrl+x 2": "command:mission-session-2", "ctrl+x /": "command:mission-keys" } },
  ],
});

const BAND = { plugin: "mission-controller", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 24, bodyColumns: 100, scroll: { offset: 0, bodyRows: 24 }, view: {} } } as const;

function world(on: On, options: { flag: boolean; launcher?: boolean }) {
  const opened: { placement?: string; focus?: boolean; closeOnEscape?: boolean }[] = [];
  const closed: unknown[] = [];
  const toasts: string[] = [];
  // Which panes are open, as the engine would answer `$.ui.panes()`.
  const shown = new Set<string>();
  // Flipped by a test to make the daemon stop answering the registration a shortcut makes first.
  const daemon = { down: false };
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test" });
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
  on("ui.toast", (_, e) => {
    toasts.push(e.text);
    return { value: undefined };
  });
  on("fs.read", (_, e) => (e.path === KEYBINDINGS_PATH ? { value: KEYBINDINGS } : undefined));
  on("http.fetch", (_, e) => {
    if (daemon.down && e.url.includes("/dispatch/sessions")) return { value: { status: 503, ok: false, headers: {}, text: JSON.stringify({ error: "daemon is down" }) } };
    const body = e.url.includes("/dispatch/sessions")
      ? registration(options.flag, options.launcher === true)
      : e.url.includes("/dispatch/inbox")
        ? INBOX
        : e.url.includes("/dispatch/residents")
          ? { residents: [] }
          : e.url.includes("/dispatch/tasks/early/transcript")
            ? transcript("early at work")
            : e.url.includes("/dispatch/tasks/late/transcript")
              ? transcript("late at work")
              : null;
    return { value: { status: body ? 200 : 404, ok: body !== null, headers: {}, text: JSON.stringify(body ?? { error: "no route" }) } };
  });
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  // The fake daemon's version is older than the mod's, which toasts once; only the shortcuts' own lines matter here.
  return { clock, daemon, opened, closed, toasts: { lines: () => toasts.filter((text) => !/is newer than Mission Control/.test(text)), all: toasts } };
}

test("ctrl+x 1 opens the first session by launch full screen, Esc going back to the prompt", async ($, on) => {
  const { clock, opened, toasts } = world(on, { flag: true });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(opened.length).toBe(0);

  await $.command.run({ command: "mission-session-1", args: "" });
  await clock.settle();
  expect(toasts.lines()).toEqual([]);
  expect(opened.at(-1)?.placement).toBe("full");
  expect(opened.at(-1)?.focus).toBe(true);
  // Unlike a card pressed in the pane, Esc goes back to the prompt and leaves the chat docked.
  expect(opened.at(-1)?.closeOnEscape).toBeUndefined();

  const ui = await $.ui.mount(pane("terminal"));
  expect(await ui.find({ type: "Text", text: /early-session/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /late-session/ })).toBeUndefined();
  expect(await ui.find({ type: "Markdown" })).toBeDefined();
  await ui.unmount();

  // ] steps from the followed session to the next by launch.
  await $.command.run({ command: "mission-next", args: "" });
  await clock.settle();
  const next = await $.ui.mount(pane("terminal"));
  expect(await next.find({ type: "Text", text: /late-session/ })).toBeDefined();
  expect(await next.find({ type: "Text", text: /early-session/ })).toBeUndefined();
  await next.unmount();
});

test("ctrl+x i steps back from the chat to the list, then closes, and reopens on the list", async ($, on) => {
  const { clock, opened, closed } = world(on, { flag: true });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();

  await $.command.run({ command: "mission-session-2", args: "" });
  await clock.settle();
  expect(opened.at(-1)?.placement).toBe("full");

  await $.command.run({ command: "mission-key-inbox", args: "" });
  await clock.settle();
  expect(closed.length).toBe(0);
  expect(opened.at(-1)?.placement).toBeUndefined();
  expect(opened.at(-1)?.focus).toBe(true);
  const list = await $.ui.mount(pane("terminal", "dock"));
  expect(await list.find({ type: "Text", text: /early-session/ })).toBeDefined();
  expect(await list.find({ type: "Text", text: /late-session/ })).toBeDefined();
  await list.unmount();

  await $.command.run({ command: "mission-key-inbox", args: "" });
  await clock.settle();
  expect(closed.length).toBe(1);

  await $.command.run({ command: "mission-key-inbox", args: "" });
  await clock.settle();
  expect(opened.at(-1)?.placement).toBeUndefined();
  const reopened = await $.ui.mount(pane("terminal", "dock"));
  expect(await reopened.find({ type: "Text", text: /early-session/ })).toBeDefined();
  expect(await reopened.find({ type: "Input" })).toBeUndefined();
  await reopened.unmount();
});

test("the cards carry the chords as bound, and ctrl+x / shows the sheet in their place", async ($, on) => {
  const { clock, opened } = world(on, { flag: true });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();

  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await $.ui.mount(pane(surface, "dock"));
    expect(await ui.find({ type: "Text", text: /⌃x 1/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /⌃x 2/ })).toBeDefined();
    await ui.unmount();
  }

  await $.command.run({ command: "mission-keys", args: "" });
  await clock.settle();
  expect(opened.at(-1)?.focus).toBe(true);
  const sheet = await $.ui.mount(pane("terminal", "dock"));
  expect(await sheet.find({ type: "Text", text: /Keyboard shortcuts/ })).toBeDefined();
  expect(await sheet.find({ type: "Text", text: /not bound/ })).toBeDefined();
  expect(await sheet.find({ type: "Text", text: /mctl setup/ })).toBeDefined();
  await sheet.press({ key: "nav:sheet-back" });
  expect(await sheet.find({ type: "Text", text: /early-session/ })).toBeDefined();
  await sheet.unmount();
});

test("with the preview flag off a chord says so and opens nothing", async ($, on) => {
  const { clock, opened, toasts } = world(on, { flag: false });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-session-1", args: "" });
  await clock.settle();
  expect(opened.length).toBe(0);
  expect(toasts.lines().some((text) => /keyboard shortcuts are a preview that is turned off/.test(text))).toBe(true);
});

test("a slot with no session says how many there are", async ($, on) => {
  const { clock, opened, toasts } = world(on, { flag: true });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-session-5", args: "" });
  await clock.settle();
  expect(opened.length).toBe(0);
  expect(toasts.lines()).toEqual(["No running session 5: 2 are running."]);
});

test("ctrl+x d opens the launcher menu, and a second press puts it away", async ($, on) => {
  const { clock, toasts } = world(on, { flag: true, launcher: true });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeUndefined();

  await $.command.run({ command: "mission-key-dispatch", args: "" });
  await clock.settle();
  expect(toasts.lines()).toEqual([]);
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeDefined();

  await $.command.run({ command: "mission-key-dispatch", args: "" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeUndefined();
  await ui.unmount();
});

test("ctrl+x d with the launcher flag off says so and draws no menu", async ($, on) => {
  const { clock, toasts } = world(on, { flag: true, launcher: false });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-key-dispatch", args: "" });
  await clock.settle();
  expect(toasts.lines().some((text) => /launcher is a preview that is turned off/.test(text))).toBe(true);
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeUndefined();
  await ui.unmount();
});

test("a chord whose registration the daemon does not answer toasts that and changes nothing", async ($, on) => {
  const { clock, daemon, opened, closed, toasts } = world(on, { flag: true, launcher: true });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  daemon.down = true;
  for (const command of ["mission-session-1", "mission-key-inbox", "mission-key-dispatch", "mission-keys", "mission-next"]) {
    await $.command.run({ command, args: "" });
    await clock.settle();
  }
  expect(opened.length).toBe(0);
  expect(closed.length).toBe(0);
  const lines = toasts.lines();
  expect(lines.length).toBe(5);
  expect(lines.every((text) => text === lines[0])).toBe(true);
  expect(lines[0]).not.toMatch(/turned off/);
  expect(lines[0].length).toBeGreaterThan(0);
});
