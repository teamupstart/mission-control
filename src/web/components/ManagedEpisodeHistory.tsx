import { useEffect, useState } from "react";
import type { ManagedEpisodeView, Task } from "@shared/types.ts";
import type { TerminalTargetView } from "@shared/terminal.ts";
import { episodeDeliveryLabel } from "../lib/session-end-actions.ts";
import { Tooltip } from "./Tooltip.tsx";
import { api, fetchTerminalTargets } from "../lib/api.ts";

export function useManagedEpisodeHistory(enabled: boolean, liveIds: string) {
  const [episodes, setEpisodes] = useState<ManagedEpisodeView[]>([]);
  const [readError, setReadError] = useState<string | null>(null);
  const [revision, refresh] = useState(0);
  const waiting = episodes.some(e => e.state === "recoverable" || e.state === "ending");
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
        {e.checkouts.map(path => <p key={path}>{path} · Held for guarded recovery</p>)}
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
