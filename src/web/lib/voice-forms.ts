import { useLayoutEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import type { ServerEvent } from "@shared/types.ts";
import { validateVoiceFormPatch, type VoiceFormField, type VoiceFormValue } from "@shared/voice-form-fill.ts";
import {
  formAction, formReady, sameFormVersion, voiceForms, type FormClaimBinding, type FormCountdownStarted, type FormExchange, type FormInstruction, type FormState,
  type FormSubmissionNotice, type LookupResult, type VoiceFormAction,
} from "@shared/voice-form-targets.ts";
import { focusedDictationField } from "./voice-dictation.ts";

type Notice = Extract<ServerEvent, { type: "voice_form_request" }>;
type Projection<T = VoiceFormField> = T extends VoiceFormField ? Omit<T, "version"> : never;
type Changes = Record<string, VoiceFormValue>;
export interface VoiceFormSubmissionFeedback {
  status: Extract<FormSubmissionNotice, { kind: "submission" }>["status"] | "presenting" | "executing";
  action?: string;
  until?: number;
  stopUnconfirmed?: boolean;
}
interface Feedback {
  resumed: boolean;
  finalOnly: boolean;
  model?: string;
  status: "listening" | "processing" | "manual";
  unsure: string[];
  submission?: VoiceFormSubmissionFeedback;
}
interface Adapter {
  id: string;
  review?: FormState["review"];
  choose?(index: number): void;
  destinations?(result: LookupResult): void;
  standing?(): void;
  manual?(): void;
  ready: boolean;
  resumed: boolean;
  fields(): Projection[];
  actions(): VoiceFormAction[];
  apply(changes: Changes, speech: string | null, preview?: string, uncertain?: readonly string[]): string[];
  reveal(fields: string[]): void;
  feedback(value: Feedback | null): void;
  countdownVisible?(): boolean;
  identity?: object;
  submit?(action: VoiceFormAction, authorize: (binding?: FormClaimBinding, planToken?: (id: string) => void) => Promise<string | undefined>): Promise<void>;
  close?(): void;
}

export class FormVersions {
  private version = 0;
  private fields = new Map<string, { value: string; version: number }>();

  edited(id: string) {
    // A typed path that isn't indexed still changes the repository field,
    // even though its projected enum value stays null.
    this.fields.delete(id);
  }

  read(id: string, fields: Projection[], actions: VoiceFormAction[]): FormState {
    return { actions, snapshot: { formId: id, fields: fields.map(field => {
      const value = JSON.stringify(field.value);
      const old = this.fields.get(field.id);
      const version = old?.value === value ? old.version : ++this.version;
      this.fields.set(field.id, { value, version });
      return { ...field, version } as VoiceFormField;
    }), version: this.version } };
  }
}

type Edit = Extract<FormInstruction, { kind: "apply" }>;

/** Validate independently against today's options. A removed repository cannot
 * prevent a still-current description from landing. */
export function currentFormChanges({ snapshot }: FormState, instruction: Edit) {
  const { patch, versions } = instruction;
  const changes: Changes = {};
  const unsure: string[] = [];
  for (const field of snapshot.fields) {
    if (field.version !== versions[field.id]) continue;
    if (patch.unsure.includes(field.id)) unsure.push(field.id);
    if (!Object.hasOwn(patch.set, field.id)) continue;
    const valid = validateVoiceFormPatch({ ...snapshot, fields: [field] }, {
      set: { [field.id]: patch.set[field.id] }, unsure: [], submitIntent: { wants: false, confidence: 0 },
    });
    if (valid) Object.assign(changes, valid.set);
    else unsure.push(field.id);
  }
  return { changes, unsure };
}

async function exchange<T = FormInstruction | true>(body: FormExchange): Promise<T | null> {
  const response = await fetch("/api/voice/forms", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000), keepalive: body.kind === "close",
  });
  // An expired take or close needs no action. A rejected snapshot must reach
  // the acknowledgement failure handler, which ignores superseded references.
  if (response.status === 409 && body.kind !== "snapshot") return null;
  if (!response.ok) throw new Error("Voice form unavailable");
  return await response.json() as T;
}

type CountdownPresentation = { reference: string; frame?: number; acknowledged: boolean };

