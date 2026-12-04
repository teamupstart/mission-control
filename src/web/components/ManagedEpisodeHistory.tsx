import { useEffect, useState, type FormEvent } from "react";
import type { ManagedEpisodeView, RecoveryCheckoutView, Task } from "@shared/types.ts";
import type { TerminalTargetView } from "@shared/terminal.ts";
import { episodeDeliveryLabel } from "../lib/session-end-actions.ts";
import { Tooltip } from "./Tooltip.tsx";
import { api, fetchTerminalTargets } from "../lib/api.ts";

/**
 * While a link is saved, history re-reads at least this often. The daemon's clock decides expiry,
 * so a page never trusts its own wall clock for it: a daemon that reaches the deadline first is
 * followed within this bound.
 */
const SAVED_POLL_MS = 60 * 1000;

/** The milliseconds each saved link had left on the daemon's clock when history was read. */
function savedTimeLeft(episodes: ManagedEpisodeView[]): number[] {
  return episodes.flatMap(e => e.recovery ?? []).flatMap(r => r.state === "saved" && r.expiresInMs !== null ? [r.expiresInMs] : []);
}

export function useManagedEpisodeHistory(enabled: boolean, liveIds: string) {
  const [episodes, setEpisodes] = useState<ManagedEpisodeView[]>([]);
  const [readError, setReadError] = useState<string | null>(null);
  const [revision, refresh] = useState(0);
  // A saved link the daemon already counts as due keeps polling until it reports it expired.
  const waiting = episodes.some(e => e.state === "recoverable" || e.state === "ending" ||
    e.recovery?.some(r => r.state === "waiting-shutdown" || r.state === "pending" || r.state === "saving" ||
      // The coordinator keeps retrying a held return on its own schedule, so a held one can still
      // change (settle, or take a new reason) with no action on this page.
      r.returnState === "pending" || r.returnState === "held")) ||
    savedTimeLeft(episodes).some(left => left <= 0);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    let retry: number | undefined;
    const read = async () => {
      const rows = await api.managedHistory();
      if (!current) return;
      setReadError(rows ? null : "Could not load session history. Retrying…");
      if (rows) setEpisodes(rows);
      else if (!waiting) retry = window.setTimeout(read, 5000);
    };
    void read();
    const timer = waiting ? window.setInterval(read, 5000) : null;
    return () => { current = false; window.clearTimeout(retry); if (timer !== null) clearInterval(timer); };
  }, [enabled, liveIds, revision, waiting]);
  // Each read re-arms one refresh: at the next expiry the daemon reported, measured from that read,
  // and never later than the saved-link bound.
  useEffect(() => {
    const left = savedTimeLeft(episodes).filter(ms => ms > 0);
    if (!enabled || !left.length) return;
    const next = Math.min(...left);
    const expiry = window.setTimeout(() => refresh(n => n + 1), Math.min(next + 250, SAVED_POLL_MS));
    return () => window.clearTimeout(expiry);
  }, [enabled, episodes]);
  return { episodes, readError, refresh: () => refresh(n => n + 1) };
}

export function ManagedEpisodeHistory({ tasks, episodes, readError, refresh }: {
  tasks: Task[];
  readError: string | null;
  episodes: ManagedEpisodeView[];
  refresh: () => void;
}) {
  const [targets, setTargets] = useState<TerminalTargetView[]>([]);
  const [selection, setSelection] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<ManagedEpisodeView | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!episodes.length && !readError) return null;
  async function act(episode: ManagedEpisodeView, backend?: string) {
    const result = backend ? await api.resumeEpisode(episode.id, backend) : await api.endEpisode(episode);
    setError(result.ok ? null : result.error ?? "Episode action failed");
    setSelection(null);
    setConfirming(null);
    refresh();
  }
  return <section className="board-col" aria-label="Managed session history">
    <header className="board-col-head"><h2>Session history</h2></header>
    {readError && <p role="alert">{readError}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="board-col-body">{episodes.map(e => {
      const task = tasks.find(t => t.id === e.taskId);
      const blocked = tasks.filter(t => t.dependencies.some(d => d.type === "task" && d.taskId === e.taskId && d.satisfiedAt === null)).length;
      return <article key={e.id} className="restoring-tile">
        <strong>{task?.title ?? e.taskId ?? e.name}</strong>
        <p>{e.disposition ?? "Unexpected exit"} · {e.receiptPending ? "Waiting for resume launch confirmation" :
          e.state === "ending" ? "Waiting for shutdown" : e.state === "recoverable" ? "Recoverable" : "Closed"}</p>
        {e.holdReason && <p>{e.holdReason}</p>}
        {e.deliveryOutcome && confirming?.id !== e.id && <p>{e.deliveryOutcome}</p>}
        {/* Every owned checkout stays visibly held; recovery state appears once an end request exists. */}
        {[...new Set([...e.checkouts, ...(e.recovery ?? []).map(view => view.path)])].map(path => {
          const view = e.recovery?.find(candidate => candidate.path === path);
          return view ? <RecoveryCheckout key={path} episodeId={e.id} view={view} refresh={refresh} /> : <p key={path}>{path} · Held for guarded recovery</p>;
        })}
        {e.state === "recoverable" && <>
          <Tooltip label="Resume this conversation in a terminal"><button disabled={e.receiptPending} onClick={async () => {
            const available = await fetchTerminalTargets();
            if (!available?.targets.length) { setError("No terminal targets available. Retry Resume."); return; }
            setError(null);
            setTargets(available.targets);
            setSelection(e.id);
          }}>Resume</button></Tooltip>
          <Tooltip label="Review delivery and end this episode"><button onClick={() => setConfirming(e)}>Complete</button></Tooltip>
        </>}
        {e.state === "ending" && <Tooltip label="Check runtime departure again"><button onClick={() => void act(e)}>Retry shutdown</button></Tooltip>}
        {confirming?.id === e.id && <div><p>{episodeDeliveryLabel(confirming)}. {blocked} dependent tasks still waiting.</p>
          <Tooltip label="Confirm the displayed disposition"><button onClick={() => void act(confirming)}>{confirming.deliveryOutcome ? "Close session" : "End without shipping"}</button></Tooltip>
          <Tooltip label="Keep the episode open"><button onClick={() => setConfirming(null)}>Cancel</button></Tooltip></div>}
        {selection === e.id && <div aria-label="Resume in terminal">{targets.map(t =>
          <Tooltip key={t.id} label={t.unavailable ?? t.blurb}><button disabled={!!t.unavailable}
            onClick={() => void act(e, t.id)}>{t.label}</button></Tooltip>)}</div>}
      </article>;
    })}</div>
  </section>;
}

