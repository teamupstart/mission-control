/**
 * The one-press wiring `claude plugin test` cannot drive: its kit raises no `ui.key` or person's
 * `ui.close`, and implements no `$.ui.focus`. That makes this where the Esc rule is covered. A key the
 * mod takes leaves a running turn alone, and one that reaches the engine stops it, so `reachedEngine`
 * is what "Claude keeps working" turns on. This runs the mod's real `register` against a stand-in engine and daemon,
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
async function start({ onePress = true, needsYou = [] as string[], denyFocus = "", bound = COMBOS as Record<string, string>, needsLive = false, choosable = false, surface = "terminal" } = {}) {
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
  // With `choosable`, Model and After work have two choices each, so the launcher's Prompt is its third step.
  if (choosable) {
    choices.agents[0]!.models.push({ ...model, id: "sonnet-5-6", label: "Sonnet 5.6" });
    choices.afterWork.push({ value: "wf-other", label: "Other Review", default: false, needsLive: false });
  }
  // What the prompt box holds; a test types into it, and the mod's own fills land in it.
  const box = { text: "the retry test flakes" };
  const toasts: string[] = [];
  const panes: Record<string, unknown>[] = [];
  const retroBand = {
    retros: [{
      id: "t1", title: "Auth token refresh", worker: "Nova", repoRoot: "/repo", repoName: "mission-control", inThisRepo: true,
      stage: "review", stageAt: 1, because: [], startsAs: null, done: null,
      review: {
        taskId: "retro-t1", reviewId: "rv1",
        form: {
          revisionHash: "h1", body: "## memory-one: Warm the fixture\nRun the fixtures first.",
          decisions: [{ id: "memory-one", question: "Add it?", allowsText: true, options: [{ id: "add", label: "Commit this memory" }, { id: "skip", label: "Skip it" }] }],
        },
      },
    }],
    history: [], others: [],
  };
  const answers: Record<string, (argument: unknown, options?: unknown) => unknown> = {
    "ui.resolve": () => new Proxy({}, { get: (_, type) => (props: Record<string, unknown>) => ({ type, ...props }) }),
    "ui.toast": (text) => void toasts.push(String(text)),
    "session.id": () => "s1",
    "session.turns": () => 1,
    "env.get": (name) => ({ MISSION_API_TOKEN: "test-token", HOME: "/home/test" } as Record<string, string>)[String(name)],
    "clock.now": () => 1_000,
    "clock.after": () => ({ cancel: () => undefined }),
    "clock.every": (_ms: unknown, run?: unknown) => (timers.push(run as () => void), { cancel: () => undefined }),
    "store.get": () => undefined,
    "fs.read": (path: unknown) => (path === "/home/test/.claude/keybindings.json" ? JSON.stringify({ bindings: [{ context: "Chat", bindings }] }) : "{}"),
    "prompt.read": () => ({ text: box.text, cursor: 0 }),
    "prompt.fill": (fill) => void (refilled.push(fill), (box.text = (fill as { text: string }).text)),
    "http.fetch": (url: unknown, options?: unknown) => {
      const path = String(url);
      if (path.endsWith("/dispatch/run")) filed.push(JSON.parse(String((options as { body?: string }).body)));
      const body = path.includes("/dispatch/sessions") ? registration
        : path.endsWith("/dispatch/launcher/choices") ? choices
          : path.endsWith("/dispatch/launcher/repos") ? { current: repo, nearby: [], truncated: false }
            : path.endsWith("/dispatch/run") ? { preview: false, plan: {}, task: { id: "t1", title: "Fix flaky retry test" }, shelved: true }
        : path.includes("/dispatch/inbox") ? inbox
          : path.includes("/dispatch/residents") ? { residents: [] }
          : path.includes("/dispatch/retros") ? retroBand
          : path.includes("/transcript") ? { sessionId: "worker-1", messages: [], next: 1, canMessage: true, state: "running", elapsedMs: 1, costUsd: 0, subagents: [] }
            : path.includes("/dispatch/workflow-runs") ? { runs: [] }
              : null;
      const response = { status: body ? 200 : 404, ok: body !== null, headers: {}, text: JSON.stringify(body ?? { error: "no route" }) };
      if (!held || !path.endsWith("/dispatch/sessions")) return response;
      const gate = held;
      held = null;
      return gate.then(() => response);
    },
    "ui.log": (line: unknown) => void logs.push(String(line)),
    "ui.open": (pane) => (panes.push(pane as Record<string, unknown>), shown.add((pane as { id: string }).id), { isPlaced: true }),
    "ui.close": (pane) => void shown.delete((pane as { id: string }).id),
    "ui.panes": () => [...shown].map((id) => ({ id, isShown: true })),
    "ui.focus": (target: unknown) => (focused.push(target), denyFocus ? { deny: denyFocus } : {}),
  };
  // Any verb not listed above does nothing, as an engine nobody is watching would.
  const engine = new Proxy({}, {
    get: (_, noun) => new Proxy({}, {
      get: (__, verb) => {
        const answer = (argument: unknown, options?: unknown) => answers[`${String(noun)}.${String(verb)}`]?.(argument, options);
        // A timer and an element table are handed back at once; every other verb is awaited.
        return ["clock.after", "clock.every", "ui.resolve"].includes(`${String(noun)}.${String(verb)}`) ? answer : async (argument: unknown, options?: unknown) => answer(argument, options);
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
    let result: unknown;
    const chain = hooks.filter((hook) => hook.event === event && Object.entries(hook.filter).every(([key, value]) => input[key] === value));
    const step = async (index: number, e: unknown): Promise<unknown> => {
      const hook = chain[index];
      if (!hook) return (reachedEngine = true), (handed = e), floor;
      return hook.run(engine, e, (next: unknown) => step(index + 1, next));
    };
    result = await step(0, input);
    await settle();
    return { reachedEngine, handed, result };
  };

  await raise("session.start", { cwd: "/repo", surface, isInteractive: true }, { cwd: "/repo" });
  // What the band above the prompt draws now, as plain data.
  const band = async (columns = 100, surface = "terminal") =>
    (await raise("ui.render", { component: "AbovePrompt", surface, props: { hasSurvey: false, bodyColumns: columns, maxRows: 30 } }, null)).result;
  const paneTree = async (requestId = PANE, placement = "dock") =>
    (await raise("ui.render", { component: "Pane", requestId, surface: "terminal", viewport: { rows: 40 }, props: { bodyColumns: 48, placement } }, null)).result;
  const key = (component: string, requestId: string) =>
    raise("ui.key", { component, requestId, plugin: "mission-controller", key: "escape", ctrl: false, shift: false, meta: false });

  return {
    /** The daemon's flag flips; the next registration says so. */
    turnPreviewOn: () => void Object.assign(registration, { onePressShortcuts: true }),
    /** The review is revised in place, keeping its memory's id. */
    reviseReview: () => void (retroBand.retros[0]!.review.form.revisionHash = "h2"),
    /** Every repeating timer comes due once. */
    tick: async () => {
      for (const run of timers) run();
      await settle();
    },
    band,
    box,
    enter: () => raise("ui.key", { component: "Prompt", requestId: "site:prompt", key: "return", ctrl: false, shift: false, meta: false }),
    paneTree,
    toasts,
    panes,
    escPrompt: async () => !(await key("Prompt", "site:prompt")).reachedEngine,
    escPane: async (requestId = PANE) => !(await key("Pane", requestId)).reachedEngine,
    escBand: async () => !(await key("AbovePrompt", "site:above")).reachedEngine,
    // The person's close of a pane, as Esc raises it in a full-width one. True when the mod kept the pane.
    closePane: async (id = PANE) => {
      const { reachedEngine } = await raise("ui.close", { id, origin: { kind: "person" } });
      if (reachedEngine) shown.delete(id);
      return !reachedEngine;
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

test("Esc on the Live delivery question answers it no: nothing is filed and Claude keeps working", async () => {
  const mod = await start({ needsLive: true });
  await mod.command("mission-control-dispatch", "bugfix");
  await mod.submit("the retry test flakes");

  assert.equal(await mod.escPrompt(), true);
  assert.ok(mod.refilled.length > 0, "the words are back in the box");
  assert.deepEqual(mod.filed, []);
});

test("Esc in the docked pane takes the band above the prompt first", async () => {
  const mod = await start();
  await mod.command("mission-control-sessions");
  await mod.command("mission-control-workflows");

  assert.equal(await mod.escPane(), true);
  assert.equal(mod.shown.has(PANE), true, "the band went first");
  assert.doesNotMatch(words(await mod.band()), /Workflows ⌃f/);
  assert.equal(await mod.escPane(), true);
  assert.equal(mod.shown.has(PANE), false);
});

test("Esc pressed behind a screen switch still waiting acts on the screen it lands on", async () => {
  const mod = await start();
  await mod.command("mission-key-workflows");
  const release = mod.holdRegistration();
  const switching = mod.command("mission-key-retro");

  assert.equal(await mod.escPrompt(), true);
  release();
  await switching;
  assert.doesNotMatch(words(await mod.band()), /Retro ⌃g|Workflows ⌃f/);
  assert.equal(await mod.escPrompt(), false);
});

test("the docked pane's close button closes it, sheet and all", async () => {
  const mod = await start();
  await mod.command("mission-control-sessions");
  await mod.command("mission-keys");

  assert.equal(await mod.closePane(), false, "not kept");
  assert.equal(mod.shown.has(PANE), false);
});

test("on a surface with no key line, /mission-control does not count it as showing", async () => {
  const mod = await start({ surface: "desktop" });
  await mod.command("mission-control-banner");

  const { result } = await mod.command("mission-control");
  assert.match(JSON.stringify(result), /components shown/);
});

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

/** Every element of a drawn tree, whatever nests it. */
const elements = (node: unknown): Record<string, unknown>[] => {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object") return [];
  const element = node as Record<string, unknown>;
  return [element, ...elements(element.children)];
};
const words = (node: unknown): string => elements(node).flatMap((element) => (typeof element.children === "string" ? [element.children] : [])).join("\n");
const keyed = (node: unknown, key: string) => elements(node).find((element) => element.key === key);

test("Esc from the Inbox list closes it, and with nothing open reaches Claude", async () => {
  const mod = await start({ needsYou: ["older"] });
  await mod.command("mission-key-waiting");

  assert.equal(await mod.escPrompt(), true, "taken, so a running turn goes on");
  assert.equal(mod.shown.has(PANE), false);
  assert.equal(await mod.escPrompt(), false, "nothing of the mod's is open: Claude stops");
});

test("Esc goes from a full-width chat to the list, then closes it", async () => {
  const mod = await start({ needsYou: ["older"] });
  await mod.command("mission-key-waiting");
  await mod.command("mission-next");
  assert.equal(mod.panes.at(-1)?.placement, "full");
  assert.equal(mod.panes.at(-1)?.closeOnEscape, true, "a full pane raises no ui.key, so Esc arrives as its close");

  assert.equal(await mod.closePane(), true, "once: back to the list, the pane kept");
  assert.equal(mod.shown.has(PANE), true);
  assert.equal(mod.panes.at(-1)?.placement, undefined, "docked again");
  assert.match(words(await mod.paneTree()), /older\?/, "the list, with its waiting card");

  assert.equal(await mod.escPrompt(), true, "twice: closed");
  assert.equal(mod.shown.has(PANE), false);
});

test("Esc in a docked chat that holds the keyboard goes back and keeps it, then closes the pane", async () => {
  const mod = await start({ needsYou: ["older"] });
  await mod.command("mission-next");

  assert.equal(await mod.escPane(), true);
  assert.equal(mod.shown.has(PANE), true);
  assert.equal(await mod.escPane(), true);
  assert.equal(mod.shown.has(PANE), false);
});

test("what was typed to a session is still there after Esc leaves its chat", async () => {
  const mod = await start({ needsYou: ["older"] });
  await mod.command("mission-next");
  const composer = async () => elements(await mod.paneTree(PANE, "full")).find((element) => element.type === "Input");
  const typed = await composer();
  (typed!.onInput as (text: string) => void)("half a thought");

  await mod.closePane();
  await mod.command("mission-next");
  assert.equal((await composer())?.value, "half a thought");
});

test("Esc in the Sessions pane closes it from the sheet's list in two presses", async () => {
  const mod = await start();
  await mod.command("mission-keys");

  assert.equal(await mod.escPrompt(), true, "the sheet first");
  assert.equal(mod.shown.has(PANE), true);
  assert.equal(await mod.escPrompt(), true);
  assert.equal(mod.shown.has(PANE), false);
});

test("Esc closes the launcher a level at a time, and Claude keeps working until it is gone", async () => {
  const mod = await start();
  await mod.command("mission-control-dispatch", "bugfix");

  assert.equal(await mod.escPrompt(), true, "the step goes back to Task type");
  assert.match(words(await mod.band()), /Task type|Just chat/);
  assert.equal(await mod.escPrompt(), true, "Task type closes");
  assert.equal(await mod.escPrompt(), false);
  assert.deepEqual(mod.filed, []);
});

test("Esc on the launcher's third step goes to the second, and the typed text is still there", async () => {
  const mod = await start({ choosable: true });
  mod.box.text = "";
  await mod.command("mission-control-dispatch", "bugfix");
  const first = words(await mod.band());
  await mod.enter();
  const second = words(await mod.band());
  await mod.enter();
  const third = words(await mod.band());
  assert.notEqual(second, first);
  assert.notEqual(third, second);
  mod.box.text = "half a description";

  assert.equal(await mod.escPrompt(), true);
  assert.equal(words(await mod.band()), second, "one step back");
  assert.equal(mod.box.text, "half a description");
  await mod.enter();
  assert.equal(mod.box.text, "half a description", "still there on the way forward");
  assert.deepEqual(mod.filed, []);
});

test("Esc on the band with its ring elsewhere still closes the launcher's menu", async () => {
  const mod = await start();
  await mod.command("mission-key-launcher");

  assert.equal(await mod.escBand(), true);
  assert.equal(await mod.escPrompt(), false);
});

for (const [command, shownAs] of [["mission-key-workflows", /Workflows ⌃f/], ["mission-key-retro", /Retro ⌃g/]] as const) {
  test(`Esc at the prompt closes the band ${command} opened, without stopping Claude`, async () => {
    const mod = await start();
    await mod.command(command);
    assert.match(words(await mod.band()), shownAs);

    assert.equal(await mod.escPrompt(), true);
    assert.doesNotMatch(words(await mod.band()), shownAs);
    assert.equal(await mod.escPrompt(), false);
  });
}

test("a pane that is up beside a band closes after the band", async () => {
  const mod = await start();
  await mod.command("mission-control-sessions");
  await mod.command("mission-control-workflows");

  assert.equal(await mod.escPrompt(), true);
  assert.equal(mod.shown.has(PANE), true, "the band went first");
  assert.equal(await mod.escPrompt(), true);
  assert.equal(mod.shown.has(PANE), false);
});

test("Esc leaves the retro editor with the words kept, then the reader, then the band", async () => {
  const mod = await start();
  await mod.command("mission-key-retro");
  const pressed = async (tree: unknown, match: (element: Record<string, unknown>) => boolean) => {
    const button = elements(tree).find((element) => element.type === "Button" && match(element));
    assert.ok(button, "the button is drawn");
    await (button.onPress as () => unknown)();
    for (let turn = 0; turn < 20; turn += 1) await new Promise((done) => setImmediate(done));
  };
  const editor = async () => elements(await mod.paneTree("retro-memory")).find((element) => element.type === "Input");

  await pressed(await mod.band(), (element) => String(element.key).startsWith("retro-band:memory:"));
  assert.equal(mod.shown.has("retro-memory"), true);
  await pressed(await mod.paneTree("retro-memory"), (element) => String(element.key).endsWith(":edit"));
  ((await editor())!.onInput as (text: string) => void)("my wording");

  assert.equal(await mod.escPane("retro-memory"), true, "out of the editor");
  assert.equal(await editor(), undefined);
  assert.equal(mod.shown.has("retro-memory"), true);
  await pressed(await mod.paneTree("retro-memory"), (element) => String(element.key).endsWith(":edit"));
  assert.equal((await editor())?.value, "my wording");

  assert.equal(await mod.escPane("retro-memory"), true);
  assert.equal(await mod.escPane("retro-memory"), true, "out of the reader");
  assert.equal(mod.shown.has("retro-memory"), false);
  assert.equal(await mod.escPrompt(), true, "then the band");
  assert.equal(await mod.escPrompt(), false);
});

test("with the preview off Esc is left as it was, at the prompt, in the pane and on a jump's chat", async () => {
  const mod = await start({ onePress: false, needsYou: ["older"] });
  await mod.command("mission-next");
  assert.equal(mod.panes.at(-1)?.closeOnEscape, undefined);
  await mod.command("mission-control-workflows");

  assert.equal(await mod.escPrompt(), false);
  assert.equal(await mod.escPane(), false);
  assert.equal(mod.shown.has(PANE), true);
  assert.equal(keyed(await mod.band(), "hints"), undefined);
});

test("a chat already full width takes Esc back to the list once the preview goes on", async () => {
  const mod = await start({ onePress: false, needsYou: ["older"] });
  await mod.command("mission-next");
  assert.equal(mod.panes.at(-1)?.closeOnEscape, undefined);

  mod.turnPreviewOn();
  await mod.command("mission-control-dispatch", "bugfix");

  assert.equal(mod.panes.at(-1)?.closeOnEscape, true);
  assert.equal(mod.panes.at(-1)?.placement, "full");
});

test("a revised review does not open its editor on the old revision's words", async () => {
  const mod = await start();
  await mod.command("mission-key-retro");
  const press = async (tree: unknown, match: (key: string) => boolean) => {
    const button = elements(tree).find((element) => element.type === "Button" && match(String(element.key)));
    assert.ok(button, "the button is drawn");
    await (button.onPress as () => unknown)();
    for (let turn = 0; turn < 20; turn += 1) await new Promise((done) => setImmediate(done));
  };
  const editor = async () => elements(await mod.paneTree("retro-memory")).find((element) => element.type === "Input");
  const open = async () => {
    await press(await mod.band(), (key) => key.startsWith("retro-band:memory:"));
    await press(await mod.paneTree("retro-memory"), (key) => key.endsWith(":edit"));
  };

  await open();
  ((await editor())!.onInput as (text: string) => void)("words for the old text");
  await mod.escPane("retro-memory");
  await mod.escPane("retro-memory");
  mod.reviseReview();
  await mod.tick();
  await open();

  assert.notEqual((await editor())?.value, "words for the old text");
});

test("the line of screen keys names what is bound and what waits, and draws only in a terminal", async () => {
  const bound = { ...COMBOS } as Record<string, string>;
  delete bound["ctrl+f"];
  const mod = await start({ needsYou: ["older"], bound });
  await mod.command("mission-control-sessions");

  assert.match(words(await mod.band(160)), /Ctrl\+S Sessions · Ctrl\+Q Inbox \(1\) · Ctrl\+L Launch · Ctrl\+G Retro.* · mctl setup binds Flows/);
  assert.doesNotMatch(words(await mod.band(160, "desktop")), /Ctrl\+/);
});

test("the line of screen keys stands in for the banner's buttons", async () => {
  const mod = await start();
  await mod.command("mission-control-sessions");
  const buttons = elements(await mod.band(160)).filter((element) => element.type === "Button").map((element) => element.key);
  for (const gone of ["inbox-toggle", "launcher-toggle", "workflows", "retros"]) assert.ok(!buttons.includes(gone), gone);
});
