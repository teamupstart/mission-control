import { useEffect, useRef, useState, type FormEvent } from "react";
import type { ManagedEndDisposition, ManagedEpisodeView, RecoveryCheckoutView, Task } from "@shared/types.ts";
import type { TerminalTargetView } from "@shared/terminal.ts";
import { episodeAwaitingSettlement, episodeNeedsAttention } from "../lib/episode-needs-attention.ts";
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
  // A saved diff has its own expiry timer. Other outstanding work can settle on the
  // daemon without a Board action, including a checkout with no recovery view yet.
  const waiting = episodes.some(episodeAwaitingSettlement);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    let retry: number | undefined;
    const read = async () => {
      const rows = await api.managedHistory();
      if (!current) return;
      setReadError(rows ? null : "Could not load session history. Retrying…");
      if (rows) setEpisodes(rows.filter(episodeNeedsAttention));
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
  return { episodesNeedingAttention: episodes, readError, refresh: () => refresh(n => n + 1) };
}

/**
 * The state an episode's spine, flag and tone show: amber needs you, blue is the daemon waiting,
 * grey is closed. `wrap` belongs to the state, not to its copy's length: a waiting state may wrap
 * onto a second line in a narrow column, and the flag is never cut short.
 */
function episodeState(e: ManagedEpisodeView): { label: string; tone: "attention" | "working" | "neutral"; wrap: boolean } {
  if (e.receiptPending) return { label: "Waiting for resume launch confirmation", tone: "working", wrap: true };
  if (e.state === "ending") return { label: "Waiting for shutdown", tone: "working", wrap: true };
  if (e.state === "recoverable" && e.resident) return { label: "Recovering automatically", tone: "working", wrap: true };
  if (e.state === "recoverable") return { label: "Recoverable", tone: "attention", wrap: false };
  return { label: "Closed", tone: "neutral", wrap: false };
}

/** The kicker's tone, keyed by the typed disposition; no disposition yet means an unexpected exit. */
const DISPOSITION_TONE: Record<ManagedEndDisposition, string> = { Completed: "k-done", "Ended without shipping": "" };
function dispositionTone(disposition: ManagedEndDisposition | null): string {
  return disposition === null ? "k-exit" : DISPOSITION_TONE[disposition];
}

