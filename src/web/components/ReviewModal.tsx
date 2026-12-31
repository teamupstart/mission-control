import { useVoiceFormAdapter } from "../lib/voice-forms.ts";
import { InboxFormContext } from "../lib/voice-inbox.ts";
import { applyReviewFields } from "../lib/voice-review-draft.ts";
import { inboxDigest, inboxFields, inboxPin, standingControl, STANDING_LABEL } from "@shared/voice-form-inbox.ts";
import { VoiceFormSubmission } from "./VoiceFormSubmission.tsx";
import { authorizeSessionControl } from "../lib/session-control-authorization.ts";
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { Sparkles } from "lucide-react";
import { Icon } from "./Icon.tsx";
import {
  dropsOperatorHandoffHold,
  INTENT_MISMATCH_KEEP_LABEL,
  INTENT_PROPOSAL_ACCEPT,
  INTENT_PROPOSAL_DECISION,
  INTENT_PROPOSAL_KEEP,
  type IntentProposalDetails,
} from "@shared/intent.ts";
import { describeIntentChange } from "@shared/intent-change.ts";
import type { PaneDialog, PlanDecisionAnswer, ReviewItem, Session, SessionNoteSummary } from "@shared/types.ts";
import { api } from "../lib/api.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { INBOX_DIRECT_ANSWERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { VOICE_CARD_FILL_FLAG } from "@shared/voice.ts";
import { authorizeWorkflowDecision, canAuthorizeWorkflowDecision } from "../lib/session-control-authorization.ts";
import {
  useWorkflowDecisionChannel, WORKFLOW_DECISION_SESSION_ONLY_NOTE, WORKFLOW_DECISION_VOICE_NOTE,
  WORKFLOW_DECISION_VOICE_REFUSAL,
} from "../lib/workflow-decision-channel.ts";
import { DiffView } from "./DiffView.tsx";
import { PlanView } from "./PlanView.tsx";
import { ChatGlyph, DecisionForm, decisionChoiceKey, toDecisionAnswers, type PlanVoiceSubmission } from "./PlanDecisions.tsx";
import { CHAT_ABOUT_IT, decisionLead, formatResponse } from "@shared/review-item.ts";
import { preferDecisionNoteWithChoice, restoreRequestInputText } from "@shared/request-input.ts";
import { approvesFinalBundle } from "@shared/managed-plans.ts";
import { inputBody, reviewDecisions, showsBody } from "../lib/reviews.ts";
import { AgentDot } from "./session-bits.tsx";
import { PaneDialogPrompt } from "./PaneDialogPrompt.tsx";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import {
  ForemanRecommendationButton,
  ForemanRecommendationSidecar,
} from "./ForemanRecommendation.tsx";
import {
  foremanNoteForReview,
  recommendedChoiceKeys,
  type RecommendationChoice,
} from "../lib/foreman-review.ts";
import { Tooltip } from "./Tooltip.tsx";
import { useTourTaskTargetRef } from "../tour/target-context.tsx";
import { clearReviewDraft, readReviewDraft, useReviewDraft } from "../lib/review-drafts.ts";
import { canSnoozeReview, snoozesPlan } from "@shared/review-snooze.ts";
import { ReminderBanner, RemindLaterButton, SnoozeSheet } from "./ReviewSnooze.tsx";
import { RevisionTag } from "./ReviewRevision.tsx";
import { useWorkspacePaths, type SessionFilesController } from "../lib/sessionFiles.ts";
import { QuestionBody } from "./QuestionBody.tsx";
import { IntentHelp } from "./IntentHelp.tsx";
import { InlineLinks, ReviewTitleText } from "./InlineLinks.tsx";
import type { OpenCheckoutPath } from "../lib/checkoutLinks.ts";
import { questionStatusLine, questionWait, useQuestionAgent, type QuestionAgent } from "../lib/async-questions.ts";
import { useNow } from "../useNow.ts";
import { useAgentName } from "../lib/agent-names.ts";
import { QuestionVoiceHint, VoiceAnswerFooter } from "./VoiceAnswerFooter.tsx";
import { VoiceAnswersContext } from "../lib/voice-open-cards.ts";
import { VoiceRosterContext } from "../lib/voice-roster.ts";
import { AgentName } from "./AgentName.tsx";
import { isDaemonWorkflowCard, isWorkflowRunCard } from "@shared/workflow-v2/cards.ts";

/**
 * Modal for acting on a session's pending reviews. A diff or plan is approved or
 * sent back with a note; a question is answered - as free text, or by picking from the
 * options the agent supplied; any review can also be dismissed without sending an answer.
 * Each resolution unblocks only the agent wait for that review (for diff/input/plan-decisions)
 * via the MCP long-poll.
 *
 * The options case is what a dispatched session's clarifying question looks like now:
 * `ask-channel.ts` disallows Claude's built-in `AskUserQuestion`, so instead of drawing a
 * menu on a terminal nobody is watching, the agent calls `request_input` with its choices
 * and blocks here.
 */
const useInitialFocusEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

