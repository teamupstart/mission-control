import { InboxClaim, InboxPin, inboxFieldsReady, STANDING_LABEL } from "./voice-form-inbox.ts";
import { z } from "zod";
import { MAX_INBOX_FIELDS, VoiceFormSnapshotSchema, type VoiceFormPatch, type VoiceFormSnapshot } from "./voice-form-fill.ts";
import { canonicalJson } from "./shaping.ts";
import { sha256Hex } from "./file-comment-anchor.ts";
import type { Dispatch } from "./protocol.ts";

export interface LookupResult<Choice extends { key: string } = { key: string }> {
  choices: Choice[];
  status: "match" | "choose" | "narrow" | "missing" | "unsure";
  model?: string;
}

export interface VoiceLookup {
  choose: RegExp;
  close: RegExp;
  resolve(text: string, revision: number): LookupResult | {
    snapshot: VoiceFormSnapshot;
    complete(patch: VoiceFormPatch, model: string): LookupResult | undefined;
  };
}

interface Target {
  id: string;
  navigation?: "lookup" | "page";
  keywords: readonly string[];
  fields: Record<string, { type: "enum" | "text" | "multi"; label: string; required: boolean }>;
  acceptsFields?(fields: VoiceFormSnapshot["fields"]): boolean;
  fieldsReady?(fields: VoiceFormSnapshot["fields"]): boolean;
  actions: readonly string[];
  defaultActionId?: string;
  reservedActionLabels?: readonly string[];
  acceptsAction?(action: VoiceFormAction): boolean;
  acceptsClaimBinding?(binding: FormClaimBinding | undefined): boolean;
}

export const dispatchOperations = {
  dispatch: { id: "primary", label: "Dispatch now", backlog: false },
  schedule: { id: "primary", label: "Schedule after dependencies", backlog: true },
  backlog: { id: "backlog", label: "Add to backlog", backlog: true },
} as const;
export type DispatchOperation = keyof typeof dispatchOperations;

const DISPATCH_FORM_ID = "dispatch";
const DispatchClaimBinding = z.strictObject({ target: z.literal(DISPATCH_FORM_ID), submissionDigest: z.hash("sha256") });
export type DispatchClaimBinding = z.infer<typeof DispatchClaimBinding>;

export const dispatchForm = {
  id: DISPATCH_FORM_ID,
  keywords: ["dispatch"],
  fields: {
    repository: { type: "enum", label: "Repository", required: true },
    intent: { type: "text", label: "Task description", required: true },
    kind: { type: "enum", label: "Kind (ship type)", required: true },
    labels: { type: "text", label: "Comma-separated labels, only when explicitly requested", required: false },
    model: { type: "text", label: "Model", required: false },
    effort: { type: "text", label: "Effort", required: false },
    work_stream: { type: "text", label: "Work stream", required: false },
  },
  // Accepts either the exact 6-field shape (work-streams flag off) or the exact 7-field shape
  // with `work_stream` (work-streams flag on), with no duplicates or unknown fields.
  acceptsFields(fields: VoiceFormSnapshot["fields"]): boolean {
    const coreIds = ["repository", "intent", "kind", "labels", "model", "effort"] as const;
    const allIds = [...coreIds, "work_stream"] as const;
    if (fields.length !== coreIds.length && fields.length !== allIds.length) return false;
    const seen = new Set<string>();
    for (const field of fields) {
      if (seen.has(field.id)) return false;
      seen.add(field.id);
      const definition = dispatchForm.fields[field.id as keyof typeof dispatchForm.fields];
      if (!definition) return false;
      if (
        definition.type !== field.type ||
        definition.label !== field.label ||
        definition.required !== field.required
      ) {
        return false;
      }
    }
    return coreIds.every((id) => seen.has(id));
  },
  actions: [...new Set(Object.values(dispatchOperations).map(action => action.id))],
  defaultActionId: dispatchOperations.dispatch.id,
  reservedActionLabels: Object.values(dispatchOperations).map(action => action.label),
  acceptsAction(action: VoiceFormAction): action is VoiceFormAction & { operation: DispatchOperation } {
    const { operation } = action;
    if (!operation || !Object.hasOwn(dispatchOperations, operation)) return false;
    const descriptor = dispatchOperations[operation as DispatchOperation];
    return descriptor.id === action.id && descriptor.label === action.label;
  },
  acceptsClaimBinding(binding: FormClaimBinding | undefined): binding is DispatchClaimBinding {
    return DispatchClaimBinding.safeParse(binding).success;
  },
} as const satisfies Target;

export const inboxForm = {
  id: "inbox", keywords: ["inbox"], fields: {}, actions: ["answer"], defaultActionId: "answer",
  reservedActionLabels: ["Send answer", "Submit"],
  acceptsAction: (action: VoiceFormAction) => !action.operation &&
    (action.label === "Send answer" || /^Submit(?: & chat \(\d+\))?$/.test(action.label)),
  acceptsFields: fields => fields.every(f => f.type === "text"
    ? f.id === "answer" || /^(other|note)\./.test(f.id) : f.id.startsWith("choice.")),
  fieldsReady: inboxFieldsReady,
  acceptsClaimBinding: binding => InboxClaim.safeParse(binding).success,
} as const satisfies Target;

