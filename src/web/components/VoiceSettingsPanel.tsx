import { ConsoleSwitch } from "./settings-console.tsx";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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
  VOICE_CALL_POLL_RETRY,
  VOICE_INPUT_DEVICE_BUILT_IN,
  VOICE_INPUT_DEVICE_SYSTEM_DEFAULT,
  VOICE_MODE_LABEL,
  VOICE_RECORDING_ID_HEADER,
  VOICE_REASON_TEXT,
  type VoiceDecisionProvider,
  type VoiceMode,
  type VoiceState,
  type VoiceInputDevice,
  type VoiceWhenUnsure,
} from "@shared/voice.ts";
import {
  VOICE_KEY_ENV,
  VOICE_KEY_PROVIDER_LABEL,
  VOICE_KEY_PROVIDERS,
  voiceRoutingWithoutProvider,
  type VoiceKeyProvider,
  type VoiceKeySource,
} from "@shared/voice-decide.ts";
import {
  spokenNameWarningLabel,
  spokenNameLabel,
  spokenNameWarningText,
  validateSpokenName,
  type SpokenName,
} from "@shared/voice-names.ts";
import type { ResidentProfile } from "@shared/residents.ts";
import type { Session, Task } from "@shared/types.ts";
import type { ReplyMute } from "@shared/voice-replies.ts";
import type { SettingsNavigate } from "../lib/settings-registry.ts";
import {
  rosterAgentName,
  rosterShownInSettings,
  rosterWithout,
  sessionsWithoutSpokenName,
  SPOKEN_NAME_STATE_LABEL,
  VOICE_ROSTER_VISIBLE_ROWS,
} from "../lib/voice-roster.ts";
import { residentAccentStyle } from "../residents/marker.ts";
import { useVoiceDecisionKey, useVoiceDevices, type VoiceConfigState, type VoiceDecisionKeyState } from "../useVoiceConfig.ts";
import type { FeatureFlagsSettings } from "../useFeatureFlagsSettings.ts";
import { SpokenReplies } from "./SpokenReplies.tsx";
import { PracticeNameHolders } from "./PracticeNameHolders.tsx";
import { SeparatorWordRow } from "./VoiceSeparatorRow.tsx";
import { spokenRepliesSectionForAnchor, VOICE_SETTINGS_TABS, voiceTabForAnchor, type SpokenRepliesSectionId, type VoiceSettingsTabId } from "../lib/voice-settings-tabs.ts";
import { Tooltip } from "./Tooltip.tsx";
import { VoiceCustomWords, type CustomWordDraft } from "./VoiceCustomWords.tsx";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "@shared/voice-custom-words.ts";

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

const UNSURE_CHOICES: readonly { id: VoiceWhenUnsure; label: string; description: string }[] = [
  { id: "ask", label: "Ask", description: "Ask aloud which agent you meant, and answer by name." },
  { id: "show", label: "Show", description: "Show the agents it could have been, and say or click one." },
];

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

/** One roster row's Check cell: "Distinct", or each warning in a few words. */
function RosterCheck({ entry, roster }: { entry: SpokenName; roster: readonly SpokenName[] }): React.JSX.Element {
  const warnings = validateSpokenName(entry.name, rosterWithout(roster, entry.key));
  if (warnings.length === 0) return <span className="voice-roster-ok">Distinct</span>;
  return (
    <Tooltip label={warnings.map((warning) => spokenNameWarningText(warning, entry.name, entry.isReferenceName)).join(" ")}>
      <span className="voice-roster-warn">
        <span aria-hidden>⚠</span> {warnings.map(spokenNameWarningLabel).join(" · ")}
      </span>
    </Tooltip>
  );
}

/** "1 session has", "3 sessions have". */
function sessionsHave(count: number): string {
  return count === 1 ? "1 session has" : `${count} sessions have`;
}

/**
 * The roster table's scrollport height while it holds more than `VOICE_ROSTER_VISIBLE_ROWS`
 * rows: the bottom of the last row that fits, so exactly that many rows show under the header.
 * Rows wrap with the pane's width, so the height is measured again whenever the table resizes.
 * Null while every row fits, which leaves the table at its own height with no scroll bar.
 */