/** The exact local time a recovery link stops working. */
export function recoveryExpiry(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" });
}

function recoveryStatus(view: RecoveryCheckoutView): string {
  switch (view.state) {
    case "waiting-shutdown": return "Waiting for shutdown";
    case "pending": return "Recovery diff pending";
    case "saving": return "Saving diff";
    case "saved": return `Recovery diff saved · Expires ${recoveryExpiry(view.expiresAt!)}`;
    case "no-changes": return "No local changes to save";
    case "expired": return `Recovery diff expired ${recoveryExpiry(view.expiresAt!)}`;
  }
}

/**
 * One owned checkout: held or returned, with its recovery diff state, link expiry, Restore, and
 * while its return is held, the precise reason and a Retry.
 */
function RecoveryCheckout({ episodeId, view, refresh }: { episodeId: string; view: RecoveryCheckoutView; refresh: () => void }) {
  const [destination, setDestination] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function retryReturn() {
    setRetrying(true);
    const result = await api.retryEpisodeReturn(episodeId);
    setRetrying(false);
    setError(result.ok ? null : result.error ?? "Retry failed");
    refresh();
  }
  async function restore(event: FormEvent) {
    event.preventDefault();
    if (!view.itemId || !destination) return;
    setBusy(true);
    const result = await api.restoreRecoveryItem(view.itemId, destination.trim());
    setBusy(false);
    setError(result.ok ? null : result.error ?? "Restore failed");
    if (result.ok) setDestination(null);
    refresh();
  }
  return <div className="recovery-checkout" role="group" aria-label={`Recovery for ${view.path}`}>
    <p>{view.path} · {view.returnState === "returned" ? "Returned" : "Held for guarded recovery"} · {recoveryStatus(view)}</p>
    {view.reason && <p>{view.reason}</p>}
    {view.returnState === "held" && view.returnReason && <p>Return held: {view.returnReason}</p>}
    {view.returnState === "held" && <Tooltip label="Recheck every return guard now; the checkout stays in place unless all of them hold">
      <button disabled={retrying} onClick={() => void retryReturn()}>{retrying ? "Retrying…" : "Retry return"}</button>
    </Tooltip>}
    {view.restores.map(r => <p key={r.id}>{r.state === "completed" ? <>Restored to <code>{r.destination}</code></>
      : r.state === "restoring" || r.state === "promoting" ? <>Restoring to <code>{r.destination}</code>…{r.error && <> {r.error}</>}</>
      : <>Restore to <code>{r.destination}</code> {r.state}: {r.error}</>}</p>)}
    {view.state === "saved" && destination === null && <Tooltip label="Recreate the saved commits, staged changes and working files in a new checkout">
      <button onClick={() => { setError(null); setDestination(`${view.repoRoot}-recovery-${view.itemId!.slice(0, 8)}`); }}>Restore</button>
    </Tooltip>}
    {view.state === "saved" && destination !== null && <form onSubmit={event => void restore(event)}>
      <label>Restore destination <input value={destination} disabled={busy} onChange={event => setDestination(event.target.value)} /></label>
      <Tooltip label="Create a separate checkout at this path; the original checkout is not touched">
        <button type="submit" disabled={busy || !destination.trim()}>{busy ? "Restoring…" : "Restore to separate checkout"}</button>
      </Tooltip>
      <Tooltip label="Keep the recovery diff without restoring it"><button type="button" disabled={busy} onClick={() => setDestination(null)}>Cancel</button></Tooltip>
    </form>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
