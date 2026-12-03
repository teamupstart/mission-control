import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  type HeadlessDisplay,
  type HeadlessDisplayRow,
  type HeadlessDisplayTone,
  type HeadlessSetupRead,
  type HeadlessSetupLine,
} from "@shared/headless-setup.ts";
import { fetchHeadlessSetup, installHeadlessShim, runHeadlessSetup, runHeadlessSetupStep } from "../lib/api.ts";
import { CopyCommand, RemedyNotice, SetupStatusPill } from "./SetupParts.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * `mctl setup`, drawn under the Headless mode row in Settings > Feature flags while the flag is on.
 *
 * One row per setup check, read from the daemon's readiness route and never worked out here. Each
 * fixable row has its own button; "Run full setup" runs the same steps as `mctl setup`. Colours match
 * the Setup checklist: green for ready, amber for anything not set up, muted for unknown or waiting.
 */

const PILL_STATE: Record<HeadlessDisplayTone, "satisfied" | "missing" | "unknown"> = {
  ready: "satisfied",
  missing: "missing",
  unknown: "unknown",
  waiting: "unknown",
};

/** What the sub-menu is doing right now: a row's own action, the whole run, or a re-read. */
export type HeadlessSetupBusy = string | "all" | "check" | null;

export interface HeadlessSetupViewProps {
  /** `null` while the first read is in flight, or after one failed. */
  display: HeadlessDisplay | null;
  /** The latest read failed. Rows from an earlier read stay on screen beside the message. */
  readFailed?: boolean;
  busy?: HeadlessSetupBusy;
  /** A failed action's message, by row id, or `all` for the whole run. */
  errors?: Readonly<Record<string, string>>;
  expanded?: boolean;
  onToggle?: () => void;
  onAction?: (row: HeadlessDisplayRow) => void;
  onRunAll?: () => void;
  onCheck?: () => void;
}

function SummaryPill({ display, loading }: { display: HeadlessDisplay | null; loading: boolean }): React.JSX.Element {
  if (!display) return <SetupStatusPill state="unknown">{loading ? "Checking" : "Unavailable"}</SetupStatusPill>;
  if (display.ready) return <SetupStatusPill state="satisfied">Ready</SetupStatusPill>;
  if (display.toFix > 0) return <SetupStatusPill state="missing">{display.toFix} to fix</SetupStatusPill>;
  return <SetupStatusPill state="unknown">Needs a look</SetupStatusPill>;
}

function Row({ row, busy, error, onAction }: {
  row: HeadlessDisplayRow;
  busy: HeadlessSetupBusy;
  error?: string;
  onAction?: (row: HeadlessDisplayRow) => void;
}): React.JSX.Element {
  const working = busy === row.id;
  const action = row.action;
  return (
    <li className={`headless-setup-row is-${row.tone}`} data-row={row.id}>
      <span className="headless-setup-dot" aria-hidden />
      <div className="headless-setup-copy">
        <strong>{row.label}</strong>
        <p>{row.detail}</p>
        {row.hint && (
          <>
            <p>{row.hint.text}</p>
            {row.hint.command && <CopyCommand argv={[row.hint.command]} note="Copy the line to add to your shell profile" />}
          </>
        )}
        {row.id === "foreman" && row.tone !== "ready" && (
          <p>
            <Tooltip label="Open Settings > Setup, which owns the Foreman service controls">
              <a className="setup-link" href="#/settings/setup">Open Settings &gt; Setup</a>
            </Tooltip>
          </p>
        )}
        {action && (
          <div className="headless-setup-actions">
            <Tooltip label={action.kind === "shim"
              ? "Write a small launcher at ~/.local/bin/mctl that runs this app's copy. No admin password."
              : "Install or update the Mission Control mod in Claude Code for your user, using the build this app staged."}>
              <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={() => onAction?.(row)}>
                {working ? "Working..." : action.label}
              </button>
            </Tooltip>
          </div>
        )}
        {error && <RemedyNotice tone="error" role="alert" detail={error} />}
      </div>
      <SetupStatusPill state={PILL_STATE[row.tone]}>{row.pill}</SetupStatusPill>
    </li>
  );
}

