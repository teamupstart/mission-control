import type { PiApi, PiContext } from "../api.ts";

/**
 * The structural subset of Pi's extension UI that the headless surfaces use. Like `../api.ts`, it
 * imports nothing from Pi at runtime: the bundle loads through a symlink from the operator's
 * extension directory, so every Pi type here is written out by shape.
 */

/** Pi's theme: foreground tokens (`accent`, `muted`, `dim`, `success`, `warning`, `error`, `border`, ...). */
export interface PiTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

/** A Pi TUI component: lines for a width, and optionally keys while it has focus. */
export interface PiComponent {
  render(width: number): string[];
  handleInput?(data: string): void;
  invalidate(): void;
  dispose?(): void;
}

export interface PiTui {
  requestRender(force?: boolean): void;
  terminal: { readonly columns: number; readonly rows: number };
  /** The component that has the keyboard now: the prompt, a dialog or an overlay. */
  getFocusedComponent?(): unknown;
}

export type PiWidgetFactory = (tui: PiTui, theme: PiTheme) => PiComponent;

/** The handle `ctx.ui.custom(..., { overlay: true, onHandle })` gives an overlay. */
export interface PiOverlayHandle {
  focus(): void;
  unfocus(options?: { target?: unknown }): void;
  setHidden(hidden: boolean): void;
  isHidden(): boolean;
  isFocused(): boolean;
}

export interface PiOverlayOptions {
  anchor?: "center" | "top-left" | "top-right" | "bottom-left" | "bottom-right" | "top-center" | "bottom-center" | "left-center" | "right-center";
  width?: number | `${number}%`;
  minWidth?: number;
  maxHeight?: number | `${number}%`;
  margin?: number;
  /**
   * Never takes the keyboard by itself: not when shown, not when un-hidden, and not when another
   * overlay closes. Only `handle.focus()` gives it the keys.
   */
  nonCapturing?: boolean;
}

export interface PiKeybindings {
  matches(data: string, action: string): boolean;
}

export interface PiUI {
  readonly theme: PiTheme;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setWidget(key: string, content: string[] | PiWidgetFactory | undefined, options?: { placement?: "aboveEditor" | "belowEditor" }): void;
  onTerminalInput(handler: (data: string) => { consume?: boolean; data?: string } | undefined): () => void;
  getEditorText(): string;
  setEditorText(text: string): void;
  setWorkingMessage(message?: string): void;
  custom<T>(
    factory: (tui: PiTui, theme: PiTheme, keybindings: PiKeybindings, done: (result: T) => void) => PiComponent | Promise<PiComponent>,
    options?: { overlay?: boolean; overlayOptions?: PiOverlayOptions | (() => PiOverlayOptions); onHandle?: (handle: PiOverlayHandle) => void },
  ): Promise<T>;
}

/** The context Pi hands an event handler, with the parts the headless surfaces read. */
export interface PiUiContext extends PiContext {
  ui: PiUI;
  hasUI: boolean;
  mode?: "tui" | "rpc" | "json" | "print";
  sessionManager: PiContext["sessionManager"] & { getEntries?(): readonly { type: string }[] };
}

export interface PiCommandOptions {
  description?: string;
  handler: (args: string, ctx: PiUiContext) => Promise<void>;
}

/** The registration surface beyond `PiApi`: commands, shortcuts and custom transcript entries. */
export interface PiHeadlessApi extends PiApi {
  registerCommand(name: string, options: PiCommandOptions): void;
  registerShortcut(shortcut: string, options: { description?: string; handler: (ctx: PiUiContext) => Promise<void> | void }): void;
  appendEntry(customType: string, data?: unknown): void;
  registerEntryRenderer(customType: string, renderer: (entry: { data?: unknown }, options: { expanded: boolean }, theme: PiTheme) => PiComponent | undefined): void;
}

/** Whether `pi` carries the headless registration surface; an older Pi or a test double may not. */
export function hasHeadlessApi(pi: PiApi): pi is PiHeadlessApi {
  const api = pi as Partial<PiHeadlessApi>;
  return typeof api.registerCommand === "function" && typeof api.registerShortcut === "function"
    && typeof api.appendEntry === "function" && typeof api.registerEntryRenderer === "function";
}
