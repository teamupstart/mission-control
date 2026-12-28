import {
  DIRECT_ANSWER_SCOPE_LABELS, DIRECT_ANSWER_INTENT_LABELS, SPOKEN_ANSWER_LEVEL_LABELS,
  type DirectAnswerScope, type DirectAnswerIntent, type SpokenAnswerLevel,
} from "@shared/voice-direct-answers.ts";
import { useContext, useEffect, useRef, useState } from "react";
import { VOICE_SPEECH_SPEED_CONTROL } from "@shared/settings-controls.ts";
import { REPLY_RETENTION_DAYS, VOICE_CONFIG_DEFAULTS, type ReplyFilingMode, type ReplyScope, type VoiceConfigPatch, type VoiceState } from "@shared/voice.ts";
import type { ReplyMute } from "@shared/voice-replies.ts";
import { SPEAKER_OVERLAY_FLAGS, SPOKEN_REPLIES_PRIVACY_NOTE, VOICE_ANSWER_LENGTH_FLAG, VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { FOCUSED_INBOX_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { resolveFeatureFlag } from "@shared/feature-flags.ts";
import { FeatureFlagsContext, useFeatureFlag } from "../useFeatureFlag.ts";
import { OperatorName } from "./OperatorName.tsx";
import { VOICE_SPEECH_MODELS, VOICE_SPEECH_NEURAL_VOICES } from "@shared/voice-models.ts";
import { resolveSpeechVoice, VOICE_SPEECH_SPEED_INCREASE, type VoiceSpeechCatalog, type VoiceSpeechVoice } from "@shared/voice-speech.ts";
import { api } from "../lib/api.ts";
import { SPOKEN_REPLIES_SECTIONS, type SpokenRepliesSectionId } from "../lib/voice-settings-tabs.ts";
import type { VoiceConfigState } from "../useVoiceConfig.ts";
import { Tooltip } from "./Tooltip.tsx";
import { VoiceModelProgress } from "./VoiceModelProgress.tsx";

const appleSettings = "System Settings > Accessibility > Read & Speak";
const neural = VOICE_SPEECH_NEURAL_VOICES;
const licence = VOICE_SPEECH_MODELS["supertonic-3"].sources.map(source => source.license).join(", ");

type Config = VoiceConfigState["config"];
type Update = VoiceConfigState["update"];
type ReplyPatch = NonNullable<VoiceConfigPatch["spokenReplies"]>;

function voiceName(choice: VoiceSpeechVoice, catalog: VoiceSpeechCatalog): string {
  const entries = choice.engine === "neural" ? neural : catalog.system;
  const name = entries.find(v => v.id === choice.id)?.name ?? choice.id;
  return choice.engine === "neural" ? `Mission Control voice ${name}` : name;
}

function speechStatus(voice: VoiceState | null, choice: VoiceSpeechVoice | null): string {
  if (!voice) return "Checking which voice can speak…";
  const { speech } = voice;
  if (speech.voice) return `${voiceName(speech.voice, speech.catalog)} will speak.`;
  const output = voice.capabilities["speech-output"];
  const reason = output?.reason ?? speech.reason ?? "No voice is ready.";
  if (output?.code === "speech_voice_unavailable") {
    if (choice?.engine === "system") return `${reason} Install it in ${appleSettings}, or choose another voice.`;
    if ((!choice || neural.some(v => v.id === choice.id)) && speech.model.revision && speech.model.status !== "ready") {
      if (speech.model.status === "downloading" || speech.model.status === "verifying") return `${reason} Waiting for the download to finish.`;
      return `${reason} ${speech.model.status === "failed" ? "Retry the download" : "Download the Mission Control voices"} to enable speech.`;
    }
    return `${reason} Choose an available voice or connect a listener that can play audio.`;
  }
  if (output?.code === "speech_playback_off") return `${reason} Questions appear on screen. Turn on Speak replies aloud to hear them.`;
  if (output?.code === "speech_playback_unsupported") return `${reason} Questions appear on screen. Connect a listener that supports playback to hear them.`;
  return `${reason.replace(/[.]$/u, "")}. Open Voice Setup and check the listener.`;
}

function SwitchRow({ label, description, note, checked, disabled, tooltip, anchor, onChange }: {
  label: string; description: string; note?: string; checked: boolean; disabled: boolean; tooltip: string; anchor?: string; onChange(checked: boolean): void;
}): React.JSX.Element {
  return <div className="kb-row" data-anchor={anchor}>
    <div className="kb-row-text">
      <span className="kb-row-label">{label}</span>
      <span className="kb-row-desc">{description}</span>
      {note && <span className="kb-row-desc" role="note">{note}</span>}
    </div>
    <div className="kb-row-controls">
      <Tooltip label={tooltip}>
        <label className="skill-switch">
          <input type="checkbox" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} aria-label={label} />
        </label>
      </Tooltip>
    </div>
  </div>;
}

export function SpeechPlaybackRow({ playback, update }: { playback: boolean; update?: Update }) {
  return <SwitchRow label="Speak replies aloud" anchor="voice/speech-playback"
    description="Play voice samples and spoken questions aloud. Turn this off if the microphone picks up the spoken voice. Questions still appear on screen."
    tooltip={playback ? "Stop speaking samples and questions aloud" : "Speak samples and questions aloud"}
    checked={playback} disabled={!update}
    onChange={checked => void update?.({ speech: { playback: checked } })} />;
}

/** A labelled menu with a one-line description, aligned with the switch rows around it. */
function SelectRow<T extends string>({ id, label, description, value, choices, disabled, tooltip, onChange }: {
  id: string; label: string; description: string; value: T; choices: Record<T, string>; disabled: boolean; tooltip: string; onChange(value: T): void;
}): React.JSX.Element {
  return <div className="kb-row">
    <div className="kb-row-text">
      <label className="kb-row-label" htmlFor={id}>{label}</label>
      <span className="kb-row-desc" id={id + "-desc"}>{description}</span>
    </div>
    <div className="kb-row-controls"><Tooltip label={tooltip}>
      <select id={id} className="settings-select" value={value} aria-describedby={id + "-desc"} disabled={disabled}
        onChange={e => onChange(e.target.value as T)}>
        {(Object.entries(choices) as [T, string][]).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
      </select>
    </Tooltip></div>
  </div>;
}

/**
 * Answers: when the session or resident you asked answers aloud (`voice-spoken-replies`), how long
 * that answer may be (`voice-answer-length`), and answering a plan form by voice, which needs no
 * preview. Each switch is its own scoped patch, so two windows changing different switches never
 * undo each other.
 */
function Answers({ config, update, announcements, answerLength }: {
  config: Config; update: Update; announcements: boolean; answerLength: boolean;
}): React.JSX.Element {
  const replies = config?.spokenReplies ?? VOICE_CONFIG_DEFAULTS.spokenReplies;
  const set = (patch: ReplyPatch) => void update({ spokenReplies: patch });
  return <>
    {announcements && <div role="group" aria-label="Direct spoken answers">
      <SwitchRow label="Direct answers" checked={replies.directAnswers} disabled={!config}
        description="Hear a brief answer from the session or resident you asked."
        tooltip="Allow sessions and residents to speak a final answer" onChange={checked => set({ directAnswers: checked })} />
      <SelectRow id="direct-answer-scope" label="When to answer aloud" value={replies.scope} choices={DIRECT_ANSWER_SCOPE_LABELS}
        description="Only when you ask for a spoken answer, or for any spoken message addressed to a session or resident."
        disabled={!config || !replies.directAnswers} tooltip="Choose which requests can receive a spoken answer"
        onChange={(scope: DirectAnswerScope) => set({ scope })} />
      <SelectRow id="direct-answer-intent" label="Addressed messages" value={replies.intent} choices={DIRECT_ANSWER_INTENT_LABELS}
        description="Which addressed spoken messages get an answer aloud."
        disabled={!config || !replies.directAnswers || replies.scope !== "addressed"} tooltip="Choose which addressed messages can receive a spoken answer"
        onChange={(intent: DirectAnswerIntent) => set({ intent })} />
      {answerLength && <div className="kb-row" data-anchor="voice/answer-length">
        <div className="kb-row-text">
          <label className="kb-row-label" htmlFor="spoken-answer-length">Spoken answer length</label>
          <span className="kb-row-desc" id="spoken-answer-length-desc">{replies.directAnswers
            ? "Brief is two short sentences, Detailed up to five and Extended about eight to ten, spoken sentence by sentence. Say “in detail” for a Detailed answer to one message. Press the talk key to stop an answer."
            : "Turn on Direct answers to choose how long spoken answers are."}</span>
        </div>
        <div className="kb-row-controls"><Tooltip label={replies.directAnswers ? "Choose how long a spoken answer may be" : "Turn on Direct answers to choose a length"}>
          <select id="spoken-answer-length" className="settings-select" value={replies.answerLength} aria-describedby="spoken-answer-length-desc"
            disabled={!config || !replies.directAnswers} onChange={e => set({ answerLength: e.target.value as SpokenAnswerLevel })}>
            {Object.entries(SPOKEN_ANSWER_LEVEL_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Tooltip></div>
      </div>}
    </div>}
    <div className="spoken-replies-subgroup" role="group" aria-labelledby="voice-answering-heading">
      <h4 className="settings-group-label" id="voice-answering-heading">Answering by voice</h4>
      <SwitchRow label="Plan forms by voice" checked={config?.planFormsByVoice ?? true} disabled={!config} anchor="voice/plan-forms"
        description="Let speech fill a plan-decision form. A form still waits for you to say submit or to click it. Voice keeps working everywhere else when this is off."
        tooltip="Let speech fill a plan-decision form, which still waits for submit"
        onChange={checked => void update({ planFormsByVoice: checked })} />
    </div>
  </>;
}

/**
 * Announcements (`voice-spoken-replies`): what sessions and residents say without being asked.
 * First the acknowledgments of a task you gave, then which new inbox items are announced in each
 * speaker's own voice, and whether titles may be said.
 */
function Announcements({ config, update, voice, onOpenPlayback }: {
  config: Config; update: Update; voice: VoiceState | null;
  /** The voices download from Playback, so a hint that they are missing links there. */
  onOpenPlayback(): void;
}): React.JSX.Element {
  const replies = config?.spokenReplies ?? VOICE_CONFIG_DEFAULTS.spokenReplies;
  const playback = config?.speech.playback ?? true;
  const job = voice?.speech.job?.purpose === "announcement" ? voice.speech.job : null;
  const [error, setError] = useState<string | null>(null);
  const modelReady = voice?.speech.model.status === "ready";
  const effective = !playback ? "Off while Speak replies aloud is off. Turn it on to hear announcements."
    : !modelReady ? "Announcements use the Mission Control voices and stay silent until they are downloaded. No other voice is used."
    : "Each session and resident speaks in its own Mission Control voice. Mute one from its session toolbar or resident profile.";
  const set = (patch: ReplyPatch) => void update({ spokenReplies: patch });
  return <>
    <div role="group" aria-labelledby="your-task-title">
      <h4 className="settings-group-label" id="your-task-title">Your task</h4>
      <SwitchRow label="Work started" checked={replies.workStarted} disabled={!config}
        description="Hear when the recipient takes your task for processing."
        tooltip="Announce the start of work" onChange={checked => set({ workStarted: checked })} />
      <SwitchRow label="Completion acknowledgment" checked={replies.completionAcknowledgment} disabled={!config}
        description="Hear when the recipient writes a final reply, even if work is blocked or checks are still running."
        tooltip="Announce the final reply to your task" onChange={checked => set({ completionAcknowledgment: checked })} />
    </div>
    <div className="spoken-replies-subgroup" role="group" aria-labelledby="inbox-announcements-title" data-anchor="voice/inbox-announcements">
      <h4 className="settings-group-label" id="inbox-announcements-title">New inbox items</h4>
      <p className="settings-hint" role="note">{effective} Only new items are announced: nothing already in the inbox is read out.
        {playback && !modelReady && <>{" "}<Tooltip label="Open Playback, where the Mission Control voices download">
          <button type="button" className="settings-link" onClick={onOpenPlayback}>Download them in Playback</button>
        </Tooltip></>}</p>
      <SwitchRow label="Announce inbox questions" checked={replies.inboxQuestions} disabled={!config}
        description="When a session or resident files a question or a decision form. On at first."
        tooltip={replies.inboxQuestions ? "Stop announcing new inbox questions" : "Announce new inbox questions aloud"}
        onChange={checked => set({ inboxQuestions: checked })} />
      <SwitchRow label="Announce reports" checked={replies.reports} disabled={!config}
        description="When a session or resident publishes a new report to the inbox. On at first."
        tooltip={replies.reports ? "Stop announcing new reports" : "Announce new reports aloud"}
        onChange={checked => set({ reports: checked })} />
      <SwitchRow label="Private inbox announcements" checked={replies.privateAnnouncements} disabled={!config}
        description="Say only that something arrived, never its topic or title. Off at first."
        tooltip={replies.privateAnnouncements ? "Let announcements say question topics and report titles" : "Keep topics and titles out of announcements"}
        onChange={checked => set({ privateAnnouncements: checked })} />
      <p className="settings-hint">{SPOKEN_REPLIES_PRIVACY_NOTE}</p>
      {job && <div className="kb-row">
        <span className="kb-row-desc" role="status">{job.state === "stopping" ? "Stopping the announcement…" : "Playing a spoken reply or announcement."}</span>
        <Tooltip label="Stop the announcement that is playing now">
          <button type="button" className="btn btn-ghost" disabled={job.state === "stopping"} onClick={() => void api.stopVoiceSpeech(job.id).then(result => {
            setError(result.ok ? null : result.error ?? "Could not stop the announcement.");
          })}>Stop announcement</button>
        </Tooltip>
      </div>}
      {error && <p role="alert" className="settings-error">{error}</p>}
    </div>
  </>;
}

function optionValue(choice: VoiceSpeechVoice | null): string {
  return choice ? `${choice.engine}:${choice.id}` : "";
}

export const REPLY_FILING_LABELS: Record<ReplyFilingMode, string> = {
  unspoken: "Only when not fully spoken",
  always: "Every reply",
};
export const REPLY_SCOPE_LABELS: Record<ReplyScope, string> = {
  voice: "Spoken requests",
  "voice-and-cued": "Spoken requests and typed ones that got a spoken cue",
  all: "All operator requests",
};

/**
 * Shared Inbox replies editor (`voice-inbox-replies`), reused by both Settings > Voice >
 * Spoken replies and Settings > Inbox so both surfaces drive the same validated config and
 * mutation effects.
 */
export function RepliesInInboxEditor({
  config,
  update,
  mutes,
  idPrefix = "",
  anchor,
  focusedInbox = false,
  saveError = null,
  errorState,
}: {
  config: Config;
  update: Update;
  mutes: readonly ReplyMute[];
  idPrefix?: string;
  anchor?: string;
  focusedInbox?: boolean;
  saveError?: string | null;
  /** The editor's own error, held by a caller that has to show it after closing the editor. */
  errorState?: readonly [string | null, (error: string | null) => void];
}): React.JSX.Element {
  const replies = config?.spokenReplies ?? VOICE_CONFIG_DEFAULTS.spokenReplies;
  const ownErrorState = useState<string | null>(null);
  const [error, setError] = errorState ?? ownErrorState;
  const [days, setDays] = useState<string | null>(null);
  const [pendingShorten, setPendingShorten] = useState<number | null>(null);
  // A pending shortening target is only valid while it remains strictly below the live daemon value.
  // If another window lowers retention to or below the target, retire the deletion warning immediately.
  const activeShorten = pendingShorten !== null && pendingShorten < replies.replyRetentionDays ? pendingShorten : null;
  useEffect(() => {
    if (pendingShorten !== null && pendingShorten >= replies.replyRetentionDays) {
      setPendingShorten(null);
    }
  }, [pendingShorten, replies.replyRetentionDays]);
  const set = (patch: ReplyPatch) => void update({ spokenReplies: patch });
  const commitRetention = (value: number, expectedRetentionDays: number) => {
    if (!focusedInbox) {
      set({ replyRetentionDays: value });
      return;
    }
    void update(
      { spokenReplies: { replyRetentionDays: value } },
      undefined,
      {
        expectedRetentionDays,
        onRetentionConflict: (liveDays) => {
          setError(null);
          if (value < liveDays) setPendingShorten(value);
        },
      },
    );
  };
  const saveDays = () => {
    if (days === null) return;
    const value = Number(days);
    setDays(null);
    if (!Number.isInteger(value) || value < REPLY_RETENTION_DAYS.min || value > REPLY_RETENTION_DAYS.max) {
      setPendingShorten(null);
      setError(`Keep replies for a whole number of days from ${REPLY_RETENTION_DAYS.min} to ${REPLY_RETENTION_DAYS.max}.`);
      return;
    }
    if (focusedInbox && value < replies.replyRetentionDays) {
      setError(null);
      setPendingShorten(value);
      return;
    }
    setPendingShorten(null);
    commitRetention(value, replies.replyRetentionDays);
  };
  const confirmShorten = () => {
    if (activeShorten === null) {
      setPendingShorten(null);
      return;
    }
    const target = activeShorten;
    setPendingShorten(null);
    commitRetention(target, replies.replyRetentionDays);
  };
  return <div data-anchor={anchor}>
    <p className="settings-hint" role="note">
      When a reply is not fully spoken, its written text is filed under Replies in the inbox, where you can play it,
      mark it read or mute its agent. Mission Control stores the written reply and the agent's spoken version, never
      audio, and deletes both {replies.replyRetentionDays} {replies.replyRetentionDays === 1 ? "day" : "days"} after
      filing, read or not. Full database recovery points keep deleted text until they rotate.
    </p>
    <SelectRow id={`${idPrefix}reply-filing`} label="When to file" value={replies.replyFiling} choices={REPLY_FILING_LABELS}
      description={focusedInbox
        ? "File only the replies that were not fully spoken, or keep every eligible reply in the Inbox even after complete speech."
        : "File only the replies that were not fully spoken, or every reply."}
      disabled={!config} tooltip="Choose when a reply to a voice request is filed in the inbox"
      onChange={(replyFiling: ReplyFilingMode) => set({ replyFiling })} />
    <SelectRow id={`${idPrefix}reply-scope`} label="Which requests" value={replies.replyScope} choices={REPLY_SCOPE_LABELS}
      description={focusedInbox
        ? "Which of your requests can file their reply here. Typed follow-ups from a retained Inbox Reply inherit its scope."
        : "Which of your requests can file their reply here."}
      disabled={!config} tooltip="Choose which requests can file a reply in the inbox"
      onChange={(replyScope: ReplyScope) => set({ replyScope })} />
    <div className="kb-row">
      <div className="kb-row-text">
        <label className="kb-row-label" htmlFor={`${idPrefix}reply-retention`}>Keep replies for (days)</label>
        <span className="kb-row-desc" id={`${idPrefix}reply-retention-desc`}>
          {`From ${REPLY_RETENTION_DAYS.min} to ${REPLY_RETENTION_DAYS.max} days after filing, read or not.`}
          {focusedInbox ? " Shortening this window expires older stored replies immediately." : ""}
        </span>
      </div>
      <div className="kb-row-controls sc-number"><Tooltip label={`Delete a reply's stored text this many days after it was filed, from ${REPLY_RETENTION_DAYS.min} to ${REPLY_RETENTION_DAYS.max}`}>
        <input id={`${idPrefix}reply-retention`} type="number" inputMode="numeric" aria-describedby={`${idPrefix}reply-retention-desc`}
          min={REPLY_RETENTION_DAYS.min} max={REPLY_RETENTION_DAYS.max} step={1} disabled={!config}
          value={days ?? String(activeShorten ?? replies.replyRetentionDays)}
          onChange={e => { setError(null); setPendingShorten(null); setDays(e.target.value); }} onBlur={saveDays}
          onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
      </Tooltip></div>
    </div>
    {activeShorten !== null && (
      <div className="inbox-retention-warn" role="alert">
        <p>
          Shortening retention from {replies.replyRetentionDays} to {activeShorten} {activeShorten === 1 ? "day" : "days"} immediately
          expires and deletes stored Replies older than {activeShorten} {activeShorten === 1 ? "day" : "days"}. This cannot be undone.
        </p>
        <div className="si-actions">
          <Tooltip label="Confirm shortening reply retention and immediately expire older stored replies">
            <button type="button" className="btn" onClick={confirmShorten}>Shorten retention</button>
          </Tooltip>
          <Tooltip label="Keep the current reply retention period">
            <button type="button" className="btn btn-ghost" onClick={() => setPendingShorten(null)}>Cancel</button>
          </Tooltip>
        </div>
      </div>
    )}
    <div className="kb-row"><div className="kb-row-text">
      <span className="kb-row-label">Muted replies</span>
      {focusedInbox && (
        <span className="kb-row-desc">
          Muting an agent&apos;s replies hides them from Inbox lists and counts while filing and retention continue. Spoken source mute is separate.
        </span>
      )}
      {mutes.length === 0
        ? <span className="kb-row-desc">No agent's replies are muted. Mute one from a reply in the inbox.</span>
        : <ul className="reports-muted-list voice-replies-muted" aria-label="Muted replies">{mutes.map(mute => <li key={mute.sourceKey} className="reports-muted-row">
          <span>{mute.authorName}</span>
          <Tooltip label={`List ${mute.authorName}'s replies in the inbox again`}>
            <button type="button" className="btn btn-ghost" aria-label={`Unmute ${mute.authorName}'s replies`}
              onClick={() => void api.unmuteVoiceReplies(mute.sourceKey).then(result => {
                setError(result.ok ? null : result.error ?? "Could not unmute these replies.");
              })}>Unmute</button>
          </Tooltip>
        </li>)}</ul>}
    </div></div>
    {(() => {
      const displayedError = error ?? (activeShorten === null ? saveError : null);
      return displayedError ? <p role="alert" className="settings-error">{displayedError}</p> : null;
    })()}
  </div>;
}

function RepliesInInbox({ config, update, mutes }: {
  config: Config; update: Update; mutes: readonly ReplyMute[];
}): React.JSX.Element {
  const focusedInbox = useFeatureFlag(FOCUSED_INBOX_FLAG_ID);
  return <RepliesInInboxEditor config={config} update={update} mutes={mutes} anchor="voice/replies-in-inbox" focusedInbox={focusedInbox} />;
}

/**
 * Names & captions: what sessions call you, whether every spoken line starts with the speaker's
 * call sign (`voice-spoken-replies`), the line said after a voice focus, and the speaker overlay
 * with its captions (`voice-speaker-overlay`).
 */
function NamesAndCaptions({ config, update, announcements, overlay }: {
  config: Config; update: Update; announcements: boolean; overlay: boolean;
}): React.JSX.Element {
  const replies = config?.spokenReplies ?? VOICE_CONFIG_DEFAULTS.spokenReplies;
  const set = (patch: ReplyPatch) => void update({ spokenReplies: patch });
  return <>
    <OperatorName />
    {announcements && <div role="group" aria-label="Who is speaking">
      <SwitchRow label="Always say the agent's call sign" checked={replies.sayCallSign} disabled={!config}
        description="Start every spoken answer, acknowledgment and inbox announcement with the speaker's call sign, as in “Finch: CI passed.” A session without a call sign speaks without one. Off at first."
        tooltip={replies.sayCallSign ? "Stop saying the call sign before each spoken line" : "Say the call sign before each spoken line"}
        onChange={checked => set({ sayCallSign: checked })} />
    </div>}
    <SwitchRow label="Say who you focused" checked={config?.focusSpoken ?? true} disabled={!config} anchor="voice/focus-spoken"
      description="After “focus”, “switch to” or “swap to” and a name opens a conversation, say one short line such as “You're talking to Steve.” in Mission Control's voice."
      tooltip="Say one short line after “focus”, “switch to” or “swap to” and a name opens a conversation"
      onChange={checked => void update({ focusSpoken: checked })} />
    {overlay && <div role="group" aria-label="Speaker display">
      <SwitchRow label="Speaker overlay" checked={replies.speakerOverlay} disabled={!config}
        description="Show the speaker’s call sign in the top right while a session or resident speaks."
        tooltip="Show who is speaking on the dashboard"
        onChange={checked => set({ speakerOverlay: checked })} />
      <SwitchRow label="Live captions" checked={replies.liveCaptions} disabled={!config || !replies.speakerOverlay}
        description="Show spoken words below the call sign while the overlay is on. Off by default."
        tooltip="Display spoken words in the speaker overlay"
        onChange={checked => set({ liveCaptions: checked })} />
    </div>}
  </>;
}

/**
 * Settings > Voice > Spoken replies: one section at a time, picked from a row of section tabs
 * (`SPOKEN_REPLIES_SECTIONS`). The open section is owned by `VoiceSettingsPanel`, which stays
 * mounted while this tab comes and goes, follows a deep link to the section that holds its control
 * in the same render, and keeps the operator's choice across visits. A section whose flag is off
 * is not offered.
 */
export function SpokenReplies({ state, voice, replyMutes, section = "playback", onSectionChange = () => {} }: {
  state: Pick<VoiceConfigState, "config" | "update">; voice: VoiceState | null;
  /** Speakers whose Replies are muted, listed while `voice-inbox-replies` is on. */
  replyMutes?: readonly ReplyMute[];
  /** The section to show. Playback when absent. */
  section?: SpokenRepliesSectionId;
  onSectionChange?(section: SpokenRepliesSectionId): void;
}): React.JSX.Element {
  const [pickerPending, setPickerPending] = useState(false);
  const [stopPending, setStopPending] = useState(false);
  const [waitingForSpeed, setWaitingForSpeed] = useState(false);
  const busy = pickerPending || stopPending;
  const flags = useContext(FeatureFlagsContext);
  const overlay = SPEAKER_OVERLAY_FLAGS.every(id => resolveFeatureFlag(id, flags));
  const announcements = useFeatureFlag(VOICE_SPOKEN_REPLIES_FLAG);
  const answerLength = useFeatureFlag(VOICE_ANSWER_LENGTH_FLAG);
  const auditionRequest = useRef<AbortController | null>(null);
  const speedSave = useRef<Promise<unknown> | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [sampleId, setSampleId] = useState<string>();
  const { config, update } = state;
  const replies = config?.spokenReplies ?? VOICE_CONFIG_DEFAULTS.spokenReplies;
  const setReply = (patch: ReplyPatch) => void update({ spokenReplies: patch });
  const choice = config?.speech.voice ?? null;
  const speech = voice?.speech;
  const model = speech?.model;
  const system = speech?.catalog.system ?? [];
  const macListener = system.length > 0 || voice?.model.backend === "fluidaudio";
  const choices = choice?.engine === "system" ? system : neural;
  const unlisted = choice && !choices.some(v => v.id === choice.id);
  const canDownload = model?.revision && (model.status === "missing" || model.status === "failed");
  const liveSample = speech?.job?.purpose === "audition" ? speech.job : null;
  const canCancelSample = waitingForSpeed && !liveSample;
  // The config write is optimistic. Wait for its matching speech state before offering a sample.
  const resolved = config && speech ? resolveSpeechVoice(config, speech.catalog) : null;
  const pendingVoice = !!speech?.voice && optionValue(resolved?.voice ?? null) !== optionValue(speech.voice);
  const status = pendingVoice ? "Checking the selected voice…" : speechStatus(voice, choice);
  const output = voice?.capabilities["speech-output"];
  const canPlay = output?.available === true;
  const sampleReason = pendingVoice || !canPlay ? status : speech?.job?.purpose === "ask" ? "Wait for the spoken question to finish." : undefined;
  const playback = config?.speech.playback ?? true;
  const speedIncrease = config?.speech.speedIncrease ?? VOICE_SPEECH_SPEED_INCREASE.default;
  const speedLabel = speedIncrease === 0 ? "0% (Normal)" : `${speedIncrease}% faster`;
  const automatic = speech && (canPlay || output?.code === "speech_voice_unavailable" || output?.code === "speech_playback_off")
    ? resolveSpeechVoice(VOICE_CONFIG_DEFAULTS, speech.catalog).voice : null;
  const downloadSize = model?.totalBytes ? `${Number((model.totalBytes / 1_000_000).toFixed(1))} MB` : "";
  const last = speech?.lastAudition;
  const sampleFailed = last && last.id === sampleId && (last.state === "failed" || last.state === "timed-out");

  const sections = SPOKEN_REPLIES_SECTIONS.filter(section => section.flags.every(id => resolveFeatureFlag(id, flags)));
  // A section whose flag was turned off while it was open falls back to the first one offered.
  const current = sections.find(entry => entry.id === section) ?? sections[0]!;
  const tabRefs = useRef(new Map<SpokenRepliesSectionId, HTMLButtonElement>());
  const choose = (next: SpokenRepliesSectionId, focus = false): void => {
    onSectionChange(next);
    if (focus) tabRefs.current.get(next)?.focus();
  };
  const onTabKey = (event: React.KeyboardEvent): void => {
    const index = sections.findIndex(section => section.id === current.id);
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    choose(sections[(index + step + sections.length) % sections.length]!.id, true);
  };

  async function perform(action: () => Promise<void>, setPending = setPickerPending): Promise<void> {
    setPending(true);
    setError(null);
    try { await action(); }
    finally { setPending(false); }
  }
  async function download(): Promise<void> {
    const result = await api.startVoiceSpeechDownload();
    if (!result.ok) setError(result.reason ?? result.error ?? "Download could not start.");
  }
  async function select(value: string): Promise<void> {
    const engine = value.startsWith("system:") ? "system" : "neural";
    const next = value ? { engine, id: value.slice(engine.length + 1) } as const : null;
    if (await update({ speech: { voice: next } }) && next?.engine === "neural" && canDownload) await download();
  }
  async function sample(): Promise<void> {
    if (liveSample) {
      // The live job identifies the sample even if its start response never arrived.
      auditionRequest.current?.abort();
      setSampleId(liveSample.id);
      const result = await api.stopVoiceSpeech(liveSample.id);
      if (!result.ok) setError(result.error ?? "Could not stop playback.");
    } else {
      const request = new AbortController();
      auditionRequest.current = request;
      const cancelled = new Promise<void>(resolve =>
        request.signal.addEventListener("abort", () => resolve(), { once: true }));
      setWaitingForSpeed(true);
      try {
        // The slider can queue another save while this sample waits.
        let pendingSave: typeof speedSave.current;
        do {
          pendingSave = speedSave.current;
          await Promise.race([pendingSave, cancelled]);
          if (request.signal.aborted) return;
        } while (pendingSave !== speedSave.current);
        setWaitingForSpeed(false);
        const result = await api.auditionVoiceSpeech(request.signal);
        if (request.signal.aborted) return;
        if (!result.ok) setError(result.reason ?? result.error ?? "Could not play the sample.");
        setSampleId(result.id);
      } finally {
        setWaitingForSpeed(false);
        auditionRequest.current = null;
      }
    }
  }

  const playbackSection = <>
    <SpeechPlaybackRow playback={playback} update={config ? update : undefined} />
    <div className="kb-row voice-picker-row">
      <div className="kb-row-text">
        <label className="kb-row-label" htmlFor="spoken-voice">Voice</label>
        <span className="kb-row-desc">{announcements
          ? "Asks routing questions aloud. Sessions and residents keep their own voices."
          : "Asks questions aloud."}</span>
      </div>
      <div className="kb-row-controls">
        <Tooltip label={announcements ? "Choose the voice that asks routing questions aloud. Sessions and residents keep their own voices." : "Choose the voice that asks questions aloud"}>
          <select className="settings-select" id="spoken-voice" aria-describedby="spoken-voice-status"
            value={optionValue(choice)} disabled={!config || !speech || busy} onChange={e => void perform(() => select(e.target.value))}>
            <option value="">Automatic{automatic && speech ? `: ${voiceName(automatic, speech.catalog)}` : ""}</option>
            <optgroup label="Mission Control voices">
              {neural.map(v => <option key={v.id} value={`neural:${v.id}`}>{v.name}{choice?.engine === "neural" && choice.id === v.id && model?.status !== "ready" ? ", not available" : ""}</option>)}
            </optgroup>
            {system.length > 0 && <optgroup label="This Mac's voices">
              {system.map(v => <option key={v.id} value={`system:${v.id}`}>{v.name}{v.detail === "premium" ? " (Premium)" : v.detail === "enhanced" ? " (Enhanced)" : " (Standard)"}</option>)}
            </optgroup>}
            {unlisted && <option value={optionValue(choice)}>{choice.id}, not available</option>}
          </select>
        </Tooltip>
        <Tooltip label={liveSample ? "Stop the current voice sample" : canCancelSample ? "Cancel the queued voice sample" : sampleReason ?? "Hear a sample in the selected voice"}>
          <button className="btn btn-ghost" type="button"
            disabled={liveSample ? stopPending || liveSample.state === "stopping" : !canCancelSample && (busy || !!sampleReason)}
            onClick={() => {
              if (canCancelSample) auditionRequest.current?.abort();
              else void perform(sample, liveSample ? setStopPending : setPickerPending);
            }}>{liveSample ? "Stop" : canCancelSample ? "Cancel sample" : "Play sample"}</button>
        </Tooltip>
      </div>
      <p className="kb-row-desc" id="spoken-voice-status" role="status">{status}</p>
    </div>
    {model && model.status !== "ready" && <div className="kb-row">
      <div className="kb-row-text">
        <span className="kb-row-label">{model.status === "downloading" ? "Downloading Mission Control voices" :
          model.status === "verifying" ? "Checking Mission Control voices" : "Mission Control voices are not downloaded."}</span>
        <span className="kb-row-desc">Licence: {licence}.{" "}
          <Tooltip label="Read the model licence and its use restrictions">
            <a href="https://huggingface.co/Supertone/supertonic-3/blob/main/LICENSE" target="_blank" rel="noreferrer">What it restricts</a>
          </Tooltip>
        </span>
        {model.status === "failed" && <span className="kb-row-desc">{downloadSize}</span>}
        {model.error && <span className="settings-error">{model.error}</span>}
      </div>
      {model.status === "downloading" || model.status === "verifying"
        ? <VoiceModelProgress model={model} busy={busy} onCancel={() => void perform(async () => {
          const result = await api.cancelVoiceSpeechDownload();
          if (!result.ok) setError(result.error ?? "Could not cancel the download.");
        })} />
        : canDownload && <Tooltip label="Download the shared model for all ten Mission Control voices">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void perform(download)}>
            {model.status === "failed" ? "Retry" : `Download ${downloadSize}`}
          </button>
        </Tooltip>}
    </div>}
    <div className="kb-row" data-anchor={VOICE_SPEECH_SPEED_CONTROL.anchor}>
      <div className="kb-row-text">
        <label className="kb-row-label" htmlFor="speech-speed">{VOICE_SPEECH_SPEED_CONTROL.label}</label>
        <span className="kb-row-desc">{VOICE_SPEECH_SPEED_CONTROL.description}</span>
      </div>
      <div className="kb-row-controls voice-speech-speed">
        <Tooltip label={VOICE_SPEECH_SPEED_CONTROL.description}>
          <input id="speech-speed" type="range" min={VOICE_SPEECH_SPEED_INCREASE.min}
            max={VOICE_SPEECH_SPEED_INCREASE.max} value={speedIncrease} disabled={!config}
            aria-valuetext={speedLabel}
            onChange={e => { speedSave.current = update({ speech: { speedIncrease: e.target.valueAsNumber } }); }} />
        </Tooltip>
        <span aria-hidden="true">{speedLabel}</span>
      </div>
    </div>
    {/* Muting applies to every spoken line, with or without Spoken inbox announcements, so its switch is always offered. The hold is shown too, but disabled without that preview: no spoken replies are made then, so none can be held. */}
    <div role="group" aria-label="During a call" data-anchor="voice/mute-during-calls">
      <SwitchRow label="Mute spoken replies during calls" checked={replies.muteDuringCalls} disabled={!config}
        description={replies.muteDuringCalls
          ? "Nothing is spoken while a call is detected. Turn this off to hear replies during calls. On at first."
          : "Replies play during a call exactly as they do any other time."}
        note={replies.muteDuringCalls ? undefined : "Replies play through your speakers and may be heard on the call. Headphones are a good idea."}
        tooltip={replies.muteDuringCalls ? "Let spoken replies play during a call" : "Stay silent while a call is detected"}
        onChange={checked => {
          // Playing and queueing are exclusive: muting off keeps nothing. Muting back on never turns the hold on by itself,
          // because holding stores spoken words and so is always the operator's own choice. Nothing is remembered between the two.
          setReply({ muteDuringCalls: checked, ...(!checked && { holdDuringCalls: false }) });
        }} />
      <SwitchRow label="Hold muted replies for after the call" checked={replies.holdDuringCalls} anchor="voice/hold-during-calls"
        disabled={!config || !replies.muteDuringCalls || !announcements}
        description={!announcements
          ? "Needs Spoken inbox announcements. With it off, no spoken replies are made, so there is nothing to hold."
          : replies.muteDuringCalls
            ? "Keep what would have been said and play it from the tray or Recently heard after the call. Off, those lines are not kept; replies still file in the inbox as text. On at first."
            : "Needs muting during calls. Replies that play during a call are not kept for later."}
        tooltip={!announcements ? "Turn on Spoken inbox announcements to hold replies" : !replies.muteDuringCalls
          ? "Turn on Mute spoken replies during calls to hold replies" : replies.holdDuringCalls
            ? "Do not keep spoken replies that arrive during a call" : "Keep spoken replies that arrive during a call to play after it"}
        onChange={checked => setReply({ holdDuringCalls: checked })} />
    </div>
    {macListener && <p className="settings-hint">Install better Apple voices in {appleSettings}. Mission Control cannot download them.</p>}
    {(error || sampleFailed) && <p role="alert" className="settings-error">{error ?? "The sample did not finish. Check the listener and try again."}</p>}
  </>;

  function sectionBody(id: SpokenRepliesSectionId): React.ReactNode {
    switch (id) {
      case "playback": return playbackSection;
      case "answers": return <Answers config={config} update={update} announcements={announcements} answerLength={answerLength} />;
      case "announcements": return <Announcements config={config} update={update} voice={voice} onOpenPlayback={() => choose("playback")} />;
      case "inbox": return <RepliesInInbox config={config} update={update} mutes={replyMutes ?? []} />;
      case "names": return <NamesAndCaptions config={config} update={update} announcements={announcements} overlay={overlay} />;
    }
  }

  return (
    <section className="settings-group voice-spoken-replies" aria-label="Spoken replies" data-anchor="voice/spoken-replies">
      <div className="spoken-replies-sections" role="tablist" aria-label="Spoken replies sections">
        {sections.map(section => (
          <Tooltip key={section.id} label={section.description}>
            <button
              ref={element => {
                if (element) tabRefs.current.set(section.id, element);
                else tabRefs.current.delete(section.id);
              }}
              id={`spoken-replies-tab-${section.id}`}
              type="button"
              role="tab"
              aria-selected={current.id === section.id}
              aria-controls={`spoken-replies-panel-${section.id}`}
              tabIndex={current.id === section.id ? 0 : -1}
              className={`spoken-replies-section${current.id === section.id ? " is-active" : ""}`}
              onClick={() => choose(section.id)}
              onKeyDown={onTabKey}
            >{section.label}</button>
          </Tooltip>
        ))}
      </div>
      <div className="spoken-replies-panel" role="tabpanel" id={`spoken-replies-panel-${current.id}`}
        aria-labelledby={`spoken-replies-tab-${current.id}`} aria-describedby="spoken-replies-section-desc">
        <p className="spoken-replies-lede" id="spoken-replies-section-desc">{current.description}</p>
        {sectionBody(current.id)}
      </div>
    </section>
  );
}
