import { envVar } from "@shared/harness-runtime.mjs";
import type { HomeSessionRegistration, HomeSessionRegistrationAnswer, HomeSessionStartSource } from "@shared/home-dispatch.ts";
import { fetchInbox, registerSession, type DaemonResult } from "../../mod/client.ts";
import { MOD_VERSION } from "../../mod/constants.ts";
import { noticeText, type Notice } from "../../modv2/hooks/notices.ts";
import { createPoller, type Poller } from "../../modv2/hooks/poller.ts";
import { initialStatus, type MissionStatus } from "../../modv2/hooks/status.ts";
import { trustToasts } from "../../modv2/hooks/trust-notice.ts";
import { guardRegistration, type ClientWords } from "../../modv2/hooks/version.ts";
import { resolveVisibility, type Visibility, type VisibilityOverrides } from "../../modv2/hooks/visibility.ts";
import { bannerLines } from "./banner.ts";
import type { DaemonFetcher } from "./daemon.ts";
import type { OverridesStore } from "./store.ts";
import type { PiTui, PiUiContext } from "./types.ts";

/** The words a version disagreement is told in for Pi (`versionNoticeText`). */
export const PI_CLIENT_WORDS: ClientWords = { self: "Pi extension", restart: "Pi" };

export const BANNER_WIDGET = "mission-control-banner";

/** Pi's start reasons, in the registration's vocabulary (`HOME_SESSION_START_SOURCES`). */
export type PiStartReason = "startup" | "reload" | "new" | "resume" | "fork";

/**
 * Whether this session may register as a home session: a person's interactive Pi session that
 * Mission Control did not launch. A dispatched session carries its Mission session id, and a
 * managed SDK session is bound through `managedMissionExtension`; neither ever registers, so a
 * dispatched agent cannot trust a repository by starting in one.
 */
export function homeSessionEligible(
  ctx: Pick<PiUiContext, "hasUI" | "mode">,
  options: { managed: boolean; env: Readonly<Record<string, string | undefined>> },
): boolean {
  if (options.managed || envVar("SESSION_ID", options.env)) return false;
  return ctx.hasUI === true && (ctx.mode === undefined || ctx.mode === "tui");
}

/** Whether the session has any conversation yet; a `startup` that loaded one (`pi -c`) is a resume. */
export function hasMessages(ctx: Pick<PiUiContext, "sessionManager">): boolean {
  const entries = ctx.sessionManager.getEntries?.();
  // An unreadable history fails safe, as modv2 treats an unreadable turn count.
  if (!entries) return true;
  return entries.some((entry) => entry.type === "message");
}

/** The registration's `source` for a Pi start: only a startup with no conversation is a fresh one. */
export function startSource(reason: PiStartReason, messages: boolean): HomeSessionStartSource {
  if (reason === "new") return "clear";
  if (reason === "startup" && !messages) return "startup";
  return "resume";
}

export interface HeadlessDeps {
  fetcher: DaemonFetcher;
  store: OverridesStore;
  defaults: Visibility;
  /** A test pins the clock; Pi runs on the real one. */
  after?: (ms: number, fn: () => void) => { cancel: () => void };
  now?: () => number;
}

const realAfter = (ms: number, fn: () => void) => {
  const timer = setTimeout(fn, ms);
  // A poll never keeps Pi alive after the person quits.
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
};

/**
 * One Pi session's Mission Control wiring: registration, the banner's poller and widget, toasts
 * and the version verdict. What to fetch and what is new is modv2's (`createPoller`, `notices.ts`,
 * `version.ts`); this class only connects it to Pi's `ctx.ui`. A new session (`/new`, a resume)
 * stops this one and starts another, so the daemon always hears the session id Pi shows.
 */
export class HeadlessSession {
  status: MissionStatus;
  visibility: Visibility;
  readonly fresh: boolean;
  /**
   * Whether the daemon has said, this session, that Pi headless mode is on. Until it has, Pi draws
   * nothing and reads no chords, so a session with the app closed or the flag off is plain Pi: the
   * extension is linked for every Pi integration, not only for people who turned the preview on.
   * An `off` answer puts it back to sleep; a daemon that stops answering later does not, so the
   * banner can say so, as modv2's does.
   */
  awake = false;
  private poller: Poller | null = null;
  private tui: PiTui | null = null;
  private liveOffShown = false;
  private inFlight: Promise<DaemonResult<HomeSessionRegistrationAnswer>> | null = null;
  private readonly registerOnce: () => Promise<DaemonResult<HomeSessionRegistrationAnswer>>;
  private readonly listeners = new Set<(answer: HomeSessionRegistrationAnswer) => void>();
  /** Whether the inbox is open, for the banner's toggle; null where there is no inbox. Set by the wiring. */
  inboxState: () => boolean | null = () => null;
  /** Something newly needs the person (`freshAsks`); the inbox opens for it without the keys. */
  onNewAsks: () => void = () => undefined;
  /** The person's choices changed (`/mission-control`, `/mission-control-inbox`); the inbox follows them. */
  onVisibility: (visibility: Visibility) => void = () => undefined;
  /** `awake` changed: the daemon said Pi headless mode is on, or that it is off now. */
  onAwake: (awake: boolean) => void = () => undefined;

