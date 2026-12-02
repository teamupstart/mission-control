import { useEffect, useState } from "react";
import type { ManagedEpisodeView, Task } from "@shared/types.ts";
import type { TerminalTargetView } from "@shared/terminal.ts";
import { episodeDeliveryLabel } from "../lib/session-end-actions.ts";
import { api, fetchTerminalTargets } from "../lib/api.ts";

export function useManagedEpisodeHistory(enabled: boolean, liveIds: string) {
  const [episodes, setEpisodes] = useState<ManagedEpisodeView[]>([]);
  const [revision, refresh] = useState(0);
  const waiting = episodes.some(e => e.state === "recoverable" || e.state === "ending");
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const read = async () => {
      const rows = await api.managedHistory();
      if (current && rows) setEpisodes(rows);
    };
    void read();
    const timer = waiting ? window.setInterval(read, 5000) : null;
    return () => { current = false; if (timer !== null) clearInterval(timer); };
  }, [enabled, liveIds, revision, waiting]);
  return { episodes, refresh: () => refresh(n => n + 1) };
}

export function ManagedEpisodeHistory({ tasks, episodes, refresh }: {
  tasks: Task[];
  episodes: ManagedEpisodeView[];
  refresh: () => void;
}) {
  const [targets, setTargets] = useState<TerminalTargetView[]>([]);
  const [selection, setSelection] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!episodes.length) return null;
  async function act(episode: ManagedEpisodeView, backend?: string) {
    const result = backend ? await api.resumeEpisode(episode.id, backend) : await api.endEpisode(episode);
    setError(result.ok ? null : result.error ?? "Episode action failed");
    setSelection(null);
    setConfirming(null);
    refresh();
  }
  return <section className="board-col" aria-label="Managed session history">
    <header className="board-col-head"><h2>Session history</h2></header>
    {error && <p role="alert">{error}</p>}
    <div className="board-col-body">{episodes.map(e => {
      const task = tasks.find(t => t.id === e.taskId);
      const blocked = tasks.filter(t => t.dependencies.some(d => d.type === "task" && d.taskId === e.taskId && d.satisfiedAt === null)).length;
      return <article key={e.id} className="restoring-tile">
        <strong>{task?.title ?? e.taskId ?? e.name}</strong>
        <p>{e.disposition ?? "Unexpected exit"} · {e.receiptPending ? "Waiting for resume launch confirmation" :
          e.state === "ending" ? "Waiting for shutdown" : e.state === "recoverable" ? "Recoverable" : "Closed"}</p>
        {e.holdReason && <p>{e.holdReason}</p>}
        {e.deliveryOutcome && confirming !== e.id && <p>{e.deliveryOutcome}</p>}
        {e.checkouts.map(path => <p key={path}>{path} · Held for guarded recovery</p>)}
        {e.state === "recoverable" && <>
          <button disabled={e.receiptPending} onClick={async () => {
            setTargets((await fetchTerminalTargets())?.targets ?? []);
            setSelection(e.id);
          }}>Resume</button>
          <button onClick={() => setConfirming(e.id)}>Complete</button>
        </>}
        {e.state === "ending" && <button onClick={() => void act(e)}>Retry shutdown</button>}
        {confirming === e.id && <div><p>{episodeDeliveryLabel(e)}. {blocked} dependent tasks still waiting.</p>
          <button onClick={() => void act(e)}>{e.deliveryOutcome ? "Close session" : "End without shipping"}</button>
          <button onClick={() => setConfirming(null)}>Cancel</button></div>}
        {selection === e.id && <div aria-label="Resume in terminal">{targets.map(t =>
          <button key={t.id} disabled={!!t.unavailable} title={t.unavailable ?? t.blurb}
            onClick={() => void act(e, t.id)}>{t.label}</button>)}</div>}
      </article>;
    })}</div>
  </section>;
}
