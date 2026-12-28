import { VoiceTranscriptText as Transcript } from "./VoiceTranscriptText.tsx";
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { AlertTriangle, Check, Clock, HelpCircle, Mic, Volume2, type LucideIcon } from "lucide-react";
import { Icon } from "./Icon.tsx";
import { voiceCardDeadline, voiceCardRetryDelay, voiceCountdownSeconds, type DashboardVoiceCard, type VoiceCardRetention } from "../lib/voice-card-clock.ts";
import {
  classifyVoiceCardPresentation,
  isCompactTopCenterNotice,
  isSimpleVoiceCard,
  isUnavailableVoicePart,
} from "../lib/voice-card-presentation.ts";
import type { Session, ReviewItem } from "@shared/types.ts";
import type { VoiceInWindowZone } from "@shared/voice.ts";
import { voiceCardCanExpire, type VoiceCard } from "@shared/voice-routing.ts";
import { spokenNameLabel, type SpokenName } from "@shared/voice-names.ts";
import { askSentence, type VoiceSpeechState } from "@shared/voice-speech.ts";
import { resendProvenance, VOICE_RESEND_RULES } from "@shared/voice-resend.ts";
import { residentAccentStyle } from "../residents/marker.ts";
import { AgentName, SpokenHint } from "./AgentName.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { api, type ActionResult } from "../lib/api.ts";
import { newRequestId } from "../lib/request-id.ts";
import { WorkStreamDiamond, WorkStreamRing } from "./work-streams/palette.tsx";
import type { WorkStreamSummary } from "@shared/work-stream.ts";

export { isCompactTopCenterNotice };

export interface VoiceCardActions {
  speechJob?: VoiceSpeechState["job"];
  sessions: readonly Session[];
  reviews: readonly ReviewItem[];
  roster: readonly SpokenName[];
  setVoiceCardRetention(id: string, retention: VoiceCardRetention): void;
  openRecentlyHeard?(): void;
  openQuestion(sessionId: string, questionId: string): void;
  followUp(taskId: string): Promise<ActionResult> | ActionResult;
  relaunch(target: SpokenName, requestId: string): Promise<ActionResult>;
  /** Remove a settled status notice before its reading interval ends. */
  dismiss?(id: string): void;
}

function RosterRow({ target, title, detail, transcript, state, pick, disabled }: {
  target?: SpokenName | null; title: string; detail: ReactNode; transcript?: string; state?: string; pick?: () => void; disabled?: boolean;
}) {
  const Tag = pick ? "button" : "div";
  const row = <Tag className="vc-roster" style={target?.colorId ? residentAccentStyle(target.colorId) : undefined}
    {...(pick && { type: "button" as const, onClick: pick, disabled })}>
    <span className="agent-dot" /><span className="vc-grow"><span className="vc-name">{title}</span>{" "}
      {target?.kind === "resident" && <span className="resident-chip">RESIDENT</span>}
      {transcript === undefined ? <span className="vc-role">{detail}</span> :
        <Transcript as="span" className="vc-role" text={transcript}>{detail}</Transcript>}</span><span className="vc-state">{state}</span>
  </Tag>;
  return pick ? <Tooltip label={`Choose ${title} for this message`}>{row}</Tooltip> : row;
}

/** About this many candidate rows show at once; the rest scroll, so a long roster cannot fill the screen. */
const VISIBLE_CANDIDATES = 5;

/**
 * The rows of a "Who is this for?", "Focus which?" or "Which question?" card. The cap is measured
 * from the rows themselves, so it holds at any font size and row height: five rows and half of the
 * sixth, which shows there is more to scroll to. The heading, hint and Cancel stay outside it.
 */
function CandidateList({ label, children }: { label: string; children: ReactNode }) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    const fit = () => {
      const peek = element.querySelectorAll<HTMLElement>(".vc-roster")[VISIBLE_CANDIDATES];
      element.style.maxBlockSize = peek ? `${peek.offsetTop + peek.offsetHeight / 2}px` : "";
    };
    fit();
    const observer = new ResizeObserver(fit);
    for (const row of element.querySelectorAll(".vc-roster")) observer.observe(row);
    return () => observer.disconnect();
  });
  return <div ref={list} className="vc-candidates" role="group" aria-label={label}>{children}</div>;
}

