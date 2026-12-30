import { inboxFields, inboxPin, standingControl, type InboxPin } from "@shared/voice-form-inbox.ts";
import type { ReviewItem } from "@shared/types.ts";
import { fixedInboxPatch } from "./plan-forms.ts";
import { spokenIndex } from "./questions.ts";
import { randomUUID } from "node:crypto";
import type { OpenCardsReport } from "@shared/voice-answers.ts";
import type { VoiceFormSpeech } from "@shared/voice-form-fill.ts";
import {
  FORM_CLAIM_MS, FORM_COUNTDOWN_MS, FORM_SUBMIT_CONFIDENCE, formAction, formReady, sameFormVersion,
  voiceForms, type VoiceLookup, type FormClaimBinding, type FormCountdownStarted, type FormExchange, type FormInstruction, type FormRequestChannel,
  type FormState, type FormSubmissionNotice, type VoiceFormAction,
} from "@shared/voice-form-targets.ts";
import { fillerOnlyCapture, spokenWords } from "@shared/voice-routing.ts";
import { VOICE_WAKE_WORD_WINDOW } from "@shared/voice-wake-word.ts";
import type { FormCaptureUpdate, FormDeadlineResult, FormWake } from "./form-capture.ts";
import type { VoiceFormConversation, VoiceFormReceipt } from "./form-conversation.ts";

interface Ports {
  enabled(): boolean;
  directAnswers?(): boolean;
  lookups?: ReadonlyMap<string, VoiceLookup>;
  review?(id: string): ReviewItem | undefined;
  reserveReview?(id: string): boolean;
  current(): OpenCardsReport | undefined;
  confirm(windowId: string): Promise<boolean>;
  protected(text: string, openingForm?: string, wake?: FormWake): boolean;
  editorClaimed(): boolean;
  open(scope: { formId: string; generation: number }): VoiceFormConversation | null;
  request(windowId: string, reference: string, channel?: FormRequestChannel): void;
  nowUs?(): number;
  cover?(deadlineUs: number, signal: AbortSignal): Promise<FormDeadlineResult>;
  listener?(): string | undefined;
}

type Command<T = FormInstruction> = T extends FormInstruction ? Omit<T, "instance" | "formId" | "finalOnly"> : never;
type Capture = {
  index: number; sequence: number; ended: boolean; text: string; segments: number[];
  onsetUs?: number; invalidated?: boolean; pendingSubmission?: boolean;
};
type AttemptIdentity = {
  id: string;
  stopKey: string;
  action: VoiceFormAction;
  editVersion: number;
  version: number;
  revision: number;
};
type CountdownWindow = { reference: string; deadlineUs: number; coverage?: string[] };
type ClaimLifetime = { expiresUs: number; timer: NodeJS.Timeout };
type Attempt = AttemptIdentity & (
  | { phase: "queued"; preceding?: string }
  | { phase: "presenting"; reference: string; presentByUs: number; timer: NodeJS.Timeout; correcting: boolean }
  | { phase: "countdown"; window: CountdownWindow; coverageCheck: AbortController; correcting: boolean }
  | ({ phase: "executing" } & ClaimLifetime)
  | ({ phase: "claimed"; binding: FormClaimBinding | undefined; nativePending: boolean } & ClaimLifetime)
  | { phase: "committing" }
);
type DraftRequest = { local?: boolean; reference: string; instruction: FormInstruction; taken: boolean; receipt?: VoiceFormReceipt;
  intent?: boolean; editVersion?: number; closeAfterRewind?: boolean };
interface Session {
  formId: string;
  windowId: string;
  opening: string;
  inboxGeneration?: string;
  listener?: string;
  conversation: VoiceFormConversation;
  finalOnly: boolean;
  captures: Map<string, Capture>;
  speech: VoiceFormSpeech[];
  accepted: string[];
  localSegments?: Set<number>;
  revision: number;
  draft?: FormState;
  pending?: DraftRequest;
  delivery?: { reference: string; instruction: FormInstruction };
  attempt?: Attempt;
  editVersion: number;
  settled: number;
  suppressed: number;
  inhibitedThroughUs?: number;
  timer: NodeJS.Timeout;
  deadline: NodeJS.Timeout;
  dirty: boolean;
}

function retractSegments(speech: VoiceFormSpeech[], segments: number[]) {
  for (const index of segments) {
    const entry = speech[index]!;
    entry.text = "";
    entry.revision++;
  }
  segments.length = 0;
}

