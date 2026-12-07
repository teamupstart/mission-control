import type { PiContext, PiEvent, PiTool } from "../../src/pi/api.ts";
import type {
  PiCommandOptions,
  PiComponent,
  PiHeadlessApi,
  PiKeybindings,
  PiOverlayHandle,
  PiOverlayOptions,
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
  "app.clear": ["\u0003"],
  "app.exit": ["\u0004"],
  "app.suspend": ["\u001a"],
  "tui.select.confirm": ["\r"],
  "tui.select.cancel": ["\u001b"],
  "tui.select.up": ["\u001b[A"],
  "tui.select.down": ["\u001b[B"],
};

export const KEYBINDINGS: PiKeybindings = { matches: (data, action) => (KEYS[action] ?? []).includes(data) };

interface OpenCustom {
  component: PiComponent;
  overlay: boolean;
  options: PiOverlayOptions | undefined;
  handle: PiOverlayHandle & { hidden: boolean; readonly focused: boolean };
  done: (value: unknown) => void;
  settled: Promise<unknown>;
}

/** Pi's prompt, as the focus model sees it: one component, which another extension may replace. */
export interface FakeEditor { readonly editor: true; id: number }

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

  /**
   * Who has the keyboard, as pi-tui keeps it: the prompt (`editor`), an overlay's component, or
   * nothing. The rules below are pi-tui's own (`showOverlay` and its handle), so a test sees the
   * focus moves a person would.
   */
  editor: FakeEditor = { editor: true, id: 1 };
  focusOwner: unknown = this.editor;
  /** Another extension sets its own editor (a custom editor at session start): the old one is gone. */
  replaceEditor(): void {
    const replaced = this.focusOwner === this.editor;
    this.editor = { editor: true, id: this.editor.id + 1 };
    if (replaced) this.focusOwner = this.editor;
  }

  readonly terminal = { columns: 100, rows: 40 };
  readonly tui: PiTui = {
    requestRender: () => { this.renders += 1; },
    terminal: this.terminal,
    getFocusedComponent: () => this.focusOwner,
  };

  /** The frontmost visible overlay that takes the keyboard, other than `except`, as pi-tui picks it. */
  private topCapturing(except?: OpenCustom): OpenCustom | undefined {
    return [...this.customs].reverse().find((c) => c !== except && c.overlay && !c.handle.hidden && c.options?.nonCapturing !== true);
  }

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
      // Pi resolves a function `overlayOptions` once, when the overlay opens, and reads the result on every render.
      const resolved = typeof options?.overlayOptions === "function" ? options.overlayOptions() : options?.overlayOptions;
      let preFocus: unknown = null;
      const entry: OpenCustom = {
        component: undefined as unknown as PiComponent,
        overlay: options?.overlay === true,
        options: resolved,
        handle: undefined as unknown as OpenCustom["handle"],
        done: () => undefined,
        settled,
      };
      const capturing = resolved?.nonCapturing !== true;
      const isFocused = () => this.focusOwner === entry.component;
      const handBack = () => { this.focusOwner = this.topCapturing(entry)?.component ?? preFocus; };
      const handle = {
        hidden: false,
        get focused() { return isFocused(); },
        focus: () => { if (!handle.hidden) this.focusOwner = entry.component; },
        unfocus: (unfocusOptions?: { target?: unknown }) => {
          if (!isFocused()) return;
          if (unfocusOptions) this.focusOwner = unfocusOptions.target ?? null;
          else handBack();
        },
        setHidden: (hidden: boolean) => {
          if (handle.hidden === hidden) return;
          handle.hidden = hidden;
          if (hidden && isFocused()) handBack();
          // Shown again, a capturing overlay takes the keyboard back.
          if (!hidden && capturing) this.focusOwner = entry.component;
        },
        isHidden: () => handle.hidden,
        isFocused,
      };
      entry.handle = handle;
      const done = (value: T) => {
        const index = this.customs.indexOf(entry);
        if (index >= 0) this.customs.splice(index, 1);
        if (this.focusOwner === entry.component) this.focusOwner = this.topCapturing()?.component ?? preFocus;
        resolve(value);
      };
      entry.done = done as (value: unknown) => void;
      void Promise.resolve(factory(this.tui, PLAIN_THEME, KEYBINDINGS, done as (result: unknown) => void)).then((component) => {
        entry.component = component;
        this.customs.push(entry);
        preFocus = this.focusOwner;
        if (!entry.overlay || capturing) this.focusOwner = component;
        options?.onHandle?.(entry.handle);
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

  /** The keys that reached the prompt itself, after the listeners and any focused component. */
  readonly editorKeys: string[] = [];

  /**
   * A raw key: the listeners see it in order; one that consumes it takes it, one that rewrites it
   * passes the rewrite on. Whatever is left reaches whatever has the keyboard: a component, the
   * prompt (where a character is typed), or nothing at all, as after focus went to a replaced editor.
   */
  key(data: string): boolean {
    let current = data;
    for (const listener of Array.from(this.inputListeners)) {
      const answer = listener(current);
      if (answer?.consume) return true;
      if (answer?.data !== undefined) current = answer.data;
    }
    this.passed.push(current);
    const focused = this.customs.find((custom) => custom.component === this.focusOwner && !custom.handle.hidden);
    if (focused) {
      focused.component.handleInput?.(current);
      return true;
    }
    if (this.focusOwner !== this.editor) return false;
    this.editorKeys.push(current);
    if (current.length === 1 && current >= " ") this.editorText += current;
    return false;
  }

  /** Types `text` one key at a time. */
  type(text: string): void {
    for (const ch of text) this.key(ch);
  }

  /** The options an overlay was opened with, as Pi reads them at this render. */
  overlayWidth(custom: OpenCustom | undefined = this.overlay()): unknown {
    return custom?.options?.width;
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