function useRosterCap(rows: number): { scrollRef: React.RefObject<HTMLDivElement | null>; maxHeight: number | null } {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [maxHeight, setMaxHeight] = useState<number | null>(null);
  const capped = rows > VOICE_ROSTER_VISIBLE_ROWS;
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!capped || !scroller) {
      setMaxHeight(null);
      return;
    }
    // A capped scroller always holds the table with more than VOICE_ROSTER_VISIBLE_ROWS body rows.
    const table = scroller.querySelector("table")!;
    const measure = (): void => {
      const last = table.tBodies[0]!.rows[VOICE_ROSTER_VISIBLE_ROWS - 1]!;
      const bottom = last.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top + scroller.scrollTop;
      setMaxHeight(Math.ceil(bottom));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(table);
    return () => observer.disconnect();
  }, [capped, rows]);
  return { scrollRef, maxHeight: capped ? maxHeight : null };
}

/**
 * Who can be addressed (the adopted roster-first design): every resident and every running
 * session with a call sign, what to say, whether it is running, and any name warning. A stopped
 * session stays on the roster voice routes by, but not in this table. Names are reviewed here and
 * set elsewhere, so the table is read-only and says where. Past `VOICE_ROSTER_VISIBLE_ROWS` rows
 * the table scrolls under a header that stays in view.
 */
