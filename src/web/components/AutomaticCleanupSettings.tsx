import { useEffect, useState } from "react";
import { formatBytes } from "@shared/format-bytes.ts";
import type { WorktreesConfigPatch } from "@shared/protocol.ts";
import {
  CLEANUP_HOLD_MAX_DAYS, CLEANUP_HOLD_MIN_DAYS, HELD_PAGE_SIZE, SWEEP_CLASSES, SWEEP_CLASS_LABELS, totalReclaimed,
  type AutomaticCleanupMode, type AutomaticCleanupView, type HeldCheckoutView, type SweepSummary, type SweepTrigger,
} from "@shared/worktree-automatic-cleanup.ts";
import { fetchHeldCheckouts, restoreHeldCheckout, runAutomaticCleanup } from "../lib/api.ts";
import { relativeTime } from "../lib/format.ts";
import { Tooltip } from "./Tooltip.tsx";

const MODE_LABELS: Record<AutomaticCleanupMode, string> = { on: "On", "dry-run": "Dry run", off: "Off" };
const MODE_HINTS: Record<AutomaticCleanupMode, string> = {
  on: "Acts on whatever passes every safety proof.",
  "dry-run": "Runs every proof and reports what it would do, moving and settling nothing.",
  off: "No sweep runs.",
};
const TRIGGER_LABELS: Record<SweepTrigger, string> = { schedule: "scheduled", "task-end": "after a task ended", manual: "run by hand" };

function size(value: number): string {
  return formatBytes(value);
}

/** When a held leftover is purged, in the largest whole unit that reads naturally. */
function purgeIn(purgeAt: number, now: number): string {
  const hours = Math.ceil((purgeAt - now) / 3_600_000);
  if (purgeAt <= now) return "at the next sweep";
  if (hours < 48) return `in ${Math.max(1, hours)} h`;
  return `in ${Math.round(hours / 24)} days`;
}

/**
 * The group's place while its status is not here yet, so a search or deep link to Automatic
 * cleanup lands on it rather than on nothing: still loading, or a daemon that did not report it.
 */
export function AutomaticCleanupPending({ loading }: { loading: boolean }): React.JSX.Element {
  return (
    <section className="wt-group" data-anchor="worktrees/automatic-cleanup" aria-label="Automatic cleanup">
      <div className="settings-section-head wt-group-head">
        <div>
          <h4>Automatic cleanup</h4>
          <p className="wt-group-note">
            {loading ? "Loading the sweep\u2019s status\u2026" : "The daemon did not report the sweep\u2019s status. Refresh Pools to try again."}
          </p>
        </div>
      </div>
    </section>
  );
}

/**
 * Settings > Worktrees > Automatic cleanup: the sweep's mode and holding period, then what its
 * last sweep reclaimed and skipped, and what the holding area can still restore. Exported for
 * its markup test.
 */
