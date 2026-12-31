import { dirname, join } from "node:path";
import { stateDir } from "../../shared/harness-runtime.mjs";
import { askAloudPossible, focusLinePossible, resolveSpeechVoice, type VoiceSpeechCatalog } from "@shared/voice-speech.ts";
import { speakerCallSign, SPEAKER_OVERLAY_FLAGS, VOICE_ANSWER_LENGTH_FLAG, VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { renderAnnouncement, VoiceSpeechManager, type AnnouncementJob, type VoiceSynthesizer } from "./speech.ts";
import { CallHoldQueue, databaseCallHoldStore, memoryCallHoldStore, type CallHoldStore, type HeldLinePlayer } from "./call-holds.ts";
import { VoiceConversationCoordinator, type ConversationPorts } from "./conversation.ts";
import { ConversationCapture, speechCaptureKey } from "./conversation-capture.ts";
import { listenerBlock } from "./conversation-listener.ts";
import { VOICE_CONVERSATION_FLAG } from "@shared/voice.ts";
import { speakerStore } from "./speakers.ts";
import { TranscriptPreview } from "./transcript.ts";
import { FormCaptures, type FormCaptureSubscriber, type FormDeadlineResult, type FormWake } from "./form-capture.ts";
import { WakePhrases, type KeptPhrase } from "./wake-phrases.ts";
import { CaptureGrants } from "./capture-grants.ts";
import { voiceProcessBirth } from "./process-birth.ts";
import { watchCaptureProcess } from "./capture-process.ts";
import { SpeechHolds } from "./speech-holds.ts";
import { announcementClaims, type AnnouncementClaims } from "./announcement-claims.ts";
import { randomInt, randomUUID } from "node:crypto";
import type { FeatureFlagId } from "@shared/feature-flags.ts";
import { VOICE_SPEECH_NEURAL_VOICES, type VoiceMicrophoneReading } from "@shared/voice-models.ts";
import {
  knownVoiceCapabilities,
  VOICE_FLAG,
  VOICE_FIRST_PREVIEW_HOLD_FLAG,
  VOICE_LOCAL_HOLDS_FLAG,
  VOICE_CARD_FILL_FLAG, VOICE_PREFIX_RECOVERY_FLAG,
  VOICE_FIRST_PREVIEW_VOICED_MS,
  VOICE_MODEL_STATE_NONE,
  VOICE_HELLO_LAPSE_MS,
  VOICE_LISTENER_PROTOCOL_MAJOR,
  VOICE_LISTENER_PROTOCOL_VERSION,
  VoiceListenerIdSchema,
  VOICE_SHELL_REPORT_LAPSE_MS,
  VOICE_DICTATION_HANDOFF_GRACE_MS,
  VOICE_POST_DICTATION_GRACE_MS,
  VOICE_HOLD_NOT_SENT_GRACE_MS,
  VOICE_MAX_HOLD_MS,
  VOICE_LEGACY_HOLD_MS,
  voiceMode,
  voiceCaptures,
  localHoldAllowed,
  awaitingVoiceHold,
  type VoiceListenerDirective, type ConversationFinish, type ConversationInterruption, type ConversationPlayback,
  voiceProtocolMajor,
  voiceStateOff,
  voiceUnavailableReasons,
  type VoiceBackend,
  type VoiceCapability,
  type VoiceCapabilities,
  transcriptTail, type TranscriptSample,
  type VoiceConfig,
  type VoiceHoldBlock,
  type VoiceInputDevice,
  type VoiceListenerHello,
  type VoiceModelState,
  type VoiceShellHolders,
  type VoiceShellReport,
  type VoiceState,
  type VoiceFormActivity,
  type VoiceFormCoverage,
} from "@shared/voice.ts";
import { namesSoundAlike, normalizeSpokenName, type SpokenName } from "@shared/voice-names.ts";
import { VOICE_CUSTOM_WORDS_FLAG, type VoiceListenerVocabulary } from "@shared/voice-custom-words.ts";
import { matchWakeWord, VOICE_WAKE_WORD_FLAG } from "@shared/voice-wake-word.ts";
import { featureEnabled, onFeatureFlagsChanged } from "../feature-flags/index.ts";
import { getVoiceConfig, onVoiceConfigChanged, setVoiceConfig } from "./config.ts";
import { voiceHostTimeUs } from "./host-clock.ts";
import { NeuralSynthesizer } from "./synthesizer.ts";
import { speechModelManager, voiceModelManager, type VoiceModelManager } from "./models.ts";

/** A dedicated push-to-talk hold that ended with no capture the daemon could accept. */
export interface VoiceHoldNotSent {
  reason: VoiceHoldBlock;
  holdMs: number;
  pressUs: number;
}

/** What the store reads. The defaults are the daemon's; a test hands in its own. */
export interface VoiceStateDeps {
  now(): number;
  hostNowUs?(): number;
  speechDirectory?: string;
  wallNow?(): number;
  speechBackend?: { neural(): VoiceSpeechCatalog["neural"]; model(): VoiceModelState; synthesizer: VoiceSynthesizer };
  /** The at-most-once owner for announcements; without it none is admitted. */
  announcementClaims?: AnnouncementClaims;
  /** Where lines held during a call are kept. Absent, they are kept in memory only. */
  callHolds?: CallHoldStore;
  /** Whether the operator muted a speaker (`session:<id>` or `resident:<id>`). Absent, none is. */
  speakerMuted?(sourceKey: string): boolean;
  enabled(id: FeatureFlagId): boolean;
  config(): VoiceConfig;
  saveHotkey?(chord: string): void;
  /** The speech model's state (contract H's manager). Absent, the model reads as nothing known. */
  model?(): VoiceModelState;
  /** Schedules the recompute that publishes a lapse. Unref'd, so it never holds the process. */
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

/** The End-of-speech delay while a message counts down, so that a spoken “cancel” is quick. */
const COUNTDOWN_END_OF_SPEECH_MS = 500;

type ReleasedHold = { revision: string; pressedAtUs: number; at: number };

export function withinReleasedHold(timeUs: number, release: ReleasedHold): boolean {
  return timeUs >= release.pressedAtUs && timeUs < release.at * 1000;
}

type UtteranceDisposition =
  | { kind: "rejected" | "while-speaking" | "current" | "cut-off" }
  | { kind: "held"; revision: string }
  | { kind: "cutoff"; release: ReleasedHold }
  | { kind: "released"; release: ReleasedHold; allowRetry?: () => void };

export type VoiceHelloResult =
  | { ok: true; protocol: string; captureOffset?: number }
  | { ok: false; error: "unsupported_protocol" | "listener_in_use" | "invalid_listener_id" | "backend_not_selected" | "listener_exited" | "launch_unavailable"; reason: string; protocol: string };

const SPEECH_PLAYBACK_OFF: VoiceCapability = { available: false, code: "speech_playback_off", reason: "Spoken replies are off." };

/** Older peers use the limit negotiated in hello and receive no duration directive. */
function supportsConfiguredCapture(hello: VoiceListenerHello | null | undefined) {
  return hello?.backend === "fluidaudio" && hello.configurableCapture && Number(hello.version.split(".")[1]) >= 2;
}

function speechListenerBlock(hello: VoiceListenerHello | null, supervised: boolean, hasSystemVoice: boolean): VoiceCapability | null {
  if (!hello) return { available: false, reason: "No listener is running." };
  if (hello.speech && !supervised) return { available: false, reason: "this listener was not started by a supervisor" };
  if (!hello.speech?.audio && !hasSystemVoice) {
    return { available: false, code: "speech_playback_unsupported", reason: "This listener cannot play speech." };
  }
  return null;
}

/**
 * The daemon's voice state (contract B): computed from the flags, the voice config, the latest
 * listener hello and the latest shell report, and published to whoever subscribes.
 *
 * Readings and shortcut trials are transient. Only a confirmed shortcut edit is saved.
 * Microphone grants outlive a daemon restart. A hello counts for `VOICE_HELLO_LAPSE_MS` and a shell report for
 * `VOICE_SHELL_REPORT_LAPSE_MS`; a timer set at the next lapse publishes the change a lapse
 * makes, so a listener that stops sending turns the mode to `unavailable` with no request.
 */

/**
 * The custom words a listener favors while it decodes: only to a listener whose hello says it
 * can, only while the preview is on, and never an empty list. Only the spellings travel.
 */
function listenerVocabulary(hello: VoiceListenerHello | undefined, words: VoiceConfig["customWords"], enabled: boolean): VoiceListenerVocabulary | undefined {
  if (!enabled || !hello?.boostsVocabulary || words.length === 0) return undefined;
  return words.map(({ word, heardAs, boost }) => ({ word, heardAs: [...heardAs], boost }));
}

/**
 * What decides what a call does to spoken lines: `mute` is "Mute spoken replies during calls" and
 * `hold` is "Hold muted replies for after the call", which only counts while muting is on.
 */
interface HoldInputs { call: boolean; voice: boolean; preview: boolean; mute: boolean; hold: boolean }
/** Whether a detected call silences every spoken line. The setting alone decides it; no preview gates it. */
const muteRuleMet = (inputs: HoldInputs) => inputs.call && inputs.mute;
/** Whether the lines a call silences are kept for after it. */
const holdRuleMet = (inputs: HoldInputs) => inputs.voice && inputs.preview && inputs.mute && inputs.hold && inputs.call;

/**
 * Who each spoken name reaches, by normalized name: the agent keys a message addressed to it can go to.
 * A hold binds to this. `key` encodes it canonically, so two bindings compare by value.
 */
interface RosterBinding { readonly owners: ReadonlyMap<string, ReadonlySet<string>>; readonly key: string }

function bindingOf(owners: ReadonlyMap<string, ReadonlySet<string>>): RosterBinding {
  return { owners, key: JSON.stringify([...owners.keys()].sort().map(name => [name, [...owners.get(name)!].sort()])) };
}

function sameBinding(a: RosterBinding | undefined, b: RosterBinding | undefined): boolean {
  return a?.key === b?.key;
}

/**
 * Who each spoken name on `roster` reaches now: a name shared by several entries reaches its running
 * ones, the ones the router uses, or every entry when none runs. A hold binds to this, so the running
 * entry switching to another agent is a rebound.
 */
function rosterBinding(roster: readonly SpokenName[]): RosterBinding {
  const byName = new Map<string, SpokenName[]>();
  for (const entry of roster) {
    const spoken = normalizeSpokenName(entry.name);
    byName.set(spoken, [...(byName.get(spoken) ?? []), entry]);
  }
  const owners = new Map<string, Set<string>>();
  for (const [spoken, entries] of byName) {
    const running = entries.filter(entry => entry.state === "running");
    owners.set(spoken, new Set((running.length ? running : entries).map(entry => entry.key)));
  }
  return bindingOf(owners);
}

/**
 * `anchor` with every name it lacks that `after` has, under its owners there: a name that first
 * appears during a hold is one the hold may address, so it is bound from then on. Names that left
 * stay, so another agent taking one later is a rebound too.
 */
function rosterWithNewNames(anchor: RosterBinding, after: RosterBinding): RosterBinding {
  const added = [...after.owners].filter(([name]) => !anchor.owners.has(name));
  return added.length ? bindingOf(new Map([...anchor.owners, ...added])) : anchor;
}

/**
 * Whether a spoken name bound in `before` now reaches an agent it did not reach there. A name that
 * only appeared or left, or one that lost some of its owners, is not: every agent it can reach now
 * was one it could reach before, and delivery routes against the roster it finds. A new name that
 * sounds like a bound one is, when it reaches an agent that bound name did not: the router prefers
 * an exact name to one that only sounds like it. So is a bound name leaving while a name that sounds
 * like it stays and reaches another agent: an address to the one that left now reaches that agent.
 */
function rosterRebound(before: RosterBinding, after: RosterBinding): boolean {
  const reachesNew = (now: ReadonlySet<string>, bound: ReadonlySet<string>) => [...now].some(key => !bound.has(key));
  for (const [name, keys] of before.owners) {
    const current = after.owners.get(name);
    if (current && reachesNew(current, keys)) return true;
  }
  // A new exact "Steven" takes "Steven, ..." from the Steve it reached by sound when the words were
  // spoken, unless Steven is that same agent, renamed.
  for (const [name, keys] of after.owners) {
    if (before.owners.has(name)) continue;
    for (const [known, bound] of before.owners) if (namesSoundAlike(known, name) && reachesNew(keys, bound)) return true;
  }
  // An exact "Steve" that leaves while a Steven stays: "Steve, ..." now reaches Steven by sound.
  for (const [known, bound] of before.owners) {
    if (after.owners.has(known)) continue;
    for (const [name, keys] of after.owners) if (namesSoundAlike(known, name) && reachesNew(keys, bound)) return true;
  }
  return false;
}

/**
 * A served grant, or a held press's revision, the daemon withdrew or replaced, and why. `held` is the
 * revision of the hold it took away, when one was down or still had to post.
 */
interface VoiceGrantChange {
  from: string; held?: string; to?: string; changed: string; revision: string; press: number | null;
  /** When the daemon withdrew `from` (host µs), and, for a direct grant, when it was first served. */
  atUs?: number; servedUs?: number;
  /** When this was recorded (`deps.now`): it counts for `holdPostWindowMs` from then. */
  at: number;
  /** Withdrawn after its key-up, while it was still decoding or posting, rather than while held. */
  released?: true;
  /**
   * Its key-up (host ms), for a release, or for a daemon-directed revision replaced while held whose key
   * came up later: the listener still ends that capture there, not at its next poll.
   */
  releaseAt?: number;
}

const MAX_SERVED_LOCAL_GRANTS = 8;

/**
 * An Always-on capture grant withdrawn only because a spoken reply took the speaker. The microphone
 * closes, but a phrase that was already over is the operator's own and may still be decoding or posting.
 */
interface RepliedOverGrant {
  readonly captureRevision: string;
  /** The last timing edit served under it (`resolveCaptureRevision`). */
  readonly timingRevision: number;
  readonly ownerId: string;
  readonly issuedAt: number;
  /** Host µs, when the listener reports form activity. */
  readonly issuedHostUs?: number;
  /** Host µs. Speech that ended later may run into the reply, so it is never delivered. */
  readonly withdrawnAtUs: number;
  readonly binding: RosterBinding;
  /** The run each agent had when the reply started, by agent key. */
  readonly runs: ReadonlyMap<string, AgentRun>;
}

type AgentRun = Pick<SpokenName, "taskId" | "sessionId">;

/**
 * Whether an agent now has another run in place of the one in `before`. Always-on speech is meant for
 * the run that was there. An idle agent starting one is not a replacement, and neither is a run ending.
 */
function runReplaced(before: ReadonlyMap<string, AgentRun>, roster: readonly SpokenName[]): boolean {
  const differs = (was: string | null, now: string | null) => was !== null && now !== null && was !== now;
  return roster.some(({ key, taskId, sessionId }) => {
    const was = before.get(key);
    return was !== undefined && (differs(was.taskId, taskId) || differs(was.sessionId, sessionId));
  });
}

const MAX_REPLIED_OVER_GRANTS = 8;
/** How long a finished phrase can take to decode and post, retries included. */
const REPLIED_OVER_GRANT_US = 60_000_000;

function repliedOverGrantLive(grant: RepliedOverGrant, nowUs: number): boolean {
  return nowUs - grant.withdrawnAtUs < REPLIED_OVER_GRANT_US;
}

/** Timing edits share one grant, and an older listener submits the poll revision `<grant>:<edit>`. */
function sharesCaptureGrant(submitted: string, grant: string, timingRevision: number): boolean {
  if (submitted === grant) return true;
  const index = Number(submitted.slice(grant.length + 1));
  return submitted === `${grant}:${index}` && Number.isSafeInteger(index) && index >= 0 && index <= timingRevision;
}

/**
 * A served Direct push-to-talk grant retained in a small rolling window across safe operational
 * rotations (such as spoken-reply handoff, transient session/mode changes, or an unpolled replacement
 * grant) so already-released `draining` holds still validate against their original grant bounds.
 */
interface ServedLocalGrant {
  readonly grant: string;
  readonly session: string;
  readonly ownerId: string;
  readonly grantFromUs: number;
  readonly issuedAt: number;
  readonly holdLimitMs: number;
  /** Host µs when this grant stopped being the active `localHold.grant`; undefined while active. */
  withdrawnAtUs?: number;
  /** Roster binding frozen when this grant retired so a later name rebound evicts only this grant. */
  rosterBinding?: RosterBinding;
}

export class VoiceStateStore {
  private recorder?: string;
  private hotkeyTrial?: { id: string; chord: string; previous: string | null; requestedAtUs: number; expiresAt: number };

  proposeHotkey(chord: string | null) {
    const previous = this.deps.config().hotkey;
    this.hotkeyTrial = chord && chord !== previous ? {
      id: randomUUID(), chord, previous, requestedAtUs: this.hostNowUs(), expiresAt: this.deps.now() + VOICE_SHELL_REPORT_LAPSE_MS,
    } : undefined;
    this.publish();
  }

  beginHotkeyRecording() {
    if (this.recorder || !this.deps.enabled(VOICE_FLAG)) return;
    this.hotkeyTrial = undefined;
    const id = this.recorder = randomUUID();
    this.publish();
    return { id, end: () => {
      if (this.recorder !== id) return;
      this.recorder = undefined;
      this.publish();
    } };
  }
  private readonly source = randomUUID();
  private pushToTalkSession?: string;
  private lastMode: VoiceState["mode"] = "off";
  private modeRevision = 0;
  private lastOverlayCaptions?: boolean;
  private overlaySettingsRevision = 0;
  private speakerMuteRevision?: string;

  speakerMuteChanged() {
    this.speakerMuteRevision = randomUUID();
    this.publish();
  }
  private hello: { at: number; ownerId: string | null; speechInstance?: string; captureProof?: { pid: number; offset: number }; hello: VoiceListenerHello; formActivity: boolean } | null = null;
  /** The latest hello refused for its protocol version, which the `listener` capability names. */
  private refused: { at: number; reason: string } | null = null;
  private report: { at: number; keyChangedHostUs: number | null; report: VoiceShellReport } | null = null;
  private lastReportHostUs = -1;
  private lastPhysicalKeyHostUs = -1;
  /**
   * The last microphone permission each source reported, kept past its lapse: whether macOS
   * allows the microphone does not change because a listener stopped, and the Setup row reads it.
   * See `microphoneReading` for how a lapsed denial gives way.
   */
  private microphone: Partial<Record<VoiceMicrophoneReading["source"], { at: number; reading: VoiceMicrophoneReading }>> = {};
  private readonly listeners = new Set<(state: VoiceState) => void>();
  private lastDirective?: {
    pushToTalkSession?: string; issuedAt?: number; issuedHostUs?: number; holderRevision: string;
    speechKey: string; directive: VoiceListenerDirective; recipients: string; binding: RosterBinding; mode: VoiceState["mode"]; granted: boolean; press: number | null;
    leadIn?: { job: string; from: string; issuedUs: number; issuedAt: number };
  };
  private cancelWindowOpen = false;
  /** When the last countdown ended, on the listener's clock. */
  private cancelWindowClosedUs = -1;
  private resolvingOpen = false;
  /** When the longest running countdown ends. Only Always-on bounds its wait by this. */
  private cancelWindowUntil = 0;
  private cancelWindowExpiry: unknown;
  /** Brief grace after push-to-talk dictation settles before queued announcements hand off. */
  private postDictationGraceUntil = 0;
  private postDictationGraceExpiry?: unknown;
  private timingRevision = 0;
  private releases = new Map<string, { issuedAt?: number; pressedAtUs: number; releasedAtUs: number; at: number; retryUtteranceId?: string; pendingAt?: number }>();
  private releaseDrainExpiry?: unknown;
  // Physical presses in this session's direct-capture interval must stay on the pipe
  // even if their shell reports arrive after the grant changes.
  private directCapture?: { session: string; firstServedUs: number; grantFromUs: number; throughUs?: number };
  /** Bounded rolling window of recently served Direct push-to-talk grants for draining releases. */
  private servedLocalGrants: ServedLocalGrant[] = [];
  /** Always-on grants a spoken reply ended, while a phrase finished under one can still post. */
  private repliedOverGrants: RepliedOverGrant[] = [];
  private lastLocalReleaseUs = -1;
  /**
   * A talk-key press that stopped a spoken reply. Once the speaker is free it is armed as a direct
   * hold although it predates the grant, so the press is recorded instead of lost.
   */
  private interruptedPress?: { session?: string; press: number };
  private clippedRetryRevision?: string;
  private localKeyHistory: number[] = [];
  private discardedKeyThrough = -1;
  private latestRelease?: string;
  /** What the capture owner last reported of dictation it has not posted yet, and since when. */
  private dictation?: { owner: string; open: number; speech: number; since: number; seq?: number };
  /**
   * Why the directive last computed authorizes no capture. Read only while a dedicated hold is down,
   * where it means the listener cannot deliver this press however long the key stays down.
   */
  private captureBlock?: VoiceHoldBlock;
  /**
   * Every withdrawal of a served grant or a held revision, oldest first, for as long as a hold captured
   * under it can still post (`holdPostWindowMs`). One record answers every question asked of it: the
   * cause on a log line, the direct grant whose served interval (`servedUs` to `atUs`) covers a key-down
   * reported late, whether a late post is a push-to-talk hold and why it was refused, and which
   * released holds the listener keeps decoding. A later directive change must not make an earlier
   * hold's words unrecognizable before they post.
   */
  private withdrawals: VoiceGrantChange[] = [];
  /** Held revisions whose post waits for the shell's key state, with how many posts wait for each. */
  private readonly pinnedWithdrawals = new Map<string, number>();
  /**
   * The latest moment (Unix ms, the clock of an utterance's `capturedAt`) the store found Voice muted or
   * off. Speech that began by then was spoken before the operator asked to stop listening, so a post of
   * it that arrives later, even after listening resumed, keeps no words.
   */
  private stoppedListeningAt?: number;
  /**
   * The binding a hold now down, or released and still deliverable, was spoken
   * against. A spoken name rebound relative to it withdraws the hold, however many roster changes
   * that took; undefined while no hold is outstanding.
   */
  private holdRoster?: RosterBinding;
  /** The binding at the latest recompute, early returns included: a step to it can be a rebound too. */
  private previousBinding?: RosterBinding;
  /** When each name in `holdRoster` that is no longer on the roster left it (normalized name, `deps.now`). */
  private readonly departedNames = new Map<string, number>();
  /** The dedicated hold the desktop reports down that the daemon authorizes no capture for, and why. */
  private holdBlock?: { press: number; reason: VoiceHoldBlock };
  /** Holds that ended without a capture the daemon could accept, awaiting the listener's own outcome. */
  private unheardHolds: Array<{ press: number; reason: VoiceHoldBlock; holdMs: number; endedAt: number; timer: unknown }> = [];
  /** Host time of the listener's latest outcome that names no direct hold: a posted utterance or a drop report. */
  private lastListenerOutcomeUs = -1;
  /** Direct presses the listener has reported an outcome for, by the press in their `grant:press` revision. */
  private accountedPresses = new Set<number>();
  /** The press the desktop reports it could not hand to the listener's private hold pipe. */
  private undeliveredPress?: number;
  private readonly holdNotSentListeners = new Set<(event: VoiceHoldNotSent) => void>();
  private dictationExpiry?: ReturnType<typeof setTimeout>;
  // Heartbeat expiry transfers the lease but cannot close a previous owner's microphone.
  private grants?: CaptureGrants;
  private get captureGrants() { return this.grants ??= new CaptureGrants(this.speechDirectory); }
  private timer: unknown = null;
  /** Where the roster comes from: the daemon's name registry, once it is wired. */
  private rosterSource: (() => readonly SpokenName[]) | null = null;

  private manager?: VoiceSpeechManager;
  private playbackOff = false;
  /** Whether the last publication was holding lines for a call, so each start and end is seen once. */
  private holdingCall = false;
  /** When the hold in force began, for the line that says it ended. */
  private holdSince = 0;
  /** Whether the last publication was silencing speech for a call, so each start and end is seen once. */
  private mutingCall = false;
  /** When the mute in force began, for the line that says it ended. */
  private muteSince = 0;
  /**
   * Every reading of who holds the microphone the daemon has, from a shell report or a holders message, in the
   * order the shell sampled them (never the order they arrived), each marked when it came from a failing scan.
   * A call reads the samples inside it: from the report that started it to its own end.
   */
  private holderSamples: { apps: string[]; sampledUs: number; unconfirmed: boolean }[] = [];
  /**
   * The newest identified reading pushed out of `holderSamples`, so a call that outlasts the 32 it keeps (a long
   * run of unresolved readings after a named one) still has its last identified holder for its end lines. One
   * entry, so it is bounded; a later call never reads it, because its start is after that sample.
   */
  private evictedHolder: { apps: string[]; sampledUs: number } | undefined;
  /** Where the call in force began on the shell's clock: the sample time of the report that started it. */
  private callFloorUs: number | undefined;
  /** The sample time of the latest accepted report: its own, or the daemon's reading when it carried none. */
  private reportSampleUs: number | undefined;
  /** What decided the hold at the last publication, so the next change can say which condition moved. */
  private holdConditions: HoldInputs | null = null;
  private held?: CallHoldQueue;
  /** The speech job playing a held line, so Stop can end it. */
  private heldJob?: string;
  /** Inside `publish`: a held-list change publishes again once this one ends, never in the middle of it. */
  private publishing = false;
  private republish = false;
  private get speechDirectory() { return this.deps.speechDirectory ?? join(stateDir(), "voice"); }

  /** An authenticated drain request can be the first request after restarting with Voice off. */
  disabledSpeech(): VoiceSpeechManager | undefined {
    if (!this.manager && !new SpeechHolds(this.speechDirectory).hasRecoveryEvidence()) return;
    const manager = this.speech;
    manager.setEnabled(false);
    return manager;
  }

  warmForAsk(): void {
    const state = this.state();
    if (state.speech.voice?.engine === "neural" && askAloudPossible(this.deps.config(), state)) {
      this.deps.speechBackend?.synthesizer.warm();
    }
  }

  conversation?: VoiceConversationCoordinator;
  private automaticCall?: ConversationCapture;
  private resumedGrant?: string;

  private qualifiedRoute() {
    const hello = this.liveHello()?.hello;
    const capability = hello?.interruption;
    return supportsConfiguredCapture(hello) && hello?.reportsSpeechOnset && capability?.method === "near-end-v1" &&
      capability.inputDevice === this.deps.config().inputDevice ? capability.route : undefined;
  }

  conversationListener() {
    const listener = this.liveHello();
    const route = this.deps.config().listeningMode === "always-on" ? this.qualifiedRoute() : undefined;
    return listener?.ownerId && listener.speechInstance ? JSON.stringify([listener.ownerId, listener.speechInstance, route]) : null;
  }

  connectConversation(ports: Pick<ConversationPorts, "registry" | "operatorName" | "submit" | "retract" | "questions">) {
    // Route construction only wires ports. Listener and shortcut reports publish availability.
    this.conversation?.dispose();
    this.conversation = new VoiceConversationCoordinator({
      ...ports, state: () => this.state(), listener: () => this.conversationListener(),
      config: this.deps.config,
      // Dictation includes holds still decoding or posting. Unsettled key-up release records
      // also hold back replies for a bounded grace when a dictation report was missed; settled
      // release records outlive that work for validation. Playback still waits for the capture pause.
      busy: () => !!this.manager?.live || !!this.automaticCall?.open || this.dictationOpen() ||
        this.pendingReleaseOpen() || this.state().mode === "push-to-talk",
      unavailable: id => this.replyPlayUnavailable(id), hostNowUs: () => this.hostNowUs(),
      publish: () => this.publish(), speech: () => this.speech,
    });
  }

  get speech(): VoiceSpeechManager {
    return this.manager ??= new VoiceSpeechManager({
      directory: this.speechDirectory,
      now: this.deps.now, wallNow: this.deps.wallNow, setTimer: this.deps.setTimer, clearTimer: this.deps.clearTimer,
      synthesizer: this.deps.speechBackend?.synthesizer,
      speechSpeed: () => 1 + this.deps.config().speech.speedIncrease / 100,
      claims: this.deps.announcementClaims,
      conversation: () => this.conversation?.current?.generation,
      // Holding the talk key defers an announcement; release (the next publish) starts it.
      holdAnnouncements: () => this.state().mode === "push-to-talk" || !!this.automaticCall?.open,
      callDetected: () => this.callActive(),
      // Any spoken line waits while the listener still holds dictation it has not posted, while
      // routing is resolving a card, and while a message counts down: playback would close the
      // microphone and retire its grant, so a spoken Cancel could neither be heard nor proved
      // absent. Queued spoken replies also wait through the brief post-dictation grace window
      // after push-to-talk dictation settles with no Cancel window or resolution active. Always-on
      // speech holds a line back too, for a bounded time the line itself counts.
      dictation: () => {
        const countdown = this.countdownOpen() || (!this.automaticCall && this.resolvingOpen);
        const dictation = this.dictationOpen();
        const pendingRelease = this.pendingReleaseOpen();
        const activeDictation = this.state().mode === "push-to-talk" || dictation || pendingRelease;
        return {
          open: dictation || pendingRelease || countdown,
          draining: this.releases.size,
          openCount: this.dictation?.open ?? 0,
          countdown,
          speechCount: this.automaticSpeechOpen(),
          postDictationGrace: this.postDictationGraceOpen(),
          activeDictation,
          maxCreditMs: this.dictationWaitMs(),
        };
      },
      // "Always say the agent's call sign": the name the roster knows the speaker by, or nothing.
      callSign: speaker => this.deps.config().spokenReplies.sayCallSign ? speakerCallSign(speaker, this.rosterSource?.() ?? []) : null,
      divert: announcement => !announcement.conversation && this.holdingForCall() && this.holdLine(announcement),
      target: (purpose, voice) => {
        // A call that mutes silences every spoken line, Mission Control's own included: nothing plays until it ends.
        if (this.mutingForCall()) return null;
        const state = this.state();
        const instance = this.liveHello()?.speechInstance;
        if (purpose === "announcement" || purpose === "reply") {
          return instance && voice?.engine === "neural" && this.speakerUnavailable(voice.id, state) === null
            ? { instance, voice, parts: this.speechParts() } : null;
        }
        if (!instance || !state.speech.voice || (purpose === "ask" && !askAloudPossible(this.deps.config(), state))) return null;
        // Checked again once the audio is prepared: turning playback off or a call that starts meanwhile silences it.
        if (purpose === "confirmation" && !focusLinePossible(this.deps.config(), state, this.mutingForCall())) return null;
        return { instance, voice: state.speech.voice };
      },
      changed: () => this.publish(),
    });
  }

  constructor(private readonly deps: VoiceStateDeps) {}

  /**
   * Whether the live speech listener plays one job as ordered parts (`audioParts` in its hello).
   * A long spoken answer is offered only to such a listener; any other gets the brief takeaway.
   */
  speechParts(): boolean {
    return this.liveHello()?.hello.speech?.audioParts === true;
  }

  /**
   * Why no session or resident could speak an answer on this machine, or null when one could:
   * Voice on, Speak replies aloud on, a listener that can play audio and the Mission Control voices
   * downloaded. Mute, a call and a held talk key pass, so they do not count here: a line held for
   * a call still plays after it. An operator turn carries its spoken-reply request line only while
   * this is null (`operatorRequestsMarked`), so an install that cannot speak adds nothing to it.
   */
  spokenAnswersUnavailable(state = this.state()): string | null {
    if (state.mode === "off") return "Voice is off.";
    if (!this.deps.config().speech.playback) return SPEECH_PLAYBACK_OFF.reason;
    const failure = this.manager?.listenerFailure;
    if (failure) return failure.reason;
    const listener = this.liveHello();
    const blocked = speechListenerBlock(listener?.hello ?? null, !!listener?.speechInstance && this.speech.announced.has(listener.speechInstance), false);
    if (blocked) return blocked.reason;
    if (state.speech.model.status !== "ready") return "Mission Control voices are not downloaded.";
    return null;
  }

  /**
   * Why a session or resident's built-in voice cannot speak now, or null when it can. A speaker
   * never falls back to the global choice or a system voice: it stays silent until its own voice
   * is ready. A detected call silences it when "Mute spoken replies during calls" is on, whatever
   * auto-mute says, and does not touch it when that is off; microphone mute controls listening
   * only and does not block spoken playback.
   *
   * `queueDuringTalk` asks for a line that may wait instead of playing at once: holding the talk
   * key does not make the speaker unavailable then, and neither does a call that holds lines,
   * since the held list keeps the line for after the call.
   */
  speakerUnavailable(voiceId: string, state = this.state(), queueDuringTalk = false): string | null {
    if (state.mode === "off") return "Voice is off.";
    if (!this.deps.config().speech.playback) return SPEECH_PLAYBACK_OFF.reason;
    const failure = this.manager?.listenerFailure;
    if (failure) return failure.reason;
    const call = this.callRefusal(queueDuringTalk);
    if (call) return call;
    if (!queueDuringTalk && state.mode === "push-to-talk") return "You are holding the talk key.";
    const listener = this.liveHello();
    const blocked = speechListenerBlock(listener?.hello ?? null, !!listener?.speechInstance && this.speech.announced.has(listener.speechInstance), false);
    if (blocked) return blocked.reason;
    if (state.speech.model.status !== "ready") return "Mission Control voices are not downloaded.";
    if (!state.speech.catalog.neural.some(voice => voice.id === voiceId)) return "This voice is unavailable.";
    return null;
  }

  /**
   * Why the operator's Play of a stored Reply cannot start now, or null. Holding the talk key only
   * delays it, as for any line that may wait. A call that mutes refuses it even while calls hold
   * lines: the held list keeps lines a session or resident would have spoken, never the operator's
   * own replay. A call that does not mute leaves it alone, like any line.
   */
  replyPlayUnavailable(voiceId: string): string | null {
    return this.speakerUnavailable(voiceId, this.state(), true) ?? this.callRefusal();
  }

  /**
   * Why a detected call refuses a spoken line now, or null: the call gate of `speakerUnavailable`
   * alone. A call that does not mute refuses nothing. One that mutes refuses every line, except that
   * a line which may wait (`queueDuringTalk`) is accepted while the call also holds, since the held
   * list keeps it for after the call.
   */
  callRefusal(queueDuringTalk = false): string | null {
    return this.mutingForCall() && !(queueDuringTalk && this.holdingForCall())
      ? "A call is in progress and Mute spoken replies during calls is on." : null;
  }

  /** Whether the shell reports a call in progress now, as every spoken line checks it. */
  callDetected(): boolean {
    return this.callActive();
  }

  /**
   * Whether a detected call silences every spoken line now: the shell reports a call and Mute
   * spoken replies during calls is on. Off, a call changes nothing about what is spoken.
   */
  mutingForCall(): boolean {
    // Every spoken line and every published state asks this, so without a call it must not read the config or the flags.
    return this.callActive() && muteRuleMet(this.holdInputs());
  }

  /**
   * Whether a detected call holds spoken lines now: the Spoken inbox announcements preview, Mute
   * spoken replies during calls and Hold muted replies for after the call are on and the shell
   * reports a call. Nothing plays then, and every line a session or resident would speak goes to
   * the held list instead.
   */
  holdingForCall(): boolean {
    return this.callActive() && holdRuleMet(this.holdInputs());
  }

  /** The rule's inputs, read once, so the decision and the log's reason for a change can never read different ones. */
  private holdInputs(): HoldInputs {
    const { muteDuringCalls, holdDuringCalls } = this.deps.config().spokenReplies;
    return { voice: this.deps.enabled(VOICE_FLAG), preview: this.deps.enabled(VOICE_SPOKEN_REPLIES_FLAG),
      mute: muteDuringCalls, hold: holdDuringCalls, call: this.callActive() };
  }

  /** The lines held during calls: the one queue, read on first use. */
  get callHolds(): CallHoldQueue {
    return this.held ??= new CallHoldQueue({
      store: this.deps.callHolds ?? memoryCallHoldStore(),
      wallNow: this.deps.wallNow ?? Date.now,
      changed: () => {
        if (this.publishing) this.republish = true;
        else this.publish();
      },
      player: this.heldPlayer,
    });
  }

  private speakerName(announcement: AnnouncementJob): string {
    return speakerCallSign(announcement.speaker, this.rosterSource?.() ?? []) ?? announcement.speakerName ?? "An agent";
  }

  /**
   * Keep an announcement the call silenced, in the words it would have spoken. Only a line that
   * would have played now is kept: one its producer no longer wants (stale, speaker muted,
   * switched off) or one over the spoken-line budget is not, and nothing is while Speak replies
   * aloud is off. Microphone mute controls listening only and does not prevent holding replies
   * during a call. A replay of a held line is already held.
   */
  private holdLine(announcement: AnnouncementJob, alreadyDelivered = false): boolean {
    if (announcement.heldLineId) return true;
    if (!this.deps.config().speech.playback) return false;
    announcement.refreshPolicy?.();
    if (!announcement.valid(alreadyDelivered)) return false;
    const line = renderAnnouncement(announcement, this.speechParts());
    if (!line) return false;
    const name = this.speakerName(announcement);
    const proof = announcement.heldProof?.(line) ?? null;
    const held = this.callHolds.hold(
      { speaker: announcement.speaker, name, voiceId: announcement.voice.id,
        kind: announcement.kind, text: line.text, ...(line.level && { level: line.level }) },
      proof ?? undefined,
    );
    announcement.onHeld?.(held.id, this.callHolds.hasProof(held.id));
    return true;
  }

  /**
   * Plays a held line in its speaker's voice, as an interactive announcement under a fresh key, so
   * the at-most-once claim of the original line never refuses the operator's own Play.
   */
  private readonly heldPlayer: HeldLinePlayer = {
    play: (line, done) => {
      if (this.mutingForCall()) return "Wait for the call to end.";
      if (this.deps.speakerMuted?.(line.speaker)) return `${line.name} is muted. Unmute it to play its replies.`;
      const reason = this.speakerUnavailable(line.voiceId);
      if (reason) return reason;
      // A held line has only the version the operator saw, never a separate brief fallback.
      const canPlayParts = () => this.deps.enabled(VOICE_ANSWER_LENGTH_FLAG) && this.speechParts();
      if (line.level && !canPlayParts()) return "This reply needs Spoken answer length and a listener that plays long answers.";
      let ended = false;
      const job = this.speech.open("announcement", "", null, {
        eventKey: "held:" + line.id + ":" + randomUUID(), priority: "interactive", heldLineId: line.id,
        voice: { engine: "neural", id: line.voiceId }, speaker: line.speaker, speakerName: line.name, kind: line.kind,
        // Rechecked at every publication: a call that mutes, a source mute or the preview turning off stops it.
        valid: () => this.deps.enabled(VOICE_FLAG) && this.deps.enabled(VOICE_SPOKEN_REPLIES_FLAG) &&
          this.deps.config().speech.playback && !this.mutingForCall() && !this.deps.speakerMuted?.(line.speaker) &&
          (!line.level || canPlayParts()) && this.callHolds.has(line.id),
        render: () => line.text,
        budget: () => line.level ?? null,
        settled: outcome => {
          ended = true;
          done(outcome === "finished" ? "finished" : outcome === "failed" || outcome === "timed-out" ? "failed" : "stopped");
        },
      });
      if (!job) return ended ? null : "Another line is playing. Try again when it ends.";
      this.heldJob = job.id;
      return null;
    },
    stop: () => {
      if (this.heldJob) this.manager?.stop(this.heldJob);
      this.heldJob = undefined;
    },
  };

  /** Whether the last publication saw a call, and since when, so each start and end is logged once. */
  private callLogged: { since: number } | null = null;

  /**
   * One line when a call is first seen and one when it ends: whether lines are being held, whether the
   * shell's detection was healthy (a failing query keeps its last reading), who held the microphone,
   * and for how long. `unread` at the end is the list's real unread count then, whether or not lines
   * were held when the call began. Never a word of any line.
   */
  private logCall(inputs: HoldInputs, muting: boolean, holding: boolean): void {
    const now = this.deps.now();
    if (inputs.call && !this.callLogged) {
      this.callLogged = { since: now };
      const detection = this.report?.report.capabilities["call-detection"];
      // `mute` and `hold` are the settings' own values as the rule reads them; `muting` and `holding` are what they decided.
      console.warn(`[voice] call detected muting=${muting ? "yes" : "no"} holding=${holding ? "yes" : "no"} ` +
        `muteSetting=${inputs.mute ? "on" : "off"} holdSetting=${inputs.hold ? "on" : "off"} ` +
        `autoMute=${this.deps.config().autoMuteDuringCalls ? "on" : "off"} ` +
        `detection=${detection?.available === false ? "failing" : "ok"} ${this.holderFields(true)}`);
    } else if (!inputs.call && this.callLogged) {
      // A report that still says a call but has lapsed ended it here, not at the shell.
      this.logCallCleared(now, this.report?.report.callActive ? "shell-report-lapsed" : "shell-reported");
    }
  }

  private logCallCleared(now: number, reason: "shell-report-lapsed" | "shell-reported", boundaryUs?: number): void {
    if (!this.callLogged) return;
    const { since } = this.callLogged;
    this.callLogged = null;
    console.warn(`[voice] call cleared durationMs=${Math.round(now - since)} unread=${this.callHolds.summary().unread} ` +
      `reason=${reason} apps=${this.appsLast(boundaryUs)}`);
  }

  /** Names each condition that moved since the last publication, so a log line can say which setting caused it. */
  private changedConditions(now: HoldInputs): string {
    const before = this.holdConditions;
    // `startup` is the first publication; `other` is a change while none of the rule's inputs did.
    if (!before) return "startup";
    const labels = { call: ["call-started", "call-ended"], voice: ["voice-on", "voice-off"],
      preview: ["preview-on", "preview-off"], mute: ["mute-on", "mute-off"], hold: ["hold-on", "hold-off"] } as const;
    return (Object.keys(labels) as (keyof typeof labels)[])
      .filter(key => before[key] !== now[key]).map(key => labels[key][now[key] ? 0 : 1]).join("+") || "other";
  }

  /**
   * One line when a call starts silencing every spoken line and one when that ends, whatever the
   * call itself did: the mute can start after the call (Mute spoken replies during calls turns on
   * mid-call) or end before it (it turns off, and the next line plays). `reason` names every
   * condition that moved, `mute-on` and `mute-off` being that setting. Never a word of any line.
   */
  private logMute(muting: boolean, now: HoldInputs): void {
    const at = this.deps.now();
    const reason = this.changedConditions(now);
    if (muting) {
      this.muteSince = at;
      console.warn(`[voice] call mute started reason=${reason} setting=${now.mute ? "on" : "off"} preview=${now.preview ? "on" : "off"}`);
    } else {
      console.warn(`[voice] call mute ended reason=${reason} durationMs=${Math.round(at - this.muteSince)} setting=${now.mute ? "on" : "off"} preview=${now.preview ? "on" : "off"}`);
    }
  }

  /**
   * One line when lines start being held and one when that ends, whatever the call itself did: a
   * hold can start after the call (the setting or the preview turns on mid-call) or end before it.
   * `reason` names every condition that changed since the last publication (`call-ended`,
   * `mute-off`, `hold-off`, `preview-off`, `voice-off` and their opposites), `startup` when none did.
   * `unread` is what the list holds at that moment. Never a word of any line.
   */
  private logHold(holding: boolean, now: HoldInputs): void {
    const at = this.deps.now();
    const reason = this.changedConditions(now);
    if (holding) {
      this.holdSince = at;
      console.warn(`[voice] call hold started reason=${reason} unread=${this.callHolds.summary().unread} ${this.holderFields(now.call)}`);
    } else {
      // While the call goes on the current holder is the answer; once it has ended, the last one.
      console.warn(`[voice] call hold ended reason=${reason} durationMs=${Math.round(at - this.holdSince)} ` +
        `unread=${this.callHolds.summary().unread} ${this.holderFields(now.call)}`);
    }
  }

  /**
   * Who holds the microphone, from the shell's holders-only message. It is a reading like any other, kept
   * with the rest in sample order, even when it arrives before the report that starts the call or after the
   * report that ended one: which call it belongs to is decided by when the shell sampled it, never by when it
   * arrived. One older than the report lapse is dropped. It touches no report and starts no call, so it cannot
   * renew a call's freshness or lengthen a hold.
   */
  acceptShellHolders(update: VoiceShellHolders): void {
    const ageMs = (this.hostNowUs() - update.reportedAtHostUs) / 1000;
    if (ageMs < 0 || ageMs >= VOICE_SHELL_REPORT_LAPSE_MS) return;
    this.addHolderSample(update.callApps, update.reportedAtHostUs, false);
  }

  private addHolderSample(apps: readonly string[], sampledUs: number, unconfirmed: boolean): void {
    const samples = this.holderSamples;
    if (samples.some(sample => sample.sampledUs === sampledUs)) return;
    let at = samples.length;
    while (at > 0 && samples[at - 1]!.sampledUs > sampledUs) at--;
    samples.splice(at, 0, { apps: [...apps], sampledUs, unconfirmed });
    if (samples.length > 32) {
      const oldest = samples.shift()!;
      if (oldest.apps.length && oldest.sampledUs > (this.evictedHolder?.sampledUs ?? -Infinity)) {
        this.evictedHolder = { apps: oldest.apps, sampledUs: oldest.sampledUs };
      }
    }
  }

  /**
   * Who the shell says holds the microphone now: the latest sample inside the current call, `unknown` when it
   * names nobody, never an earlier call's. A sample from a failing scan is the shell's kept last reading, so
   * its names are marked `last-known:`; a holders message always comes from a successful scan and never is.
   */
  private appsNow(): string {
    if (!this.report?.report.callActive) return "unknown";
    const floor = this.callFloorUs ?? -Infinity;
    const latest = this.holderSamples.at(-1);
    if (!latest || latest.sampledUs < floor || !latest.apps.length) return "unknown";
    const names = latest.apps.join(",");
    return latest.unconfirmed ? "last-known:" + names : names;
  }

  /**
   * Who held it last during this call, for the lines that say it ended: the last identified sample from the
   * call's start up to the boundary, which is the report that ends it (or, for a lapse, the last report it
   * had). A holder the next call sent early, which reached the daemon first, is sampled after that boundary
   * and so never names the call that ended before it.
   */
  private appsLast(boundaryUs: number = this.reportSampleUs ?? Infinity): string {
    const floor = this.callFloorUs ?? -Infinity;
    for (let at = this.holderSamples.length - 1; at >= 0; at--) {
      const sample = this.holderSamples[at]!;
      if (sample.sampledUs > boundaryUs) continue;
      if (sample.sampledUs < floor) break;
      if (sample.apps.length) return sample.apps.join(",");
    }
    const evicted = this.evictedHolder;
    return evicted && evicted.sampledUs >= floor && evicted.sampledUs <= boundaryUs ? evicted.apps.join(",") : "unknown";
  }

  /**
   * The holder fields of a call-start or hold line. A holders message sampled after the latest report cannot be
   * told from one the next call sent while this call's report is still in flight (a delayed start or end), so
   * the line writes it as `unattached:` and writes beside it, as `confirmed=`, what the latest report itself
   * read: its names, `last-known:` followed by them when its microphone query was failing, `unknown` when it
   * named nobody. The next report covers the message, and later lines name it plainly. Once a call has ended
   * the line names the last identified holder inside it.
   */
  private holderFields(callOn: boolean): string {
    const latest = this.holderSamples.at(-1);
    const unattached = callOn && !!this.report?.report.callActive && !!latest &&
      latest.sampledUs > (this.reportSampleUs ?? Infinity);
    if (!unattached) return `apps=${callOn ? this.appsNow() : this.appsLast()}`;
    const named = latest.sampledUs >= (this.callFloorUs ?? -Infinity) && latest.apps.length;
    return `confirmed=${this.reportReading()} apps=${named ? "unattached:" + latest.apps.join(",") : "unknown"}`;
  }

  /** What the latest report itself read about the holder, never an earlier reading filling in for it. */
  private reportReading(): string {
    const reading = this.holderSamples.find(sample => sample.sampledUs === this.reportSampleUs);
    if (!reading?.apps.length) return "unknown";
    return (reading.unconfirmed ? "last-known:" : "") + reading.apps.join(",");
  }

  private callActive(): boolean {
    return !!this.report?.report.callActive && this.deps.now() - this.report.at < VOICE_SHELL_REPORT_LAPSE_MS;
  }

  hostNowUs(): number { return (this.deps.hostNowUs ?? voiceHostTimeUs)(); }

  /** Model lookup and hello must agree on which listeners the daemon can admit. */
  backendSelected(backend: VoiceBackend): boolean {
    const configured = this.deps.config().backend;
    return configured === "auto" || configured === backend;
  }

  private liveHello() {
    return this.hello && this.deps.now() - this.hello.at < VOICE_HELLO_LAPSE_MS ? this.hello : null;
  }

  /** A served direct grant has a lifetime witness independent of daemon request timing. */
  private retainedDirectListener() {
    const listener = this.hello;
    const last = this.lastDirective;
    if (!listener?.ownerId || !last?.directive.localHold || last.issuedAt === undefined ||
        last.pushToTalkSession !== this.pushToTalkSession || !this.deps.enabled(VOICE_LOCAL_HOLDS_FLAG) ||
        this.deps.config().listeningMode !== "push-to-talk") return null;
    const receipt = this.grants?.entries.get(listener.ownerId);
    if (listener.speechInstance && receipt?.instance === listener.speechInstance &&
        this.manager?.announced.has(listener.speechInstance)) return listener;
    return receipt?.watch && !receipt.watch.exited() ? listener : null;
  }

  private captureListener() {
    return this.liveHello() ?? this.retainedDirectListener();
  }

  private holdLimitMs() {
    return supportsConfiguredCapture(this.captureListener()?.hello) ? VOICE_MAX_HOLD_MS : VOICE_LEGACY_HOLD_MS;
  }

  ownsCapture(id: string | undefined): boolean {
    return id !== undefined && this.captureListener()?.ownerId === id;
  }

  private preview?: TranscriptPreview;

  private readonly formCaptures = new FormCaptures(() => this.hostNowUs(), (fn, ms) => this.schedule(fn, ms),
    timer => (this.deps.clearTimer ?? clearTimeout)(timer as NodeJS.Timeout), () => this.publish());

  get formCaptureActive() { return this.formCaptures.active; }

  subscribeFormCapture(receive: FormCaptureSubscriber) {
    return this.formCaptures.subscribe(receive);
  }

  formCaptureCapability(): "activity" | "final-only" | "unavailable" {
    if (this.conversation?.current) return "unavailable";
    const listener = this.captureListener();
    return listener?.ownerId && listener.hello.microphone === "granted"
      ? listener.formActivity ? "activity" : "final-only" : "unavailable";
  }

  formCaptureOwner() {
    return this.captureListener()?.ownerId ?? undefined;
  }

  private formCheckRevision() {
    if (!this.formCaptures.active || this.formCaptureCapability() !== "activity") return;
    const directive = this.directive();
    // A desktop key snapshot is not a guarantee about earlier physical edges still in transit.
    if (directive.capture && directive.captureRevision && this.lastDirective?.issuedHostUs !== undefined) return directive.captureRevision;
  }

  beginFormDeadlineCheck(deadlineUs: number, signal?: AbortSignal): Promise<FormDeadlineResult> {
    const revision = this.formCheckRevision();
    const owner = this.captureListener()?.ownerId;
    return owner && revision ? this.formCaptures.openCheck(owner, revision, deadlineUs, signal) : Promise.resolve({ kind: "unavailable" });
  }

  formCaptureDirective(owner: string | undefined, offer = false) {
    const stream = this.formCaptures.stream;
    if (!stream || !this.ownsCapture(owner) || this.formCaptureCapability() !== "activity") return;
    const check = this.formCaptures.pending(owner, this.formCheckRevision(), offer);
    return { stream, ...(check && { check }) };
  }

  acknowledgeFormCoverage(owner: string | undefined, report: VoiceFormCoverage) {
    return !!owner && this.ownsCapture(owner) && this.formCaptures.acknowledge(owner, this.formCheckRevision(), report);
  }

  private formRevision(submitted: string | undefined, directive = this.directive()) {
    return directive.captureRevision && this.resolveCaptureRevision(submitted, directive) === directive.revision
      ? directive.captureRevision
      : this.repliedOverGrant(this.captureListener()?.ownerId ?? undefined, submitted)?.captureRevision ?? submitted;
  }

  reportFormActivity(owner: string | undefined, submitted: string | undefined, sample: VoiceFormActivity) {
    if (!owner || !submitted || !this.ownsCapture(owner) || this.formCaptureCapability() !== "activity" ||
        this.formCaptures.stream !== sample.stream || sample.atUs > this.hostNowUs()) return false;
    const kind = this.speechCapture(submitted, sample.onsetUs, true);
    const repliedOver = kind ? undefined : this.repliedOverGrant(owner, submitted);
    if (repliedOver) {
      const { captureRevision, issuedHostUs, withdrawnAtUs } = repliedOver;
      if (sample.phase === "invalidated") {
        this.formCaptures.invalidateRevision(captureRevision, sample.onsetUs);
        return true;
      }
      // A refused report makes the listener withdraw the whole answer, so one still on its way when the
      // reply took the speaker is taken. A pause is dated after the quiet it reports, which can fall
      // later although the answer was over. Words or speech dated later belong to an answer cut off.
      if (issuedHostUs === undefined || sample.onsetUs < issuedHostUs || sample.onsetUs >= withdrawnAtUs ||
          (sample.phase !== "pause" && sample.atUs > withdrawnAtUs)) return false;
      // The reply already changed the mode, and only automatic speech is replied over.
      return this.formCaptures.report(owner, captureRevision, JSON.stringify([owner, captureRevision, sample.onsetUs]), false,
        ...this.wokenActivity(sample, captureRevision, this.wakeWordGate("finished")));
    }
    if (!kind) return false;
    const release = this.releasedCapture(submitted);
    // A pause or preview dated outside the press cannot be delivered after the release.
    if (release && !withinReleasedHold(sample.atUs, release)) return false;
    const issued = this.lastDirective?.issuedHostUs;
    const press = this.lastDirective?.press;
    if (!release && kind !== "direct" && (issued === undefined || sample.onsetUs < Math.max(issued, press ?? 0))) return false;
    const revision = this.formRevision(submitted)!;
    return this.formCaptures.report(owner, revision, JSON.stringify([owner, revision, sample.onsetUs]), kind !== "current",
      ...this.wokenActivity(sample, revision, kind === "current" ? this.wakeWordGate() : undefined));
  }

  /** A form report without the wake word it opened with, and whether it had one. `wakeWord` is undefined when none is needed. */
  private wokenActivity(sample: VoiceFormActivity, grant: string, wakeWord: string | undefined): [VoiceFormActivity, FormWake?] {
    if (wakeWord === undefined || sample.phase !== "words") return [sample];
    const match = matchWakeWord(sample.text, [], wakeWord);
    if (match.kind === "heard") return [{ ...sample, text: match.text }, "heard"];
    const kept = this.wakePhrases.continuesNear(grant, sample.onsetUs, COUNTDOWN_END_OF_SPEECH_MS * 1000);
    return kept ? [{ ...sample, text: `${kept.lead} ${sample.text}`.trim() }, "heard"] : [sample, "none"];
  }

  invalidateFormCapture(revision: string | undefined, onsetUs?: number) {
    if (this.formCaptures.active) this.formCaptures.invalidateRevision(this.formRevision(revision), onsetUs);
  }

  formCaptureId(owner: string | undefined, submitted: string | undefined, onset: number | string) {
    return JSON.stringify([owner, this.formRevision(submitted), onset]);
  }

  // Called only after the ordinary endpoint verifies the capture and (for a hold) the release.
  finishFormCapture(owner: string | undefined, submitted: string | undefined, onsetUs: number | undefined,
    utteranceId: string, text: string, release: ReleasedHold | undefined, formOnset?: string, wake?: FormWake) {
    if (!this.formCaptures.active || !owner || !this.ownsCapture(owner)) return false;
    if (formOnset !== undefined && this.formCaptureCapability() === "activity") {
      const parsed = Number(formOnset);
      if (String(parsed) === formOnset && Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= this.hostNowUs() &&
          (!release || withinReleasedHold(parsed, release))) onsetUs = parsed;
    }
    const revision = this.formRevision(submitted);
    const id = JSON.stringify([owner, revision, onsetUs ?? utteranceId]);
    return this.formCaptures.final(owner, revision, id, onsetUs, text, release !== undefined, this.formCaptureCapability() === "activity", wake);
  }

  private reconcileFormCaptures() {
    if (!this.formCaptures.active) return;
    const owner = this.captureListener()?.ownerId ?? undefined;
    this.formCaptures.reconcile(owner, (revision, onset) => {
      if (onset === undefined) return false;
      if (this.speechCapture(revision, onset, true) !== undefined) return true;
      // An answer finished before a reply took the speaker still fills its form when its words arrive.
      const grant = this.repliedOverGrant(owner, revision);
      return grant !== undefined && onset < grant.withdrawnAtUs;
    }, this.formCheckRevision());
  }

  private closedPreviewThroughUs = -1;

  private previewAllowed(preview: TranscriptPreview, directive: VoiceListenerDirective) {
    return preview.directPress === undefined
      ? directive.capture && preview.grant === (directive.captureRevision ?? directive.revision)
      : this.activeDirectPress(directive, preview.grant) === preview.directPress;
  }

  closeDirectPreview(owner: string | undefined, revision: string | undefined) {
    if (!this.ownsCapture(owner)) return false;
    const press = this.servedDirectPress(this.directive(), revision);
    if (press === undefined || press > this.hostNowUs()) return false;
    this.closedPreviewThroughUs = Math.max(this.closedPreviewThroughUs, press);
    if (this.preview?.directPress !== undefined && this.preview.directPress <= press) {
      this.preview = undefined;
      this.publish();
    }
    return true;
  }

  /**
   * The wake word while speech needs it, otherwise undefined: the only check of whether the gate
   * applies. A phrase still being spoken needs it only while the mode is listening. A finished phrase
   * may have waited out a spoken reply or a call, so it needs the word whatever the mode is now. A
   * phrase released from a held key never asks.
   */
  wakeWordGate(phrase: "speaking" | "finished" = "speaking"): string | undefined {
    const word = this.conversation?.current ? undefined : this.alwaysOnWakeWord();
    return word !== undefined && (phrase === "finished" || this.state().mode === "listening") ? word : undefined;
  }

  /**
   * The wake word an Always-on phrase needs with these settings, whatever voice is doing now, otherwise
   * undefined. For hints and typed voice practice, which must read the same while voice cannot listen.
   * Whether speech is gated is `wakeWordGate`.
   */
  alwaysOnWakeWord(): string | undefined {
    const config = this.deps.config();
    return this.deps.enabled(VOICE_FLAG) && this.deps.enabled(VOICE_WAKE_WORD_FLAG) && config.wakeWordRequired &&
      config.listeningMode === "always-on" ? config.wakeWord : undefined;
  }

  private readonly wakePhrases = new WakePhrases({
    nowUs: () => this.hostNowUs(),
    setTimer: (fn, ms) => this.schedule(() => this.changeWakePhrases(fn), ms),
    clearTimer: handle => (this.deps.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>)))(handle),
    capturing: grant => this.capturesUnder(grant),
  });

  /** Whether the listener still records under this grant. */
  private capturesUnder(grant: string | undefined): boolean {
    const directive = this.directive();
    return directive.capture && directive.captureRevision === grant;
  }

  private wakePhrase(owner: string | undefined, submitted: string | undefined, onsetUs: number) {
    return JSON.stringify([owner, this.formRevision(submitted), onsetUs]);
  }

  /**
   * The words after the wake word in a phrase still being spoken, or undefined while it is undecided.
   * `text` is everything heard so far; without it, the last words reported count. A phrase already open
   * whose latest words lost the wake word gives them back as they are.
   */
  hearWakeWord(wakeWord: string, owner: string | undefined, submitted: string | undefined, onsetUs: number, text?: string): string | undefined {
    const phrase = this.wakePhrase(owner, submitted, onsetUs);
    const known = this.wakePhrases.words(phrase);
    if (text === undefined) return known;
    const match = matchWakeWord(text, [], wakeWord);
    if (match.kind !== "heard" && known === undefined) return undefined;
    if (match.kind === "heard") this.wakePhrases.continues(phrase, true);
    const words = match.kind === "heard" ? match.text : text;
    this.changeWakePhrases(now => this.wakePhrases.open(phrase, words, now));
    return words;
  }

  /** Automatic speech began while the wake word is required. */
  startWakePhrase(owner: string | undefined, submitted: string | undefined, onsetUs: number) {
    this.changeWakePhrases(now => this.wakePhrases.start(this.wakePhrase(owner, submitted, onsetUs), onsetUs, now));
  }

  /** The phrase with the wake word that this unfinished one follows after a breath, if it follows one. */
  wakePhraseBefore(owner: string | undefined, submitted: string | undefined, onsetUs: number): KeptPhrase | undefined {
    return this.wakePhrases.continues(this.wakePhrase(owner, submitted, onsetUs));
  }

  /**
   * Keep a finished phrase that holds no message yet, when a countdown made the listener end it early. It
   * waits out what the operator's End-of-speech delay would have allowed, from its last word. False when it
   * did not end early or that time is over. `finish` ends it as if nothing had followed. It asks `current`
   * after any wait of its own whether that capture still runs. `discard` forgets it once it does not.
   */
  keepWakePhrase(owner: string | undefined, submitted: string | undefined, phrase: KeptPhrase & { afterUs: number; lastWordUs: number },
    finish: (current: () => boolean) => Promise<unknown>, discard: () => void): boolean {
    const { endOfSpeechMs } = this.deps.config();
    const early = this.cancelWindowOpen || this.cancelWindowClosedUs >= phrase.lastWordUs;
    if (!early || endOfSpeechMs <= COUNTDOWN_END_OF_SPEECH_MS || !this.ownsCapture(owner)) return false;
    const { lastWordUs, ...kept } = phrase;
    const grant = this.formRevision(submitted);
    const current = () => this.ownsCapture(owner) && this.wakeWordGate("finished") !== undefined && this.capturesUnder(grant);
    return this.changeWakePhrases(now => this.wakePhrases.keepFinished({ ...kept, grant, deadlineUs: lastWordUs + endOfSpeechMs * 1000,
      finish: () => finish(current), discard }, now));
  }

  /** Whether this utterance is a retry of a phrase that was kept. */
  keptWakePhrase(id: string): boolean {
    return this.wakePhrases.wasKept(id);
  }

  /** The kept phrase this one completes, or undefined. One that has the wake word itself completes nothing, and ends the kept one. */
  async continueWakePhrase(owner: string | undefined, submitted: string | undefined, onsetUs: number, id: string, text: string): Promise<KeptPhrase | undefined> {
    const wakeWord = this.wakeWordGate("finished");
    if (wakeWord === undefined) return;
    const kept = this.changeWakePhrases(now => this.wakePhrases.take(this.wakePhrase(owner, submitted, onsetUs), onsetUs, id, now));
    if (!kept || matchWakeWord(text, [], wakeWord).kind !== "heard") return kept;
    await this.wakePhrases.standAlone(kept, id);
    return undefined;
  }

  /** Publish when a change to the open phrases turns the indicator's `wakeWord.heard` on or off. */
  private changeWakePhrases<T>(change: (now: number) => T): T {
    const now = this.deps.now();
    const before = this.wakePhrases.heardUntil(now) !== null;
    const result = change(now);
    if (before !== (this.wakePhrases.heardUntil(now) !== null)) this.publish();
    return result;
  }

  finishWakePhrase(owner: string | undefined, submitted: string | undefined, onsetUs: number) {
    this.changeWakePhrases(now => this.wakePhrases.finish(this.wakePhrase(owner, submitted, onsetUs), now));
  }

  /**
   * What the live transcript may show of a report while the wake word is required, or undefined.
   * `cut`: the report may have lost the phrase's first words, so it cannot open one.
   */
  private wokenSample(wakeWord: string, owner: string, revision: string | undefined, sample: TranscriptSample, cut: boolean): TranscriptSample | undefined {
    if (sample.phase === "ready") return;
    const known = this.hearWakeWord(wakeWord, owner, revision, sample.onset);
    if (known !== undefined) this.changeWakePhrases(now => this.wakePhrases.keep(this.wakePhrase(owner, revision, sample.onset), now));
    if (sample.phase === "audio") return known === undefined ? undefined : sample;
    if (cut) return known === undefined ? undefined : sample;
    const text = this.hearWakeWord(wakeWord, owner, revision, sample.onset, sample.text);
    return text ? { ...sample, text } : undefined;
  }

  /**
   * `cut` marks words that may be only the end of a long phrase. `woken` marks finished words the caller
   * already matched and stripped of the wake word.
   */
  reportTranscript(owner: string | undefined, revision: string | undefined, reported: TranscriptSample,
    { cut = false, woken = false }: { cut?: boolean; woken?: boolean } = {}) {
    if (!owner || !this.ownsCapture(owner)) return false;
    const wakeWord = this.wakeWordGate();
    const { showTranscript } = this.deps.config();
    if (!showTranscript && wakeWord === undefined) return false;
    const directive = this.directive();
    const direct = !!directive.localHold && revision?.startsWith(directive.localHold.grant + ":");
    const press = direct ? this.activeDirectPress(directive, revision) : undefined;
    if (direct) {
      if (press === undefined || press <= this.closedPreviewThroughUs || press < (this.preview?.directPress ?? -1) ||
          (reported.phase !== "ready" && (reported.onset < press || reported.onset > this.hostNowUs()))) return false;
    } else if (!directive.capture || this.resolveCaptureRevision(revision, directive) !== directive.revision) return false;
    const sample = direct || woken || wakeWord === undefined ? reported
      : this.wokenSample(wakeWord, owner, revision, reported, cut);
    if (!showTranscript || !sample) {
      // Accepted, so the listener goes on decoding, and silent. “Audio detected” from a phrase that ended
      // after the wake word alone goes when the listener is ready again.
      if (reported.phase === "ready" && this.preview?.phase && !this.preview.text) {
        this.preview = undefined;
        this.publish();
      }
      return wakeWord !== undefined;
    }
    const grant = direct ? revision! : directive.captureRevision ?? directive.revision;
    if (this.preview?.grant !== grant || this.preview.owner !== owner) {
      this.preview = new TranscriptPreview(grant, owner, press);
    }
    const preview = this.preview;
    const before = preview.text;
    const phase = preview.phase;
    const deadline = preview.expiresAt;
    preview.observe(sample, this.deps.now());
    if (before !== preview.text || phase !== preview.phase || deadline !== preview.expiresAt) this.publish();
    return true;
  }

  // A countdown samples the listener after its physical deadline. Each check covers only
  // deadlines that had already expired when that listener received the check.
  private readonly onsetChecks = new Map<string, {
    owner: string; grant: string; deadlineUs: number; offered: boolean; finish: (reported: boolean) => void;
  }>();

  private servedOnsetGrants = 0;

  private onsetCheckTarget() {
    const listener = this.captureListener();
    if (!listener?.hello.reconcilesDirectOnsets || !listener.ownerId) return;
    const grant = this.directive().localHold?.grant;
    if (grant && this.lastDirective?.issuedAt !== undefined) return { owner: listener.ownerId, grant };
  }

  beginOnsetWindow(deadlineUs: number) {
    // Every served grant except the currently armed one is retired. If that count grows
    // during the window, some listener could have heard Cancel and can no longer confirm it.
    const retiredAtOpen = this.servedOnsetGrants - (this.onsetCheckTarget() ? 1 : 0);
    return () => {
      const target = this.onsetCheckTarget();
      const retiredAtDeadline = this.servedOnsetGrants - (target ? 1 : 0);
      if (retiredAtDeadline !== retiredAtOpen) return Promise.resolve(false);
      if (target) return this.requestOnsetCheck(target.owner, target.grant, deadlineUs);
    };
  }

  private requestOnsetCheck(owner: string, grant: string, deadlineUs: number): Promise<boolean> {
    const id = randomUUID();
    return new Promise(resolve => {
      const finish = (reported: boolean) => {
        clearTimeout(timeout);
        this.onsetChecks.delete(id);
        resolve(reported);
      };
      // Without a healthy listener we cannot establish that the operator stayed silent.
      const timeout = setTimeout(() => finish(false), 5_000);
      timeout.unref();
      this.onsetChecks.set(id, { owner, grant, deadlineUs, offered: false, finish });
      this.publish();
    });
  }

  pendingOnsetCheck(owner: string | undefined, grant: string | undefined, offer = false) {
    for (const [id, check] of this.onsetChecks) {
      if (!check.offered && check.owner === owner && check.grant === grant) {
        if (offer) check.offered = true;
        return { id, deadlineUs: check.deadlineUs };
      }
    }
  }

  acknowledgeOnsetCheck(owner: string | undefined, id: string, reported: boolean) {
    const check = this.onsetChecks.get(id);
    if (!check?.offered || check.owner !== owner || !this.ownsCapture(owner)) return false;
    check.finish(reported && this.directive().localHold?.grant === check.grant);
    return true;
  }

  /** `ms` bounds how long the countdown that just started can hold an Always-on reply back. */
  setCancelWindowOpen(open: boolean, ms = Infinity): void {
    const counting = this.countdownOpen();
    if (open) {
      this.clearPostDictationGrace();
      const until = this.deps.now() + ms;
      if (until > this.cancelWindowUntil) {
        this.cancelWindowUntil = until;
        this.clearCancelWindowExpiry();
        // A message can stay on screen past its countdown while a phrase begun inside it finishes.
        // Nothing else publishes at that moment, and a waiting reply starts on a publish.
        if (Number.isFinite(ms)) this.cancelWindowExpiry = this.schedule(() => this.publish(), ms);
      }
    } else {
      this.cancelWindowUntil = 0;
      this.clearCancelWindowExpiry();
    }
    const changed = this.cancelWindowOpen !== open;
    if (changed && !open) this.cancelWindowClosedUs = this.hostNowUs();
    this.cancelWindowOpen = open;
    // A second countdown can start while a message past its own is still on screen. A waiting reply
    // learns of it on a publish, and stops counting its speech wait.
    if (changed || this.countdownOpen() !== counting) this.publish();
  }

  /** Defer queued spoken replies while VoiceRouter is asynchronously resolving a card. */
  setResolvingOpen(open: boolean): void {
    const changed = this.resolvingOpen !== open;
    this.resolvingOpen = open;
    if (open) this.clearPostDictationGrace();
    if (changed) this.publish();
  }

  /** Whether the brief post-dictation grace window is currently holding queued announcements. */
  postDictationGraceOpen(): boolean {
    return this.postDictationGraceUntil > 0 && this.deps.now() < this.postDictationGraceUntil;
  }

  private clearPostDictationGrace(): void {
    this.postDictationGraceUntil = 0;
    if (this.postDictationGraceExpiry !== undefined) {
      (this.deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>)))(this.postDictationGraceExpiry);
    }
    this.postDictationGraceExpiry = undefined;
  }

  private armPostDictationGrace(): void {
    if (this.listeningStopped() || !this.captureListener() || this.state().mode === "push-to-talk" ||
        this.countdownOpen() || this.resolvingOpen || this.dictationOpen() || this.pendingReleaseOpen()) {
      return;
    }
    const now = this.deps.now();
    this.clearPostDictationGrace();
    this.postDictationGraceUntil = now + VOICE_POST_DICTATION_GRACE_MS;
    this.postDictationGraceExpiry = this.schedule(() => {
      this.postDictationGraceExpiry = undefined;
      this.postDictationGraceUntil = 0;
      this.publish();
    }, VOICE_POST_DICTATION_GRACE_MS);
  }

  private clearCancelWindowExpiry() {
    if (this.cancelWindowExpiry !== undefined) {
      (this.deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>)))(this.cancelWindowExpiry);
    }
    this.cancelWindowExpiry = undefined;
  }

  /**
   * Whether a message that can still be cancelled by voice holds spoken lines back. Push-to-talk waits
   * until the message settles. Always-on waits for the countdown alone, because speech past it already
   * holds the line back under its own bound. A connected Always-on conversation handles its own turns.
   */
  private countdownOpen(): boolean {
    if (!this.cancelWindowOpen) return false;
    return this.deps.config().listeningMode === "push-to-talk" ||
      (!this.automaticCall && this.deps.now() < this.cancelWindowUntil);
  }

  /** A fresh revision for each transition, even a mute/unmute between two GETs. */
  directive(state = this.state()): VoiceListenerDirective {
    const hello = this.captureListener()?.hello;
    const granted = hello?.microphone === "granted";
    const speechKey = this.manager?.directiveKey ?? "";
    const local = state.localHoldPolicy;
    // Only names travel to the recognizer. Automatic capture also binds its revision to the
    // destinations those names address, including a new session or run for the same resident. A hold
    // binds only who each of its names belongs to (`rosterRebound`): tasks start and end elsewhere
    // while the key is down, and the message is routed against the roster when it is delivered. A
    // roster change during a hold reaches the listener at key-up.
    const recipients = JSON.stringify(state.roster.map(({ name, key, taskId, sessionId }) => [name, key, taskId, sessionId]));
    const binding = rosterBinding(state.roster);
    const config = this.deps.config();
    const { inputDevice, endOfSpeechMs: configuredDelay, separatorWord } = config;
    const captureSeconds = supportsConfiguredCapture(hello) ? config.captureSeconds : undefined;
    const target = this.conversation?.current;
    const generation = target?.mode === "always-on" && state.conversation?.unavailable === null ? target.generation : undefined;
    const scope = JSON.stringify([recipients, inputDevice, captureSeconds]);
    if (generation !== this.automaticCall?.generation || this.automaticCall && scope !== this.automaticCall.scope) {
      this.automaticCall?.dispose();
      this.resumedGrant = undefined;
      this.automaticCall = generation && target ? new ConversationCapture(generation, target.listener, scope, () => this.publish()) : undefined;
    }
    const automaticDelay = generation ? 1000 : this.cancelWindowOpen ? COUNTDOWN_END_OF_SPEECH_MS : configuredDelay;
    // An automatic timing edit must not interrupt a hold or revoke its pending key-up delivery.
    const endOfSpeechMs = state.mode === "push-to-talk" || awaitingVoiceHold(state.mode) ? 800 : automaticDelay;
    const press = state.mode === "push-to-talk" ? this.report?.keyChangedHostUs ?? null : null;
    const last = this.lastDirective;
    const sameSession = last && last.pushToTalkSession === state.pushToTalkSession && last.directive.conversation?.generation === generation;
    const sameInput = last && last.directive.captureSeconds === captureSeconds && last.directive.inputDevice === inputDevice;
    const previousBinding = this.previousBinding ?? last?.binding;
    const stepRebound = previousBinding !== undefined && !sameBinding(previousBinding, binding) && rosterRebound(previousBinding, binding);
    // Every other reason to stop hearing the operator still ends a grant outright. A shared name that
    // narrowed to one agent and then moved to the other reaches someone it did not a moment ago.
    if (state.mode !== "listening" || generation || !granted || stepRebound || (last && (!sameSession || !sameInput))) this.repliedOverGrants = [];
    else if (this.repliedOverGrants.length) {
      this.repliedOverGrants = this.repliedOverGrants.filter(grant => !runReplaced(grant.runs, state.roster) &&
        (sameBinding(grant.binding, binding) || !rosterRebound(grant.binding, binding)));
    }
    // A hold is outstanding from key-down until its release can no longer be delivered. A served
    // direct grant can carry one the daemon has not heard of yet: the listener opens on the desktop's
    // pipe edge, before the shell's key-down report arrives, so its names stay bound meanwhile too.
    const holdLimitUs = this.holdLimitMs() * 1000;
    const nowUs = this.hostNowUs();
    const servedDirect = !!last?.directive.localHold && last.issuedAt !== undefined;
    // Retired direct grants track their own frozen roster binding independently, so they do not
    // pin the active grant's `holdRoster` or falsely withdraw a fresh hold on a newer grant.
    const outstanding = press !== null || last?.press != null || servedDirect ||
      [...this.releases.entries()].some(([rev, release]) =>
        !this.isRetiredDirectRelease(rev, nowUs) && nowUs - release.releasedAtUs < holdLimitUs);
    if (!outstanding) {
      this.holdRoster = undefined;
      this.departedNames.clear();
    }
    let anchor = this.holdRoster ?? last?.binding;
    // A departure is settled even by a recompute that finds the binding unchanged: a name that came back
    // under its own owner starts its next absence afresh.
    if (anchor !== undefined && (!sameBinding(anchor, binding) || this.departedNames.size)) anchor = this.withoutLongDeparted(anchor, binding);
    // Against the anchor, a name may only reach agents it reached before; against the step just before,
    // likewise: a shared name narrowing to A and then switching to B reaches someone it did not a moment
    // ago, though both were in the anchor.
    // A connected Push-to-talk conversation is not routed by name: its hold goes to the conversation,
    // which binds a spoken switch command at onset and says aloud when it cannot switch.
    const conversing = target?.mode === "push-to-talk";
    const rebound = !conversing && anchor !== undefined && ((!sameBinding(anchor, binding) && rosterRebound(anchor, binding)) || stepRebound);
    this.previousBinding = binding;
    if (outstanding) this.holdRoster = rebound || anchor === undefined ? binding : rosterWithNewNames(anchor, binding);
    const previousLocal = sameSession && last.granted === granted && last.speechKey === speechKey &&
      sameInput && !rebound ? last.directive.localHold : undefined;
    const freshReadings = this.liveHello() && this.freshReport();
    const eligible = !!(freshReadings || previousLocal) && granted && !this.manager?.held && localHoldAllowed(state);
    const direct = this.directCapture;
    if (direct && !local && direct.throughUs === undefined) direct.throughUs = this.hostNowUs();
    const directPress = press !== null && direct !== undefined && direct.session === state.pushToTalkSession &&
      press >= direct.firstServedUs && (direct.throughUs === undefined || press <= direct.throughUs);
    const interrupted = press !== null && this.interruptedPress?.press === press &&
      this.interruptedPress.session === state.pushToTalkSession && !!this.report?.report.pushToTalk;
    const armed = eligible && (press === null || interrupted ||
      (!!previousLocal && last?.issuedAt !== undefined && !!direct && press >= direct.grantFromUs));
    const capture = (!directPress || armed) && (!local || eligible) && voiceCaptures(state.mode) && granted && !this.manager?.held;
    this.captureBlock = capture ? undefined : !granted ? "microphone" : this.manager?.held ? "speaker"
      : local && !eligible ? "listener" : "grant";
    const localHoldsEnabled = this.deps.enabled(VOICE_LOCAL_HOLDS_FLAG);
    const microphoneDenied = !granted || state.reasons.includes("microphone");
    const sameCaptureForAnyRoster = sameSession && last.speechKey === speechKey && last.mode === state.mode && last.granted === granted &&
      !!last.directive.localHold === armed && last.directive.capture === capture && sameInput && last.press === press &&
      ((localHoldsEnabled && !microphoneDenied) || this.servedLocalGrants.length === 0);
    const sameCapture = sameCaptureForAnyRoster && !rebound && (last.recipients === recipients || press !== null);
    // Protocol 4.0 reopens its microphone on every revision, dropping the unfinished phrase.
    const canUpdateTiming = Number(hello?.version.split(".")[1] ?? 0) >= 1;
    // Only automatic capture ends at the separator. A hold ends on key release.
    const automatic = capture && state.mode === "listening";
    const separator = automatic && !generation ? separatorWord : undefined;
    const wakeWord = automatic ? this.wakeWordGate() : undefined;
    // The first-preview hold is Always-on only: a hold's preview shows as before.
    const firstPreviewVoicedMs = automatic && this.deps.enabled(VOICE_FIRST_PREVIEW_HOLD_FLAG) ? VOICE_FIRST_PREVIEW_VOICED_MS : undefined;
    const vocabulary = listenerVocabulary(hello, config.customWords, this.deps.enabled(VOICE_CUSTOM_WORDS_FLAG));
    // Rebound retired grants against their own frozen binding even when the current capture takes
    // the fast path (e.g. a fresh hold is down on a newer grant while an older grant's name rebinds).
    const stopListeningNow = state.mode === "muted" || state.mode === "off" || this.listeningStopped();
    this.pruneReboundServedLocalGrants(binding, previousBinding, conversing, nowUs, holdLimitUs, stopListeningNow, last?.directive);
    if (sameCapture && (!canUpdateTiming || (last.directive.endOfSpeechMs === endOfSpeechMs &&
        last.directive.separator === separator && last.directive.wakeWord === wakeWord && last.directive.firstPreviewVoicedMs === firstPreviewVoicedMs &&
        JSON.stringify(last.directive.vocabulary) === JSON.stringify(vocabulary)))) return last.directive;
    // A timing, separator, wake word, preview-hold or vocabulary edit wakes pollers but keeps the same authorization for automatic audio already captured.
    const previousGrant = sameCapture ? last.directive.captureRevision : undefined;
    const resume = automatic && generation ? this.resumedGrant : undefined;
    const captureRevision = automatic ? previousGrant ?? resume ?? randomUUID() : undefined;
    // The listener must still close and acknowledge the microphone pause. Bind
    // only the immediately preceding served grant to the job that caused it.
    let leadIn = sameCapture ? last.leadIn : undefined;
    const from = last?.directive.captureRevision;
    if (generation && !capture && from && last.issuedHostUs !== undefined && last.issuedAt !== undefined && sameSession && sameInput &&
        last.recipients === recipients && this.automaticCall?.listener === this.conversationListener()) {
      const job = this.manager?.live;
      if (job && this.manager?.conversationPart(job.id, this.liveHello()?.speechInstance, generation) === 1) {
        leadIn = { job: job.id, from, issuedUs: last.issuedHostUs, issuedAt: last.issuedAt };
      }
    }
    if (from && !capture && this.manager?.held && state.mode === "listening" && last.mode === "listening" && !generation && granted && last.granted &&
        last.issuedAt !== undefined && sameSession && sameInput && last.recipients === recipients) {
      const ownerId = this.captureListener()?.ownerId;
      if (ownerId) {
        this.repliedOverGrants = [...this.repliedOverGrants, { captureRevision: from, timingRevision: this.timingRevision, ownerId,
          issuedAt: last.issuedAt, issuedHostUs: last.issuedHostUs, withdrawnAtUs: nowUs, binding: last.binding,
          runs: new Map(state.roster.map(({ key, taskId, sessionId }) => [key, { taskId, sessionId }])) }].slice(-MAX_REPLIED_OVER_GRANTS);
      }
    }
    this.timingRevision = sameCapture ? this.timingRevision + 1 : 0;
    const localHold = armed ? previousLocal ?? { session: state.pushToTalkSession!, grant: randomUUID(),
      ...(state.holdLimitMs !== undefined && { holdLimitMs: state.holdLimitMs }) } : undefined;
    const directive = { ...(generation && { conversation: { generation } }), ...(localHold && { localHold }), capture, speak: null, inputDevice, ...(captureSeconds && { captureSeconds }), endOfSpeechMs, ...(separator && { separator }), ...(wakeWord && { wakeWord }),
      ...(firstPreviewVoicedMs && { firstPreviewVoicedMs }), ...(vocabulary && { vocabulary }), roster: state.roster.map(entry => entry.name),
      pauseMs: null, revision: captureRevision ? `${captureRevision}:${this.timingRevision}` : localHold && press !== null ? `${localHold.grant}:${press}` : randomUUID(),
      ...(captureRevision && { captureRevision }) };
    // Only successive key presses and releases share pending delivery rights.
    const keyTransition = sameSession && (
      (state.mode === "push-to-talk" && (awaitingVoiceHold(last.mode) || last.mode === "push-to-talk")) ||
      (last.mode === "push-to-talk" && awaitingVoiceHold(state.mode))
    );
    // What changed since the last directive, for the log: never a name. `directed` is a daemon-directed
    // revision, whose mode change matters, rather than a direct grant, which only needs the policy.
    const changeCauses = (directed: boolean) => [
      last!.pushToTalkSession !== state.pushToTalkSession && "session",
      last!.directive.conversation?.generation !== generation && "conversation",
      last!.granted !== granted && "microphone",
      (last!.speechKey !== speechKey || !!this.manager?.held) && "speaker",
      last!.directive.inputDevice !== inputDevice && "input",
      last!.directive.captureSeconds !== captureSeconds && "capture-length",
      (directed ? last!.mode !== state.mode : !local) && "mode:" + state.mode,
      rebound && "roster-rebound",
      !directed && !freshReadings && !previousLocal && "listener",
      directed && JSON.stringify(last!.directive.vocabulary) !== JSON.stringify(vocabulary) && "custom-words",
    ];
    const servedGrant = last?.issuedAt !== undefined ? last.directive.localHold?.grant : undefined;
    // Clear the rolling direct-grant window on safety, permission, settings, flag, or conversation
    // boundaries; retire the previous grant on safe operational rotations so already-released
    // draining holds can still post against its original bounds.
    const invalidateLocalGrants = rebound || microphoneDenied || this.listeningStopped() ||
      state.mode === "muted" || state.mode === "off" || !localHoldsEnabled ||
      (last !== undefined && (!sameInput || last.directive.conversation?.generation !== generation));
    if (invalidateLocalGrants) {
      this.clearServedLocalGrants();
    } else if (servedGrant && servedGrant !== localHold?.grant) {
      this.retireServedLocalGrant(servedGrant, nowUs, this.holdRoster ?? anchor ?? last?.binding ?? binding);
    }
    // A roster change alone keeps them, so a released hold still decoding or posting is delivered,
    // unless one of its names now belongs to another agent. Direct releases whose served grant stays
    // in the rolling window are likewise kept across safe operational rotations.
    if (rebound || (!sameCaptureForAnyRoster && (!sameInput || last?.directive.localHold?.grant !== localHold?.grant || !keyTransition ||
        last?.speechKey !== speechKey || last?.granted !== granted))) {
      // A released hold still decoding keeps its words: its post is refused into Recently heard, in any
      // mode. A mute or Voice turned off is the operator asking to stop listening: those still discard it
      // (just below, with every release withdrawn earlier).
      const stopListening = state.mode === "muted" || state.mode === "off";
      for (const [revision, release] of this.releases) {
        if (!invalidateLocalGrants && this.directReleaseRetained(revision, release, nowUs)) continue;
        if (last && !stopListening && nowUs - release.releasedAtUs < holdLimitUs) {
          this.noteWithdrawnRelease(revision, release.at, directive, changeCauses(true));
        }
        this.releases.delete(revision);
      }
      this.syncReleaseDrainExpiry();
    }
    // The press the key is still down on: this directive's, or the last one's when only the mode moved
    // off push-to-talk (to Always-on, say) while the shell still reports that same key down.
    const heldPress = press ?? (last?.press != null && this.report?.report.pushToTalk === true &&
      this.report.keyChangedHostUs === last.press ? last.press : null);
    // A daemon-directed hold whose revision this directive replaces or withdraws while the same key is down.
    const directedHeld = last?.issuedAt !== undefined && !last.directive.localHold && last.directive.capture &&
      last.press !== null && last.press === heldPress && last.directive.revision !== directive.revision ? last.directive.revision : undefined;
    if ((servedGrant && servedGrant !== localHold?.grant) || directedHeld) {
      const causes = changeCauses(!!directedHeld);
      if (directedHeld) this.noteGrantChange(directedHeld, directedHeld, undefined, directive, causes, heldPress);
      else this.noteGrantChange(servedGrant!, heldPress === null ? undefined : `${servedGrant}:${heldPress}`, localHold?.grant, directive, causes, heldPress);
    }
    // Recorded after this directive's own withdrawals, so none of them outlives a stop.
    if (this.listeningStopped()) this.noteListeningStopped();
    // A new grant starts its own binding: what its holds may address is what the roster says now.
    if (servedGrant && localHold && localHold.grant !== servedGrant && press === null) {
      this.holdRoster = binding;
      this.departedNames.clear();
    }
    this.latestRelease = undefined;
    const retainIssue = automatic && sameCapture || localHold && previousLocal;
    this.lastDirective = { pushToTalkSession: state.pushToTalkSession, holderRevision: randomUUID(), speechKey, directive, recipients, binding, mode: state.mode, granted, press, leadIn,
      issuedAt: retainIssue ? last?.issuedAt : undefined, issuedHostUs: retainIssue ? last?.issuedHostUs : undefined };
    return directive;
  }

  /** Only the holder sees the playback command, so its long-poll revision is distinct too. */
  directiveFor(instance?: string, state = this.state()): VoiceListenerDirective {
    const speak = this.manager?.speak(instance);
    const base = this.directive(state);
    const call = this.automaticCall;
    const owner = this.liveHello()?.ownerId ?? undefined;
    const waiting = call?.betweenParts();
    // The speech manager can repeat the ended part until synthesis advances.
    // Keep only its existing tap, never offer that audio again or hide a stop.
    if (call && waiting && (!speak || (!("stop" in speak) && speak.id === waiting.job)) &&
        this.manager?.conversationPart(waiting.job, instance, call.generation) === waiting.part &&
        !this.playbackBlocked(waiting.job, instance, owner)) {
      return { ...base, speak: null, conversation: { generation: call.generation, overlap: waiting },
        revision: this.lastDirective!.holderRevision + ":" + waiting.grant + ":waiting" };
    }
    if (!speak) return base;
    const part = call && this.manager?.conversationPart(speak.id, instance, call.generation);
    const source = part === 1 && this.lastDirective?.leadIn?.job === speak.id ? this.lastDirective.leadIn : undefined;
    const leadIn = source && { job: source.job, from: source.from };
    if (!("stop" in speak) && this.playbackBlocked(speak.id, instance, owner)) {
      return call && leadIn ? { ...base, conversation: { generation: call.generation, leadIn } } : base;
    }
    if (call && part && !("stop" in speak) && speak.kind === "audio") {
      this.resumedGrant = undefined;
      const overlap = call.offer(speak.id, part, this.hostNowUs(), source?.issuedUs);
      return { ...base, speak, conversation: { generation: call.generation, overlap, ...(leadIn && { leadIn }) },
        revision: this.lastDirective!.holderRevision + ":" + overlap.grant };
    }
    // Wake the holder on a mid-part opt-in without changing the capture grant.
    const timing = state.speech.overlay?.current?.caption?.jobId === speak.id;
    return { ...base, speak, revision: this.lastDirective!.holderRevision + (timing ? ":timings" : "") };
  }

  /**
   * Why a directive currently withholds capture or `localHold` (outside muted/off): `"speaker"`
   * when a pending or active spoken reply holds the speaker (even while `speak` is deferred for
   * `capturePausePending`), `"grant"` otherwise, or `undefined` when capture/localHold is active
   * or listening is stopped.
   */
  revokeReason(directive: VoiceListenerDirective, state = this.state()): "speaker" | "grant" | undefined {
    if (directive.capture || directive.localHold || directive.conversation?.overlap) return undefined;
    if (state.mode === "muted" || state.mode === "off") return undefined;
    const granted = this.captureListener()?.hello.microphone === "granted";
    return granted && this.manager?.held ? "speaker" : "grant";
  }

  /** Older listeners submit the poll revision. Timing edits share one capture grant until capture is revoked. */
  resolveCaptureRevision(submitted: string | undefined, directive: VoiceListenerDirective): string | undefined {
    const grant = directive.captureRevision;
    if (!submitted || !grant) return submitted;
    return sharesCaptureGrant(submitted, grant, this.timingRevision) ? directive.revision : submitted;
  }

  /** The Always-on grant a spoken reply ended that `submitted` was captured under, while it can still post. */
  private repliedOverGrant(owner: string | undefined, submitted: string | undefined): RepliedOverGrant | undefined {
    if (!owner || !submitted || !this.repliedOverGrants.length || !this.ownsCapture(owner)) return;
    const nowUs = this.hostNowUs();
    return this.repliedOverGrants.findLast(grant => grant.ownerId === owner && repliedOverGrantLive(grant, nowUs) &&
      sharesCaptureGrant(submitted, grant.captureRevision, grant.timingRevision));
  }

  /**
   * Whether an Always-on phrase that ended at `endMs` (host ms) may be delivered now: under the current
   * grant, or under one a spoken reply ended when the phrase was already over.
   */
  acceptsAutomaticSpeech(owner: string | undefined, submitted: string | undefined, endMs: number): boolean {
    const directive = this.directive();
    if (directive.capture && this.resolveCaptureRevision(submitted, directive) === directive.revision) return true;
    const grant = this.repliedOverGrant(owner, submitted);
    return grant !== undefined && Number.isSafeInteger(endMs) && endMs * 1000 <= grant.withdrawnAtUs;
  }

  drainingRevisions() { return [...this.releases.keys()]; }

  /**
   * What the listener keeps decoding and posting through a directive change: every release it may
   * still deliver, and every withdrawn hold whose key-up is known and whose post the daemon will refuse
   * into Recently heard with its words, for as long as that post could arrive: a withdrawn release, or
   * a daemon-directed revision replaced while held whose key came up before the listener polled. An
   * Always-on capture a spoken reply ended is listed too, so its finished phrases are not discarded.
   */
  listenerDrainingRevisions() {
    const nowUs = this.hostNowUs();
    const repliedOver = this.repliedOverGrants.filter(grant => repliedOverGrantLive(grant, nowUs));
    const withdrawn = [...this.withdrawnHolds()].filter(([revision, record]) =>
      record.releaseAt !== undefined && !this.releases.has(revision));
    return [...this.releases.keys(), ...withdrawn.map(([revision]) => revision), ...repliedOver.map(grant => grant.captureRevision)];
  }

  /** Whether the operator has asked to stop listening: Voice off, or Always-on muted. */
  private listeningStopped(): boolean {
    if (!this.deps.enabled(VOICE_FLAG)) return true;
    const config = this.deps.config();
    return config.listeningMode === "always-on" && config.muted;
  }

  /**
   * Stop listening means stop: no withdrawn hold keeps its words, released or still held, and speech
   * begun by now keeps none. One still decoding loses its place in the draining list, so the listener
   * discards it, and a post that arrives anyway, even after listening resumed, is an ordinary refusal.
   */
  private noteListeningStopped() {
    this.clearPostDictationGrace();
    this.clearServedLocalGrants();
    this.forgetWithdrawals();
    this.stoppedListeningAt = Date.now();
  }

  /**
   * Drop every withdrawal record, pinned ones included: a stop to listening and a reset of voice state
   * do this. A post still waiting for its key state then keeps no words (see the utterance route).
   */
  forgetWithdrawals() {
    this.withdrawals = [];
  }

  /** Whether speech that began at `capturedAt` (Unix ms) began before the operator last asked to stop listening. */
  spokenBeforeListeningStopped(capturedAt: number): boolean {
    return this.stoppedListeningAt !== undefined && capturedAt <= this.stoppedListeningAt;
  }

  /** How long a hold can still post after it began: the rest of the hold, then the wait for its dictation. */
  private holdPostWindowMs() { return this.holdLimitMs() + this.dictationWaitMs(); }

  /** The withdrawals a hold could still post under; expired ones are dropped. */
  private liveWithdrawals() {
    const now = this.deps.now();
    const window = this.holdPostWindowMs();
    // A record a waiting post pinned outlives its window until that post is decided.
    const live = (record: VoiceGrantChange) => now - record.at < window ||
      (record.held !== undefined && this.pinnedWithdrawals.has(record.held));
    // Only a runaway stream of directive changes could reach the cap, far past any listener's drain.
    if (this.withdrawals.some(record => !live(record)) || this.withdrawals.length > 4096) {
      this.withdrawals = this.withdrawals.filter(live).slice(-4096);
    }
    return this.withdrawals;
  }

  /**
   * Restart the retention window of the hold `revision`'s withdrawal record: the daemon just sent its
   * listener back to clip at the key-up, and the clipped retry must still find the record, with its
   * cutoff and the proof that it was a push-to-talk hold, however late in the old window it was asked.
   */
  renewWithdrawal(revision: string | undefined) {
    const now = this.deps.now();
    for (const record of this.liveWithdrawals()) if (record.held === revision) record.at = now;
  }

  /**
   * Keep the withdrawal record of the hold `revision` while a post of it waits for the shell to confirm
   * its key state, however long past its window: an expired record would read as settled and let words
   * that may follow key-up be kept. Returns the release; a mute or Voice off still clears the record.
   */
  pinWithdrawal(revision: string | undefined): () => void {
    if (revision === undefined) return () => {};
    this.pinnedWithdrawals.set(revision, (this.pinnedWithdrawals.get(revision) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.pinnedWithdrawals.get(revision) ?? 1) - 1;
      if (count > 0) this.pinnedWithdrawals.set(revision, count);
      else this.pinnedWithdrawals.delete(revision);
    };
  }

  /** Each withdrawn hold by the revision its press was captured under, with its latest record. */
  private withdrawnHolds() {
    const byRevision = new Map<string, VoiceGrantChange>();
    for (const record of this.liveWithdrawals()) if (record.held) byRevision.set(record.held, record);
    return byRevision;
  }

  /** The latest withdrawal record for the hold `revision` while it could still post. */
  private withdrawnRecord(revision: string | undefined) {
    return revision === undefined ? undefined : this.liveWithdrawals().findLast(record => record.held === revision);
  }

  /**
   * The capture owner's report, on each directive poll, of how many captures still hold dictation
   * it has not posted: an open hold, or a released one still decoding or posting. A spoken reply is
   * not handed over while any is open, so playback can never cancel a message being dictated.
   * `speechHeader` counts Always-on phrases separately: they hold a reply back for less time, and an
   * open hold means more than a waiting reply elsewhere.
   */
  noteDictation(owner: string | undefined, header: string | undefined, seqHeader?: string, speechHeader?: string): void {
    if (header === undefined || !owner || !this.ownsCapture(owner)) return;
    const open = Number(header);
    if (!/^\d{1,4}$/u.test(header) || !Number.isSafeInteger(open)) return;
    const seq = seqHeader !== undefined && /^\d{1,15}$/u.test(seqHeader) ? Number(seqHeader) : undefined;
    const previous = this.dictation;
    // Reports and polls race on separate requests: an older observation never replaces a newer one.
    if (seq !== undefined && previous?.owner === owner && previous.seq !== undefined && seq < previous.seq) return;
    const was = this.dictationOpen() || this.pendingReleaseOpen();
    const spoke = this.automaticSpeechOpen() > 0;
    const now = this.deps.now();
    const speech = speechHeader !== undefined && /^\d{1,4}$/u.test(speechHeader) ? Number(speechHeader) : 0;
    const since = open > 0 && previous?.owner === owner && previous.open > 0 ? previous.since : now;
    this.dictation = { owner, open, speech, since, ...(seq !== undefined && { seq }) };
    if (open === 0) {
      clearTimeout(this.dictationExpiry);
      // A fresh zero-open observation from the listener (a transition from open, a newer positive
      // sequence, or an unsequenced report) confirms any pending key-up release has drained,
      // including short silent taps that never post an utterance or drop report.
      const freshZero = (previous?.owner === owner && previous.open > 0) ||
        seq === undefined ||
        (seq > 0 && (previous?.owner !== owner || previous.seq === undefined || seq > previous.seq));
      if (freshZero) this.clearPendingReleases(now);
    } else {
      this.clearPostDictationGrace();
      if (since !== previous?.since || previous.open === 0) {
        // Bound the wait from when dictation opened, however often it is reported again, and then
        // start what waited: at the bound nothing else would publish for it.
        clearTimeout(this.dictationExpiry);
        this.dictationExpiry = setTimeout(() => this.publish(), Math.max(0, since + this.dictationWaitMs() - now) + 50);
        this.dictationExpiry.unref?.();
      }
    }
    this.manager?.syncDictation();
    const settled = was && !this.dictationOpen() && !this.pendingReleaseOpen();
    if (settled) this.armPostDictationGrace();
    if (settled || (spoke && this.automaticSpeechOpen() === 0)) this.publish();
  }

  /**
   * Whether the daemon knows of a key-up release awaiting its utterance, drop report, or zero-open
   * dictation confirmation, bounded by `VOICE_DICTATION_HANDOFF_GRACE_MS`. Settled releases kept
   * in `this.releases` for validation do not count.
   */
  pendingReleaseOpen(): boolean {
    if (this.listeningStopped() || !this.captureListener()) return false;
    const now = this.deps.now();
    for (const release of this.releases.values()) {
      if (release.pendingAt !== undefined && now - release.pendingAt < VOICE_DICTATION_HANDOFF_GRACE_MS) return true;
    }
    return false;
  }

  /** Whether a specific release revision is currently pending settlement. */
  hasPendingRelease(revision: string | undefined): boolean {
    if (!revision) return false;
    const entry = this.releases.get(revision);
    return entry?.pendingAt !== undefined && this.deps.now() - entry.pendingAt < VOICE_DICTATION_HANDOFF_GRACE_MS;
  }

  /** Mark a daemon-known key-up release settled once its post or drop report finishes. */
  settlePendingRelease(revision: string | undefined, publishIfCleared = false): void {
    const entry = revision ? this.releases.get(revision) : undefined;
    const was = this.pendingReleaseOpen();
    if (entry && entry.pendingAt !== undefined) {
      entry.pendingAt = undefined;
      this.syncReleaseDrainExpiry();
    }
    this.manager?.syncDictation();
    const cleared = (was || publishIfCleared) && !this.pendingReleaseOpen() && !this.dictationOpen();
    if (was && cleared) this.armPostDictationGrace();
    if (cleared) this.publish();
  }

  private clearPendingReleases(upTo: number): void {
    let changed = false;
    for (const entry of this.releases.values()) {
      if (entry.pendingAt !== undefined && entry.pendingAt <= upTo) {
        entry.pendingAt = undefined;
        changed = true;
      }
    }
    if (changed) this.syncReleaseDrainExpiry();
  }

  private clearReleaseDrainExpiry(): void {
    if (this.releaseDrainExpiry !== undefined) {
      (this.deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>)))(this.releaseDrainExpiry);
    }
    this.releaseDrainExpiry = undefined;
  }

  private syncReleaseDrainExpiry(): void {
    const now = this.deps.now();
    let latestExpiry = -1;
    for (const entry of this.releases.values()) {
      if (entry.pendingAt === undefined) continue;
      const expiry = entry.pendingAt + VOICE_DICTATION_HANDOFF_GRACE_MS;
      if (expiry > now) latestExpiry = Math.max(latestExpiry, expiry);
      else entry.pendingAt = undefined;
    }
    this.clearReleaseDrainExpiry();
    if (latestExpiry >= 0) {
      this.releaseDrainExpiry = this.schedule(() => {
        this.releaseDrainExpiry = undefined;
        this.publish();
      }, Math.max(0, latestExpiry - now) + 50);
    }
  }

  /**
   * How many Always-on phrases the capture owner has begun and not posted. Zero outside ordinary
   * Always-on listening: a connected conversation decides itself when speech may overlap a reply.
   */
  private automaticSpeechOpen(): number {
    const dictation = this.dictation;
    if (!dictation?.speech || !this.ownsCapture(dictation.owner) || this.automaticCall ||
        this.deps.config().listeningMode !== "always-on" || this.state().mode !== "listening") return 0;
    return dictation.speech;
  }

  /** How long open dictation can hold a spoken line back: the hold limit plus a grace for its post. */
  dictationWaitMs() { return this.holdLimitMs() + VOICE_DICTATION_HANDOFF_GRACE_MS; }

  /** Whether the capture owner still holds dictation, within the bounded wait. */
  dictationOpen(): boolean {
    const dictation = this.dictation;
    if (!dictation || dictation.open === 0 || !this.ownsCapture(dictation.owner)) return false;
    return this.deps.now() - dictation.since < this.dictationWaitMs();
  }

  get capturePausePending() {
    if (!this.captureGrants.load()) return true;
    this.captureGrants.reap();
    return this.captureGrants.entries.size > 0;
  }

  /** The overlap receipt never clears another owner's pause, even after daemon recovery. */
  playbackBlocked(job: string, instance: string | undefined, owner: string | undefined) {
    return this.capturePausePending && !this.overlapPart(job, instance, owner);
  }

  private overlapPart(job: string, instance: string | undefined, owner: string | undefined, terminal?: "finished" | "stopped") {
    const call = this.automaticCall;
    if (!owner || !this.ownsCapture(owner) || !call?.owns(job) || call.listener !== this.conversationListener() ||
        this.captureGrants.entries.size !== 1 || this.captureGrants.entries.get(owner)?.instance !== instance) return;
    return this.manager?.conversationPart(job, instance, call.generation, terminal);
  }

  conversationEvent(owner: string | undefined, instance: string | undefined, job: string,
    receipt: { started?: ConversationPlayback; interruption?: ConversationInterruption; finished?: ConversationFinish; partFinish?: ConversationFinish } = {}) {
    const { started, interruption, finished, partFinish } = receipt;
    const call = this.automaticCall;
    if (!owner || !call || !this.capturePausePending) return;
    const part = this.overlapPart(job, instance, owner, finished ? "finished" : interruption ? "stopped" : undefined);
    if (!part) return;
    if (started) return { started: () => started.part === part && call.start(job, started, this.hostNowUs())
      ? started.startedUs : undefined };
    if (finished) return { finished: (pending: boolean) => {
      if (call !== this.automaticCall || !call.finished(job, finished, this.hostNowUs(), pending)) return;
      this.resumedGrant = finished.grant;
      return { endedUs: finished.finishedUs, recoveredStartUs: pending ? finished.startedUs : undefined };
    } };
    return {
      fetched: () => call.fetched(job, part, this.hostNowUs()),
      partEnded: (pending: boolean) => {
        if (call !== this.automaticCall || (pending && !partFinish)) return;
        return call.partEnded(job, part, partFinish && { finished: partFinish, now: this.hostNowUs(), pending });
      },
      stopped: (pending: boolean) => {
        // A stop between parts still belongs to the preceding acknowledged start.
        const recover = pending && interruption?.part === part;
        if (call !== this.automaticCall || !call.stopped(job, interruption, this.hostNowUs(), recover) || !interruption) return;
        const { onsetUs, grant, stoppedUs } = interruption;
        this.resumedGrant = grant;
        this.conversation!.input.interrupt(onsetUs, job);
        this.conversation!.input.onset(speechCaptureKey(owner, grant, onsetUs), this.state().roster, this.conversation!.identity);
        return { endedUs: stoppedUs, recoveredStartUs: recover ? interruption.startedUs : undefined };
      },
    };
  }

  private callGrant(owner: string | undefined, revision: string | undefined) {
    if (!owner || !revision || !this.ownsCapture(owner)) return;
    const directive = this.directive();
    const call = this.automaticCall;
    const last = this.lastDirective;
    const grant = this.captureGrants.entries.get(owner);
    if (!call || !last || !grant || !directive.conversation || call.listener !== this.conversationListener()) return;
    if (directive.capture && directive.captureRevision === revision && last.issuedAt !== undefined && last.issuedHostUs !== undefined) {
      return { call, issuedUs: last.issuedHostUs, issuedAt: last.issuedAt };
    }
    // The listener can confirm speech between handoff and applying the pause.
    // This right ends at the pause acknowledgment, before any overlap is issued.
    const source = last.leadIn;
    if (source?.from === revision && !call.owns(source.job) && grant.instance === this.liveHello()?.speechInstance &&
        this.manager?.conversationPart(source.job, grant.instance, call.generation) === 1) {
      return { call, issuedUs: source.issuedUs, issuedAt: source.issuedAt, pendingJob: source.job };
    }
  }

  beginConversationSpeech(owner: string | undefined, revision: string | undefined, onsetUs: number) {
    const grant = this.callGrant(owner, revision);
    if (!grant || !revision || !grant.call.automatic(revision, onsetUs, grant.issuedUs, this.hostNowUs())) return false;
    if (grant.pendingJob) {
      this.manager?.waitForTurn(grant.pendingJob);
    }
    return true;
  }

  checkConversationSpeech(owner: string | undefined, revision: string | undefined, onsetUs: number, lastVoiceUs: number) {
    const now = this.hostNowUs();
    const deadlineUs = lastVoiceUs + 2_500_000;
    if (now - lastVoiceUs < 900_000 || now >= deadlineUs) return;
    const signal = this.callGrant(owner, revision)?.call.check(onsetUs, lastVoiceUs);
    if (signal) return { signal, deadlineUs };
  }

  finishConversationSpeech(owner: string | undefined, revision: string | undefined, onsetUs: number) {
    if (!this.callGrant(owner, revision)?.call.take(onsetUs)) return false;
    this.publish();
    return true;
  }

  formerOwnerPause(owner: string | undefined): VoiceListenerDirective | undefined {
    const grant = owner && this.captureGrants.load() && this.captureGrants.entries.get(owner);
    if (!grant || this.ownsCapture(owner) || !this.manager?.held) return;
    grant.pauseRevision ??= randomUUID();
    return { capture: false, speak: null, roster: [], inputDevice: "", revision: grant.pauseRevision };
  }

  acknowledgeDirective(owner: string | undefined, revision: string | undefined) {
    if (owner && revision && this.captureGrants.load() && this.captureGrants.entries.get(owner)?.pauseRevision === revision) {
      if (!this.captureGrants.release(owner)) return false;
      const source = this.lastDirective?.leadIn;
      if (source && this.lastDirective?.directive.revision === revision && this.ownsCapture(owner)) {
        this.manager?.capturePaused(source.job);
      }
      if (this.manager?.held) this.publish();
    }
  }

  retireCapture(instance: string) {
    if (this.hello?.speechInstance === instance) {
      this.hello = null;
      this.clearPostDictationGrace();
      this.clearServedLocalGrants();
      this.repliedOverGrants = [];
      this.publish(); // Wake outstanding directive polls to recheck the lease.
    }
    if (!this.captureGrants.load()) return false;
    for (const [owner, grant] of this.captureGrants.entries) {
      if (grant.instance === instance && !this.captureGrants.release(owner)) return false;
    }
    if (this.manager?.held) this.publish();
  }

  directiveServed(owner: string | undefined, directive: VoiceListenerDirective, processHeader?: string) {
    if (!owner) return;
    if (directive.conversation?.overlap && !this.ownsCapture(owner)) return false;
    if (!directive.capture && !directive.localHold && !directive.conversation?.overlap) {
      const grant = this.captureGrants.entries.get(owner);
      // A failed hold release repeats stop for an already silent job. Its receipt
      // still needs this capture owner, even if a poll echoes the stop revision.
      const speak = directive.speak;
      if (speak && "stop" in speak && this.automaticCall?.owns(speak.id) &&
          this.ownsCapture(owner) && this.manager?.retryingEnd(speak.id)) return;
      if (grant) grant.pauseRevision = directive.revision;
      return;
    }
    if (!this.ownsCapture(owner)) return;
    if (!this.captureGrants.load()) return "unavailable";
    this.captureGrants.reap();
    const grant = this.captureGrants.entries.get(owner);
    const pid = processHeader === undefined ? undefined : Number(processHeader);
    const listener = this.captureListener();
    const proof = listener?.captureProof;
    if (pid !== proof?.pid) return false;
    const instance = listener?.speechInstance;
    // Retirement can be waiting on storage after its signed exit is already durable.
    if (instance) {
      const exited = this.speech.launchExited(instance);
      if (exited === undefined) return "unavailable";
      if (exited) return "exited";
    }
    if (grant && (grant.process?.pid !== pid || grant.instance !== instance)) return false;
    if (grant && (!proof || grant.watch)) {
      grant.pauseRevision = undefined;
    } else {
      let watch: ReturnType<typeof watchCaptureProcess> | undefined;
      try {
        const process = proof && { pid: proof.pid, birth: voiceProcessBirth(proof.pid) };
        if (grant?.process && grant.process.birth !== process?.birth) return false;
        if (proof && process) {
          watch = watchCaptureProcess(join(dirname(this.speechDirectory), "voice-capture.lock"), proof.offset, proof.pid);
          if (voiceProcessBirth(proof.pid) !== process.birth) throw new Error("Capture owner exited during verification.");
        }
        if (!this.captureGrants.issue(owner, { instance, process, watch })) {
          watch?.close();
          return "unavailable";
        }
      } catch { watch?.close(); return false; }
    }
    if (directive.conversation?.overlap) {
      this.manager?.captureGranted((this.deps.wallNow ?? Date.now)());
      return;
    }
    const last = this.lastDirective;
    if (!last || (!last.directive.capture && !last.directive.localHold) || last.directive.revision !== directive.revision || last.issuedAt !== undefined) return;
    if (directive.localHold) {
      const { session } = directive.localHold;
      const now = this.hostNowUs();
      const firstServedUs = this.directCapture?.session === session ? this.directCapture.firstServedUs : now;
      // A press that stopped a spoken reply is served by this grant, which follows the reply's end.
      const interrupted = this.interruptedPress?.session === session ? this.interruptedPress.press : undefined;
      this.directCapture = { session, firstServedUs: Math.min(firstServedUs, interrupted ?? firstServedUs),
        grantFromUs: Math.min(now, interrupted ?? now) };
      if (listener?.hello.reconcilesDirectOnsets) this.servedOnsetGrants++;
    }
    last.issuedAt = (this.deps.wallNow ?? Date.now)();
    if (directive.localHold) {
      this.recordServedLocalGrant(owner, directive.localHold, this.directCapture!.grantFromUs, last.issuedAt);
    }
    if (this.formCaptures.active || listener?.formActivity || directive.conversation) last.issuedHostUs = this.hostNowUs();
    this.manager?.captureGranted(last.issuedAt);
  }

  private clearServedLocalGrants(): void {
    this.servedLocalGrants = [];
  }

  private hasReleaseForGrant(grant: string): boolean {
    const prefix = grant + ":";
    for (const revision of this.releases.keys()) {
      if (revision.startsWith(prefix)) return true;
    }
    return false;
  }

  private isRetiredDirectRelease(revision: string, nowUs: number): boolean {
    return this.liveServedLocalGrants(nowUs).some(entry =>
      entry.withdrawnAtUs !== undefined && revision.startsWith(entry.grant + ":"));
  }

  private liveServedLocalGrants(nowUs = this.hostNowUs()): ServedLocalGrant[] {
    const live = (entry: ServedLocalGrant) =>
      entry.withdrawnAtUs === undefined ||
      (nowUs - entry.withdrawnAtUs < entry.holdLimitMs * 1000 &&
        (this.lastLocalReleaseUs < entry.withdrawnAtUs || this.hasReleaseForGrant(entry.grant)));
    if (this.servedLocalGrants.some(entry => !live(entry)) || this.servedLocalGrants.length > MAX_SERVED_LOCAL_GRANTS) {
      this.servedLocalGrants = this.servedLocalGrants.filter(live).slice(-MAX_SERVED_LOCAL_GRANTS);
    }
    return this.servedLocalGrants;
  }

  private dropReleasesForGrants(grants: Iterable<string>): void {
    const evicted = new Set(grants);
    if (!evicted.size) return;
    for (const revision of this.releases.keys()) {
      const sep = revision.indexOf(":");
      if (sep >= 0 && evicted.has(revision.slice(0, sep))) this.releases.delete(revision);
    }
    this.syncReleaseDrainExpiry();
  }

  private recordServedLocalGrant(ownerId: string, localHold: NonNullable<VoiceListenerDirective["localHold"]>,
    grantFromUs: number, issuedAt: number): void {
    const nowUs = this.hostNowUs();
    const holdLimitMs = localHold.holdLimitMs ?? this.holdLimitMs();
    // Only directive() retires grants via retireServedLocalGrant() with the pre-replacement roster binding.
    const grants = this.liveServedLocalGrants(nowUs).filter(entry =>
      entry.withdrawnAtUs !== undefined && entry.grant !== localHold.grant);
    grants.push({ grant: localHold.grant, session: localHold.session, ownerId, grantFromUs, issuedAt, holdLimitMs });
    if (grants.length > MAX_SERVED_LOCAL_GRANTS) {
      const evicted = grants.splice(0, grants.length - MAX_SERVED_LOCAL_GRANTS);
      this.dropReleasesForGrants(evicted.map(entry => entry.grant));
    }
    this.servedLocalGrants = grants;
  }

  private retireServedLocalGrant(grant: string, withdrawnAtUs: number, rosterBinding?: RosterBinding): void {
    for (const entry of this.servedLocalGrants) {
      if (entry.grant === grant && entry.withdrawnAtUs === undefined) {
        entry.withdrawnAtUs = withdrawnAtUs;
        if (rosterBinding) entry.rosterBinding = rosterBinding;
      }
    }
  }

  /**
   * Evict only retired direct grants whose frozen roster binding (or the preceding roster step)
   * rebound to a different agent, withdrawing any retained release for those evicted grants without
   * disturbing a newer active grant's own binding.
   */
  private pruneReboundServedLocalGrants(binding: RosterBinding, previousBinding: RosterBinding | undefined,
    conversing: boolean, nowUs: number, holdLimitUs: number, stopListening: boolean,
    nextDirective?: VoiceListenerDirective): void {
    if (conversing || !this.servedLocalGrants.length) return;
    const stepRebound = previousBinding !== undefined && !sameBinding(previousBinding, binding) &&
      rosterRebound(previousBinding, binding);
    const evicted = new Set<string>();
    const kept: ServedLocalGrant[] = [];
    for (const entry of this.liveServedLocalGrants(nowUs)) {
      if (entry.withdrawnAtUs !== undefined && entry.rosterBinding &&
          (stepRebound || (!sameBinding(entry.rosterBinding, binding) && rosterRebound(entry.rosterBinding, binding)))) {
        evicted.add(entry.grant);
      } else {
        kept.push(entry);
      }
    }
    if (!evicted.size) return;
    this.servedLocalGrants = kept;
    for (const [revision, release] of this.releases) {
      const sep = revision.indexOf(":");
      if (sep < 0 || !evicted.has(revision.slice(0, sep))) continue;
      if (!stopListening && nextDirective && nowUs - release.releasedAtUs < holdLimitUs) {
        this.noteWithdrawnRelease(revision, release.at, nextDirective, ["roster-rebound"]);
      }
      this.releases.delete(revision);
    }
    this.syncReleaseDrainExpiry();
  }

  private directReleaseRetained(revision: string, release: { pressedAtUs: number; releasedAtUs: number }, nowUs: number): boolean {
    const ownerId = this.captureListener()?.ownerId;
    if (!ownerId) return false;
    return this.liveServedLocalGrants(nowUs).some(entry =>
      entry.ownerId === ownerId &&
      revision === `${entry.grant}:${release.pressedAtUs}` &&
      release.pressedAtUs >= entry.grantFromUs &&
      (entry.withdrawnAtUs === undefined || release.releasedAtUs <= entry.withdrawnAtUs) &&
      nowUs - release.releasedAtUs < entry.holdLimitMs * 1000
    );
  }

  /** Whether `revision` carries the `<grant>:<pressUs>` prefix of the active or a retained Direct push-to-talk grant. */
  isDirectHoldRevision(revision: string | undefined, directive = this.directive()): boolean {
    if (!revision) return false;
    if (directive.localHold && revision.startsWith(directive.localHold.grant + ":")) return true;
    const ownerId = this.captureListener()?.ownerId;
    if (!ownerId) return false;
    return this.liveServedLocalGrants().some(entry => entry.ownerId === ownerId && revision.startsWith(entry.grant + ":"));
  }

  private servedDirectGrant(directive: VoiceListenerDirective, revision: string | undefined, allowRetired = false):
    { press: number; retired: boolean; issuedAt?: number; holdLimitMs: number; withdrawnAtUs?: number } | undefined {
    if (!revision) return;
    const grant = directive.localHold?.grant;
    if (grant && this.directCapture && this.lastDirective?.issuedAt !== undefined) {
      const press = Number(revision.slice(grant.length + 1));
      if (revision === `${grant}:${press}` && Number.isSafeInteger(press) && press >= this.directCapture.grantFromUs) {
        const active = this.servedLocalGrants.findLast(entry => entry.grant === grant && entry.withdrawnAtUs === undefined);
        return { press, retired: false, issuedAt: active?.issuedAt ?? this.lastDirective.issuedAt,
          holdLimitMs: active?.holdLimitMs ?? this.holdLimitMs() };
      }
    }
    if (!allowRetired) return;
    const ownerId = this.captureListener()?.ownerId;
    if (!ownerId || !this.deps.enabled(VOICE_LOCAL_HOLDS_FLAG) || this.listeningStopped()) return;
    const grants = this.liveServedLocalGrants();
    for (let i = grants.length - 1; i >= 0; i--) {
      const entry = grants[i]!;
      if (entry.ownerId !== ownerId || entry.withdrawnAtUs === undefined) continue;
      const press: number = Number(revision.slice(entry.grant.length + 1));
      if (revision !== `${entry.grant}:${press}` || !Number.isSafeInteger(press) || press < entry.grantFromUs) continue;
      if (press >= entry.withdrawnAtUs) continue;
      return { press, retired: true, issuedAt: entry.issuedAt, holdLimitMs: entry.holdLimitMs, withdrawnAtUs: entry.withdrawnAtUs };
    }
  }

  private servedDirectPress(directive: VoiceListenerDirective, revision: string | undefined) {
    return this.servedDirectGrant(directive, revision, false)?.press;
  }

  private activeDirectPress(directive: VoiceListenerDirective, revision: string | undefined) {
    const press = this.servedDirectPress(directive, revision);
    const now = this.hostNowUs();
    if (press !== undefined && press > this.lastLocalReleaseUs && press <= now &&
        (press > this.lastPhysicalKeyHostUs || (press === this.report?.keyChangedHostUs && this.report.report.pushToTalk)) &&
        now - press < this.holdLimitMs() * 1000) return press;
  }

  /**
   * Whether a phrase came from a held key: one still down, released, or withdrawn since. The talk key
   * also works in Always-on mode, while a call mutes it, so the listening mode does not say.
   */
  fromHeldKey(revision: string | undefined): boolean {
    if (this.isDirectHoldRevision(revision) || (revision && this.releasedCapture(revision)) || this.withdrawnRecord(revision)) return true;
    const directive = this.directive();
    return this.state().mode === "push-to-talk" && directive.capture && this.resolveCaptureRevision(revision, directive) === directive.revision;
  }

  /** Speech onset can reserve a spoken Cancel before the shell reports key-down.
   * This is read-only. Final delivery still requires a validated release. */
  speechCapture(revision: string | undefined, onsetUs: number, allowReleased: boolean): "direct" | "held" | "current" | undefined {
    const state = this.state();
    const directive = this.directive(state);
    const release = revision && this.releasedCapture(revision);
    const direct = this.isDirectHoldRevision(revision, directive);
    if (release) return allowReleased && withinReleasedHold(onsetUs, release) ? (direct ? "direct" : "held") : undefined;
    if (direct) {
      const press = this.activeDirectPress(directive, revision);
      if (press !== undefined && press <= onsetUs && onsetUs <= this.hostNowUs()) return "direct";
      return;
    }
    if (directive.capture && this.resolveCaptureRevision(revision, directive) === directive.revision) {
      return state.mode === "push-to-talk" ? "held" : "current";
    }
  }

  /** The private pipe can outpace either shell POST. Bind its completed pair to the
   * served grant (or a retained recently rotated grant) and consume physical intervals in order,
   * including when both POSTs were lost. */
  private confirmLocalRelease(directive: VoiceListenerDirective, revision: string | undefined, releaseUs: number, utteranceId?: string): boolean {
    if (this.automaticCall) return false;
    const direct = this.servedDirectGrant(directive, revision, true);
    if (!revision || !direct) return false;
    const { press, retired, withdrawnAtUs, issuedAt, holdLimitMs } = direct;
    const now = this.hostNowUs();
    const confirmed = this.releases.get(revision);
    // A retired grant only delivers a hold that finished before withdrawal; a partial hold cut off
    // at or after withdrawal stays refused so its words wait in Recently heard instead of routing.
    if (retired && withdrawnAtUs !== undefined) {
      const releasedBeforeWithdrawal = releaseUs < withdrawnAtUs ||
        (releaseUs === withdrawnAtUs && confirmed?.releasedAtUs === releaseUs);
      if (!releasedBeforeWithdrawal) return false;
    }
    // Keep the physical release in key order while the listener re-decodes audio at the returned cutoff.
    const clippedRetry = revision === this.clippedRetryRevision &&
      confirmed?.releasedAtUs === releaseUs && releaseUs === this.lastLocalReleaseUs;
    const sameUtteranceRetry = utteranceId !== undefined && confirmed?.retryUtteranceId === utteranceId;
    const holdLimitUs = holdLimitMs * 1000;
    if (!Number.isSafeInteger(releaseUs) || (press <= this.lastLocalReleaseUs && !clippedRetry && !sameUtteranceRetry) || releaseUs <= press || releaseUs > now ||
        releaseUs - press >= holdLimitUs || now - releaseUs >= holdLimitUs) return false;
    if (confirmed) {
      if (confirmed.releasedAtUs !== releaseUs) return false;
    } else {
      // Reports may be several holds ahead of decoding. Only contradictory edges
      // inside this interval matter. Older intervals require retained evidence.
      if (press <= this.discardedKeyThrough || this.localKeyHistory.some(edge => press < edge && edge < releaseUs)) return false;
      for (const hold of this.releases.values()) {
        if (press < hold.releasedAtUs && releaseUs > hold.pressedAtUs) return false;
      }
    }
    this.lastLocalReleaseUs = Math.max(this.lastLocalReleaseUs, releaseUs);
    if (releaseUs === this.lastLocalReleaseUs) this.clippedRetryRevision = undefined;
    this.recordRelease(revision, press, releaseUs, issuedAt, false);
    if (this.preview?.directPress !== undefined && this.preview.directPress <= press) this.publish();
    return true;
  }

  classifyUtterance(submitted: string | undefined, releaseUs: number | undefined, capturedAt: number,
    bounds: { owner?: string; startUs?: number; onsetUs?: number; endMs: number; cutOff?: boolean }, utteranceId?: string): UtteranceDisposition {
    const state = this.state();
    const directive = this.directive(state);
    const revision = this.resolveCaptureRevision(submitted, directive);
    if (releaseUs !== undefined) {
      if (!this.confirmLocalRelease(directive, revision, releaseUs, utteranceId)) return { kind: "rejected" };
    } else if (this.isDirectHoldRevision(revision, directive)) {
      return { kind: "rejected" };
    }
    if (this.automaticCall) {
      const { startUs, onsetUs, endMs } = bounds;
      if (releaseUs !== undefined || onsetUs === undefined) return { kind: "rejected" };
      const grant = this.callGrant(bounds.owner, submitted);
      if (!grant) return { kind: "rejected" };
      const phrase = grant.call.take(onsetUs);
      if (!phrase) return { kind: "rejected" };
      const now = this.hostNowUs();
      const issued = phrase.startedUs ?? grant.issuedUs;
      const conflict = this.speech.captureConflict(capturedAt, phrase.overlapJob ? undefined : grant.issuedAt,
        phrase.overlapJob, grant.pendingJob);
      if (startUs === undefined || !Number.isSafeInteger(startUs) || startUs < issued ||
          startUs > onsetUs || onsetUs - startUs > 500_000 || !Number.isSafeInteger(endMs) ||
          endMs * 1000 <= (phrase.stoppedUs ?? onsetUs) || endMs * 1000 > now + 1000 ||
          endMs * 1000 - onsetUs > ((directive.captureSeconds ?? 60) + 3) * 1_000_000 ||
          now - endMs * 1000 > 60_000_000 || conflict) {
        this.publish();
        return { kind: "rejected" };
      }
      // The physical onset can precede the last frame even when recognition
      // arrives on the resumed grant. Carry only the authenticated overlap.
      if (phrase.overlapJob && phrase.stoppedUs !== undefined && onsetUs < phrase.stoppedUs) {
        this.conversation?.readbackOverlap(onsetUs, phrase.overlapJob);
      }
      return { kind: "current" };
    }
    const conflict = this.speech.captureConflict(capturedAt, this.captureGrantTime(revision));
    if (conflict) return { kind: conflict === "while-speaking" ? conflict : "rejected" };
    const current = directive.capture && directive.revision === revision;
    if (releaseUs === undefined && current && state.mode === "push-to-talk") return { kind: "held", revision };
    const { startUs, onsetUs, endMs } = bounds;
    if (startUs !== undefined && (!Number.isSafeInteger(startUs) || startUs < 0)) return { kind: "rejected" };
    if (onsetUs !== undefined && (!Number.isSafeInteger(onsetUs) || startUs === undefined || onsetUs < startUs ||
        !Number.isSafeInteger(endMs) || onsetUs >= endMs * 1000)) return { kind: "rejected" };
    const release = revision ? this.releasedCapture(revision) : undefined;
    if (!release) {
      const automatic = releaseUs === undefined && state.mode === "listening";
      const repliedOver = automatic && !current ? this.repliedOverGrant(bounds.owner, submitted) : undefined;
      if (automatic && bounds.cutOff && (current || repliedOver)) return { kind: "cut-off" };
      if (!repliedOver) return { kind: current ? "current" : "rejected" };
      if (onsetUs === undefined || !Number.isSafeInteger(endMs)) return { kind: "rejected" };
      return { kind: endMs * 1000 <= repliedOver.withdrawnAtUs ? "current" : "cut-off" };
    }
    if (startUs === undefined || !withinReleasedHold(startUs, release) ||
        !Number.isSafeInteger(endMs) || endMs > release.at || startUs >= endMs * 1000) {
      if (releaseUs !== undefined && Number.isSafeInteger(endMs) && endMs > release.at) {
        this.clippedRetryRevision = release.revision;
      }
      return { kind: "cutoff", release };
    }
    // Leave `record.pendingAt` intact until the utterance route finishes routing/accepting and
    // calls `settlePendingRelease` in its `finally`, so a publish during focus wait or routing
    // cannot hand off a deferred reply before the words are routed or a cancel window opens.
    const record = this.releases.get(release.revision);
    if (releaseUs !== undefined && utteranceId) {
      // Each admitted attempt owns its record. Only a refusal before delivery can reopen it for this ID.
      return { kind: "released", release, allowRetry: () => {
        if (record) {
          record.retryUtteranceId = utteranceId;
          record.pendingAt = this.deps.now();
          this.syncReleaseDrainExpiry();
        }
      } };
    }
    return { kind: "released", release };
  }

  private recordRelease(revision: string, pressedAtUs: number, releasedAtUs: number, issuedAt?: number, pending = false) {
    // Bound the drain backlog. Only the audio cutoff rounds down to milliseconds.
    if (pending) this.clearPostDictationGrace();
    const existing = this.releases.get(revision);
    if (!existing && this.releases.size >= 8) this.releases.delete(this.releases.keys().next().value!);
    const pendingAt = pending ? (existing?.pendingAt ?? this.deps.now()) : existing?.pendingAt;
    this.releases.set(revision, { issuedAt, pressedAtUs, releasedAtUs, at: Math.floor(releasedAtUs / 1000),
      ...(pendingAt !== undefined && { pendingAt }) });
    if (pending || !existing) this.syncReleaseDrainExpiry();
  }

  captureGrantTime(revision: string | undefined): number | undefined {
    if (!revision) return;
    const last = this.lastDirective;
    if (last?.directive.capture && last.directive.revision === revision) return last.issuedAt;
    return this.releases.get(revision)?.issuedAt ??
      this.repliedOverGrants.findLast(grant => sharesCaptureGrant(revision, grant.captureRevision, grant.timingRevision))?.issuedAt;
  }

  /**
   * The key-up of a withdrawn release the listener still drains, for the directive's release headers:
   * a release withdrawn before the listener's next poll must still end its capture at key-up, so no
   * audio recorded after the key came up reaches its words.
   */
  withdrawnReleaseBoundary(revision: string | undefined) {
    const record = this.withdrawnRecord(revision);
    return record?.releaseAt !== undefined ? { revision: revision!, at: record.releaseAt } : undefined;
  }

  /**
   * What the shell has confirmed about the key of a refused daemon-directed revision a directive
   * replaced while that key was down, for a capture that ended at `endMs` (host ms):
   * - `settled`: its key-up is known (the post is clipped at it), or a shell report dated at or after the
   *   capture's end still says that press is down, so none of it can follow key-up. Any other post too.
   * - `pending`: the latest report, which still says that press is down, is older than the capture's
   *   end. The next report decides: a key-up, or the heartbeat saying the key is still down.
   * - `unknown`: no fresh report covers it (the shell's lease lapsed, or the key moved without a key-up
   *   for that press). Its words could include speech after key-up, so they must not be kept.
   */
  keyStateFor(revision: string | undefined, endMs: number): "settled" | "pending" | "unknown" {
    const record = this.withdrawnRecord(revision);
    if (!record || record.held !== record.from || record.released || record.releaseAt !== undefined || record.press === null) return "settled";
    const report = this.report;
    if (!report || !this.freshReport() || !report.report.pushToTalk || report.keyChangedHostUs !== record.press) return "unknown";
    return Number.isSafeInteger(endMs) && this.lastReportHostUs >= endMs * 1000 ? "settled" : "pending";
  }

  /**
   * The key-up of `press`, for each daemon-directed revision a directive replaced while that key was
   * down: the listener may still have that revision's capture open when it next polls, and must end
   * it at key-up, not at the poll, so no audio after the key came up reaches the words it keeps.
   */
  private noteKeyUpOfWithdrawnHolds(press: number, releasedAtUs: number) {
    for (const record of this.liveWithdrawals()) {
      if (record.held === record.from && record.press === press && record.releaseAt === undefined) {
        record.releaseAt = Math.floor(releasedAtUs / 1000);
      }
    }
  }

  releasedCapture(revision = this.latestRelease) {
    if (!revision) return undefined;
    const bounds = this.releases.get(revision);
    return bounds && { revision, pressedAtUs: bounds.pressedAtUs, at: bounds.at };
  }

  /**
   * Read the roster from `source` (`wireVoiceNameEvents` passes the name registry), or from
   * nowhere with null, which reads as an empty roster.
   */
  useRoster(source: (() => readonly SpokenName[]) | null): void {
    this.rosterSource = source;
  }

  private freshReport() {
    return this.report && this.deps.now() - this.report.at < VOICE_SHELL_REPORT_LAPSE_MS ? this.report.report : null;
  }

  state(): VoiceState {
    if (!this.deps.enabled(VOICE_FLAG)) {
      this.recorder = undefined;
      this.hotkeyTrial = undefined;
      this.preview = undefined;
      this.lastMode = "off";
      this.pushToTalkSession = undefined;
      this.clearServedLocalGrants();
      this.repliedOverGrants = [];
      return voiceStateOff();
    }
    const now = this.deps.now();
    const config = this.deps.config();
    if (this.hotkeyTrial && this.hotkeyTrial.previous !== config.hotkey) this.hotkeyTrial = undefined;
    const trial = this.hotkeyTrial;
    const listener = this.liveHello();
    const hello = listener?.hello ?? null;
    const refused = this.refused && now - this.refused.at < VOICE_HELLO_LAPSE_MS ? this.refused : null;
    const report = this.freshReport();
    // Keep the known shortcut registration for an established pipe. Key-down itself still expires.
    const retained = (!report || !listener) ? this.retainedDirectListener() : null;
    const captureHello = hello ?? retained?.hello ?? null;
    const holdLimitMs = supportsConfiguredCapture(captureHello) ? VOICE_MAX_HOLD_MS : undefined;
    const registration = report ?? (retained ? this.report?.report : null);
    const manager = this.speech;
    const failure = manager.listenerFailure;
    const reasons = voiceUnavailableReasons({
      listenerFailure: !!failure,
      hello: captureHello,
      shellMicrophone: registration?.microphone ?? null,
    });
    const capabilities: VoiceCapabilities = report ? knownVoiceCapabilities(report.capabilities) : {};
    // A shell can report the permission without repeating it in the optional capability map.
    // Keep the source of a blocking denial visible even when the listener has a grant.
    if (registration?.microphone === "denied") capabilities.microphone = { available: false, reason: "denied" };
    // `listener` is the daemon's own reading and nobody else's: a shell's claim about it is
    // dropped, or a report could say a listener runs while `reasons` says none has said hello.
    // It is present for a live hello, or for a hello the daemon refused, which is how the state
    // says why a listener that is running cannot be heard; otherwise it is absent.
    delete capabilities.listener;
    if (hello) capabilities.listener = { available: true, reason: null };
    else if (refused) capabilities.listener = { available: false, reason: refused.reason };
    if (failure) capabilities.listener = failure;
    const output = hello?.speech;
    const model = this.deps.speechBackend?.model() ?? { ...VOICE_MODEL_STATE_NONE };
    const catalog: VoiceSpeechCatalog = {
      neural: output?.audio && model.status === "ready" ? this.deps.speechBackend?.neural() ?? [] : [],
      system: (output?.systemVoices ?? []).filter(v => /^en(?:[-_]|$)/iu.test(v.language))
        .map(({ id, name, quality }) => ({ id, name, detail: quality })),
    };
    const supervised = !!listener?.speechInstance && manager.announced.has(listener.speechInstance);
    // An unconfirmed stop keeps its recovery code. Otherwise the operator's switch comes first.
    const blocked = failure ?? (config.speech.playback ? speechListenerBlock(hello, supervised, catalog.system.length > 0) : SPEECH_PLAYBACK_OFF);
    const resolved = blocked ? { voice: null, reason: blocked.reason } : resolveSpeechVoice(config, catalog);
    capabilities["speech-output"] = blocked ?? (resolved.voice ? { available: true, reason: null }
      : { available: false, code: "speech_voice_unavailable", reason: resolved.reason });
    const overlay = config.spokenReplies.speakerOverlay && SPEAKER_OVERLAY_FLAGS.every(id => this.deps.enabled(id))
      ? manager.speakerOverlay(config.spokenReplies.liveCaptions, line => this.speakerName(line)) : undefined;
    // The effective setting has three values: hidden, call sign only, or captioned.
    if (overlay?.captions !== this.lastOverlayCaptions) {
      this.lastOverlayCaptions = overlay?.captions;
      this.overlaySettingsRevision++;
    }
    const live = manager.live;
    const job = live ? { id: live.id, purpose: live.purpose, state: live.state, cardId: live.cardId } : null;
    const dedicated = config.listeningMode === "push-to-talk";
    if (dedicated) this.pushToTalkSession ??= randomUUID();
    else this.pushToTalkSession = undefined;
    const confirmed = config.hotkey && registration?.registeredHotkey === config.hotkey && registration.capabilities.hotkey?.available &&
      (!registration.hotkeyError || registration.hotkeyError.chordInForce === config.hotkey);
    if (dedicated && (!confirmed || registration?.pushToTalkSession !== this.pushToTalkSession ||
        this.recorder || (trial && now < trial.expiresAt))) reasons.push("shortcut");
    // A snapshot without a native stamp is dated at the first observed transition.
    const press = this.report?.keyChangedHostUs;
    const validPress = press != null && (!dedicated || press === report?.pushToTalkPressedAtHostUs) &&
      this.hostNowUs() - press < (holdLimitMs ?? VOICE_LEGACY_HOLD_MS) * 1000;
    const mode = voiceMode({
      listeningMode: config.listeningMode,
      enabled: true,
      reasons,
      muted: config.muted,
      callActive: report?.callActive ?? false,
      autoMuteDuringCalls: config.autoMuteDuringCalls,
      pushToTalk: !!report?.pushToTalk && report.pushToTalkSession === this.pushToTalkSession &&
        validPress,
    });
    if (mode !== this.lastMode) {
      // A recovered desktop or listener must observe the new session and a new key-down.
      if (dedicated && mode === "unavailable") this.pushToTalkSession = randomUUID();
      this.lastMode = mode;
      this.modeRevision++;
    }
    const preview = this.preview;
    if (preview && ((preview.directPress === undefined && !voiceCaptures(mode)) || manager.held ||
        (listener ?? retained)?.ownerId !== preview.owner || !this.lastDirective || !this.previewAllowed(preview, this.lastDirective.directive))) {
      this.preview = undefined;
    } else if (preview?.phase && (!config.showTranscript || (preview.expiresAt && now >= preview.expiresAt))) {
      preview.hide();
    }
    const wakeWord = this.conversation?.current ? undefined : this.alwaysOnWakeWord();
    const state: VoiceState = {
      ...(this.preview?.phase && { transcript: { style: config.transcriptStyle, corner: config.transcriptCorner,
        phase: this.preview.phase, text: transcriptTail(this.preview.text, config.transcriptWords) } }),
      ...(holdLimitMs !== undefined && { holdLimitMs }),
      ...(dedicated && captureHello?.backend === "fluidaudio" && captureHello.version === "4.3" && this.deps.enabled(VOICE_LOCAL_HOLDS_FLAG) &&
        // Always false: an older desktop withholds the pipe press during a call when this is true,
        // while this daemon authorizes that hold, so the indicator would claim a capture it never made.
        { localHoldPolicy: { autoMuteDuringCalls: false } }),
      ...(this.pushToTalkSession && { pushToTalkSession: this.pushToTalkSession }),
      ...(mode === "push-to-talk" && this.pushToTalkSession && this.holdBlock?.press === this.report?.keyChangedHostUs &&
        { pushToTalkBlocked: this.holdBlock!.reason }),
      planFormsByVoice: config.planFormsByVoice,
      ...(this.deps.enabled(VOICE_SPOKEN_REPLIES_FLAG) && {
        callHold: { ...this.callHolds.summary(), muting: this.mutingForCall(), call: this.callActive() }, speakerMuteRevision: this.speakerMuteRevision,
      }),
      muted: config.muted,
      mode,
      ...(mode === "listening" && wakeWord !== undefined && { wakeWord: { word: wakeWord, heard: this.wakePhrases.heardUntil(now) !== null } }),
      ...(wakeWord !== undefined && { alwaysOnWakeWord: wakeWord }),
      speech: { ...resolved, job, overlaySettingsRevision: this.overlaySettingsRevision, ...(overlay && { overlay }),
        lastAudition: manager.lastAudition, catalog, model },
      modeVersion: { source: this.source, revision: this.modeRevision },
      reasons,
      ...(captureHello && { listenerMicrophone: captureHello.microphone }),
      capabilities,
      configuredHotkey: config.hotkey,
      ...(trial && (now < trial.expiresAt
        ? { pendingHotkey: trial.chord, pendingHotkeyId: trial.id }
        : { expiredHotkey: trial.chord })),
      ...(this.recorder && {
        recordingHotkey: true, recordingHotkeyId: this.recorder,
        ...(report?.registeredHotkey === null && report.capabilities.hotkey?.recordingId === this.recorder && { recordingHotkeyReady: true }),
      }),
      registeredHotkey: report?.registeredHotkey ?? null,
      hotkeyError: report?.hotkeyError ?? null,
      model: this.deps.model?.() ?? { ...VOICE_MODEL_STATE_NONE },
      roster: [...(this.rosterSource?.() ?? [])],
    };
    if (this.conversation && this.deps.enabled(VOICE_CONVERSATION_FLAG)) {
      const unavailable = !this.deps.enabled(VOICE_SPOKEN_REPLIES_FLAG) ? "Turn on Spoken inbox announcements."
        : !config.speech.playback ? "Turn on Speak replies aloud."
        : listenerBlock(state, this.conversationListener(), this.callDetected(), !!this.qualifiedRoute()) ??
          speechListenerBlock(hello, supervised, false)?.reason ?? null;
      state.conversation = this.conversation.projection(unavailable, config.listeningMode);
    }
    return state;
  }

  routingState() {
    const { mode, roster, holdLimitMs } = this.state();
    const hello = this.captureListener()?.hello;
    const reported = hello?.backend ?? null;
    const backend = reported && this.backendSelected(reported) ? reported : null;
    const longCapture = backend === "fluidaudio" && Number(hello?.version.split(".")[1] ?? 0) >= 2;
    const config = this.deps.config();
    const captureSeconds = longCapture ? (holdLimitMs !== undefined ? config.captureSeconds : 60) : undefined;
    return { mode, roster, backend, holdLimitMs, captureSeconds, reportsSpeechOnset: hello?.reportsSpeechOnset === true,
      separatorWord: config.separatorWord, wakeWord: this.alwaysOnWakeWord(), prefixRecovery: this.deps.enabled(VOICE_PREFIX_RECOVERY_FLAG),
      cardFill: this.deps.enabled(VOICE_CARD_FILL_FLAG),
      focusBringsForward: config.focusBringsForward };
  }

  /**
   * The microphone permission the `voice-microphone` Setup row reports. A live denial from either
   * source wins, as it does for the `microphone` reason. Otherwise the newest reading counts, so
   * a denial that has lapsed gives way to a newer grant from the other source (the app was
   * allowed in System Settings and quit, then a listener said granted), while a lapsed denial
   * with nothing newer still stands. Null until one of them has said anything.
   */
  microphoneReading(): VoiceMicrophoneReading | null {
    const now = this.deps.now();
    const lapse: Record<VoiceMicrophoneReading["source"], number> = {
      listener: VOICE_HELLO_LAPSE_MS,
      shell: VOICE_SHELL_REPORT_LAPSE_MS,
    };
    const readings = Object.values(this.microphone).filter((entry) => entry !== undefined);
    const liveDenial = readings.find((entry) =>
      entry.reading.permission === "denied" && now - entry.at < lapse[entry.reading.source]);
    if (liveDenial) return { ...liveDenial.reading };
    const newest = readings.sort((a, b) => b.at - a.at)[0];
    return newest ? { ...newest.reading } : null;
  }

  /** The input devices the live listener listed, or null with no live hello. */
  listenerDevices(): VoiceInputDevice[] | null {
    return this.liveHello()?.hello.devices.map((device) => ({ ...device })) ?? null;
  }

  /**
   * A granted listener can replace a helper still waiting for access. Once granted, only
   * that process can renew its lease until it reports denial or its heartbeat lapses.
   */
  acceptHello(id: string | undefined, hello: VoiceListenerHello, speechInstance?: string, capturePid?: number, formActivity = false): VoiceHelloResult {
    const at = this.deps.now();
    const live = this.captureListener();
    const ownerId = live?.ownerId;
    const protocol = VOICE_LISTENER_PROTOCOL_VERSION;
    const major = voiceProtocolMajor(hello.version);
    if (major !== VOICE_LISTENER_PROTOCOL_MAJOR) {
      const reason = `The listener speaks protocol ${hello.version}, and this Mission Control speaks ${VOICE_LISTENER_PROTOCOL_VERSION}. Update whichever is older.`;
      if (!ownerId || ownerId === id) {
        this.hello = null;
        this.refused = { at, reason };
        this.publish();
      }
      return { ok: false, error: "unsupported_protocol", reason, protocol };
    }
    if (!id || !VoiceListenerIdSchema.safeParse(id).success) {
      return { ok: false, error: "invalid_listener_id", reason: "Send a UUID for this listener process.", protocol };
    }
    if (speechInstance) {
      const exited = this.speech.launchExited(speechInstance);
      if (exited === undefined) return { ok: false, error: "launch_unavailable", reason: "The launch record is unavailable.", protocol };
      if (exited) return { ok: false, error: "listener_exited", reason: "The supervisor reported this launch exited.", protocol };
    }
    if (!this.backendSelected(hello.backend)) {
      return { ok: false, error: "backend_not_selected", reason: "A different voice backend is selected.", protocol };
    }
    const takesOver = hello.microphone === "granted" && live?.hello.microphone !== "granted";
    if (ownerId && ownerId !== id && !takesOver) {
      return { ok: false, error: "listener_in_use", reason: "Another voice listener is active.", protocol };
    }
    if (this.hello && !this.liveHello()) this.conversation?.retire();
    // Observe a missed listener lapse before renewal can reuse the desktop's held key.
    if (this.hello && !live) this.directive();
    // A denied helper exits immediately. Keep its permission reading but release its capture.
    const nextOwnerId = hello.microphone === "denied" ? null : id;
    if (!ownerId || ownerId !== nextOwnerId || live?.hello.backend !== hello.backend ||
        live.speechInstance !== speechInstance || live.captureProof?.pid !== capturePid) {
      this.lastDirective = undefined;
      this.clearPostDictationGrace();
      this.clearServedLocalGrants();
      this.repliedOverGrants = [];
      this.releases.clear();
      this.clearReleaseDrainExpiry();
      this.latestRelease = undefined;
    }
    // A daemon-chosen byte binds this lease to a fresh kernel lock. A caller
    // cannot select a byte already locked by an unrelated process.
    const captureProof = capturePid === undefined ? undefined :
      live?.ownerId === id && live.captureProof?.pid === capturePid ? live.captureProof :
      { pid: capturePid, offset: randomInt(1, 2 ** 48 - 1) };
    this.hello = { at, ownerId: nextOwnerId, speechInstance, captureProof, hello, formActivity };
    this.refused = null;
    this.microphone.listener = { at, reading: { permission: hello.microphone, source: "listener" } };
    this.publish();
    return { ok: true, protocol, ...(captureProof && { captureOffset: captureProof.offset }) };
  }

  /** Apply dated key events in capture order, independently of heartbeat or request arrival time. */
  acceptShellReport(report: VoiceShellReport): void {
    const at = this.deps.now();
    let observedAt = at;
    const order = report.reportedAtHostUs;
    if (this.lastReportHostUs >= 0 && (order === undefined || order <= this.lastReportHostUs)) return;
    if (order !== undefined) {
      const ageMs = (this.hostNowUs() - order) / 1000;
      if (ageMs < 0 || ageMs >= VOICE_SHELL_REPORT_LAPSE_MS) return;
      observedAt -= ageMs;
      this.lastReportHostUs = order;
    }
    // Apply a missed lapse before a new snapshot can restore the previous mode.
    // This revokes its held and released revisions just as the timer would.
    const expired = this.report && at - this.report.at >= VOICE_SHELL_REPORT_LAPSE_MS;
    if (expired) this.directive();
    // A call that lapsed with no report to say so ends here, logged with its own holder, before the
    // new report can replace the holder or restore the call: its end lines must not name the next one.
    // Only the call line moves: a hold line is written when the held list itself starts or ends, which a
    // late report that keeps the call going does not do.
    // A call that lapsed with no report to say so ends here, logged with its own holder, before the new report
    // replaces anything. A report that ends it is the end, and holders sampled after it belong to a later call;
    // otherwise the lapse is bounded by the last report it had.
    if (expired && this.report?.report.callActive) {
      this.logCallCleared(this.deps.now(), "shell-report-lapsed", !report.callActive ? report.reportedAtHostUs : undefined);
    }
    // This report is a reading of who holds the microphone, with a sample time of its own: the shell's, or
    // the daemon's own reading when it carried none. A report that starts a call is where that call begins.
    const sampleUs = report.reportedAtHostUs ?? this.hostNowUs();
    if (report.callActive && !this.callActive()) this.callFloorUs = sampleUs;
    // A report that omits the list (an older shell, or a field the schema discarded) read nobody: it is a reading
    // like any other, so the current holder is `unknown` and the end lines still fall back to the last identified one.
    this.addHolderSample(report.callApps ?? [], sampleUs, report.capabilities["call-detection"]?.available === false);
    this.reportSampleUs = sampleUs;
    const pushToTalk = report.pushToTalk && order !== undefined;
    const lastChange = this.report?.keyChangedHostUs ?? null;
    const heldSince = this.report?.report.pushToTalk && !expired ? lastChange : null;
    const stamp = pushToTalk ? report.pushToTalkPressedAtHostUs : report.pushToTalkReleasedAtHostUs;
    const eventAt = stamp !== undefined && order !== undefined && stamp <= order ? stamp : undefined;
    const latestKey = Math.max(lastChange ?? -1, this.lastPhysicalKeyHostUs, this.lastLocalReleaseUs);
    const staleKey = eventAt !== undefined && (eventAt < latestKey ||
      (eventAt === latestKey && pushToTalk && !this.report?.report.pushToTalk));
    // Snapshot order was already checked. A recovered old key event cannot undo
    // a newer transition, but the call, permission and lease readings are fresh.
    // A snapshot can date a hold after the physical key is already up. Only a
    // known physical event proves that an earlier key-up belongs to an old hold.
    const ambiguousRelease = staleKey && !pushToTalk && heldSince !== null && eventAt > this.lastPhysicalKeyHostUs;
    const down = staleKey ? heldSince !== null && !ambiguousRelease : pushToTalk;
    const held = !down && heldSince !== null && this.state().mode === "push-to-talk"
      ? this.directive() : null;
    let keyChangedHostUs = lastChange;
    if (!staleKey && eventAt !== undefined) keyChangedHostUs = eventAt;
    else if (down !== (heldSince !== null)) keyChangedHostUs = order ?? null;
    if (eventAt !== undefined && (!staleKey || ambiguousRelease)) this.lastPhysicalKeyHostUs = eventAt;
    if ((this.lastDirective?.directive.localHold || this.servedLocalGrants.length > 0) &&
        keyChangedHostUs !== null && keyChangedHostUs !== lastChange) {
      this.localKeyHistory.push(keyChangedHostUs);
      if (this.localKeyHistory.length > 16) this.discardedKeyThrough = this.localKeyHistory.shift()!;
    }
    this.report = { at: observedAt, keyChangedHostUs, report: { ...report, pushToTalk: down } };
    if (down) this.clearPostDictationGrace();
    // Sticky for its press: a report that omits the flag cannot say a lost press reached the listener.
    if (down && report.pushToTalkUndelivered && report.pushToTalkPressedAtHostUs === keyChangedHostUs) {
      this.undeliveredPress = keyChangedHostUs ?? undefined;
    }
    if (report.microphone) this.microphone.shell = { at: observedAt, reading: { permission: report.microphone, source: "shell" } };
    if (held?.capture && !staleKey && heldSince !== null && eventAt !== undefined &&
        eventAt - heldSince < this.holdLimitMs() * 1000 &&
        report.pushToTalkSession === this.pushToTalkSession && awaitingVoiceHold(this.state().mode)) {
      const issuedAt = this.lastDirective!.issuedAt;
      this.directive();
      // Only a hold whose directive/grant was served to a listener can be draining on the listener.
      if (!this.releases.has(held.revision)) this.recordRelease(held.revision, heldSince, eventAt, issuedAt, issuedAt !== undefined && !this.accounted(heldSince));
      this.latestRelease = held.revision;
      // If the listener already posted and settled dictation before this shell key-up report arrived,
      // arm the post-dictation grace now that key-down has cleared.
      if (issuedAt !== undefined && !this.dictationOpen() && !this.pendingReleaseOpen()) this.armPostDictationGrace();
    }
    if (!down && !staleKey && heldSince !== null && eventAt !== undefined) this.noteKeyUpOfWithdrawnHolds(heldSince, eventAt);
    const trial = this.hotkeyTrial;
    if (trial && !this.recorder && order !== undefined && order > trial.requestedAtUs &&
        this.state().pendingHotkey === trial.chord && report.capabilities.hotkey?.available) {
      if (report.hotkeyError?.trialId === trial.id) this.hotkeyTrial = undefined;
      else if (!report.hotkeyError && report.registeredHotkey === trial.chord) {
        this.deps.saveHotkey?.(trial.chord);
        this.hotkeyTrial = undefined;
      }
    }
    this.publish();
  }

  /** Recompute and tell every subscriber, then arm the timer for the next lapse. */
  publish(): VoiceState {
    // stopAll can publish synchronously. A switch publishes only the new owner.
    if (this.conversation?.changing) return this.state();
    // Nested publications (the speech manager's) run at once, as they always have. Only a held-list
    // change that lands mid-publication waits for it to end (`callHolds.changed`).
    if (this.publishing) return this.publishOnce();
    this.publishing = true;
    let state: VoiceState;
    try { state = this.publishOnce(); }
    finally { this.publishing = false; }
    if (this.republish) {
      this.republish = false;
      state = this.publish();
    }
    return state;
  }

  private publishOnce(): VoiceState {
    if (this.hello && !this.backendSelected(this.hello.hello.backend)) {
      this.hello = null;
      this.lastDirective = undefined;
      this.clearServedLocalGrants();
      this.repliedOverGrants = [];
    }
    const enabled = this.deps.enabled(VOICE_FLAG);
    // Held lines store spoken words, and only Voice with the preview on can show or clear them.
    // Without either, they are deleted: at daemon start, when a flag turns off, or once the preview is retired.
    if (!enabled || !this.deps.enabled(VOICE_SPOKEN_REPLIES_FLAG)) this.callHolds.discardIfAny();
    this.conversation?.availability(enabled && this.deps.enabled(VOICE_CONVERSATION_FLAG) &&
      this.state().conversation?.unavailable === null);
    this.conversation?.revalidate();
    this.manager?.setEnabled(enabled);
    const config = enabled ? this.deps.config() : undefined;
    const automatic = config?.listeningMode === "always-on";
    const muted = automatic && config.muted;
    // Whether or not a directive is computed meanwhile: Voice off computes none.
    if (this.listeningStopped()) this.noteListeningStopped();
    // An open phrase must not outlive the rule that opened it, or the capture it belongs to.
    if (this.listeningStopped() || this.wakeWordGate("finished") === undefined) this.wakePhrases.clear();
    const playbackOff = config?.speech.playback === false;
    const becomingOff = playbackOff && !this.playbackOff;
    this.playbackOff = playbackOff;
    if (becomingOff) this.manager?.stopAll(undefined, "playback-off");
    else if (muted || config?.listeningMode === "push-to-talk" || (automatic && config.autoMuteDuringCalls &&
        this.report?.report.callActive && this.deps.now() - this.report.at < VOICE_SHELL_REPORT_LAPSE_MS)) {
      // A routing question stops for three different reasons: say which one, since only the call is the detector's.
      this.manager?.stopAll("ask", muted ? "muted" : config?.listeningMode === "push-to-talk" ? "push-to-talk" : "call-auto-mute");
    }
    // A call that mutes (Mute spoken replies during calls) silences every line while it lasts. One
    // that also holds (Hold muted replies for after the call) starts and ends once each: its start
    // retires every line waiting or playing, keeping each announcement in the held list, and stops
    // Mission Control's own lines too. Its end plays nothing: the list waits for the operator.
    const conditions = this.holdInputs();
    const holding = holdRuleMet(conditions);
    const muting = muteRuleMet(conditions);
    // The call itself is logged whether or not Voice is on: only whether lines are muted or held depends on the flags.
    this.logCall(conditions, muting, holding);
    if (muting !== this.mutingCall) {
      this.mutingCall = muting;
      this.logMute(muting, conditions);
    }
    if (holding !== this.holdingCall) {
      this.holdingCall = holding;
      this.logHold(holding, conditions);
      if (holding) this.callHolds.callStarted();
      else this.callHolds.callEnded();
    }
    this.holdConditions = conditions;
    if (holding) {
      this.manager?.holdAnnouncementsForCall((announcement, delivered) => { this.holdLine(announcement, delivered); });
      this.manager?.stopAll(undefined, "call-hold");
    } else if (enabled && muting) {
      // Without the hold, a call that mutes still silences every spoken line, even with call
      // auto-mute off: announcements, replies, a focus confirmation whatever its stage, a voice
      // sample and a routing question. One already handed to the listener stops through the
      // listener's stop handshake. A call that does not mute reaches none of this: what is playing
      // keeps playing.
      this.manager?.stopAll(undefined, "call");
    } else if (enabled && this.state().mode === "push-to-talk") {
      this.manager?.stopAll("confirmation", "push-to-talk");
      // Pressing the talk key interrupts a spoken reply, and that press is then recorded.
      // Record `interruptedPress` before `interruptForPress()` because `stop()` synchronously
      // re-enters `publishOnce()` via `deps.changed()`.
      const press = this.report?.keyChangedHostUs;
      const job = this.manager?.live?.id;
      if (press != null && this.interruptedPress?.press !== press && this.manager?.held) {
        this.interruptedPress = { session: this.pushToTalkSession, press };
        if (job) this.conversation?.input.interrupt(press, job);
        this.manager.interruptForPress();
        console.warn(`[voice] talk key interrupted a spoken reply pressUs=${press}`);
      }
    }
    this.manager?.revalidate();
    const state = this.state();
    const computed = !!this.lastDirective;
    if (this.lastDirective) {
      const directive = this.directive(state);
      this.wakePhrases.captureChanged();
      if (state.wakeWord) state.wakeWord.heard = this.wakePhrases.heardUntil(this.deps.now()) !== null;
      if (this.preview && !this.previewAllowed(this.preview, directive)) {
        this.preview = undefined;
        delete state.transcript;
      }
    }
    const blocked = this.trackHoldBlock(state, computed);
    this.reconcileFormCaptures();
    if (blocked) state.pushToTalkBlocked = blocked;
    else delete state.pushToTalkBlocked;
    for (const listener of Array.from(this.listeners)) {
      try { listener(state); }
      catch (error) { console.warn("[voice] state listener failed:", error); }
    }
    this.arm(state);
    // After every listener has this state: a deferred line starts once the talk key is released,
    // and the frames it causes follow, never precede, the one that released it.
    this.manager?.resume();
    return state;
  }

  /**
   * The indicator says "Listening while held" from the desktop's key-down. Follow whether the daemon
   * actually authorizes capture for that press, so the state can say it does not, and so a hold that
   * ends without one is reported instead of vanishing. Returns the block for the current press.
   */
  private trackHoldBlock(state: VoiceState, computed: boolean): VoiceHoldBlock | undefined {
    const press = this.report?.keyChangedHostUs ?? null;
    const holding = !!state.pushToTalkSession && state.mode === "push-to-talk" && press !== null;
    const previous = this.holdBlock;
    if (previous && (!holding || previous.press !== press)) {
      this.holdBlock = undefined;
      // The key-up's own stamp when it ended the hold; otherwise the hold ended now (a lapse or the watchdog).
      const endedUs = !holding && press !== null && press > previous.press ? press : this.hostNowUs();
      this.scheduleUnheardHold(previous, endedUs);
    }
    if (!holding) return;
    const reason = this.holdReason(state, computed);
    if (!reason) {
      this.holdBlock = undefined;
      return;
    }
    if (this.holdBlock?.press !== press || this.holdBlock.reason !== reason) {
      const live = this.liveWithdrawals();
      // A press inside a direct grant's served interval, reported only after the daemon withdrew that
      // grant, was captured under it: the listener opens on the pipe edge before the shell report arrives.
      // It wins over the change this very report caused: that one withdrew a later grant the press predates.
      const covering = live.find(withdrawal =>
        withdrawal.servedUs !== undefined && withdrawal.atUs !== undefined && withdrawal.servedUs <= press && press < withdrawal.atUs);
      if (covering) this.noteDelayedHold(covering, press);
      const known = live.findLast(withdrawal => withdrawal.held !== undefined && withdrawal.press === press);
      const detail = reason !== "grant" ? "" : covering ? this.grantChangeDetail(`${covering.from}:${press}`)
        : known ? this.grantChangeDetail(known.held) : " changed=none";
      console.warn(`[voice] push-to-talk hold has no capture reason=${reason} pressUs=${press}${detail}`);
    }
    this.holdBlock = { press, reason };
    return reason;
  }

  /**
   * The shell's key-down for `press` arrived after the daemon withdrew the direct grant it was captured
   * under: record that hold as withdrawn while held, as if the press had been known then.
   */
  private noteDelayedHold(change: VoiceGrantChange, press: number) {
    const held = `${change.from}:${press}`;
    if (this.withdrawnRecord(held)) return;
    this.withdrawals.push({ ...change, held, press, at: this.deps.now() });
  }

  /**
   * Record, and log without any name, why a served Direct push-to-talk grant, or the revision of a
   * daemon-directed hold whose key is down, was withdrawn or replaced. `held` is the revision the
   * held press was captured under, if a press was down.
   */
  private noteGrantChange(from: string, held: string | undefined, to: string | undefined, directive: VoiceListenerDirective,
    causes: Array<string | false>, press: number | null) {
    const changed = causes.filter((cause): cause is string => !!cause).join(",") || "other";
    const atUs = this.hostNowUs();
    const direct = held !== from;
    const servedUs = direct ? this.directCapture?.grantFromUs : undefined;
    // A record lasts as long as a hold under it can still post: the rest of the hold, then the bounded
    // wait for a released hold's dictation. However many revisions follow, none evicts it sooner.
    this.liveWithdrawals();
    this.withdrawals.push({ from, held, to, changed, revision: directive.revision, press, atUs, at: this.deps.now(),
      ...(servedUs !== undefined && { servedUs }) });
    const subject = held === from ? `hold revision ${directive.capture ? "replaced" : "withdrawn"}` : `grant ${to ? "replaced" : "withdrawn"}`;
    console.warn(`[voice] push-to-talk ${subject} changed=${changed} heldPressUs=${press ?? "none"} ` +
      `grant=${from} next=${to ?? "none"} revision=${directive.revision}`);
  }

  /**
   * Record a released hold whose delivery right this directive took away before it posted, so that its
   * post is still recognized as a push-to-talk message and refused into Recently heard with its words.
   */
  private noteWithdrawnRelease(revision: string, releaseAt: number, directive: VoiceListenerDirective, causes: Array<string | false>) {
    if (this.withdrawnRecord(revision)) return;
    const changed = causes.filter((cause): cause is string => !!cause).join(",") || "other";
    this.withdrawals.push({ from: revision, held: revision, changed, revision: directive.revision, press: null,
      at: this.deps.now(), released: true, releaseAt });
    console.warn(`[voice] push-to-talk released hold withdrawn changed=${changed} revision=${revision} next=${directive.revision}`);
  }

  /**
   * For a log line about the capture `revision` (a direct hold's `<grant>:<pressUs>`, or a
   * daemon-directed hold's revision): what withdrew the grant or revision it was captured under and
   * the revision that followed, or ` changed=none` when the daemon withdrew neither, so the reader
   * knows the cause lay elsewhere.
   */
  grantChangeDetail(revision: string | undefined): string {
    // A direct hold's revision is `<grant>:<pressUs>`: the grant's own withdrawal explains it even when
    // the daemon never heard of the press.
    const change = this.withdrawnRecord(revision) ||
      (revision === undefined ? undefined : this.liveWithdrawals().findLast(record => revision.startsWith(record.from + ":")));
    if (!change) return " changed=none";
    return ` changed=${change.changed} grant=${change.from} next=${change.to ?? "none"} nextRevision=${change.revision}`;
  }

  /**
   * Whether `revision` names a hold, direct or daemon-directed, whose grant or revision the daemon
   * withdrew while its key was down.
   */
  grantWithdrawnDuringHold(revision: string | undefined): boolean {
    return !!this.withdrawnRecord(revision);
  }

  /**
   * What withdrew the grant or revision of such a hold (`changed` of its log line), and whether the
   * key was still down then (`whileHeld`) rather than after its release, if anything did.
   */
  withdrawnHoldCause(revision: string | undefined): { changed: string; whileHeld: boolean } | undefined {
    const record = this.withdrawnRecord(revision);
    return record && { changed: record.changed, whileHeld: !record.released };
  }

  /**
   * `anchor` without the names that left the roster longer ago than any hold could still post: no
   * hold still in flight can have been spoken to them. Records when each anchored name left.
   */
  private withoutLongDeparted(anchor: RosterBinding, binding: RosterBinding): RosterBinding {
    const now = this.deps.now();
    const lifetimeMs = this.holdPostWindowMs();
    const present = binding.owners;
    const anchored = [...anchor.owners.keys()];
    // Expire first: a name gone past its window is unbound even if it returns now, under any owner.
    const expired = new Set([...anchored].filter(spoken => {
      const left = this.departedNames.get(spoken);
      return left !== undefined && now - left >= lifetimeMs;
    }));
    for (const spoken of anchored) {
      if (expired.has(spoken) || present.has(spoken)) this.departedNames.delete(spoken);
      else if (!this.departedNames.has(spoken)) this.departedNames.set(spoken, now);
    }
    for (const spoken of this.departedNames.keys()) if (!anchor.owners.has(spoken)) this.departedNames.delete(spoken);
    return expired.size ? bindingOf(new Map([...anchor.owners].filter(([spoken]) => !expired.has(spoken)))) : anchor;
  }

  /** Why the press now down captures nothing, if it does not. */
  private holdReason(state: VoiceState, computed: boolean): VoiceHoldBlock | undefined {
    const press = this.report?.keyChangedHostUs ?? null;
    if (!state.pushToTalkSession || state.mode !== "push-to-talk" || press === null) return;
    // No directive computed since the listener's hello means none was served to cover this press.
    // A direct hold opens only on the desktop's pipe edge, so a press the desktop could not hand over
    // is not captured even under a directive that authorizes it.
    const undelivered = !!state.localHoldPolicy && this.undeliveredPress === press;
    return (computed ? this.captureBlock : "listener") ?? (undelivered ? "listener" : undefined);
  }

  /**
   * A directive poll can change what the daemon authorizes for the held press with nothing else
   * publishing, such as the listener's first poll after a press. Publish only when it changes the
   * hold's block, so an authorized press stops reading Not listening.
   */
  refreshHoldBlock(state = this.state()): void {
    const press = this.report?.keyChangedHostUs ?? null;
    const published = this.holdBlock?.press === press ? this.holdBlock.reason : undefined;
    if (this.holdReason(state, !!this.lastDirective) !== published) this.publish();
  }

  private scheduleUnheardHold(hold: { press: number; reason: VoiceHoldBlock }, endedUs: number): void {
    const entry = { ...hold, holdMs: Math.max(0, Math.round((endedUs - hold.press) / 1000)), endedAt: this.deps.now(), timer: null as unknown };
    this.unheardHolds.push(entry);
    entry.timer = this.schedule(() => this.settleUnheardHold(entry), VOICE_HOLD_NOT_SENT_GRACE_MS);
  }

  /** Report a hold the daemon could not authorize, unless the listener has reported it first. */
  private settleUnheardHold(entry: VoiceStateStore["unheardHolds"][number]): void {
    if (!this.unheardHolds.includes(entry)) return;
    // A released capture still decoding or posting will report its own outcome, with its words.
    if (!this.accounted(entry.press) && this.dictationOpen() && this.deps.now() - entry.endedAt < this.dictationWaitMs()) {
      entry.timer = this.schedule(() => this.settleUnheardHold(entry), VOICE_HOLD_NOT_SENT_GRACE_MS);
      return;
    }
    this.unheardHolds.splice(this.unheardHolds.indexOf(entry), 1);
    if (this.accounted(entry.press) || !this.deps.enabled(VOICE_FLAG)) return;
    console.warn(`[voice] push-to-talk hold not sent reason=${entry.reason} holdMs=${entry.holdMs} pressUs=${entry.press}`);
    const event = { reason: entry.reason, holdMs: entry.holdMs, pressUs: entry.press };
    for (const listener of Array.from(this.holdNotSentListeners)) {
      try { listener(event); }
      catch (error) { console.warn("[voice] hold notice listener failed:", error); }
    }
  }

  /**
   * A posted utterance or a listener drop report. A direct hold's revision names its press, so the
   * outcome accounts for that hold alone; a late one from an earlier hold cannot hide this one's
   * notice. Any other revision accounts for every hold pressed before it arrived.
   */
  noteListenerOutcome(revision?: string): void {
    const press = Number(revision?.match(/:(\d+)$/u)?.[1] ?? Number.NaN);
    if (Number.isSafeInteger(press) && this.localKeyHistory.includes(press)) {
      this.accountedPresses.add(press);
      if (this.accountedPresses.size > 16) this.accountedPresses.delete(this.accountedPresses.values().next().value!);
    } else {
      this.lastListenerOutcomeUs = this.hostNowUs();
    }
  }

  private accounted(press: number): boolean {
    return this.accountedPresses.has(press) || this.lastListenerOutcomeUs >= press;
  }

  /** Called once for each dedicated hold that ended with no capture the daemon could accept. */
  onHoldNotSent(listener: (event: VoiceHoldNotSent) => void): () => void {
    this.holdNotSentListeners.add(listener);
    return () => { this.holdNotSentListeners.delete(listener); };
  }

  private schedule(fn: () => void, ms: number): unknown {
    return (this.deps.setTimer ?? ((callback: () => void, delayMs: number) => {
      const handle = setTimeout(callback, delayMs);
      handle.unref?.();
      return handle;
    }))(fn, ms);
  }

  onChange(listener: (state: VoiceState) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Drop every reading and timer. For a test's teardown and the daemon's shutdown. */
  reset(): void {
    this.formCaptures.reset();
    this.automaticCall?.dispose();
    this.automaticCall = undefined;
    this.resumedGrant = undefined;
    this.conversation?.dispose();
    this.conversation = undefined;
    for (const check of this.onsetChecks.values()) check.finish(false);
    this.preview = undefined;
    this.wakePhrases.clear();
    this.recorder = undefined;
    this.hotkeyTrial = undefined;
    if (this.manager) this.manager.dispose();
    else this.deps.speechBackend?.synthesizer.stop();
    this.manager = undefined;
    this.playbackOff = false;
    this.held?.stopPlayback(false);
    this.held = undefined;
    this.heldJob = undefined;
    this.holdingCall = false;
    this.mutingCall = false;
    this.holderSamples = [];
    this.evictedHolder = undefined;
    this.callFloorUs = undefined;
    this.reportSampleUs = undefined;
    this.pushToTalkSession = undefined;
    this.directCapture = undefined;
    this.clearServedLocalGrants();
    this.servedOnsetGrants = 0;
    this.closedPreviewThroughUs = -1;
    this.lastLocalReleaseUs = -1;
    this.interruptedPress = undefined;
    this.clippedRetryRevision = undefined;
    this.localKeyHistory = [];
    this.discardedKeyThrough = -1;
    this.lastReportHostUs = -1;
    this.lastPhysicalKeyHostUs = -1;
    this.releases.clear();
    this.clearReleaseDrainExpiry();
    this.latestRelease = undefined;
    this.forgetWithdrawals();
    this.stoppedListeningAt = undefined;
    this.holdRoster = undefined;
    this.previousBinding = undefined;
    this.departedNames.clear();
    this.dictation = undefined;
    this.repliedOverGrants = [];
    this.cancelWindowUntil = 0;
    this.clearCancelWindowExpiry();
    this.clearPostDictationGrace();
    clearTimeout(this.dictationExpiry);
    for (const hold of this.unheardHolds) (this.deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>)))(hold.timer);
    this.unheardHolds = [];
    this.holdBlock = undefined;
    this.captureBlock = undefined;
    this.lastListenerOutcomeUs = -1;
    this.accountedPresses.clear();
    this.undeliveredPress = undefined;
    this.lastDirective = undefined;
    this.grants?.close();
    this.cancelWindowOpen = false;
    this.cancelWindowClosedUs = -1;
    this.wakePhrases.clear();
    this.resolvingOpen = false;
    this.grants = undefined;
    this.hello = null;
    this.refused = null;
    this.report = null;
    this.microphone = {};
    this.disarm();
  }

  private arm(state: VoiceState): void {
    this.disarm();
    if (!this.deps.enabled(VOICE_FLAG)) return;
    const now = this.deps.now();
    const waitingForProcess = this.manager?.live?.state === "ready" &&
      (!this.captureGrants.load() || [...this.captureGrants.entries.values()].some(grant => grant.process));
    const lapses = [
      this.hotkeyTrial?.expiresAt,
      waitingForProcess ? now + 100 : null,
      this.hello ? this.hello.at + VOICE_HELLO_LAPSE_MS : null,
      this.refused ? this.refused.at + VOICE_HELLO_LAPSE_MS : null,
      this.report ? this.report.at + VOICE_SHELL_REPORT_LAPSE_MS : null,
      state.wakeWord?.heard ? this.wakePhrases.heardUntil(now) : null,
    ].filter((at): at is number => at != null && at > now);
    if (this.preview?.expiresAt) lapses.push(Math.max(now, this.preview.expiresAt));
    const press = this.preview?.directPress ?? (state.mode === "push-to-talk" ? this.report?.keyChangedHostUs : null);
    if (press != null) {
      // Publication may have crossed the cutoff. Recompute immediately in that case.
      lapses.push(now + Math.max(0, (state.holdLimitMs ?? VOICE_LEGACY_HOLD_MS) - (this.hostNowUs() - press) / 1000));
    }
    if (lapses.length === 0) return;
    const wait = Math.min(...lapses) - now;
    this.timer = this.schedule(() => {
      this.timer = null;
      this.publish();
    }, wait);
  }

  private disarm(): void {
    if (this.timer === null) return;
    (this.deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = null;
  }
}

