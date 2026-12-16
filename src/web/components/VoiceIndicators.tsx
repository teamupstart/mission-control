import { VoiceTranscriptText } from "./VoiceTranscriptText.tsx";
import { spokenNameLabel } from "@shared/voice-names.ts";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  listenerMicrophoneBlocked, voiceCaptures, voiceCapable, VOICE_HOLD_BLOCK_TEXT, VOICE_INDICATOR_IDS, type VoiceHoldBlock, type VoiceIndicatorId,
  type ConversationMutation, type VoiceMode, type VoiceState,
} from "@shared/voice.ts";
import { api } from "../lib/api.ts";
import { formatChord } from "../lib/keybindings.ts";
import { useUiConfig } from "../lib/uiConfig.ts";
import { saveIndicatorSelection, useVoiceSettingsActions } from "../lib/voice-settings-actions.ts";
import { Keycap } from "./Keycap.tsx";
import { Tooltip } from "./Tooltip.tsx";

export const VoiceWindow = createContext<{
  state: VoiceState;
  mutePending: boolean;
  setMuted(muted: boolean): Promise<void>;
  openSetup(): void;
} | null>(null);

const TRANSCRIPT_TOAST_GAP = 8;
/** Lowest transcript height kept on screen when a tall toast stack leaves little room above it. */
const TRANSCRIPT_MIN_HEIGHT = 56;

/**
 * Keep the live transcript and the corner toast's cards apart wherever they share the bottom
 * edge: the bottom-right card always, the capsule and the bottom-left card in narrow windows.
 * The transcript rises above the cards. In a window too short for both, the toast stack also
 * gives up height and scrolls, so every countdown and control stays reachable and uncovered.
 * Nothing moves when the two do not overlap.
 */
/** `placement` names the transcript's style and corner: a move to the other corner keeps its size, so no resize reports it. */
function useTranscriptClearsToasts(aside: RefObject<HTMLElement | null>, active: boolean, placement: string) {
  useLayoutEffect(() => {
    const element = aside.current;
    if (!active || !element) return;
    const view = element.ownerDocument.defaultView!;
    let lift = 0;
    let stack: HTMLElement | null = null;
    const release = () => stack?.style.removeProperty("--voice-stack-max");
    const place = () => {
      const found = element.ownerDocument.querySelector<HTMLElement>(".voice-card-stack");
      if (found !== stack) {
        if (stack) { observer.unobserve(stack); release(); }
        stack = found;
        if (stack) observer.observe(stack);
      }
      const own = element.getBoundingClientRect();
      // Where the transcript ends without a lift. Its horizontal extent never changes.
      const bottom = own.bottom + lift;
      const cards = stack ? [...stack.querySelectorAll(".voice-card")].map(card => card.getBoundingClientRect())
        .filter(box => box.right > own.left && box.left < own.right) : [];
      let wanted = 0;
      let squeeze: number | null = null;
      if (stack && cards.length) {
        // Measure the stack's natural height, not the height a previous squeeze left it.
        const area = stack.getBoundingClientRect();
        const style = view.getComputedStyle(stack);
        const inset = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
        const cardsBottom = area.bottom - parseFloat(style.paddingBottom);
        const naturalTop = cardsBottom - (stack.scrollHeight - inset);
        wanted = Math.ceil(Math.max(0, bottom + TRANSCRIPT_TOAST_GAP - naturalTop));
        const room = Math.floor(Math.max(0, bottom - 2 * TRANSCRIPT_TOAST_GAP - TRANSCRIPT_MIN_HEIGHT));
        if (wanted > room) {
          wanted = room;
          // Scrolled cards stay visible in the stack's padding, so its border box starts below the transcript.
          squeeze = Math.max(0, Math.floor(area.bottom - (bottom - room) - TRANSCRIPT_TOAST_GAP));
        }
      }
      if (squeeze === null) release();
      else stack!.style.setProperty("--voice-stack-max", squeeze + "px");
      const next = wanted;
      if (next === lift) return;
      lift = next;
      if (lift) element.style.setProperty("--vt-lift", lift + "px");
      else element.style.removeProperty("--vt-lift");
    };
    const observer = new ResizeObserver(place);
    observer.observe(element);
    view.addEventListener("resize", place);
    place();
    return () => {
      observer.disconnect();
      view.removeEventListener("resize", place);
      release();
      element.style.removeProperty("--vt-lift");
    };
  }, [aside, active, placement]);
}

