import { useEffect, useRef, useState } from "react";
import { Play } from "lucide-react";
import { Icon } from "./Icon.tsx";
import type { VoiceMode } from "@shared/voice.ts";
import { residentSpokenNameKey, type SpokenName } from "@shared/voice-names.ts";
import { RESIDENT_MARKER_COLOR_IDS, type ResidentMarkerColorId } from "@shared/residents.ts";
import { HELD_LINE_KIND_LABELS, playLength, type CallHoldList, type CallHoldSummary, type HeldLine } from "@shared/voice-call-holds.ts";
import { api, fetchHeldReplies } from "../lib/api.ts";
import { acceptHeldList, showHeldReplies } from "../lib/held-replies.ts";
import { residentAccentStyle } from "../residents/marker.ts";
import { Tooltip } from "./Tooltip.tsx";

// Spoken replies held during a call, in the tray popover above Recently heard and in Settings >
// Voice > Recently heard. While a call is on the list only fills; after it, nothing plays until the
// operator plays a line, plays them all oldest first, marks them read or clears them.

const REQUEST_TIMEOUT_MS = 5000;

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

const replies = (count: number) => `${count} ${count === 1 ? "reply" : "replies"}`;

/** A speaker's dot: a resident's own board colour, else a stable colour from the same palette. */
function speakerColor(line: HeldLine, roster: readonly SpokenName[]): ResidentMarkerColorId {
  const split = line.speaker.indexOf(":");
  if (line.speaker.slice(0, split) === "resident") {
    const key = residentSpokenNameKey(line.speaker.slice(split + 1));
    const colorId = roster.find(entry => entry.kind === "resident" && entry.key === key)?.colorId;
    if (colorId) return colorId;
  }
  let hash = 0;
  for (const char of line.speaker) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return RESIDENT_MARKER_COLOR_IDS[hash % RESIDENT_MARKER_COLOR_IDS.length]!;
}

function HeldRow({ line, roster, holding, playing, busy, play }: {
  line: HeldLine; roster: readonly SpokenName[]; holding: boolean; playing: boolean; busy: boolean; play(): void;
}) {
  const kind = HELD_LINE_KIND_LABELS[line.kind];
  const label = `Play the ${kind.toLowerCase()} from ${line.name}`;
  return <li className={"held-row" + (line.readAt !== null ? " is-read" : "") + (playing ? " is-playing" : "")}>
    <span className="held-speaker" style={residentAccentStyle(speakerColor(line, roster))} aria-hidden="true" />
    <div className="held-line">
      <div className="held-who"><strong>{line.name}</strong><time dateTime={new Date(line.heldAt).toISOString()}>{clock(line.heldAt)}</time>
        <span className={"held-chip" + (line.kind === "needs-you" ? " is-need" : "")}>{kind}</span>
        {(playing || line.readAt !== null) && <span className="held-read">{playing ? "playing" : "read"}</span>}</div>
      <p>{line.text}</p>
    </div>
    <Tooltip label={holding ? "Play is paused during the call" : playing ? "Playing now" : `Play this ${kind.toLowerCase()} in ${line.name}'s voice`}>
      <button type="button" className="held-play" aria-label={label} disabled={holding || busy || playing} onClick={play}>
        <Icon icon={Play} size="xs" />
      </button>
    </Tooltip>
  </li>;
}