export function ReviewModal({
  session,
  reviews, focusQuestion, onQuestionFocused,
  dialog = null,
  onClose,
  onMovedToChat,
  files,
  onOpenPath,
}: {
  session: Session;
  reviews: ReviewItem[];
  focusQuestion?: { reviewId: string } | null;
  onQuestionFocused?: (request: { reviewId: string }) => void;
  /**
   * A menu the session is parked on (`activePaneDialog`), answered here by the Conversation's
   * own `PaneDialogPrompt`, so a resident's every requested decision opens in this one modal.
   */
  dialog?: PaneDialog | null;
  onClose: () => void;
  /** A question was moved to the conversation; the caller takes the operator there. */
  onMovedToChat?: (sessionId: string) => void;
  /**
   * The session files store, for the checkout listing that decides which paths a question's
   * text names. The question is often a choice between files the agent just wrote - mock-ups
   * above all - and this card is where the operator makes it.
   */
  files?: SessionFilesController;
  /** Open one checkout file in the session's Files tab, at a line when the link named one. */
  onOpenPath?: (sessionId: string, path: string, line?: number | null) => void;
}): React.JSX.Element {
  const selectedIsDrawn = reviews.some(r => r.id === focusQuestion?.reviewId);
  useEffect(() => {
    if (!selectedIsDrawn || !focusQuestion) return;
    const card = document.querySelector<HTMLElement>(`.review-modal [data-voice-question="${CSS.escape(focusQuestion.reviewId)}"]`);
    card?.focus();
    if (card && document.activeElement === card) onQuestionFocused?.(focusQuestion);
  }, [focusQuestion, selectedIsDrawn, onQuestionFocused]);
  const checkoutPaths = useWorkspacePaths(files, session.id, Boolean(session.cwd && onOpenPath));
  const openPath = onOpenPath
    ? (path: string, line?: number | null) => {
        onClose();
        onOpenPath(session.id, path, line);
      }
    : undefined;
  const tourTargetRef = useTourTaskTargetRef<HTMLElement>("see-work:review-modal", session.task?.id);
  const firstTitleRef = useRef<HTMLHeadingElement>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const attachSurfaceRef = useCallback((element: HTMLElement | null) => {
    panelRef.current = element;
    tourTargetRef(element);
  }, [tourTargetRef]);
  const initialVoiceFocus = useRef(Boolean(focusQuestion && selectedIsDrawn));
  useInitialFocusEffect(() => {
    // Land initial focus on the first review heading (same as AttentionInbox) or the dialog
    // panel so Overlay's ariaModal focus guard does not fall back to Close (esc) and pop up
    // its tooltip immediately on open.
    if (initialVoiceFocus.current) return;
    (firstTitleRef.current ?? panelRef.current)?.focus({ preventScroll: true });
  }, []);
  const pending = reviews.length + (dialog ? 1 : 0);
  const name = useAgentName(session);
  // Close automatically once the session has nothing left pending: no review and no menu.
  useEffect(() => {
    if (pending === 0) onClose();
  }, [pending, onClose]);

  return (
    <Overlay
      id={OVERLAY_IDS.reviews}
      onClose={onClose}
      className="modal review-modal"
      role="dialog"
      ariaLabel="Review request"
      ariaModal
      showVoiceTranscript
      surfaceRef={attachSurfaceRef}
    >
      <header className="modal-head">
        <div>
          <AgentDot agent={session.agent} />
          <AgentName view={name} />
          <span className="dim"> · {pending} pending</span>
        </div>
        <Tooltip label="Close the review queue - nothing is resolved">
          <button className="btn btn-ghost" onClick={onClose}>
            Close (esc)
          </button>
        </Tooltip>
      </header>
      <div className="modal-body">
        {dialog && <PaneDialogPrompt sessionId={session.id} dialog={dialog} note={session.note} />}
        {reviews.map((r, index) => (
          <ReviewCard
            key={r.id}
            review={r}
            titleRef={index === 0 ? firstTitleRef : undefined}
            session={session}
            note={session.note}
            onMovedToChat={onMovedToChat}
            checkoutPaths={checkoutPaths}
            onOpenPath={openPath}
          />
        ))}
      </div>
    </Overlay>
  );
}

/**
 * One pending review, answered in place.
 *
 * Exported because it is session-AGNOSTIC - `api.resolveReview` is its whole dependency - so
 * the attention inbox draws every session's questions with the same card rather than growing a
 * second answering surface that would have to be kept in step with this one. Its `namePrefix`
 * below is what makes that safe.
 */