export function VoiceWindowProvider({ state, enabled, acknowledgeVoiceMode, openSetup, children }: {
  state: VoiceState | null; enabled: boolean; acknowledgeVoiceMode(ack: VoiceState): void; openSetup(): void; children: ReactNode;
}) {
  const [failure, setFailure] = useState<{ muted: boolean; message: string } | null>(null);
  const [pendingMute, setPendingMute] = useState<boolean | null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!enabled) setPendingMute(null);
    return () => {
      activeRequest.current?.abort();
      activeRequest.current = null;
    };
  }, [enabled]);
  const setMuted = useCallback(async (muted: boolean) => {
    if (activeRequest.current) return;
    const request = new AbortController();
    activeRequest.current = request;
    setPendingMute(muted);
    setFailure(null);
    const deadline = AbortSignal.timeout(5000);
    const result = await api.setVoiceMuted(muted, AbortSignal.any([request.signal, deadline]));
    if (request.signal.aborted) return;
    if (result.ok && result.state) acknowledgeVoiceMode(result.state);
    activeRequest.current = null;
    setPendingMute(null);
    if (deadline.aborted || !result.ok) {
      const message = deadline.aborted
        ? "Voice mute change timed out. The result is unconfirmed. Check the indicator and retry if needed."
        : result.error ?? "Could not change voice mute.";
      setFailure({ muted, message });
    }
  }, [acknowledgeVoiceMode]);
  const mode = state?.mode;
  const showFailure = failure && enabled && mode && mode !== "off"
    && (mode === "unavailable" || (mode === "muted") !== failure.muted);
  // Retire the alert when any window achieves the requested state. A later unmute must
  // not resurrect an old mute failure.
  useEffect(() => {
    if (failure && !showFailure) setFailure(null);
  }, [failure, showFailure]);
  const value = useMemo(() => enabled && state ? {
    state, openSetup, setMuted, mutePending: pendingMute !== null,
  } : null, [enabled, state, openSetup, setMuted, pendingMute]);
  const transcript = enabled && state && (voiceCaptures(state.mode) || (state.localHoldPolicy && state.mode === "waiting-for-key")) ? state.transcript : undefined;
  const phaseLabel = transcript && { ready: "Microphone ready", audio: "Audio detected", words: "Transcribing" }[transcript.phase];
  const transcriptRef = useRef<HTMLElement>(null);
  useTranscriptClearsToasts(transcriptRef, !!transcript?.text, `${transcript?.style}-${transcript?.corner}`);
  return <VoiceWindow.Provider value={value}>
    {children}
    {transcript?.text && <aside ref={transcriptRef} aria-label="Live voice transcript"
      className={`voice-transcript vt-${transcript.style} vt-${transcript.corner} vt-${transcript.phase}`}>
      <strong>{phaseLabel}</strong>
      <VoiceTranscriptText as="span" className="vt-text" text={transcript.text} />
    </aside>}
    {enabled && <div className={pendingMute === null ? "sr-only" : "vi-window-feedback"} role="status" aria-label="Voice feedback">
      {pendingMute === null ? phaseLabel : (pendingMute ? "Muting voice…" : "Unmuting voice…")}
    </div>}
    {showFailure && <div className="vi-window-feedback">
      <span role="alert">{failure.message}</span>
      <Tooltip label="Dismiss voice error"><button type="button" className="btn btn-ghost"
        aria-label="Dismiss voice error" onClick={() => setFailure(null)}>Dismiss</button></Tooltip>
    </div>}
  </VoiceWindow.Provider>;
}