type Binding = {
  id: string;
  instance: string;
  feedback: Feedback;
  undo: Map<string, { capture: number; version: number; before: VoiceFormValue }>;
  pending?: string;
  editVersion: number;
  actions?: string;
  stopKey?: string;
  stopped?: string;
  countdown?: CountdownPresentation;
  awaitingWrite?: boolean;
};

/** Window-local registration. A binding survives the target's autofocus, never
 * an unmount, blur, transport change or second opening. */
export class VoiceFormClient {
  private targets = new Map<string, (instance: string) => void>();
  private onEnd = new Map<string, () => void>();
  private adapter?: Adapter;
  private binding?: Binding;
  private versions = new FormVersions();
  private latest?: string;
  private latestSubmission?: string;
  private applying = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly windowId: string) {}

  offer(id: string, open: (instance: string) => void, end?: () => void) {
    if (end) this.onEnd.set(id, end);
    this.targets.set(id, open);
    window.dispatchEvent(new Event("voice-targets"));
    return () => {
      this.targets.delete(id);
      window.dispatchEvent(new Event("voice-targets"));
      if (this.binding?.id === id) this.close();
      this.onEnd.delete(id);
    };
  }

  // A page route completes on open. A lookup can wait for follow-up speech,
  // but has no editable values, actions, or submission handler.
  offerNavigation(id: string, open: () => Pick<Adapter, "feedback" | "destinations" | "choose" | "close"> | void) {
    return this.offer(id, () => {
      const lookup = open();
      if (lookup) this.attach({ id, ready: true, resumed: false, actions: () => [], fields: () => [],
        apply: () => [], reveal: () => {}, ...lookup });
    });
  }

  private inboxGeneration?: string;
  setInboxGeneration(generation: string | undefined) {
    this.inboxGeneration = generation;
    window.dispatchEvent(new Event("voice-targets"));
  }
  available = () => ({ formTargets: Array.from(this.targets.keys()), inboxGeneration: this.inboxGeneration });

  connect() {
    const receive = (event: Event) => {
      const { windowId, reference, channel } = (event as CustomEvent<Notice>).detail;
      if (windowId !== this.windowId) return;
      if (channel === "submission") {
        this.latestSubmission = reference;
        void this.receiveSubmission(reference).catch(() => {
          if (this.latestSubmission === reference) this.close(true);
        });
        return;
      }
      this.latest = reference;
      void this.receive(reference).catch(() => this.fail(reference));
    };
    const close = () => this.close();
    const visibility = () => { if (document.hidden) close(); };
    window.addEventListener("voice-form-request", receive);
    window.addEventListener("blur", close);
    window.addEventListener("pagehide", close);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("voice-form-request", receive);
      window.removeEventListener("blur", close);
      window.removeEventListener("pagehide", close);
      document.removeEventListener("visibilitychange", visibility);
      close();
    };
  }

  close(manual = false) {
    const b = this.binding;
    this.latest = undefined;
    this.latestSubmission = undefined;
    this.binding = undefined;
    this.versions = new FormVersions();
    clearTimeout(this.timer);
    if (!b) return;
    this.clearCountdown(b);
    if (manual) this.adapter?.manual?.();
    this.onEnd.get(b.id)?.();
    this.adapter?.feedback(manual ? { ...b.feedback, status: "manual", submission: undefined } : null);
    if (voiceForms.navigation(b.id)) this.adapter = undefined;
    void exchange({ kind: "close", windowId: this.windowId, instance: b.instance }).catch(() => {});
  }

  private fail(reference: string) {
    if (this.latest === reference) this.close(true);
  }

  detach(id?: string) {
    if (id && id !== this.adapter?.id) return;
    this.close();
    this.adapter = undefined;
  }

  attach(adapter: Adapter) {
    const previous = this.adapter;
    this.adapter = adapter;
    const b = this.binding;
    if (!b || b.id !== adapter.id) return;
    if (b.pending && adapter.ready && !previous?.ready) adapter.feedback(b.feedback);
    const actions = JSON.stringify(adapter.actions());
    const edited = previous?.identity !== adapter.identity || b.actions !== undefined && b.actions !== actions;
    b.actions = actions;
    if (edited && !this.applying && !b.pending) {
      b.editVersion++;
      if (b.stopKey) this.stop();
      void exchange({ kind: "edit", windowId: this.windowId, instance: b.instance, ...this.read(adapter),
        editVersion: b.editVersion }).catch(() => { if (this.binding === b) this.close(true); });
    }
    const state = this.read(adapter);
    if (b.pending && adapter.ready) {
      const reference = b.pending;
      b.pending = undefined;
      this.ack(b, reference, state);
    }
  }

  private read(adapter: Adapter) {
    return { review: adapter.review, ...this.versions.read(adapter.id, adapter.fields(), adapter.actions()),
      editVersion: this.binding?.editVersion, unsure: this.binding?.feedback.unsure };
  }

  private ack(b: Binding, reference: string, state: FormState) {
    clearTimeout(this.timer);
    void exchange({ kind: "snapshot", reference, windowId: this.windowId, instance: b.instance, ...state })
      .catch(() => this.fail(reference));
  }

  private async receive(reference: string) {
    const message = await exchange({ kind: "take", windowId: this.windowId, reference });
    if (!message || message === true || this.latest !== reference || !document.hasFocus() || document.hidden) return;
    const { instance, kind, formId: id, finalOnly } = message;
    if (kind === "open") {
      const open = this.targets.get(id);
      if (this.binding && voiceForms.navigation(this.binding.id)) {
        this.close();
        // The incoming open still owns its readiness timeout and snapshot failures.
        this.latest = reference;
      }
      if (!open || focusedDictationField() || this.binding || (id === "inbox" && message.inboxGeneration !== this.inboxGeneration)) {
        await exchange({ kind: "close", windowId: this.windowId, instance });
        return;
      }
      this.versions = new FormVersions();
      // An already mounted target may still need to leave a guided picker.
      flushSync(() => open(instance));
      if (voiceForms.navigation(id) === "page") return;
      const adapter = this.adapter;
      if (!adapter || adapter.id !== id) {
        this.onEnd.get(id)?.();
        await exchange({ kind: "close", windowId: this.windowId, instance });
        return;
      }
      const feedback: Feedback = { resumed: adapter.resumed, finalOnly, status: "listening", unsure: [] };
      this.binding = { id, instance, feedback, undo: new Map(), pending: reference, editVersion: 0 };
      this.timer = setTimeout(() => this.fail(reference), id === "inbox" ? 59_000 : 4500);
      adapter.feedback(feedback);
      this.attach(adapter);
      return;
    }
    const b = this.binding;
    const adapter = this.adapter;
    if (!b || b.instance !== instance || !adapter || adapter.id !== id) return;
    if (kind === "close") {
      this.close();
      adapter.close?.();
      return;
    }
    if (kind === "manual") return this.close(true);
    const before = this.read(adapter);
    if (kind === "destinations") {
      clearTimeout(this.timer);
      adapter.destinations?.(message.result);
      if (this.binding === b) this.ack(b, reference, before);
      return;
    }
    if (kind === "restore" || kind === "rewind") {
      const rollback: Changes = {};
      for (const field of before.snapshot.fields) {
        const undo = b.undo.get(field.id);
        if (undo?.capture !== message.capture) continue;
        if (undo.version === field.version) rollback[field.id] = undo.before;
        b.undo.delete(field.id);
      }
      this.apply(() => { adapter.apply(rollback, null, `${instance}:${message.capture}`); });
      if (kind === "restore") return this.close();
      if (this.binding !== b || !this.adapter) return;
      b.feedback = { ...b.feedback, finalOnly, status: "listening", unsure: [] };
      this.adapter.feedback(b.feedback);
      this.ack(b, reference, this.read(this.adapter));
      return;
    }
    if (kind === "idle") {
      b.feedback = { ...b.feedback, status: "listening" };
      adapter.feedback(b.feedback);
      this.ack(b, reference, before);
      return;
    }
    if (kind === "read") {
      b.feedback = { ...b.feedback, finalOnly, status: "processing" };
      adapter.feedback(b.feedback);
      this.ack(b, reference, before);
      this.timer = setTimeout(() => this.fail(reference), 26_000);
      return;
    }
    if (kind !== "apply") return;
    const { changes, unsure } = currentFormChanges(before, message);
    this.apply(() => {
      const preview = message.speculative === null ? undefined : `${instance}:${message.speculative}`;
      unsure.push(...adapter.apply(changes, message.speech, preview, unsure));
      adapter.reveal([...Object.keys(changes), ...unsure]);
    });
    if (this.binding !== b || !this.adapter) return;
    const after = this.read(this.adapter);
    const warnings = new Set(b.feedback.unsure);
    for (const id of Object.keys(changes)) warnings.delete(id);
    for (const field of after.snapshot.fields) {
      const old = before.snapshot.fields.find(candidate => candidate.id === field.id);
      if (!old || field.version === old.version) continue;
      warnings.delete(field.id);
      const saved = b.undo.get(field.id);
      if (message.speculative !== null) b.undo.set(field.id, { capture: message.speculative, version: field.version,
        before: saved?.capture === message.speculative && saved.version === old.version ? saved.before : old.value });
      else b.undo.delete(field.id);
    }
    for (const id of unsure) warnings.add(id);
    b.feedback = { ...b.feedback, finalOnly, status: "listening", model: message.model, unsure: [...warnings] };
    this.adapter.feedback(b.feedback);
    this.ack(b, reference, { ...after, unsure: b.feedback.unsure });
  }

  private apply(fn: () => void) {
    this.applying = true;
    try { flushSync(fn); }
    finally { this.applying = false; }
  }

  private countdownVisible() {
    return document.hasFocus() && !document.hidden && this.adapter?.countdownVisible?.() === true;
  }

  private watchCountdown(b: Binding, reference: string): CountdownPresentation {
    const countdown: CountdownPresentation = { reference, acknowledged: false };
    b.countdown = countdown;
    // Only the daemon knows when its monotonic window and coverage are complete.
    // The acknowledged wall-clock timestamp drives the display alone.
    const check = () => {
      countdown.frame = undefined;
      if (!this.countdownVisible()) this.stop();
      else countdown.frame = requestAnimationFrame(check);
    };
    countdown.frame = requestAnimationFrame(check);
    return countdown;
  }

  private clearCountdown(b: Binding) {
    if (b.countdown?.frame !== undefined) cancelAnimationFrame(b.countdown.frame);
    b.countdown = undefined;
  }

  stop() {
    const b = this.binding;
    if (!b?.stopKey) return;
    this.clearCountdown(b);
    const reference = b.stopKey;
    // While the native request is out, only the daemon knows whether the write
    // has started. Its Stop notice confirms that the request was still revocable.
    if (!b.awaitingWrite) {
      b.stopped = reference;
      b.stopKey = undefined;
      b.feedback = { ...b.feedback, submission: { status: "stopped" } };
      this.adapter?.feedback(b.feedback);
    }
    void exchange<true>({ kind: "stop", windowId: this.windowId, instance: b.instance, reference }).catch(() => {
      if (this.binding === b && b.stopped === reference) this.close(true);
      return null;
    }).then(confirmed => {
      if (confirmed === true || this.binding !== b || b.stopKey !== reference || !b.awaitingWrite) return;
      const submission = b.feedback.submission;
      if (submission?.status !== "executing") return;
      b.feedback = { ...b.feedback, submission: { ...submission, stopUnconfirmed: true } };
      this.adapter?.feedback(b.feedback);
    });
  }

  private async receiveSubmission(reference: string) {
    const message = await exchange({ kind: "take", windowId: this.windowId, reference });
    const b = this.binding;
    const adapter = this.adapter;
    if (!message || message === true || this.latestSubmission !== reference || !b || !adapter ||
        b.instance !== message.instance || adapter.id !== b.id || !document.hasFocus() || document.hidden) return;
    if (message.kind === "choose") return adapter.choose?.(message.index);
    if (message.kind === "standing") {
      this.clearCountdown(b);
      b.stopKey = undefined;
      b.feedback = { ...b.feedback, submission: undefined };
      adapter.feedback(b.feedback);
      adapter.standing?.();
      return;
    }
    if (message.kind === "submission") {
      if (message.stopKey && message.stopKey === b.stopped) return;
      this.clearCountdown(b);
      b.stopKey = message.stopKey;
      b.feedback = { ...b.feedback, submission: { status: message.status === "countdown" ? "presenting" : message.status,
        action: message.action } };
      if (message.status === "countdown") {
        this.apply(() => adapter.feedback(b.feedback));
        // Commit the Stop control and allow a paint before starting the daemon's window.
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const current = () => this.binding === b && this.latestSubmission === reference && b.stopKey === message.stopKey;
        if (!current() || !this.countdownVisible()) return;
        const countdown = this.watchCountdown(b, reference);
        try {
          const started = await exchange<FormCountdownStarted>({ kind: "countdown-presented", windowId: this.windowId,
            instance: b.instance, reference });
          if (!current()) return;
          if (started?.kind !== "countdown-started" || !Number.isFinite(started.endsAt)) {
            this.close(true);
            return;
          }
          if (!this.countdownVisible()) {
            this.stop();
            return;
          }
          const until = performance.now() + Math.max(0, started.endsAt - Date.now());
          countdown.acknowledged = true;
          b.feedback = { ...b.feedback, submission: { status: "countdown", action: message.action, until } };
          this.adapter?.feedback(b.feedback);
        } finally {
          if (b.countdown === countdown && !countdown.acknowledged) this.clearCountdown(b);
        }
      } else adapter.feedback(b.feedback);
      return;
    }
    if (message.kind !== "execute" || b.stopped === message.stopKey || !adapter.submit) return;
    const { attempt, stopKey, action, version, editVersion, countdownReference } = message;
    b.stopKey = stopKey;
    // Coverage can arrive before the presentation response. Only the matching
    // countdown can authorize an inferred execution in this dashboard.
    if (countdownReference && (b.countdown?.reference !== countdownReference || !b.countdown.acknowledged ||
        !this.countdownVisible())) {
      this.stop();
      return;
    }
    this.clearCountdown(b);
    b.feedback = { ...b.feedback, submission: { status: "executing", action: action.label } };
    adapter.feedback(b.feedback);
    const live = () => {
      if (this.binding !== b || b.stopKey !== stopKey || this.latestSubmission !== reference ||
          !this.adapter?.ready || !document.hasFocus() || document.hidden) return;
      const state = this.read(this.adapter);
      if (sameFormVersion(state, version, editVersion) && formReady(state) && formAction(state, action)) return state;
    };
    let claimed = false;
    try {
      if (live()) await adapter.submit(action, async (binding, planToken) => {
        if (claimed) return;
        const state = live();
        if (!state) return;
        const result = await exchange<true | { submitId: string }>({ kind: "claim", windowId: this.windowId, instance: b.instance, reference: attempt,
          ...state, binding });
        claimed = !!result;
        if (result && result !== true) planToken?.(result.submitId);
        if (!claimed || !live()) return;
        b.awaitingWrite = true;
        return attempt;
      });
    } finally {
      b.awaitingWrite = false;
      void exchange({ kind: "settle", windowId: this.windowId, instance: b.instance, reference: attempt }).catch(() => {});
      if (this.binding === b && b.stopKey === stopKey && this.latestSubmission === reference) {
        b.stopKey = undefined;
        b.feedback = { ...b.feedback, submission: claimed ? undefined : { status: "unavailable" } };
        this.adapter?.feedback(b.feedback);
      }
    }
  }

  edited(id: string, related: readonly string[] = []) {
    const b = this.binding;
    if (!b) return;
    this.stop();
    this.versions.edited(id);
    for (const key of related) this.versions.edited(key);
    if (!b.feedback.unsure.includes(id)) return;
    b.feedback = { ...b.feedback, unsure: b.feedback.unsure.filter(key => key !== id) };
    this.adapter?.feedback(b.feedback);
  }
}

export function useVoiceForms(windowId?: string) {
  const client = useMemo(() => windowId ? new VoiceFormClient(windowId) : undefined, [windowId]);
  useLayoutEffect(() => client?.connect(), [client]);
  return client;
}

export function useVoiceFormAdapter(client: VoiceFormClient | undefined, adapter: Omit<Adapter, "feedback">) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  useLayoutEffect(() => {
    if (!client) setFeedback(null);
    return () => client?.detach(adapter.id);
  }, [client, adapter.id]);
  useLayoutEffect(() => client?.attach({ ...adapter, feedback: setFeedback }), [adapter, client]);
  return client ? feedback : null;
}
