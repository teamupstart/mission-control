import type { PiContext, PiEvent, PiTool } from "../../src/pi/api.ts";
import type {
  PiCommandOptions,
  PiComponent,
  PiHeadlessApi,
  PiKeybindings,
  PiOverlayHandle,
  PiTheme,
  PiTui,
  PiUI,
  PiUiContext,
  PiWidgetFactory,
} from "../../src/pi/headless/types.ts";

/**
 * A Pi double for the headless surfaces: it records registrations, renders widgets and overlays
 * to plain lines, and lets a test fire events, type keys and submit prompts. No model is called.
 */

/** A theme that draws no colour, so a test reads the words. `bold` marks nothing either. */
export const PLAIN_THEME: PiTheme = { fg: (_color, text) => text, bold: (text) => text };

const KEYS: Record<string, string[]> = {
  "tui.select.confirm": ["\r"],
  "tui.select.cancel": ["\u001b"],
  "tui.select.up": ["\u001b[A"],
  "tui.select.down": ["\u001b[B"],
};

export const KEYBINDINGS: PiKeybindings = { matches: (data, action) => (KEYS[action] ?? []).includes(data) };

interface OpenCustom {
  component: PiComponent;
  overlay: boolean;
  handle: PiOverlayHandle & { hidden: boolean; focused: boolean };
  done: (value: unknown) => void;
  settled: Promise<unknown>;
}

export class FakePi implements PiHeadlessApi {
  readonly handlers = new Map<string, ((event: PiEvent, ctx: PiContext) => Promise<unknown>)[]>();
  readonly commands = new Map<string, PiCommandOptions>();
  readonly shortcuts = new Map<string, (ctx: PiUiContext) => Promise<void> | void>();
  readonly tools = new Map<string, PiTool>();
  readonly entries: { customType: string; data: unknown }[] = [];
  readonly renderers = new Map<string, unknown>();
  readonly notices: { message: string; type: string }[] = [];
  readonly widgets = new Map<string, string[] | PiWidgetFactory>();
  readonly customs: OpenCustom[] = [];
  readonly inputListeners = new Set<(data: string) => { consume?: boolean; data?: string } | undefined>();
  editorText = "";
  workingMessage: string | undefined;
  width = 100;
  rows = 40;
  renders = 0;
  entriesInSession: { type: string }[] = [];
  sessionId = "pi-session-1";
  cwd = "/repo";

  readonly tui: PiTui = { requestRender: () => { this.renders += 1; }, terminal: { columns: 100, rows: 40 } };

  readonly ui: PiUI = {
    theme: PLAIN_THEME,
    notify: (message, type = "info") => { this.notices.push({ message, type }); },
    setWidget: (key, content) => {
      if (content === undefined) this.widgets.delete(key);
      else this.widgets.set(key, content);
    },
    onTerminalInput: (handler) => {
      this.inputListeners.add(handler);
      return () => this.inputListeners.delete(handler);
    },
    getEditorText: () => this.editorText,
    setEditorText: (text) => { this.editorText = text; },
    setWorkingMessage: (message) => { this.workingMessage = message; },
    custom: <T>(factory: Parameters<PiUI["custom"]>[0], options?: Parameters<PiUI["custom"]>[1]) => {
      let resolve!: (value: T) => void;
      const settled = new Promise<T>((r) => { resolve = r; });
      const handle = {
        hidden: false,
        focused: true,
        focus() { this.focused = true; },
        unfocus() { this.focused = false; },
        setHidden(hidden: boolean) { this.hidden = hidden; },
        isHidden() { return this.hidden; },
        isFocused() { return this.focused; },
      };
      const entry: OpenCustom = { component: undefined as unknown as PiComponent, overlay: options?.overlay === true, handle, done: () => undefined, settled };
      const done = (value: T) => {
        const index = this.customs.indexOf(entry);
        if (index >= 0) this.customs.splice(index, 1);
        resolve(value);
      };
      entry.done = done as (value: unknown) => void;
      void Promise.resolve(factory(this.tui, PLAIN_THEME, KEYBINDINGS, done as (result: unknown) => void)).then((component) => {
        entry.component = component;
        this.customs.push(entry);
        options?.onHandle?.(handle);
      });
      return settled;
    },
  };