export function ReviewCard({
  review,
  titleRef,
  session = null,
  note: sessionNote,
  onMovedToChat,
  checkoutPaths = null,
  onOpenPath,
  namesAsker = true,
}: {
  review: ReviewItem;
  /** The inbox uses this to land the keyboard at a particular question. */
  titleRef?: Ref<HTMLHeadingElement>;
  /**
   * The session that asked, live. A message-mode question reads it for its status
   * line: whether the agent is still working past the question or has stopped on it. Every other
   * review ignores it.
   */
  session?: Pick<Session, "id" | "name" | "state" | "stateConfirmed" | "task"> | null;
  note?: SessionNoteSummary | null;
  /** Paths in the session's checkout; a question, plan or decisions body naming one links it to Files. */
  checkoutPaths?: ReadonlySet<string> | null;
  onOpenPath?: OpenCheckoutPath;
  /**
   * Called once an answer that moved at least one question to chat has been delivered, so the
   * surface can close and focus the session's message box: the conversation is where the
   * operator goes next.
   */
  onMovedToChat?: (sessionId: string) => void;
  /**
   * Whether the head names who asked. The inbox passes false: its row header above the card
   * already names the agent, with its call sign, and a second, narrower copy here only got cut
   * short.
   */
  namesAsker?: boolean;
}): React.JSX.Element {
  const cardFill = useFeatureFlag(VOICE_CARD_FILL_FLAG);
  const directAnswers = useFeatureFlag(INBOX_DIRECT_ANSWERS_FLAG_ID);
  // Everything typed or picked lives in the review-draft map, not in this mount, so closing
  // the modal, folding the inbox or reloading the page brings it back on the next open.
  const [draft, updateDraft] = useReviewDraft(review.id);
  const { note, answer, approveFuture } = draft;
  const setNote = (next: string) => updateDraft((d) => ({ ...d, note: next }));
  const setAnswer = (next: string) => updateDraft((d) => ({ ...d, answer: next }));
  const setApproveFuture = (next: boolean) => updateDraft((d) => ({ ...d, approveFuture: next }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [sessionOnlyConfirmation, setSessionOnlyConfirmation] = useState<{ draft: typeof draft; send: () => void } | null>(null);
  const sendSessionOnly = sessionOnlyConfirmation?.draft === draft ? sessionOnlyConfirmation.send : null;
  const [foremanOpen, setForemanOpen] = useState(false);
  // "Remind me later" opens a sheet in place of the answer form. Local to this mount on
  // purpose: closing the modal mid-choice drops the half-made snooze, never the draft answer.
  const [snoozing, setSnoozing] = useState(false);
  // A filed plan form offers it too (`snoozableAsk`).
  const snoozable = canSnoozeReview(review);
  // How the agent waits right now, so Remind me later says what is true of it (`QUESTION_ACTION_COPY`).
  // The asking session, marked when it is a resident the operator paused (`questionAgentStatus`).
  const agent = useQuestionAgent(session);
  const wait = questionWait(review, agent);
  // Who asked, by the one naming rule: a line in the head, and the name the question's spoken
  // hints address.
  const asker = useAgentName(session ?? { name: "" });
  const question = review.kind === "input";
  // An answer from the desktop app asks the shell to confirm the click so a bound workflow can
  // count it as a decision (`resolve`). A daemon the app did not start cannot, and says so up front.
  const asksWorkflowDecision = review.kind === "input" && !!(review.workflowDecisionEligible ?? review.snoozable)
    && canAuthorizeWorkflowDecision();
  const { unlinked: sessionOnlyByDaemon, checking: checkingDaemon } = useWorkflowDecisionChannel(asksWorkflowDecision);
  const foremanTriggerRef = useRef<HTMLButtonElement>(null);
  const decisions = reviewDecisions(review);
  const goalAmendment = review.goalAmendment;
  const formDecisions = restoreRequestInputText(review.kind, decisions, directAnswers);
  const preferNoteWithChoice = preferDecisionNoteWithChoice(review.kind, directAnswers);
  const voiceAnswers = useContext(VoiceAnswersContext);
  const voicePlan = review.kind === "plan-decisions" && !!voiceAnswers && voiceAnswers.planFormsByVoice !== false;
  const drawnQuestion = question && voiceAnswers !== null && !snoozing;
  const voiceQuestion = drawnQuestion && (decisions?.length ?? 0) <= 1;
  const call = voiceAnswers?.conversation;
  const { exchange, cancel: cancelConversationQuestion, cancelFailed } = voiceAnswers?.questionFor?.(review) ?? {};
  const pendingAnswer = voiceQuestion ? voiceAnswers.answers.get(review.id) : undefined;
  const speaker = useContext(VoiceRosterContext).find(row => row.sessionId === review.sessionId);
  // The daemon owns the deadline. Once the operator edits this preview, the draft
  // owns the inputs immediately, including while the cancel request is in flight.
  const [editCancel, setEditCancel] = useState<{ id: string; status: "requested" | "failed" } | null>(null);
  const origin = pendingAnswer?.originId ?? pendingAnswer?.id;
  const manualEdit = !!origin && draft.voiceEditOrigin === origin;
  const cancelStatus = manualEdit ? (editCancel?.id === pendingAnswer?.id ? editCancel?.status : undefined) ?? "requested" : undefined;
  const preview = cancelStatus ? undefined : pendingAnswer;
  const voiceSelection = preview?.selections?.[0];
  const displayedAnswers = voiceSelection ? { [voiceSelection.decisionId]: {
    selected: voiceSelection.selected, other: voiceSelection.other ?? "", note: "",
  } } : draft.decisions;
  const requestedRevision = useRef<string | undefined>(undefined);
  const cancelEdited = useCallback(async (revision: string, originId: string) => {
    requestedRevision.current = revision;
    const attempt = { id: revision, status: "requested" as const };
    setEditCancel(attempt);
    const result = await api.voiceAnswerAction(originId, "cancel", undefined, review.id);
    if (!result.ok) setEditCancel(current => current === attempt ? { ...attempt, status: "failed" } : current);
  }, [review.id]);
  const [voiceError, setVoiceError] = useState<{ id: string; message: string } | null>(null);
  const revision = pendingAnswer?.id;
  useEffect(() => {
    // A correction may overtake cancellation. The draft keeps the input and the
    // corrected action gets its own retry even if the first request is stalled.
    if (manualEdit && revision && origin && requestedRevision.current !== revision) void cancelEdited(revision, origin);
  }, [manualEdit, revision, origin, cancelEdited]);
  const answerAction = async (action: "cancel" | "send-now") => {
    if (!pendingAnswer) return;
    if (manualEdit && action === "cancel") return cancelEdited(pendingAnswer.id, origin!);
    const result = await api.voiceAnswerAction(pendingAnswer.id, action, voiceAnswers?.windowId);
    if (!result.ok) setVoiceError({ id: pendingAnswer.id, message: result.error ?? "This answer is no longer pending." });
  };
  function cancelForManualEdit() {
    void cancelConversationQuestion?.();
    if (!preview || !origin) return;
    updateDraft(d => ({ ...d, voiceEditOrigin: origin }));
    void cancelEdited(preview.id, origin);
  }
  const footer = pendingAnswer && <VoiceAnswerFooter answer={pendingAnswer} options={decisions?.[0]?.options}
    act={answerAction} canSubmit={!!voiceAnswers?.windowId && voiceAnswers.windowId === pendingAnswer.footerWindowId} cancelStatus={cancelStatus} />;
  // The daemon marks the reviews that can carry it; an unbound form with the same question cannot.
  const finalBundle = standingControl(review);
  const filling = useContext(InboxFormContext);
  const client = filling && !snoozing ? filling.client : undefined;
  const card = useRef<HTMLElement>(null);
  const standing = useRef<HTMLInputElement>(null);
  const stop = useRef<HTMLButtonElement>(null);
  const [announced, setAnnounced] = useState(false);
  const writing = useRef(false);
  const visible = () => !!card.current?.getClientRects().length && !card.current.closest("[inert], [data-overlay-top=false]");
  useEffect(() => { if (!client) setAnnounced(false); }, [client]);
  const voiceFill = useVoiceFormAdapter(client, {
    id: "inbox", review: client ? inboxPin(review) : undefined, identity: draft, resumed: false,
    ready: !snoozing && review.status === "pending",
    fields: () => inboxFields(review, answer, draft.decisions, directAnswers),
    actions() {
      const button = card.current?.querySelector<HTMLButtonElement>("button[data-dialog-default]");
      return [{ id: "answer", label: button?.textContent?.trim() || (decisions ? "Submit" : "Send answer"),
        enabled: visible() && !!button?.getClientRects().length && (!button.disabled || writing.current) && !pendingAnswer }];
    },
    apply(changes) {
      if (!busy && !pendingAnswer && visible()) {
        updateDraft(current => applyReviewFields(review, current, changes, directAnswers));
        return [];
      }
      return Object.keys(changes);
    },
    reveal() {},
    manual() { setErr("Voice fill stopped. Finish this answer manually."); },
    close: filling?.close,
    standing() {
      if (!finalBundle || !visible() || !standing.current?.getClientRects().length || standing.current.disabled) return;
      setApproveFuture(true);
      setAnnounced(true);
      standing.current.scrollIntoView({ block: "nearest" });
    },
    countdownVisible() {
      const bounds = stop.current?.getBoundingClientRect();
      if (!visible() || !bounds?.width || !bounds.height) return false;
      const at = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
      return stop.current!.contains(at);
    },
    async submit(_action, authorize) {
      if (busy || pendingAnswer || !visible() || readReviewDraft(review.id) !== draft) return;
      const selections = formDecisions
        ? toDecisionAnswers(formDecisions, draft.decisions, { preferNoteWithChoice, unifiedFreeform: directAnswers })
        : null;
      const response = formDecisions && selections ? formatResponse(formDecisions, selections, decisionLead(review.kind)) : answer.trim();
      const grant = finalBundle && approveFuture && approvesFinalBundle(selections);
      let submitId: string | undefined;
      const claim = await authorize({ target: "inbox", ...inboxPin(review),
        submissionDigest: inboxDigest(response, selections, grant) }, token => { submitId = token; });
      if (!claim || !visible() || readReviewDraft(review.id) !== draft) return;
      if (voicePlan) {
        if (!submitId) return;
        const detail: PlanVoiceSubmission = { claim, submitId };
        card.current?.dispatchEvent(new CustomEvent("voice-form-submit", { detail }));
        await detail.work;
      } else if (question) await resolve("answer", response, selections, undefined, false, claim);
    },
  });
  const foremanNote = foremanNoteForReview(review, sessionNote);
  const recommendationChoices: RecommendationChoice[] =
    decisions?.flatMap((decision) =>
      decision.options.map((option) => ({
        key: decisionChoiceKey(decision.id, option.id),
        label: option.label,
        detail: option.detail,
        // A review can carry several decisions, and two of them may offer the same wording.
        // Naming the decision keeps a match on one from marking its twin on another.
        group: decision.id,
      })),
    ) ?? [];
  const recommendedKeys = recommendedChoiceKeys(
    foremanNote?.recommendation,
    recommendationChoices,
  );
  const foremanPicks = recommendationChoices.filter((choice) => recommendedKeys.has(choice.key));
  const foremanAvailable = Boolean(
    foremanNote && (foremanNote.recommendation?.trim() || foremanNote.brief?.trim()),
  );

  useEffect(() => {
    if (!foremanAvailable) setForemanOpen(false);
  }, [foremanAvailable]);

  async function resolve(
    action: "approve" | "reject" | "answer" | "dismiss",
    response: string | null,
    selections: PlanDecisionAnswer[] | null = null,
    voiceSubmitId?: string,
    sessionOnly = false,
    claim?: string,
  ) {
    if (writing.current) return;
    // One definition of "asks the desktop to confirm" for the hold and the send: `asksWorkflowDecision`,
    // plus what only an answer being sent can add. A "Chat about it" answer is never confirmed.
    const wantsConfirmation = asksWorkflowDecision && action === "answer" && !!response
      && !selections?.every(answer => answer.chat);
    // A daemon that reported it cannot confirm the click is not asked to: the answer goes to the
    // session in one step, as the note under the form says.
    const sendToSessionOnly = sessionOnly || (sessionOnlyByDaemon && !claim);
    const asksDesktop = wantsConfirmation && !sendToSessionOnly;
    // A spoken answer has no session-only send: the server refuses an unconfirmed one. So when the
    // daemon has said it cannot confirm, refuse here, with no request, and leave the words in the
    // field for the button. Sending it would be a failed attempt that is certain in advance. The
    // voice fill ends with it, so the card stops inviting "send it" for a send it will refuse again.
    if (wantsConfirmation && claim && sessionOnlyByDaemon) {
      client?.close();
      setErr(WORKFLOW_DECISION_VOICE_REFUSAL);
      return;
    }
    // The shell arms a click only during the click itself, so this cannot wait for the daemon's
    // answer. The send controls are held until it arrives (`checkingDaemon`); this is the backstop
    // for a path that reaches here regardless, and it leaves the draft as it was.
    if (asksDesktop && !claim && checkingDaemon) return;
    if (!claim) client?.close();
    setSessionOnlyConfirmation(null);
    let decisionRequestId: string | undefined;
    if (asksDesktop && response) {
      const requestId = crypto.randomUUID();
      if (!authorizeWorkflowDecision({ requestId, reviewId: review.id, decision: response })) {
        setErr("The desktop could not verify this answer. Try submitting it again.");
        return;
      }
      decisionRequestId = requestId;
    }
    setBusy(true);
    setErr(null);
    let goalAmendmentClick: string | undefined;
    if (goalAmendment && selections?.[0]?.selected.includes("confirm")) {
      goalAmendmentClick = crypto.randomUUID();
      if (!authorizeSessionControl({ sessionId: review.sessionId, requestId: goalAmendmentClick, enabled: true, goalAmendmentReviewId: review.id })) {
        setBusy(false);
        setErr("Confirm this Goal amendment in the Mission Control desktop app.");
        return;
      }
    }
    writing.current = !!claim;
    const r = await api.resolveReview(
      review.id,
      action,
      response,
      selections,
      // Granted only alongside an approval of this bundle, never with "Needs revision".
      action === "answer" && finalBundle && approveFuture && approvesFinalBundle(selections),
      voiceSubmitId,
      decisionRequestId,
      goalAmendmentClick,
      undefined,
      claim,
    );
    writing.current = false;
    setBusy(false);
    if (!r.ok) {
      setErr(r.error ?? "failed");
      if (!claim && r.code === "workflow_decision_channel_unavailable") {
        setSessionOnlyConfirmation({ draft, send: () => {
          if (readReviewDraft(review.id) === draft) void resolve(action, response, selections, voiceSubmitId, true);
        } });
      }
      return;
    }
    // Delivered: the draft has nothing left to come back for. A failed resolve keeps it.
    clearReviewDraft(review.id);
    if (selections?.some((a) => a.chat)) onMovedToChat?.(review.sessionId);
  }

  /**
   * "Chat about it" on an open-ended question. Built through `formatResponse`, like a form's
   * answer, so the agent reads the same instruction either way; anything already typed goes
   * along as the note, which is usually what is unclear.
   */
  function chatAboutQuestion(): void {
    const typed = answer.trim();
    const selections: PlanDecisionAnswer[] = [
      { decisionId: "q", selected: [], other: null, chat: true, ...(typed ? { note: typed } : {}) },
    ];
    const asked = [{ id: "q", question: review.body || review.title, options: [] }];
    void resolve("answer", formatResponse(asked, selections, decisionLead(review.kind)), selections);
  }

  const laterButton = snoozable ? (
    <RemindLaterButton disabled={busy} onClick={() => setSnoozing(true)} wait={wait} plan={snoozesPlan(review)} run={isWorkflowRunCard(review)} />
  ) : null;

  const dismissButton = (
    <Tooltip label="Dismiss this review without sending an answer">
      <button
        className="btn btn-ghost"
        disabled={busy}
        onClick={() => void resolve("dismiss", null)}
      >
        Dismiss
      </button>
    </Tooltip>
  );

  // An intent card has its own form: a box the operator edits, and Accept or Keep current intent.
  if (review.intentProposal) {
    return (
      <IntentProposalCard
        review={review}
        details={review.intentProposal}
        titleRef={titleRef}
        checkoutPaths={checkoutPaths}
        onOpenPath={onOpenPath}
      />
    );
  }

  return (
    <section ref={card} data-voice-form={client ? "inbox" : undefined} className={`review review-${review.kind}`} data-dialog-action-scope data-voice-kind={voicePlan ? "plan" : undefined} data-voice-id={voicePlan ? review.id : undefined} data-voice-session={review.sessionId} data-voice-question={drawnQuestion ? review.id : undefined} tabIndex={drawnQuestion ? -1 : undefined}>
      {voiceFill && <div className="inbox-form-feedback">
        <div className="dispatch-voice" role="status" aria-label="Voice form fill">
          <strong>{voiceFill.status === "processing" ? "Filling answer…" : "Voice fill active"}</strong>
          {voiceFill.finalOnly && <span>Final phrases only.</span>}
          {voiceFill.model && <small>{voiceFill.model}</small>}
          {!voiceFill.submission && !voiceFill.unsure.length && <span>Say “send it” to submit.</span>}
          {voiceFill.unsure.length > 0 && <span className="dispatch-voice-warning">Check the highlighted answer before sending.</span>}
          {announced && approveFuture && <span>Future bundles checked. Approve this bundle and submit separately to grant it.</span>}
        </div>
        {voiceFill.submission && <VoiceFormSubmission target="Inbox" stopRef={stop} stop={() => client?.stop()}
          value={{ ...voiceFill.submission, action: voiceFill.submission.action && voiceFill.submission.action + " · " + review.title }} />}
      </div>}
      <div className="review-head">
        <span className={`kind-tag kind-${review.kind}`}>
          {review.kind === "plan-decisions" ? "decisions" : review.kind}
        </span>
        {review.snooze?.remindedAt != null && <span className="kind-tag kind-reminder">reminder</span>}
        {namesAsker && session && <AgentName view={asker} className="review-agent" />}
        <h3 ref={titleRef} tabIndex={titleRef ? -1 : undefined}>
          <ReviewTitleText review={review} />
        </h3>
        <RevisionTag review={review} />
        {foremanAvailable && (
          <ForemanRecommendationButton
            open={foremanOpen}
            onToggle={() => setForemanOpen((open) => !open)}
            buttonRef={foremanTriggerRef}
          />
        )}
      </div>

      {/*
        An `input` shows its body only when it SAYS something the header does not.

        `request_input` sends a clipped question as the title and the whole question, then any
        `context`, as the body. When the question fit in a heading its paragraph equals the
        title, and printing it again put the same sentence on screen twice - so `inputBody`
        drops that leading paragraph and only the context is printed beneath the heading.

        But suppressing the body outright would flatten a long or multi-line free-text
        question into a bold heading with its newlines collapsed. Past the clip the body says
        something the header does not, and it is rendered in full as the readable paragraph it
        should be (Markdown). The whole block is
        skipped when there is nothing to put in it, because `.review-content` is a bordered,
        margined box and an empty one is an artifact.
      */}
      <QuestionStatus review={review} session={agent} />
      <ReminderBanner review={review} />

      {(goalAmendment || showsBody(review)) && (
        <div className="review-content">
          {review.kind === "diff" && <DiffView diff={review.body} />}
          {(review.kind === "plan" || review.kind === "plan-decisions") && (
            <PlanView markdown={review.body} paths={checkoutPaths} onOpenPath={onOpenPath} />
          )}
          {goalAmendment && (
            <div className="goal-amendment">
              <dl>
                <AmendmentField label="Sender" value={`${goalAmendment.senderName} (${goalAmendment.senderId})`} />
                <AmendmentField label="Delivered instruction" value={goalAmendment.instruction} />
                <AmendmentField label={`Current Goal (revision ${goalAmendment.promptRevision})`} value={goalAmendment.currentGoal} />
                <AmendmentField label="Proposed Goal" value={goalAmendment.proposedGoal} />
              </dl>
              <details>
                <Tooltip label="Show the target session, task, and delivery identifiers"><summary>Delivery details</summary></Tooltip>
                <dl>
                  <AmendmentField label="Target session" value={goalAmendment.targetSessionId} />
                  <AmendmentField label="Task" value={goalAmendment.taskId} />
                  {goalAmendment.deliveryId && <AmendmentField label="Delivery" value={goalAmendment.deliveryId} />}
                </dl>
              </details>
            </div>
          )}
          {review.kind === "input" && !goalAmendment && (
            <QuestionBody
              className={isDaemonWorkflowCard(review) ? "question authoring-card-body" : "question"}
              text={inputBody(review)}
              paths={checkoutPaths}
              onOpenPath={onOpenPath}
            />
          )}
        </div>
      )}

      {/*
        A question with discrete options is submitted or dismissed by the form, whichever
        kind asked it - `plan-decisions` (several choices about a plan) or an `input` that
        `request_input` raised with options, which is what a dispatched session now sends
        instead of drawing Claude's built-in `AskUserQuestion` menu on its terminal. A
        `plan-decisions` with no decisions cannot be created (the schema forbids it); an
        `input` with none is the open-ended ask, and still gets the textarea.
      */}
      {snoozing && snoozable ? (
        <SnoozeSheet review={review} wait={wait} onBack={() => setSnoozing(false)} />
      ) : formDecisions ? (
        <>

        <DecisionForm
          decisions={formDecisions}
          busy={busy}
          lead={decisionLead(review.kind)}
          hideQuestions={review.kind === "input"}
          allowNote={!directAnswers && review.kind === "plan-decisions"}
          unifiedFreeform={directAnswers}
          // Shared with the voice submission authorization path via `preferDecisionNoteWithChoice`.
          preferNoteWithChoice={preferNoteWithChoice}
          // A workflow library approval is applied or declined; there is no conversation to move
          // it to once its session has ended, so it offers no chat. Nor does a V2 run's card.
          allowChat={!goalAmendment && !isDaemonWorkflowCard(review)}
          // Review ids are unique, and every pending review of a session - or, in the
          // attention inbox, of the WHOLE FLEET - is drawn into one document. Without
          // `namePrefix` two option-carrying `input` reviews share a radio group and answering
          // one silently clears the other; across sessions that is two different agents.
          namePrefix={review.id}
          foremanRecommended={recommendedKeys}
          planAddress={voicePlan ? speaker ?? "reply" : undefined}
          voiceLetters={voiceQuestion}
          voicePending={!!preview}
          unsure={voiceFill?.unsure}
          onEdit={client && (id => client.edited(id))}
          footer={footer}
          answers={displayedAnswers}
          onAnswersChange={(change) => {
            updateDraft((d) => ({ ...d, decisions: change(d.decisions) }));
            cancelForManualEdit();
          }}
          besideSubmit={
            // A filed managed plan's final bundle can fill both: Remind me later beside
            // Dismiss, and the standing approval against Submit. Null when neither, so the
            // footer lays out as it does without the slot.
            laterButton || finalBundle ? (
              <>
                {laterButton}
                {finalBundle && (
                  <label className="decisions-standing-approval">
                    <Tooltip label="When you approve this bundle, also approve every later bundle for this task without asking; each is logged in this session">
                      <input
                        type="checkbox"
                        ref={standing}
                        checked={approveFuture}
                        disabled={busy}
                        onChange={(e) => { setAnnounced(false); setApproveFuture(e.target.checked); }}
                      />
                    </Tooltip>
                    <span>{STANDING_LABEL}</span>
                  </label>
                )}
              </>
            ) : null
          }
          holdSubmit={checkingDaemon}
          // A run waits for its card: it is answered or snoozed, never dismissed.
          onDismiss={isWorkflowRunCard(review) ? undefined : () => void resolve("dismiss", null)}
          onSubmit={(response, selections, submitId, claim) => resolve("answer", response, selections, submitId, false, claim)}
        />
        </>
      ) : review.kind === "plan-decisions" ? null : review.kind === "input" ? (
        directAnswers ? (
          <div className="review-input-composer">
            <div className="decision-freeform">
              <div className="decision-freeform-head">
                <label className="decision-freeform-label" htmlFor={`answer-${review.id}`}>
                  Your answer
                </label>
              </div>
              <textarea
                id={`answer-${review.id}`}
                className={preview ? "answer-box av-picked" : "answer-box"}
                data-voice-unsure={voiceFill?.unsure.includes("answer") || undefined}
                placeholder="Your answer…"
                value={preview?.text ?? answer}
                onChange={(e) => { client?.edited("answer"); setAnswer(e.target.value); cancelForManualEdit(); }}
                rows={4}
                disabled={busy}
              />
            </div>
            {footer ?? (
              <div className="decisions-actions review-input-actions">
                {dismissButton}
                <Tooltip label="Skip answering for now: the agent explains this question in the conversation and waits for you">
                  <button className="btn btn-chat" disabled={busy} onClick={chatAboutQuestion}>
                    <ChatGlyph />
                    {CHAT_ABOUT_IT}
                  </button>
                </Tooltip>
                {laterButton}
                <Tooltip
                  label={answer.trim() ? "Send this answer back to the agent" : "Write an answer first"}
                >
                  <button
                    className="btn btn-primary"
                    data-dialog-default
                    disabled={busy || checkingDaemon || !answer.trim()}
                    onClick={() => void resolve("answer", answer.trim())}
                  >
                    Send answer
                  </button>
                </Tooltip>
              </div>
            )}
          </div>
        ) : (
          <div className="review-actions">
            <textarea
              className={preview ? "answer-box av-picked" : "answer-box"}
              data-voice-unsure={voiceFill?.unsure.includes("answer") || undefined}
              placeholder="Your answer…"
              value={preview?.text ?? answer}
              onChange={(e) => { client?.edited("answer"); setAnswer(e.target.value); cancelForManualEdit(); }}
              rows={2}
              disabled={busy}
            />
            {footer ?? (
              <>
                {dismissButton}
                <Tooltip label="Skip answering for now: the agent explains this question in the conversation and waits for you">
                  <button className="btn btn-chat" disabled={busy} onClick={chatAboutQuestion}>
                    <ChatGlyph />
                    {CHAT_ABOUT_IT}
                  </button>
                </Tooltip>
                {laterButton}
                <Tooltip
                  label={answer.trim() ? "Send this answer back to the agent" : "Write an answer first"}
                >
                  <button
                    className="btn btn-primary"
                    data-dialog-default
                    disabled={busy || checkingDaemon || !answer.trim()}
                    onClick={() => void resolve("answer", answer.trim())}
                  >
                    Send answer
                  </button>
                </Tooltip>
              </>
            )}
          </div>
        )
      ) : (
        <div className="review-actions">
          <input
            className="note-input"
            placeholder="Optional note to the agent…"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <span className="actions-spacer" />
          {dismissButton}
          <Tooltip label="Send this back for another pass, with your note">
            <button
              className="btn btn-reject"
              disabled={busy}
              onClick={() => void resolve("reject", note.trim() || null)}
            >
              Request changes
            </button>
          </Tooltip>
          <Tooltip label="Approve this and let the agent carry on">
            <button
              className="btn btn-approve"
              data-dialog-default
              disabled={busy}
              onClick={() => void resolve("approve", note.trim() || null)}
            >
              Approve
            </button>
          </Tooltip>
        </div>
      )}
      {/* Practice always teaches its own phrase, even when unnamed card fill is enabled. */}
      {(exchange || cancelFailed) && <div className="av-foot">
        <div className="av-foot-row">
          <span className="av-grow" role="status">{exchange ? {
            asking: "Voice is reading this question.",
            listening: "Voice is listening for your answer.",
            queued: "Wait for Voice to read back your answer.",
            confirming: "Say yes to send your spoken answer, or say no to cancel.",
          }[exchange.phase] : "Voice may still ask this question."}</span>
          <Tooltip label="Stop Voice from answering this question and keep your draft in the inbox">
            <button type="button" className="btn" onClick={() => void cancelConversationQuestion?.()}>
              {exchange ? "Cancel voice answer" : "Retry cancellation"}
            </button>
          </Tooltip>
        </div>
        {cancelFailed &&
          <span role="alert">Could not cancel. Try again or end the conversation.</span>}
      </div>}
      {voiceQuestion && !call?.target && !pendingAnswer && !client && <QuestionVoiceHint name={speaker} decision={directAnswers ? formDecisions?.[0] : decisions?.[0]}
        mode={speaker?.practice ? "practice" : cardFill ? "unnamed" : "named"} directAnswers={directAnswers} />}
      {voiceError && voiceError.id === revision && <p className="review-err">{voiceError.message}</p>}
      {sessionOnlyByDaemon && <p className="review-note" role="note">
        {WORKFLOW_DECISION_SESSION_ONLY_NOTE}{voiceQuestion && WORKFLOW_DECISION_VOICE_NOTE}
      </p>}
      {err && (!sessionOnlyConfirmation || sendSessionOnly) && <p className="review-err" role="alert">{err}</p>}
      {sendSessionOnly && <Tooltip label="Send this answer to the session without recording a workflow decision">
        <button type="button" className="btn" disabled={busy} onClick={sendSessionOnly}>Send answer to session only</button>
      </Tooltip>}
      {foremanOpen && foremanAvailable && foremanNote && (
        <ForemanRecommendationSidecar
          note={foremanNote}
          picks={foremanPicks}
          onClose={() => setForemanOpen(false)}
          returnFocusRef={foremanTriggerRef}
        />
      )}
    </section>
  );
}

/**
 * Under a message-mode question's title: whether its agent is still working past
 * it, with the agent's own meanwhile line, or has stopped on it, and how long ago it was asked.
 * Nothing for a question its agent waits on inside the call, which reads exactly as it always has.
 */
function QuestionStatus({
  review,
  session,
}: {
  review: ReviewItem;
  session: QuestionAgent | null;
}): React.JSX.Element | null {
  const now = useNow(review.waitMode === "message", 10_000);
  const line = questionStatusLine(review, session, now);
  if (!line) return null;
  return (
    <p className={`review-wait review-wait-${line.status}`}>
      <span className="review-wait-state">{line.label}</span>
      {line.meanwhile && (
        <span className="review-wait-meanwhile">
          <span className="review-wait-tag">Meanwhile</span> <InlineLinks text={line.meanwhile} />
        </span>
      )}
      <span className="review-wait-asked">{line.asked}</span>
    </p>
  );
}

function AmendmentField({ label, value }: { label: string; value: string }) {
  return <div><dt>{label}</dt><dd>{value}</dd></div>;
}

/**
 * What the change is, so the card can be answered without opening Advanced: the model's sentence,
 * or one computed from the two texts when there is none or the draft was edited.
 * Only emphasis is meaningful here. Model text cannot supply links, images or other markup.
 */
function IntentChangeSummary({ details: { summary, summaryState, currentIntent }, text, edited, unchanged }: {
  details: IntentProposalDetails;
  text: string;
  edited: boolean;
  unchanged: boolean;
}): React.JSX.Element {
  const computed = useMemo(() => summary && !edited ? null : describeIntentChange(currentIntent, text),
    [summary, edited, currentIntent, text]);
  if (summaryState === "stale") return <p>This proposal is out of date. Check the session’s current intent.</p>;
  if (unchanged) return <p>No wording has changed. Open Advanced to edit the proposed intent.</p>;
  if (!edited && summaryState === "loading") return <p>Summarizing the change…</p>;
  if (edited || !summary) {
    return (
      <>
        {edited && <p className="intent-summary-note">You edited the proposal. Approval will use your wording.</p>}
        {/* Changes with every keystroke in the editor, so an edited draft is not announced. */}
        <div role="group" aria-label="What changes" aria-live={edited ? "off" : undefined}>
          <div className="intent-summary-label">
            What changes
            {!edited && summary === null && " · AI summary unavailable"}
          </div>
          <p>{computed?.map((part, i) => part.strong ? <strong key={i}>{part.text}</strong> : part.text)}</p>
        </div>
      </>
    );
  }
  return (
    <div role="group" aria-label="AI summary">
      <div className="intent-summary-label">
        <Icon icon={Sparkles} size="md" />
        AI summary
      </div>
      <p>{summary.split(/\*\*([^*]+)\*\*/g).map((part, i) => i % 2 ? <strong key={i}>{part}</strong> : part)}</p>
    </div>
  );
}

/**
 * Approval always uses the draft, never the summary. The draft survives a close or reload,
 * so a restored edit starts with the editor exposed. Full text renders through QuestionBody.
 */
function IntentProposalCard({
  review,
  details,
  titleRef,
  checkoutPaths,
  onOpenPath,
}: {
  review: ReviewItem;
  details: IntentProposalDetails;
  titleRef?: Ref<HTMLHeadingElement>;
  checkoutPaths: ReadonlySet<string> | null;
  onOpenPath?: OpenCheckoutPath;
}): React.JSX.Element {
  const [draft, updateDraft] = useReviewDraft(review.id);
  const text = draft.intentText ?? details.proposed;
  const edited = text !== details.proposed;
  const unchanged = text.trim() === details.currentIntent?.trim();
  const [expanded, setExpanded] = useState(edited);
  const stopAsking = draft.stopAskingIntent === true;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const boxId = useId();
  const liftsHold = dropsOperatorHandoffHold(details.currentIntent, text);
  const trigger = details.source === "session" ? "The session's reason" : details.source === "foreman" ? "Foreman's reason" : "Your message";
  // Foreman's mismatch card (phase 4): its gaps sit above the two intents, and Keep also sends them.
  const foreman = details.source === "foreman";
  const keepLabel = foreman ? INTENT_MISMATCH_KEEP_LABEL : "Keep current intent";

  async function answer(choice: typeof INTENT_PROPOSAL_ACCEPT | typeof INTENT_PROPOSAL_KEEP): Promise<void> {
    const requestId = crypto.randomUUID();
    const clicked = authorizeSessionControl({ sessionId: review.sessionId, requestId, enabled: true, intentClick: true });
    setBusy(true);
    setErr(null);
    const accept = choice === INTENT_PROPOSAL_ACCEPT;
    const r = await api.resolveReview(
      review.id,
      "answer",
      accept ? "Accept" : keepLabel,
      [{ decisionId: INTENT_PROPOSAL_DECISION, selected: [choice], other: null }],
      false,
      undefined,
      undefined,
      undefined,
      {
        ...(accept ? { intentText: text.trim() } : {}),
        ...(stopAsking && details.canStopAsking ? { stopAskingIntent: true } : {}),
        ...(clicked ? { intentClick: requestId } : {}),
      },
    );
    setBusy(false);
    if (!r.ok) {
      // No status means no answer came back (a timeout or a dropped connection), so the answer may
      // have been recorded: the card closes on its own if it was. The draft stays for a retry.
      setErr(r.status === undefined
        ? `No answer came back (${(r.error ?? "no response").replace(/[.\s]+$/, "")}), so it may or may not have been recorded. If this card is still open, answer again.`
        : r.error ?? "failed");
      return;
    }
    clearReviewDraft(review.id);
  }

  const fullIntent = expanded && (
      <div className="intent-card-fields">
        {details.instruction && (
          <div className="intent-card-field" role="group" aria-label={trigger}>
            <span className="intent-card-label">{trigger}</span>
            <QuestionBody className="intent-card-text intent-card-quote" text={details.instruction}
              paths={checkoutPaths} onOpenPath={onOpenPath} />
          </div>
        )}
        {foreman && (
          <div className="intent-card-field" role="group" aria-label="Gaps Foreman found">
            <span className="intent-card-label">Gaps Foreman found</span>
            {details.gaps && details.gaps.length > 0
              ? (
                <ol className="intent-card-gaps">
                  {details.gaps.map((gap, i) => (
                    <li key={i}>
                      <QuestionBody className="intent-card-gap" text={gap} paths={checkoutPaths} onOpenPath={onOpenPath} />
                    </li>
                  ))}
                </ol>
              )
              : <p className="detail-empty">Foreman reported no specific gaps.</p>}
          </div>
        )}
        <div className="intent-card-field" role="group" aria-label="Current intent">
          <span className="intent-card-label">Current intent (version {details.objectiveVersion})</span>
          {details.currentIntent
            ? <QuestionBody className="intent-card-text intent-card-current" text={details.currentIntent}
              paths={checkoutPaths} onOpenPath={onOpenPath} />
            : <div className="intent-card-text intent-card-current"><p className="detail-empty">No intent yet.</p></div>}
        </div>
        <div className="intent-card-field">
          <div className="intent-card-label-row">
            {previewing
              ? <span className="intent-card-label">Proposed intent</span>
              : <label className="intent-card-label" htmlFor={boxId}>Proposed intent</label>}
            <Tooltip label={previewing ? "Edit the text in the box again" : "Show the text in the box as it will read"}>
              <button type="button" className="btn btn-ghost intent-card-mode" onClick={() => setPreviewing((on) => !on)}>
                {previewing ? "Edit" : "Preview"}
              </button>
            </Tooltip>
          </div>
          {previewing ? (
            <div role="group" aria-label="Proposed intent preview">
              {text.trim()
                ? <QuestionBody className="intent-card-text intent-card-preview" text={text}
                  paths={checkoutPaths} onOpenPath={onOpenPath} />
                : <div className="intent-card-text intent-card-preview"><p className="detail-empty">The box is empty.</p></div>}
            </div>
          ) : (
            <textarea
              id={boxId}
              className="intent-editor-text"
              value={text}
              rows={8}
              disabled={busy}
              onChange={(e) => {
                const next = e.target.value;
                updateDraft((d) => ({ ...d, intentText: next }));
              }}
            />
          )}
          {details.alternatives.length > 0 && (
            <div className="intent-card-alternatives">
              <span className="intent-meta">Other wordings:</span>
              {details.alternatives.map((alternative, index) => (
                <Tooltip key={index} label={`Put this wording, from ${alternative.source === "session" ? "the session" : alternative.source}, in the box`}>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={busy}
                    onClick={() => updateDraft((d) => ({ ...d, intentText: alternative.text }))}
                  >
                    Use wording {index + 2}
                  </button>
                </Tooltip>
              ))}
              {draft.intentText !== undefined && draft.intentText !== details.proposed && (
                <Tooltip label="Put the card's first proposed wording back in the box">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={busy}
                    onClick={() => updateDraft((d) => ({ ...d, intentText: details.proposed }))}
                  >
                    Use wording 1
                  </button>
                </Tooltip>
              )}
            </div>
          )}
        </div>
      </div>
  );

  return (
    <section className="review review-input review-intent" data-dialog-action-scope>
      <div className="review-head">
        <span className="kind-tag kind-input">intent</span>
        <h3 ref={titleRef} tabIndex={titleRef ? -1 : undefined}>
          <ReviewTitleText review={review} />
        </h3>
        <IntentHelp surface="card" />
      </div>
      <div className="review-content intent-card">
        <div className="intent-summary" aria-live="polite">
          <IntentChangeSummary details={details} text={text} edited={edited} unchanged={unchanged} />
        </div>
        <details className="intent-advanced" open={expanded} onToggle={(e) => setExpanded(e.currentTarget.open)}>
          <Tooltip label="Compare the full intents and edit the proposed wording">
            <summary>
              <strong>Advanced</strong> · View and edit full intent
              {foreman && " · Foreman’s gaps"}
              {details.alternatives.length > 0 && " · Other wordings"}
            </summary>
          </Tooltip>
          {fullIntent}
        </details>
        {details.appliesNextRound && (
          <p className="intent-meta">
            The session's workflow reads the intent when a round starts, so a change applies from its next round.
          </p>
        )}
        {liftsHold && (
          <p className="intent-warning" role="status">
            This change removes &quot;Automatic handoff: operator only&quot;. Approving it lifts
            the hold, so the session can hand off without you.
          </p>
        )}
      </div>
      <div className="review-actions intent-card-actions">
        {details.canStopAsking && (
          <label className="decisions-standing-approval">
            <Tooltip label="Apply later intent changes for this task without asking; Foreman's mismatch cards still ask. Turn it off in the Intent tab">
              <input
                type="checkbox"
                checked={stopAsking}
                disabled={busy}
                onChange={(e) => {
                  const next = e.target.checked;
                  updateDraft((d) => ({ ...d, stopAskingIntent: next }));
                }}
              />
            </Tooltip>
            <span>Stop asking about intent changes for this task</span>
          </label>
        )}
        <span className="actions-spacer" />
        <Tooltip label={foreman
          ? "Leave the intent as it is and send the session these gaps once; Foreman will not ask again about this intent"
          : "Leave the intent as it is; the message is recorded as steering"}>
          <button type="button" className="btn" disabled={busy} onClick={() => void answer(INTENT_PROPOSAL_KEEP)}>
            {keepLabel}
          </button>
        </Tooltip>
        <Tooltip label={text.trim() ? "Apply the full proposed intent, including your edits" : "Write the intent first"}>
          <button
            type="button"
            className="btn btn-primary"
            data-dialog-default
            disabled={busy || !text.trim()}
            onClick={() => void answer(INTENT_PROPOSAL_ACCEPT)}
          >
            Approve change
          </button>
        </Tooltip>
      </div>
      {err && <p className="review-err" role="alert">{err}</p>}
    </section>
  );
}