/** These outcomes show the daemon's own sentence instead of per-recipient rows. */
const DETAIL_REASONS: readonly string[] = ["capture-limit", "question-notice", "form-not-open", "form-incomplete", "inbox-action", "voice-answer",
  "focus-notice", ...VOICE_RESEND_RULES];

/** Shared click-to-dismiss pointer/click handlers for settled status notices (preserves text drag selection and control clicks). */
export function useClickToDismiss(): (onDismiss?: () => void) => {
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
} {
  const press = useRef<{ x: number; y: number } | null>(null);
  return (onDismiss) => ({
    onPointerDown: (event) => { press.current = { x: event.clientX, y: event.clientY }; },
    onClick: onDismiss ? (event) => {
      // A control keeps its own click, and a drag that selects the words to copy is not a click.
      const from = press.current;
      if ((event.target as Element).closest("button, a, input, select, textarea")) return;
      if (from && Math.hypot(event.clientX - from.x, event.clientY - from.y) > 4) return;
      onDismiss();
    } : undefined,
  });
}

/** What became of a recipient that took nothing: "is unavailable", "isn't running" or "has finished". */
function stoppedPhrase(part: VoiceCard["parts"][number]) {
  if (isUnavailableVoicePart(part)) return "is unavailable";
  return part.target!.kind === "resident" ? "isn't running" : "has finished";
}

/** The "Who is this for?" cards a pick or a resend settles. */
const RECIPIENT_REASONS: readonly string[] = ["suggested-prefix", "ambiguous-name", "resend-recipient"];

const VOICE_ICONS = {
  warn: AlertTriangle,
  speaker: Volume2,
  mic: Mic,
  unsure: HelpCircle,
  check: Check,
  clock: Clock,
} satisfies Record<string, LucideIcon>;
export function VoiceIcon({ name }: { name: keyof typeof VOICE_ICONS }) {
  return <Icon icon={VOICE_ICONS[name]} size="md" className="vc-icon" />;
}

/**
 * View 09 Option A: standard VoiceCardView ambiguity roster for choosing between multiple
 * matching open work streams during Voice Dispatch. Reuses VoiceCardView's card frame,
 * `VoiceIcon`, `CandidateList`, and `.vc-roster` row grammar.
 */
