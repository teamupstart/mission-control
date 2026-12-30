// Custom words (`voice-custom-words` preview flag): words the operator teaches voice to write
// correctly, each with the forms speech-to-text writes it as.
//
// Browser-safe and free of `./voice.ts`, which imports this module for `VoiceConfig`. The daemon
// runs `applyCustomWords` over every final transcript and live preview before routing and
// dictation, and Settings runs the same pass in its Try a word box, so what the operator tries is
// what voice does.
//
// The replacement is exact: a heard-as form matches whole words, case-insensitively, and nothing
// else. There is no fuzzy or phonetic matching, so a word never changes speech it was not
// written as. The list stays on this machine: it is never sent to a decision model, telemetry
// or an issue report.

import { z } from "zod";
import type { SpokenName } from "./voice-names.ts";
import { VOICE_COMMON_WORDS } from "./voice-common-words.ts";
import { VOICE_FOCUS_VERB_WORDS } from "./voice-focus-verbs.ts";
import { matchesVoiceInboxCommand } from "./voice-inbox-command.ts";
import { matchWakeWord } from "./voice-wake-word.ts";

/** The preview flag for custom words. */
export const VOICE_CUSTOM_WORDS_FLAG = "voice-custom-words" as const;

export const VOICE_CUSTOM_WORDS_MAX = 100;
export const VOICE_CUSTOM_WORD_MAX_CHARS = 40;
export const VOICE_CUSTOM_WORD_FORMS_MAX = 5;

/** How strongly a listener that can boost vocabulary favors a word. Settings shows the labels. */
export const VOICE_CUSTOM_WORD_BOOSTS = ["gentle", "normal", "strong"] as const;
export type VoiceCustomWordBoost = (typeof VOICE_CUSTOM_WORD_BOOSTS)[number];
export const VOICE_CUSTOM_WORD_BOOST_LABEL: Record<VoiceCustomWordBoost, string> = {
  gentle: "Gentle", normal: "Normal", strong: "Strong",
};

/**
 * Shipped default custom words: speech-to-text often splits the built-in Sidekick resident's name.
 * New installs start with this list, and existing installs receive it once on upgrade if they do
 * not already have a Sidekick entry.
 */
export const DEFAULT_VOICE_CUSTOM_WORDS = [
  { word: "Sidekick", heardAs: ["Side Kick"], boost: "strong" },
] as const satisfies readonly { readonly word: string; readonly heardAs: readonly string[]; readonly boost: VoiceCustomWordBoost }[];

/** Fresh mutable copies of the shipped default custom words. */
export function defaultVoiceCustomWords(): VoiceCustomWord[] {
  return DEFAULT_VOICE_CUSTOM_WORDS.map(({ word, heardAs, boost }) => ({ word, heardAs: [...heardAs], boost }));
}

/**
 * Words a custom word never rewrites, and is never written as: "cancel" and the focus command's
 * verbs, read from the command grammar's own list (`src/shared/voice-focus-verbs.ts`), so a new
 * verb is guarded the moment the grammar knows it. A form holding one would erase a spoken control
 * before the router reads it, and a word that is one would make a control out of speech that was not one.
 */
export const VOICE_CUSTOM_WORD_GUARDS: readonly string[] = ["cancel", ...VOICE_FOCUS_VERB_WORDS];

const SPELLING = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}'’.+#&-]*(?: [\p{L}\p{M}\p{N}'’.+#&-]+)*$/u;
export const VOICE_CUSTOM_WORD_FORMAT_MESSAGE =
  "Use letters, numbers, single spaces, and ' . + # & - only. Start with a letter or number.";

/** How the replacement compares one spoken word: NFC, lowercase, a curly apostrophe as straight. */
export function customWordKey(word: string): string {
  return word.normalize("NFC").toLocaleLowerCase("en-US").replaceAll("’", "'");
}

interface Token { lead: string; core: string; trail: string }

/**
 * A whitespace-free piece of text split into its leading marks, its word, and its trailing marks.
 * `+`, `#` and `&` are spelling, never surrounding marks, so "C++" stays one word and is not "C"
 * followed by marks. Sentence and clause marks, quotes and brackets around a word are marks.
 */