export const settingsForm = {
  id: "settings", keywords: ["settings"], navigation: "lookup", fields: {}, actions: [],
} as const satisfies Target;
export const achievementsForm = {
  id: "achievements", keywords: ["achievements"], navigation: "page", fields: {}, actions: [],
} as const satisfies Target;

export type DeliberateSelection = { key: string; source: "pointer" | "keyboard" | "speech" };
export function resolveFormTarget<T extends { key: string }>(choices: readonly T[], deliberate?: DeliberateSelection) {
  return choices.find(choice => choice.key === deliberate?.key) ?? (choices.length === 1 ? choices[0] : undefined);
}

function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/^[\s.,!?;:…]+|[\s.,!?;:…]+$/gu, "").replace(/\s+/gu, " ");
}

const sendAliases = new Set(["send it", "submit"]);
const stopCommands = new Set(["cancel", "stop", "wait", "hold on", "don't send", "do not send", "don't submit", "do not submit"]);

function commandWords(text: string) {
  return normalize(text.replace(/[‘’ʼ]/gu, "'"));
}

export function formRegistry(targets: readonly Target[]) {
  const keywords = new Map<string, Target>();
  const forms = new Map<string, Target>();
  for (const target of targets) {
    if (forms.has(target.id)) throw new Error("Duplicate voice form");
    if (target.navigation && target.actions.length) throw new Error("Navigation cannot submit");
    if (target.defaultActionId !== undefined && !target.actions.includes(target.defaultActionId)) {
      throw new Error("Voice form default action is not registered");
    }
    forms.set(target.id, target);
    for (const word of target.keywords) {
      const key = normalize(word);
      if (!/^[\p{L}\p{N}]+$/u.test(key) || keywords.has(key)) throw new Error("Invalid or duplicate voice keyword");
      keywords.set(key, target);
    }
  }
  function defaultAction(formId: string, actions: readonly VoiceFormAction[]) {
    const id = forms.get(formId)?.defaultActionId;
    return actions.find(action => action.id === id);
  }
  return {
    sendAlias: (text: string) => sendAliases.has(commandWords(text)),
    navigation: (id: string) => forms.get(id)?.navigation,
    defaultAction,
    command(formId: string, text: string, actions: readonly VoiceFormAction[]) {
      const words = commandWords(text);
      if (formId === inboxForm.id && words === commandWords(STANDING_LABEL)) return { kind: "standing" } as const;
      if (stopCommands.has(words)) return { kind: "stop", close: words === "cancel" } as const;
      const target = forms.get(formId);
      if (target?.navigation) return;
      if (target?.defaultActionId !== undefined && sendAliases.has(words)) {
        return { kind: "send", action: defaultAction(formId, actions) } as const;
      }
      const action = actions.find(candidate => commandWords(candidate.label) === words);
      if (action || target?.reservedActionLabels?.some(label => commandWords(label) === words)) {
        return { kind: "send", action } as const;
      }
    },
    match(text: string) {
      const lead = /^\s*([\p{L}\p{N}]+)(?:[\s.,!?;:…]+|$)/u.exec(text);
      const target = lead && keywords.get(normalize(lead[1]!));
      if (!lead || !target) return;
      const suffix = text.slice(lead[0].length).trim();
      if (target.navigation === "page" && suffix) return;
      return { target, suffix };
    },
    accepts(snapshot: VoiceFormSnapshot, actions: VoiceFormAction[]) {
      const target = forms.get(snapshot.formId);
      if (!target) return false;
      const validFields = target.acceptsFields?.(snapshot.fields) ?? (Object.keys(target.fields).length === snapshot.fields.length &&
        snapshot.fields.every(field => {
          const definition = target.fields[field.id];
          return definition?.type === field.type && definition.label === field.label && definition.required === field.required;
        }));
      return validFields && actions.every(action => target.actions.includes(action.id) &&
          (target.acceptsAction?.(action) ?? action.operation === undefined)) &&
        new Set(actions.map(a => a.id)).size === actions.length;
    },
    acceptsBinding(formId: string, binding: FormClaimBinding | undefined) {
      const target = forms.get(formId);
      return !!target && !target.navigation && (binding === undefined || binding.target === target.id) &&
        (target.acceptsClaimBinding?.(binding) ?? binding === undefined);
    },
    fieldsReady(snapshot: VoiceFormSnapshot) {
      const target = forms.get(snapshot.formId);
      if (target?.fieldsReady) return target.fieldsReady(snapshot.fields);
      return snapshot.fields.every(field =>
        !field.required || (typeof field.value === "string" ? !!field.value.trim() : !!field.value?.length));
    },
  };
}