  constructor(
    private readonly ctx: PiUiContext,
    private readonly deps: HeadlessDeps,
    reason: PiStartReason,
  ) {
    const messages = hasMessages(ctx);
    this.fresh = reason === "startup" && !messages;
    this.status = initialStatus(deps.fetcher.baseUrl);
    this.visibility = resolveVisibility(deps.defaults, deps.store.read());
    const body: HomeSessionRegistration = {
      sessionId: ctx.sessionManager.getSessionId(),
      harness: "pi",
      cwd: ctx.cwd,
      clientVersion: MOD_VERSION,
      source: startSource(reason, messages),
      entrypoint: "cli",
      interactive: true,
      beforeFirstPrompt: !messages,
      launcherDisabled: false,
      launcherMenu: true,
    };
    // The daemon's own answer wakes the surfaces, before the version check reads it: a daemon that
    // needs a newer extension has Pi headless mode on, and the banner says what to do.
    const registerRaw = () => registerSession(deps.fetcher, body).then((answer) => {
      if (answer.kind === "ok") this.setAwake(true);
      else if (answer.kind === "off") this.setAwake(false);
      return answer;
    });
    this.registerOnce = guardRegistration(registerRaw, (text) => this.ctx.ui.notify(text, "warning"), undefined, PI_CLIENT_WORDS);
  }

  get sessionId(): string {
    return this.ctx.sessionManager.getSessionId();
  }

  get cwd(): string {
    return this.ctx.cwd;
  }

  get ui(): PiUiContext["ui"] {
    return this.ctx.ui;
  }

  /**
   * The session's one registration. Concurrent callers (the poller, the launcher, the inbox) share
   * one request, so the daemon's one offer of the menu reaches whoever asked first.
   */
  register(): Promise<DaemonResult<HomeSessionRegistrationAnswer>> {
    this.inFlight ??= this.registerOnce().then((answer) => {
      if (answer.kind === "ok") {
        this.announceTrust(answer.value);
        for (const listener of this.listeners) listener(answer.value);
      }
      return answer;
    }).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private setAwake(awake: boolean): void {
    if (this.awake === awake) return;
    this.awake = awake;
    this.onAwake(awake);
    this.redraw();
  }

  /** Called with every successful registration answer; the launcher reads its offer here. */
  onRegistered(listener: (answer: HomeSessionRegistrationAnswer) => void): void {
    this.listeners.add(listener);
  }

  start(): void {
    const after = this.deps.after ?? realAfter;
    const now = this.deps.now ?? Date.now;
    this.poller = createPoller({
      daemonUrl: this.deps.fetcher.baseUrl,
      register: () => this.register(),
      inbox: () => fetchInbox(this.deps.fetcher, { repoRoot: null, sessionId: this.sessionId }),
      publish: (status) => {
        this.status = status;
        this.redraw();
      },
      notify: (notices) => this.toast(notices),
      newAsks: () => this.onNewAsks(),
      after,
      now: async () => now(),
      log: () => undefined,
    });
    this.poller.noteActivity(now());
    this.drawBanner();
    this.poller.setEnabled(this.visibility.banner);
  }

  stop(): void {
    this.poller?.stop();
    this.poller = null;
    this.listeners.clear();
    this.ctx.ui.setWidget(BANNER_WIDGET, undefined);
  }

  /** The person did something: a prompt, or a turn that settled. */
  noteActivity(refresh: boolean): void {
    this.poller?.noteActivity((this.deps.now ?? Date.now)());
    if (refresh) this.poller?.refresh();
  }

  /** Stores `overrides` for this and every later session, and shows them now. */
  applyOverrides(overrides: VisibilityOverrides): Visibility {
    this.deps.store.write(overrides);
    this.visibility = resolveVisibility(this.deps.defaults, overrides);
    this.poller?.setEnabled(this.visibility.banner);
    this.drawBanner();
    this.onVisibility(this.visibility);
    return this.visibility;
  }

  /** Stores `overrides` without applying them: the surface already shows what they say. */
  storeOverrides(overrides: VisibilityOverrides): void {
    this.deps.store.write(overrides);
    this.visibility = resolveVisibility(this.deps.defaults, overrides);
  }

  readOverrides(): VisibilityOverrides {
    return this.deps.store.read();
  }

  /** Asks Pi to draw again; a widget reads the current status when it renders. */
  redraw(): void {
    this.tui?.requestRender();
  }

  inboxOpen(): boolean | null {
    return this.inboxState();
  }

  private drawBanner(): void {
    if (!this.visibility.banner) {
      this.ctx.ui.setWidget(BANNER_WIDGET, undefined);
      return;
    }
    this.ctx.ui.setWidget(BANNER_WIDGET, (tui, theme) => {
      this.tui = tui;
      return {
        render: (width) => (this.awake ? bannerLines(this.status, width, theme, this.inboxOpen()) : []),
        invalidate: () => undefined,
      };
    });
  }

  private toast(notices: readonly Notice[]): void {
    for (const notice of notices) this.ctx.ui.notify(noticeText(notice), notice.kind === "failed" ? "warning" : "info");
  }

  private announceTrust(answer: HomeSessionRegistrationAnswer): void {
    const toasts = trustToasts(answer, this.liveOffShown);
    this.liveOffShown = toasts.liveOffShown;
    for (const text of toasts.texts) this.ctx.ui.notify(text, "info");
  }
}