export function confirmedVoiceHotkey(state: VoiceState): string | null {
  const chord = state.registeredHotkey;
  return chord && chord === state.configuredHotkey && !state.pendingHotkey && voiceCapable(state, "hotkey") && (!state.hotkeyError || state.hotkeyError.chordInForce === chord) ? chord : null;
}

const modes = {
  listening: ["Listening", "Say a name, then your message.", "M8 1.5a2 2 0 0 0-2 2v4a2 2 0 0 0 4 0v-4a2 2 0 0 0-2-2z M4 7.5a4 4 0 0 0 8 0M8 11.5v3M5.5 14.5h5"],
  muted: ["Muted", "Nothing is heard until you unmute.", "M10 6V3.5a2 2 0 0 0-3.7-1M6 6v1.5a2 2 0 0 0 3 1.7 M4 7.5a4 4 0 0 0 6.3 3.3M12 7.5a4 4 0 0 1-.3 1.5M8 11.5v3M5.5 14.5h5M2 1.5l12 13"],
  "waiting-for-key": ["Waiting for hotkey", "Microphone off until the hotkey is held.", "M10 6V3.5a2 2 0 0 0-3.7-1M6 6v1.5a2 2 0 0 0 3 1.7 M4 7.5a4 4 0 0 0 6.3 3.3M8 11.5v3M5.5 14.5h5M2 1.5l12 13"],
  "auto-muted": ["On a call", "Another app is using the microphone.", "M3 2.5h2.5l1 3-1.5 1a7 7 0 0 0 3.5 3.5l1-1.5 3 1V12a1.5 1.5 0 0 1-1.5 1.5A9.5 9.5 0 0 1 1.5 4 1.5 1.5 0 0 1 3 2.5z"],
  "push-to-talk": ["Talk", "Listening while held.", "M8 3a1.7 1.7 0 0 0-1.7 1.7v3a1.7 1.7 0 0 0 3.4 0v-3A1.7 1.7 0 0 0 8 3z M4.8 8a3.2 3.2 0 0 0 6.4 0M8 11.2v2.3M2 4.5a7 7 0 0 0 0 5.5M14 4.5a7 7 0 0 1 0 5.5"],
  unavailable: ["Not listening", "Open Setup to see what voice needs.", "M8 2l6 11H2zM8 6v3m0 2v.1"],
} as const;

const styles: Record<VoiceIndicatorId, string> = {
  "status-line": "Status line", topbar: "Top-bar segment", floating: "Floating button",
  edge: "Edge light", composer: "Composer microphone",
};

