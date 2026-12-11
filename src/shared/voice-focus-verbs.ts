// The focus command's verbs, in a module that imports nothing, so the command grammar
// (`voice-commands.ts`) and the custom-word guards (`voice-custom-words.ts`) read one list
// without an import cycle through `voice.ts`.

/** How speech-to-text writes the "to" of "switch to": "switch two Steve", "swap 2 Steve". */
export const VOICE_FOCUS_TO_FORMS = ["to", "two", "too", "2"] as const;

/**
 * The focus command's verbs, by first word, and the word that may or must follow it as part of the
 * verb. "focus" takes an optional "on". "switch" and "swap" need "to", and are ordinary speech
 * ("switch to the main branch"), so with them a name nobody answers to is not the command and falls
 * through to ordinary routing. An exact, sound-alike or near-miss name works as it does after "focus".
 */
export interface FocusVerb { word: string; next: readonly string[]; nextRequired: boolean; namesOnly: boolean }
export const VOICE_FOCUS_VERBS: readonly FocusVerb[] = [
  { word: "focus", next: ["on"], nextRequired: false, namesOnly: false },
  { word: "switch", next: VOICE_FOCUS_TO_FORMS, nextRequired: true, namesOnly: true },
  { word: "swap", next: VOICE_FOCUS_TO_FORMS, nextRequired: true, namesOnly: true },
];

/** The focus command's verb words, which custom words never rewrite (`VOICE_CUSTOM_WORD_GUARDS`). */
export const VOICE_FOCUS_VERB_WORDS: readonly string[] = VOICE_FOCUS_VERBS.map((verb) => verb.word);
