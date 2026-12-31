import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { launchFailureOutcome } from "@shared/launch-failure.ts";
import { taskHasRepository } from "@shared/task.ts";
import type { ReviewItem, Task, TranscriptMessage } from "@shared/types.ts";
import { listenerMicrophoneBlocked, VOICE_MODE_LABEL, type VoiceState } from "@shared/voice.ts";
import { parseWrittenReply } from "@shared/voice-direct-answers.ts";
import { isPracticeAnsweredText, VOICE_PRACTICE_TOUR_ID, voicePracticeRole, type VoicePracticeAgent, type VoicePracticePreferences } from "@shared/voice-practice.ts";
import type { HeardEntry } from "@shared/voice-routing.ts";
import { VOICE_SEPARATOR_DEFAULT } from "@shared/voice-separator.ts";
import { VOICE_WAKE_WORD_FLAG, withWakeWord } from "@shared/voice-wake-word.ts";
import { tourClosed, tourOpened } from "../achievements/tour-signal.ts";
import { api, fetchRecentlyHeard, fetchReposAnswer, fetchTranscriptTail, VOICE_PRACTICE_REQUEST_MS } from "../lib/api.ts";
import { SavedPracticePreferences } from "./VoiceActivation.tsx";
import { useComposerFocusRequest, type ComposerFocusReport } from "../lib/composer-focus.ts";
import { formatChord } from "../lib/keybindings.ts";
import {
  checkPracticeStep, CONFIRMED_PRACTICE_STEPS, currentPracticeStep, FRESH_PRACTICE_PROGRESS, isPushToTalkSequence, practiceCopy, practiceLine, practiceLines, practiceReplies,
  PRACTICE_MISSES_BEFORE_HELP, PRACTICE_NO_HOTKEY, practiceStepBack, practiceStepForward, readPracticeProgress, settlePracticeStep, writePracticeProgress,
  type PracticeNames, type VoicePracticeProgress,
} from "../lib/voice-practice.ts";
import { practiceRequirement, type PracticeReturn, type usePracticeClosure } from "../lib/voice-practice-entry.ts";
import { tourStageContent } from "../tour/content.ts";
import { VOICE_PRACTICE_STEPS, type VoicePracticeStepId } from "../tour/tours/voice-practice.ts";
import { PracticeNameHolders } from "./PracticeNameHolders.tsx";
import { RecentlyHeard } from "./RecentlyHeard.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { ListeningModeRow, MuteHotkey } from "./VoiceSettingsPanel.tsx";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import type { VoiceConfigState } from "../useVoiceConfig.ts";

/**
 * Voice practice: the hands-on voice tour, one prompt at a time (docs/voice.md, "Voice practice").
 *
 * The page launches two practice agents - Echo, a scripted agent that answers without a model,
 * and Nova, which says hello and stops - and asks the operator to say one thing at a time. Each
 * step passes when Recently heard shows the router did what the step asks. Nothing here routes
 * speech: what the operator says goes through the same router as every other utterance, and a
 * typed line goes through it too, among the practice agents only.
 */

const POLL_MS = 1500;

/** Start and stop in the order they were asked, so a quick leave-and-return never closes the newer run. */
let practiceCalls: Promise<unknown> = Promise.resolve();
function inOrder<T>(call: () => Promise<T>): Promise<T> {
  const next = practiceCalls.then(call, call);
  practiceCalls = next.catch(() => undefined);
  return next;
}

/**
 * Stop a closing page's run, with a plain fetch because only `keepalive` survives the unload. It
 * names the run as well as the agents it knows: a page that closes while its start is still under
 * way has no agent IDs yet, and the daemon closes what that run launches (`practiceRuns` in
 * `routes.ts`).
 */
function stopOnUnload(runId: string, taskIds: readonly string[]): void {
  void fetch(`/api/tours/${VOICE_PRACTICE_TOUR_ID}/stop`, {
    method: "POST", keepalive: true, headers: { "content-type": "application/json" },
    body: JSON.stringify({ runId, ...(taskIds.length ? { taskIds } : {}) }),
  }).catch(() => {});
}

function newRunId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function storage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

type Run =
  | { state: "starting" }
  | { state: "ready"; agents: VoicePracticeAgent[] }
  | { state: "failed"; error: string }
  | { state: "closed" };

/** The written reply without the receipt Mission Control asked the agent to append. */
function replyText(message: TranscriptMessage): string {
  return (parseWrittenReply(message.text)?.answer ?? message.text).trim();
}

/** An assistant record the page shows as the practice agent's written reply. */
function writtenReply(message: TranscriptMessage): boolean {
  return message.role === "assistant" && replyText(message) !== "";
}