/**
 * Whether the words heard so far could still turn out to open with the wake word: the first decode of
 * “Houston, Steve” can be “Hous”. Claiming the phrase now would make the whole of it form text.
 */
function couldStillWake(frame: FormCaptureUpdate) {
  return frame.wake === "none" && frame.phase !== "final" && frame.speech === "speaking" &&
    spokenWords(frame.text ?? "").length <= VOICE_WAKE_WORD_WINDOW;
}

/** One foreground dashboard, one bounded exchange at a time. Only opaque, single-use
 * references travel over SSE. Retired capture identities outlive the draft so a
 * delayed final cannot be typed into a later editor or sent as a message. */
export class VoiceFormOwner {
  private generation = 0;
  private session?: Session;
  private readonly claims = new Set<string>();

  constructor(private readonly ports: Ports) {}

  private reserve(id: string) {
    this.claims.add(id);
    if (this.claims.size > 256) this.claims.delete(this.claims.values().next().value!);
  }

  claimed(id: string) { return this.claims.has(id); }

  // The listener's editor and activity detectors can have different onset timestamps.
  blocksPreview(key: string) {
    return this.claimed(key) || (!!this.session && this.live(this.session));
  }

  ownsReview(id: string) { return this.session?.draft?.review?.id === id; }

  private review(pin: InboxPin) {
    const review = this.ports.review?.(pin.id);
    return review?.status === "pending" && inboxPin(review).revision === pin.revision ? review : undefined;
  }

  private live(s: Session) {
    const current = this.ports.current();
    return this.session === s && (!voiceForms.navigation(s.formId) || !current?.dictationTarget) &&
      (!s.draft?.review || !!this.review(s.draft.review)) && this.ports.enabled() && current?.windowId === s.windowId &&
      current.formTargets?.includes(s.formId) === true && this.ports.listener?.() === s.listener;
  }

  reconcile() {
    if (this.session && !this.live(this.session)) this.dispose();
  }

  dispose() {
    const s = this.session;
    if (!s) return;
    this.session = undefined;
    this.clearAttempt(s);
    clearTimeout(s.timer);
    clearTimeout(s.deadline);
    s.conversation.dispose();
  }

