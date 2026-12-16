import type { PanelMod } from "../../src/server/herdr-panels/mods.ts";

/**
 * Runs a generated panel mod's `main.js` with Herdr's modules stubbed, as the earlier board test did
 * runs the old board: the code under test is the text that ships. `exec` answers HTTP calls from a
 * function the test gives; `run`, `notify`, `setBadge` and the rest record what the mod asked for.
 * Each request records its method and whether it carried the token: the panels read the daemon's
 * view models with it and make every operator call on `/api` without it.
 */

export type Reply = { code: number; stdout?: string; stderr?: string };
export interface DaemonRequest {
  url: string;
  path: string;
  method: string;
  /** The token file a read passed to curl, or null for an operator call, which carries no token. */
  tokenFile: string | null;
  body?: Record<string, unknown>;
}
export type ExecHandler = (request: DaemonRequest) => Reply | Promise<Reply> | undefined;

export interface Cx {
  spawn(task: (cx: Cx) => Promise<void> | void): void;
  notify(): void;
  focus_handle(): { focus(): void; is_focused(): boolean; release(): boolean };
  timer: { after(ms: number, fn: (cx: Cx) => void): void; every(ms: number, fn: (cx: Cx) => void): void };
}

export interface Field {
  value(): string;
  text: string;
  placeholder: string;
  released: boolean;
  focused: boolean;
  focus(): void;
  blur(): void;
  /** Fire the field's own submit event, as Enter in it does. */
  submit(event?: { shift?: boolean; secondary?: boolean }): void;
}

export interface LoadOptions {
  exec?: ExecHandler;
  execCommand?: (file: string, args: string[]) => Promise<Reply>;
  /** daemon.json text; absent means the default daemon, null means the file is missing. */
  daemon?: string | null;
  shared?: Map<string, unknown>;
  cwd?: string | null;
  visible?: boolean;
  props?: Record<string, unknown>;
  /** Checks that the mod is not asked to start work. */
  checking?: boolean;
  /** What `panes()` answers: every pane in every tab. */
  panes?: Array<Record<string, unknown>>;
  /** What `settings()` answers. */
  settings?: Record<string, unknown>;
}

export const APP_HOME = "/home/herdr-app";

const PARAMS = [
  "View", "div", "image", "svg", "Popover", "v_flex", "h_flex", "InputState", "Input", "TextareaState", "Textarea", "TextView",
  "exec", "props", "theme", "notify", "playSound", "setBadge", "run", "focused", "shared", "setShared",
  "appHome", "readTextFile", "window", "openOverlay", "closeOverlay", "checking", "nextCommand", "home", "localStorage",
  "settings", "panes",
];

export const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

export const DAEMON_URL = "http://127.0.0.1:7317";
export const TOKEN_FILE = "/state/mission/token";

/** The daemon file the install writes. */
export const daemonJson = (over: Record<string, unknown> = {}) => JSON.stringify({ version: 1, url: DAEMON_URL, tokenFile: TOKEN_FILE, ...over });