/** Why the router said no, in the words the operator needs. */
function missSentence(entry: HeardEntry, names: PracticeNames, wakeWord: string | undefined): string {
  if (entry.detail && entry.outcome !== "control") return entry.detail;
  if (wakeWord !== undefined && (entry.rule === "near-wake-word" || entry.rule === "wake-word-unconfirmed")) {
    return `Voice did not clearly hear the wake word, so nothing was sent. Start with “${wakeWord}”.`;
  }
  if (entry.outcome === "ignored") return entry.matchedName
    ? `That was a weak match for ${entry.matchedName}, so nothing was sent. Start with ${wakeWord === undefined ? "" : `“${wakeWord}”, then `}the name, clearly.`
    : `No agent's name came first, so nothing was sent. Start with ${withWakeWord(names.agent, wakeWord)}.`;
  if (entry.outcome === "unsure") return "Voice was not sure who that was for and asked on a card.";
  if (entry.outcome === "not-running") return `${entry.matchedName ?? "That agent"} isn't running, so nobody received it.`;
  if (entry.matchedName) return `That went to ${entry.matchedName}.`;
  return "That did not do what this step asks.";
}

type OpenVoicePreference = (anchor: "voice/listening-mode" | "voice/speech-playback") => void;

function PreferenceLinks({ listeningMode, playback, open }: VoicePracticePreferences & { open: OpenVoicePreference }) {
  return (
    <div className="vp-options">
      <Tooltip label="Review Always-on or Push-to-talk in Voice settings">
        <button type="button" className="btn" onClick={() => open("voice/listening-mode")}>
          Listening mode · {listeningMode === "push-to-talk" ? "Push-to-talk" : "Always-on"}
        </button>
      </Tooltip>
      <Tooltip label="Review spoken reply playback in Voice settings">
        <button type="button" className="btn" onClick={() => open("voice/speech-playback")}>
          Speak replies aloud · {playback ? "On" : "Off"}
        </button>
      </Tooltip>
    </div>
  );
}