/** The daemon's one store. Routes, the registry's snapshot and the event wiring read this. */
export const voiceStateStore = new VoiceStateStore({
  now: () => performance.now(),
  enabled: featureEnabled,
  config: getVoiceConfig,
  saveHotkey: hotkey => { setVoiceConfig({ hotkey }); },
  model: () => voiceModelManager.state(),
  announcementClaims,
  callHolds: databaseCallHoldStore(),
  speakerMuted: sourceKey => speakerStore.muted(sourceKey),
  speechBackend: {
    model: () => speechModelManager.state(),
    neural: () => VOICE_SPEECH_NEURAL_VOICES.map(({ id, name, detail }) => ({ id, name, detail })),
    synthesizer: new NeuralSynthesizer(() => speechModelManager.state().directory),
  },
});

/**
 * The one bridge from the voice state to open windows, wired once at daemon start: any flag
 * change or config write recomputes the state, and every recompute reaches `emit`. The emitter
 * drops a frame that restates the last one, so a change to an unrelated flag sends nothing, and
 * switching `voice` off sends one `off` frame, which is how the shell learns voice is off.
 *
 * Returns the unsubscribe the daemon calls at shutdown.
 */
export function wireVoiceStateEvents(
  emit: (state: VoiceState) => void,
  store: VoiceStateStore = voiceStateStore,
  models: VoiceModelManager = voiceModelManager,
  speechModels: VoiceModelManager = speechModelManager,
): () => void {
  const stopStore = store.onChange(emit);
  const stopModels = models.onChange(() => { store.publish(); });
  const stopSpeechModels = speechModels.onChange(() => { store.publish(); });
  const stopFlags = onFeatureFlagsChanged(() => { models.sync(); speechModels.sync(); store.publish(); });
  const stopConfig = onVoiceConfigChanged(() => { models.sync(); store.publish(); });
  models.sync();
  speechModels.sync();
  store.publish();
  return () => {
    stopStore();
    stopModels();
    stopSpeechModels();
    stopFlags();
    stopConfig();
    store.reset();
    void models.stop();
    void speechModels.stop();
  };
}
