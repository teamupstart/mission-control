import { useContext, useCallback, useEffect, useRef, useState } from "react";
import type { Session } from "@shared/types.ts";
import { PAUSE_CHECK_DISCLOSURE, useConversationChange, VoiceWindow } from "./VoiceIndicators.tsx";
import { canMessage } from "@shared/pane.ts";
import { VOICE_CONVERSATION_FLAG, VOICE_FLAG } from "@shared/voice.ts";
import { speakerVoiceName, VOICE_SPOKEN_REPLIES_FLAG, type SpeakerSummary } from "@shared/voice-announcements.ts";
import { api } from "../lib/api.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { Tooltip } from "./Tooltip.tsx";
import { SessionToolbarMenu } from "./SessionToolbarMenu.tsx";

function SpeakerIcon(): React.JSX.Element {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M11 5 6 9H3v6h3l5 4V5Z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" />
  </svg>;
}

/** Load one speaker's summary, and reload it whenever asked (a menu opening). */
export function useSpeaker(of: { session: string } | { resident: string } | null): {
  speaker: SpeakerSummary | null; error: string | null; reload(): void; setMuted(muted: boolean): Promise<boolean>; busy: boolean;
} {
  const key = of ? ("session" in of ? `session:${of.session}` : `resident:${of.resident}`) : null;
  const muteRevision = useContext(VoiceWindow)?.state.speakerMuteRevision;
  const [loaded, setSpeaker] = useState<(SpeakerSummary & { key: string }) | null>(null);
  const speaker = loaded?.key === key ? loaded : null;
  const [readError, setReadError] = useState<string | null>(null);
  const [muteError, setMuteError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [generation, setGeneration] = useState(0);
  const revision = useRef(0);
  const latestWrite = useRef(0);
  useEffect(() => {
    setMuteError(null);
    return () => { latestWrite.current = 0; };
  }, [key]);
  useEffect(() => {
    const read = ++revision.current;
    if (!key) return;
    let live = true;
    setBusy(true);
    const [kind, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    void api.getVoiceSpeaker(kind === "session" ? { session: id } : { resident: id }).then(result => {
      if (!live || revision.current !== read) return;
      setBusy(false);
      if (result.ok && result.sourceKey && result.voiceId) {
        setSpeaker({ key, sourceKey: result.sourceKey, voiceId: result.voiceId, muted: !!result.muted, unavailable: result.unavailable ?? null, directAnswerUnavailable: result.directAnswerUnavailable, directAnswersOff: result.directAnswersOff });
        setReadError(null);
      } else {
        setSpeaker(null);
        setReadError(result.error ?? "Could not read this speaker.");
      }
    });
    return () => { live = false; };
  }, [key, generation, muteRevision]);
  const reload = useCallback(() => {
    setMuteError(null);
    setGeneration(n => n + 1);
  }, []);
  const setMuted = useCallback(async (muted: boolean) => {
    if (!speaker || busy) return false;
    const write = ++revision.current;
    latestWrite.current = write;
    setMuteError(null);
    setBusy(true);
    setSpeaker({ ...speaker, muted });
    const result = await api.setVoiceSpeakerMuted(speaker.sourceKey, muted);
    if (latestWrite.current !== write) return false;
    if (!result.ok) setMuteError(result.error ?? "Could not change the mute.");
    // A mute broadcast can refresh this speaker before the PUT returns. The read
    // owns the displayed state, but the caller still needs the mutation's outcome.
    if (revision.current !== write) return result.ok;
    setBusy(false);
    setSpeaker({ ...speaker, muted: result.ok ? !!result.muted : speaker.muted });
    return result.ok;
  }, [busy, speaker]);
  return { speaker, error: muteError ?? readError, reload, setMuted, busy };
}

/**
 * A session's spoken announcements: the voice it speaks in (identity) and whether it may be
 * heard (its mute), labelled separately. A resident run reads as its resident: the voice its
 * launch pinned and the profile's live mute.
 */
export function SpeakerToggle({ session }: { session: Session }): React.JSX.Element | null {
  const voiceOn = useFeatureFlag(VOICE_FLAG);
  const announcementsOn = useFeatureFlag(VOICE_SPOKEN_REPLIES_FLAG);
  const on = voiceOn && announcementsOn;
  const { speaker, error, reload, setMuted, busy } = useSpeaker(on ? { session: session.id } : null);
  const conversation = useFeatureFlag(VOICE_CONVERSATION_FLAG);
  if (!on && !conversation) return null;
  const resident = speaker?.sourceKey.startsWith("resident:");
  const muted = speaker?.muted;
  const status = speaker ? (muted ? "Muted" : "On") : "Unknown";
  return (
    <>
    {conversation && <ConversationToggle session={session} speaker={speaker} />}
    {on && <SessionToolbarMenu label={`Spoken announcements: ${status}`} title="Spoken announcements"
      icon={<SpeakerIcon />} className={muted ? "speaker-toggle-btn is-muted" : "speaker-toggle-btn"}>
      {close => <SpeakerMenuBody onOpen={reload}>
        <p className="session-toolbar-note">
          {speaker ? <>Speaker voice: <strong>{speakerVoiceName(speaker.voiceId)}</strong>{resident ? " (this resident’s launch)" : ""}</> : error ? "Speaker voice unavailable." : "Reading the speaker voice…"}
        </p>
        {speaker?.unavailable && <p className="session-toolbar-note">Silent for now: {speaker.unavailable}</p>}
        {[false, true].map(value => <Tooltip key={String(value)} label={value
          ? `Mute ${resident ? "this resident’s" : "this session’s"} spoken announcements. Its inbox items still arrive.`
          : `Let ${resident ? "this resident" : "this session"} announce inbox items aloud`}>
          <button type="button" role="menuitemradio" aria-label={value ? "Mute" : "Announce"} aria-checked={!!speaker && muted === value}
            className="session-toolbar-option" disabled={!speaker || busy} onClick={async () => { if (await setMuted(value)) close(); }}>
            <span>{value ? "Mute" : "Announce"}</span><span aria-hidden="true">{speaker && muted === value ? "✓" : ""}</span>
          </button>
        </Tooltip>)}
        <p className="session-toolbar-note session-toolbar-foot">{resident
          ? "The mute applies to every launch of this resident. Its voice changes from the resident profile, at the next launch."
          : "Kept for this session across restarts."}</p>
        {error && <p className="session-toolbar-error" role="alert">{error}</p>}
      </SpeakerMenuBody>}
    </SessionToolbarMenu>}
    </>
  );
}

function ConversationToggle({ session, speaker }: { session: Session; speaker: SpeakerSummary | null }) {
  const state = useContext(VoiceWindow)?.state;
  const call = state?.conversation;
  const active = call?.target?.sessionId === session.id;
  const label = active ? "End conversation" : call?.target ? "Switch conversation to this session" : "Start conversation";
  const reason = active ? null : !call ? "Turn on Voice addressing." : call.unavailable ??
    (!canMessage(session) || session.state === "exited" || session.state === "stopping" ? "Session unavailable."
      : speaker?.muted ? "Unmute this speaker first." : null);
  const hint = call?.mode === "always-on" ? "Always-on · " + PAUSE_CHECK_DISCLOSURE : "Push-to-talk";
  const { pending, error, change } = useConversationChange(call
    ? { action: active ? "end" : "start", sessionId: session.id, generation: call.generation } : null);
  return <>
    <Tooltip label={reason ?? (active ? "End conversation with " + call.target!.name : label + " · " + hint)}>
      <button type="button" className="launch-btn session-toolbar-btn conversation-toggle" aria-label={label}
        aria-pressed={active} aria-disabled={!!reason || pending} onClick={reason ? undefined : change}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4"/>
        </svg>
        <span className="launch-word">{active ? "End" : "Conversation"}</span>
      </button>
    </Tooltip>
    {error && <span className="session-toolbar-error" role="alert">{error}</span>}
  </>;
}

function SpeakerMenuBody({ onOpen, children }: { onOpen(): void; children: React.ReactNode }): React.JSX.Element {
  useEffect(() => { onOpen(); }, [onOpen]);
  return <>{children}</>;
}
