import type { HomeDispatchInbox, HomeSessionRegistration, HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { bandFor, nextAttention, type AttentionMemory } from "./attention.ts";
import { bannerReasonLine, type BannerReason } from "@shared/home-dispatch-banner.ts";
import { bannerLines } from "./banner.ts";
import { checkHealth, checkPaneExtras, fetchInbox, registerSession, type DaemonResult } from "./client.ts";
import { LAUNCHER_ENABLED, MOD_API, POLL_INTERVAL_MS } from "./constants.ts";
import type { CoreHost } from "./host.ts";

/**
 * The mod's session controller (spec 7.10, 7.12, 7.21): flag follow, registration, the inbox
 * poll and the glance layer, as a plain object over `ModHost`. It imports nothing from the
 * engine, so `test/home-dispatch-mod-core.test.ts` drives it with the fake host and the fake
 * daemon. `register.ts` adapts the engine to `ModHost` and calls `createModCore`; P11 and P12
 * add flows and panes beside it and never edit this file's lifecycle.
 *
 * Phases:
 *   connecting  not registered yet: the daemon is down, the flag is off, or the token was refused.
 *               Each tick tries again, so starting the daemon or turning the flag on later works.
 *   active      registered; each tick polls the inbox.
 *   inert       the person's mod is not one this daemon serves (`minModApi` is newer than
 *               `MOD_API`), or this is not an interactive session. Nothing is shown or polled.
 */

/** The notice a dispatch flow shows when the daemon is not running (the start-up line is `bannerReasonLine`). */
export const DAEMON_DOWN_NOTICE = "Mission Control is not running. Start it with `mctl daemon`, or open the Mission Control app.";

/** The one message for a refused token, shown once per refusal. */
export const TOKEN_REFUSED_NOTICE = "Mission Control refused this session's token. Run `mctl doctor`.";

export interface ModSessionFacts {
  sessionId: string;
  cwd: string;
  /** The mod's own version, sent as `clientVersion`. */
  modVersion: string;
  source: HomeSessionRegistration["source"];
  entrypoint: string | null;
  interactive: boolean;
}

export type CorePhase = "connecting" | "active" | "inert";

export interface ModCore {
  /** Connects once and starts the poll. Resolves when the first attempt has finished. */
  start: () => Promise<void>;
  /** Stops the poll and closes the pane this core opened. Leaves the band, status and banner to the adapter, which wipes them at the session boundary. In-flight work finishes without drawing. */
  stop: () => void;
  /** One poll or connection attempt. The clock calls this; a test may too. */
  tick: () => Promise<void>;
  /** The person submitted a prompt: the banner has done its job. */
  promptSubmitted: () => void;
  /** Opens the pane on Needs you with focus: `/mission-dispatch inbox`. */
  openNeedsYou: () => Promise<void>;
  /**
   * The one pane toggle (spec 7.22): the band's `1` button. Closed opens the pane on Needs you with focus; open
   * closes it. Closing keeps the pane's state for the session (the controller outlives the pane), and it stays
   * closed: the automatic open happens once and is never repeated after the person has closed the pane.
   */
  togglePane: () => Promise<void>;
  /** The pane opened or closed: redraws the band's Open or Close label and the banner's pane key. */
  paneStateChanged: () => void;
  /** The person closed the pane themselves (ctrl+x x, Esc): the automatic open must not bring it back. */
  paneClosedByPerson: () => void;
  /** The launcher threw (7.4): draws the one line pointing to /mission-dispatch, unless the connection's own line is up. */
  launcherFailed: () => void;
  phase: () => CorePhase;
  /** The inbox the last successful poll read. */
  inbox: () => HomeDispatchInbox | null;
  /** The repository the daemon registered this session under, or null. */
  repoRoot: () => string | null;
}

/** What the adapter adds around the controller's lifecycle; the controller imports no flow. */
export interface ModCoreOptions {
  /**
   * Called at most once per core, with the registration the daemon answered, when that answer offers
   * the launcher (spec 7.4) and no prompt has been submitted yet. The adapter opens the Start dialog.
   * Fire and forget: the core never waits for the person's answer.
   */
  onLauncher?: (registration: HomeSessionRegistrationAnswer) => void;
  /**
   * Called when the pane extras preview (Workflows, Residents, chat) turns on or off, read from the
   * daemon's health each tick. The adapter hands it to the pane controller.
   */
  onExtras?: (on: boolean) => void;
  /** Called after each successful poll, for the pane's own reads (the Residents tab). */
  onTick?: () => void | Promise<void>;
}

export function createModCore(host: CoreHost, facts: ModSessionFacts, options: ModCoreOptions = {}): ModCore {
  let phase: CorePhase = facts.interactive ? "connecting" : "inert";
  let registration: HomeSessionRegistrationAnswer | null = null;
  let memory: AttentionMemory | null = null;
  let lastInbox: HomeDispatchInbox | null = null;
  let paneOpened = false;
  /** Set when the pane was closed on purpose; the poll's automatic open then stands down. */
  let paneDismissed = false;
  /** The pane's last known state, to see a close this core did not make (the command, the person). */
  let lastPaneOpen = false;
  /** True while this core closes the pane itself (the daemon went away), which is not a dismissal. */
  let closingSelf = false;
  let beforeFirstPrompt = true;
  let launcherRun = false;
  let noticed: "token" | null = null;
  /**
   * The one owner of the reason line (7.21). Two independent causes feed it: the connection (`daemon-down`,
   * `headless-off`) and a launcher that threw. The line drawn is the connection's when there is one, since a
   * daemon that is gone makes the launcher's failure moot, otherwise the launcher's; nothing else writes `hint`.
   */
  let connectionReason: BannerReason | null = null;
  let launcherFailure = false;
  let drawnReason: BannerReason | null = null;
  let busy = false;
  let extras = false;
  /** Set by `stop()`: work already in flight finishes without touching the display or the pane. */
  let stopped = false;
  let stopClock: (() => void) | null = null;

  const notifyOnce = (): void => {
    if (noticed === "token") return;
    noticed = "token";
    host.notice(TOKEN_REFUSED_NOTICE);
  };

  /** One visible line above the prompt (7.21), drawn once per cause; `null` takes back the line this core drew. */
  const drawReason = (): void => {
    const next = connectionReason ?? (launcherFailure ? "launcher-failed" : null);
    if (drawnReason === next) return;
    drawnReason = next;
    host.hint(next ? bannerReasonLine(next) : undefined);
  };
  const showReason = (next: BannerReason | null): void => {
    connectionReason = next;
    drawReason();
  };

  /** Back to connecting: the flag went off, or the daemon went away mid-session. The glance view is cleared; the caller then draws the reason line. */
  const clearGlance = (): void => {
    host.band(undefined);
    host.banner(undefined);
    // The connection is gone, so a launcher failure from the registration before it is over too.
    launcherFailure = false;
    showReason(null);
    memory = null;
    lastInbox = null;
    if (extras) options.onExtras?.(false);
    extras = false;
    void host.paneState.set("inbox", null).catch(() => {});
    void host.paneState.set("registration", null).catch(() => {});
    registration = null;
    if (paneOpened) {
      closingSelf = true;
      host.paneClose();
      closingSelf = false;
      paneOpened = false;
    }
  };

  const toConnecting = (): void => {
    if (phase === "active") clearGlance();
    phase = "connecting";
  };

  const showInbox = async (inbox: HomeDispatchInbox): Promise<void> => {
    const next = nextAttention(memory, inbox);
    memory = next.memory;
    lastInbox = inbox;
    await host.paneState.set("inbox", inbox);
    if (stopped) return;
    // Attention first: the toasts and the band never wait on anything else this poll does.
    for (const toast of next.toasts) host.toast(toast);
    host.band(bandFor(inbox, host.paneIsOpen()));
    // The pane's own reads (the preview's health check, then Residents) run beside the attention update, never in
    // front of it, and never hold the next poll: a slow or silent answer there cannot delay a waiting question.
    void checkExtras();
    void Promise.resolve()
      .then(() => options.onTick?.())
      .catch(() => undefined);
  };

  /** Reads the pane extras preview from the daemon's health. One at a time; a failed read leaves what was known. */
  let checkingExtras = false;
  const checkExtras = async (): Promise<void> => {
    if (!options.onExtras || checkingExtras) return;
    checkingExtras = true;
    try {
      const on = await checkPaneExtras(host);
      // `null`: the health could not be read this time, which says nothing about the preview.
      if (stopped || on === null || on === extras) return;
      extras = on;
      options.onExtras(on);
    } catch {
      // The pane keeps its last known answer.
    } finally {
      checkingExtras = false;
    }
  };

  const poll = async (): Promise<void> => {
    if (!registration) return toConnecting();
    const result = await fetchInbox(host, { repoRoot: registration.repoRoot, sessionId: facts.sessionId });
    if (stopped) return;
    if (result.kind === "ok") {
      noticed = null;
      return showInbox(result.value);
    }
    // A transient bad reply keeps what is shown; the next tick tries again.
    if (result.kind === "error") return;
    if (result.kind === "unauthorized") notifyOnce();
    // `off`: the flag was turned off while the session ran. Say so, and watch for it coming back.
    toConnecting();
    if (result.kind === "down") showReason("daemon-down");
    if (result.kind === "off") showReason("headless-off");
  };

  /**
   * Opens the pane once, unasked and unfocused so the person's typing is not interrupted. A
   * rejected open leaves `paneOpened` false, so the next tick tries again; one that succeeded is
   * never repeated.
   */
  const ensurePane = async (): Promise<void> => {
    if (paneOpened || paneDismissed || stopped) return;
    try {
      await host.paneState.set("paneTab", "needs-you");
      if (stopped) return;
      await host.paneOpen({ tab: "needs-you" });
    } catch {
      return;
    }
    paneOpened = true;
    if (stopped) host.paneClose();
  };

  const paneWord = (): "open" | "closed" => (host.paneIsOpen() ? "open" : "closed");

  const connect = async (): Promise<void> => {
    const health = await checkHealth(host);
    if (stopped) return;
    if (health.kind === "down") return showReason("daemon-down");
    if (health.kind === "off") {
      noticed = null;
      return showReason("headless-off");
    }
    const answer: DaemonResult<HomeSessionRegistrationAnswer> = await registerSession(host, {
      sessionId: facts.sessionId,
      harness: "claude",
      cwd: facts.cwd,
      clientVersion: facts.modVersion,
      source: facts.source,
      entrypoint: facts.entrypoint,
      interactive: facts.interactive,
      beforeFirstPrompt,
      // Told to the daemon so its answer and banner never promise a launcher the mod will not show.
      launcherDisabled: !LAUNCHER_ENABLED,
    });
    if (stopped) return;
    if (answer.kind === "down") return showReason("daemon-down");
    // Health answered, so a daemon-down or headless-off line from an earlier try is stale whatever came back.
    if (answer.kind === "unauthorized") {
      showReason(null);
      return notifyOnce();
    }
    if (answer.kind === "off") {
      noticed = null;
      return showReason("headless-off");
    }
    if (answer.kind !== "ok") {
      // A transient bad reply is not a recovery: the line stays until a registration succeeds.
      noticed = null;
      return;
    }
    // `noticed` is cleared by the first successful inbox poll, not here: a token the inbox keeps
    // refusing would otherwise notice again on every reconnect.
    // The daemon answered: whatever the line said is over, even when it then turns this mod away.
    showReason(null);
    // This daemon no longer serves a mod this old (or the mod is newer than the daemon's floor
    // allows): show nothing and stop polling. `mctl doctor` names the mismatch.
    if (answer.value.minModApi > MOD_API) {
      phase = "inert";
      stopClock?.();
      stopClock = null;
      return;
    }
    registration = answer.value;
    phase = "active";
    await host.paneState.set("registration", registration);
    if (stopped) return;
    if (beforeFirstPrompt) host.banner(bannerLines(registration, paneWord()));
    // The launcher (7.4): a session the daemon already knew (`created` false) is a resume or a reload, even one with
    // no turns yet, so it is never offered there. Once, only while the person has not typed, and never from a stopped core.
    if (LAUNCHER_ENABLED && options.onLauncher && registration.offerLauncher && registration.created && beforeFirstPrompt && facts.interactive && !launcherRun && !stopped) {
      launcherRun = true;
      options.onLauncher(registration);
    }
    await ensurePane();
    if (stopped) return;
    await poll();
  };

  const tick = async (): Promise<void> => {
    if (busy || stopped || phase === "inert") return;
    busy = true;
    try {
      if (phase === "active") {
        await ensurePane();
        if (stopped) return;
        await poll();
      } else await connect();
    } finally {
      busy = false;
    }
  };

  const api: ModCore = {
    start: async () => {
      if (phase === "inert" || stopped) return;
      stopClock = host.clockEvery(POLL_INTERVAL_MS, tick);
      await tick();
    },
    stop: () => {
      stopped = true;
      stopClock?.();
      stopClock = null;
      // The session boundary takes the pane back: the next session may be inert (flag off).
      if (paneOpened) {
        host.paneClose();
        paneOpened = false;
      }
    },
    tick,
    promptSubmitted: () => {
      if (!beforeFirstPrompt) return;
      beforeFirstPrompt = false;
      // Only an active session has a banner up; with the flag off, a down daemon or a modApi
      // mismatch the mod has drawn nothing and must not touch the display.
      if (phase === "active") host.banner(undefined);
    },
    openNeedsYou: async () => {
      if (phase !== "active" || stopped) return;
      await host.paneState.set("paneTab", "needs-you");
      if (phase !== "active" || stopped) return;
      await host.paneOpen({ tab: "needs-you", focus: true });
      // The session ended or the flag went off while the open was pending: take the pane back.
      if (phase !== "active" || stopped) {
        host.paneClose();
        paneOpened = false;
        return;
      }
      paneOpened = true;
    },
    togglePane: async () => {
      if (phase !== "active" || stopped) return;
      if (host.paneIsOpen()) {
        paneDismissed = true;
        paneOpened = false;
        host.paneClose();
        return;
      }
      paneDismissed = false;
      await api.openNeedsYou();
    },
    paneStateChanged: () => {
      if (stopped) return;
      // Any close this core did not make (`/mission-dispatch pane`, the person's own key) is a dismissal, so the
      // poll and a reconnect never open the pane again behind them; an open clears it.
      const open = host.paneIsOpen();
      if (lastPaneOpen && !open && !closingSelf) {
        paneDismissed = true;
        paneOpened = false;
      }
      if (open) {
        // Open again: wanted (an open) or still there (a refused close). Either way the poll must not re-open it onto Needs you.
        paneDismissed = false;
        paneOpened = true;
      }
      lastPaneOpen = open;
      if (phase !== "active") return;
      // The line is rebuilt, not patched, so the band and banner never word the pane key two ways.
      if (lastInbox) host.band(bandFor(lastInbox, host.paneIsOpen()));
      if (beforeFirstPrompt && registration) host.banner(bannerLines(registration, paneWord()));
    },
    paneClosedByPerson: () => {
      paneDismissed = true;
      paneOpened = false;
    },
    launcherFailed: () => {
      if (stopped || phase !== "active") return;
      launcherFailure = true;
      drawReason();
    },
    phase: () => phase,
    inbox: () => lastInbox,
    repoRoot: () => registration?.repoRoot ?? null,
  };
  return api;
}