export function ManagedEpisodeHistory({ tasks, episodesNeedingAttention: episodes, readError, refresh }: {
  tasks: Task[];
  readError: string | null;
  episodesNeedingAttention: ManagedEpisodeView[];
  refresh: () => void;
}) {
  const [targets, setTargets] = useState<TerminalTargetView[]>([]);
  const [selection, setSelection] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<ManagedEpisodeView | null>(null);
  // Each action's error belongs to the card it was taken on.
  const [errors, setErrors] = useState<Record<string, string>>({});
  // The picker and the confirm replace the buttons that opened them, so focus follows: into the
  // panel when it opens, back to the card's buttons when Cancel closes it.
  const cards = useRef(new Map<string, HTMLElement>());
  const [focusTo, setFocusTo] = useState<{ id: string; selector: string } | null>(null);
  useEffect(() => {
    if (!focusTo) return;
    // Only focus that the closing panel took with it: never pull focus from where the person moved it.
    const active = document.activeElement;
    if (!active || active === document.body) cards.current.get(focusTo.id)?.querySelector<HTMLElement>(focusTo.selector)?.focus();
    setFocusTo(null);
  }, [focusTo]);
  const visibleEpisodes = episodes.filter((e) => {
    const task = e.taskId ? tasks.find((t) => t.id === e.taskId) : undefined;
    return task?.status !== "hibernated";
  });
  if (!visibleEpisodes.length && !readError) return null;
  const FOOT = ":scope > .mh-acts button:not(:disabled)";
  function setError(episodeId: string, message: string | null) {
    setErrors(({ [episodeId]: _, ...rest }) => message === null ? rest : { ...rest, [episodeId]: message });
  }
  async function act(episode: ManagedEpisodeView, backend?: string) {
    const result = backend ? await api.resumeEpisode(episode.id, backend) : await api.endEpisode(episode);
    setError(episode.id, result.ok ? null : result.error ?? "Episode action failed");
    setSelection(null);
    setConfirming(null);
    // A Resume or Complete taken from its panel removes the control that had focus; hand it back to the card.
    setFocusTo({ id: episode.id, selector: FOOT });
    refresh();
  }
  return <section className="board-col tone-attention mh-col" aria-label="Managed session history">
    <header className="board-col-head"><span className="board-swatch" aria-hidden="true" /><h2>Session history</h2>
      <span className="board-col-n">{visibleEpisodes.length}</span></header>
    {readError && <p className="mh-banner" role="alert"><i aria-hidden="true" />{readError}</p>}
    <div className="board-col-body">{visibleEpisodes.map(e => {
      const task = tasks.find(t => t.id === e.taskId);
      const blocked = tasks.filter(t => t.dependencies.some(d => d.type === "task" && d.taskId === e.taskId && d.satisfiedAt === null)).length;
      const state = episodeState(e);
      const disposition = e.disposition ?? "Unexpected exit";
      const error = errors[e.id];
      const picking = selection === e.id;
      const confirm = confirming?.id === e.id ? confirming : null;
      // Every owned checkout stays visibly held; recovery state appears once an end request exists.
      const paths = [...new Set([...e.checkouts, ...(e.recovery ?? []).map(view => view.path)])];
      return <article key={e.id} className={`mh-card tone-${state.tone}`}
        ref={el => { if (el) cards.current.set(e.id, el); else cards.current.delete(e.id); }}>
        <div className="mh-head"><strong className="mh-title">{task?.title ?? e.taskId ?? e.name}</strong>
          <span className={`tile-flag mh-state${state.wrap ? " is-wrap" : ""}`}>{state.label}</span></div>
        <div className="mh-why"><span className={`mh-kind ${dispositionTone(e.disposition)}`.trimEnd()}>{disposition}</span>
          {e.deliveryOutcome && !confirm && <span className="mh-delivery">{e.deliveryOutcome}</span>}
          {e.holdReason && <span className="mh-hold">{e.holdReason}</span>}</div>
        {paths.length > 0 && <ul className="mh-cos">{paths.map(path => {
          const view = e.recovery?.find(candidate => candidate.path === path);
          return <li key={path}>{view ? <RecoveryCheckout episodeId={e.id} view={view} refresh={refresh} /> : <div className="mh-co">
            <CheckoutPath path={path} />
            <div className="mh-stat"><span className="tile-flag mh-held">Held for guarded recovery</span></div>
            {(e.state === "recoverable" || e.state === "live") &&
              <div className="mh-diff d-none"><i aria-hidden="true" /><span>Recovery diff starts once the session is ended</span></div>}
          </div>}</li>;
        })}</ul>}
        {error && <p className="mh-alert" role="alert">{error}</p>}
        {confirm ? <div className="mh-inset confirm"><h3>Complete this episode</h3>
          <p>{episodeDeliveryLabel(confirm)}.</p>
          <p className="sub">{blocked} dependent tasks still waiting.</p>
          <div className="mh-acts">
            <Tooltip label="Confirm the displayed disposition"><button className={`btn ${confirm.deliveryOutcome ? "btn-send" : "btn-remedy"}`}
              onClick={() => void act(confirm)}>{confirm.deliveryOutcome ? "Close session" : "End without shipping"}</button></Tooltip>
            <Tooltip label="Keep the episode open"><button className="btn btn-ghost" onClick={() => { setConfirming(null); setFocusTo({ id: e.id, selector: FOOT }); }}>Cancel</button></Tooltip>
          </div></div>
        : picking ? <div className="mh-inset" role="group" aria-label="Resume in terminal"><h3>Resume in</h3>
          <div className="mh-targets">{targets.map(t =>
            <Tooltip key={t.id} label={t.unavailable ? `${t.label} is unavailable` : `Resume this conversation in ${t.label}`}>
              <button className="mh-target" disabled={!!t.unavailable} onClick={() => void act(e, t.id)}>
                <span className="g" aria-hidden="true">{t.glyph}</span>
                <span className="t">{t.label}<small>{t.unavailable ?? t.blurb}</small></span>
              </button></Tooltip>)}</div>
          <div className="mh-acts"><Tooltip label="Close the terminal list without resuming">
            <button className="btn btn-ghost" onClick={() => { setSelection(null); setFocusTo({ id: e.id, selector: FOOT }); }}>Cancel</button></Tooltip></div></div>
        : <>
          {/* The daemon reopens, relaunches or ends a resident itself, so its card offers neither choice. */}
          {e.state === "recoverable" && !e.resident && <div className="mh-acts">
            <Tooltip label="Resume this conversation in a terminal"><button className="btn btn-send" disabled={e.receiptPending} onClick={async () => {
              const available = await fetchTerminalTargets();
              if (!available?.targets.length) { setError(e.id, "No terminal targets available. Retry Resume."); return; }
              setError(e.id, null);
              setTargets(available.targets);
              setConfirming(null);
              setSelection(e.id);
              setFocusTo({ id: e.id, selector: ".mh-target:not(:disabled), .mh-inset .btn" });
            }}>Resume</button></Tooltip>
            <Tooltip label="Review delivery and end this episode"><button className="btn" onClick={() => {
              setSelection(null);
              setConfirming(e);
              setFocusTo({ id: e.id, selector: ".mh-inset.confirm .btn-ghost" });
            }}>Complete</button></Tooltip>
          </div>}
          {e.state === "ending" && <div className="mh-acts"><Tooltip label="Check runtime departure again">
            <button className="btn" onClick={() => void act(e)}>Retry shutdown</button></Tooltip></div>}
        </>}
      </article>;
    })}</div>
  </section>;
}