  receive(frame: FormCaptureUpdate): boolean {
    const { id, phase, sequence } = frame;
    let s = this.session;
    const text = frame.text?.trim() ?? "";
    const match = voiceForms.match(text);
    if (this.claimed(id) && !s?.captures.has(id)) return true;
    if (!this.ports.enabled()) return false;
    if (s && voiceForms.navigation(s.formId) && !this.claimed(id) && match && match.target.id !== s.formId &&
        this.ports.current()?.formTargets?.includes(match.target.id) && !this.ports.protected(text, match.target.id, frame.wake)) {
      this.dispose();
      s = undefined;
    }
    if (!s) {
      const current = this.ports.current();
      if (!match || !current?.formTargets?.includes(match.target.id) || current.dictationTarget ||
          this.ports.editorClaimed() || this.ports.protected(text, match.target.id, frame.wake)) return false;
      const formId = match.target.id;
      const conversation = this.ports.open({ formId, generation: ++this.generation });
      if (!conversation) return false;
      const windowId = current.windowId;
      const expire = () => {
        if (this.session?.conversation === conversation) this.finish(this.session, "manual");
      };
      s = this.session = { formId, windowId, opening: id, inboxGeneration: current.inboxGeneration, conversation, finalOnly: frame.capability === "final-only",
        listener: this.ports.listener?.(),
        captures: new Map(), speech: [], accepted: [], revision: 0, settled: 0, suppressed: -1, editVersion: 0, dirty: false,
        timer: setTimeout(() => this.dispose(), 5_000).unref(), deadline: setTimeout(expire, 590_000).unref() };
      if (match.target.navigation !== "page") void this.activate(s);
    }
    if (!this.live(s)) {
      this.dispose();
      return this.claimed(id);
    }
    const previous = s.captures.get(id);
    if (previous && (sequence <= previous.sequence || previous.ended)) return this.claimed(id);
    const navigation = voiceForms.navigation(s.formId);
    const lookup = navigation === "lookup" ? this.ports.lookups?.get(s.formId) : undefined;
    const chooser = id === s.opening ? null : s.formId === "inbox" && !s.draft
      ? /^choose form (.+)$/i.exec(text) : lookup?.choose.exec(text);
    const local = id !== s.opening && voiceForms.command(s.formId, text, s.draft?.actions ?? []);
    // A later decode can find the wake word in a phrase already taken as form text. The message then leaves the form.
    const woken = id !== s.opening && frame.wake === "heard" && !!text && !local && !chooser &&
      this.ports.protected(text, undefined, frame.wake);
    const external = woken || (!this.claimed(id) && (!text || (!local && !chooser &&
      (couldStillWake(frame) || this.ports.protected(text, undefined, frame.wake)))));
    if (!previous && s.captures.size >= 64) {
      this.finish(s, "manual");
      return !external;
    }
    const capture: Capture = previous ?? { index: s.captures.size, sequence, ended: false, text: "", segments: [],
      onsetUs: frame.onsetUs };
    capture.sequence = sequence;
    capture.ended = phase === "final" && (!frame.held || frame.releaseVerified);
    capture.invalidated = phase === "invalidated";
    // Keep the cancel context even if a correction or refused write clears the attempt before the final.
    if (s.attempt && s.attempt.phase !== "committing") capture.pendingSubmission = true;
    s.captures.set(id, capture);
    const settling = s.attempt?.phase === "committing" ||
      (!!s.pending && (s.pending.closeAfterRewind || ["restore", "manual", "close"].includes(s.pending.instruction.kind)));
    if (external) {
      this.claims.delete(id);
      if (capture.text && !settling) {
        retractSegments(s.speech, capture.segments);
        capture.text = "";
        this.revised(s, id, capture, true);
      }
      if (capture.invalidated && this.blocksAttempt(s, id)) this.disarm(s, "unavailable");
      else if (capture.ended) this.advance(s);
      return false;
    }
    // A terminal request can outlive a new preview. Keep its final out of
    // ordinary routing even after the dashboard takes the terminal request.
    this.reserve(id);
    if (settling) return true;
    if (phase === "invalidated" || (id === s.opening && match?.target.id !== s.formId)) {
      this.finish(s, "restore", previous?.index);
      return true;
    }
    s.finalOnly = frame.capability === "final-only";
    // Opening a lookup is reversible. Wait for a complete phrase and verified
    // key-up before leaving the page or committing to a destination.
    if (navigation === "page") {
      if (capture.ended && id === s.opening) void this.activate(s);
      return true;
    }
    if (navigation && !capture.ended) return true;
    if (frame.speech === "speaking") return true;
    if (chooser) {
      const index = spokenIndex(chooser[1]!, false, false);
      if (capture.ended && index !== undefined) this.notice(s, { kind: "choose", index });
      return true;
    }
    const suffix = id === s.opening || (navigation && match?.target.id === s.formId) ? match!.suffix : text;
    if (navigation) {
      const stop = local || voiceForms.command(s.formId, suffix, []);
      if (stop?.kind === "stop" || lookup?.close.test(suffix)) {
        this.finish(s, stop?.kind === "stop" && !stop.close ? "restore" : "close");
        return true;
      }
      if (voiceForms.sendAlias(suffix)) return true;
    }
    // Command previews never become provider input. A final can revise away
    // earlier draft words, which still have to be rewound before any action.
    const command = local || undefined;
    if (command && (!capture.ended || !capture.text)) {
      if (capture.ended) {
        this.command(s, id, frame, command);
        this.advance(s);
      }
      return true;
    }
    if (!command && suffix === capture.text) {
      this.advance(s);
      return true;
    }
    // The wake word with nothing after it yet is a hesitation, not words taken back.
    if (!suffix && id !== s.opening && frame.wake !== "heard") {
      this.finish(s, "restore", capture.index);
      return true;
    }
    // Extend by a single segment at a real pause. A revised prefix replaces the
    // capture's earlier segments, never another capture's contribution.
    const corrected = !!capture.text && (!!command || !suffix.startsWith(capture.text + " "));
    const words = (corrected ? suffix : suffix.slice(capture.text.length)).trim();
    const openingAction = id === s.opening ? voiceForms.command(s.formId, suffix, s.draft?.actions ?? []) : undefined;
    const openingCommand = openingAction?.kind === "send" || openingAction?.kind === "standing";
    const usable = !command && !openingCommand && /[\p{L}\p{N}]/u.test(words) && !/^\[(music|silence|noise)\]$/iu.test(words) &&
      !fillerOnlyCapture(words, []);
    if (!usable && !corrected) {
      this.advance(s);
      return true;
    }
    if (corrected) retractSegments(s.speech, capture.segments);
    capture.text = usable ? suffix : "";
    if (usable) {
      s.speech.push({ text: words, sequence: s.speech.length, revision: 0 });
      capture.segments.push(s.speech.length - 1);
    }
    if (s.speech.length > 32) {
      this.finish(s, "manual");
      return true;
    }
    this.revised(s, id, capture, corrected);
    if (command && capture.ended) this.command(s, id, frame, command);
    return true;
  }

