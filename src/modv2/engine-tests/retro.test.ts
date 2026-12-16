// @ts-nocheck
// Not part of the repository's type check, as with `inbox.test.ts` beside it: the kit it imports
// (`claude-code/testing`) is the engine's own. The engine type-checks it under `claude plugin test`.
//
// Running a retro from the pane, as the engine runs it: the Run retro button on a card that has an
// offer, `/mission-retro` for the followed worker and for the picker, and the line a result leaves on
// the card. The hooks registered with `on` stand for the engine and the daemon, so nothing reaches a
// real daemon and no model is called. The rules (one press, the sticky refusal, the wording) are
// covered by `test/modv2-inbox-retro.test.ts`.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const pane = (placement: "dock" | "full" = "dock") =>
  ({
    plugin: "mission-controller",
    surface: "terminal",
    component: "Pane",
    requestId: "mission-control-inbox",
    props: { title: "Inbox", isFocused: true, bodyColumns: 60, placement, scroll: { offset: 0, bodyRows: 30 }, view: {} },
  }) as const;

const registration = (keyboardShortcuts: boolean) => ({
  sessionId: "s1",
  repoRoot: null,
  created: true,
  offerLauncher: false,
  keyboardShortcuts,
  launcherMenu: false,
  counts: { running: 2, waiting: 0 },
  daemonVersion: "0.0.0",
  minModApi: 1,
  dashboardUrl: "http://127.0.0.1:7317",
});

const session = (taskId: string, title: string, extra = {}) => ({
  taskId, title, kind: "ship", state: "running", origin: "dashboard", changedAt: 1, startedAt: 1, canMessage: true, agent: "claude", runtime: "sdk", ...extra,
});
const INBOX = {
  items: [
    session("nova", "nova-session", { retro: { reasons: ["corrections"], because: ["you steered it"] } }),
    session("plain", "plain-session"),
  ],
  needsYou: [],
  counts: { waiting: 0, blocked: 0, ready: 0, running: 2, queued: 0, shelved: 0, failed: 0 },
  slots: { used: 2, ceiling: 4 },
  dashboardOnly: 0,
};

const transcript = {
  sessionId: "live", messages: [], next: 0, canMessage: true, state: "running", elapsedMs: 0, costUsd: null, subagents: [],
};

function world(on: On, options: { flag: boolean; retro?: { status: number; body: unknown } }) {
  const retroCalls: string[] = [];
  const toasts: string[] = [];
  const opened: { placement?: string; closeOnEscape?: boolean }[] = [];
  const shown = new Set<string>();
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
    shown.delete(e.id);
    return { value: undefined };
  });
  on("ui.panes", () => ({ value: [...shown].map((id) => ({ id, isShown: true })) }));
  on("ui.toast", (_, e) => {
    toasts.push(e.text);
    return { value: undefined };
  });
  on("http.fetch", (_, e) => {
    if (e.url.includes("/retro")) {
      retroCalls.push(e.url.split("/dispatch/tasks/")[1]);
      const answer = options.retro ?? { status: 200, body: { ok: true, taskId: "nova", outcome: "sent", message: "x", submitVerified: true } };
      return { value: { status: answer.status, ok: answer.status === 200, headers: {}, text: JSON.stringify(answer.body) } };
    }
    const body = e.url.includes("/dispatch/sessions")
      ? registration(options.flag)
      : e.url.includes("/dispatch/inbox")
        ? INBOX
        : e.url.includes("/dispatch/residents")
          ? { residents: [] }
          : e.url.includes("/transcript")
            ? transcript
            : null;
    return { value: { status: body ? 200 : 404, ok: body !== null, headers: {}, text: JSON.stringify(body ?? { error: "no route" }) } };
  });
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  return { clock, retroCalls, opened, toasts: { lines: () => toasts.filter((text) => !/is newer than Mission Control/.test(text)) } };
}

test("a task with an offer shows Run retro and why; pressing it starts the retro and the card says so", async ($, on) => {
  const { clock, retroCalls } = world(on, { flag: true });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();

  const ui = await $.ui.mount(pane());
  expect(await ui.find({ type: "Text", text: /A retro is worth running: you steered it\./ })).toBeDefined();
  await ui.press({ key: "retro:nova" });
  await clock.settle();
  expect(retroCalls).toEqual(["nova/retro"]);
  expect(await ui.find({ type: "Text", text: /Retro sent to nova-session\./ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Dismiss/ })).toBeDefined();
  await ui.press({ key: "retro-note:nova" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Retro sent to/ })).toBeUndefined();
  // The button stays gone: the retro started.
  expect(await ui.find({ type: "Button", text: /Run retro/ })).toBeUndefined();
  await ui.unmount();
});

test("/mission-retro with nothing followed opens the picker, and Back starts nothing", async ($, on) => {
  const { clock, retroCalls, opened } = world(on, { flag: true });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-retro", args: "" });
  await clock.settle();
  expect(opened.at(-1)?.placement).toBe("full");
  expect(opened.at(-1)?.closeOnEscape).toBe(true);

  const ui = await $.ui.mount(pane("full"));
  expect(await ui.find({ type: "Text", text: /Run a retro for which task\?/ })).toBeDefined();
  await ui.press({ key: "retro-picker:back" });
  await clock.settle();
  expect(retroCalls).toEqual([]);
  expect(await ui.find({ type: "Text", text: /Run a retro for which task\?/ })).toBeUndefined();
  await ui.unmount();
});

test("/mission-retro with the preview off says so and draws nothing", async ($, on) => {
  const { clock, retroCalls, opened, toasts } = world(on, { flag: false });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-retro", args: "" });
  await clock.settle();
  expect(opened.length).toBe(0);
  expect(retroCalls).toEqual([]);
  expect(toasts.lines().some((text) => /Headless mode, a preview that is turned off/.test(text))).toBe(true);
});

// The person's Esc in the picker (`closeInbox`) is covered in `test/modv2-inbox-retro.test.ts`: the engine kit has no way to press the person's close key on a pane.