function token(raw: string): Token {
  const lead = /^[^\p{L}\p{M}\p{N}+#&]*/u.exec(raw)![0];
  const rest = raw.slice(lead.length);
  const trail = /[^\p{L}\p{M}\p{N}+#&]*$/u.exec(rest)![0];
  return { lead, core: rest.slice(0, rest.length - trail.length), trail };
}

/**
 * The word as the operator spelled it. A word with any capital (MySQL, Kubernetes, iPhone) is a
 * chosen spelling and is written exactly so, wherever it was heard: speech-to-text capitalizes
 * only sentence openings, so following the heard case would lowercase it mid-sentence. An
 * all-lowercase word (kubectl) takes a capital only where the heard form had one, as at the start
 * of a sentence. Uncased letters and digits change nothing.
 */
function withHeardCase(word: string, heard: string): string {
  if (word !== word.toLocaleLowerCase("en-US")) return word;
  const first = heard.charAt(0);
  if (first === first.toLocaleLowerCase("en-US")) return word;
  return word.charAt(0).toLocaleUpperCase("en-US") + word.slice(1);
}

/** The word between the heard marks, without repeating a mark the word already ends or starts with: "Inc." heard as "inc." */
function between(lead: string, word: string, trail: string): string {
  const { lead: own, trail: owned } = token(word);
  return (own && lead.endsWith(own) ? lead.slice(0, -own.length) : lead) + word
    + (owned && trail.startsWith(owned) ? trail.slice(owned.length) : trail);
}

/** The compared words of a form or a word as typed: "My  Sequel" is ["my", "sequel"]. */
function spokenKeys(text: string): string[] {
  return text.trim().split(/\s+/u).filter(Boolean).map(part => customWordKey(token(part).core)).filter(Boolean);
}

/** Why `text` cannot be a custom word or one of its heard-as forms, or null when it can. */
export function customWordSpellingProblem(text: string, role: "word" | "form" = "word"): string | null {
  const trimmed = text.trim().replace(/\s+/gu, " ");
  if (!trimmed) return role === "word" ? "Type the word." : "Type what voice wrote instead.";
  if (trimmed.length > VOICE_CUSTOM_WORD_MAX_CHARS) return `Use at most ${VOICE_CUSTOM_WORD_MAX_CHARS} characters.`;
  if (!SPELLING.test(trimmed)) return VOICE_CUSTOM_WORD_FORMAT_MESSAGE;
  const keys = spokenKeys(trimmed);
  const guard = role === "form"
    ? keys.find(key => VOICE_CUSTOM_WORD_GUARDS.includes(key))
    : keys.length === 1 && VOICE_CUSTOM_WORD_GUARDS.includes(keys[0]!) ? keys[0] : undefined;
  if (guard) return `“${guard}” is a voice command, so custom words never ${role === "form" ? "replace" : "write"} it.`;
  return null;
}

const SpellingSchema = (role: "word" | "form") => z.string().transform(text => text.trim().replace(/\s+/gu, " "))
  .superRefine((text, ctx) => {
    const problem = customWordSpellingProblem(text, role);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });

export const VoiceCustomWordSchema = z.object({
  word: SpellingSchema("word"),
  heardAs: z.array(SpellingSchema("form")).max(VOICE_CUSTOM_WORD_FORMS_MAX).default([])
    .transform(forms => forms.filter((form, index) => forms.findIndex(other => customWordKey(other) === customWordKey(form)) === index)),
  boost: z.enum(VOICE_CUSTOM_WORD_BOOSTS).default("normal"),
}).strict();
export type VoiceCustomWord = z.infer<typeof VoiceCustomWordSchema>;
export type VoiceCustomWordInput = z.input<typeof VoiceCustomWordSchema>;

/** The whole list, as a write states it: at most 100 words, no word twice. */
export const VoiceCustomWordListSchema = z.array(VoiceCustomWordSchema).max(VOICE_CUSTOM_WORDS_MAX,
  `Keep at most ${VOICE_CUSTOM_WORDS_MAX} custom words.`).superRefine((list, ctx) => {
  const seen = new Set<string>();
  list.forEach((entry, index) => {
    const key = customWordKey(entry.word);
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: [index, "word"], message: `“${entry.word}” is already in the list.` });
    seen.add(key);
  });
});

/**
 * The list as stored. Tolerant, like the rest of the voice config: an entry a later build would
 * refuse is dropped on its own, so one bad word never costs the others. An absent field inherits
 * the shipped defaults; an explicit empty array stays empty.
 */
export const StoredVoiceCustomWordsSchema = z.array(z.unknown()).catch([]).transform((items) => {
  const kept: VoiceCustomWord[] = [];
  for (const item of items) {
    const parsed = VoiceCustomWordSchema.safeParse(item);
    if (!parsed.success || kept.some(entry => customWordKey(entry.word) === customWordKey(parsed.data.word))) continue;
    kept.push(parsed.data);
    if (kept.length === VOICE_CUSTOM_WORDS_MAX) break;
  }
  return kept;
}).default(defaultVoiceCustomWords);

