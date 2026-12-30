/**
 * The one-press wiring `claude plugin test` cannot drive: its kit raises no `ui.key` and
 * implements no `$.ui.focus`. This runs the mod's real `register` against a stand-in engine and daemon,
 * then calls the hooks it registered, so nothing reaches a real daemon and no model is called.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// `claude-code` exists only inside the engine. These are the three values the hooks take from it.
const ENGINE_MODULE = `
  export const atom = (_, initial) => ({ value: initial });
  export const read = async (_, held) => held.value;
  export const update = async (_, held, change) => (held.value = change(held.value));
`;
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    specifier === "claude-code"
      ? { url: `data:text/javascript,${encodeURIComponent(ENGINE_MODULE)}`, shortCircuit: true }
      : nextResolve(specifier, context),
});

type Hook = (...args: unknown[]) => Promise<unknown>;
interface Registered {
  event: string;
  filter: Record<string, unknown>;
  run: Hook;
}

const PANE = "mission-control-inbox";
const COMBOS = {
  "ctrl+s": "command:mission-key-sessions",
  "ctrl+q": "command:mission-key-waiting",
  "ctrl+l": "command:mission-key-launcher",
  "ctrl+f": "command:mission-key-workflows",
  "ctrl+g": "command:mission-key-retro",
};

const waiting = (taskId: string, changedAt: number) => ({
  taskId, title: taskId, kind: "ship", state: "waiting", origin: "dashboard", changedAt, canMessage: true, agent: "claude", runtime: "sdk",
  pending: { reviewId: `review-${taskId}`, kind: "question", question: `${taskId}?`, allowsText: true, dashboardOnly: false },
});

/** A started mod. `needsYou` is the daemon's order, oldest first; the items are listed the other way round. */
async function start({ onePress = true, needsYou = [] as string[], denyFocus = "", bound = COMBOS as Record<string, string>, needsLive = false } = {}) {
  // The words the mod put back in the prompt box.
  const refilled: unknown[] = [];
  // What the keybindings file holds now; a test changes it as setup would.
  const bindings = { ...bound };
  const shown = new Set<string>();
  const focused: unknown[] = [];
  const logs: string[] = [];
  // The bodies of the tasks the mod asked the daemon to file.
  const filed: Record<string, unknown>[] = [];
  const inbox = {
    items: needsYou.map((taskId, index) => waiting(taskId, index + 1)).reverse(),
    needsYou,
    counts: { waiting: needsYou.length, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 },
    slots: { used: 0, ceiling: 4 },
    dashboardOnly: 0,
    keyboardShortcuts: true,
    ...(onePress ? { onePressShortcuts: true } : {}),
  };
  const registration = {
    sessionId: "s1", repoRoot: null, created: true, offerLauncher: false, keyboardShortcuts: true, launcherMenu: true,
    ...(onePress ? { onePressShortcuts: true } : {}),
    counts: { running: 0, waiting: needsYou.length }, daemonVersion: "0.0.0", minModApi: 1, dashboardUrl: "http://127.0.0.1:7317",
  };
  // One choice at every step, so the launcher opens straight on the Prompt.
  const repo = { name: "mission-control", path: "/repo", trusted: true, refusal: null };
  const model = { id: "opus-5-5", label: "Opus 5.5", efforts: ["high"], defaultEffort: "high" };
  const choices = {
    kind: "bugfix", kindLabel: "Fix a bug", afterWorkApplies: true, liveEnabled: !needsLive,
    afterWork: [{ value: "wf-bug", label: "Bug Fix Review", default: true, needsLive }],
    agents: [{ value: "claude", label: "Claude Code", defaultModel: "opus-5-5", defaultEfforts: [], defaultEffort: null, models: [model] }],
  };
  const timers: (() => void)[] = [];
  // Set to hold the next registration until the test lets it go.
  let held: Promise<void> | null = null;
  const answers: Record<string, (argument: unknown, options?: unknown) => unknown> = {
    "session.id": () => "s1",
    "session.turns": () => 1,
    "env.get": (name) => ({ MISSION_API_TOKEN: "test-token", HOME: "/home/test" } as Record<string, string>)[String(name)],
    "clock.now": () => 1_000,
    "clock.after": () => ({ cancel: () => undefined }),
    "clock.every": (_ms: unknown, run?: unknown) => (timers.push(run as () => void), { cancel: () => undefined }),
    "store.get": () => undefined,
    "fs.read": (path: unknown) => (path === "/home/test/.claude/keybindings.json" ? JSON.stringify({ bindings: [{ context: "Chat", bindings }] }) : "{}"),
    "prompt.read": () => ({ text: "the retry test flakes", cursor: 0 }),
    "prompt.fill": (input: unknown) => void refilled.push(input),
    "http.fetch": (url: unknown, options?: unknown) => {
      const path = String(url);
      if (path.endsWith("/dispatch/run")) filed.push(JSON.parse(String((options as { body?: string }).body)));
      const body = path.includes("/dispatch/sessions") ? registration
        : path.endsWith("/dispatch/launcher/choices") ? choices
          : path.endsWith("/dispatch/launcher/repos") ? { current: repo, nearby: [], truncated: false }
            : path.endsWith("/dispatch/run") ? { preview: false, plan: {}, task: { id: "t1", title: "Fix flaky retry test" }, shelved: true }
        : path.includes("/dispatch/inbox") ? inbox
          : path.includes("/dispatch/residents") ? { residents: [] }
            : path.includes("/dispatch/workflow-runs") ? { runs: [] }
              : null;
      const response = { status: body ? 200 : 404, ok: body !== null, headers: {}, text: JSON.stringify(body ?? { error: "no route" }) };
      if (!held || !path.endsWith("/dispatch/sessions")) return response;
      const gate = held;
      held = null;
      return gate.then(() => response);
    },
    "ui.log": (line: unknown) => void logs.push(String(line)),
    "ui.open": (pane) => (shown.add((pane as { id: string }).id), { isPlaced: true }),
    "ui.close": (pane) => void shown.delete((pane as { id: string }).id),
    "ui.panes": () => [...shown].map((id) => ({ id, isShown: true })),
    "ui.focus": (target: unknown) => (focused.push(target), denyFocus ? { deny: denyFocus } : {}),
  };
  // Any verb not listed above does nothing, as an engine nobody is watching would.
  const engine = new Proxy({}, {
    get: (_, noun) => new Proxy({}, {
      get: (__, verb) => {
        const answer = (argument: unknown, options?: unknown) => answers[`${String(noun)}.${String(verb)}`]?.(argument, options);
        // A timer is handed back at once; every other verb is awaited.
        return ["clock.after", "clock.every"].includes(`${String(noun)}.${String(verb)}`) ? answer : async (argument: unknown, options?: unknown) => answer(argument, options);
      },
    }),
  });

  const hooks: Registered[] = [];
  const on = (event: string, ...rest: unknown[]) => {
    const filter = rest.length > 1 ? (rest[0] as Record<string, unknown>) : {};
    hooks.push({ event, filter, run: rest.at(-1) as Hook });
  };
  // By URL, so the root type check does not follow the mod into the engine's own types.
  const { register } = await import(new URL("../src/modv2/hooks/register.ts", import.meta.url).href);
  register(on, {});

  const settle = async () => {
    for (let turn = 0; turn < 20; turn += 1) await new Promise((done) => setImmediate(done));
  };
  const raise = async (event: string, input: Record<string, unknown>, floor: unknown = {}) => {
    let reachedEngine = false;
    // What the engine was handed, after the hooks had their say.
    let handed: unknown;
    const chain = hooks.filter((hook) => hook.event === event && Object.entries(hook.filter).every(([key, value]) => input[key] === value));
    const step = async (index: number, e: unknown): Promise<unknown> => {
      const hook = chain[index];
      if (!hook) return (reachedEngine = true), (handed = e), floor;
      return hook.run(engine, e, (next: unknown) => step(index + 1, next));
    };
    await step(0, input);
    await settle();
    return { reachedEngine, handed };
  };

  await raise("session.start", { cwd: "/repo", surface: "terminal", isInteractive: true }, { cwd: "/repo" });
  return {
    /** Every repeating timer comes due once. */
    tick: async () => {
      for (const run of timers) run();
      await settle();
    },
    hidden: async (command: string) => ((await raise("command.describe", { command, isHidden: false })).handed as { isHidden: boolean }).isHidden,
    holdRegistration: () => {
      let release = () => {};
      held = new Promise<void>((done) => (release = done));
      return release;
    },
    /** What `/clear` and a resume raise: a new wiring for the conversation that loaded. */
    swapConversation: () => raise("session.load", {}, { id: "s2" }),
    refilled,
    /** The person presses Enter on the launcher's Prompt. */
    submit: (text: string) => raise("prompt.submit", { text, origin: { kind: "composer" } }),
    filed,
    bindings,
    focused,
    logs,
    shown,
    command: (command: string, args = "") => raise("command.run", { command, args }),
    promptKey: (key: string) => raise("ui.key", { component: "Prompt", requestId: "site:prompt", key, ctrl: true, shift: false, meta: false }),
    paneKey: (key: string, { ctrl = true, requestId = PANE } = {}) =>
      raise("ui.key", { component: "Pane", requestId, plugin: "mission-controller", key, ctrl, shift: false, meta: false }),
  };
}

