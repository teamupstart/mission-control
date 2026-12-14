import { randomUUID } from "node:crypto";
import type { OpenCardsReport } from "@shared/voice-answers.ts";
import type { VoiceFormSpeech } from "@shared/voice-form-fill.ts";
import { standaloneFormSend, voiceForms, type FormExchange, type FormInstruction, type FormState } from "@shared/voice-form-targets.ts";
import { fillerOnlyCapture } from "@shared/voice-routing.ts";
import type { FormCaptureUpdate } from "./form-capture.ts";
import type { VoiceFormConversation, VoiceFormReceipt } from "./form-conversation.ts";

interface Ports {
  enabled(): boolean;
  current(): OpenCardsReport | undefined;
  confirm(windowId: string): Promise<boolean>;
  protected(text: string): boolean;
  editorClaimed(): boolean;
  open(scope: { formId: string; generation: number }): VoiceFormConversation | null;
  request(windowId: string, reference: string): void;
}

type Command<T = FormInstruction> = T extends FormInstruction ? Omit<T, "instance" | "formId" | "finalOnly"> : never;
interface Session {
  formId: string;
  windowId: string;
  opening: string;
  conversation: VoiceFormConversation;
  finalOnly: boolean;
  captures: Map<string, { index: number; sequence: number; ended: boolean; text: string; segments: number[] }>;
  speech: VoiceFormSpeech[];
  accepted: string[];
  revision: number;
  draft?: FormState;
  pending?: { reference: string; instruction: FormInstruction; taken: boolean; receipt?: VoiceFormReceipt };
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

  private live(s: Session) {
    const current = this.ports.current();
    return this.session === s && this.ports.enabled() && current?.windowId === s.windowId &&
      current.formTargets?.includes(s.formId) === true;
  }

  reconcile() {
    if (this.session && !this.live(this.session)) this.dispose();
  }

  dispose() {
    const s = this.session;
    if (!s) return;
    this.session = undefined;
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
    if (!s) {
      const current = this.ports.current();
      if (!match || !current?.formTargets?.includes(match.target.id) || current.dictationTarget ||
          this.ports.editorClaimed() || this.ports.protected(text)) return false;
      const formId = match.target.id;
      const conversation = this.ports.open({ formId, generation: ++this.generation });
      if (!conversation) return false;
      const windowId = current.windowId;
      const expire = () => {
        if (this.session?.conversation === conversation) this.finish(this.session, "manual");
      };
      s = this.session = { formId, windowId, opening: id, conversation, finalOnly: frame.capability === "final-only",
        captures: new Map(), speech: [], accepted: [], revision: 0, dirty: false,
        timer: setTimeout(() => this.dispose(), 5_000).unref(), deadline: setTimeout(expire, 590_000).unref() };
      void this.activate(s);
    }
    if (!this.live(s)) {
      this.dispose();
      return this.claimed(id);
    }
    const previous = s.captures.get(id);
    if (s.pending && ["restore", "manual", "close"].includes(s.pending.instruction.kind)) return true;
    if (previous && (sequence <= previous.sequence || previous.ended)) return true;
    if (!previous && (!text || this.ports.protected(text))) return false;
    this.reserve(id);
    if (phase === "invalidated" || (id === s.opening && match?.target.id !== s.formId)) {
      this.finish(s, "restore", previous?.index);
      return true;
    }
    if (!previous && s.captures.size >= 64) {
      this.finish(s, "manual");
      return true;
    }
    const capture = previous ?? { index: s.captures.size, sequence, ended: false, text: "", segments: [] as number[] };
    capture.sequence = sequence;
    capture.ended = phase === "final";
    s.captures.set(id, capture);
    s.finalOnly = frame.capability === "final-only";
    if (frame.speech === "speaking") return true;
    const suffix = id === s.opening ? match!.suffix : text;
    if (!suffix && id === s.opening) {
      // The keyword still owns the form. A bare opening has nothing to undo.
      // If recognition withdrew an earlier suffix, keep the same conversation
      // and wait for the restored draft before processing follow-up speech.
      if (!capture.text) return true;
      capture.text = "";
      retractSegments(s.speech, capture.segments);
      s.revision++;
      s.conversation.supersede();
      s.dirty = s.speech.some(entry => entry.text && entry.text !== s.accepted[entry.sequence]);
      if (s.draft) this.send(s, { kind: "rewind", capture: capture.index });
      return true;
    }
    if (suffix === capture.text) return true;
    if (!suffix) {
      this.finish(s, "restore", capture.index);
      return true;
    }
    // Extend by a single segment at a real pause. A revised prefix replaces the
    // capture's earlier segments, never another capture's contribution.
    const append = !capture.text || suffix.startsWith(capture.text + " ");
    const words = (append ? suffix.slice(capture.text.length) : suffix).trim();
    if (!/[\p{L}\p{N}]/u.test(words) || /^\[(music|silence|noise)\]$/iu.test(words) ||
        fillerOnlyCapture(words, []) || standaloneFormSend(words, s.draft?.actions ?? [])) return true;
    if (!append) retractSegments(s.speech, capture.segments);
    capture.text = suffix;
    s.speech.push({ text: words, sequence: s.speech.length, revision: 0 });
    capture.segments.push(s.speech.length - 1);
    if (s.speech.length > 32) {
      this.finish(s, "manual");
      return true;
    }
    s.dirty = true;
    s.revision++;
    s.conversation.supersede();
    if (s.draft && s.pending?.instruction.kind !== "rewind") this.send(s, { kind: "read" });
    return true;
  }