export function AutomaticCleanupSettings({ view, save, refresh, now = Date.now() }: {
  view: AutomaticCleanupView;
  save: (patch: WorktreesConfigPatch) => Promise<void>;
  refresh: () => Promise<void>;
  now?: number;
}): React.JSX.Element {
  const [holdDraft, setHoldDraft] = useState(String(view.holdDays));
  const [pending, setPending] = useState<string | null>(null);
  // Dry run or Off picked before the retention question was answered: asked inline, saved together.
  const [askingFor, setAskingFor] = useState<AutomaticCleanupMode | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const hold = Number(holdDraft);
  const holdValid = Number.isInteger(hold) && hold >= CLEANUP_HOLD_MIN_DAYS && hold <= CLEANUP_HOLD_MAX_DAYS;

  async function act(label: string, run: () => Promise<{ ok: boolean; error?: string }>): Promise<void> {
    setPending(label);
    setFailure(null);
    const result = await run();
    if (!result.ok) setFailure(result.error ?? "The request failed.");
    await refresh();
    setPending(null);
  }

  return (
    <section className="wt-group" data-anchor="worktrees/automatic-cleanup" aria-label="Automatic cleanup">
      <div className="settings-section-head wt-group-head">
        <div>
          <h4>Automatic cleanup</h4>
          <p className="wt-group-note">Runs after every retention pass and whenever a task ends.</p>
        </div>
        <Tooltip label="Run one sweep now with the current mode; a sweep already running is joined">
          <button type="button" className="btn btn-ghost" disabled={pending !== null || view.mode === "off"}
            onClick={() => void act("run", runAutomaticCleanup)}>
            {pending === "run" || view.running ? "Sweeping…" : "Run now"}
          </button>
        </Tooltip>
      </div>
      <p className="settings-hint">
        Finished tasks&rsquo; checkouts past their retention window, pool slots whose task ended or
        whose session is provably gone, check worktrees, and folders and Git registrations nothing
        owns. Each is acted on only after every proof passes: no session, run or launch holds it,
        the tree is clean, every commit is published, and nothing in it resolves outside it.
        Anything else is skipped and listed here with its reason. What is removed is held below
        first, except an empty pool folder, which holds nothing to restore.
      </p>

      <div className="kb-row">
        <div className="kb-row-text">
          <label className="kb-row-label" htmlFor="automatic-cleanup-mode">Mode</label>
          <span className="kb-row-desc" id="automatic-cleanup-mode-hint">{MODE_HINTS[view.mode]}</span>
        </div>
        <div className="kb-row-controls">
          <Tooltip label="Choose whether the sweep acts, only reports what it would do, or does not run">
            <select id="automatic-cleanup-mode" aria-describedby="automatic-cleanup-mode-hint" value={view.mode}
              disabled={pending !== null}
              onChange={(event) => {
                const mode = event.target.value as AutomaticCleanupMode;
                if (mode !== "on" && view.pauseRetention === null) {
                  setAskingFor(mode);
                  return;
                }
                setAskingFor(null);
                void act("mode", async () => { await save({ automaticCleanup: { mode } }); return { ok: true }; });
              }}>
              {(["on", "dry-run", "off"] as const).map((mode) => <option key={mode} value={mode}>{MODE_LABELS[mode]}</option>)}
            </select>
          </Tooltip>
        </div>
      </div>
      {askingFor && (
        <div className="wt-sweep-ask" role="group" aria-label="Should Dry run and Off also pause task worktree retention?">
          <p>
            <strong>Should {MODE_LABELS[askingFor]} also pause task worktree retention?</strong> Retention
            returns finished tasks&rsquo; checkouts once their window passes, on its own. Pausing it holds those
            returns while the sweep is not On; its clocks keep running, so switching back to On grants no extra
            time. Your answer covers both Dry run and Off. It is your decision, and {MODE_LABELS[askingFor]} is
            not saved until you make it.
          </p>
          <div className="wt-sweep-ask-actions">
            <Tooltip label="Save this mode, and hold task worktree retention's returns in Dry run and Off too">
              <button type="button" className="btn btn-secondary" disabled={pending !== null}
                onClick={() => { const mode = askingFor; setAskingFor(null); void act("mode", async () => { await save({ automaticCleanup: { mode, pauseRetention: true } }); return { ok: true }; }); }}>
                Pause retention too
              </button>
            </Tooltip>
            <Tooltip label="Save this mode, and let task worktree retention keep returning checkouts on its own window">
              <button type="button" className="btn btn-secondary" disabled={pending !== null}
                onClick={() => { const mode = askingFor; setAskingFor(null); void act("mode", async () => { await save({ automaticCleanup: { mode, pauseRetention: false } }); return { ok: true }; }); }}>
                Leave retention running
              </button>
            </Tooltip>
            <Tooltip label="Keep the current mode and answer later">
              <button type="button" className="btn btn-ghost" onClick={() => setAskingFor(null)}>Cancel</button>
            </Tooltip>
          </div>
        </div>
      )}
      <div className="kb-row">
        <div className="kb-row-text">
          <label className="kb-row-label" htmlFor="automatic-cleanup-hold">Keep removed leftovers (days)</label>
          <span className="kb-row-desc">A finished task&rsquo;s checkout or a leftover that is removed is moved to a holding area, never copied, and purged after this many days. Until then you can restore it below. Default: 3 days; allowed: {CLEANUP_HOLD_MIN_DAYS}–{CLEANUP_HOLD_MAX_DAYS} days.</span>
        </div>
        <div className="kb-row-controls">
          <input id="automatic-cleanup-hold" className="wt-number" type="number" min={CLEANUP_HOLD_MIN_DAYS} max={CLEANUP_HOLD_MAX_DAYS} step={1}
            value={holdDraft} onChange={(event) => setHoldDraft(event.target.value)} disabled={pending !== null} />
          <Tooltip label="Save how long removed leftovers stay restorable; applies to leftovers removed from now on">
            <button className="btn btn-secondary" type="button" disabled={pending !== null || !holdValid || hold === view.holdDays}
              onClick={() => void act("hold", async () => { await save({ automaticCleanup: { holdDays: hold } }); return { ok: true }; })}>
              {pending === "hold" ? "Saving…" : "Save holding period"}
            </button>
          </Tooltip>
        </div>
      </div>

      <div className="kb-row">
        <div className="kb-row-text">
          <label className="kb-row-label" htmlFor="automatic-cleanup-pause-retention">Dry run and Off also pause task worktree retention</label>
          <span className="kb-row-desc" id="automatic-cleanup-pause-retention-hint">{view.pauseRetention === null
            ? "Not answered yet. You are asked when you first choose Dry run or Off; until then task worktree retention is as it always was."
            : view.pauseRetention
              ? "Yes: in Dry run and Off, task worktree retention holds its returns. Its clocks keep running, so switching back to On grants no extra time."
              : "No: task worktree retention keeps returning finished tasks\u2019 checkouts on its own window in every mode."}</span>
        </div>
        <div className="kb-row-controls">
          <Tooltip label="Choose whether Dry run and Off also hold task worktree retention's returns">
            <select id="automatic-cleanup-pause-retention" aria-describedby="automatic-cleanup-pause-retention-hint"
              value={view.pauseRetention === null ? "" : view.pauseRetention ? "yes" : "no"}
              disabled={pending !== null}
              onChange={(event) => {
                const answer = event.target.value === "" ? null : event.target.value === "yes";
                void act("pause", async () => { await save({ automaticCleanup: { pauseRetention: answer } }); return { ok: true }; });
              }}>
              <option value="" disabled={view.mode !== "on"}>Not answered yet</option>
              <option value="yes">Yes, pause it</option>
              <option value="no">No, leave it running</option>
            </select>
          </Tooltip>
        </div>
      </div>

      {failure && <p className="settings-error" role="alert">{failure}</p>}
      <SweepStatus view={view} now={now} />
      <HoldingArea view={view} now={now} pending={pending}
        onRestore={(id) => void act(`restore:${id}`, () => restoreHeldCheckout(id))} />
    </section>
  );
}

