import { useCallback, useLayoutEffect, useReducer, useRef, useState } from "react";
import type { VoicePlaybackWaitResponse, VoiceState } from "@shared/voice.ts";
import { VOICE_MONOTONIC_TIME_HEADER } from "@shared/voice-answers.ts";
import { captionTiming, captionWordOffsets, sameSpeechPart, SPEAKER_HOLD_MS, SPEAKER_FADE_MS, type SpeakerOverlayState, type SpeechPartId } from "@shared/voice-speech.ts";
import { fetchVoiceCardTime, fetchVoiceState } from "../lib/api.ts";
import { refineVoiceCardClock, VoiceCardClock, type VoiceClockSample } from "../lib/voice-card-clock.ts";

const CAPTION_WORDS = 12;
const PROGRESS_REFRESH_MS = 200;
const SLOW_PROGRESS_MS = 200;

function captionWords(text: string, wordStartsMs?: number[], pcmStartsMs?: number[]) {
  const starts = captionWordOffsets(text);
  return {
    count: starts.length,
    ...captionTiming(wordStartsMs, pcmStartsMs),
    through: (end: number) => end ? text.slice(starts[Math.max(0, end - CAPTION_WORDS)], starts[end]).trimEnd() : "",
  };
}

type CaptionClock = SpeechPartId & { localStart: number };
type ProgressSample = SpeechPartId & VoiceClockSample & { elapsedMs: number };
type PlaybackSnapshot = { playback: SpeakerOverlayState; settingsRevision: number };

function supersedes(next: PlaybackSnapshot, previous: PlaybackSnapshot) {
  const a = next.playback;
  const b = previous.playback;
  if (a.playbackRevision !== b.playbackRevision) return a.playbackRevision > b.playbackRevision;
  if (next.settingsRevision !== previous.settingsRevision) return next.settingsRevision > previous.settingsRevision;
  if (a.stoppedPart && b.stoppedPart && sameSpeechPart(a.stoppedPart, b.stoppedPart)) {
    // More listener matches can move a fallback cutoff in either direction.
    return (a.stoppedPart.matchedWords ?? -1) > (b.stoppedPart.matchedWords ?? -1);
  }
  // Alignment can finish after playback starts without a revision change.
  // Accept it from either transport and never revert to pending timings.
  return !!b.current?.caption && !!a.current?.caption && sameSpeechPart(a.current, b.current) &&
    (a.current.caption.wordStartsMs?.length ?? 0) > (b.current.caption.wordStartsMs?.length ?? 0);
}

// A slow handshake gives only a wide range of possible clock offsets. Narrow
// it with independent monotonic timestamps for caption pacing and fade deadlines.
function useOverlayOffset(connection?: VoiceClockSample) {
  const [offset, setOffset] = useState<number>();
  useLayoutEffect(() => {
    if (!connection) {
      setOffset(undefined);
      return;
    }
    const clock = new VoiceCardClock();
    const initial = clock.observe(connection.sent, connection.received, connection.stamp, connection.stamp);
    setOffset(initial.offset);
    if (!initial.uncertain) return;
    const controller = new AbortController();
    void refineVoiceCardClock(clock, async () => {
      const sent = performance.now();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(500)]);
      const stamp = await fetchVoiceCardTime(signal, VOICE_MONOTONIC_TIME_HEADER);
      return stamp === null ? null : { sent, received: performance.now(), stamp };
    }, estimate => setOffset(estimate.offset), controller.signal, [0, 100]);
    return () => controller.abort();
  }, [connection]);
  return offset;
}

interface ShownSpeaker extends SpeechPartId {
  name: string;
  words?: string;
  pending?: { startedAt: number; end: number; words: ReturnType<typeof captionWords> };
}

