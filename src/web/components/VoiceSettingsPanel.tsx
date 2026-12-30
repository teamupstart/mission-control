import { ConsoleSwitch } from "./settings-console.tsx";
import { useCallback, useEffect, useRef, useState } from "react";
import { useChordCapture } from "../lib/useChordCapture.ts";
import { formatChord } from "../lib/keybindings.ts";
import { VoiceCardPlacement } from "./VoiceCardPlacement.tsx";
import { VoiceIndicatorSettings } from "./VoiceIndicators.tsx";
import { RecentlyHeard } from "./RecentlyHeard.tsx";
import { HeldReplies } from "./HeldReplies.tsx";
import { showHeldReplies } from "../lib/held-replies.ts";
import { clearHeardLog, useVoiceSettingsActions } from "../lib/voice-settings-actions.ts";
import { HEARD_LOG_RETENTION_DAYS } from "@shared/voice-heard-log.ts";
import {
  VOICE_CANCEL_WINDOW_CHOICES,
  VOICE_CANCEL_WINDOW_SECONDS,
  VOICE_CAPTURE_SECONDS,
  VOICE_END_OF_SPEECH_MS,
  TRANSCRIPT_WORD_LIMIT,
  VOICE_CONFIG_DEFAULTS,
  VOICE_FLAG,
  VOICE_CONVERSATION_FLAG,
  VOICE_CALL_POLL_RETRY,
  VOICE_INPUT_DEVICE_BUILT_IN,
  VOICE_INPUT_DEVICE_SYSTEM_DEFAULT,
  VOICE_MODE_LABEL,
  VOICE_RECORDING_ID_HEADER,
  VOICE_REASON_TEXT,
  voiceCapable,
  type VoiceConfig,
  type VoiceMode,
  type VoiceState,
  type VoiceInputDevice,
} from "@shared/voice.ts";
import type { ResidentProfile } from "@shared/residents.ts";
import type { Session, Task } from "@shared/types.ts";
import type { ReplyMute } from "@shared/voice-replies.ts";
import type { SettingsNavigate } from "../lib/settings-registry.ts";
import { useVoiceDecisionKey, useVoiceDevices, type VoiceConfigState } from "../useVoiceConfig.ts";
import type { FeatureFlagsSettings } from "../useFeatureFlagsSettings.ts";
import { NamesAndRouting } from "./NamesAndRouting.tsx";
import { SpokenReplies } from "./SpokenReplies.tsx";
import { SeparatorWordRow } from "./VoiceSeparatorRow.tsx";
import { VoiceWakeWordRow } from "./VoiceWakeWordRow.tsx";
import {
  namesAndRoutingSectionForAnchor,
  spokenRepliesSectionForAnchor,
  VOICE_SETTINGS_TABS,
  voiceTabForAnchor,
  type NamesAndRoutingSectionId,
  type SpokenRepliesSectionId,
  type VoiceSettingsTabId,
} from "../lib/voice-settings-tabs.ts";
import { Tooltip } from "./Tooltip.tsx";
import type { CustomWordDraft } from "./VoiceCustomWords.tsx";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { VOICE_KEY_PROVIDER_LABEL } from "@shared/voice-decide.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "@shared/voice-custom-words.ts";
import { VOICE_WAKE_WORD_FLAG } from "@shared/voice-wake-word.ts";

export {
  VOICE_KEY_SOURCE_TEXT,
  VOICE_ROUTING_WITHOUT_PROVIDER,
  fasterRoutingLine,
} from "./NamesAndRouting.tsx";

/**
 * The heard log's switch and Clear log, above Recently heard. On by default: the operator asked
 * for a record of dropped speech to improve routing. Clear log deletes the stored text only.
 */