  /** The words of capture `id` changed: extended, or `corrected`, which undoes what they filled. */
  private revised(s: Session, id: string, capture: Capture, corrected: boolean) {
    s.dirty = s.speech.some(entry => entry.text && entry.text !== s.accepted[entry.sequence]);
    s.revision++;
    const attempt = s.attempt;
    if (attempt?.phase === "queued" && attempt.preceding === id) attempt.revision = s.revision;
    else if (attempt?.phase === "countdown" || attempt?.phase === "presenting") attempt.correcting = true;
    else if (attempt) this.disarm(s, "stopped");
    s.conversation.supersede();
    // A replacement may omit fields touched by the preview. Use the restored
    // snapshot for the next turn, even if the keyword is all that remains.
    if (s.draft && corrected) this.send(s, { kind: "rewind", capture: capture.index });
    else if (s.draft && s.pending?.instruction.kind !== "rewind") this.send(s, { kind: "read" });
  }

  private async activate(s: Session) {
    const verified = await this.ports.confirm(s.windowId).catch(() => false);
    if (this.session !== s) return;
    const current = this.ports.current();
    if (!verified || !this.live(s) || current?.dictationTarget || !current?.formTargets?.includes(s.formId)) {
      this.dispose();
      return;
    }
    if (s.formId === "inbox" && s.inboxGeneration !== current.inboxGeneration) return this.dispose();
    this.send(s, { kind: "open", ...(s.formId === "inbox" && { inboxGeneration: s.inboxGeneration }) });
  }

  private notice(s: Session, message: FormSubmissionNotice | { kind: "choose"; index: number } | { kind: "standing" }, reference: string = randomUUID()) {
    if (!this.live(s)) return;
    s.delivery = { reference, instruction: { instance: s.conversation.instance, formId: s.formId, finalOnly: s.finalOnly, ...message } };
    this.ports.request(s.windowId, reference, "submission");
  }

  private clearAttempt(s: Session) {
    const previous = s.attempt;
    s.attempt = undefined;
    s.delivery = undefined;
    if (previous && "timer" in previous) clearTimeout(previous.timer);
    if (previous?.phase === "countdown") previous.coverageCheck.abort();
  }

  private disarm(s: Session, status: "stopped" | "unavailable" | "unconfirmed" | "unpresented") {
    this.clearAttempt(s);
    s.suppressed = s.revision;
    this.notice(s, { kind: "submission", status });
  }

  private bind(s: Session, draft: FormState, action: VoiceFormAction, stopKey: string = randomUUID()): AttemptIdentity {
    this.clearAttempt(s);
    return { id: randomUUID(), stopKey, action, revision: s.revision,
      version: draft.snapshot.version, editVersion: draft.editVersion ?? 0 };
  }

  private command(s: Session, id: string, frame: FormCaptureUpdate, command: NonNullable<ReturnType<typeof voiceForms.command>>) {
    // A final recognized after Stop cannot act on a later attempt or close the retained draft.
    if (frame.onsetUs !== undefined && frame.onsetUs <= (s.inhibitedThroughUs ?? -1)) return;
    if (command.kind === "standing") {
      const review = s.draft?.review && this.review(s.draft.review);
      if (review && standingControl(review)) {
        this.clearAttempt(s);
        s.suppressed = s.revision;
        s.inhibitedThroughUs = this.nowUs();
        this.notice(s, { kind: "standing" });
      }
      return;
    }
    if (command.kind === "stop") {
      const capture = s.captures.get(id);
      if (s.attempt || capture?.pendingSubmission || !command.close) this.stopSubmission(s);
      else if (s.pending?.instruction.kind === "rewind" && s.pending.instruction.capture === capture?.index) {
        // Closing immediately would replace the rewind and retain the speculative edit.
        s.pending.closeAfterRewind = true;
      } else this.finish(s, "close");
      return;
    }
    if (s.attempt?.phase === "executing" || s.attempt?.phase === "queued" || s.attempt?.phase === "claimed") return;
    const draft = s.draft;
    if (!draft || !command.action) {
      this.disarm(s, "unavailable");
      return;
    }
    const preceding = [...s.captures].filter(([key, capture]) =>
      key !== id && !capture.ended && !capture.invalidated &&
      (frame.onsetUs === undefined || capture.onsetUs === undefined || capture.onsetUs <= frame.onsetUs));
    if (preceding.length > 1 || (!command.action.enabled && s.settled === s.revision && !preceding.length)) {
      this.disarm(s, "unavailable");
      return;
    }
    // The countdown's Stop button can still be showing while the explicit
    // replacement is in transit. Keep the same key until the attempt settles.
    const attempt = s.attempt = { ...this.bind(s, draft, command.action, s.attempt?.stopKey),
      phase: "queued", preceding: preceding[0]?.[0] };
    s.suppressed = s.revision;
    this.advance(s);
    if (s.attempt === attempt && attempt.phase === "queued") {
      this.notice(s, { kind: "submission", status: "queued", stopKey: attempt.stopKey, action: attempt.action.label });
    }
  }

