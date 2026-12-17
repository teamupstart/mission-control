import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  VoiceFormSnapshotSchema, VoiceFormSpeechSchema, type VoiceFormPatch, type VoiceFormSnapshot, type VoiceFormSpeech,
} from "@shared/voice-form-fill.ts";
import { voiceChoiceProviders, withinChoiceAttempt } from "./choice-providers.ts";
import { VoiceFormProviders, type FormProviderIdentity } from "./form-providers.ts";

const MAX_SPEECH_SEGMENTS = 32;
const MAX_TURN_REQUESTS = 64;
const MAX_CONTEXT_BYTES = 48 * 1024;
const FORM_LIFETIME_MS = 10 * 60_000;
const TURN_TIMEOUT_MS = 22_000;
const MAX_OPEN_FORMS = 8;
const TurnInput = z.strictObject({
  snapshot: VoiceFormSnapshotSchema,
  speech: z.array(VoiceFormSpeechSchema).max(MAX_SPEECH_SEGMENTS),
});

export interface VoiceFormReceipt {
  instance: string;
  generation: number;
  turn: number;
  snapshotVersion: number;
}

export type VoiceFormTurnResult =
  | { kind: "patch"; receipt: VoiceFormReceipt; fieldVersions: Record<string, number>; patch: VoiceFormPatch; source: FormProviderIdentity }
  | { kind: "manual"; reason: "providers-unavailable" | "deadline" | "context-limit" | "expired" }
  | { kind: "superseded" | "disposed" | "invalid" | "no-speech" };

interface PendingTurn {
  receipt: VoiceFormReceipt;
  snapshot: VoiceFormSnapshot;
  deadline: number;
  resolve(result: VoiceFormTurnResult): void;
}

interface FormScope {
  formId: string;
  generation: number;
}

interface SpeechEntry extends VoiceFormSpeech {
  acceptedText?: string;
}

interface ConversationOptions {
  providers: VoiceFormProviders;
  now(): number;
  onClose(): void;
  turnTimeoutMs: number;
  lifetimeMs: number;
}

export class VoiceFormConversation {
  readonly instance = randomUUID();
  readonly #scope: FormScope;
  readonly #opts: ConversationOptions;
  readonly #owner = new AbortController();
  readonly #expires: number;
  readonly #timer: ReturnType<typeof setTimeout>;
  readonly #speech = new Map<number, SpeechEntry>();
  #turn = 0;
  #lastSnapshotVersion = -1;
  #pending: PendingTurn | undefined;
  #active: AbortController | undefined;
  #provisional: { receipt: VoiceFormReceipt; speech: SpeechEntry[] } | undefined;
  #closed: VoiceFormTurnResult | undefined;

