// @ts-nocheck
// Not part of the repository's type check, as with `inbox.test.ts` beside it: the kit it imports
// (`claude-code/testing`) is the engine's own. The engine type-checks it under `claude plugin test`.
//
// The `one-press-shortcuts` preview as the engine runs it: each combination's command opens its screen,
// closes it on a second press and switches on another's. The hooks registered with `on` stand for the
// engine, the daemon and the keybindings file, so no daemon or model is reached. The kit raises no
// `ui.key` and implements no `$.ui.focus`, so the docked pane's keys and the ring on the oldest waiting
// card are covered by `test/modv2-one-press-wiring.test.ts`.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const KEYBINDINGS_PATH = "/home/test/.claude/keybindings.json";
const KEYBINDINGS = JSON.stringify({
  bindings: [{ context: "Chat", bindings: {
    "ctrl+s": "command:mission-key-sessions", "ctrl+q": "command:mission-key-waiting", "ctrl+l": "command:mission-key-launcher",
    "ctrl+f": "command:mission-key-workflows", "ctrl+g": "command:mission-key-retro",
  } }],
});

const pane = {
  plugin: "mission-controller", surface: "terminal", component: "Pane", requestId: "mission-control-inbox",
  props: { title: "Sessions", isFocused: true, bodyColumns: 48, placement: "dock", scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const;
const BAND = { plugin: "mission-controller", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 30, bodyColumns: 100, scroll: { offset: 0, bodyRows: 30 }, view: {} } } as const;

const INBOX = { items: [], needsYou: [], counts: { waiting: 0, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 }, slots: { used: 0, ceiling: 4 }, dashboardOnly: 0 };

function world(on: On, onePress: boolean) {
  // Flipped by a test: what the next inbox read says, with no registration in between.
  const daemon = { inboxOnePress: onePress };
  const commands: string[] = [];
  const toasts: string[] = [];
  const shown = new Set<string>();
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test" });
  on("command.register", (_, e) => (commands.push(e.name), { value: { command: e.name } }));
  on("tool.register", (_, e) => ({ value: { tool: `mcp__mission-controller__${e.name}` } }));
  on("session.id", () => ({ value: "s1" }));
  on("session.turns", () => ({ value: 1 }));
  on("ui.log", () => ({ value: undefined }));
  on("ui.open", (_, e) => (shown.add(e.id), { value: { isPlaced: true } }));
  on("ui.close", (_, e) => (shown.delete(e.id), { value: undefined }));
  on("ui.panes", () => ({ value: [...shown].map((id) => ({ id, isShown: true })) }));
  on("ui.focus", () => ({ value: {} }));
  on("ui.toast", (_, e) => (toasts.push(e.text), { value: undefined }));
  on("prompt.read", () => ({ value: { text: "", cursor: 0 } }));
  on("fs.read", (_, e) => ({ value: e.path === KEYBINDINGS_PATH ? KEYBINDINGS : "{}" }));
  on("http.fetch", (_, e) => {
    const body = e.url.includes("/dispatch/sessions")
      ? {
          sessionId: "s1", repoRoot: null, created: true, offerLauncher: false, keyboardShortcuts: true, launcherMenu: false,
          ...(onePress ? { onePressShortcuts: true } : {}),
          counts: { running: 0, waiting: 0 }, daemonVersion: "0.0.0", minModApi: 1, dashboardUrl: "http://127.0.0.1:7317",
        }
      : e.url.includes("/dispatch/inbox")
        ? { ...INBOX, keyboardShortcuts: true, ...(daemon.inboxOnePress ? { onePressShortcuts: true } : {}) }
        : e.url.includes("/dispatch/residents")
          ? { residents: [] }
          : e.url.includes("/dispatch/workflow-runs")
            ? { runs: [] }
            : null;
    return { value: { status: body ? 200 : 404, ok: body !== null, headers: {}, text: JSON.stringify(body ?? { error: "no route" }) } };
  });
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  return { clock, commands, daemon, shown, toasts };
}

async function start($, clock) {
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
}

async function press($, clock, command: string) {
  await $.command.run({ command, args: "" });
  await clock.settle();
}

/** The text the AbovePrompt band shows that matches `text`, or undefined. */
async function inBand($, text: RegExp) {
  const ui = await $.ui.mount(BAND);
  const found = await ui.find({ type: "Text", text });
  await ui.unmount();
  return found;
}

test("a screen's combination opens it, closes it on a second press, and another's switches to it", async ($, on) => {
  const { clock, shown } = world(on, true);
  await start($, clock);

  await press($, clock, "mission-key-sessions");
  expect(shown.has("mission-control-inbox")).toBe(true);
  await press($, clock, "mission-key-sessions");
  expect(shown.has("mission-control-inbox")).toBe(false);

  await press($, clock, "mission-key-sessions");
  await press($, clock, "mission-key-waiting");
  expect(shown.has("mission-control-inbox")).toBe(true);
  const inbox = await $.ui.mount(pane);
  expect(await inbox.find({ type: "Text", text: /Nothing needs your answer/ })).toBeDefined();
  expect(await inbox.find({ type: "Text", text: /⌃q/ })).toBeDefined();
  expect(await inbox.find({ type: "Text", text: /⌃s/ })).toBeDefined();
  await inbox.unmount();

  await press($, clock, "mission-key-launcher");
  expect(shown.has("mission-control-inbox")).toBe(false);
  expect(await inBand($, /⌃l/)).toBeDefined();

  await press($, clock, "mission-key-workflows");
  expect(await inBand($, /⌃l/)).toBeUndefined();
  expect(await inBand($, /Workflows ⌃f/)).toBeDefined();

  await press($, clock, "mission-key-retro");
  expect(await inBand($, /Workflows ⌃f/)).toBeUndefined();
  expect(await inBand($, /Retro ⌃g/)).toBeDefined();

  await press($, clock, "mission-key-retro");
  expect(await inBand($, /Retro ⌃g/)).toBeUndefined();
});

test("the typed sessions and inbox commands are the two ways into one pane", async ($, on) => {
  const { clock, commands, shown } = world(on, true);
  await start($, clock);
  expect(commands).toContain("mission-control-sessions");
  expect(commands).not.toContain("mission-control-answer");
  await press($, clock, "mission-control-sessions");
  expect(shown.has("mission-control-inbox")).toBe(true);
  await press($, clock, "mission-control-inbox");
  expect(shown.has("mission-control-inbox")).toBe(true);
  await press($, clock, "mission-control-inbox");
  expect(shown.has("mission-control-inbox")).toBe(false);
});

test("an upgrade says once that the right pane is now /mission-control-sessions", async ($, on) => {
  const { clock, toasts } = world(on, true);
  const notices = () => toasts.filter((text) => /right pane is now \/mission-control-sessions/.test(text));
  await start($, clock);
  expect(notices().length).toBe(1);
  await press($, clock, "mission-key-sessions");
  await start($, clock);
  expect(notices().length).toBe(1);
});

test("with the preview off the commands are today's, and a bound combination says why it does nothing", async ($, on) => {
  const { clock, commands, shown, toasts } = world(on, false);
  await start($, clock);
  expect(commands).toContain("mission-control-answer");
  expect(commands).not.toContain("mission-control-sessions");
  expect(toasts.some((text) => /mission-control-sessions/.test(text))).toBe(false);
  await press($, clock, "mission-key-sessions");
  expect(shown.size).toBe(0);
  expect(toasts.some((text) => /one-press shortcuts are turned off/.test(text))).toBe(true);
});

test("the preview going off at an inbox poll reaches every consumer, not only the pane", async ($, on) => {
  const { clock, daemon } = world(on, true);
  await start($, clock);
  await press($, clock, "mission-key-sessions");
  expect((await $.command.run({ command: "mission-control-focus", args: "" })).text).toMatch(/Sessions focused/);

  daemon.inboxOnePress = false;
  await clock.advance(60_000);
  await clock.settle();
  expect((await $.command.run({ command: "mission-control-focus", args: "" })).text).toMatch(/inbox focused/);
  const band = await $.ui.mount(BAND);
  expect(await band.find({ type: "Button", key: "inbox-toggle" })).toBeDefined();
  expect((await band.findAll({ type: "Button" })).some((button) => /sessions/.test(String(button.props.label)))).toBe(false);
  await band.unmount();
});