/**
 * The custom words as a listener directive carries them, to a listener whose hello sets
 * `boostsVocabulary`. The listener favors `word` while it decodes, and may treat each heard-as
 * form as a spelling of it; the daemon still makes the exact replacements afterwards.
 */
export const VoiceListenerVocabularySchema = z.array(z.object({
  word: z.string().min(1).max(VOICE_CUSTOM_WORD_MAX_CHARS),
  heardAs: z.array(z.string().min(1).max(VOICE_CUSTOM_WORD_MAX_CHARS)).max(VOICE_CUSTOM_WORD_FORMS_MAX),
  boost: z.enum(VOICE_CUSTOM_WORD_BOOSTS),
})).max(VOICE_CUSTOM_WORDS_MAX);
export type VoiceListenerVocabulary = z.infer<typeof VoiceListenerVocabularySchema>;

// ---- the replacement pass ----

/** One word of a form, spelled in full: every character the form allows is compared, "c-" included. */
interface FormPart { key: string; length: number }
interface Form { parts: FormPart[]; word: string }

/** The words of a form as typed, each compared in full. */
function formParts(text: string): FormPart[] {
  return text.trim().split(/\s+/u).filter(Boolean)
    .map(part => ({ key: customWordKey(part), length: part.normalize("NFC").length }));
}

/** Every applicable form, longest first and then in list order, indexed by its first word without marks. */
function compile(list: readonly VoiceCustomWord[]): Map<string, Form[]> {
  const forms: Form[] = [];
  for (const entry of list) {
    if (customWordSpellingProblem(entry.word, "word")) continue;
    for (const heard of entry.heardAs) {
      if (customWordSpellingProblem(heard, "form")) continue;
      const parts = formParts(heard);
      if (parts.length) forms.push({ parts, word: entry.word });
    }
  }
  forms.sort((a, b) => b.parts.length - a.parts.length);
  const byFirst = new Map<string, Form[]>();
  for (const form of forms) {
    const index = customWordKey(token(form.parts[0]!.key).core);
    byFirst.set(index, [...byFirst.get(index) ?? [], form]);
  }
  return byFirst;
}

