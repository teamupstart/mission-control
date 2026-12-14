import { useLayoutEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import type { ServerEvent } from "@shared/types.ts";
import { validateVoiceFormPatch, type VoiceFormField, type VoiceFormValue } from "@shared/voice-form-fill.ts";
import type { FormExchange, FormInstruction, FormState, VoiceFormAction } from "@shared/voice-form-targets.ts";
import { focusedDictationField } from "./voice-dictation.ts";

type Notice = Extract<ServerEvent, { type: "voice_form_request" }>;
type Projection<T = VoiceFormField> = T extends VoiceFormField ? Omit<T, "version"> : never;
type Changes = Record<string, VoiceFormValue>;
interface Feedback {
  resumed: boolean;
  finalOnly: boolean;
  model?: string;
  status: "listening" | "processing" | "manual";
  unsure: string[];
}
interface Adapter {
  id: string;
  ready: boolean;
  resumed: boolean;
  fields(): Projection[];
  actions(): VoiceFormAction[];
  apply(changes: Changes, speech: string | null, preview?: string): string[];
  reveal(fields: string[]): void;
  feedback(value: Feedback | null): void;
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

async function exchange(body: FormExchange) {
  const response = await fetch("/api/voice/forms", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000), keepalive: body.kind === "close",
  });
  // An expired take or close needs no action. A rejected snapshot must reach
  // the acknowledgement failure handler, which ignores superseded references.
  if (response.status === 409 && body.kind !== "snapshot") return null;
  if (!response.ok) throw new Error("Voice form unavailable");
  return await response.json() as FormInstruction | true;
}

type Binding = {
  id: string;
  instance: string;
  feedback: Feedback;
  undo: Map<string, { capture: number; version: number; before: VoiceFormValue }>;
  pending?: string;
};

/** Window-local registration. A binding survives the target's autofocus, never
 * an unmount, blur, transport change or second opening. */
export class VoiceFormClient {
  private targets = new Map<string, () => void>();
  private adapter?: Adapter;
  private binding?: Binding;
  private versions = new FormVersions();
  private latest?: string;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly windowId: string) {}

  offer(id: string, open: () => void) {
    this.targets.set(id, open);
    window.dispatchEvent(new Event("voice-targets"));
    return () => {
      this.targets.delete(id);
      window.dispatchEvent(new Event("voice-targets"));
      if (this.binding?.id === id) this.close();
    };
  }

  available = () => Array.from(this.targets.keys());

  connect() {
    const receive = (event: Event) => {
      const { windowId, reference } = (event as CustomEvent<Notice>).detail;
      if (windowId !== this.windowId) return;
      this.latest = reference;
      void this.receive(reference).catch(() => this.fail(reference));
    };
    const close = () => this.close();
    window.addEventListener("voice-form-request", receive);
    window.addEventListener("blur", close);
    window.addEventListener("pagehide", close);
    return () => {
      window.removeEventListener("voice-form-request", receive);
      window.removeEventListener("blur", close);
      window.removeEventListener("pagehide", close);
      close();
    };
  }

  close(manual = false) {
    const b = this.binding;
    this.latest = undefined;
    this.binding = undefined;
    this.versions = new FormVersions();
    clearTimeout(this.timer);
    if (!b) return;
    this.adapter?.feedback(manual ? { ...b.feedback, status: "manual" } : null);
    void exchange({ kind: "close", windowId: this.windowId, instance: b.instance }).catch(() => {});
  }

  private fail(reference: string) {
    if (this.latest === reference) this.close(true);
  }

  detach() {
    this.close();
    this.adapter = undefined;
  }

  attach(adapter: Adapter) {
    this.adapter = adapter;
    const b = this.binding;
    if (!b || b.id !== adapter.id) return;
    const state = this.read(adapter);
    if (b.pending && adapter.ready) {
      const reference = b.pending;
      b.pending = undefined;
      this.ack(b, reference, state);
    }
  }

  private read(adapter: Adapter) {
    return this.versions.read(adapter.id, adapter.fields(), adapter.actions());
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
      if (!open || focusedDictationField() || this.binding) {
        await exchange({ kind: "close", windowId: this.windowId, instance });
        return;
      }
      this.versions = new FormVersions();
      // An already mounted target may still need to leave a guided picker.
      flushSync(open);
      const adapter = this.adapter;
      if (!adapter || adapter.id !== id) {
        await exchange({ kind: "close", windowId: this.windowId, instance });
        return;
      }
      const feedback: Feedback = { resumed: adapter.resumed, finalOnly, status: "listening", unsure: [] };
      this.binding = { id, instance, feedback, undo: new Map(), pending: reference };
      this.timer = setTimeout(() => this.fail(reference), 4500);
      adapter.feedback(feedback);
      this.attach(adapter);
      return;
    }
    const b = this.binding;
    const adapter = this.adapter;
    if (!b || b.instance !== instance || !adapter || adapter.id !== id) return;
    if (kind === "manual" || kind === "close") return this.close(kind === "manual");
    const before = this.read(adapter);
    if (kind === "restore" || kind === "rewind") {
      const rollback: Changes = {};
      for (const field of before.snapshot.fields) {
        const undo = b.undo.get(field.id);
        if (undo?.capture !== message.capture) continue;
        if (undo.version === field.version) rollback[field.id] = undo.before;
        b.undo.delete(field.id);
      }
      flushSync(() => { adapter.apply(rollback, null); });
      if (kind === "restore") return this.close();
      if (this.binding !== b || !this.adapter) return;
      b.feedback = { resumed: b.feedback.resumed, finalOnly, status: "listening", unsure: [] };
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
    flushSync(() => {
      const preview = message.speculative === null ? undefined : `${instance}:${message.speculative}`;
      unsure.push(...adapter.apply(changes, message.speech, preview));
      adapter.reveal([...Object.keys(changes), ...unsure]);
    });
    if (this.binding !== b || !this.adapter) return;
    const after = this.read(this.adapter);
    const warnings = new Set(b.feedback.unsure);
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
    this.ack(b, reference, after);
  }

  edited(id: string) {
    const b = this.binding;
    if (!b) return;
    this.versions.edited(id);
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
    return () => client?.detach();
  }, [client]);
  useLayoutEffect(() => client?.attach({ ...adapter, feedback: setFeedback }), [adapter, client]);
  return client ? feedback : null;
}