function SweepStatus({ view, now }: { view: AutomaticCleanupView; now: number }): React.JSX.Element {
  const last = view.last;
  if (!last) {
    return <p className="settings-hint wt-sweep-status" role="status">No sweep has run yet. The first runs after the next retention pass, or press Run now.</p>;
  }
  const total = totalReclaimed(last);
  const verb = last.mode === "dry-run" ? "would reclaim" : "reclaimed";
  return (
    <div className="wt-sweep" aria-label="Last sweep">
      <p className="wt-sweep-status" role="status">
        <strong>Last sweep {relativeTime(last.finishedAt, now)}</strong> ({TRIGGER_LABELS[last.trigger]}
        {last.mode === "dry-run" ? ", Dry run: nothing was removed" : ""}):{" "}
        {verb} <strong>{total.count}</strong> ({size(total.bytes)}), skipped{" "}
        <strong>{last.skipped.reduce((sum, skip) => sum + skip.count, 0)}</strong>.
      </p>
      <dl className="wt-sweep-tally" aria-label={last.mode === "dry-run" ? "What the last sweep would reclaim" : "What the last sweep reclaimed"}>
        {SWEEP_CLASSES.map((cls) => (
          <div key={cls}>
            <dt>{SWEEP_CLASS_LABELS[cls]}</dt>
            <dd>{last.reclaimed[cls].count} · {size(last.reclaimed[cls].bytes)}</dd>
          </div>
        ))}
      </dl>
      <p className="settings-hint">
        Last 24 hours: {view.day.sweeps} {view.day.sweeps === 1 ? "sweep" : "sweeps"}, {view.day.reclaimed.count} reclaimed
        ({size(view.day.reclaimed.bytes)}), {view.day.purged.count} purged from holding ({size(view.day.purged.bytes)}).
        {last.quarantined.total > 0 && <> {last.quarantined.total} quarantined {last.quarantined.total === 1 ? "slot" : "slots"}, {last.quarantined.needsOperator} needing you.</>}
      </p>
      <SkippedList summary={last} />
      {last.errors.length > 0 && <ul className="settings-error wt-sweep-errors">{last.errors.map((error) => <li key={error}>{error}</li>)}</ul>}
    </div>
  );
}