export function loadPanel(mod: PanelMod, options: LoadOptions = {}) {
  const store = options.shared ?? new Map<string, unknown>();
  const drawn: string[] = [];
  const trace: Array<[string, unknown]> = [];
  const handlers = new Map<string, (event: unknown, cx: Cx) => void>();
  /** `on_hover` and a popover's `on_open_change`, by the id they were drawn under. */
  const hovers = new Map<string, (hovered: boolean, cx: Cx) => void>();
  const openChanges = new Map<string, (open: boolean, cx: Cx) => void>();
  const keyHandlers: Array<(event: unknown, cx: Cx) => void> = [];
  let currentId = "";
  const chain: unknown = new Proxy(function () {}, {
    get: (_target, name) => {
      if (name === "id") return (id: string) => ((currentId = id), drawn.push(id), trace.push(["id", id]), chain);
      if (name === "on_click") return (fn: (event: unknown, cx: Cx) => void) => (handlers.set(currentId, fn), chain);
      if (name === "on_hover") return (fn: (hovered: boolean, cx: Cx) => void) => (hovers.set(currentId, fn), chain);
      if (name === "on_open_change") return (fn: (open: boolean, cx: Cx) => void) => (openChanges.set(currentId, fn), chain);
      if (name === "on_key_down") return (fn: (event: unknown, cx: Cx) => void) => (keyHandlers.push(fn), chain);
      if (name === "when") return (on: unknown, fn: (el: unknown) => unknown) => (on ? fn(chain) : chain);
      if (name === "children") return (items: unknown[]) => (trace.push(["children", items.length]), chain);
      if (typeof name === "string") return (arg: unknown) => (trace.push([name, arg]), chain);
      return chain;
    },
    apply: () => chain,
  });

  const ran: Array<[string, Record<string, unknown>]> = [];
  const execs: string[][] = [];
  const requests: DaemonRequest[] = [];
  const notified: Array<Record<string, unknown>> = [];
  const sounds: string[] = [];
  const badges: Array<string | null> = [];
  const overlays: Array<Record<string, unknown>> = [];
  const closed: string[] = [];
  const afters: Array<{ ms: number; fn: (cx: Cx) => void }> = [];
  const intervals: Array<{ ms: number; fn: (cx: Cx) => void }> = [];
  const fields: Field[] = [];
  const waiters: Array<(command: string) => void> = [];
  const pending: string[] = [];
  let notifies = 0;
  let visible = options.visible ?? true;
  let cwd = options.cwd ?? null;
  let panesNow = options.panes ?? [];

  const makeField = (placeholder: string | undefined): Field => {
    const on: Record<string, (event: unknown, cx: Cx) => void> = {};
    const field: Field & { on: (event: string, fn: (event: unknown, cx: Cx) => void) => boolean; release: () => boolean; set_value: (v: string) => void } = {
      text: "", placeholder: placeholder ?? "", released: false, focused: false,
      value: () => field.text,
      set_value: (v) => { field.text = v; },
      on: (event, fn) => ((on[event] = fn), true),
      focus: () => { field.focused = true; on.focus?.({}, cx); },
      blur: () => { field.focused = false; on.blur?.({}, cx); },
      submit: (event = {}) => on.submit?.(event, cx),
      release: () => ((field.released = true), true),
    };
    fields.push(field);
    return field;
  };

  const cx: Cx = {
    spawn: (task) => void task(cx),
    notify: () => void (notifies += 1),
    focus_handle: () => ({ focus: () => {}, is_focused: () => false, release: () => true }),
    timer: { after: (ms, fn) => void afters.push({ ms, fn }), every: (ms, fn) => void intervals.push({ ms, fn }) },
  };

  const theme = new Proxy({}, { get: (_t, name) => `#${String(name)}` });
  const files = new Map<string, string>();
  const daemonText = options.daemon === undefined ? daemonJson() : options.daemon;
  if (daemonText !== null) files.set(`${APP_HOME}/mods/mission-control-panels/daemon.json`, daemonText);
  const exec = async (file: string, args: string[]): Promise<Reply> => {
    const argv = [file, ...args];
    execs.push(argv);
    if (options.execCommand) return options.execCommand(file, args);
    if (file === "open") return { code: 0, stdout: "" };
    const url = new URL(args[args.indexOf("--url") + 1]!);
    const data = args.indexOf("--data-binary");
    const method = args.indexOf("--request");
    const request: DaemonRequest = {
      url: url.origin,
      path: url.pathname + url.search,
      method: method === -1 ? "GET" : args[method + 1]!,
      // A read's script takes the token file before curl's own arguments.
      tokenFile: args[3] === "--max-time" ? null : args[3]!,
      ...(data === -1 ? {} : { body: JSON.parse(args[data + 1]!) }),
    };
    requests.push(request);
    return (await options.exec?.(request)) ?? new Promise<Reply>(() => {});
  };

  const stubs: Record<string, unknown> = {
    View: class {},
    div: chain, image: (path: string) => (trace.push(["image", path]), chain),
    svg: (path: string) => (trace.push(["svg", path]), chain),
    Popover: { new: (id: string) => ((currentId = id), drawn.push(id), trace.push(["id", id]), chain) },
    v_flex: chain, h_flex: chain, Input: { new: () => chain }, Textarea: { new: () => chain },
    InputState: { new: (o?: { placeholder?: string }) => makeField(o?.placeholder) },
    TextareaState: { new: (o?: { placeholder?: string }) => makeField(o?.placeholder) },
    TextView: { markdown: (id: string, text: string) => (trace.push(["markdown", text]), drawn.push(id), chain) },
    exec,
    props: () => options.props ?? { overlay: "ov1" },
    theme: () => theme,
    notify: (n: Record<string, unknown>) => (notified.push(n), "n1"),
    playSound: (s: string) => (sounds.push(s), null),
    setBadge: (b: string | null) => (badges.push(b), null),
    run: (name: string, args: Record<string, unknown>) => (ran.push([name, args ?? {}]), null),
    focused: () => (cwd === null ? null : { space: "sp", tab: "tb", pane: "p", terminal: "t", shown: null, agent: null, cwd, selection: null }),
    shared: (key: string) => store.get(key) ?? null,
    setShared: (key: string, value: unknown) => (store.set(key, value), null),
    appHome: () => APP_HOME,
    readTextFile: async (path: string) => files.get(path) ?? null,
    window: () => ({ visible }),
    openOverlay: (spec: Record<string, unknown>) => (overlays.push(spec), "ov-new"),
    closeOverlay: (id: string) => (closed.push(id), null),
    checking: () => options.checking ?? false,
    nextCommand: () => (pending.length > 0 ? Promise.resolve(pending.shift()!) : new Promise<string>((resolve) => waiters.push(resolve))),
    home: () => "/home/person",
    settings: () => options.settings ?? { font_family: "Mono Test" },
    panes: () => panesNow,
    localStorage: { getItem: (k: string) => (store.get(`ls:${k}`) as string | undefined) ?? null, setItem: (k: string, v: string) => void store.set(`ls:${k}`, v) },
  };

  const source = mod.main.replace(/^import .*$/gm, "");
  const className = /export default class (\w+)/.exec(source)?.[1];
  if (!className) throw new Error("no default class");
  const names = [...source.matchAll(/^(?:async )?function (\w+)/gm), ...source.matchAll(/^const (\w+) =/gm)].map((m) => m[1]);
  const body = `${source.replace("export default class", "class")}\nreturn { Mod: ${className}, helpers: { ${names.join(", ")} } };`;
  const loaded = new Function(...PARAMS, body)(...PARAMS.map((name) => stubs[name])) as {
    Mod: new () => Record<string, any>;
    helpers: Record<string, any>;
  };
  const instance = new loaded.Mod();
  instance.init({}, cx);

  return {
    mod: instance,
    helpers: loaded.helpers,
    cx, store, drawn, trace, handlers, hovers, openChanges, keyHandlers, ran, execs, requests, notified, sounds, badges, overlays, closed, afters, intervals, fields,
    get notifies() { return notifies; },
    setVisible: (value: boolean) => void (visible = value),
    setCwd: (value: string | null) => void (cwd = value),
    setPanes: (value: Array<Record<string, unknown>>) => void (panesNow = value),
    /** Deliver a key command to the mod, as Herdr's nextCommand does. */
    sendCommand: (command: string) => (waiters.length > 0 ? waiters.shift()!(command) : void pending.push(command)),
    /** Draw once and say every text child, in order. */
    texts: () => trace.filter(([name, arg]) => name === "child" && typeof arg === "string").map(([, arg]) => arg as string),
    /** The single theme-coloured text drawn, for colour assertions. */
    render: () => {
      drawn.length = 0;
      trace.length = 0;
      handlers.clear();
      hovers.clear();
      openChanges.clear();
      keyHandlers.length = 0;
      instance.render(cx);
    },
    /** Tick every `cx.timer.every` timer once, as the app's clock would. */
    tick: () => { for (const t of intervals) t.fn(cx); },
  };
}