test("a combination pressed while the docked pane holds the keyboard moves screens and is taken", async () => {
  const mod = await start();
  await mod.command("mission-key-sessions");
  assert.equal(mod.shown.has(PANE), true);

  assert.equal((await mod.paneKey("l")).reachedEngine, false);
  assert.equal(mod.shown.has(PANE), false, "the launcher's combination leaves the pane");
  assert.equal((await mod.paneKey("s")).reachedEngine, false);
  assert.equal(mod.shown.has(PANE), true);
  assert.equal((await mod.paneKey("s")).reachedEngine, false);
  assert.equal(mod.shown.has(PANE), false, "a second press of its own combination closes it");
});

test("the docked pane passes on every key that is not a screen's combination in one of its own panes", async () => {
  const mod = await start();
  await mod.command("mission-key-sessions");

  assert.equal((await mod.paneKey("r")).reachedEngine, true, "an unbound ctrl key");
  assert.equal((await mod.paneKey("l", { ctrl: false })).reachedEngine, true, "a letter being typed");
  assert.equal((await mod.paneKey("l", { requestId: "another-pane" })).reachedEngine, true, "a pane that is not one of these");
  assert.equal(mod.shown.has(PANE), true);
});

test("a press still waiting on the daemon when the conversation is swapped opens nothing in the new one", async () => {
  const mod = await start();
  const release = mod.holdRegistration();
  const pressed = mod.command("mission-key-sessions");
  await new Promise((done) => setImmediate(done));
  await mod.swapConversation();
  release();
  await pressed;

  assert.equal(mod.shown.size, 0);
});