/** Marks a heard word may carry around a form: anything but letters, digits and `+ # &`. */
const AROUND = /^[^\p{L}\p{M}\p{N}+#&]*$/u;

/**
 * Whether the heard word is the form's word with only marks around it, and where: "C++," holds
 * "c++" with a trailing comma, "c-" holds "c" with a trailing hyphen, and "c" never holds "c-".
 */
function holds(heard: Token, part: FormPart): Token | null {
  // Compared composed, so "cafe" plus a combining accent holds the form "café". Only the trailing
  // marks and the heard case are read back, and neither changes under NFC.
  const body = (heard.core + heard.trail).normalize("NFC");
  const core = body.slice(0, part.length);
  const trail = body.slice(part.length);
  return customWordKey(core) === part.key && AROUND.test(trail) ? { lead: heard.lead, core, trail } : null;
}

interface Replacement { at: number; length: number; text: string }

/**
 * Where forms occur in a token sequence. A form's words must follow one another with nothing but
 * spacing between them; marks before its first word and after its last stay where they were.
 */
function replacements(tokens: readonly Token[], forms: Map<string, Form[]>): Replacement[] {
  const found: Replacement[] = [];
  for (let at = 0; at < tokens.length;) {
    const candidates = forms.get(customWordKey(tokens[at]!.core)) ?? [];
    let matched: { form: Form; first: Token; last: Token } | undefined;
    for (const form of candidates) {
      if (at + form.parts.length > tokens.length) continue;
      const held = form.parts.map((part, offset) => holds(tokens[at + offset]!, part));
      const joined = held.every((part, offset) => part !== null && (offset === 0 || part.lead === "")
        && (offset === held.length - 1 || part.trail === ""));
      if (!joined) continue;
      matched = { form, first: held[0]!, last: held.at(-1)! };
      break;
    }
    if (!matched) {
      at++;
      continue;
    }
    const { form, first, last } = matched;
    // The word keeps its own spelling; an all-lowercase one is capitalized where it was heard so.
    found.push({ at, length: form.parts.length, text: between(first.lead, withHeardCase(form.word, first.core), last.trail) });
    at += form.parts.length;
  }
  return found;
}

/** Rewrite every heard-as form in `text` with its word. Spacing outside a replaced form is kept. */
export function applyCustomWords(
  text: string, list: readonly VoiceCustomWord[], isInboxCommand = matchesVoiceInboxCommand,
): string {
  if (!list.length) return text;
  const pieces = Array.from(text.matchAll(/\S+/gu));
  const found = replacements(pieces.map(piece => token(piece[0])), compile(list));
  if (!found.length) return text;
  let result = "";
  let from = 0;
  for (const { at, length, text: replaced } of found) {
    const start = pieces[at]!.index;
    const last = pieces[at + length - 1]!;
    result += text.slice(from, start) + replaced;
    from = last.index + last[0].length;
  }
  const corrected = result + text.slice(from);
  // A rewrite of just the lead-in can create or erase the command without touching "inbox".
  return isInboxCommand(corrected) === isInboxCommand(text) ? corrected : text;
}

export interface CustomWordTiming { text: string; startMs: number; endMs: number }

/**
 * The same pass over word timings, one timing per spoken word, so the router's timing checks
 * still line up with the corrected text. A form of several words becomes one timing spanning
 * them; a word of several words shares the span evenly, as the macOS listener's correction does.
 */
export function applyCustomWordsToTimings<W extends CustomWordTiming>(words: readonly W[], list: readonly VoiceCustomWord[]): W[] {
  if (!list.length || !words.length) return [...words];
  const tokens = words.map(word => token(word.text.trim()));
  const found = replacements(tokens, compile(list));
  if (!found.length) return [...words];
  const result: W[] = [];
  let from = 0;
  for (const { at, length, text } of found) {
    result.push(...words.slice(from, at));
    const first = words[at]!;
    const startMs = first.startMs;
    const endMs = words[at + length - 1]!.endMs;
    const parts = text.split(" ");
    const step = (endMs - startMs) / parts.length;
    parts.forEach((part, index) => result.push({
      ...first, text: part,
      startMs: startMs + step * index,
      endMs: index === parts.length - 1 ? endMs : startMs + step * (index + 1),
    }));
    from = at + length;
  }
  return [...result, ...words.slice(from)];
}

/** A transcript with its text and timings corrected together. */
export function applyCustomWordsToTranscript<T extends { text: string; words: readonly CustomWordTiming[] }>(
  transcript: T, list: readonly VoiceCustomWord[], isInboxCommand = matchesVoiceInboxCommand,
): T {
  if (!list.length) return transcript;
  const text = applyCustomWords(transcript.text, list, isInboxCommand);
  if (text === transcript.text) return transcript;
  return { ...transcript, text, words: applyCustomWordsToTimings(transcript.words, list) };
}

// ---- warnings Settings shows ----

export type VoiceCustomWordWarning =
  | { kind: "roster-form"; form: string; name: string }
  | { kind: "roster-word"; name: string }
  | { kind: "separator"; text: string }
  /** `wakes` says the word written instead still has the wake word where voice looks for it. */
  | { kind: "wake-word"; form: string; word: string; wakes: boolean }
  | { kind: "common"; form: string }
  | { kind: "shared-form"; form: string; word: string };

/** Two forms spelled the same, every allowed character compared: "c-" is not "c". */
function sameSpelling(a: string, b: string): boolean {
  const left = formParts(a).map(part => part.key);
  const right = formParts(b).map(part => part.key);
  return left.length > 0 && left.length === right.length && left.every((key, index) => key === right[index]);
}

function sameWords(a: string, b: string): boolean {
  const left = spokenKeys(a);
  const right = spokenKeys(b);
  return left.length > 0 && left.length === right.length && left.every((key, index) => key === right[index]);
}

/**
 * What could go wrong with one entry: a heard-as form that is how an agent is addressed, a word
 * already on the roster, the separator word, a form that is the wake word while one is required, an
 * everyday word, or a form another word also claims. Warnings never block a save: each is a choice the operator may mean.
 */
export function customWordWarnings(entry: Pick<VoiceCustomWord, "word" | "heardAs">, context: {
  roster: readonly Pick<SpokenName, "name">[];
  separator?: string | null;
  /** The wake word while Always-on requires it. */
  wakeWord?: string;
  others?: readonly Pick<VoiceCustomWord, "word" | "heardAs">[];
}): VoiceCustomWordWarning[] {
  const warnings: VoiceCustomWordWarning[] = [];
  const rosterWord = context.roster.find(agent => sameWords(agent.name, entry.word));
  if (rosterWord) warnings.push({ kind: "roster-word", name: rosterWord.name });
  for (const form of entry.heardAs) {
    const name = context.roster.find(agent => sameWords(agent.name, form));
    if (name) warnings.push({ kind: "roster-form", form, name: name.name });
  }
  const separator = context.separator?.trim();
  if (separator) {
    const hit = [entry.word, ...entry.heardAs].find(text => sameWords(text, separator));
    if (hit) warnings.push({ kind: "separator", text: hit });
  }
  const wakeWord = context.wakeWord;
  if (wakeWord !== undefined && !sameWords(entry.word, wakeWord)) {
    const form = entry.heardAs.find(heard => sameWords(heard, wakeWord));
    if (form) warnings.push({ kind: "wake-word", form, word: entry.word, wakes: matchWakeWord(entry.word, [], wakeWord).kind === "heard" });
  }
  for (const form of entry.heardAs) {
    const keys = spokenKeys(form);
    if (keys.length === 1 && VOICE_COMMON_WORDS.has(keys[0]!)) warnings.push({ kind: "common", form });
  }
  for (const form of entry.heardAs) {
    const other = context.others?.find(candidate => customWordKey(candidate.word) !== customWordKey(entry.word)
      && candidate.heardAs.some(heard => sameSpelling(heard, form)));
    if (other) warnings.push({ kind: "shared-form", form, word: other.word });
  }
  return warnings;
}

export function customWordWarningText(warning: VoiceCustomWordWarning): string {
  switch (warning.kind) {
    case "roster-form":
      return `“${warning.form}” is how you address ${warning.name}. Replacing it can stop messages reaching that agent.`;
    case "roster-word":
      return `“${warning.name}” is already a name voice listens for in Who you can address.`;
    case "separator":
      return `“${warning.text}” is your separator word. Replacing it stops it splitting messages.`;
    case "wake-word":
      return `“${warning.form}” is your wake word. Voice writes “${warning.word}” before it looks for the wake word${warning.wakes ? "" : ", so saying it no longer wakes voice"}.`;
    case "common":
      return `“${warning.form}” is an everyday word. Every time voice hears it, it is replaced.`;
    case "shared-form":
      return `“${warning.form}” is also a heard-as form of ${warning.word}. The word higher in the list wins.`;
  }
}

// ---- import and export: one word per line, "Word: heard as, heard as" ----

/** The list as text, one word per line: `MySQL: my sequel, my sql`. */
export function formatCustomWords(list: readonly Pick<VoiceCustomWord, "word" | "heardAs">[]): string {
  return list.map(entry => entry.heardAs.length ? `${entry.word}: ${entry.heardAs.join(", ")}` : entry.word).join("\n");
}

export interface CustomWordImport {
  /** The list after the import: lines update the word they name, and new words are added. */
  list: VoiceCustomWord[];
  added: number;
  updated: number;
  /** One message per refused line, naming the line. Nothing is imported while any is refused. */
  problems: string[];
}

/**
 * Merge text in the export format into `current`. A line names a word, and optionally its forms
 * after a colon, separated by commas. Blank lines and lines starting with `#` are skipped. A word
 * already in the list keeps its boost and takes the line's forms.
 */
export function importCustomWords(text: string, current: readonly VoiceCustomWord[]): CustomWordImport {
  const list = [...current];
  const problems: string[] = [];
  let added = 0;
  let updated = 0;
  text.split(/\r?\n/u).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const colon = line.indexOf(":");
    // Spaced as the schema saves it, so "VS  Code" finds and updates "VS Code".
    const word = (colon < 0 ? line : line.slice(0, colon)).trim().replace(/\s+/gu, " ");
    const forms = colon < 0 ? [] : line.slice(colon + 1).split(",").map(form => form.trim()).filter(Boolean);
    const at = list.findIndex(entry => customWordKey(entry.word) === customWordKey(word));
    const parsed = VoiceCustomWordSchema.safeParse({ word, heardAs: forms, boost: at >= 0 ? list[at]!.boost : "normal" });
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      const message = issue.path[0] === "heardAs" && issue.code === "too_big"
        ? `Use at most ${VOICE_CUSTOM_WORD_FORMS_MAX} heard-as forms.` : issue.message;
      problems.push(`Line ${index + 1}: ${message}`);
      return;
    }
    if (at >= 0) {
      list[at] = parsed.data;
      updated++;
    } else {
      list.push(parsed.data);
      added++;
    }
  });
  if (list.length > VOICE_CUSTOM_WORDS_MAX) {
    problems.push(`The import makes ${list.length} words. Keep at most ${VOICE_CUSTOM_WORDS_MAX}.`);
  }
  return { list, added, updated, problems };
}