function HeardLogSetting({ state }: { state: VoiceConfigState }): React.JSX.Element {
  const { config, update } = state;
  const { clearingLog, logError } = useVoiceSettingsActions();
  return <div className="settings-group" role="group" aria-labelledby="voice-heard-log-heading">
    <p className="settings-group-label" id="voice-heard-log-heading">Heard log</p>
    <div className="kb-row" data-anchor="voice/heard-log">
      <div className="kb-row-text">
        <span className="kb-row-label">Keep a log of what voice heard</span>
        <span className="kb-row-desc">
          Keeps the text of what voice heard on this Mac for {HEARD_LOG_RETENTION_DAYS} days, never audio, to improve routing.
        </span>
      </div>
      <div className="kb-row-controls">
        <Tooltip label="Clear log deletes every saved entry now">
          <button type="button" className="btn rh-btn-sm" disabled={clearingLog} onClick={() => void clearHeardLog()}>
            {clearingLog ? "Clearing…" : "Clear log"}
          </button>
        </Tooltip>
        <Tooltip label={`Keep the text of what voice heard on this Mac for ${HEARD_LOG_RETENTION_DAYS} days`}>
          <label className="skill-switch">
            <input type="checkbox" checked={config?.heardLog ?? true} disabled={!config}
              onChange={(e) => void update({ heardLog: e.target.checked })} aria-label="Keep a log of what voice heard" />
          </label>
        </Tooltip>
      </div>
    </div>
    {logError && <p role="alert" className="settings-error">{logError}</p>}
  </div>;
}

/** The lengths the cancel window offers. A stored length outside the list is offered as well. */
const CANCEL_WINDOW_CHOICES = VOICE_CANCEL_WINDOW_CHOICES;

const FIXED_INPUTS: readonly { id: string; label: string }[] = [
  { id: VOICE_INPUT_DEVICE_BUILT_IN, label: "Built-in microphone" },
  { id: VOICE_INPUT_DEVICE_SYSTEM_DEFAULT, label: "macOS default input" },
];

/**
 * What the input device menu offers: the built-in microphone, the system default, then each
 * device the live listener listed. A saved device that is not listed now (unplugged, or no
 * listener) stays offered under its id, so the menu never shows a choice that was not made.
 */
export function voiceInputChoices(
  devices: readonly VoiceInputDevice[],
  selected: string,
): { id: string; label: string }[] {
  const fixed = new Set(FIXED_INPUTS.map((input) => input.id));
  const listed = devices
    .filter((device) => !fixed.has(device.id))
    .map((device) => ({ id: device.id, label: device.builtIn ? `${device.name} (built in)` : device.name }));
  const choices = [...FIXED_INPUTS, ...listed];
  if (!choices.some((choice) => choice.id === selected)) choices.push({ id: selected, label: "Saved device (not connected)" });
  return choices;
}

/** The tone of the mode line's dot: listening, quiet on purpose, or not able to listen. */
function modeTone(mode: VoiceMode | null): "live" | "quiet" | "warn" | "off" {
  switch (mode) {
    case "listening":
    case "push-to-talk":
      return "live";
    case "muted":
    case "waiting-for-key":
    case "auto-muted":
      return "quiet";
    case "unavailable":
      return "warn";
    case "off":
    case null:
      return "off";
  }
}