export function VoiceWorkStreamAmbiguityCard({
  spoken,
  candidates,
  onSelectStream,
  onSelectDefault,
  onCancel,
}: {
  spoken: string;
  candidates: readonly WorkStreamSummary[];
  onSelectStream: (stream: WorkStreamSummary) => void;
  onSelectDefault: () => void;
  onCancel: () => void;
}): React.JSX.Element {
  return (
    <div
      className="vc-card vc-card--embedded ws-voice-roster"
      role="region"
      aria-label="Choose work stream"
    >
      <div className="vc-row ws-voice-roster-head">
        <span className="ws-voice-roster-title">
          <VoiceIcon name="unsure" />
          <b>Which work stream?</b>
        </span>
        <span className="vc-meta">Heard “{spoken}”</span>
      </div>
      <CandidateList label="Which work stream?">
        {candidates.map((candidate) => (
          <Tooltip key={candidate.id} label={`Select ${candidate.name}`}>
            <button
              type="button"
              className="vc-roster ws-voice-roster-row"
              onClick={() => onSelectStream(candidate)}
            >
              <span className="ws-voice-roster-name">
                <WorkStreamDiamond color={candidate.color} size={7} />
                <span>{candidate.name}</span>
              </span>
              <span className="vc-meta">{candidate.openSessions} active</span>
            </button>
          </Tooltip>
        ))}
        <Tooltip label="Use Default (no named work stream)">
          <button
            type="button"
            className="vc-roster ws-voice-roster-row"
            onClick={onSelectDefault}
          >
            <span className="ws-voice-roster-name">
              <WorkStreamRing size={8} />
              <span>Default</span>
            </span>
            <span className="vc-meta">No stream</span>
          </button>
        </Tooltip>
      </CandidateList>
      <div className="vc-row ws-voice-roster-foot">
        <Tooltip label="Keep current work stream">
          <button type="button" className="btn btn-sm btn-ghost" onClick={onCancel}>
            Cancel
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

function messageWithMentions(text: string, mentions: readonly SpokenName[]) {
  const byName = new Map(mentions.map(target => [target.name.toLowerCase(), target]));
  const names = [...byName.keys()].sort((a, b) => b.length - a.length).map(name =>
    name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(${names.join("|")})(?![\\p{L}\\p{N}])`, "giu");
  return text.split(pattern).map((piece, index) => {
    const target = index % 2 ? byName.get(piece.toLowerCase()) : null;
    return target ? <mark className="vc-mention" key={index}
      style={target.colorId ? residentAccentStyle(target.colorId) : undefined}>{piece}</mark> : piece;
  });
}

/** The live region announces the available time once when this window becomes visible. */
export function CountdownAnnouncement({ card, deadline }: { card: DashboardVoiceCard; deadline: number }) {
  const [message] = useState(() => {
    const seconds = voiceCountdownSeconds(deadline - performance.now(), card.windowMs);
    if (!seconds) return "";
    const amount = (card.provisionalDeadline ? "up to " : "") + seconds + (seconds === 1 ? " second" : " seconds");
    const action = card.reason === "inbox-action" ? "run" : card.reason === "voice-answer" ? "submit" : "send";
    return "This card opened with " + amount + " to cancel or " + action + " now.";
  });
  return <span className="sr-only">{message}</span>;
}

export function VoiceCardView({ card, actions, operation, surface, zone, originZone, hidden = false, fading = false, onActivate }: {
  card: DashboardVoiceCard; actions: VoiceCardActions; surface?: "pill" | "popover"; zone?: VoiceInWindowZone; originZone?: VoiceInWindowZone; hidden?: boolean; fading?: boolean; onActivate?: () => void;
  operation: {
    busy: boolean;
    feedback: string;
    run(perform: () => Promise<ActionResult>, success?: string, failure?: string, retryAfterMs?: number): Promise<void>;
    getLaunchId?(targetKey: string): string;
  };
}) {
  const [now, setNow] = useState(() => performance.now());
  const launchIds = useRef(new Map<string, string>());
  const { busy, feedback, run, getLaunchId } = operation;
  const article = useRef<HTMLElement>(null);
  const bindClickToDismiss = useClickToDismiss();
  const [focused, setFocused] = useState(false);
  const deadline = voiceCardDeadline(card);
  const settled = voiceCardCanExpire(card);
  const { setVoiceCardRetention, dismiss: dismissCard } = actions;
  // The stopped residents this card offers to relaunch: a "<name> isn't running" outcome or focus notice.
  const stopped = card.parts.flatMap(part => part.target?.kind === "resident" && !isUnavailableVoicePart(part)
    && ((part.outcome ?? card.state) === "not-running" || (card.reason === "focus-notice" && part.target.state === "not-running")) ? [part.target] : []);
  // Once every one of them runs again, however it was started, the card has nothing left to say.
  const relaunched = settled && stopped.length > 0 && stopped.every(target => actions.roster.find(row => row.key === target.key)?.state === "running");
  useEffect(() => {
    if (relaunched) dismissCard?.(card.id);
  }, [relaunched, dismissCard, card.id]);
  useLayoutEffect(() => {
    // Replacing or disabling a focused button can remove it without a blur event.
    if (focused && (hidden || !article.current?.contains(article.current.ownerDocument.activeElement))) setFocused(false);
  }, [card, focused, busy, feedback, hidden]);
  const retention = busy || (focused && !hidden) ? "in-use" : hidden && feedback ? "hidden-feedback" : "reading";
  useLayoutEffect(() => {
    if (!settled) return;
    setVoiceCardRetention(card.id, retention);
  }, [card.id, settled, retention, setVoiceCardRetention]);
  useLayoutEffect(() => () => setVoiceCardRetention(card.id, "reading"), [card.id, setVoiceCardRetention]);
  useEffect(() => {
    if (hidden || deadline === null) return;
    let timer: number | undefined;
    const tick = () => {
      const time = performance.now();
      setNow(time);
      if (time < deadline) timer = window.setTimeout(tick, Math.min(100, deadline - time));
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [deadline, hidden]);
  // A hidden card keeps its operation and retry ID mounted until its surface shows it again.
  if (hidden) return null;
  const draw = (label: string, hint: string, click: () => void, style = "", disabled = false, describedBy?: string) =>
    <Tooltip label={hint}><button type="button" className={`btn ${style}`} disabled={busy || disabled} onClick={click} aria-describedby={describedBy}>{label}</button></Tooltip>;
  // Every action a card needs taken is drawn here, so a settled card that drew none is a status notice.
  let offersAction = false;
  const button: typeof draw = (...args) => {
    offersAction = true;
    return draw(...args);
  };
  // An offer to start something new after nothing was sent (Relaunch, Start a follow-up task) leaves
  // the card a status notice. Taking it closes the card once the action is accepted; a refusal stays with its reason.
  const offer = (label: string, hint: string, perform: () => Promise<ActionResult> | ActionResult, success = "", disabled = false) =>
    draw(label, hint, () => void run(async () => {
      const result = await perform();
      if (result.ok) dismissCard?.(card.id);
      return result;
    }, success), "", disabled);
  const relaunch = (target: SpokenName) => offer("Relaunch " + spokenNameLabel(target), "Start a new run for this resident", () => {
    const id = getLaunchId
      ? getLaunchId(target.key)
      : (() => {
          const existing = launchIds.current.get(target.key) ?? newRequestId();
          launchIds.current.set(target.key, existing);
          return existing;
        })();
    return actions.relaunch(target, id);
  }, "Relaunch requested.");
  // A way to the words in Recently heard, not an action on the message: a notice that has it still dismisses.
  const historyLink = actions.openRecentlyHeard && <Tooltip label="Open recently heard utterances">
    <button type="button" className="btn vc-history-link" disabled={busy} onClick={actions.openRecentlyHeard}>Recently heard</button></Tooltip>;
  const act = (action: "cancel" | "send-now") => {
    const time = performance.now();
    if (card.state === "pending" && (deadline === null || time >= deadline)) {
      setNow(time);
      return;
    }
    const label = action === "cancel" ? "Cancel" : card.reason === "voice-answer" ? "Submit now" : "Send now";
    void run(() => api.voiceCardAction(card.id, action, { deadline, answerCompanion: card.reason === "voice-answer" }), "", label + " was not confirmed. ", voiceCardRetryDelay(deadline));
  };
  const cancel = () => button("Cancel", "Cancel pending voice delivery", () => act("cancel"), "btn-ghost vc-cancel");
  const remaining = Math.max(0, (deadline ?? 0) - now);
  const first = card.parts[0];
  const split = card.parts.length > 1;
  const sessionOf = (target?: SpokenName | null) => actions.sessions.find(s => s.id === target?.sessionId);
  const stateOf = (target?: SpokenName | null) => sessionOf(target)?.state.replaceAll("_", " ") ?? target?.state.replace("-", " ");
  const named = (target?: SpokenName | null) => target ? <AgentName view={{ ...target, name: spokenNameLabel(target) }} /> : "agent";
  // A settled resend receipt says so while it is live.
  const resent = card.resend && <span className="vc-tag">resent</span>;
  function outcome(part: VoiceCard["parts"][number]) {
    const target = part.target;
    const state = part.outcome ?? card.state;
    const name = target ? spokenNameLabel(target) : part.restoredSession?.name ?? "agent";
    const recipient = target ? named(target) : name;
    if (part.immediateStop && !part.outcome) return <b>Stopping {named(target)}…</b>;
    switch (state) {
      case "sent":
        return <div className="vc-success"><VoiceIcon name="check" />{part.command === "stop" || part.immediateStop ? "Stop sent to " : "Sent to "}{recipient}{resent}</div>;
      case "queued": {
        const session = sessionOf(target);
        return <div className="vc-success"><VoiceIcon name="clock" /><span className="vc-pill-message">
          {session?.state === "working" && !session.pause
            ? <>Queued behind {recipient}’s current turn</> : <>Queued for {recipient}</>}
        </span>{resent}</div>;
      }
      case "held": {
        // The live outbox also identifies a session that resumed from hibernation.
        const session = actions.sessions.find(s => s.pendingTurns.some(t => t.id === part.turnId))
          ?? actions.sessions.find(s => s.id === (target?.sessionId ?? part.restoredSession?.id));
        const address = actions.roster.find(row => row.sessionId === session?.id);
        // A filed plan still gates the task, but its call no longer blocks spoken delivery.
        const question = actions.reviews.find(r => r.sessionId === session?.id && r.status === "pending" && r.waitMode !== "message");
        const turn = session?.pendingTurns.find(t => t.id === part.turnId);
        const wordsId = part.turnId && `voice-recall-words-${part.turnId}`;
        return <><div className="vc-row"><VoiceIcon name="clock" /><b className="vc-grow">Held for {recipient}</b>
          {button("Cancel message", "Recall this message from the agent’s queue", () => session && turn && void run(
            () => api.recallPendingTurn(session.id, turn.id, turn.revision, AbortSignal.timeout(5000)),
            "", "Recall was not confirmed. ", voiceCardRetryDelay(null)), "btn-ghost", !turn, wordsId)}</div>
          <Transcript as="q" id={wordsId} text={turn?.spokenWords ?? part.text} />
          <RosterRow target={target} title={name} detail={question ? "Asked: " + question.title : target?.role} state="blocked" />
          <div className="vc-meta">Your message stays queued until there are no blocking questions.</div>
          {address && <SpokenHint name={address} action="answer" command="{name}, my answer is …" instruction="to answer it." />}
          <div className="vc-right">{button("Open question", "Open the question holding this message", () => question && actions.openQuestion(question.sessionId, question.id), "", !question)}</div></>;
      }
      case "not-running": {
        if (isUnavailableVoicePart(part) || !target) {
          return <><b>{named(target)} {stoppedPhrase(part)}</b><span className="vc-meta">Nothing was sent</span></>;
        }
        const resident = target.kind === "resident";
        return <><div className="vc-row"><b className="vc-grow">{named(target)} {stoppedPhrase(part)}</b><span className="vc-meta">Nothing was sent</span></div>
          <RosterRow target={target} title={name} detail={target?.role} state={resident ? "stopped" : "completed"} />
          <div className="vc-row"><span className="vc-hint vc-grow">{resident ? "Relaunch, then say it again." : "Completed sessions are not resumed."}</span>
          {resident ? relaunch(target)
            : offer("Start a follow-up task", "Open a new task on the same repository", () => actions.followUp(target.taskId!), "", !target?.taskId)}</div></>;
      }
      // A "Who is this for?" card a resend closed says where its words went: "Resent to Luna".
      case "cancelled": return <><b>{split ? <>{named(target)} · </> : null}Cancelled</b>
        {recipientDetail && <span className="vc-meta">{recipientDetail}</span>}</>;
      case "failed": return <><b>Failed to send to {recipient}</b><span className="vc-meta">{part.detail ?? card.detail}</span></>;
    }
  }

  const detailOnly = !!card.detail && DETAIL_REASONS.includes(card.reason);
  // A hold nobody could be offered ("Not sent. …") was never a recipient choice, so it lists no candidates.
  const holdNotice = card.reason === "unaddressed-hold" && !!card.detail && !card.candidates.length;
  // Where a resend took a "Who is this for?" card's words: "Resent to Luna".
  const recipientDetail = card.detail && (RECIPIENT_REASONS.includes(card.reason) || (card.reason === "unaddressed-hold" && !holdNotice)) ? card.detail : "";
  // A settled card that leads with the daemon's sentence: "Not sent. No recipients are running."
  const sentence = card.detail && (holdNotice || card.reason === "not-sent" || detailOnly) ? card.detail : "";
  const simple = isSimpleVoiceCard(card);
  const presentation = classifyVoiceCardPresentation(card);
  const topCenter = surface === "pill" || zone === "top-center";
  const pill = topCenter && simple;
  const compactNotice = topCenter && presentation === "compact-notice";
  const seconds = voiceCountdownSeconds(remaining, card.windowMs);
  const progress = Math.min(100, remaining / (card.windowMs ?? 4000) * 100) + "%";
  const time = <>{card.provisionalDeadline ? "≤" : ""}{seconds}{pill ? "" : "s"}</>;
  const timerButton = <Tooltip label="Deliver this message before the countdown ends">
    <button type="button" aria-label="Send now" disabled={busy} onClick={() => act("send-now")}
      className={pill ? "vc-ring" : "vc-time-button vc-seconds"}
      data-fractional={pill && !Number.isInteger(seconds) ? "" : undefined}
      style={pill ? { background: `conic-gradient(var(--working) ${progress}, var(--border) ${progress})` } : undefined}><span>{time}</span></button>
  </Tooltip>;
  const job = actions.speechJob;
  const playing = job?.state === "ready" || job?.state === "speaking";
  const asking = playing && job.cardId === card.id;
  const waitingForSilence = playing || job?.state === "stopping";
  // "focus Steve" with the name in doubt: a pick focuses the agent and sends nothing.
  const focusUnsure = card.reason === "focus-unsure";
  const question = card.candidates[0]?.kind === "question" ? "Which question?" : focusUnsure ? "Focus which?" : "Who is this for?";
  let body: ReactNode;
  switch (card.state) {
    case "resolving": body = <b>Working out who this is for</b>; break;
    case "unsure":
      body = <>{asking ? <div className="vc-ask"><VoiceIcon name="speaker" />
        <span className="vc-grow">Asking aloud: <q>{askSentence(card.candidates.map(c => c.kind === "agent" && c.target ? spokenNameLabel(c.target) : c.title))}</q></span>
        {button("Stop", "Stop asking aloud", () => void run(() => api.stopVoiceSpeech(job.id)), "btn-ghost")}</div>
        : <><div className="vc-row"><VoiceIcon name="unsure" /><b>{question}</b></div>
        {card.resend ? <><span className="vc-meta">Resending your last message</span><Transcript className="vc-heard" text={first?.text ?? ""} /></>
          : card.reason === "unaddressed-hold" || focusUnsure ? <Transcript className="vc-heard" text={first?.text ?? ""} />
          : card.prefix !== undefined && first?.text.startsWith(card.prefix)
          ? <><Transcript className="vc-heard" text={first.text}><s>{card.prefix}</s><u>{first.text.slice(card.prefix.length).match(/^\S+/u)?.[0]}</u>{first.text.slice(card.prefix.length).replace(/^\S+/u, "")}</Transcript>
            <span className="vc-meta">Not sent: something came before the name.</span></>
          : <Transcript className="vc-heard" text={first?.text ?? ""}><u>{first?.text.match(/^\S+/u)?.[0]}</u>{first?.text.replace(/^\S+/u, "")}</Transcript>}</>}
        <CandidateList label={question}>{card.candidates.map(c => {
          if (c.kind === "question") return <Tooltip key={c.id} label="Choose this question for your voice reply">
            <button type="button" className="vc-roster" disabled={busy}
              onClick={() => void run(() => api.voiceCardAction(card.id, "pick", { candidate: c }))}><span>{c.title}</span><span className="vc-meta">{c.detail}</span></button>
          </Tooltip>;
          const target = actions.roster.find(t => t.key === (c.target?.key ?? c.id)) ?? c.target;
          return <RosterRow key={c.id} title={c.target ? spokenNameLabel(c.target) : c.title} target={target} detail={c.detail} state={stateOf(target)}
            pick={() => void run(() => api.voiceCardAction(card.id, "pick", { candidate: c }), "", "Recipient selection was not confirmed. ")} disabled={busy} />;
        })}</CandidateList>
        <div className="vc-row"><span className="vc-grow vc-hint">{waitingForSilence ? "Pick a row now, or speak once playback ends." : <>{card.candidates[0]?.kind === "question" ? (card.detail ?? "Say the ordinal, or click a question.") : card.reason === "unaddressed-hold" ? "Say a recipient’s name or click a row." : focusUnsure ? "Say the name again, or click a row. Nothing is sent." : "Say the name again, or click a row."}{!focusUnsure && <> <q>Cancel</q> drops it.</>}</>}</span>{cancel()}</div>
        {historyLink}</>;
      break;
    case "pending": {
      if (pill && deadline !== null && remaining > 0) {
        body = <>{timerButton}<span className="vc-pill-message">
          {card.resend ? "Resend to " : "To "}{named(first?.target)}: {first?.text}</span>{cancel()}
          <span className="vc-pill-hint">Say <q>cancel</q> to stop.</span></>;
        break;
      }
      const mention = !!card.mentions?.length;
      const remainingParts = card.parts.filter(part => !part.immediateStop);
      const target = remainingParts[0]?.target;
      const recipient = target && spokenNameLabel(target);
      let sendLabel = card.reason === "voice-answer" ? "Submit now" : "Send now";
      if (card.reason === "inbox-action") sendLabel = "Run now";
      if (split && remainingParts.length > 1) sendLabel = "Send both now";
      else if ((split || mention) && recipient) sendLabel = "Send to " + recipient + " now";
      const sendHint = card.reason === "inbox-action" ? "Run this inbox action before the countdown ends"
        : card.reason === "voice-answer" ? "Submit this answer before the countdown ends" : split && remainingParts.length > 1 ? "Deliver both messages before the countdown ends"
        : "Deliver this message before the countdown ends";
      body = <><div className="vc-row">{(!surface || !simple) && <VoiceIcon name="mic" />}<span className="vc-grow">{card.reason === "inbox-action" ? <b>{first?.target ? named(first.target) : "Inbox action"}</b> : card.reason === "voice-answer" ? <b>Voice answer{first?.target && <> for {named(first.target)}</>}</b> : split ? <b>Two messages</b> : mention ? <b>One message</b> : card.resend ? <>Resend to {named(first?.target)}</> : <>To {named(first?.target)}</>}</span>
        {remaining > 0 && (surface && simple ? timerButton : <span className="vc-seconds" aria-hidden="true">{card.provisionalDeadline ? "≤" : ""}{voiceCountdownSeconds(remaining, card.windowMs)}s</span>)}</div>
        {card.questionTitle && <div className="vc-meta">{card.questionTitle}</div>}
        {card.parts.map((p, i) => {
          if (!split && !mention) return <Transcript key={i} text={p.text} />;
          const text = p.immediateStop ? p.detail ?? p.text : p.text;
          return <RosterRow key={i} target={p.target} title={p.target ? spokenNameLabel(p.target) : "Agent"} transcript={text}
            detail={mention && !p.immediateStop ? messageWithMentions(text, card.mentions!) : text}
            state={p.immediateStop ? (p.outcome ? "stop " + p.outcome.replace("-", " ") : "stopping") : stateOf(p.target)} />;
        })}
        {card.mentions?.map(t => <div key={t.key} className="vc-meta">{spokenNameLabel(t)} is mentioned. Nothing is sent to {spokenNameLabel(t)}.</div>)}
        {card.resend && <div className="vc-meta">{resendProvenance(card.resend, Date.now())}</div>}
        {deadline === null || remaining === 0 ? <span className="vc-meta">{deadline === null ? "Sending…" : "Awaiting delivery confirmation"}</span> : <>
          <div className="vc-count" aria-hidden="true"><i style={{ width: Math.min(100, remaining / (card.windowMs ?? 4000) * 100) + "%" }} /></div>
          <div className="vc-row"><span className="vc-hint vc-grow">Say <q>cancel</q> to stop{split ? card.parts.some(p => p.immediateStop) ? " the remaining message" : " both" : ""}.</span>
            {cancel()}{(!surface || !simple) && button(sendLabel, sendHint, () => act("send-now"), "btn-primary btn-send")}</div></>}</>;
      break;
    }
    default:
      if (compactNotice) {
        const compactText = sentence
          || (card.state === "failed"
            ? <>Failed to send to {first?.target ? named(first.target) : first?.restoredSession?.name ?? "agent"}{(first?.detail ?? card.detail) ? `: ${first?.detail ?? card.detail}` : ""}</>
            : card.state === "not-running"
              ? <>{first?.target ? named(first.target) : "agent"} {first ? stoppedPhrase(first) : "is unavailable"}</>
              : card.detail ?? "");
        body = <><VoiceIcon name="warn" /><span className="vc-pill-message">{compactText}</span>{card.reason === "not-sent" && historyLink}</>;
      } else {
        // A push-to-talk hold that could not be offered keeps its words on screen: nothing was sent.
        // So does a resend too old to send ("resend-expired"): its words are there to say again.
        body = (card.reason === "unaddressed-hold" || (card.reason === "resend-expired" && first)) && card.detail ? <><b>{card.detail}</b><Transcript text={first?.text ?? ""} /></>
          // A push-to-talk message that was not sent says why, and keeps any words to select and copy.
          : card.reason === "not-sent" && card.detail ? <><b>{card.detail}</b>{first?.text && <Transcript text={first.text} />}{historyLink}</>
          // A voice focus that could not focus says why. A stopped resident can be relaunched from here.
          // Its words stay on the card, so a phrase that could not be typed back is still there to copy.
          : card.reason === "focus-notice" && card.detail ? <><b>{card.detail}</b><Transcript text={first?.text ?? ""} />
            {first?.target?.kind === "resident" && first.target.state === "not-running" && <div className="vc-right">{relaunch(first.target)}</div>}</>
          : detailOnly ? <b>{card.detail}</b> : <>{card.parts.map((part, index) => <div className="vc-outcome" key={index}>{outcome(part)}</div>)}
          {(card.state === "sent" || card.state === "queued") && card.openQuestions > 0 && <>
            <div className="vc-meta">{card.openQuestions} open question{card.openQuestions === 1 ? "" : "s"}.</div>
            <SpokenHint action="answer" name={first?.target ?? ""} command="{name}, answer" instruction="to reply to one." /></>}</>;
      }
  }
  // A settled card that needs no action is a status notice: Sent to, Queued, Cancelled, Not sent, Failed,
  // and a stopped recipient's card whose Relaunch or Start a follow-up task is only an offer.
  const dismiss = settled && !offersAction && dismissCard;
  // The Dismiss button's name reads the card as it draws it: its sentence, or each recipient's outcome.
  const notice = sentence || card.parts.map(part => {
    const name = part.target ? spokenNameLabel(part.target) : part.restoredSession?.name ?? "agent";
    switch (part.outcome ?? card.state) {
      case "cancelled": return (split ? name + " · " : "") + "Cancelled";
      case "queued": return (session => session?.state === "working" && !session.pause
        ? "Queued behind " + name + "’s current turn" : "Queued for " + name)(sessionOf(part.target));
      case "failed": return "Failed to send to " + name;
      case "not-running": return name + " " + stoppedPhrase(part);
      default: return (part.command === "stop" || part.immediateStop ? "Stop sent to " : "Sent to ") + name;
    }
  }).join(", ") + (card.state === "cancelled" && recipientDetail ? " · " + recipientDetail : "");
  const clickToDismiss = bindClickToDismiss(dismiss ? () => dismiss(card.id) : undefined);
  // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/click-events-have-key-events -- The card stays a status live region: focus and blur track its own buttons, and its Dismiss button is the keyboard path for a click.
  return <article ref={article} role="status" tabIndex={surface ? -1 : undefined} data-card-id={card.id} data-card-state={card.state} data-origin-zone={originZone} aria-label={pill && card.state === "pending" ? `${card.resend ? "Resend to" : "To"} ${first?.target && spokenNameLabel(first.target)}: ${first?.text}` : undefined} data-fading={(fading && !focused && !busy) || undefined}
    {...clickToDismiss}
    onFocus={() => { setFocused(true); onActivate?.(); }} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
    data-pill={(pill && ((card.state === "pending" && remaining > 0) || card.state === "sent" || card.state === "queued")) || compactNotice || undefined}
    className={`voice-card vc-${card.state}${split || card.mentions?.length ? " vc-multiple" : ""}${compactNotice ? " vc-notice-pill" : ""}`}
    style={first?.target?.colorId ? residentAccentStyle(first.target.colorId) : undefined}>
    {body}{feedback && <span className="vc-meta">{feedback}</span>}
    {dismiss && <Tooltip label="Dismiss this confirmation">
      <button type="button" className="vc-dismiss" aria-label={"Dismiss: " + notice} onClick={() => dismiss(card.id)} />
    </Tooltip>}
  </article>;
}