export const voiceForms = formRegistry([dispatchForm, inboxForm, settingsForm, achievementsForm]);

export function dispatchOperation(primary: boolean, waitingForDependencies: boolean): DispatchOperation {
  return primary ? (waitingForDependencies ? "schedule" : "dispatch") : "backlog";
}

export function dispatchVoiceAction(operation: DispatchOperation, enabled: boolean): VoiceFormAction {
  const { id, label } = dispatchOperations[operation];
  return { id, label, operation, enabled };
}

/** The mode supplied with a voice request must also describe the native write. */
export function preparedDispatchOperation(backlog: boolean, dependencies: number, operation?: string): DispatchOperation {
  if (!backlog) return "dispatch";
  return operation === "schedule" && dependencies > 0 ? "schedule" : "backlog";
}

/** Both sides hash the task body after applying the native Dispatch schema. */
export function dispatchSubmissionDigest(input: Dispatch): string {
  return sha256Hex(canonicalJson(input));
}

const Action = z.strictObject({ id: z.string().max(64), label: z.string().min(1).max(128), enabled: z.boolean(),
  operation: z.string().min(1).max(64).optional() });
export type VoiceFormAction = z.infer<typeof Action>;

export const FORM_COUNTDOWN_MS = 2000;
export const FORM_SUBMIT_CONFIDENCE = 0.98;
export const FORM_CLAIM_MS = 5000;
export const VOICE_FORM_CLAIM_HEADER = "x-voice-form-claim";
export const VOICE_FORM_OPERATION_HEADER = "x-voice-form-operation";
export type FormRequestChannel = "submission";

const scope = { windowId: z.uuid(), instance: z.uuid() };
const draftState = {
  review: InboxPin.optional(),
  snapshot: VoiceFormSnapshotSchema,
  actions: z.array(Action).max(16),
  editVersion: z.int().nonnegative().optional(),
  unsure: z.array(z.string().max(64)).max(MAX_INBOX_FIELDS).optional(),
};
// The target validates the binding fields after the exchange identifies the live form.
const ClaimBinding = z.looseObject({ target: z.string().min(1).max(64) });
export type FormClaimBinding = z.infer<typeof ClaimBinding>;
export const VoiceFormExchange = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("take"), windowId: z.uuid(), reference: z.uuid() }),
  z.strictObject({ kind: z.literal("close"), ...scope }),
  z.strictObject({ kind: z.literal("snapshot"), ...scope, reference: z.uuid(), ...draftState }),
  z.strictObject({ kind: z.literal("claim"), ...scope, reference: z.uuid(), ...draftState,
    binding: ClaimBinding.optional() }),
  z.strictObject({ kind: z.literal("edit"), ...scope, ...draftState, editVersion: z.int().nonnegative() }),
  z.strictObject({ kind: z.literal("stop"), ...scope, reference: z.uuid() }),
  z.strictObject({ kind: z.literal("countdown-presented"), ...scope, reference: z.uuid() }),
  z.strictObject({ kind: z.literal("settle"), ...scope, reference: z.uuid() }),
]);
export type FormExchange = z.infer<typeof VoiceFormExchange>;
export type FormState = z.infer<z.ZodObject<typeof draftState>>;

export function formReady(state: FormState) {
  return !state.unsure?.length && voiceForms.fieldsReady(state.snapshot);
}

export function formAction(state: FormState, pinned: Pick<VoiceFormAction, "id" | "label" | "operation">) {
  return state.actions.some(action => action.id === pinned.id && action.label === pinned.label &&
    action.operation === pinned.operation && action.enabled);
}

export function sameFormVersion(state: FormState, version: number, editVersion: number) {
  return state.snapshot.version === version && (state.editVersion ?? 0) === editVersion;
}

export type FormSubmissionNotice =
  | { kind: "submission"; status: "queued" | "countdown" | "stopped" | "unavailable" | "unconfirmed" | "unpresented";
      action?: string; stopKey?: string }
  | { kind: "execute"; attempt: string; stopKey: string; action: VoiceFormAction; version: number; editVersion: number;
      countdownReference?: string };

export interface FormCountdownStarted {
  kind: "countdown-started";
  /** Host wall-clock equivalent of the daemon's monotonic deadline, for display only. */
  endsAt: number;
}

export type FormInstruction = { instance: string; formId: string; finalOnly: boolean } & (
  | { kind: "open"; inboxGeneration?: string }
  | { kind: "destinations"; result: LookupResult }
  | { kind: "read" | "manual" | "idle" | "close" }
  | { kind: "choose"; index: number }
  | { kind: "standing" }
  | FormSubmissionNotice
  | { kind: "restore" | "rewind"; capture: number }
  | { kind: "apply"; patch: Pick<VoiceFormPatch, "unsure" | "set">; versions: Record<string, number>;
      model: string; speculative: number | null; speech: string }
);
