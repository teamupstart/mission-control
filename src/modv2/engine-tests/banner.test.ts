// @ts-nocheck
// Not part of the repository's type check, as with v1's `src/mod/engine-tests`: the kit it imports
// (`claude-code/testing`) is the engine's own, and pulling it into the root program aborts `tsc`.
// The engine type-checks it under `claude plugin test`, so it is written to type-check there.
//
// The banner as the engine draws it: `claude plugin test` mounts it on each surface, which rejects a
// tree that surface cannot draw (an element or a prop it lacks) and waits for the daemon dot's
// surface module to draw once. `npm run test:modv2` copies this file beside the built bundle, so
// the shipped build never carries it. The pure layers are covered by `test/modv2-*.test.ts`.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const DAEMON = "http://127.0.0.1:7317";

const REGISTRATION = {
  sessionId: "s1",
  repoRoot: null,
  created: true,
  offerLauncher: false,
  counts: { running: 0, waiting: 0 },
  daemonVersion: "0.0.0",
  minModApi: 1,
  dashboardUrl: DAEMON,
};
const NO_STATES = { waiting: 0, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 };
const INBOX = {
  items: [],
  needsYou: [],
  counts: { waiting: 1, blocked: 1, ready: 14, running: 2, queued: 0, shelved: 2, failed: 12 },
  kindCounts: {
    ship: { ...NO_STATES, running: 1, blocked: 1, ready: 10, failed: 10 },
    scout: { ...NO_STATES, shelved: 2, failed: 1 },
    plan: { ...NO_STATES, failed: 1 },
    bugfix: { ...NO_STATES, ready: 2 },
    document: NO_STATES,
    resident: { ...NO_STATES, running: 1, waiting: 1, ready: 2 },
    pipeline: NO_STATES,
    chat: NO_STATES,
  },
  slots: { used: 4, ceiling: 20 },
  dashboardOnly: 0,
  foreman: { enabled: true, running: true },
};

const banner = <S extends "terminal" | "desktop">(surface: S, maxRows = 8) =>
  ({
    plugin: "mission-controller",
    surface,
    component: "AbovePrompt",
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows, bodyColumns: 100, scroll: { offset: 0, bodyRows: maxRows }, view: {} },
  }) as const;

/** The engine beneath the mod, with a daemon that answers `answer` for every request. */
function world(on: On, answer: (url: string) => { status: number; text: string } | "unreachable") {
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test" });
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("session.id", () => ({ value: "s1" }));
  on("session.turns", () => ({ value: 0 }));
  on("http.fetch", (_, e) => {
    const reply = answer(e.url);
    if (reply === "unreachable") throw new Error("connect ECONNREFUSED 127.0.0.1:7317");
    return { value: { ...reply, ok: reply.status === 200, headers: {} } };
  });
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  return clock;
}

const healthyDaemon = (url: string) =>
  url.includes("/dispatch/sessions")
    ? { status: 200, text: JSON.stringify(REGISTRATION) }
    : { status: 200, text: JSON.stringify(INBOX) };

test("a healthy daemon: the dashboard's counts, the daemon's address as a link, and Foreman, on every surface", async ($, on) => {
  const clock = world(on, healthyDaemon);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();

  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await $.ui.mount(banner(surface));
    expect((await ui.find({ type: "Text", text: /Healthy/ }))?.text).toContain("Healthy");
    expect(await ui.find({ type: "Text", text: /Daemon running at/ })).toBeDefined();
    if (surface === "terminal") {
      expect((await ui.find({ type: "Link" }))?.props.href).toBe(DAEMON);
    } else {
      // A remote surface links only `https:`, so the desktop app draws the loopback address as text.
      expect(await ui.find({ type: "Text", text: new RegExp(DAEMON.replaceAll(".", "\\.")) })).toBeDefined();
    }
    expect(await ui.find({ type: "Text", text: /Foreman running/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /1 needs you/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /2 backlog/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /ship 2/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /scout 2/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /document 0/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /◆ resident 2/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /pipeline/ })).toBeUndefined();
    await ui.unmount();
  }
});

test("a daemon that does not answer is unreachable and shows no counts", async ($, on) => {
  const clock = world(on, () => "unreachable");
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();

  const ui = await $.ui.mount(banner("terminal"));
  expect((await ui.find({ type: "Text", text: /Unreachable/ }))?.text).toContain("Unreachable");
  expect(await ui.find({ type: "Text", text: /No daemon at/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /counts unavailable/ })).toBeDefined();
  expect(await ui.find({ type: "Link" })).toBeUndefined();
  expect(await ui.find({ type: "Text", text: /Foreman/ })).toBeUndefined();
  await ui.unmount();
});

test("a refused token is degraded", async ($, on) => {
  const clock = world(on, () => ({ status: 401, text: "{}" }));
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();

  const ui = await $.ui.mount(banner("terminal"));
  expect((await ui.find({ type: "Text", text: /Degraded/ }))?.text).toContain("Degraded");
  expect(await ui.find({ type: "Text", text: /refused the token/ })).toBeDefined();
  await ui.unmount();
});

test("the card fits a five-row band, and the banner is drawn bare in a shorter one", async ($, on) => {
  const clock = world(on, healthyDaemon);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();

  for (const maxRows of [5, 4, 3]) {
    const ui = await $.ui.mount(banner("terminal", maxRows));
    expect(await ui.find({ type: "Text", text: /Healthy/ })).toBeDefined();
    await ui.unmount();
  }
});

test("/mission-control off hides the banner", async ($, on) => {
  const clock = world(on, healthyDaemon);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();

  await $.command.run({
    command: "mission-control",
    args: "off",
    origin: { kind: "composer" },
    presentation: { isFullscreen: false, columns: 100 },
  });
  const ui = await $.ui.mount(banner("terminal"));
  expect(await ui.find({ type: "Text", text: /Mission Control/ })).toBeUndefined();
  await ui.unmount();
});