  private countdown(s: Session, draft: FormState, action: VoiceFormAction, stopKey?: string) {
    if (s.finalOnly || !this.ports.cover) return this.disarm(s, "unconfirmed");
    const reference = randomUUID();
    const presentByUs = this.nowUs() + FORM_COUNTDOWN_MS * 1000;
    const timer = setTimeout(() => {
      if (s.attempt === attempt) this.disarm(s, "unpresented");
    }, FORM_COUNTDOWN_MS).unref();
    const attempt = s.attempt = { ...this.bind(s, draft, action, stopKey), phase: "presenting", reference,
      presentByUs, timer, correcting: false };
    this.notice(s, { kind: "submission", status: "countdown", stopKey: attempt.stopKey, action: action.label }, reference);
  }

  private presented(s: Session, a: Extract<Attempt, { phase: "presenting" }>): FormCountdownStarted | undefined {
    const cover = this.ports.cover;
    if (s.finalOnly || !cover) {
      this.disarm(s, "unconfirmed");
      return;
    }
    const deadlineUs = this.nowUs() + FORM_COUNTDOWN_MS * 1000;
    const endsAt = Date.now() + FORM_COUNTDOWN_MS;
    const coverageCheck = new AbortController();
    const window: CountdownWindow = { reference: a.reference, deadlineUs };
    this.clearAttempt(s);
    const { id, stopKey, action, editVersion, version, revision, correcting } = a;
    const attempt = s.attempt = { id, stopKey, action, editVersion, version, revision, correcting,
      phase: "countdown", window, coverageCheck };
    void cover(deadlineUs, coverageCheck.signal).catch(() => ({ kind: "unavailable" } as const)).then(result => {
      if (!this.live(s) || s.attempt !== attempt) return;
      if (result.kind !== "confirmed" || this.nowUs() < deadlineUs) return this.disarm(s, "unconfirmed");
      window.coverage = result.captureIds;
      this.advance(s);
    });
    return { kind: "countdown-started", endsAt };
  }

  private stopSubmission(s: Session) {
    s.inhibitedThroughUs = this.nowUs();
    this.disarm(s, "stopped");
  }

  private nowUs() {
    return this.ports.nowUs?.() ?? Math.floor(performance.now() * 1000);
  }

  private blocksAttempt(s: Session, id: string) {
    const attempt = s.attempt;
    if (!attempt || attempt.phase === "committing") return false;
    // The deadline limits countdown coverage. During preparation, new speech
    // can still be a Stop or a correction until the native write begins.
    if (attempt.phase !== "countdown") return true;
    const onsetUs = s.captures.get(id)?.onsetUs;
    return attempt.window.coverage?.includes(id) || onsetUs === undefined || onsetUs < attempt.window.deadlineUs;
  }

  private advance(s: Session) {
    const a = s.attempt;
    if (!a || (a.phase !== "queued" && a.phase !== "countdown") || !s.draft || !this.live(s)) return;
    if (s.editVersion !== a.editVersion || (s.revision !== a.revision && a.phase === "queued")) return this.disarm(s, "stopped");
    if (s.settled !== s.revision || (a.phase === "countdown" && a.correcting) || s.pending) return;
    if (!formReady(s.draft) || !formAction(s.draft, a.action)) return this.disarm(s, "unavailable");
    const window = a.phase === "countdown" ? a.window : undefined;
    if (window && !window.coverage) return;
    if (window?.coverage?.some(id => !s.captures.has(id) || s.captures.get(id)?.invalidated)) return this.disarm(s, "unavailable");
    if ([...s.captures].some(([id, capture]) => !capture.ended && !capture.invalidated && this.blocksAttempt(s, id))) return;
    const expiresUs = this.nowUs() + FORM_CLAIM_MS * 1000;
    const timer = setTimeout(() => {
      if (s.attempt?.id === a.id && s.attempt.phase !== "committing") this.disarm(s, "unavailable");
    }, FORM_CLAIM_MS).unref();
    this.clearAttempt(s);
    const { id, stopKey, action, editVersion, revision } = a;
    const version = s.draft.snapshot.version;
    s.attempt = { id, stopKey, action, editVersion, revision, version, phase: "executing", expiresUs, timer };
    this.notice(s, { kind: "execute", attempt: id, stopKey, action, version, editVersion, countdownReference: window?.reference });
  }