/** A checkout path cut to its last two segments, for a column too narrow for the whole of it. */
export function checkoutPathTail(path: string): string | null {
  const segments = path.split("/").filter(Boolean);
  return segments.length > 2 ? segments.slice(-2).join("/") : null;
}

/** The path tail on screen; the full path in the tooltip and, for assistive technology, in the text. */
function CheckoutPath({ path }: { path: string }) {
  const tail = checkoutPathTail(path);
  return <div className="mh-co-line"><Tooltip label={path} focusable><span className="mh-path">
    <span aria-hidden="true">{tail === null ? path : <><span className="dim">…/</span>{tail}</>}</span>
    <span className="sr-only">{path}</span>
  </span></Tooltip></div>;
}

/** The exact local time a recovery link stops working. */
export function recoveryExpiry(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" });
}

const DIFF_TONE: Record<RecoveryCheckoutView["state"], string> = {
  "waiting-shutdown": "d-wait", pending: "d-pending", saving: "d-saving", saved: "d-saved", "no-changes": "d-none", expired: "d-expired",
};

function recoveryStatus(view: RecoveryCheckoutView): React.ReactNode {
  switch (view.state) {
    case "waiting-shutdown": return "Waiting for shutdown";
    case "pending": return "Recovery diff pending";
    case "saving": return "Saving diff";
    case "saved": return <>Recovery diff saved · <b>Expires {recoveryExpiry(view.expiresAt!)}</b></>;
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
  const held = view.returnState === "held";
  const canRestore = view.state === "saved" && destination === null;
  return <div className="mh-co" role="group" aria-label={`Recovery for ${view.path}`}>
    <CheckoutPath path={view.path} />
    <div className="mh-stat">{view.returnState === "returned"
      ? <span className="tile-flag mh-returned">Returned</span>
      : <span className="tile-flag mh-held">Held for guarded recovery</span>}</div>
    <div className={`mh-diff ${DIFF_TONE[view.state]}`}><i aria-hidden="true" /><span>{recoveryStatus(view)}</span></div>
    {view.reason && <p className="mh-note">{view.reason}</p>}
    {held && view.returnReason && <p className="mh-note"><b>Return held:</b> {view.returnReason}</p>}
    {view.restores.length > 0 && <ul className="mh-restores">{view.restores.map(r => <li key={r.id} className={`r-${r.state}`}><span>
      {r.state === "completed" ? <>Restored to <code>{r.destination}</code></>
        : r.state === "restoring" || r.state === "promoting" ? <>Restoring to <code>{r.destination}</code>…{r.error && <> {r.error}</>}</>
        : <>Restore to <code>{r.destination}</code> {r.state}: {r.error}</>}</span></li>)}</ul>}
    {view.state === "saved" && destination !== null && <form className="mh-inset" onSubmit={event => void restore(event)}>
      <label className="mh-field">Restore destination <input value={destination} disabled={busy} onChange={event => setDestination(event.target.value)} /></label>
      <p className="sub">A new checkout is created there. This checkout is not touched.</p>
      <div className="mh-acts">
        <Tooltip label="Create a separate checkout at this path; the original checkout is not touched">
          <button className="btn btn-send" type="submit" disabled={busy || !destination.trim()}>{busy ? "Restoring…" : "Restore to separate checkout"}</button>
        </Tooltip>
        <Tooltip label="Keep the recovery diff without restoring it"><button className="btn btn-ghost" type="button" disabled={busy} onClick={() => setDestination(null)}>Cancel</button></Tooltip>
      </div>
    </form>}
    {(canRestore || held) && <div className="mh-acts">
      {canRestore && <Tooltip label="Recreate the saved commits, staged changes and working files in a new checkout">
        <button className="btn btn-send" onClick={() => { setError(null); setDestination(`${view.repoRoot}-recovery-${view.itemId!.slice(0, 8)}`); }}>Restore</button>
      </Tooltip>}
      {held && <Tooltip label="Recheck every return guard now; the checkout stays in place unless all of them hold">
        <button className="btn btn-ghost" disabled={retrying} onClick={() => void retryReturn()}>{retrying ? "Retrying…" : "Retry return"}</button>
      </Tooltip>}
    </div>}
    {error && <p className="mh-alert" role="alert">{error}</p>}
  </div>;
}