export type Panel = ReturnType<typeof loadPanel>;

export const json = (value: unknown): Reply => ({ code: 0, stdout: JSON.stringify(value) + "\n200" });
export const failed = (reason: string, error: string): Reply => {
  if (reason === "unreachable") return { code: 7, stderr: error };
  if (reason === "preview-off") return { code: 0, stdout: JSON.stringify({ error, feature: "headless-mode" }) + "\n404" };
  return { code: 0, stdout: JSON.stringify({ error }) + "\n409" };
};

/** One task of the daemon's `/dispatch/inbox` answer. */
export const inboxItem = (over: Record<string, unknown> = {}) => ({
  taskId: "t1", title: "Fix", state: "running", kind: "code", agent: "claude", model: null,
  repoRoot: "/w/a", repoName: "a", changedAt: 100, pending: null, run: null, pr: null, ...over,
});

/** A question waiting on the operator, as the inbox's `pending` carries it. */
export const pendingQuestion = (over: Record<string, unknown> = {}) => ({
  kind: "question", reviewId: "rv1", question: "Which store?", options: ["Redis", "Postgres"], allowsText: true, revisionHash: null, link: null, ...over,
});

/** The daemon's `/dispatch/inbox?repo=*` answer: the items, the ids that need the operator, and its counts. */
export const inboxOf = (items: unknown[] = [], needsYou: string[] = [], extra: Record<string, unknown> = {}) =>
  ({ items, needsYou, global: { running: 1, waiting: 0, blocked: 0, queued: 0, ready: 0, slots: { used: 1, ceiling: 20 } }, ...extra });