  private finish(s: Session, kind: "manual" | "restore" | "close", capture = 0) {
    if (this.session !== s) return;
    this.clearAttempt(s);
    s.conversation.dispose();
    s.revision++;
    if (s.draft || s.pending?.taken) this.send(s, kind === "restore" ? { kind, capture } : { kind });
    else this.dispose();
  }

  private send(s: Session, command: Command, result?: Pick<DraftRequest, "local" | "receipt" | "intent" | "editVersion">) {
    if (!this.live(s)) return;
    clearTimeout(s.timer);
    const reference = randomUUID();
    s.pending = { reference, taken: false, ...result, instruction: {
      instance: s.conversation.instance, formId: s.formId, finalOnly: s.finalOnly, ...command,
    } };
    s.timer = setTimeout(() => this.dispose(), s.formId === "inbox" && command.kind === "open" ? 60_000 : 5_000).unref();
    this.ports.request(s.windowId, reference);
  }

  exchange(input: Extract<FormExchange, { kind: "countdown-presented" }>): FormCountdownStarted | undefined;
  exchange(input: Exclude<FormExchange, { kind: "countdown-presented" }>): FormInstruction | true | undefined;
  exchange(input: FormExchange): FormInstruction | FormCountdownStarted | true | undefined;
  exchange(input: FormExchange): FormInstruction | FormCountdownStarted | true | undefined {
    const s = this.session;
    if (!s || !this.live(s) || input.windowId !== s.windowId) return;
    if (input.kind !== "take" && input.instance !== s.conversation.instance) return;
    if (input.kind === "close") {
      this.dispose();
      return true;
    }
    if (input.kind === "edit") {
      if (input.editVersion <= s.editVersion) return true;
      if (!this.accepts(s, input)) return;
      s.editVersion = input.editVersion;
      s.draft = this.draftState(input);
      s.suppressed = s.revision;
      s.inhibitedThroughUs = this.nowUs();
      if (s.attempt && s.attempt.phase !== "committing") this.disarm(s, "stopped");
      return true;
    }
    const attempt = s.attempt;
    if (input.kind === "countdown-presented") {
      if (attempt?.phase !== "presenting" || attempt.reference !== input.reference || s.delivery) return;
      if (this.nowUs() >= attempt.presentByUs) {
        this.disarm(s, "unpresented");
        return;
      }
      return this.presented(s, attempt);
    }
    if (input.kind === "stop") {
      if (attempt?.stopKey !== input.reference || attempt.phase === "committing") return;
      this.stopSubmission(s);
      return true;
    }
    if (input.kind === "settle" || input.kind === "claim") {
      if (!attempt || attempt.id !== input.reference) return;
      if (input.kind === "settle") {
        // An adapter can refuse preparation after it takes execute but before
        // it claims. Releasing that request makes a fresh command available.
        if (s.delivery || attempt.phase === "queued" || attempt.phase === "presenting" || attempt.phase === "countdown") return;
        this.clearAttempt(s);
        return true;
      }
      if (attempt.phase === "claimed" || attempt.phase === "committing") return;
      if (attempt.phase !== "executing" || s.delivery || this.nowUs() >= attempt.expiresUs || s.revision !== attempt.revision ||
          !this.accepts(s, input) || !sameFormVersion(input, attempt.version, attempt.editVersion) ||
          !formReady(input) || !formAction(input, attempt.action) || !voiceForms.acceptsBinding(s.formId, input.binding) ||
          [...s.captures].some(([id, capture]) => !capture.ended && !capture.invalidated && this.blocksAttempt(s, id))) {
        this.disarm(s, "unavailable");
        return;
      }
      if (s.draft?.review && (input.binding?.id !== s.draft.review.id || input.binding.revision !== s.draft.review.revision)) return;
      s.attempt = { ...attempt, phase: "claimed", binding: input.binding, nativePending: false };
      return true;
    }
    if (input.kind === "take" && s.delivery?.reference === input.reference) {
      const { instruction } = s.delivery;
      s.delivery = undefined;
      if (attempt?.phase === "presenting" && this.nowUs() >= attempt.presentByUs) {
        this.disarm(s, "unpresented");
        return;
      }
      return instruction;
    }
    const request = s.pending;
    if (!request || request.reference !== input.reference) return;
    if (input.kind === "take") {
      if (request.taken) return;
      request.taken = true;
      if (["close", "restore", "manual"].includes(request.instruction.kind) || voiceForms.navigation(s.formId) === "page") this.dispose();
      return request.instruction;
    }
    const overtaken = (input.editVersion ?? 0) < s.editVersion;
    if (!request.taken || !this.accepts(s, input, overtaken)) return;
    clearTimeout(s.timer);
    s.pending = undefined;
    if (!overtaken) s.draft = this.draftState(input);
    const draft = s.draft!;
    s.editVersion = Math.max(s.editVersion, input.editVersion ?? 0);
    if (request.closeAfterRewind) {
      this.finish(s, "close");
      return true;
    }
    const accepted = request.local || (request.receipt && s.conversation.accept(request.receipt));
    if (accepted) {
      if (request.local) {
        const local = s.localSegments ??= new Set();
        // Blank revisions retract earlier provider previews. Only the shortcut's
        // actual words belong to the local patch.
        for (const entry of s.speech) if (entry.text && entry.text !== s.accepted[entry.sequence]) local.add(entry.sequence);
      }
      s.accepted = s.speech.map(entry => entry.text);
      s.settled = s.revision;
      this.afterPatch(s, draft, request);
    }
    if (s.dirty) {
      if (request.instruction.kind === "open") this.send(s, { kind: "read" });
      else void this.turn(s, draft, s.revision);
    } else if (request.instruction.kind === "idle" || request.instruction.kind === "rewind") {
      s.settled = s.revision;
      if ((s.attempt?.phase === "presenting" || s.attempt?.phase === "countdown") && s.attempt.correcting) {
        this.disarm(s, "unavailable");
      }
    }
    this.advance(s);
    return true;
  }

