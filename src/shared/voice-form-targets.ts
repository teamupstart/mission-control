import { z } from "zod";
import { VoiceFormSnapshotSchema, type VoiceFormPatch, type VoiceFormSnapshot } from "./voice-form-fill.ts";

interface Target {
  id: string;
  keywords: readonly string[];
  fields: Record<string, { type: "enum" | "text" | "multi"; label: string; required: boolean }>;
  actions: readonly string[];
}

export const dispatchForm = {
  id: "dispatch",
  keywords: ["dispatch"],
  fields: {
    repository: { type: "enum", label: "Repository", required: true },
    intent: { type: "text", label: "Task description", required: true },
    kind: { type: "enum", label: "Kind (ship type)", required: true },
    labels: { type: "text", label: "Comma-separated labels, only when explicitly requested", required: false },
  },
  actions: ["primary", "backlog"],
} as const satisfies Target;

function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/^[\s.,!?;:…]+|[\s.,!?;:…]+$/gu, "").replace(/\s+/gu, " ");
}

export function formRegistry(targets: readonly Target[]) {
  const keywords = new Map<string, Target>();
  const forms = new Map<string, Target>();
  for (const target of targets) {
    if (forms.has(target.id)) throw new Error("Duplicate voice form");
    forms.set(target.id, target);
    for (const word of target.keywords) {
      const key = normalize(word);
      if (!/^[\p{L}\p{N}]+$/u.test(key) || keywords.has(key)) throw new Error("Invalid or duplicate voice keyword");
      keywords.set(key, target);
    }
  }
  return {
    match(text: string) {
      const lead = /^\s*([\p{L}\p{N}]+)(?:[\s.,!?;:…]+|$)/u.exec(text);
      const target = lead && keywords.get(normalize(lead[1]!));
      return lead && target ? { target, suffix: text.slice(lead[0].length).trim() } : undefined;
    },
    accepts(snapshot: VoiceFormSnapshot, actions: VoiceFormAction[]) {
      const target = forms.get(snapshot.formId);
      return !!target && Object.keys(target.fields).length === snapshot.fields.length &&
        snapshot.fields.every(field => {
          const definition = target.fields[field.id];
          return definition?.type === field.type && definition.label === field.label && definition.required === field.required;
        }) && actions.every(action => target.actions.includes(action.id)) && new Set(actions.map(a => a.id)).size === actions.length;
    },
  };
}

export const voiceForms = formRegistry([dispatchForm]);
const Action = z.strictObject({ id: z.string().max(64), label: z.string().min(1).max(128), enabled: z.boolean() });
export type VoiceFormAction = z.infer<typeof Action>;

export function standaloneFormSend(text: string, actions: readonly VoiceFormAction[]) {
  const words = normalize(text);
  return words === "send it" || words === "submit" || actions.some(action => normalize(action.label) === words);
}

const scope = { windowId: z.uuid(), instance: z.uuid() };
export const VoiceFormExchange = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("take"), windowId: z.uuid(), reference: z.uuid() }),
  z.strictObject({ kind: z.literal("close"), ...scope }),
  z.strictObject({ kind: z.literal("snapshot"), ...scope, reference: z.uuid(),
    snapshot: VoiceFormSnapshotSchema, actions: z.array(Action).max(16) }),
]);
export type FormExchange = z.infer<typeof VoiceFormExchange>;
export type FormState = Pick<Extract<FormExchange, { kind: "snapshot" }>, "snapshot" | "actions">;

// The daemon never forwards executable actions or inferred intent.
export type FormInstruction = { instance: string; formId: string; finalOnly: boolean } & (
  | { kind: "open" | "read" | "manual" | "idle" | "close" }
  | { kind: "restore" | "rewind"; capture: number }
  | { kind: "apply"; patch: Pick<VoiceFormPatch, "unsure" | "set">; versions: Record<string, number>;
      model: string; speculative: number | null; speech: string }
);