export function VoicePracticePage({
  enabled, returnTo, practiceClosure, onStepChange, voice, voiceSettings, tasks, questions, onOpenQuestion, onCloseQuestion,
  onOpenVoiceSetup, onOpenVoiceSettings, onExit,
}: {
  enabled: boolean | null;
  returnTo: PracticeReturn | null;
  practiceClosure: ReturnType<typeof usePracticeClosure>;
  onStepChange: (step: PracticeReturn) => void;
  onOpenVoiceSetup: () => void;
  voice: VoiceState | null;
  /**
   * Settings > Voice as App reads it while this page is open, so an edit in another window shows
   * here, and the first step's Listening mode and hotkey rows edit it.
   */
  voiceSettings: VoiceConfigState;
  tasks: readonly Task[];
  /** The questions waiting for the operator, to find the one the practice agent files. */
  questions: readonly ReviewItem[];
  /** Open the inbox on one session's question, selected. */
  onOpenQuestion: (sessionId: string, reviewId: string) => void;
  /** Close the inbox if it is still open on this session. */
  onCloseQuestion: (sessionId: string) => void;
  onOpenVoiceSettings: OpenVoicePreference;
  onExit: () => void;
}): React.JSX.Element {
  const voiceConfig = voiceSettings.config;
  const [progress, setProgressState] = useState<VoicePracticeProgress>(() => readPracticeProgress(storage()));
  const setProgress = useCallback((next: VoicePracticeProgress) => {
    setProgressState(next);
    writePracticeProgress(storage(), next);
  }, []);
  const [shown, setShown] = useState<VoicePracticeStepId | null>(() =>
    returnTo === "finished" ? null : returnTo ?? currentPracticeStep(progress));
  useEffect(() => { onStepChange(shown ?? "finished"); }, [shown, onStepChange]);
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  // Gate entry only. A lost listener or a shortcut being recorded mid-step keeps the
  // same agents and typed fallback. Switching Voice off still closes the run.
  const [run, setRun] = useState<Run>({ state: "closed" });
  const requirement = run.state === "closed" || enabled === false ? practiceRequirement(enabled, voice) : null;
  const active = shown !== null && !requirement;
  const [heard, setHeard] = useState<readonly HeardEntry[]>([]);
  // The separator word and the cancel window, as Settings > Voice has them; null until read.
  const separator = voiceConfig?.separatorWord ?? null;
  const wakeWordOn = useFeatureFlag(VOICE_WAKE_WORD_FLAG);
  // From the settings, not from what voice is doing: a typed line needs the word while voice cannot listen.
  const wakeWord = wakeWordOn && voiceConfig?.wakeWordRequired && voiceConfig.listeningMode === "always-on" ? voiceConfig.wakeWord : undefined;
  const cancelWindow = voiceConfig?.cancelWindow ?? null;
  const [transcript, setTranscript] = useState<readonly TranscriptMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);
  const [focusedAt, setFocusedAt] = useState<number | null>(null);
  const [draftSentAt, setDraftSentAt] = useState<number | null>(null);
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState("");
  const [typedNote, setTypedNote] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement | null>(null);
  const finished = useRef(false);
  /** The agents this page's run launched: the only ones its cleanup closes. */
  const launched = useRef<readonly VoicePracticeAgent[] | null>(null);
  /** This page's run (`newRunId`), for a stop sent outside the effect that started it. */
  const runRef = useRef<string | null>(null);
  const [closure, setClosure] = practiceClosure;

  // The repository the other tours open in: a task's, else the first one Mission Control knows.
  const repoHint = useMemo(
    () => tasks.find((task) => taskHasRepository(task) && task.repoRoot && voicePracticeRole(task) === null)?.repoRoot ?? null,
    [tasks],
  );
  const repoHintRef = useRef(repoHint);
  repoHintRef.current = repoHint;

  // Launch the agents while a step is left, and close them when the page goes or the last step ends.
  useEffect(() => {
    if (!active) {
      setRun({ state: "closed" });
      return;
    }
    setOpenedAt(Date.now());
    let gone = false;
    const runId = newRunId();
    runRef.current = runId;
    // Listing repositories is bounded too, and leaving stops it, so it never holds up the stops queued behind it.
    const listing = new AbortController();
    finished.current = false;
    setRun({ state: "starting" });
    void inOrder(async () => {
      const listed = repoHintRef.current
        ? null
        : await fetchReposAnswer({ signal: AbortSignal.any([listing.signal, AbortSignal.timeout(VOICE_PRACTICE_REQUEST_MS)]) });
      const repoRoot = repoHintRef.current ?? listed?.repos[0] ?? null;
      if (gone) return;
      if (listed?.outcome === "failed") {
        setRun({ state: "failed", error: "Mission Control could not list your repositories for the practice agents. Leave the page and come back to try again." });
        return;
      }
      if (!repoRoot) {
        setRun({ state: "failed", error: "No git repository is available for the practice agents. Add one in Dispatch, then come back." });
        return;
      }
      const started = await api.startVoicePractice(repoRoot, runId);
      // Kept even when the page has gone meanwhile: the cleanup queued behind this start closes them.
      if (started.ok && started.agents) launched.current = started.agents;
      // A start whose answer was lost or late may still have launched agents: close what this run launched.
      else await api.stopVoicePractice(undefined, runId);
      if (gone) return;
      if (!started.ok || !started.agents) {
        setRun({ state: "failed", error: started.error ?? "The practice agents could not start." });
        return;
      }
      // A successful start also closed any agents left over from the previous run.
      setClosure(previous => previous.state === "closed" ? previous : { state: "closed" });
      setRun({ state: "ready", agents: started.agents });
      tourOpened(VOICE_PRACTICE_TOUR_ID);
    });
    const unload = () => stopOnUnload(runId, (launched.current ?? []).map((agent) => agent.taskId));
    window.addEventListener("pagehide", unload);
    return () => {
      gone = true;
      listing.abort();
      window.removeEventListener("pagehide", unload);
      const didFinish = finished.current;
      if (didFinish) setClosure({ state: "closing", runId, taskIds: (launched.current ?? []).map(agent => agent.taskId) });
      void inOrder(async () => {
        // Always the run, even with no agent IDs: a start whose answer never came may have launched some.
        const taskIds = (launched.current ?? []).map((agent) => agent.taskId);
        launched.current = null;
        const stopped = await api.stopVoicePractice(taskIds, runId);
        if (didFinish) setClosure(stopped.ok ? { state: "closed" }
          : { state: "failed", error: stopped.error ?? "The practice agents could not be closed.", taskIds, runId });
      });
      // Finishing already closed the window as `finished`; any other way out is an exit. Only this
      // tour's run: a tour opened on the way out (from the palette) keeps its own.
      if (!didFinish) tourClosed("exited", VOICE_PRACTICE_TOUR_ID);
    };
  }, [active, setClosure]);

  const agents = run.state === "ready" ? run.agents : [];
  const agent = agents.find((entry) => entry.role === "agent") ?? null;
  const absent = agents.find((entry) => entry.role === "absent") ?? null;
  const agentTask = agent ? tasks.find((task) => task.id === agent.taskId) ?? null : null;
  const agentSessionId = agentTask?.sessionId ?? null;
  const agentRoster = agent ? voice?.roster.find((row) => row.taskId === agent.taskId) ?? null : null;
  const absentRoster = absent ? voice?.roster.find((row) => row.taskId === absent.taskId) ?? null : null;
  const agentReady = agentRoster?.state === "running";
  // The separator step shows its line only once the word is read, so the default here is never shown as the setting.
  const names: PracticeNames = { agent: agent?.callSign ?? "Echo", absent: absent?.callSign ?? "Nova", separator: separator ?? VOICE_SEPARATOR_DEFAULT };

  // A launch that failed before its session started never joins the fleet: say why rather than
  // wait for it, and stop the run so the agent that did launch is closed too.
  const launchFailed = run.state === "ready"
    ? run.agents.map((entry) => ({ entry, task: tasks.find((task) => task.id === entry.taskId) }))
      .find(({ task }) => task !== undefined && launchFailureOutcome(task) !== null) ?? null
    : null;
  const launchError = launchFailed
    ? `${launchFailed.entry.callSign} could not start: ${launchFailed.task?.error ?? "its launch failed"}.`
    : null;
  useEffect(() => {
    if (!launchError) return;
    setRun({ state: "failed", error: launchError });
    const runId = runRef.current;
    const taskIds = (launched.current ?? []).map((entry) => entry.taskId);
    if (runId) void inOrder(() => api.stopVoicePractice(taskIds, runId));
  }, [launchError]);

  // What voice heard, read as Recently heard reads it.
  useEffect(() => {
    if (run.state !== "ready") return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const read = await fetchRecentlyHeard(controller.signal);
      if (controller.signal.aborted) return;
      if (read) setHeard(read.entries);
      timer = setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [run.state]);

  // The practice agent's written replies, to show them and to know it answered.
  useEffect(() => {
    if (!agentSessionId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const read = await fetchTranscriptTail(agentSessionId, controller.signal);
      if (controller.signal.aborted) return;
      if (read?.messages) setTranscript(read.messages);
      timer = setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [agentSessionId]);

  // "Focus Echo" lands here rather than on the fleet: App keeps the page, and this box takes the caret.
  const takeFocus = useCallback((report?: ComposerFocusReport): boolean => {
    const field = box.current;
    if (!field) {
      report?.({ result: "box-unavailable", reason: "The practice box is not on screen." });
      return false;
    }
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
    setFocusedAt(Date.now());
    report?.({ result: "focused" });
    return true;
  }, []);
  useComposerFocusRequest(agentSessionId ?? "", takeFocus);

  const lastReply = transcript.findLast(writtenReply) ?? null;
  const replies = useMemo(() => practiceReplies(transcript, writtenReply), [transcript]);
  const answeredAt = transcript.findLast((message) => writtenReply(message) && isPracticeAnsweredText(replyText(message)))?.ts ?? null;
  // A hold can report a different blocker while the listener still lacks microphone access.
  const mode = voice?.mode ?? "off";
  const typeOnly = mode === "unavailable" || listenerMicrophoneBlocked(voice) || voice?.pushToTalkBlocked === "microphone";
  const check = shown && agent && absent
    ? checkPracticeStep(shown, { since: openedAt, heard, agentTaskId: agent.taskId, absentTaskId: absent.taskId, focusedAt, draftSentAt, replies, answeredAt },
      typeOnly ? "typing" : "speech", wakeWord)
    : null;
  const passed = shown !== null && (progress.passed.includes(shown) || check?.passed === true);
  const short = check && !check.passed ? check : null;

  // Record a pass as soon as the router shows it, so a reload keeps it.
  useEffect(() => {
    if (shown && check?.passed && !progress.passed.includes(shown)) setProgress(settlePracticeStep(progress, shown, "passed"));
  }, [check?.passed, progress, setProgress, shown]);

  const open = (step: VoicePracticeStepId | null) => {
    setShown(step);
    setOpenedAt(Date.now());
    setTypedNote(null);
    setDraftError(null);
  };
  // Next and Back are always offered, so no step can hold the operator. Next leaves a step that
  // has not passed as skipped; Back changes no progress. Neither touches the practice run.
  const next = () => {
    if (!shown) return;
    const forward = practiceStepForward(progress, shown);
    if (!forward) return;
    if (forward.progress !== progress) setProgress(forward.progress);
    open(forward.step);
  };
  const back = () => {
    const previous = shown ? practiceStepBack(shown) : null;
    if (previous) open(previous);
  };
  const confirm = () => {
    if (!shown) return;
    const settled = settlePracticeStep(progress, shown, "passed");
    const done = currentPracticeStep(settled) === null;
    const final = done ? { ...settled, finished: true } : settled;
    if (done) {
      finished.current = true;
      tourClosed("finished", VOICE_PRACTICE_TOUR_ID);
    }
    setProgress(final);
    open(currentPracticeStep(final));
  };
  const reset = () => {
    setProgress(FRESH_PRACTICE_PROGRESS);
    open(VOICE_PRACTICE_STEPS[0]);
  };
  const retryClose = () => {
    if (closure.state !== "failed") return;
    const { taskIds, runId } = closure;
    setClosure({ state: "closing", runId, taskIds });
    void inOrder(() => api.stopVoicePractice(taskIds, runId)).then((stopped) => setClosure(stopped.ok ? { state: "closed" }
      : { state: "failed", error: stopped.error ?? "The practice agents could not be closed.", taskIds, runId }));
  };

  // The practice agent's question opens in the inbox, selected, so it can be answered there or by
  // voice with nothing more than the option. Each question opens it once.
  const practiceQuestion = shown === "question" && agentSessionId
    ? questions.find((review) => review.sessionId === agentSessionId && review.status === "pending" && review.kind === "input") ?? null
    : null;
  const openedQuestion = useRef<{ sessionId: string; reviewId: string } | null>(null);
  useEffect(() => {
    if (!practiceQuestion || openedQuestion.current?.reviewId === practiceQuestion.id) return;
    openedQuestion.current = { sessionId: practiceQuestion.sessionId, reviewId: practiceQuestion.id };
    onOpenQuestion(practiceQuestion.sessionId, practiceQuestion.id);
  }, [practiceQuestion, onOpenQuestion]);
  // Once the agent has the answer, close the inbox this page opened and go on to the next step.
  const answered = shown === "question" && check?.passed === true;
  useEffect(() => {
    if (!answered) return;
    if (openedQuestion.current) onCloseQuestion(openedQuestion.current.sessionId);
    openedQuestion.current = null;
    const forward = practiceStepForward(settlePracticeStep(progress, "question", "passed"), "question");
    if (!forward) return;
    setProgress(forward.progress);
    open(forward.step);
    // Moving on leaves the question step, so `answered` is false on the next render and this runs once per answer.
  }, [answered, progress, onCloseQuestion, setProgress]);

  const sendDraft = async () => {
    const text = draft.trim();
    if (!text || !agentSessionId) return;
    const sent = await api.sendText(agentSessionId, text);
    if (!sent.ok) {
      setDraftError(sent.error ?? "The draft could not be sent.");
      return;
    }
    setDraft("");
    setDraftError(null);
    setDraftSentAt(Date.now());
  };
  const onDraftKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void sendDraft();
  };
  const sendTyped = async () => {
    const text = typed.trim();
    if (!text || !agentReady) return;
    const result = await api.sendVoicePracticeLine(text);
    if (!result.ok) setTypedNote(result.error ?? "That line could not be routed.");
    else if (result.accepted === false) setTypedNote("Voice is off, so nothing was routed. Turn it on in Settings > Voice.");
    else {
      setTyped("");
      setTypedNote(null);
    }
  };

  const index = shown ? VOICE_PRACTICE_STEPS.indexOf(shown) : VOICE_PRACTICE_STEPS.length;
  const content = shown ? tourStageContent(VOICE_PRACTICE_TOUR_ID, shown) : null;
  const cannotHear = typeOnly || mode === "off" || mode === "muted" || mode === "auto-muted";
  const showTyping = typing || cannotHear;
  // Dedicated Push-to-talk, between holds or during one. A hold during an Always-on call auto-mute
  // also reads `push-to-talk`, but only the dedicated mode carries a session.
  const pushToTalk = !typeOnly && (mode === "waiting-for-key" || (mode === "push-to-talk" && !!voice?.pushToTalkSession));
  // Steps this voice setup cannot do at all; their notes say to skip them.
  const unsupported = (shown === "separator" && pushToTalk) || (shown === "cancel" && cancelWindow?.enabled === false);
  // Next is always there; it is put forward once the step passed, or when the operator needs a way on.
  const needsHelp = (short !== null && short.misses >= PRACTICE_MISSES_BEFORE_HELP) || cannotHear || unsupported;
  const hotkey = voice?.configuredHotkey ? formatChord(voice.configuredHotkey) : null;
  const listeningMode = voiceConfig?.listeningMode ?? null;
  const confirmed = shown !== null && CONFIRMED_PRACTICE_STEPS.includes(shown);
  const live = voice?.transcript?.text?.trim() ?? "";
  const shownReply = lastReply && lastReply.ts >= openedAt ? replyText(lastReply) : null;

  const bars = (
    <ol className="vp-bars" aria-label="Practice progress">
      {VOICE_PRACTICE_STEPS.map((step, at) => {
        const state = progress.passed.includes(step) ? "passed" : progress.skipped.includes(step) ? "skipped" : step === shown ? "current" : "ahead";
        const title = tourStageContent(VOICE_PRACTICE_TOUR_ID, step).title;
        return <li key={step} className={`vp-bar is-${state}`} aria-label={`Step ${at + 1}, ${title}: ${state}`} />;
      })}
    </ol>
  );

  if (!shown) {
    const skipped = progress.skipped.length;
    return (
      <main className="workflow-page vp-page" aria-labelledby="vp-title">
        <section className="vp-stage">
          {bars}
          <h1 id="vp-title" className="vp-title">You finished voice practice</h1>
          <p className="vp-coach">
            {skipped ? `You passed ${progress.passed.length} steps and skipped ${skipped}.` : "You passed every step."}
            {" "}Settings &gt; Voice holds everything you practised.
          </p>
          {closure.state === "closing" && <p className="vp-status" role="status">Closing the practice agents…</p>}
          {closure.state === "closed" && <p className="vp-status" role="status">The practice agents are closed.</p>}
          {closure.state === "failed" && (
            <p className="vp-status is-error" role="alert">
              {closure.error === null ? "Closing the practice agents could not be confirmed."
                : `The practice agents could not all be closed: ${closure.error}`}
            </p>
          )}
          <div className="vp-actions">
            {closure.state === "failed" && (
              <Tooltip label="Try closing the practice agents again">
                <button type="button" className="btn btn-primary" onClick={retryClose}>Close them again</button>
              </Tooltip>
            )}
            <Tooltip label="Clear this browser's saved practice progress and start again from the first step">
              <button type="button" className={closure.state === "failed" ? "btn" : "btn btn-primary"} onClick={reset}>Practise again</button>
            </Tooltip>
            <Tooltip label="Open Settings > Voice">
              <button type="button" className="btn" onClick={() => onOpenVoiceSettings("voice/listening-mode")}>Voice settings</button>
            </Tooltip>
            <Tooltip label="Leave voice practice for the fleet">
              <button type="button" className="btn btn-ghost" onClick={onExit}>Back to the fleet</button>
            </Tooltip>
          </div>
        </section>
      </main>
    );
  }

  if (requirement) {
    const { showListeningModeCheck } = requirement;
    return (
      <main className="workflow-page vp-page" aria-labelledby="vp-title">
        <section className="vp-stage vp-setup">
          <p className="vp-kicker">Practice voice · step {index + 1} of {VOICE_PRACTICE_STEPS.length}</p>
          <h1 id="vp-title" className="vp-title">Get ready for voice</h1>
          <div className="vp-coach">
            <p className="vp-requirement">Required for speaking</p>
            <div role="status">
              <h2>{requirement.title}</h2>
              <p>{requirement.detail}</p>
            </div>
            {enabled !== null && (
              <div className="vp-actions">
                {showListeningModeCheck && (
                  <Tooltip label="Check your Push-to-talk shortcut or switch to Always-on">
                    <button type="button" className="btn btn-primary" onClick={() => onOpenVoiceSettings("voice/listening-mode")}>Check listening mode</button>
                  </Tooltip>
                )}
                <Tooltip label="Review the speech model and microphone in Settings > Setup > Voice">
                  <button type="button" className={showListeningModeCheck ? "btn" : "btn btn-primary"} onClick={onOpenVoiceSetup}>Open Voice setup</button>
                </Tooltip>
              </div>
            )}
          </div>
          <div className="vp-preferences">
            <h2>Optional preferences</h2>
            <p>Skip these to keep your saved choices. Select a preference to open it in Voice settings.</p>
            {enabled && voiceConfig ? (
              <PreferenceLinks listeningMode={voiceConfig.listeningMode} playback={voiceConfig.speech.playback} open={onOpenVoiceSettings} />
            ) : enabled !== null && (
              <SavedPracticePreferences>
                {saved => <PreferenceLinks {...saved} open={onOpenVoiceSettings} />}
              </SavedPracticePreferences>
            )}
          </div>
          <p className="vp-status">In Settings, choose <strong>Return to voice practice</strong> to come back to step {index + 1}.</p>
          <div className="vp-actions">
            <Tooltip label="Leave voice practice. Your progress is saved in this browser">
              <button type="button" className="btn btn-ghost" onClick={onExit}>Exit practice</button>
            </Tooltip>
          </div>
        </section>
      </main>
    );
  }

  const title = typeOnly && shown === "address" ? "Type the name first"
    : typeOnly && shown === "focus" ? "Focus, then type" : content?.title;
  const description = cannotHear && shown === "settings"
    ? "Voice cannot hear you right now. You can finish practice without speaking. Choose Voice settings to review your preferences or Finish to close the practice agents."
    : typeOnly && !confirmed ? "Voice cannot hear you right now. Type each line below and choose Send line. Your typed messages stay with the practice agents."
    : content ? practiceCopy(content.description, names) : "";
  const say = practiceLines(content?.details, pushToTalk ? "push-to-talk" : "always-on");
  const sequence = isPushToTalkSequence(say);
  const spoken = say.filter((line) => line.kind === "speech");
  return (
    <main className="workflow-page vp-page" aria-labelledby="vp-title">
      <section className={shown === "heard" ? "vp-stage is-heard-step" : "vp-stage"}>
        {bars}
        <p className="vp-kicker">Practice voice · step {index + 1} of {VOICE_PRACTICE_STEPS.length}</p>
        <h1 id="vp-title" className="vp-title">{title}</h1>
        {run.state === "starting" && <p className="vp-status" role="status">Starting {names.agent} and {names.absent}…</p>}
        {run.state === "failed" && <p className="vp-status is-error" role="alert">{run.error}</p>}
        {run.state === "ready" && !agentReady && <p className="vp-status" role="status">Waiting for {names.agent} to join the fleet…</p>}
        {shown === "resend" && run.state === "ready" && absentRoster?.state === "running" && (
          <p className="vp-status" role="status">Waiting for {names.absent} to stop…</p>
        )}
        <p className="vp-coach">{description}</p>
        <PracticeNameHolders tasks={tasks} />
        {shown === "address" && (
          <section className="vp-listen" aria-labelledby="vp-listen-title">
            <h2 id="vp-listen-title" className="vp-listen-title">How voice listens</h2>
            <p className="vp-listen-now" role="status">
              {listeningMode === null ? "Reading your listening mode from Settings > Voice…"
                : typeOnly ? <>You are in <strong>{listeningMode === "push-to-talk" ? "Push-to-talk" : "Always-on"}</strong>. Check Settings &gt; Setup &gt; Voice to resume speaking.</>
                : listeningMode === "push-to-talk"
                  ? <>You are in <strong>Push-to-talk</strong>. {hotkey
                    ? <>Hold <kbd>{hotkey}</kbd> while you say each line, and release it when you finish.</>
                    : "No push-to-talk key is set yet: record one below before you start."}</>
                  : <>You are in <strong>Always-on</strong>. Voice hears you whenever it is unmuted, so just speak.{wakeWord !== undefined && <> Start each message with your wake word, <strong>{wakeWord}</strong>, then the name.</>} To hold a key while you talk instead, choose Push-to-talk and record its key.</>}
            </p>
            <div className="vp-listen-rows">
              <ListeningModeRow mode={voiceConfig?.listeningMode} update={voiceSettings.update} />
              {listeningMode === "push-to-talk" && <MuteHotkey state={voiceSettings} voice={voice} />}
            </div>
          </section>
        )}
        {shown === "cancel" && cancelWindow && !cancelWindow.enabled && (
          <p className="vp-note">The cancel window is off in Settings &gt; Voice, so messages send at once and there is nothing to cancel. Turn it on, or skip this step.</p>
        )}
        {shown === "separator" && pushToTalk && (
          <p className="vp-loud" role="note">
            <strong>You are in Push-to-talk, where {separator ?? "the separator word"} is an ordinary word.</strong>
            {" "}Choose Next to skip this step, or type the line below.
          </p>
        )}
        {shown === "separator" && separator === null && (
          <p className="vp-status" role="status">Reading your separator word from Settings &gt; Voice…</p>
        )}
        {sequence && (
          <p className="vp-loud" role="note">
            <strong>In Push-to-talk these are separate inputs: one press of {hotkey ?? PRACTICE_NO_HOTKEY} for each.</strong>
          </p>
        )}
        {say.length > 0 && !(shown === "separator" && separator === null) && (() => {
          // The copy says what each line is (`kind`); the page never guesses it from the wording.
          const lineText = (line: (typeof say)[number]) => practiceLine(line, names, { hotkey, wakeWord, typed: cannotHear });
          const items = say.map((line, index) => (
            <li key={line.label}>
              <span>{typeOnly && line.kind === "speech" ? (index === 0 ? "Type" : "Then type") : practiceCopy(line.label, names, hotkey)}</span>
              {line.kind === "speech" ? <q>{lineText(line)}</q> : <b>{lineText(line)}</b>}
            </li>
          ));
          return sequence
            ? <ol className="vp-say is-sequence" aria-label="What to say">{items}</ol>
            : <ul className="vp-say" aria-label={typeOnly ? "What to type" : "What to say"}>{items}</ul>;
        })()}
        {cannotHear && !typeOnly && shown !== "settings" && (
          <p className="vp-note" role="status">
            Voice is {VOICE_MODE_LABEL[mode].toLowerCase()}, so it cannot hear you right now. Type each line instead: it is routed the same way.
          </p>
        )}
        {live && !cannotHear && <p className="vp-live" aria-label="What voice is hearing">{live}</p>}

        {shown === "focus" && (
          <div className="vp-box">
            <label htmlFor="vp-draft">Message to {names.agent}</label>
            <textarea
              id="vp-draft"
              ref={box}
              rows={2}
              value={draft}
              disabled={!agentSessionId}
              placeholder={typeOnly ? "Type your draft here" : `Say “focus ${names.agent}” to put the caret here`}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onDraftKey}
            />
            <div className="vp-box-foot">
              <span className="vp-box-hint">Press <kbd>Enter</kbd> to send, <kbd>Shift</kbd>+<kbd>Enter</kbd> for a new line.</span>
              <Tooltip label={`Send this draft to ${names.agent}`}>
                <button type="button" className="btn btn-primary" disabled={!agentSessionId || !draft.trim()} onClick={() => void sendDraft()}>Send</button>
              </Tooltip>
            </div>
            {draftError && <p className="vp-status is-error" role="alert">{draftError}</p>}
          </div>
        )}
        {shown === "heard" && <div className="vp-heard"><RecentlyHeard roster={voice?.roster ?? []} /></div>}

        {passed ? (
          <p className="vp-result is-passed" role="status">Done. Voice did what this step asks.</p>
        ) : short?.waiting ? (
          <p className="vp-result is-waiting" role="status">{short.waiting}</p>
        ) : null}
        {!passed && short?.miss && (
          <p className="vp-result is-miss" role="status">
            Voice heard “{short.miss.text}”{short.miss.typed ? " (typed)" : ""}. {missSentence(short.miss, names, wakeWord)}
          </p>
        )}
        {shownReply && (
          <div className="vp-reply" aria-label={`${names.agent}'s reply`}>
            <strong>{names.agent}</strong>
            <p>{shownReply}</p>
          </div>
        )}

        {showTyping && !passed && !confirmed && (
          <form className="vp-typed" onSubmit={(event) => { event.preventDefault(); void sendTyped(); }}>
            <label htmlFor="vp-typed">Type a line</label>
            <input
              id="vp-typed"
              value={typed}
              maxLength={500}
              autoComplete="off"
              placeholder={spoken[0] ? `Type: ${practiceLine(spoken[0], names, { hotkey, wakeWord, typed: true })}` : "Type what you would say"}
              onChange={(event) => setTyped(event.target.value)}
            />
            <Tooltip label="Route this line as if you had said it, among the practice agents only">
              {/* Until Echo is on the roster there is nobody for a line to reach. */}
              <button type="submit" className="btn" disabled={!typed.trim() || !agentReady}>Send line</button>
            </Tooltip>
            {typedNote && <p className="vp-status is-error" role="alert">{typedNote}</p>}
          </form>
        )}

        <div className="vp-actions">
          {index > 0 && (
            <Tooltip label="Go back to the previous step. Your progress is kept">
              <button type="button" className="btn" onClick={back}>Back</button>
            </Tooltip>
          )}
          {shown !== "settings" && (
            <Tooltip label={passed ? "Go on to the next step" : "Go on without passing this step. It stays unpassed until you come back and do it"}>
              <button type="button" className={passed || needsHelp ? "btn btn-primary" : "btn"} onClick={next}>Next</button>
            </Tooltip>
          )}
          {shown === "heard" && !passed && (
            <Tooltip label="Go on once you have found your messages in Recently heard">
              <button type="button" className="btn btn-primary" onClick={confirm}>I found it</button>
            </Tooltip>
          )}
          {shown === "settings" && (
            <Tooltip label="Finish voice practice and close the practice agents">
              <button type="button" className="btn btn-primary" onClick={confirm}>Finish</button>
            </Tooltip>
          )}
          <Tooltip label="Review preferences in Settings > Voice and return to this step">
            <button type="button" className="btn" onClick={() => onOpenVoiceSettings("voice/listening-mode")}>Voice settings</button>
          </Tooltip>
          {!passed && !confirmed && !cannotHear && (
            <Tooltip label={typing ? "Hide the typing box" : "Type the lines instead of saying them"}>
              <button type="button" className="btn btn-ghost" aria-pressed={typing} onClick={() => setTyping((on) => !on)}>
                {typing ? "Hide typing" : "Type instead"}
              </button>
            </Tooltip>
          )}
          <Tooltip label="Clear this browser's saved practice progress and start again from the first step">
            <button type="button" className="btn btn-ghost" onClick={reset}>Reset progress</button>
          </Tooltip>
          <Tooltip label="Leave voice practice. Your progress is saved in this browser">
            <button type="button" className="btn btn-ghost" onClick={onExit}>Exit practice</button>
          </Tooltip>
        </div>
      </section>
    </main>
  );
}