for (const [name, command] of [["its own", "mission-key-launcher"], ["another screen's", "mission-key-sessions"]] as const) {
  test(`${name} combination dismisses the Live delivery question and files nothing`, async () => {
    const mod = await start({ needsLive: true });
    await mod.command("mission-control-dispatch", "bugfix");
    await mod.submit("the retry test flakes");
    assert.deepEqual(mod.filed, [], "the question is waiting");

    await mod.command(command);
    assert.ok(mod.refilled.length > 0, "the words are back in the box");
    assert.deepEqual(mod.filed, []);
    // The question is gone: Enter is an ordinary prompt again, not one the launcher holds.
    assert.equal((await mod.submit("an ordinary prompt")).reachedEngine, true);
  });
}

for (const pane of [PANE, "retro-memory"]) {
  test(`a combination rebound while the ${pane} pane is up is the one it takes after the next read`, async () => {
    const mod = await start();
    if (pane === PANE) await mod.command("mission-key-sessions");
    else mod.shown.add(pane);

    delete mod.bindings["ctrl+l"];
    mod.bindings["ctrl+y"] = "command:mission-key-launcher";
    await mod.tick();

    assert.equal((await mod.paneKey("l", { requestId: pane })).reachedEngine, true, "the old chord");
    assert.equal((await mod.paneKey("y", { requestId: pane })).reachedEngine, false, "the saved chord");
  });
}

test("with the preview off the pane passes a bound combination on", async () => {
  const mod = await start({ onePress: false });

  assert.equal((await mod.paneKey("l")).reachedEngine, true);
  assert.equal((await mod.paneKey("s")).reachedEngine, true);
  assert.equal(mod.shown.size, 0);
});

test("the waiting combination puts the ring on the oldest waiting card", async () => {
  const mod = await start({ needsYou: ["older", "newer"] });
  await mod.command("mission-key-waiting");

  assert.deepEqual(mod.focused, [{ requestId: PANE, key: "needs:older" }]);
});

test("a refused ring move is logged and the Inbox still opens", async () => {
  const mod = await start({ needsYou: ["older", "newer"], denyFocus: "the prompt holds a draft" });
  await mod.command("mission-key-waiting");

  assert.equal(mod.shown.has(PANE), true);
  assert.ok(mod.logs.some((line) => line.includes("did not take the ring (the prompt holds a draft)")));
});

test("with the preview on the launcher's Prompt leaves ctrl+q to the Inbox binding and files nothing", async () => {
  const mod = await start();
  await mod.command("mission-control-dispatch", "bugfix");

  assert.equal((await mod.promptKey("q")).reachedEngine, true);
  assert.deepEqual(mod.filed, []);
});

test("ctrl+q still bound after the preview goes off is the binding's, until setup removes it", async () => {
  const mod = await start({ onePress: false });
  await mod.command("mission-control-dispatch", "bugfix");

  assert.equal((await mod.promptKey("q")).reachedEngine, true);
  assert.deepEqual(mod.filed, [], "the draft is not saved under a key that opens the Inbox");

  delete mod.bindings["ctrl+q"];
  assert.equal((await mod.promptKey("q")).reachedEngine, false);
  assert.equal(mod.filed.length, 1, "the same session takes its backlog key back");
});

test("with the preview off the launcher's Prompt takes ctrl+q and saves to the backlog", async () => {
  const mod = await start({ onePress: false, bound: {} });
  await mod.command("mission-control-dispatch", "bugfix");

  assert.equal((await mod.promptKey("q")).reachedEngine, false);
  assert.equal(mod.filed.length, 1);
  assert.equal(mod.filed[0]?.shelve, true);
  assert.equal(mod.filed[0]?.prompt, "the retry test flakes");
});

for (const onePress of [true, false]) {
  test(`with the preview ${onePress ? "on" : "off"} only that mode's command is listed`, async () => {
    const mod = await start({ onePress });

    assert.equal(await mod.hidden("mission-control-answer"), onePress);
    assert.equal(await mod.hidden("mission-control-sessions"), !onePress);
  });
}
