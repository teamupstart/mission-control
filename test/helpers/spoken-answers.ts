/**
 * An operator turn carries its spoken-reply request line only while a session voice could speak
 * the answer (`operatorRequestsMarked`). A test of that line's delivery, receipt or binding runs
 * with no real listener or Mission Control voices, so it states that one could speak with this.
 * Call it once the test's state home is set, before the turns it delivers.
 */
export async function assumeSpokenAnswersPossible(): Promise<void> {
  const { voiceStateStore } = await import("../../src/server/voice/state.ts");
  voiceStateStore.spokenAnswersUnavailable = () => null;
}