function RosterSection({
  roster,
  sessions,
  residentProfiles,
  tasks,
}: {
  roster: readonly SpokenName[];
  sessions: readonly Session[];
  residentProfiles: readonly ResidentProfile[];
  tasks: readonly Task[];
}): React.JSX.Element {
  const unaddressed = sessionsWithoutSpokenName(sessions, roster);
  const shown = rosterShownInSettings(roster);
  const { scrollRef, maxHeight } = useRosterCap(shown.length);
  const capped = shown.length > VOICE_ROSTER_VISIBLE_ROWS;
  return (
    <div className="settings-group voice-roster" data-anchor="voice/roster">
      <p className="settings-group-label">Who you can address</p>
      {shown.length === 0 ? (
        <p className="settings-hint">No resident or running session answers to a name yet.</p>
      ) : (
        <div
          ref={scrollRef}
          className={`voice-roster-scroll${capped ? " is-capped" : ""}`}
          style={maxHeight === null ? undefined : { maxHeight }}
          role={capped ? "region" : undefined}
          aria-label={capped ? "Who you can address" : undefined}
          tabIndex={capped ? 0 : undefined}
        >
          <table className="voice-roster-table" aria-label="Agents that answer to a spoken name">
            <thead>
              <tr>
                <th scope="col">Agent</th>
                <th scope="col">Kind</th>
                <th scope="col">Say</th>
                <th scope="col">State</th>
                <th scope="col">Check</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((entry) => (
                <tr key={entry.key}>
                  <td>
                    <span
                      className={`voice-roster-agent${entry.colorId ? " agent-name-resident" : ""}`}
                      style={entry.colorId ? residentAccentStyle(entry.colorId) : undefined}
                    >
                      {rosterAgentName(entry, residentProfiles)}
                    </span>
                  </td>
                  <td className="voice-roster-kind">{entry.kind === "resident" ? "Resident" : "Session"}</td>
                  <td className="voice-roster-say">{spokenNameLabel(entry)}</td>
                  <td className={`voice-roster-state voice-roster-state-${entry.state}`}>{SPOKEN_NAME_STATE_LABEL[entry.state]}</td>
                  <td><RosterCheck entry={entry} roster={roster} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="settings-hint">
        {unaddressed === 0
          ? "Every running session can be addressed by name."
          : `${sessionsHave(unaddressed)} no call sign. Answer one through its open card by starting with “reply”.`}
        {" "}A resident's reference name is set on its profile, and a session's call sign in Dispatch under Advanced.
      </p>
      <PracticeNameHolders tasks={tasks} />
    </div>
  );
}

/** The provider menu's choices: Automatic is the stored null, Off stores `off`. */
const DECISION_PROVIDER_CHOICES: readonly { value: string; stored: VoiceDecisionProvider | null; label: string }[] = [
  { value: "auto", stored: null, label: "Automatic" },
  { value: "off", stored: "off", label: "Off" },
  { value: "openai", stored: "openai", label: VOICE_KEY_PROVIDER_LABEL.openai },
  { value: "jev", stored: "jev", label: VOICE_KEY_PROVIDER_LABEL.jev },
];

/** What a key row says about where its provider's key comes from. */
export const VOICE_KEY_SOURCE_TEXT: Record<Exclude<VoiceKeySource, null> | "none", string> = {
  environment: "From the environment",
  settings: "Saved on this Mac",
  none: "Not set",
};

/** The group's line when no decision model is in use. */
export const VOICE_ROUTING_WITHOUT_PROVIDER = `Not set: ${voiceRoutingWithoutProvider()}`;

/** The group's line: the provider in use and what it is sent, or that none is. */
export function fasterRoutingLine(provider: VoiceKeyProvider | null, savedKeysUnavailable = false): string {
  if (!provider) return savedKeysUnavailable ? `Saved key status unavailable: ${voiceRoutingWithoutProvider()}` : VOICE_ROUTING_WITHOUT_PROVIDER;
  const name = VOICE_KEY_PROVIDER_LABEL[provider];
  return `Using ${name}. Sends the sentence with candidate names or the card question, options and option details.`;
}

function DecisionKeyRow({ provider, keys }: {
  provider: VoiceKeyProvider;
  keys: VoiceDecisionKeyState;
}): React.JSX.Element {
  const [draft, setDraft] = useState("");
  const { busy } = keys;
  const canWrite = !busy && !!keys.report?.keyRevisions?.[provider];
  const label = VOICE_KEY_PROVIDER_LABEL[provider];
  const source = keys.report?.keys[provider].source;
  const savedKeysUnavailable = keys.report?.savedKeysUnavailable;
  const from = source == null && (keys.report === null || savedKeysUnavailable) ? "Status unavailable"
    : source === undefined ? "Reading…"
    : VOICE_KEY_SOURCE_TEXT[source ?? "none"];
  const save = async (): Promise<void> => {
    const key = draft.trim();
    if (!key) return;
    // Keep the draft for correction only when the daemon explicitly rejects the key.
    if (await keys.save(provider, key) !== "refused") setDraft("");
  };
  return (
    <div className="kb-row voice-key-row" data-anchor={`voice/key-${provider}`} role="group" aria-label={label}>
      <div className="kb-row-text">
        <span className="kb-row-label">{label} key</span>
        <span className="kb-row-desc">
          <span className="voice-key-source">{from}</span>
          {source === "environment" && <> · <code>{VOICE_KEY_ENV[provider]}</code>. {savedKeysUnavailable ? "Saved key status unavailable" : "A key saved here overrides it on this Mac"}</>}
          {source === null && !savedKeysUnavailable && <> · or set <code>{VOICE_KEY_ENV[provider]}</code> where the daemon runs</>}
        </span>
      </div>
      <form
        className="kb-row-controls"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <input
          className="field-input mono voice-key-input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={source === "settings" ? "Type to replace it" : "Paste a key"}
          value={draft}
          disabled={busy}
          aria-label={`${label} key`}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Tooltip label={`Save this key on this Mac. It is never shown again.`}>
          <button className="btn" type="submit" disabled={!canWrite || !draft.trim()}>Save</button>
        </Tooltip>
        {source === "settings" && (
          <Tooltip label={`Remove the ${label} key saved on this Mac`}>
            <button className="btn btn-ghost" type="button" disabled={!canWrite}
              onClick={() => void keys.remove(provider)}>
              Remove
            </button>
          </Tooltip>
        )}
      </form>
    </div>
  );
}

/**
 * Voice settings' "Faster routing" group (contract E): which decision model settles an ambiguous
 * sentence, and each provider's key. The line at the top names the provider in use and says what
 * is sent to it, so a key picked up from the environment is visible and one choice from Off.
 */
function FasterRoutingGroup({ state, keys, flags, children }: {
  state: VoiceConfigState;
  keys: VoiceDecisionKeyState;
  flags?: FeatureFlagsSettings;
  /** Rows that decide an unclear sentence before a decision model is asked. */
  children?: React.ReactNode;
}): React.JSX.Element {
  const { config, update, confirmedDecisionProvider } = state;
  // A key report observes the selection and effective provider together, even if the
  // independent config poll is stalled. A newer committed selection supersedes a pending write.
  const stored = state.pendingDecisionProvider !== undefined ? state.pendingDecisionProvider
    : keys.report ? keys.report.selection : confirmedDecisionProvider;
  const chosen = DECISION_PROVIDER_CHOICES.find((choice) => choice.stored === stored)?.value ?? "unknown";
  const provider = keys.report?.provider ?? null;
  const status = keys.report?.routingOptInRequired
    ? "Model routing is off. You choose when a sentence is unclear. If you opt in, a decision provider or signed-in Codex can receive the sentence as text with candidate names or card questions, options and details. Audio stays local."
    : keys.report ? fasterRoutingLine(provider, keys.report.savedKeysUnavailable)
    : keys.report === null ? "Key status unavailable"
    : confirmedDecisionProvider === "off" ? VOICE_ROUTING_WITHOUT_PROVIDER : "Reading…";
  return (
    <div className="settings-group voice-faster-routing" role="group" aria-labelledby="voice-unclear-heading">
      <p className="settings-group-label" id="voice-unclear-heading">When a sentence is unclear</p>
      {children}
      <p data-anchor="voice/faster-routing" className={`voice-routing-line${provider ? " is-on" : ""}`} role="status" aria-label="Decision model in use">
        {status}
      </p>
      {keys.report?.routingOptInRequired && flags && (
        <Tooltip label="Save Voice addressing as explicitly on. Turn it off in Feature flags to stop Voice and model routing.">
          <button type="button" className="btn" disabled={!flags.ready || !!flags.pending || flags.config.overrides[VOICE_FLAG] !== undefined}
            onClick={() => void flags.set({ kind: "flag", id: VOICE_FLAG, enabled: true })}>
            Allow model routing
          </button>
        </Tooltip>
      )}
      {flags?.errors[VOICE_FLAG] && <p className="settings-error">{flags.errors[VOICE_FLAG]}</p>}
      {keys.error && <p className="settings-error">{keys.error}</p>}

      <div className="kb-row" data-anchor="voice/decision-provider">
        <div className="kb-row-text">
          <span className="kb-row-label">Decision model</span>
          <span className="kb-row-desc">
            After opt-in, Automatic uses the first key it finds: one
            saved here, then <code>{VOICE_KEY_ENV.openai}</code> or <code>{VOICE_KEY_ENV.jev}</code> in
            the environment. Off skips both key providers. The Voice routing job can still use Codex after opt-in.
          </span>
        </div>
        <div className="kb-row-controls">
          <Tooltip label="Which decision model settles an ambiguous sentence">
            <select
              className="settings-select"
              value={chosen}
              disabled={!config && !keys.report}
              aria-label="Decision model provider"
              onChange={(event) => {
                const next = DECISION_PROVIDER_CHOICES.find((choice) => choice.value === event.target.value);
                if (next) void update({ decisionProvider: next.stored }, keys.report?.providerRevision);
              }}
            >
              {chosen === "unknown" && <option value="unknown" disabled>Checking selection…</option>}
              {DECISION_PROVIDER_CHOICES.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
            </select>
          </Tooltip>
        </div>
      </div>

      {VOICE_KEY_PROVIDERS.map((id) => (
        <DecisionKeyRow key={id} provider={id} keys={keys} />
      ))}
    </div>
  );
}

/**
 * Settings > Voice's Listening mode control. Voice practice draws this same row on its first step,
 * so switching to Push-to-talk there is the setting itself, not a copy of it.
 */
export function ListeningModeRow({ state }: { state: VoiceConfigState }) {
  const { config, update } = state;
  const dedicated = config?.listeningMode === "push-to-talk";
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
          <select className="settings-select" id="voice-listening-mode" disabled={!config}
            value={config?.listeningMode ?? VOICE_CONFIG_DEFAULTS.listeningMode}
            onChange={event => void update({ listeningMode: event.target.value === "push-to-talk" ? "push-to-talk" : "always-on" })}>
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
  const askReason = dedicated ? "Ask aloud requires Always-on listening." : voice?.capabilities["speech-output"]?.available ? null : voice?.capabilities["speech-output"]?.reason ?? "No listener is running.";
  const unsure = config?.whenUnsure ?? "show";
  const devices = useVoiceDevices(true);
  const inputDevice = config?.inputDevice ?? VOICE_INPUT_DEVICE_BUILT_IN;
  const inputs = voiceInputChoices(devices.devices, inputDevice);
  const pendingFlag = featureFlagsSettings?.pending;
  const optedIn = featureFlagsSettings?.config.overrides[VOICE_FLAG] === true &&
    !(pendingFlag?.kind === "flag" && pendingFlag.id === VOICE_FLAG);
  const keys = useVoiceDecisionKey(optedIn, state);

  // The open Spoken replies section lives here beside the open tab, because only the open tab's
  // panel is mounted: kept in SpokenReplies it would reset on every visit, and a jump this panel
  // already consumed would look new to the remounted section strip and reopen its old section.
  const [selection, setSelection] = useState<{ tab: VoiceSettingsTabId; section: SpokenRepliesSectionId; seen: number | null }>(
    { tab: "listening", section: "playback", seen: null });
  const jumpTab = jumpAnchor ? voiceTabForAnchor(jumpAnchor) : null;
  const jumpSection = jumpAnchor ? spokenRepliesSectionForAnchor(jumpAnchor) : null;
  const unseen = jumpRequestId !== null && jumpRequestId !== selection.seen;
  const tab = unseen && jumpTab ? jumpTab : selection.tab;
  const repliesSection = unseen && jumpSection ? jumpSection : selection.section;
  useEffect(() => {
    if (jumpRequestId === null || jumpRequestId === selection.seen) return;
    setSelection((current) => ({ tab: jumpTab ?? current.tab, section: jumpSection ?? current.section, seen: jumpRequestId }));
  }, [jumpRequestId, jumpTab, jumpSection, selection.seen]);
  const customWords = useFeatureFlag(VOICE_CUSTOM_WORDS_FLAG);
  // Fix a word in Recently heard opens a new custom word, prefilled, on Names & routing.
  // The group clears the draft once it has opened it, so returning to the tab does not open it
  // again; the request count lives here because the group remounts with its tab.
  const [wordDraft, setWordDraft] = useState<CustomWordDraft | null>(null);
  const wordRequests = useRef(0);
  const fixWord = (heardAs: string): void => {
    wordRequests.current += 1;
    setWordDraft({ heardAs, request: wordRequests.current });
    setSelection((current) => ({ ...current, tab: "routing" }));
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
      <ListeningModeRow state={state} />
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

  const routing = <>
    <FasterRoutingGroup state={state} keys={keys} flags={featureFlagsSettings}>
      <div className="kb-row" data-anchor="voice/when-unsure">
        <div className="kb-row-text">
          <span className="kb-row-label">When unsure</span>
          <span className="kb-row-desc">{askReason ?? "Ask aloud which agent you meant, or show the agents it could have been."}</span>
        </div>
        <div className="kb-row-controls">
          <div className="display-choice-options" role="radiogroup" aria-label="When routing is unsure">
            {UNSURE_CHOICES.map((choice) => (
              <Tooltip key={choice.id} label={choice.id === "ask" ? askReason ?? choice.description : choice.description}>
                <label className={`display-choice-option${unsure === choice.id ? " is-on" : ""}`}>
                  <input type="radio" name="voice-when-unsure" value={choice.id}
                    aria-label={choice.id === "ask" ? "Ask aloud" : "Show on screen"}
                    checked={unsure === choice.id} disabled={!config || (choice.id === "ask" && !!askReason)}
                    onChange={() => void update({ whenUnsure: choice.id })} />
                  {choice.label}
                </label>
              </Tooltip>
            ))}
          </div>
        </div>
      </div>
      <div className="kb-row" data-anchor="voice/focus-bring-forward">
        <div className="kb-row-text">
          <span className="kb-row-label">Bring Mission Control forward</span>
          <span className="kb-row-desc">
            When you say “focus”, “switch to” or “swap to” and a name while another app is in
            front, bring Mission Control forward with the cursor in that message box. Off: the conversation is prepared and a
            notice says to switch.
          </span>
        </div>
        <div className="kb-row-controls">
          <Tooltip label="Let a voice focus bring Mission Control in front of another app">
            <label className="skill-switch">
              <input type="checkbox" checked={config?.focusBringsForward ?? false} disabled={!config}
                onChange={(e) => void update({ focusBringsForward: e.target.checked })} aria-label="Bring Mission Control forward" />
            </label>
          </Tooltip>
        </div>
      </div>
    </FasterRoutingGroup>
    <RosterSection roster={voice?.roster ?? []} sessions={sessions} residentProfiles={residentProfiles} tasks={tasks} />
    {customWords && <VoiceCustomWords state={state} roster={voice?.roster ?? []} draft={wordDraft} onDraftOpened={draftOpened} />}
  </>;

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
    <VoiceCardPlacement />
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