export function VoiceIndicatorButton({ id, mode, chord, onClick, pending, showHoldHint, blocked }: {
  id: VoiceIndicatorId; mode: Exclude<VoiceMode, "off">; chord?: string; onClick?: () => void; pending?: boolean; showHoldHint?: boolean;
  /** Why the daemon authorizes no capture for the hold the desktop reports down. */
  blocked?: VoiceHoldBlock;
}): React.JSX.Element {
  const [word, hint, path] = modes[mode];
  const action = mode === "muted" ? "Unmute" : mode === "unavailable" ? "Open Setup" : "Mute";
  const clickAction = `Click to ${action.toLowerCase()}`;
  const holdAction = mode === "auto-muted" || mode === "push-to-talk" ? "to talk" : "to talk during call auto-mute";
  const shortcut = chord && <>Hold <Keycap chord={chord} /> {holdAction}</>;
  const actions = <>{clickAction}{shortcut && <span className="vi-shortcut"> · {shortcut}</span>}</>;
  const name = `Voice: ${word.toLowerCase()}. ${action}`;
  const tip = `${hint} ${clickAction}.`;
  const inlineHoldHint = id === "floating" || id === "status-line";
  const holding = showHoldHint && mode === "push-to-talk";
  // The key is down but nothing is being captured: never claim to listen.
  const holdBlocked = holding && blocked ? VOICE_HOLD_BLOCK_TEXT[blocked].now : null;
  const cls = `vi vi-${id} vi-${mode}${holdBlocked ? " vi-hold-blocked" : ""}${id === "topbar" ? " pulse-seg pulse-btn" : ""}`;
  const stateLabel = holdBlocked ? "Not listening" : holding ? "Listening while held" : word;
  const holdingHint = holdBlocked ?? "Release to finish";
  const face = <>
    <svg width="14" height="14" aria-hidden="true" viewBox="0 0 16 16"><path d={path} /></svg>
    <span className={id === "topbar" ? "tb-label" : "vi-word"}>{stateLabel}</span>
    {id === "status-line" && onClick && <><span className="vi-hint">{hint}</span><span className="vi-action">{actions}</span></>}
    {showHoldHint && inlineHoldHint && <span className={id === "floating" ? "vi-expanded" : "vi-action"}>{holding ? holdingHint : <>Hold {chord
      ? <><Keycap chord={chord} /><span className="sr-only">{formatChord(chord)}</span></>
      : "the hotkey"} to talk</>}</span>}
    {id === "floating" && onClick && <span className="vi-expanded">· {actions}</span>}
  </>;
  const button = onClick ? <Tooltip label={{
    description: `${tip}${chord ? ` Hold ${formatChord(chord)} ${holdAction}. Tap the shortcut to toggle mute.` : ""}`,
    // The floating control expands into its own hint on hover or focus.
    content: id === "floating" ? null : <>{tip}{shortcut && <> {shortcut}. Tap the shortcut to toggle mute.</>}</>,
  }}><button type="button" className={cls} aria-label={name} aria-disabled={pending || undefined} onClick={pending ? undefined : onClick}>{face}</button></Tooltip>
    : showHoldHint && !inlineHoldHint
      ? <Tooltip focusable label={holding ? holdingHint : `Hold ${chord ? formatChord(chord) : "the hotkey"} to talk`}>
        <span className={cls} role="status" aria-label={`Voice: ${stateLabel}${holdBlocked ? `. ${holdBlocked}` : ""}`}>{face}</span>
      </Tooltip>
      : <span className={cls} role={showHoldHint ? "status" : undefined}>{face}</span>;
  return id === "edge" ? <div className={`vi-edge-line vi-${mode}${holdBlocked ? " vi-hold-blocked" : ""}`}>{button}</div> : button;
}

// The daemon can stay in listening mode across a microphone permission change.
// Keep a blocked hold's more specific explanation and preserve mute controls.
export function voiceIndicatorMode(state: VoiceState): VoiceMode {
  if (listenerMicrophoneBlocked(state) && !state.pushToTalkBlocked &&
      (voiceCaptures(state.mode) || state.mode === "waiting-for-key")) return "unavailable";
  return state.mode;
}

export function useVoiceComposerHint(sessionId: string): string | null {
  const voice = useContext(VoiceWindow);
  const ui = useUiConfig();
  if (!voice || !ui.voice.indicators.includes("composer")) return null;
  const { state } = voice;
  switch (voiceIndicatorMode(state)) {
    case "listening": {
      const entry = state.roster.find(entry => entry.sessionId === sessionId);
      if (entry?.isReferenceName) return `Message to send… or say ${spokenNameLabel(entry)}, …`;
      const name = entry?.name;
      return name ? `Message to send… or say "${name}, …"` : null;
    }
    case "waiting-for-key": return "Hold the voice hotkey to talk";
    case "muted": return "Voice is muted";
    case "push-to-talk": return state.pushToTalkBlocked ? `Not listening · ${VOICE_HOLD_BLOCK_TEXT[state.pushToTalkBlocked].now}` : "Listening while held";
    case "auto-muted": {
      const chord = confirmedVoiceHotkey(state);
      return chord && ui.keybindingHints ? `On a call · hold ${formatChord(chord)} to talk` : "On a call";
    }
    default: return null;
  }
}

export const PAUSE_CHECK_DISCLOSURE =
  "Pause checks may share partial text with a Voice provider or signed-in runner and use paid credits, even with recipient routing off.";

