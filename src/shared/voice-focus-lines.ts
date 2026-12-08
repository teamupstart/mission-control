/**
 * What Mission Control says after a voice focus, when "Say who you focused" is on (plan D11).
 * Each line names the agent by its spoken name. None starts with a roster name, the verb or a
 * control word, so an echo that slipped past the capture pause could neither address an agent nor
 * start another focus. One is chosen at random, never the one spoken last.
 */
export const VOICE_FOCUS_LINES: readonly ((name: string) => string)[] = [
  name => `You're talking to ${name}.`,
  name => `Focused on ${name}.`,
  name => `Switched to ${name}.`,
  name => `Now on ${name}.`,
  name => `Over to ${name}.`,
  name => `Here's ${name}.`,
  name => `Opened ${name}'s conversation.`,
  name => `Ready for ${name}.`,
  name => `Talking with ${name} now.`,
  name => `Go ahead with ${name}.`,
];

/** Said instead when the conversation was prepared behind another app or browser tab. */
export function focusBackgroundLine(name: string): string {
  return `Ready for ${name}. Switch to Mission Control to type.`;
}

/**
 * One confirmation line for `name`, chosen at random among the lines other than `previous` (the
 * index of the line spoken last). Returns the line and its index, to pass as `previous` next time.
 */
export function focusConfirmationLine(name: string, previous: number | null, random: () => number = Math.random): { line: string; index: number } {
  const choices = VOICE_FOCUS_LINES.map((_, index) => index).filter(index => index !== previous);
  const index = choices[Math.min(choices.length - 1, Math.floor(random() * choices.length))]!;
  return { line: VOICE_FOCUS_LINES[index]!(name), index };
}