/** Rejoin the current WAV at the listener's playback position after reconnect or backgrounding. */
export function SpeakerOverlay({ voice, daemonClockSample }: {
  voice: VoiceState; daemonClockSample?: VoiceClockSample;
}) {
  const [shown, setShown] = useState<ShownSpeaker | null>(null);
  const [fadeDelay, setFadeDelay] = useState<number>(SPEAKER_HOLD_MS);
  const fadeReceived = useRef<number | null>(null);
  // Only the clock survives switching the display off and on during a part.
  const clock = useRef<CaptionClock | null>(null);
  const [refresh, setRefresh] = useState<ProgressSample | null>(null);
  const [ahead, setAhead] = useState<PlaybackSnapshot>();
  const daemonSource = voice.modeVersion?.source;
  const { overlay, overlaySettingsRevision = 0 } = voice.speech;
  // HTTP and stream preferences share a revision independent of playback.
  const [preferences, setPreferences] = useState({ revision: overlaySettingsRevision, captions: overlay?.captions });
  const applyPreferences = useCallback((revision: number, captions: boolean | undefined) => {
    setPreferences(previous => previous.revision >= revision ? previous : { revision, captions });
  }, []);
  useLayoutEffect(() => {
    applyPreferences(overlaySettingsRevision, overlay?.captions);
  }, [overlaySettingsRevision, overlay?.captions, applyPreferences]);
  const captions = overlaySettingsRevision > preferences.revision ? overlay?.captions : preferences.captions;
  const enabled = captions !== undefined;
  // An older off frame omits playback entirely. Keep the HTTP snapshot
  // through that gap until the stream catches up or a newer setting hides it.
  const display = enabled && ahead && (!overlay || supersedes(ahead, { playback: overlay, settingsRevision: overlaySettingsRevision }))
    ? ahead.playback : overlay;
  useLayoutEffect(() => {
    if (ahead && display !== ahead.playback) setAhead(undefined);
  }, [ahead, display]);
  const { current, stoppedPart, stoppedAt, playbackRevision } = display ?? {};
  // A newer preference can enable captions before the stream has caught up
  // to a call-sign-only HTTP handoff. The displayed part owns the next read.
  const offset = useOverlayOffset(enabled ? daemonClockSample : undefined);
  const name = current?.name;
  const caption = captions ? current?.caption : undefined;
  const jobId = enabled ? current?.jobId : undefined;
  const part = current?.part;

  const [waitGeneration, renewWait] = useReducer((value: number) => value + 1, 0);
  // Either request can reach the daemon after a handoff. Order playback by
  // revision, even if the snapshot no longer mentions the outgoing part.
  const reconcileSnapshot = useCallback((state: VoiceState, requestedRevision: number, waitReason?: VoicePlaybackWaitResponse["waitReason"]) => {
    if (!daemonSource || state.modeVersion?.source !== daemonSource) return;
    const { overlay, overlaySettingsRevision: revision = 0 } = state.speech;
    applyPreferences(revision, overlay?.captions);
    // An off response may predate a confirmed re-enable. Recheck the wait
    // against the reconciled display even when the response has no playback.
    if (waitReason === "settings") renewWait();
    if (!overlay || overlay.playbackRevision < requestedRevision) return;
    const newer = overlay.playbackRevision > requestedRevision;
    // A same-part response can supply newly enabled text. Never let a late
    // response replace a newer part or its newer settings.
    const next = { playback: overlay, settingsRevision: revision };
    setAhead(previous => !previous || supersedes(next, previous) ? next : previous);
    return { newer, sample: overlay.current?.caption };
  }, [daemonSource, applyPreferences]);

  useLayoutEffect(() => {
    if (jobId === undefined || part === undefined || playbackRevision === undefined) return;
    const controller = new AbortController();
    // Retry a failed read once within this part's lifetime. A daemon timeout
    // is a successful snapshot and ends the wait.
    void (async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const snapshot = await fetchVoiceState(controller.signal, playbackRevision);
        if (controller.signal.aborted) return;
        if (!snapshot?.state?.speech) continue;
        reconcileSnapshot(snapshot.state, playbackRevision, snapshot.waitReason);
        return;
      }
    })();
    return () => controller.abort();
  }, [jobId, part, playbackRevision, reconcileSnapshot, waitGeneration]);

  // A delayed start may be the only stream frame until playback ends. Spend
  // the second read on a failed request or a slow response for this part.
  useLayoutEffect(() => {
    if (jobId === undefined || part === undefined || playbackRevision === undefined) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const requestedAt = performance.now();
        const snapshot = await fetchVoiceState(controller.signal);
        const receivedAt = performance.now();
        if (controller.signal.aborted) return;
        if (!snapshot?.state?.speech) continue;
        const { newer, sample } = reconcileSnapshot(snapshot.state, playbackRevision) ?? {};
        if (!sample || (!newer && !sameSpeechPart(sample, { jobId, part }))) return;
        setRefresh({ jobId: sample.jobId, part: sample.part, sent: requestedAt, received: receivedAt,
          stamp: sample.startedAt + sample.elapsedMs, elapsedMs: sample.elapsedMs });
        if (newer || receivedAt - requestedAt < SLOW_PROGRESS_MS || sample.elapsedMs >= sample.durationMs) return;
      }
    }, PROGRESS_REFRESH_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [jobId, part, playbackRevision, captions, reconcileSnapshot]);

  // A negative CSS delay enters the fade partway through. An already expired
  // pill is removed before paint, including when captions are off.
  const visible = shown !== null;
  useLayoutEffect(() => {
    if (!enabled || name || !visible) {
      fadeReceived.current = null;
      return;
    }
    // CSS measures delay from the original render, even if a more precise
    // clock reading arrives while the timer is running.
    const now = performance.now();
    const received = fadeReceived.current ??= now;
    const stop = stoppedAt === undefined || offset === undefined ? received : Math.min(received, stoppedAt + offset);
    const remaining = stop + SPEAKER_HOLD_MS + SPEAKER_FADE_MS - now;
    if (remaining <= 0) {
      setShown(null);
      return;
    }
    setFadeDelay(SPEAKER_HOLD_MS - (received - stop));
    const timer = window.setTimeout(() => setShown(null), Math.ceil(remaining));
    return () => window.clearTimeout(timer);
  }, [enabled, name, stoppedAt, offset, visible]);

  useLayoutEffect(() => {
    if (!enabled) {
      setShown(null);
      return;
    }
    if (!current) {
      setShown(previous => {
        if (!previous) return null;
        // A whole part may have played between updates. Its stop retires
        // the older speaker without completing or fading the wrong line.
        if (stoppedPart && !sameSpeechPart(previous, stoppedPart)) return null;
        const { jobId, part, name, pending } = previous;
        if (!captions) return { jobId, part, name };
        if (!pending) return previous;
        if (!stoppedPart) return { jobId, part, name, words: previous.words };
        const { words, startedAt } = pending;
        let end = pending.end;
        if (stoppedPart.completed) {
          end = words.count;
        } else if (stoppedPart.spokenWords !== undefined) {
          // Freeze visible fallback words. Only new listener matches can
          // restore missing words, and neither may pass the original stop.
          const matched = stoppedPart.matchedWords ?? stoppedPart.spokenWords;
          if (matched > words.matched) end = Math.max(end, matched);
          end = Math.min(end, stoppedPart.spokenWords, words.count);
        } else if (stoppedAt !== undefined) {
          // Both stamps use the daemon clock. Undo reveals during stop delivery
          // without adding words if the dashboard was behind at interruption.
          end = Math.min(end, words.countAt(stoppedAt - startedAt));
        }
        const incomplete = !stoppedPart.completed && words.matched < words.count;
        return { jobId, part, name, words: words.through(end), ...(incomplete && { pending }) };
      });
      return;
    }
    const { jobId, part, name } = current;
    if (!caption) {
      setShown({ jobId, part, name });
      return;
    }
    const { text, elapsedMs, startedAt } = caption;
    // A less delayed sample puts the start earlier on our monotonic clock.
    // Catch up within a part, but never rewind on a stale frame.
    let localStart = performance.now() - elapsedMs;
    if (clock.current && sameSpeechPart(clock.current, caption)) localStart = Math.min(localStart, clock.current.localStart);
    if (refresh && sameSpeechPart(refresh, caption)) {
      // Reapply a refined offset without restarting the progress requests. A
      // reading outside the request window cannot establish the sample's age.
      const estimate = offset === undefined ? refresh.received : refresh.stamp + offset;
      const sampledAt = estimate >= refresh.sent && estimate <= refresh.received ? estimate : refresh.received;
      localStart = Math.min(localStart, sampledAt - refresh.elapsedMs);
    }
    clock.current = { jobId, part, localStart };
    const words = captionWords(text, caption.wordStartsMs, caption.pcmStartsMs);
    let timer: number;
    const advance = () => {
      const elapsed = Math.max(0, performance.now() - localStart);
      const end = words.countAt(elapsed);
      setShown({ jobId, part, name, words: words.through(end), pending: { startedAt, end, words } });
      const next = words.times[end];
      if (next !== undefined) timer = window.setTimeout(advance, Math.ceil(next - elapsed));
    };
    advance();
    return () => window.clearTimeout(timer);
  }, [enabled, current, caption, captions, stoppedPart, stoppedAt, refresh, offset]);

  if (!enabled || !shown) return null;
  return <aside aria-label="Current speaker" className="speaker-overlay" data-fading={!current || undefined}
    style={current ? undefined : { animation: `speaker-fade ${SPEAKER_FADE_MS}ms ease-out ${fadeDelay}ms forwards` }}>
    <strong>
      <span className="speaker-wave" aria-hidden="true"><i /><i /><i /><i /><i /></span>
      <span>{shown.name}</span>
    </strong>
    {captions && shown.words && <p><span>{shown.words}</span></p>}
  </aside>;
}
