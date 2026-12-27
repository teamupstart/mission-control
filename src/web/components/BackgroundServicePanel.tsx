import { useCallback, useEffect, useRef, useState } from "react";
import type { BackgroundServiceRead } from "@shared/background-service.ts";
import { HEADLESS_MODE_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import {
  fetchBackgroundService, installBackgroundService, restartBackgroundService, uninstallBackgroundService,
} from "../lib/api.ts";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { RemedyNotice, SetupStatusPill } from "./SetupParts.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * Settings > Setup > Background service.
 *
 * Runs the daemon and Foreman as per-user launchd jobs, so headless mode keeps working with the app closed.
 * Headless mode enables the consent dialog. Recovery and removal stay available even when disabled.
 */

type Busy = "install" | "restart" | "uninstall" | null;

const WORDS: Record<BackgroundServiceRead["state"], { pill: string; tone: "satisfied" | "missing" | "unknown"; detail: string }> = {
  unverified: { pill: "Unverified", tone: "unknown", detail: "Could not check both jobs with launchd. Run mctl service status to check again." },
  "not-installed": { pill: "Not installed", tone: "missing", detail: "The daemon and Foreman run only while the app is open. Quitting the app stops them." },
  legacy: { pill: "Legacy job", tone: "unknown", detail: "The daemon runs from the older `npm run install-service` job, which never runs Foreman. In a terminal, `mctl service install --yes --replace-legacy` replaces it. The button below works only when the app started this daemon." },
  "app-missing": { pill: "App not found", tone: "missing", detail: "The service points at an app that is gone. Reinstall Mission Control, or remove the service." },
  "not-running": { pill: "Not running", tone: "missing", detail: "The jobs are loaded but at least one has no running process. Wait for the handoff, then restart the service if it still does not answer." },
  "installed-not-loaded": { pill: "Not running", tone: "missing", detail: "The service is installed but not loaded. Restart it to load it." },
  loaded: { pill: "Running", tone: "satisfied", detail: "The daemon and Foreman run in the background, with or without the app. Quitting the app leaves them running." },
};

export function BackgroundServiceView({
  read, readFailed = false, busy = null, error = null, notice = null, confirming = false, installAllowed = true,
  onAsk, onCancel, onConfirm, onRestart, onUninstall,
}: {
  read: BackgroundServiceRead | null;
  readFailed?: boolean;
  busy?: Busy;
  error?: string | null;
  /** Something the person should know that is not a failure, such as a registered service waiting for ownership. */
  notice?: string | null;
  confirming?: boolean;
  /** Headless mode gates install and restart. */
  installAllowed?: boolean;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
  onRestart: () => void;
  onUninstall: () => void;
}): React.JSX.Element {
  const idle = busy === null && !read?.pending;
  const state = read?.state ?? null;
  const words = state ? WORDS[state] : null;
  const installed = state === "loaded" || state === "not-running" || state === "installed-not-loaded" || state === "app-missing";
  const stopping = read?.pending === "uninstall";
  const unhealthy = state === "loaded" && read?.healthy === false;
  return (
    <section className="settings-section background-service" aria-label="Background service" data-anchor="setup/background-service">
      <header className="background-service-head">
        <h3>Background service</h3>
        {words && <SetupStatusPill state={unhealthy ? "missing" : words.tone}>{stopping ? "Stopping" : unhealthy ? "Not answering" : words.pill}</SetupStatusPill>}
      </header>
      {!read && !readFailed && <p>Checking this machine...</p>}
      {readFailed && <p role="alert">Mission Control could not read the background service.</p>}
      {read && words && (
        <>
          <p>{stopping ? "Waiting for Foreman and the daemon to stop. The app will reconnect automatically." : unhealthy ? "The service is loaded, but the daemon does not answer. Restart it, and check daemon.log in your Mission Control state folder." : words.detail}</p>
          {read.startupNotice && <RemedyNotice tone="attention" detail={read.startupNotice} />}
          <p className="background-service-note">
            {!installAllowed && "Headless mode is off. Enable it in Settings > Feature flags to install. "}This is separate from <strong>Start at login</strong> in the tray menu, which opens the app window. With the service installed, the app attaches to it and Quit only closes the window.
          </p>
          <div className="background-service-actions">
            {state === "unverified" && (
              <Tooltip label="Try again to stop and unregister the daemon and Foreman">
                <button type="button" className="btn" disabled={!idle} onClick={onUninstall}>Retry removal</button>
              </Tooltip>
            )}
            {!installed && state !== "unverified" && (
              <Tooltip label={!installAllowed ? "Turn on Headless mode in Settings > Feature flags to install" : (read.installProblem ?? "Review what runs, then install the service")}>
                <button type="button" className="btn" disabled={!idle || !installAllowed || read.installProblem !== null} onClick={onAsk}>
                  {busy === "install" ? "Installing..." : state === "legacy" ? "Replace with background service" : "Install background service"}
                </button>
              </Tooltip>
            )}
            {installed && (
              <>
                <Tooltip label="Restart the daemon and Foreman in place"><button type="button" className="btn" disabled={!idle || !installAllowed} onClick={onRestart}>{busy === "restart" ? "Restarting..." : "Restart service"}</button></Tooltip>
                <Tooltip label="Stop the service and remove its LaunchAgents; state stays"><button type="button" className="btn btn-ghost" disabled={!idle} onClick={onUninstall}>{busy === "uninstall" ? "Removing..." : "Turn off background service"}</button></Tooltip>
              </>
            )}
          </div>
          {read.installProblem && state !== "unverified" && !installed && <RemedyNotice tone="attention" detail={read.installProblem} />}
        </>
      )}
      {error && <RemedyNotice tone="error" role="alert" detail={error} />}
      {notice && !error && <RemedyNotice tone="attention" detail={notice} />}
      {confirming && read && (
        <Overlay id={OVERLAY_IDS.backgroundService} className="modal background-service-consent" role="dialog" ariaLabel="Install the background service" ariaModal onClose={onCancel}>
          <header className="modal-head">
            <h2>Install the background service?</h2>
          </header>
          <div className="modal-body">
            <ul>{read.consent.map((line) => <li key={line}>{line}</li>)}</ul>
          </div>
          <footer className="modal-foot">
            <Tooltip label="Close without installing anything"><button type="button" className="btn btn-ghost" onClick={onCancel}>Cancel</button></Tooltip>
            <Tooltip label="Register the daemon and Foreman to start at every login"><button type="button" className="btn" onClick={onConfirm}>{state === "legacy" ? "Replace and install" : "Install and start at login"}</button></Tooltip>
          </footer>
        </Overlay>
      )}
    </section>
  );
}

function completed(key: Exclude<Busy, null>, next: BackgroundServiceRead) {
  return !next.lastFailure && next.pending === null && (key === "uninstall"
    ? next.state === "not-installed"
    : next.state === "loaded" && next.healthy === true);
}

export function BackgroundServicePanel(): React.JSX.Element {
  const [read, setRead] = useState<BackgroundServiceRead | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [timeout, setTimeoutAction] = useState<"restart" | "uninstall" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const refresh = useCallback(async () => {
    const next = await fetchBackgroundService();
    if (!alive.current) return;
    if (!next) { setReadFailed(true); return; }
    setRead(next);
    setTimeoutAction(key => key && completed(key, next) ? null : key);
    setReadFailed(false);
    if (next.lastFailure || next.state === "not-installed" ||
        (!next.pending && next.state === "loaded" && next.healthy)) setNotice(null);
  }, []);


  /**
   * Restart and removal answer before launchd has finished, so the re-read waits for the outcome the person asked
   * for (running and answering, or gone) or for a reported failure. An in-between state, such as Foreman still
   * shutting down, is not an outcome.
   */
  const settle = useCallback(async (key: Exclude<Busy, null>) => {
    // A healthy reply is not the end of a restart while the daemon answering still has it pending: that may be
    // the daemon about to be replaced. A replacement starts with nothing pending.
    // A fresh install is registered once launchd has the jobs, whether or not they have answered yet.
    for (let i = 0; i < (key === "install" ? 30 : 130) && alive.current; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      const next = await fetchBackgroundService();
      if (!next || !alive.current) continue;
      setRead(next);
      setReadFailed(false);
      if (next.lastFailure) return;
      if (completed(key, next)) return;
    }
    if (key === "install") {
      if (alive.current) setNotice("The service was registered but has not confirmed startup. Check mctl service status or turn off the service to recover.");
      return;
    }
    if (alive.current) setTimeoutAction(key);
  }, []);

  const run = async (key: Exclude<Busy, null>, work: () => Promise<{ ok: boolean; error?: string; message?: string }>) => {
    setBusy(key);
    setTimeoutAction(null);
    setError(null);
    setNotice(null);
    const result = await work();
    if (!result.ok && alive.current) setError(result.message ?? result.error ?? "That did not work.");
    await refresh();
    if (result.ok) await settle(key);
    if (alive.current) setBusy(null);
  };

  const installAllowed = useFeatureFlag(HEADLESS_MODE_FLAG_ID);
  useEffect(() => {
    if (!installAllowed) setConfirming(false);
    void refresh();
  }, [installAllowed, refresh]);
  const timeoutError = timeout === "uninstall" ? "The service is still stopping. Check its status again in a moment."
    : timeout === "restart" ? "The service has not responded yet. Check daemon.log in your Mission Control state folder." : null;
  const unsettled = read && !read.lastFailure && (timeout || notice || read.pending || (!installAllowed && read.state !== "not-installed" && read.state !== "legacy"));
  useEffect(() => {
    if (!unsettled || busy) return;
    const timer = setInterval(() => void refresh(), 1500);
    return () => clearInterval(timer);
  }, [unsettled, busy, refresh]);
  return <BackgroundServiceView read={read} installAllowed={installAllowed} readFailed={readFailed} busy={busy} error={error ?? read?.lastFailure ?? timeoutError} notice={notice} confirming={confirming}
    onAsk={() => setConfirming(true)}
    onCancel={() => setConfirming(false)}
    onConfirm={() => { setConfirming(false); void run("install", () => installBackgroundService(read?.state === "legacy")); }}
    onRestart={() => void run("restart", restartBackgroundService)}
    onUninstall={() => void run("uninstall", uninstallBackgroundService)} />;
}