  private async activate(s: Session) {
    const verified = await this.ports.confirm(s.windowId).catch(() => false);
    if (this.session !== s) return;
    const current = this.ports.current();
    if (!verified || !this.live(s) || current?.dictationTarget || !current?.formTargets?.includes(s.formId)) {
      this.dispose();
      return;
    }
    this.send(s, { kind: "open" });
  }

  private finish(s: Session, kind: "manual" | "restore", capture = 0) {
    if (this.session !== s) return;
    s.conversation.dispose();
    s.revision++;
    if (s.draft || s.pending?.taken) this.send(s, kind === "restore" ? { kind, capture } : { kind });
    else this.dispose();
  }

  private send(s: Session, command: Command, receipt?: VoiceFormReceipt) {
    if (!this.live(s)) return;
    clearTimeout(s.timer);
    const reference = randomUUID();
    s.pending = { reference, taken: false, receipt, instruction: {
      instance: s.conversation.instance, formId: s.formId, finalOnly: s.finalOnly, ...command,
    } };
    s.timer = setTimeout(() => this.dispose(), 5_000).unref();
    this.ports.request(s.windowId, reference);
  }

  exchange(input: FormExchange): FormInstruction | true | undefined {
    const s = this.session;
    if (!s || !this.live(s) || input.windowId !== s.windowId) return;
    if (input.kind === "close") {
      if (input.instance !== s.conversation.instance) return;
      this.dispose();
      return true;
    }
    const request = s.pending;
    if (!request || request.reference !== input.reference) return;
    if (input.kind === "take") {
      if (request.taken) return;
      request.taken = true;
      if (["close", "restore", "manual"].includes(request.instruction.kind)) this.dispose();
      return request.instruction;
    }
    if (!request.taken || input.instance !== s.conversation.instance || input.snapshot.formId !== s.formId ||
        !voiceForms.accepts(input.snapshot, input.actions) || input.snapshot.version < (s.draft?.snapshot.version ?? 0)) return;
    clearTimeout(s.timer);
    s.pending = undefined;
    s.draft = { snapshot: input.snapshot, actions: input.actions };
    if (request.receipt && s.conversation.accept(request.receipt)) s.accepted = s.speech.map(entry => entry.text);
    if (s.dirty) {
      if (request.instruction.kind === "open") this.send(s, { kind: "read" });
      else void this.turn(s, s.draft, s.revision);
    }
    return true;
  }

  private async turn(s: Session, draft: FormState, revision: number) {
    s.dirty = false;
    // Opening and the first pause may race. Only the mounted adapter knows
    // which action labels are actually available.
    for (const entry of s.speech) {
      if (s.accepted[entry.sequence] === undefined && standaloneFormSend(entry.text, draft.actions)) entry.text = "";
    }
    const speech = s.speech.filter(entry => entry.text !== s.accepted[entry.sequence]).map(entry => entry.text).join(" ");
    if (!speech.trim()) {
      this.send(s, { kind: "idle" });
      return;
    }
    const result = await s.conversation.turn(draft.snapshot, s.speech);
    if (!this.live(s) || revision !== s.revision) return;
    if (result.kind === "patch") {
      const { set, unsure } = result.patch;
      this.send(s, { kind: "apply",
        versions: result.fieldVersions, model: result.source.model, patch: { set, unsure }, speech,
        speculative: [...s.captures.values()].findLast(capture => !capture.ended)?.index ?? null }, result.receipt);
    } else if (result.kind === "no-speech") this.send(s, { kind: "idle" });
    else this.finish(s, "manual");
  }
}