  /** One matching native request owns preparation. The claim stays revocable until
   * that request starts the write, and only its definitive refusal can retire it. */
  beginNativeSubmission(formId: string, reference: string,
    acceptsSubmission: (action: VoiceFormAction, binding: FormClaimBinding | undefined) => boolean) {
    const s = this.session;
    const attempt = s?.attempt;
    if (!s || s.formId !== formId || !this.live(s) || attempt?.id !== reference || attempt.phase !== "claimed" ||
        attempt.nativePending || this.nowUs() >= attempt.expiresUs || !acceptsSubmission(attempt.action, attempt.binding)) return;
    attempt.nativePending = true;
    let owned: Attempt = attempt;
    return {
      commit: () => {
        if (s.attempt !== owned || owned.phase !== "claimed" || !this.live(s) ||
            this.nowUs() >= owned.expiresUs || s.revision !== owned.revision || s.editVersion !== owned.editVersion ||
            [...s.captures].some(([id, capture]) => !capture.ended && !capture.invalidated && this.blocksAttempt(s, id))) return false;
        clearTimeout(owned.timer);
        const { id, stopKey, action, editVersion, revision, version } = owned;
        owned = s.attempt = { id, stopKey, action, editVersion, revision, version, phase: "committing" };
        return true;
      },
      refuse: () => {
        if (this.session === s && s.attempt === owned) this.clearAttempt(s);
      },
    };
  }

  private accepts(s: Session, state: FormState, overtaken = false) {
    if (s.formId === "inbox") {
      const pin = state.review;
      if (!pin) return false;
      const review = this.review(pin);
      if (!review) return false;
      // The dashboard can omit decisions moved to chat. It cannot introduce
      // an unrelated control or advertise different options to a provider.
      const offered = new Map(inboxFields(review, "", {}, this.ports.directAnswers?.() ?? false).map(f => [f.id, f]));
      for (const field of state.snapshot.fields) {
        const expected = offered.get(field.id);
        if (!expected || expected.type !== field.type || expected.label !== field.label || expected.required !== field.required) return false;
        if (expected.type !== "text" && field.type !== "text" && JSON.stringify(expected.options) !== JSON.stringify(field.options)) return false;
      }
      if (s.draft) {
        if (s.draft.review?.id !== pin.id || s.draft.review.revision !== pin.revision) return false;
      } else if (!this.ports.reserveReview?.(pin.id)) return false;
    } else if (state.review) return false;
    return state.snapshot.formId === s.formId && voiceForms.accepts(state.snapshot, state.actions) &&
      (overtaken || state.snapshot.version >= (s.draft?.snapshot.version ?? 0));
  }