export function HeldReplies({ summary, roster, mode }: { summary?: CallHoldSummary; roster: readonly SpokenName[]; mode?: VoiceMode }) {
  const [list, setList] = useState<CallHoldList | null>(null);
  const [busy, setBusy] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  /**
   * What the last action reported. A refusal is tied to the list revision it answered and retires
   * once the list moves on, so a newer recovery (another window's Play) or the daemon's own
   * `playError` takes its place. A transport failure has no revision and stays until the next action.
   */
  const [error, setError] = useState<{ message: string; revision: number | null; source: string | null } | null>(null);
  const shown = showHeldReplies(summary);
  const revision = summary?.revision;
  // Only the daemon the voice state names is believed, newest revision first (`acceptHeldList`).
  // Read through a ref, so an answer that lands later is judged by the state at that moment.
  const liveSource = useRef(summary?.source);
  liveSource.current = summary?.source;
  const accept = (next: CallHoldList) => setList(current => acceptHeldList(current, next, liveSource.current));
  useEffect(() => {
    if (!shown) return;
    const controller = new AbortController();
    void fetchHeldReplies(AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])).then(read => {
      if (controller.signal.aborted) return;
      setReadFailed(!read);
      if (read) accept(read);
    });
    return () => controller.abort();
  }, [shown, summary?.source, revision, retry]);
  if (!shown) return null;

  const currentList = list?.summary.source === summary.source ? list : null;
  const lines = currentList?.lines ?? [];
  const holding = summary.active;
  // A call that mutes without holding keeps nothing, but still refuses every Play until it ends.
  const paused = holding || summary.muting === true;
  const unread = lines.filter(line => line.readAt === null);
  const unreadMs = unread.reduce((sum, line) => sum + line.estimatedMs, 0);
  const playing = summary.playing;
  const state = paused ? "call" : summary.unread > 0 ? "ended" : "read";
  const [title, subtitle] = holding
    ? ["Voice playback held", "Call detected. Agents will not speak; replies wait here."]
    : paused ? ["Voice playback muted", "Call detected. Agents will not speak, and new replies are not kept."]
    : summary.unread > 0
      ? summary.call
        ? ["Held replies", "Call detected, and replies play during calls. Play what you want, or clear the list."]
        : ["Call ended", "Nothing played on its own. Play what you want, or clear the list."]
      : ["Held replies", "Every held reply was played or marked read."];
  const banner = paused && !holding
    ? unread.length ? `${replies(unread.length)} held from before this call` : `${replies(lines.length)}, all played or read`
    : holding
    ? `Held since ${summary.since === null ? "the call began" : clock(summary.since)} - ${unread.length ? `${replies(unread.length)}, about ${playLength(unreadMs)} to play` : "nothing held yet"}`
    : unread.length ? `${unread.length} held ${unread.length === 1 ? "reply" : "replies"}, about ${playLength(unreadMs)}` : `${replies(lines.length)}, all played or read`;

  async function act(request: () => Promise<{ ok: boolean; error?: string; reason?: string } & Partial<CallHoldList>>) {
    setBusy(true);
    setError(null);
    const result = await request();
    setBusy(false);
    if (result.lines && result.summary) accept({ lines: result.lines, summary: result.summary });
    if (!result.ok) setError({ message: result.reason ?? result.error ?? "The held replies could not be updated.",
      revision: result.summary?.revision ?? null, source: result.summary?.source ?? null });
  }
  const current = error && (error.revision === null || (error.source === summary.source && error.revision >= summary.revision))
    ? error.message : null;
  const message = current ?? summary.playError;

  return <section aria-label="Held replies" className={`held-pop is-${state}`}>
    <header className="held-head">
      <span className="held-state" aria-hidden="true" />
      <div><strong>{title}</strong><span>{subtitle}</span></div>
    </header>
    <p className="held-banner"><span>{banner}</span>
      {paused ? mode === "auto-muted" && <span>Auto-listening is also off</span> : lines.length > 0 && <span>Oldest first</span>}</p>
    {summary.dropped > 0 && <p className="held-note" role="note">
      {summary.dropped === 1 ? "1 older reply was" : `${summary.dropped} older replies were`} dropped to keep the newest 50.</p>}
    {lines.length > 0 ? <ul>{lines.map(line => <HeldRow key={line.id} line={line} roster={roster} holding={paused}
      playing={playing === line.id} busy={busy} play={() => void act(() => api.playHeldReplies([line.id]))} />)}</ul>
      : currentList ? <p className="held-empty">Nothing held yet.</p>
        : readFailed ? <p className="held-empty" role="alert">Could not read the held replies.{" "}
          <Tooltip label="Read the held replies again"><button type="button" className="btn rh-btn-sm"
            onClick={() => setRetry(count => count + 1)}>Retry</button></Tooltip></p>
          : <p className="held-empty">Loading…</p>}
    {message && <p role="alert" className="held-error">{message}</p>}
    <footer className="held-foot">
      {paused ? <>
        <span className="held-foot-note">Play is paused during the call</span>
        <Tooltip label="Play is paused during the call"><button type="button" className="btn rh-btn-sm" disabled>Play all</button></Tooltip>
      </> : <>
        <Tooltip label="Remove every held reply"><button type="button" className="btn rh-btn-sm" disabled={busy}
          onClick={() => void act(api.clearHeldReplies)}>Clear all</button></Tooltip>
        <span className="held-foot-actions">
          <Tooltip label="Take every held reply out of the count without playing it">
            <button type="button" className="btn rh-btn-sm" disabled={busy || unread.length === 0}
              onClick={() => void act(() => api.markHeldRepliesRead())}>Mark read</button></Tooltip>
          {playing
            ? <Tooltip label="Stop playing held replies"><button type="button" className="btn btn-primary rh-btn-sm" disabled={busy}
              onClick={() => void act(api.stopHeldReplies)}>Stop</button></Tooltip>
            : <Tooltip label="Play every unread reply, oldest first"><button type="button" className="btn btn-primary rh-btn-sm"
              disabled={busy || unread.length === 0} onClick={() => void act(() => api.playHeldReplies())}>Play all</button></Tooltip>}
        </span>
      </>}
    </footer>
  </section>;
}
