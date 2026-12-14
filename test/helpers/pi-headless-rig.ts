import type { HomeDispatchInbox, HomeSessionRegistrationAnswer } from "../../src/shared/home-dispatch.ts";
import { startHeadless } from "../../src/pi/headless/index.ts";
import type { OverridesStore } from "../../src/pi/headless/store.ts";
import { MOD_VERSION } from "../../src/mod/constants.ts";
import { LAUNCHER_WIDGET } from "../../src/pi/headless/launcher.ts";
import { stripAnsi } from "../../src/pi/headless/text.ts";
import { SLOT_ORDER } from "../../src/modv2/hooks/launcher-slots.ts";
import { FakePi, fakeFetcher, settle } from "./fake-pi.ts";
import { inbox } from "./modv2-inbox-fixtures.ts";

/**
 * A Pi session with the headless extension loaded against a daemon double. Timers never fire on
 * their own: the poller's first fetch runs at session start, and a test calls `poll()` for more.
 */

export function registrationAnswer(over: Partial<HomeSessionRegistrationAnswer> = {}): HomeSessionRegistrationAnswer {
  return {
    sessionId: "pi-session-1",
    repoRoot: "/repo",
    created: true,
    offerLauncher: false,
    launcherMenu: true,
    keyboardShortcuts: true,
    counts: { running: 0, waiting: 0 },
    global: { running: 0, waiting: 0, blocked: 0, queued: 0, ready: 0, slots: { used: 0, ceiling: 4 } },
    daemonVersion: MOD_VERSION,
    minModApi: 1,
    dashboardUrl: "http://127.0.0.1:7417/",
    ...over,
  } as HomeSessionRegistrationAnswer;
}

export function memoryStore(): OverridesStore & { saved: unknown[] } {
  let current = {};
  const saved: unknown[] = [];
  return { saved, read: () => current, write: (overrides) => { current = overrides; saved.push(overrides); } };
}

export interface RigOptions {
  register?: () => { status: number; body: unknown };
  inbox?: () => HomeDispatchInbox;
  routes?: Record<string, (body: unknown) => { status: number; body: unknown }>;
  env?: Record<string, string | undefined>;
}

export function piRig(options: RigOptions = {}) {
  const pi = new FakePi();
  let currentInbox = options.inbox ?? (() => inbox([]));
  const daemon = fakeFetcher({
    "/dispatch/sessions": () => options.register?.() ?? { status: 200, body: registrationAnswer() },
    "/dispatch/inbox": () => ({ status: 200, body: currentInbox() }),
    ...options.routes,
  });
  const timers: (() => void)[] = [];
  const store = memoryStore();
  startHeadless(pi, {
    env: options.env ?? {},
    deps: {
      fetcher: daemon.fetcher,
      store,
      after: (_ms, fn) => {
        timers.push(fn);
        return { cancel: () => { const i = timers.indexOf(fn); if (i >= 0) timers.splice(i, 1); } };
      },
      now: () => 1_000,
    },
  });
  return {
    pi,
    daemon,
    store,
    setInbox(next: () => HomeDispatchInbox) { currentInbox = next; },
    async start(reason = "startup") {
      await pi.fire("session_start", { reason });
      await settle(10);
    },
    /** Runs the timers due now, as the poll schedule would. */
    async poll() {
      for (const fn of timers.splice(0)) fn();
      await settle(10);
    },
  };
}

/** The launcher's widget as plain text. */
export function launcherText(pi: FakePi): string {
  return pi.widget(LAUNCHER_WIDGET).map(stripAnsi).join("\n");
}

/**
 * Opens Task details as a person does: Tab walks the chip's slots to More, and the right arrow opens
 * it. Fails rather than loops when More never takes the keyboard.
 */
export async function openTaskDetails(pi: FakePi): Promise<void> {
  for (let tabs = 0; !launcherText(pi).includes("▸ More"); tabs += 1) {
    if (tabs > SLOT_ORDER.length) throw new Error(`Tab never reached More:\n${launcherText(pi)}`);
    pi.key("\t");
  }
  pi.key("\u001b[C");
  await settle(20);
}