  on(event: string, handler: (event: PiEvent, ctx: PiContext) => Promise<unknown>): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }
  registerTool(tool: PiTool): void { this.tools.set(tool.name, tool); }
  registerCommand(name: string, options: PiCommandOptions): void { this.commands.set(name, options); }
  registerShortcut(shortcut: string, options: { handler: (ctx: PiUiContext) => Promise<void> | void }): void {
    this.shortcuts.set(shortcut, options.handler);
  }
  appendEntry(customType: string, data?: unknown): void { this.entries.push({ customType, data }); }
  registerEntryRenderer(customType: string, renderer: unknown): void { this.renderers.set(customType, renderer); }

  context(over: Partial<PiUiContext> = {}): PiUiContext {
    return {
      cwd: this.cwd,
      sessionManager: { getSessionId: () => this.sessionId, getSessionFile: () => undefined, getEntries: () => this.entriesInSession },
      getContextUsage: () => undefined,
      ui: this.ui,
      hasUI: true,
      mode: "tui",
      ...over,
    };
  }

  /** Fires `event` at every handler in registration order; returns the first defined result. */
  async fire(type: string, event: Partial<PiEvent> = {}, ctx: PiUiContext = this.context()): Promise<unknown> {
    let result: unknown;
    for (const handler of this.handlers.get(type) ?? []) {
      const answer = await handler({ type, ...event } as PiEvent, ctx);
      if (result === undefined && answer !== undefined) result = answer;
    }
    return result;
  }

  async command(name: string, args = "", ctx: PiUiContext = this.context()): Promise<void> {
    const command = this.commands.get(name);
    if (!command) throw new Error(`no command /${name}`);
    await command.handler(args, ctx);
  }

  /** What reached Pi itself after the listeners: each key, or the replacement a listener gave. */
  readonly passed: string[] = [];

  /**
   * A raw key: the listeners see it in order; one that consumes it takes it, one that rewrites it
   * passes the rewrite on. Whatever is left reaches the focused overlay, or is typed at the prompt.
   */
  key(data: string): boolean {
    let current = data;
    for (const listener of Array.from(this.inputListeners)) {
      const answer = listener(current);
      if (answer?.consume) return true;
      if (answer?.data !== undefined) current = answer.data;
    }
    this.passed.push(current);
    const focused = this.customs.find((custom) => custom.overlay && custom.handle.focused && !custom.handle.hidden);
    if (focused) {
      focused.component.handleInput?.(current);
      return true;
    }
    if (current.length === 1 && current >= " ") this.editorText += current;
    return false;
  }

  /** The lines a widget draws at the current width. */
  widget(key: string): string[] {
    const content = this.widgets.get(key);
    if (!content) return [];
    return Array.isArray(content) ? content : content(this.tui, PLAIN_THEME).render(this.width);
  }

  overlay(): OpenCustom | undefined {
    return this.customs.find((custom) => custom.overlay);
  }
}

/** A daemon double: each path answers from `routes`, recording every call. */
export function fakeFetcher(routes: Record<string, (body: unknown) => { status: number; body: unknown }>) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  return {
    calls,
    /** The calls made to `path` (an exact path, or a prefix ending in `/`). */
    callsTo: (path: string) => calls.filter((call) => (path.endsWith("/") ? call.path.startsWith(path) : call.path.split("?")[0] === path)),
    fetcher: {
      baseUrl: "http://127.0.0.1:7417",
      fetch: async (path: string, init?: { method?: string; body?: unknown }) => {
        calls.push({ method: init?.method ?? "GET", path, body: init?.body });
        const bare = path.split("?")[0]!;
        // An exact route wins; a route ending in `/*` answers every path under it.
        const key = Object.keys(routes).find((route) => bare === route)
          ?? Object.keys(routes).find((route) => route.endsWith("/*") && bare.startsWith(route.slice(0, -1)));
        if (!key) return { status: 404, text: "{}" };
        const answer = routes[key]!(init?.body);
        return { status: answer.status, text: JSON.stringify(answer.body) };
      },
    },
  };
}

/** Lets queued promise callbacks and zero-delay timers run. */
export async function settle(times = 5): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
}