/** The presentation of the sub-menu: pure, so every row state can be rendered without a daemon. */
export function HeadlessSetupView({
  display, readFailed = false, busy = null, errors = {}, expanded = true, onToggle, onAction, onRunAll, onCheck,
}: HeadlessSetupViewProps): React.JSX.Element {
  const bodyId = useId();
  const loading = display === null && !readFailed;
  const idle = busy === null;
  return (
    <section className="headless-setup" aria-label="mctl setup" data-anchor="feature-flags/headless-mode/setup">
      <header className="headless-setup-head">
        <Tooltip label={expanded ? "Hide the mctl setup checks" : "Show the mctl setup checks"}>
          <button type="button" className="headless-setup-toggle" aria-expanded={expanded} aria-controls={bodyId} onClick={onToggle}>
            <span aria-hidden>{expanded ? "▾" : "▸"}</span> <code>mctl setup</code>
          </button>
        </Tooltip>
        <SummaryPill display={display} loading={loading} />
      </header>
      <div id={bodyId} hidden={!expanded}>
        {loading && <p className="headless-setup-note">Checking this machine...</p>}
        {readFailed && <p className="headless-setup-note" role="alert">Mission Control could not read the setup checks. Press Check again.</p>}
        {display && (
          <ul className="headless-setup-rows">
            {display.rows.map((row) => <Row key={row.id} row={row} busy={busy} error={errors[row.id]} onAction={onAction} />)}
          </ul>
        )}
        <footer className="headless-setup-foot">
          {display?.ready
            ? <p>Open a <strong>new</strong> Claude Code session to see Mission Control. Sessions already open load the mod after <code>/reload-plugins</code>.</p>
            : <p>Or run everything at once. Same steps as <code>mctl setup</code> in a terminal.</p>}
          {!display?.ready && (
            <Tooltip label="Run every mctl setup step in order: stage and install the mod, check Claude Code and Codex, then check everything again">
              <button type="button" className="btn" disabled={!idle} onClick={onRunAll}>{busy === "all" ? "Running..." : "Run full setup"}</button>
            </Tooltip>
          )}
          <Tooltip label="Read every check again from this machine">
            <button type="button" className="btn btn-ghost" disabled={!idle} onClick={onCheck}>{busy === "check" ? "Checking..." : "Check again"}</button>
          </Tooltip>
        </footer>
        {errors.all && <RemedyNotice tone="error" role="alert" detail={errors.all} />}
      </div>
    </section>
  );
}

/**
 * Why an action failed, most specific first: the failed step's own line (it carries the cause and the
 * recovery commands), then the route's error, then a generic sentence. The routes answer a failed step
 * with a 200 and the detail in `line` or `lines`, so the detail is read before anything else.
 */
function failureOf(result: { error?: string; line?: HeadlessSetupLine; lines?: readonly HeadlessSetupLine[] }): string | null {
  const failed = result.line?.status === "failed" ? result.line : result.lines?.find((line) => line.status === "failed");
  if (failed) return result.lines ? `${failed.id}: ${failed.message}` : failed.message;
  return result.error ?? null;
}

/** The sub-menu with its data: reads the daemon, runs the actions, and reads again after each. */
export function HeadlessSetupMenu(): React.JSX.Element {
  const [read, setRead] = useState<HeadlessSetupRead | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [busy, setBusy] = useState<HeadlessSetupBusy>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState(true);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  /** Reads every row again. Answers whether the read worked, so a caller can tell stale messages from live ones. */
  const refresh = useCallback(async (fresh = false): Promise<boolean> => {
    const next = await fetchHeadlessSetup(fresh);
    if (!alive.current) return false;
    if (next) { setRead(next); setReadFailed(false); } else setReadFailed(true);
    return next !== null;
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  /** Runs one action, shows its failure in place, then re-reads every row. */
  const run = useCallback(async (key: string, work: () => Promise<string | null>) => {
    setBusy(key);
    setErrors({});
    const failure = await work();
    if (failure && alive.current) setErrors({ [key]: failure });
    // The rows just read are the truth, so a message about an earlier action no longer describes them: only
    // this action's own failure stays. If the read itself failed, keep what is shown.
    const readOk = await refresh(true);
    if (alive.current && !readOk) setErrors(failure ? { [key]: failure } : {});
    if (alive.current) setBusy(null);
  }, [refresh]);

  const onAction = (row: HeadlessDisplayRow): void => {
    const action = row.action;
    if (!action) return;
    void run(row.id, async () => {
      if (action.kind === "shim") {
        const result = await installHeadlessShim() as { ok: boolean; error?: string; message?: string };
        return result.ok ? null : result.message ?? result.error ?? "The mctl command could not be installed.";
      }
      const result = await runHeadlessSetupStep(action.step);
      return failureOf(result) ?? (result.ok ? null : "The step could not run.");
    });
  };
  const onRunAll = (): void => {
    void run("all", async () => {
      const result = await runHeadlessSetup();
      return failureOf(result) ?? (result.ok && !result.failed ? null : "Setup could not run.");
    });
  };
  const onCheck = (): void => {
    void run("check", async () => null);
  };

  return <HeadlessSetupView display={read?.display ?? null} readFailed={readFailed} busy={busy}
    errors={errors} expanded={expanded} onToggle={() => setExpanded((open) => !open)}
    onAction={onAction} onRunAll={onRunAll} onCheck={onCheck} />;
}
