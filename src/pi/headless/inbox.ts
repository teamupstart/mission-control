import type { HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { fetchInbox, fetchLaunchContext, fetchResidents, fetchTranscript, postAnswer, postResidentAction, postSend, type DaemonResult } from "../../mod/client.ts";
import { createInboxController, type InboxController } from "../../modv2/hooks/inbox-controller.ts";
import { inboxNodes, type InboxActions } from "../../modv2/hooks/inbox-view.ts";
import { PI_CLIENT_WORDS } from "./client-words.ts";
import type { DaemonFetcher } from "./daemon.ts";
import { drawInboxNodes, windowed, type Focusable } from "./inbox-render.ts";
import { parseKey } from "./keys.ts";
import { PI_CHORDS } from "./shortcuts.ts";
import { cells, fit } from "./text.ts";
import type { PiComponent, PiKeybindings, PiOverlayHandle, PiOverlayOptions, PiTheme, PiTui, PiUI } from "./types.ts";

/**
 * Pi's inbox: modv2's inbox controller (`inbox-controller.ts`: polling, answers, plan approval,
 * residents, following a session) and its view (`inbox-view.ts`: the four tabs and the followed
 * conversation), drawn in one overlay. The overlay is anchored to the right, 45% wide, full width
 * in a terminal under 100 columns and while following a session. It starts hidden, opens without
 * the keyboard when something newly needs the person, and stays alive for the session, so closing
 * it never loses a draft or an open item.
 */

export const OVERLAY_TITLE = "Mission Control";
/** Below this many columns the overlay takes the whole width, as modv2's pane seats above the prompt. */
export const NARROW_BELOW = 100;
/**
 * Pi's own keys for leaving or clearing (Ctrl+C, Ctrl+D, Ctrl+Z by default). The inbox never keeps
 * them: pressed while it has the keyboard, it gives the keys back to the prompt and Pi acts on them.
 */
export const PI_LEAVE_ACTIONS = ["app.clear", "app.exit", "app.suspend"] as const;

export interface InboxHost {
  ui: PiUI;
  fetcher: DaemonFetcher;
  sessionId: string;
  cwd: string;
  register: () => Promise<DaemonResult<HomeSessionRegistrationAnswer>>;
  after: (ms: number, fn: () => void) => { cancel: () => void };
  now: () => number;
  /** The overlay was opened or closed, so the banner's toggle redraws. */
  changed: () => void;
}

export class PiInbox {
  readonly controller: InboxController;
  private handle: PiOverlayHandle | null = null;
  private done: (() => void) | null = null;
  private tui: PiTui | null = null;
  private visible = false;
  private focus = 0;
  private shape = "";
  /** The focus is still where the view put it, not the person: it moves to the first card when the list arrives. */
  private seeding = false;
  private columns = 120;
  private keybindings: PiKeybindings | null = null;
  /** What had the keyboard when the inbox took it (the prompt, or a dialog), so Esc gives it back there. */
  private returnTo: unknown = undefined;
  private readonly unlisten: () => void;

  constructor(private readonly host: InboxHost) {
    const { fetcher, sessionId, cwd } = host;
    this.controller = createInboxController({
      register: host.register,
      inbox: () => fetchInbox(fetcher, { repoRoot: null, sessionId }),
      residents: () => fetchResidents(fetcher, { repoRoot: null, sessionId }),
      transcript: (taskId, since) => fetchTranscript(fetcher, { taskId, sessionId, since }),
      launchContext: (taskId) => fetchLaunchContext(fetcher, { taskId, sessionId }),
      send: (taskId, text) => postSend(fetcher, taskId, { sessionId, text }),
      answer: (request) => postAnswer(fetcher, { ...request, sessionId, cwd }),
      residentAction: (runId, action) => postResidentAction(fetcher, runId, action, { sessionId, cwd }),
      after: host.after,
      now: async () => host.now(),
      redraw: () => this.tui?.requestRender(),
      log: () => undefined,
      // Pi reads the chords from raw input, before the prompt or a field in the inbox sees them.
      chordsInFields: true,
      client: PI_CLIENT_WORDS,
    });
    // Pi reads the default chords (`shortcuts.ts`); there is no keybindings file to rebind them in.
    this.controller.setChords(PI_CHORDS);
    // Read before the focused overlay gets the key, so a leave key lands on the prompt instead.
    this.unlisten = host.ui.onTerminalInput((data) => {
      if (this.isFocused() && PI_LEAVE_ACTIONS.some((action) => this.keybindings?.matches(data, action))) this.releaseFocus();
      return undefined;
    });
  }

  /** `ctrl+x i` from a followed conversation or the sheet: back to the list, with the keys on it. */
  toList(): boolean {
    if (!this.visible || !this.controller.toList()) return false;
    this.takeFocus();
    this.tui?.requestRender();
    return true;
  }

  /** `ctrl+x 1` to `9`, `ctrl+x r 1` to `9`, `]` and `[`: the session or resident to follow, as modv2 picks it. */
  async jump(target: { kind: "session" | "resident"; slot: number } | { kind: "step"; delta: 1 | -1 }): Promise<string | null> {
    const outcome = target.kind === "step" ? await this.controller.step(target.delta) : await this.controller.slot(target.kind, target.slot);
    if (outcome.kind === "refused") return outcome.text;
    if (!this.visible) this.show(true);
    this.controller.follow(outcome.target);
    this.takeFocus();
    this.tui?.requestRender();
    return null;
  }

  /** `ctrl+x /`: shows or hides the shortcut sheet, opening and focusing the inbox to show it. */
  toggleSheet(): void {
    if (this.controller.toggleSheet()) this.focusIn();
    this.tui?.requestRender();
  }

  /** Whether the shortcuts are on, as the daemon last answered; the banner names `ctrl+x i` only then. */
  shortcutsOn(): boolean {
    return this.controller.snapshot().shortcuts !== null;
  }

  isOpen(): boolean {
    return this.visible;
  }

  isFocused(): boolean {
    return this.visible && (this.handle?.isFocused() ?? false);
  }

  /** Shows the overlay; with `focus`, the keys go to it, otherwise they stay at the prompt. */
  show(focus: boolean): void {
    if (!this.visible) this.controller.back();
    this.visible = true;
    this.controller.setShown(true);
    if (!this.handle) this.create(focus);
    else {
      this.handle.setHidden(false);
      if (focus) this.takeFocus();
    }
    this.host.changed();
  }

  /** Puts the keys on the overlay, showing it first. */
  focusIn(): void {
    if (!this.visible) this.show(true);
    else this.takeFocus();
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.controller.setShown(false);
    this.releaseFocus();
    this.handle?.setHidden(true);
    this.host.changed();
  }

  /**
   * Gives the overlay the keyboard, remembering what had it. Pi would otherwise hand the keys back to
   * whatever was focused when the overlay was created, which another extension may have replaced
   * since (a custom editor is set at session start too), leaving no prompt to type in.
   */
  private takeFocus(): void {
    const handle = this.handle;
    if (!handle) return;
    if (!handle.isFocused()) this.returnTo = this.tui?.getFocusedComponent?.();
    handle.focus();
  }

  /** Gives the keyboard back to what had it before the overlay took it. */
  private releaseFocus(): void {
    const handle = this.handle;
    if (!handle?.isFocused()) return;
    const target = this.returnTo;
    this.returnTo = undefined;
    if (target) handle.unfocus({ target });
    else handle.unfocus();
  }

  /** `ctrl+x i` on the list: closed opens and focuses it, open without the keys focuses it, focused closes it. */
  cycle(): "opened" | "focused" | "closed" {
    if (!this.visible) {
      this.show(true);
      return "opened";
    }
    if (!this.isFocused()) {
      this.takeFocus();
      return "focused";
    }
    this.hide();
    return "closed";
  }

  stop(): void {
    this.unlisten();
    this.controller.stop();
    this.visible = false;
    const done = this.done;
    this.done = null;
    this.handle = null;
    done?.();
  }

  /** Full width while following a session, or in a terminal under `NARROW_BELOW` columns; 45% otherwise. */
  overlayWidth(): "100%" | "45%" {
    const columns = this.tui?.terminal.columns ?? this.columns;
    return this.controller.following() || columns < NARROW_BELOW ? "100%" : "45%";
  }

  /**
   * The overlay's placement. Pi reads an overlay's options on every render but resolves an
   * `overlayOptions` function only when the overlay opens, so the width is a getter: it follows the
   * terminal's width and a followed session for the life of the overlay. The overlay is
   * non-capturing, so it takes the keyboard only from `takeFocus`: never when a quiet open or Pi
   * shows it, and never when a dialog above it closes.
   */
  overlayOptions(): PiOverlayOptions {
    const width = () => this.overlayWidth();
    return {
      anchor: "right-center",
      maxHeight: "100%",
      nonCapturing: true,
      get width() { return width(); },
    };
  }

  private create(focus: boolean): void {
    const component = new InboxOverlay(this);
    void this.host.ui.custom<void>((tui, theme, keybindings, done) => {
      this.tui = tui;
      this.keybindings = keybindings;
      this.columns = tui.terminal.columns;
      this.done = () => done(undefined);
      component.attach(tui, theme);
      return component;
    }, {
      overlay: true,
      overlayOptions: this.overlayOptions(),
      onHandle: (handle) => {
        this.handle = handle;
        if (!this.visible) handle.setHidden(true);
        else if (focus) this.takeFocus();
      },
    }).catch(() => {
      this.handle = null;
      this.visible = false;
      this.host.changed();
    });
  }

  actions(): InboxActions {
    const ctl = this.controller;
    return {
      selectTab: (tab) => ctl.selectTab(tab),
      follow: (target) => ctl.follow(target),
      back: () => ctl.back(),
      setDraft: (text) => ctl.setDraft(text),
      send: (text) => ctl.send(text),
      setAnswerDraft: (reviewId, text) => ctl.setAnswerDraft(reviewId, text),
      answer: (ask, what) => ctl.answer(ask, what),
      approve: (plan) => ctl.approve(plan),
      toggleChanges: (plan) => ctl.toggleChanges(plan),
      setChangesDraft: (plan, text) => ctl.setChangesDraft(plan, text),
      requestChanges: (plan, text) => ctl.requestChanges(plan, text),
      residentAction: (run, action) => ctl.residentAction(run, action),
      toggleLaunch: (taskId) => ctl.toggleLaunch(taskId),
      toggleLaunchSection: (taskId, sectionId) => ctl.toggleLaunchSection(taskId, sectionId),
      toggleSheet: () => void ctl.toggleSheet(),
    };
  }

  /** The focused control, re-read on every key, since a poll can change what is drawn. */
  render(width: number, theme: PiTheme): { lines: string[]; focusables: Focusable[] } {
    this.columns = this.tui?.terminal.columns ?? this.columns;
    const inner = Math.max(20, width - 4);
    const snapshot = this.controller.snapshot();
    const shape = `${snapshot.tab}:${snapshot.chat?.taskId ?? ""}`;
    const nodes = inboxNodes(snapshot, inner, this.actions());
    if (shape !== this.shape) {
      this.shape = shape;
      this.seeding = true;
    }
    if (this.seeding) {
      // A new tab starts at its first card and a followed session at its composer, which keeps the
      // latest of the conversation in sight. Until that has drawn (the list or the conversation is
      // still on its way) the focus waits on the first control, or on the tab itself, so Enter there
      // stays put, and moves once it has.
      const drawnOnce = drawInboxNodes(nodes, inner, theme, -1);
      const composer = drawnOnce.focusables.findLastIndex((f) => f.kind === "input");
      const first = drawnOnce.focusables.findIndex((f) => !isTab(f));
      const openTab = drawnOnce.focusables.findIndex((f) => f.kind === "button" && isTab(f) && f.button.open === true);
      const wanted = snapshot.chat ? composer : first;
      this.focus = wanted >= 0 ? wanted : first >= 0 ? first : Math.max(0, openTab);
      this.seeding = wanted < 0;
    }
    const drawn = drawInboxNodes(nodes, inner, theme, this.focus);
    this.focus = Math.min(this.focus, Math.max(0, drawn.focusables.length - 1));
    const rows = Math.max(6, (this.tui?.terminal.rows ?? 40) - 2);
    const body = windowed(drawn, rows, this.focus, snapshot.chat !== null);
    const border = (text: string) => theme.fg(this.isFocused() ? "accent" : "borderMuted", text);
    const title = ` ${OVERLAY_TITLE} `;
    return {
      lines: [
        border(`╭─${theme.bold(title)}${border("─".repeat(Math.max(0, width - 3 - cells(title))))}╮`),
        ...body.map((line) => `${border("│")} ${fit(line, inner)} ${border("│")}`),
        border(`╰${"─".repeat(width - 2)}╯`),
      ],
      focusables: drawn.focusables,
    };
  }

  /** A key while the overlay has the keyboard. */
  key(data: string, focusables: readonly Focusable[]): void {
    const key = parseKey(data);
    if (!key) return;
    // Whatever the person presses, the focus is theirs from here.
    this.seeding = false;
    const focused = focusables[this.focus];
    if (key.name === "escape") {
      // Esc goes back from a followed session first, then returns the keys to the prompt.
      if (this.controller.following()) this.controller.back();
      else this.releaseFocus();
      this.host.changed();
      return;
    }
    // ↑↓ move between cards and their controls; the tabs are reached by their digits, or by Tab.
    if (key.name === "up") this.focus = step(focusables, this.focus, -1, true);
    else if (key.name === "down") this.focus = step(focusables, this.focus, 1, true);
    else if (key.name === "tab") this.focus = step(focusables, this.focus, "shift" in key ? -1 : 1, false);
    else if (key.name === "return" && !("shift" in key)) {
      if (focused?.kind === "button") void focused.button.press();
      else if (focused?.kind === "card") focused.press();
      else if (focused?.kind === "input") void focused.input.onSubmit(focused.input.value);
    } else if (focused?.kind === "input" && key.name === "backspace") focused.input.onInput(focused.input.value.slice(0, -1));
    else if (focused?.kind === "input" && key.name === "char") focused.input.onInput(focused.input.value + key.char);
    else if (key.name === "char") {
      // Outside a field a character is a hotkey: the tabs' 1 to 4, and any button that names one.
      const hot = focusables.findIndex((f) => f.kind === "button" && f.button.hotkey === key.char);
      if (hot >= 0) {
        const target = focusables[hot] as Extract<Focusable, { kind: "button" }>;
        void target.button.press();
      }
    }
    this.tui?.requestRender();
  }
}

/** A tab button, which its digit reaches. */
const isTab = (f: Focusable): boolean => f.kind === "button" && f.button.group === "tab";

/** The next focusable from `at` by `delta`, wrapping, skipping the tabs when `skipTabs` and anything else is there. */
function step(focusables: readonly Focusable[], at: number, delta: 1 | -1, skipTabs: boolean): number {
  const count = focusables.length;
  if (count === 0) return 0;
  const usable = skipTabs && focusables.some((f) => !isTab(f));
  for (let i = 1; i <= count; i += 1) {
    const next = (at + delta * i + count * i) % count;
    if (!usable || !isTab(focusables[next]!)) return next;
  }
  return at;
}

class InboxOverlay implements PiComponent {
  private theme: PiTheme | null = null;
  private focusables: readonly Focusable[] = [];
  private width = 60;

  constructor(private readonly inbox: PiInbox) {}

  attach(_tui: PiTui, theme: PiTheme): void {
    this.theme = theme;
  }

  render(width: number): string[] {
    if (!this.theme) return [];
    this.width = width;
    const drawn = this.inbox.render(width, this.theme);
    this.focusables = drawn.focusables;
    return drawn.lines;
  }

  handleInput(data: string): void {
    // Draw first, so the key acts on the controls as they are now: a field's value moves on each key.
    this.render(this.width);
    this.inbox.key(data, this.focusables);
  }

  invalidate(): void {}
}