  constructor(scope: FormScope, opts: ConversationOptions) {
    this.#scope = { ...scope };
    this.#opts = opts;
    this.#expires = opts.now() + opts.lifetimeMs;
    this.#timer = setTimeout(() => this.#close({ kind: "manual", reason: "expired" }), opts.lifetimeMs);
    this.#timer.unref();
    void withinChoiceAttempt(this.#owner.signal, 2_000, signal => opts.providers.warm(signal)).catch(() => {});
  }

  /**
   * Speech entries are complete replacements at their sequence. Later recognition of the same
   * segment advances revision. A blank revision retracts that segment from the replay.
   */
  turn(snapshot: VoiceFormSnapshot, speech: readonly VoiceFormSpeech[]): Promise<VoiceFormTurnResult> {
    if (this.#opts.now() >= this.#expires) this.#close({ kind: "manual", reason: "expired" });
    if (this.#closed) return Promise.resolve(this.#closed);
    const parsed = TurnInput.safeParse({ snapshot, speech });
    if (!parsed.success || snapshot.formId !== this.#scope.formId || snapshot.version < this.#lastSnapshotVersion ||
        new Set(speech.map(entry => entry.sequence)).size !== speech.length) {
      return Promise.resolve({ kind: "invalid" });
    }

    const snapshotChanged = this.#lastSnapshotVersion !== snapshot.version;
    this.#lastSnapshotVersion = snapshot.version;
    let newWords = false;
    for (const update of parsed.data.speech) {
      const previous = this.#speech.get(update.sequence);
      if (!previous || update.revision > previous.revision) {
        this.#speech.set(update.sequence, { ...update, acceptedText: previous?.acceptedText });
        newWords ||= update.text !== (previous?.text ?? "");
      }
    }
    if (this.#speech.size > MAX_SPEECH_SEGMENTS || this.#turn >= MAX_TURN_REQUESTS) {
      const exhausted = { kind: "manual", reason: "context-limit" } as const;
      this.#close(exhausted);
      return Promise.resolve(exhausted);
    }
    if (!newWords && !snapshotChanged && speech.length > 0) {
      // An unchanged resend can retry unaccepted speech once no live request or patch owns it.
      const owned = this.#pending || this.#provisional || (this.#active && !this.#active.signal.aborted);
      const retriesUnaccepted = !owned && parsed.data.speech.some(update => {
        const entry = this.#speech.get(update.sequence);
        return entry?.revision === update.revision && entry.text === update.text && entry.text !== (entry.acceptedText ?? "");
      });
      if (!retriesUnaccepted) return Promise.resolve({ kind: "no-speech" });
    }

    this.#turn++;
    this.supersede();
    const receipt = {
      instance: this.instance, generation: this.#scope.generation, turn: this.#turn, snapshotVersion: snapshot.version,
    };
    return new Promise(resolve => {
      this.#pending = { receipt, snapshot: parsed.data.snapshot, resolve, deadline: Math.min(this.#expires, this.#opts.now() + this.#opts.turnTimeoutMs) };
      this.#drain();
    });
  }

  /** Confirm that the owner handled this exact patch after checking live draft versions. */
  accept(receipt: VoiceFormReceipt): boolean {
    if (this.#opts.now() >= this.#expires) this.#close({ kind: "manual", reason: "expired" });
    const provisional = this.#provisional;
    if (!provisional || receipt.instance !== this.instance || receipt.generation !== this.#scope.generation ||
        receipt.turn !== provisional.receipt.turn || receipt.snapshotVersion !== provisional.receipt.snapshotVersion) return false;
    for (const entry of provisional.speech) {
      // A higher recognition revision with identical words leaves this patch current.
      const latest = this.#speech.get(entry.sequence);
      if (latest?.text === entry.text) latest.acceptedText = latest.text;
    }
    this.#provisional = undefined;
    return true;
  }

  /** Invalidate the patch and intent. Unacknowledged speech stays available for the next turn. */
  supersede(): void {
    this.#abandon({ kind: "superseded" });
  }

  dispose(): void {
    this.#close({ kind: "disposed" });
  }

  #abandon(result: VoiceFormTurnResult): void {
    this.#provisional = undefined;
    this.#pending?.resolve(result);
    this.#pending = undefined;
    this.#active?.abort();
  }

  #close(result: VoiceFormTurnResult): void {
    if (this.#closed) return;
    this.#closed = result;
    clearTimeout(this.#timer);
    this.#abandon(result);
    this.#owner.abort();
    this.#speech.clear();
    this.#opts.onClose();
  }

  #drain(): void {
    if (this.#active || !this.#pending) return;
    const request = this.#pending;
    this.#pending = undefined;
    const controller = new AbortController();
    this.#active = controller;
    const finish = (result: VoiceFormTurnResult) => {
      this.#active = undefined;
      request.resolve(this.#closed ?? (controller.signal.aborted ? { kind: "superseded" } : result));
      this.#drain();
    };
    void this.#resolve(request, controller.signal).then(finish, () => finish({ kind: "manual", reason: "providers-unavailable" }));
  }

  async #resolve(request: PendingTurn, signal: AbortSignal): Promise<VoiceFormTurnResult> {
    const speech = [...this.#speech.values()].sort((left, right) => left.sequence - right.sequence);
    const unaccepted = speech.filter(entry => entry.text !== (entry.acceptedText ?? ""));
    if (!unaccepted.length) return { kind: "no-speech" };
    // One copy of each segment. A corrected segment replaces its old words, even after an accept.
    // Fresh stateless calls need the current schema as well as the current options on every turn.
    const context = JSON.stringify({
      form: request.snapshot,
      speech: speech.flatMap(entry => {
        const status = entry.text === entry.acceptedText ? "accepted" : entry.acceptedText ? "corrected" : "new";
        return entry.text || status === "corrected" ? [{ sequence: entry.sequence, status, text: entry.text }] : [];
      }),
    });
    if (Buffer.byteLength(context) > MAX_CONTEXT_BYTES) {
      const exhausted = { kind: "manual", reason: "context-limit" } as const;
      this.#close(exhausted);
      return exhausted;
    }
    const reply = await this.#opts.providers.resolve({
      snapshot: request.snapshot, context, newSpeech: unaccepted.map(entry => entry.text),
    }, signal, request.deadline);
    if (signal.aborted) return { kind: "superseded" };
    if (this.#opts.now() >= request.deadline) return { kind: "manual", reason: "deadline" };
    if (!reply) return { kind: "manual", reason: "providers-unavailable" };
    this.#provisional = { receipt: { ...request.receipt }, speech };
    return {
      kind: "patch", receipt: request.receipt, ...reply,
      fieldVersions: Object.fromEntries(request.snapshot.fields.map(field => [field.id, field.version])),
    };
  }
}

export function createVoiceFormService(options: {
  providers?: VoiceFormProviders;
  now?: () => number;
  turnTimeoutMs?: number;
  lifetimeMs?: number;
} = {}) {
  const now = options.now ?? Date.now;
  const providers = options.providers ?? new VoiceFormProviders({ now });
  let openCount = 0;
  return {
    open(scope: FormScope): VoiceFormConversation | null {
      if (openCount >= MAX_OPEN_FORMS || !VoiceFormSnapshotSchema.safeParse({
        formId: scope.formId, version: scope.generation, fields: [],
      }).success) return null;
      openCount++;
      return new VoiceFormConversation(scope, {
        providers, now,
        turnTimeoutMs: options.turnTimeoutMs ?? TURN_TIMEOUT_MS,
        lifetimeMs: options.lifetimeMs ?? FORM_LIFETIME_MS,
        onClose: () => { openCount--; },
      });
    },
  };
}

export const voiceFormConversations = createVoiceFormService({ providers: new VoiceFormProviders(voiceChoiceProviders) });