/** Join reasons as one sentence: "a, b and c". */
function sentence(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * The line at the top of Settings > Voice: the mode, and when voice cannot listen, every reason
 * it cannot, with a link to the Setup family that fixes them.
 */
function ModeLine({ voice, onOpenSetup, onOpenHeld }: {
  voice: VoiceState | null; onOpenSetup(): void; onOpenHeld?: () => void;
}): React.JSX.Element {
  const mode = voice?.mode ?? null;
  const hold = voice?.callHold;
  const tone = modeTone(mode);
  const reasons = mode === "unavailable" ? voice?.reasons ?? [] : [];
  return (
    <div className="voice-mode-line" data-anchor="voice/mode" role="status" aria-label="Voice mode">
      <span className={`voice-mode-dot voice-mode-dot-${tone}`} aria-hidden />
      <strong className="voice-mode-label">{mode ? VOICE_MODE_LABEL[mode] : "Checking…"}</strong>
      <span className="voice-mode-why">
        {reasons.length > 0
          ? `${sentence(reasons.map(reason => reason === "listener" && voice?.capabilities.listener?.reason
            ? voice.capabilities.listener.reason.replace(/\.$/, "") : VOICE_REASON_TEXT[reason]))}.`
          : mode === "muted"
            ? "Nothing is heard until you unmute."
            : mode === "auto-muted"
              ? "Another app is using the microphone."
              : null}
      </span>
      {onOpenHeld && showHeldReplies(hold) && (
        <Tooltip label="View held replies in Recently heard">
          <button type="button" className="settings-link" onClick={onOpenHeld}>
            Held replies{hold.unread > 0 ? ` · ${hold.unread} ${hold.active ? "held" : "to play"}` : hold.active ? " · Call detected" : ""}
          </button>
        </Tooltip>
      )}
      {reasons.length > 0 && (
        <Tooltip label="Open the Voice family in Settings > Setup, where each missing piece has its fix">
          <button type="button" className="settings-link" onClick={onOpenSetup}>Open Setup</button>
        </Tooltip>
      )}
    </div>
  );
}

/**
 * Settings > Voice's Listening mode control. Voice practice draws this same row on its first step,
 * so switching to Push-to-talk there is the setting itself, not a copy of it.
 */
export function ListeningModeRow({ mode, update }: {
  mode?: VoiceConfig["listeningMode"];
  update?: VoiceConfigState["update"];
}) {
  const dedicated = mode === "push-to-talk";
  return (
    <div className="kb-row" data-anchor="voice/listening-mode">
      <div className="kb-row-text">
        <label className="kb-row-label" htmlFor="voice-listening-mode">Listening mode</label>
        <span className="kb-row-desc">{dedicated
          ? "Hold the hotkey to open the microphone. Release it to finish speaking."
          : "Listen for spoken names while Voice is unmuted."}</span>
      </div>
      <div className="kb-row-controls">
        <Tooltip label="Choose when Voice opens the microphone">
          <select className="settings-select" id="voice-listening-mode" disabled={!mode || !update}
            value={mode ?? VOICE_CONFIG_DEFAULTS.listeningMode}
            onChange={event => void update?.({ listeningMode: event.target.value === "push-to-talk" ? "push-to-talk" : "always-on" })}>
            <option value="always-on">Always-on</option>
            <option value="push-to-talk">Push-to-talk</option>
          </select>
        </Tooltip>
      </div>
    </div>
  );
}

/**
 * Settings > Voice's hotkey row: the Push-to-talk hotkey in that mode, the Mute hotkey otherwise.
 * Voice practice's first step draws it too, to bind the key before practising.
 */
export function MuteHotkey({ state, voice }: { state: VoiceConfigState; voice: VoiceState | null }) {
  const dedicated = state.config?.listeningMode === "push-to-talk";
  const hotkeyLabel = dedicated ? "Push-to-talk hotkey" : "Mute hotkey";
  const [recordingLabel, setRecordingLabel] = useState<string | null>(null);
  const [captureError, setCaptureError] = useState("");
  const [leaseId, setLeaseId] = useState<string | null>(null);
  const available = !!voice?.capabilities.hotkey?.available && !!state.config;
  const pending = voice?.pendingHotkey;
  const expired = voice?.expiredHotkey;
  const error = pending || (expired && voice?.hotkeyError?.trialId) ? null : voice?.hotkeyError;
  const chord = error ? error.chordInForce : voice ? voice.configuredHotkey : state.config?.hotkey;
  const label = chord ? formatChord(chord) : "Unset";
  const requested = recordingLabel !== null;
  const recording = requested && leaseId && voice?.recordingHotkeyId === leaseId && voice.recordingHotkeyReady;
  useEffect(() => {
    if (!requested) return;
    if (!available) { setRecordingLabel(null); return; }
    const controller = new AbortController();
    const cancel = () => setRecordingLabel(null);
    window.addEventListener("blur", cancel);
    void (async () => {
      try {
        const response = await fetch("/api/voice/hotkey-recording", {
          method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        });
        if (!response.ok) throw Error(response.status === 409
          ? "Another window is recording a shortcut." : "Could not start shortcut recording.");
        const id = response.headers.get(VOICE_RECORDING_ID_HEADER);
        if (!id) throw Error("The desktop could not confirm the recording request.");
        if (!controller.signal.aborted) setLeaseId(id);
        await response.text();
      } catch (error) {
        if (!controller.signal.aborted) setCaptureError(error instanceof Error ? error.message : "Could not record shortcut.");
      } finally {
        if (!controller.signal.aborted) cancel();
      }
    })();
    return () => {
      controller.abort();
      setLeaseId(null);
      window.removeEventListener("blur", cancel);
    };
  }, [requested, available]);
  useChordCapture(requested && available, () => setRecordingLabel(null), captured => {
    if (!recording) return;
    setRecordingLabel(null);
    // The config trims strings. Spell a physical space explicitly on this wire.
    void state.update({ hotkey: captured.replace(/[ \u00a0]$/, "Space") });
  }, true);
  return (
    <div className={`kb-row${error || expired ? " has-conflict" : ""}`} data-anchor="voice/hotkey">
      <div className="kb-row-text">
        <span className="kb-row-label">{hotkeyLabel}</span>
        {recording && available ? <span className="kb-row-desc">Press the chord you want. Esc keeps {recordingLabel}.</span>
          : captureError ? <span className="kb-row-conflict" role="alert">{captureError}</span>
          : pending ? <span className="kb-row-desc" role="status">Waiting for the desktop to confirm {formatChord(pending)}.</span>
          : <>
            {dedicated && !expired && !error &&
              <span className="kb-row-desc">Hold to talk. Mute controls apply to Always-on.</span>}
            {expired && <span className="kb-row-conflict" role="alert">
              The desktop did not confirm {formatChord(expired)}.{" "}
              {voice.configuredHotkey ? `${formatChord(voice.configuredHotkey)} is still saved.` : "No shortcut is saved."}
            </span>}
            {error && <span className="kb-row-conflict" role="alert">
              {error.reason}{" "}
              {chord ? `${label} is still your hotkey.` : "No hotkey is in force."}
            </span>}
          </>}
      </div>
      <div className="kb-row-controls">
        {available ? (
          <Tooltip label={recording ? "Press a shortcut, or Escape to cancel" :
            dedicated ? "Record a system-wide push-to-talk shortcut" : "Record a system-wide mute shortcut"}>
            <button type="button" aria-label={hotkeyLabel} aria-pressed={!!recording} aria-busy={!!pending || (requested && !recording)}
              className={`kb-capture${recording ? " is-recording" : ""}`}
              onBlur={() => setRecordingLabel(null)} onClick={() => { setCaptureError(""); setRecordingLabel(requested ? null : label); }}>
              {recording ? <span className="kb-recording">Press a key…</span> : <kbd>{label}</kbd>}
            </button>
          </Tooltip>
        ) : <span className="kb-row-desc">{voice?.capabilities.hotkey?.reason ?? "Needs the desktop app"}</span>}
      </div>
    </div>
  );
}


/**
 * Settings > Voice, behind the `voice` flag. The mode line stays above five tabs, one per job:
 * Listening, Names & routing, Spoken replies, On screen and Recently heard. A deep link shows
 * the tab that holds its control in the same render it arrives, so the settings page's flash
 * finds the control on the first try (the Storage panel's pattern).
 */
export function VoiceSettingsPanel({
  state,
  featureFlagsSettings,
  voice,
  replyMutes,
  sessions = [],
  residentProfiles = [],
  tasks = [],
  onNavigate,
  jumpAnchor = null,
  jumpRequestId = null,
}: {
  state: VoiceConfigState;
  featureFlagsSettings?: FeatureFlagsSettings;
  voice: VoiceState | null;
  /** Speakers whose voice Replies are muted; absent while `voice-inbox-replies` is off. */
  replyMutes?: readonly ReplyMute[];
  sessions?: readonly Session[];
  residentProfiles?: readonly ResidentProfile[];
  /** The task catalog, for agents that kept a voice practice name from before it was reserved. */
  tasks?: readonly Task[];
  onNavigate: SettingsNavigate;
  jumpAnchor?: string | null;
  jumpRequestId?: number | null;
}): React.JSX.Element {
  const { config, update, error } = state;
  const dedicated = config?.listeningMode === "push-to-talk";
  const detection = voice?.capabilities["call-detection"];
  const pollFailed = detection?.reason?.startsWith(VOICE_CALL_POLL_RETRY) ||
    detection?.reason?.startsWith("CoreAudio input query failed"); // Older desktop shells.
  const detectionUnavailable = detection?.available === false && !pollFailed;
  const autoMute = config?.autoMuteDuringCalls ?? true;
  const seconds = config?.cancelWindow.seconds ?? 4;
  const lengths = CANCEL_WINDOW_CHOICES.includes(seconds as (typeof CANCEL_WINDOW_CHOICES)[number])
    ? CANCEL_WINDOW_CHOICES
    : [...CANCEL_WINDOW_CHOICES, seconds].sort((a, b) => a - b);
  const devices = useVoiceDevices(true);
  const inputDevice = config?.inputDevice ?? VOICE_INPUT_DEVICE_BUILT_IN;
  const inputs = voiceInputChoices(devices.devices, inputDevice);
  const pendingFlag = featureFlagsSettings?.pending;
  const optedIn = featureFlagsSettings?.config.overrides[VOICE_FLAG] === true &&
    !(pendingFlag?.kind === "flag" && pendingFlag.id === VOICE_FLAG);
  const keys = useVoiceDecisionKey(optedIn, state);
  const conversation = useFeatureFlag(VOICE_CONVERSATION_FLAG);
  const selected = config?.decisionProvider;
  const provider = selected === "off" ? "Decision model is off. Recipient choices stay local." : selected ?
    "Voice limits API requests to " + VOICE_KEY_PROVIDER_LABEL[selected] + "." :
    "Automatic starts with the first available key" +
      (keys.report?.provider ? " (" + VOICE_KEY_PROVIDER_LABEL[keys.report.provider] + ")" : "") +
      ". If that API fails, Voice may send the same words to the other configured API. OpenAI Decisions and Jev can both charge.";

  // The open sections for Names & routing and Spoken replies live here beside the open tab, because
  // only the open tab's panel is mounted: kept inside each child they would reset on every visit,
  // and a jump this panel already consumed would look new to the remounted strip and reopen its old section.
  const [selection, setSelection] = useState<{
    tab: VoiceSettingsTabId;
    routingSection: NamesAndRoutingSectionId;
    section: SpokenRepliesSectionId;
    seen: number | null;
  }>({ tab: "listening", routingSection: "routing", section: "playback", seen: null });
  const jumpTab = jumpAnchor ? voiceTabForAnchor(jumpAnchor) : null;
  const jumpRoutingSection = jumpAnchor ? namesAndRoutingSectionForAnchor(jumpAnchor) : null;
  const jumpSection = jumpAnchor ? spokenRepliesSectionForAnchor(jumpAnchor) : null;
  const unseen = jumpRequestId !== null && jumpRequestId !== selection.seen;
  const tab = unseen && jumpTab ? jumpTab : selection.tab;
  const routingSection = unseen && jumpRoutingSection ? jumpRoutingSection : selection.routingSection;
  const repliesSection = unseen && jumpSection ? jumpSection : selection.section;
  useEffect(() => {
    if (jumpRequestId === null || jumpRequestId === selection.seen) return;
    setSelection((current) => ({
      tab: jumpTab ?? current.tab,
      routingSection: jumpRoutingSection ?? current.routingSection,
      section: jumpSection ?? current.section,
      seen: jumpRequestId,
    }));
  }, [jumpRequestId, jumpTab, jumpRoutingSection, jumpSection, selection.seen]);
  const customWords = useFeatureFlag(VOICE_CUSTOM_WORDS_FLAG);
  const wakeWord = useFeatureFlag(VOICE_WAKE_WORD_FLAG);
  // Fix a word in Recently heard opens a new custom word, prefilled, on Names & routing > Custom words.
  // The group clears the draft once it has opened it, so returning to the tab does not open it
  // again; the request count lives here because the group remounts with its tab.
  const [wordDraft, setWordDraft] = useState<CustomWordDraft | null>(null);
  const wordRequests = useRef(0);
  const fixWord = (heardAs: string): void => {
    wordRequests.current += 1;
    setWordDraft({ heardAs, request: wordRequests.current });
    setSelection((current) => ({ ...current, tab: "routing", routingSection: "custom-words" }));
  };
  const draftOpened = useCallback((request: number): void => {
    setWordDraft((current) => (current?.request === request ? null : current));
  }, []);
  const tabRefs = useRef(new Map<VoiceSettingsTabId, HTMLButtonElement>());
  const choose = (next: VoiceSettingsTabId, focus = false): void => {
    setSelection((current) => ({ ...current, tab: next }));
    if (focus) tabRefs.current.get(next)?.focus();
  };
  const onTabKey = (event: React.KeyboardEvent): void => {
    const index = VOICE_SETTINGS_TABS.findIndex((entry) => entry.id === tab);
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    choose(VOICE_SETTINGS_TABS[(index + step + VOICE_SETTINGS_TABS.length) % VOICE_SETTINGS_TABS.length]!.id, true);
  };

  const listening = <>
    <div className="settings-group" role="group" aria-labelledby="voice-microphone-heading">
      <p className="settings-group-label" id="voice-microphone-heading">Microphone</p>
      <ListeningModeRow mode={config?.listeningMode} update={update} />
      {conversation && <div className="kb-row" data-anchor="voice/conversation-routing">
        <div className="kb-row-text">
          <span className="kb-row-label">Conversation routing</span>
          <span className="kb-row-desc" id="conversation-routing-cost">
            Take one question at a time from other sessions. With model routing allowed and a provider enabled,
            Voice may share your words and anonymous alert order to check who you meant.
            {" "}{provider}
            {" "}If no API is available or requests fail, Voice can fall back to eligible signed-in Codex unless Decision model is off.
            This can add a delay, API charges or subscription usage. Turn this off to keep calls with one session.
          </span>
        </div>
        <div className="kb-row-controls">
          <Tooltip label="Take one announced question at a time from another session">
            <label className="skill-switch">
              <input type="checkbox" checked={config?.conversationRouting ?? false} disabled={!config}
                aria-label="Conversation routing" aria-describedby="conversation-routing-cost"
                onChange={event => void update({ conversationRouting: event.target.checked })} />
            </label>
          </Tooltip>
        </div>
      </div>}
      <div className="kb-row" data-anchor="voice/input-device">
        <div className="kb-row-text">
          <span className="kb-row-label">Input device</span>
          <span className="kb-row-desc">
            Voice listens on the built-in microphone unless you choose another input.
            {!devices.listener && (
              <span className="voice-input-device-hint"> Other inputs are listed while the listener is running.</span>
            )}
          </span>
        </div>
        <div className="kb-row-controls">
          <Tooltip label="The microphone voice listens on">
            <select
              className="settings-select"
              value={inputDevice}
              disabled={!config}
              aria-label="Input device"
              onChange={(e) => void update({ inputDevice: e.target.value })}
            >
              {inputs.map((input) => <option key={input.id} value={input.id}>{input.label}</option>)}
            </select>
          </Tooltip>
        </div>
      </div>
      <MuteHotkey state={state} voice={voice} />
      <div className="kb-row" data-anchor="voice/auto-mute">
        <div className="kb-row-text">
          <span className="kb-row-label">Auto-mute on calls</span>
          <span className="kb-row-desc">
            Applies to Always-on listening. Push-to-talk still works during calls.
            {detection?.reason ? ` ${detection.reason}` : detectionUnavailable && " Call detection is unavailable."}
          </span>
        </div>
        <div className="kb-row-controls">
          <ConsoleSwitch label="Auto-mute on calls" tone="ok" checked={autoMute}
            disabled={!config || (detectionUnavailable && !autoMute)}
            onChange={autoMuteDuringCalls => void update({ autoMuteDuringCalls })}
            tooltip="Pause Always-on listening while another app is using the microphone" />
        </div>
      </div>
    </div>

    {wakeWord && <VoiceWakeWordRow state={state} dedicated={dedicated} roster={voice?.roster}
      onCustomWords={customWords ? () => setSelection((current) => ({ ...current, tab: "routing", routingSection: "custom-words" })) : undefined} />}

    <div className="settings-group" role="group" aria-labelledby="voice-ending-heading">
      <p className="settings-group-label" id="voice-ending-heading">Ending a message</p>
      <div className="kb-row" data-anchor="voice/end-of-speech">
        <div className="kb-row-text">
          <label className="kb-row-label" htmlFor="voice-end-of-speech">End-of-speech delay</label>
          <span className="kb-row-desc">{dedicated ? "Applies to Always-on listening. Push-to-talk ends on key release." : "How long to wait for more speech before submitting an automatic capture."}</span>
        </div>
        <div className="kb-row-controls">
          <Tooltip label="Speech that resumes within this delay stays in the same utterance.">
            <select className="settings-select" id="voice-end-of-speech" disabled={!config || dedicated}
              value={config?.endOfSpeechMs ?? VOICE_CONFIG_DEFAULTS.endOfSpeechMs}
              onChange={event => {
                const duration = VOICE_END_OF_SPEECH_MS.find(ms => ms === Number(event.target.value));
                if (duration !== undefined) void update({ endOfSpeechMs: duration });
              }}>
              {VOICE_END_OF_SPEECH_MS.map(ms => <option key={ms} value={ms}>{ms / 1000} s</option>)}
            </select>
          </Tooltip>
        </div>
      </div>
      <SeparatorWordRow state={state} dedicated={dedicated} roster={voice?.roster} />
      <div className="kb-row" data-anchor="voice/capture-duration">
        <div className="kb-row-text">
          <label className="kb-row-label" htmlFor="voice-capture-duration">Maximum message duration</label>
          <span className="kb-row-desc">Applies to Always-on and Push-to-talk with an updated macOS FluidAudio listener. Changing this limit restarts capture.</span>
        </div>
        <div className="kb-row-controls">
          <Tooltip label="If your speech exceeds this limit, the listener discards the whole message.">
            <select className="settings-select" id="voice-capture-duration" disabled={!config}
              value={config?.captureSeconds ?? VOICE_CONFIG_DEFAULTS.captureSeconds}
              onChange={event => {
                const seconds = VOICE_CAPTURE_SECONDS.find(value => value === Number(event.target.value));
                if (seconds !== undefined) void update({ captureSeconds: seconds });
              }}>
              {VOICE_CAPTURE_SECONDS.map(seconds => <option key={seconds} value={seconds}>{seconds / 60} min</option>)}
            </select>
          </Tooltip>
        </div>
      </div>
      <div className="kb-row" data-anchor="voice/cancel-window">
        <div className="kb-row-text">
          <span className="kb-row-label">Cancel window</span>
          <span className="kb-row-desc">How long to wait for “cancel” before sending a spoken message.</span>
        </div>
        <div className="kb-row-controls">
          <Tooltip label="How long to wait for “cancel” before sending a spoken message">
            <select
              className="settings-select"
              value={config?.cancelWindow.enabled === false ? "off" : seconds}
              disabled={!config}
              aria-label="Cancel window"
              onChange={({ target: { value } }) => {
                const cancelWindow = value === "off" ? { enabled: false }
                  : { enabled: true, seconds: Number(value) };
                void update({ cancelWindow });
              }}
            >
              {lengths
                .filter((length) => length >= VOICE_CANCEL_WINDOW_SECONDS.min && length <= VOICE_CANCEL_WINDOW_SECONDS.max)
                .map((length) => <option key={length} value={length}>{length} s</option>)}
              <option value="off">Off</option>
            </select>
          </Tooltip>
        </div>
      </div>
    </div>
  </>;

  const routing = (
    <NamesAndRouting
      state={state}
      keys={keys}
      featureFlagsSettings={featureFlagsSettings}
      voice={voice}
      sessions={sessions}
      residentProfiles={residentProfiles}
      tasks={tasks}
      wordDraft={wordDraft}
      onDraftOpened={draftOpened}
      section={routingSection}
      onSectionChange={(next) => setSelection((current) => ({ ...current, routingSection: next }))}
    />
  );

  const replies = <SpokenReplies state={state} voice={voice} replyMutes={replyMutes} section={repliesSection}
    onSectionChange={(section) => setSelection((current) => ({ ...current, section }))} />;

  const screen = <>
    <div className="settings-group" role="group" aria-labelledby="voice-transcript-heading" data-anchor="voice/transcript">
      <p className="settings-group-label" id="voice-transcript-heading">Live transcript</p>
      <label className="kb-row" htmlFor="voice-show-transcript">
        <span className="kb-row-text kb-row-label">Show live transcript</span>
        <span className="kb-row-controls skill-switch">
          <Tooltip label="Show recognized words while the microphone is listening">
            <input type="checkbox" id="voice-show-transcript" disabled={!config} checked={config?.showTranscript ?? true}
              onChange={e => void update({ showTranscript: e.target.checked })} />
          </Tooltip>
        </span>
      </label>
      <label className="kb-row" htmlFor="voice-transcript-style">
        <span className="kb-row-text kb-row-label">Transcript style</span>
        <span className="kb-row-controls">
          <Tooltip label="Choose a wrapping corner card or a bottom-center capsule">
            <select className="settings-select" id="voice-transcript-style" disabled={!config} value={config?.transcriptStyle ?? VOICE_CONFIG_DEFAULTS.transcriptStyle}
              onChange={e => void update({ transcriptStyle: e.target.value === "capsule" ? "capsule" : "card" })}>
              <option value="card">Corner card</option><option value="capsule">Floating capsule</option>
            </select>
          </Tooltip>
        </span>
      </label>
      <label className="kb-row" htmlFor="voice-transcript-words">
        <span className="kb-row-text kb-row-label">Maximum transcript words</span>
        <span className="kb-row-controls sc-number">
          <Tooltip label={`Show the latest 1 to ${TRANSCRIPT_WORD_LIMIT} words`}>
            <input type="number" id="voice-transcript-words" disabled={!config} min={1} max={TRANSCRIPT_WORD_LIMIT} step={1} required key={config?.transcriptWords}
              defaultValue={config?.transcriptWords ?? VOICE_CONFIG_DEFAULTS.transcriptWords} onBlur={e => {
                if (e.target.validity.valid) void update({ transcriptWords: e.target.valueAsNumber });
                else e.target.value = String(config?.transcriptWords ?? VOICE_CONFIG_DEFAULTS.transcriptWords);
              }} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
          </Tooltip>
        </span>
      </label>
      {(config?.transcriptStyle ?? VOICE_CONFIG_DEFAULTS.transcriptStyle) !== "capsule" && <label className="kb-row" htmlFor="voice-transcript-corner">
        <span className="kb-row-text kb-row-label">Corner card placement</span>
        <span className="kb-row-controls">
          <Tooltip label="Choose which bottom corner shows the transcript">
            <select className="settings-select" id="voice-transcript-corner" disabled={!config} value={config?.transcriptCorner ?? "bottom-right"}
              onChange={e => void update({ transcriptCorner: e.target.value === "bottom-left" ? "bottom-left" : "bottom-right" })}>
              <option value="bottom-right">Bottom right</option><option value="bottom-left">Bottom left</option>
            </select>
          </Tooltip>
        </span>
      </label>}
    </div>
    <VoiceCardPlacement
      voiceConfig={config}
      desktopFloating={typeof window !== "undefined" && !!window.missionDesktop?.isDesktop && voiceCapable(voice, "floating-windows")}
    />
    <VoiceIndicatorSettings />
  </>;

  // Search centers the matched element. Centering the entire history can hide the queue
  // above the viewport when there are many recently heard utterances.
  const showQueue = showHeldReplies(voice?.callHold);
  const panels: Record<VoiceSettingsTabId, React.ReactNode> = {
    listening,
    routing,
    replies,
    screen,
    heard: <>
      {showQueue && <div data-anchor="voice/heard">
        <HeldReplies summary={voice?.callHold} roster={voice?.roster ?? []} mode={voice?.mode} />
      </div>}
      <HeardLogSetting state={state} />
      <div data-anchor={showQueue ? undefined : "voice/heard"}>
        <RecentlyHeard roster={voice?.roster ?? []} onFixWord={customWords ? fixWord : undefined} />
      </div>
    </>,
  };

  return (
    <section className="settings-section voice-settings">
      <ModeLine voice={voice} onOpenSetup={() => onNavigate("setup", "setup/family-voice")}
        onOpenHeld={tab === "heard" ? undefined : () => choose("heard", true)} />
      {error && <p className="settings-error">{error}</p>}
      <div className="settings-tabs voice-tabs" role="tablist" aria-label="Voice settings">
        {VOICE_SETTINGS_TABS.map((entry) => (
          <Tooltip key={entry.id} label={entry.hint}>
            <button
              ref={(element) => {
                if (element) tabRefs.current.set(entry.id, element);
                else tabRefs.current.delete(entry.id);
              }}
              id={`voice-tab-${entry.id}`}
              type="button"
              role="tab"
              aria-selected={tab === entry.id}
              aria-controls={`voice-tabpanel-${entry.id}`}
              tabIndex={tab === entry.id ? 0 : -1}
              className={`settings-tab${tab === entry.id ? " is-active" : ""}`}
              onClick={() => choose(entry.id)}
              onKeyDown={onTabKey}
            >
              {entry.label}
            </button>
          </Tooltip>
        ))}
      </div>
      <div className="voice-tabpanel" role="tabpanel" id={`voice-tabpanel-${tab}`} aria-labelledby={`voice-tab-${tab}`}>
        {panels[tab]}
      </div>
    </section>
  );
}