  private draftState({ snapshot, actions, editVersion, unsure, review }: FormState): FormState {
    return { snapshot, actions, editVersion, unsure, review };
  }

  private afterPatch(s: Session, draft: FormState, request: DraftRequest) {
    const attempt = s.attempt;
    if (attempt?.phase === "queued" || attempt?.phase === "claimed" || attempt?.phase === "committing" ||
        s.suppressed === s.revision) return;
    const corrected = (attempt?.phase === "countdown" || attempt?.phase === "presenting") && attempt.correcting;
    if (!request.intent && !corrected) return;
    const action = corrected ? attempt.action : voiceForms.defaultAction(s.formId, draft.actions);
    if (request.editVersion !== s.editVersion || !action || !formReady(draft) || !formAction(draft, action)) {
      if (corrected) this.disarm(s, "unavailable");
      return;
    }
    if (corrected && !request.intent && draft.snapshot.version === attempt.version) {
      attempt.correcting = false;
      attempt.revision = s.revision;
      return;
    }
    // A correction gets a new deadline and execution claim. A Stop click from
    // the preceding countdown still addresses this same inferred submission.
    this.countdown(s, draft, action, corrected ? attempt.stopKey : undefined);
  }

  private async turn(s: Session, draft: FormState, revision: number) {
    s.dirty = false;
    const speech = s.speech.filter(entry => entry.text !== s.accepted[entry.sequence]).map(entry => entry.text).join(" ");
    if (!speech.trim()) {
      this.send(s, { kind: "idle" });
      return;
    }
    if (voiceForms.navigation(s.formId) === "lookup") {
      const query = s.speech.at(-1)!;
      const lookup = this.ports.lookups?.get(s.formId)?.resolve(query.text, revision);
      if (!lookup) return this.finish(s, "manual");
      if (!("snapshot" in lookup)) {
        this.send(s, { kind: "destinations", result: lookup }, { local: true });
        return;
      }
      const result = await s.conversation.turn(lookup.snapshot, [query]);
      if (!this.live(s) || revision !== s.revision) return;
      if (result.kind !== "patch") return this.finish(s, "manual");
      const destinations = lookup.complete(result.patch, result.source.model);
      if (!destinations) return this.finish(s, "manual");
      this.send(s, { kind: "destinations", result: destinations }, { receipt: result.receipt });
      return;
    }
    const inhibited = [...s.captures.values()].some(capture =>
      capture.onsetUs !== undefined && capture.onsetUs <= (s.inhibitedThroughUs ?? -1) &&
      capture.segments.some(index => s.speech[index]?.text !== s.accepted[index]));
    const review = draft.review && this.review(draft.review);
    const local = review && fixedInboxPatch(review, draft.snapshot, speech);
    if (local) {
      const versions = Object.fromEntries(draft.snapshot.fields.map(f => [f.id, f.version]));
      this.send(s, { kind: "apply", versions, model: "Local shortcut", patch: local, speech,
        speculative: [...s.captures.values()].findLast(c => !c.ended && c.segments.length)?.index ?? null },
        { local: true, editVersion: draft.editVersion ?? 0 });
      return;
    }
    // A local shortcut is already reflected in the snapshot. Do not replay it
    // as new speech on the next provider turn.
    const result = await s.conversation.turn(draft.snapshot, s.speech.filter(entry =>
      entry.text !== s.accepted[entry.sequence] || !s.localSegments?.has(entry.sequence)));
    if (!this.live(s) || revision !== s.revision) return;
    if (result.kind === "patch") {
      const { set, unsure } = result.patch;
      this.send(s, { kind: "apply",
        versions: result.fieldVersions, model: result.source.model, patch: { set, unsure }, speech,
        speculative: [...s.captures.values()].findLast(capture => !capture.ended && capture.segments.length)?.index ?? null }, {
        receipt: result.receipt, editVersion: draft.editVersion ?? 0,
        intent: !inhibited && result.patch.submitIntent.wants && result.patch.submitIntent.confidence >= FORM_SUBMIT_CONFIDENCE,
      });
    } else if (result.kind === "no-speech") this.send(s, { kind: "idle" });
    else this.finish(s, "manual");
  }
}