/**
 * Answers the Status poller's three reads: the inbox from a queue (an empty queue hangs, as a slow
 * daemon does), the sessions and the roster from fixed answers.
 */
export function daemonRoutes(
  routes: { inbox?: Array<Reply | Promise<Reply>>; sessions?: Reply; roster?: Reply; other?: ExecHandler },
  calls: DaemonRequest[] = [],
): ExecHandler {
  return (request) => {
    calls.push(request);
    if (request.path === "/dispatch/inbox?repo=%2A") return routes.inbox?.shift();
    if (request.path === "/api/sessions") return routes.sessions ?? json([]);
    if (request.path === "/dispatch/residents/profiles") return routes.roster ?? json({ profiles: [] });
    return routes.other?.(request);
  };
}

/** A tree with the given needs and groups, as the Status mod writes it. */
export const treeOf = (needsYou: unknown[] = [], groups: unknown[] = [], residents: unknown[] = []) =>
  ({ needsYou, groups, residents, dashboardUrl: "http://127.0.0.1:7317/" });

/** The shared state the Status mod writes for a tree. */
export const treeState = (tree: unknown) => ({ tree, error: null, at: 1 });

export const QUESTION = { reviewId: "rv1", kind: "question", question: "Which store?", options: ["Redis", "Postgres"], allowsText: true, revisionHash: null, summary: null };
export const need = (over: Record<string, unknown> = {}) => ({
  taskId: "t1", revision: "r1", title: "Fix", line: "question", link: null, alert: true, repoRoot: "/w/a", request: QUESTION, ...over,
});
export const asKind = (kind: string, over: Record<string, unknown> = {}) =>
  need({ request: { ...QUESTION, kind, options: [], allowsText: false, revisionHash: "h1", reviewId: `rv-${kind}`, ...over } });