function SkippedList({ summary }: { summary: SweepSummary }): React.JSX.Element | null {
  if (summary.skipped.length === 0) return <p className="settings-hint">Nothing was skipped.</p>;
  return (
    <div className="wt-legacy-list" role="list" aria-label="Skipped by the last sweep">
      {summary.skipped.map((skip) => (
        <article role="listitem" className="wt-legacy-row wt-sweep-skip" key={`${skip.class}:${skip.reason}`}>
          <div>
            {skip.needsOperator
              ? <span className="wt-chip wt-chip-attention">needs you</span>
              : <span className="wt-chip wt-chip-neutral">waits</span>}
            <span className="wt-sweep-skip-class">{SWEEP_CLASS_LABELS[skip.class]}</span>
            <p><strong>{skip.count}</strong> · {skip.reason}</p>
          </div>
        </article>
      ))}
    </div>
  );
}

/**
 * The holding area. The view carries the newest page; Show more loads older entries a page at a
 * time, so every held entry stays reachable for Restore. The older entries stay loaded across a
 * refresh (a restore, a sweep), reloaded from the same point, so Restore never loses the place.
 */
function HoldingArea({ view, now, pending, onRestore }: {
  view: AutomaticCleanupView;
  now: number;
  pending: string | null;
  onRestore: (id: string) => void;
}): React.JSX.Element {
  const [older, setOlder] = useState<HeldCheckoutView[]>([]);
  const [wanted, setWanted] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (wanted === 0) {
      setOlder([]);
      return;
    }
    let current = true;
    setLoading(true);
    void fetchHeldCheckouts(view.held.length, wanted).then((page) => {
      if (!current) return;
      setLoading(false);
      setLoadFailed(page === null);
      if (page) setOlder(page.items);
    });
    return () => { current = false; };
  }, [view, wanted, attempt]);
  const shownIds = new Set(view.held.map((item) => item.id));
  const items = [...view.held, ...older.filter((item) => !shownIds.has(item.id))];
  const remaining = Math.max(0, view.heldTotal.count - items.length);
  return (
    <div className="wt-sweep-holding">
      <p className="settings-hint">
        Holding area: <strong>{view.heldTotal.count}</strong> held ({size(view.heldTotal.bytes)}), each purged {view.holdDays} {view.holdDays === 1 ? "day" : "days"} after it was removed.
      </p>
      {items.length > 0 && (
        <div className="wt-legacy-list" role="list" aria-label="Held checkouts and leftovers">
          {items.map((item) => (
            <article role="listitem" className="wt-legacy-row" key={item.id} aria-label={`Held ${item.originalPath}`}>
              <div>
                <span className="wt-chip wt-chip-neutral">{item.kind}</span>
                <Tooltip label={item.originalPath}>
                  <code>{item.originalPath}</code>
                </Tooltip>
                <p>{SWEEP_CLASS_LABELS[item.class]} · {item.bytes === null ? "size not measured" : size(item.bytes)} · removed {relativeTime(item.heldAt, now)} · purged {purgeIn(item.purgeAt, now)}</p>
              </div>
              <Tooltip label="Move this back where it was taken from">
                <button className="btn btn-ghost" type="button" aria-label={`Restore ${item.originalPath}`} disabled={pending !== null}
                  onClick={() => onRestore(item.id)}>{pending === `restore:${item.id}` ? "Restoring…" : "Restore"}</button>
              </Tooltip>
            </article>
          ))}
        </div>
      )}
      {(remaining > 0 || loadFailed) && (
        <div className="wt-sweep-more">
          <span className="settings-hint">
            {loadFailed ? "Older held entries could not be loaded." : `Showing ${items.length} of ${view.heldTotal.count}, newest first.`}
          </span>
          <Tooltip label={loadFailed ? "Ask for the older held entries again" : "Load the next older held entries, up to 50"}>
            <button className="btn btn-ghost" type="button" disabled={loading}
              onClick={() => (loadFailed ? setAttempt((count) => count + 1) : setWanted((count) => count + HELD_PAGE_SIZE))}>
              {loading ? "Loading…" : loadFailed ? "Try again" : `Show ${Math.min(remaining, HELD_PAGE_SIZE)} more`}
            </button>
          </Tooltip>
        </div>
      )}
    </div>
  );
}