export function useConversationChange(mutation: ConversationMutation | null) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<{ request: ConversationMutation; message: string } | null>(null);
  const change = async () => {
    if (!mutation || pending) return;
    setPending(true);
    setFailure(null);
    const result = await api.changeConversation(mutation);
    setPending(false);
    if (!result.ok) setFailure({ request: mutation, message: result.error ?? "Conversation unavailable." });
  };
  // A late failure in one window cannot describe a new connection or a different toolbar.
  const error = failure && failure.request.generation === mutation?.generation &&
    failure.request.sessionId === mutation.sessionId ? failure.message : null;
  return { pending, error, change };
}

function EndConversation({ name, sessionId, generation }: { name: string; sessionId: string; generation: string }) {
  const { pending, error, change } = useConversationChange({ action: "end", sessionId, generation });
  return <>
    <Tooltip label={`End the conversation with ${name}`}>
      <button type="button" className="vi-action" disabled={pending} onClick={change}>End conversation</button>
    </Tooltip>
    {error && <span className="session-toolbar-error" role="alert">{error}</span>}
  </>;
}

export function VoiceIndicator({ id }: { id: VoiceIndicatorId }): React.JSX.Element | null {
  const voice = useContext(VoiceWindow);
  const ui = useUiConfig();
  if (!voice) return null;
  const mode = voiceIndicatorMode(voice.state);
  if (mode === "off") return null;
  const call = voice.state.conversation;
  if (id === "status-line" && call?.target) {
    const { sessionId, name } = call.target;
    const status = mode === "unavailable" || voice.state.pushToTalkBlocked ? "Not listening" : mode === "push-to-talk" ? "Listening"
      : voice.state.speech.job?.state === "speaking" ? "Speaking" : call.mode === "always-on" ? "Listening" : "Hold to talk";
    return <div className="vi-status-line vi-conversation">
      <span role="status">Conversation with <strong>{name}</strong> · {status}</span>
      <EndConversation key={call.generation} sessionId={sessionId} name={name} generation={call.generation} />
      {call.mode === "always-on" && <span className="vi-pause-disclosure">{PAUSE_CHECK_DISCLOSURE}</span>}
    </div>;
  }
  if (!ui.voice.indicators.includes(id)) return null;
  const { state, openSetup, setMuted } = voice;
  const chord = ui.keybindingHints && mode !== "unavailable" ? confirmedVoiceHotkey(state) : null;
  const hold = !!state.pushToTalkSession && mode !== "unavailable";
  const activate = () => {
    if (mode === "unavailable") openSetup();
    else void setMuted(mode !== "muted");
  };
  return <VoiceIndicatorButton id={id} mode={mode} chord={chord ?? undefined}
    showHoldHint={hold} blocked={state.pushToTalkBlocked}
    onClick={hold ? undefined : activate}
    pending={voice.mutePending && mode !== "unavailable"} />;
}

const previewModes = ["listening", "muted", "auto-muted", "push-to-talk"] as const;

export function VoiceIndicatorSettings(): React.JSX.Element {
  const { voice } = useUiConfig();
  const { saving, indicatorError } = useVoiceSettingsActions();
  return <fieldset className="settings-group vi-settings" data-anchor="voice/indicators">
    <legend className="settings-group-label">In the window</legend>
    {VOICE_INDICATOR_IDS.map(id => <div className="vi-choice" key={id}>
      <Tooltip label={`Show the ${styles[id].toLowerCase()} in the window`}><label className="kb-row-label">
        <input type="checkbox" disabled={saving !== null} checked={saving?.id === id ? saving.enabled : voice.indicators.includes(id)}
          onChange={e => void saveIndicatorSelection(id, e.target.checked)} /> {styles[id]}
      </label></Tooltip>
      <div className="vi-samples">{previewModes.map(mode => <div className="vi-sample" key={mode}>
        <VoiceIndicatorButton id={id} mode={mode} />
        {(id === "floating" || id === "composer") && <span className="kb-row-desc">{modes[mode][0]}</span>}
      </div>)}</div>
    </div>)}
    {indicatorError && <p className="settings-error" role="alert">{indicatorError}</p>}
  </fieldset>;
}
