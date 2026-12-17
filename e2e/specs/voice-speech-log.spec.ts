import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import { expect, test as base } from "../fixtures/test.ts";
import { beSpeaker, enableVoice, startModelServer, type ModelServer } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

// A spoken line that takes no claim and writes no row (a Settings sample, a routing question) leaves its
// trace in the daemon log: when it opened, when the listener started it, and how it ended, under one job
// identifier and without a word of it. Fake speech only: the model server, the fixture synthesizer and the
// fixture listener stand in for the real ones.

const test = base.extend<{ models: ModelServer }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture argument.
  models: async ({}, provide) => {
    const models = await startModelServer();
    try { await provide(models); } finally { await models.close(); }
  },
  daemonEnv: async ({ models }, provide) => {
    await provide({ ...fixtureSupervisorEnv, ...models.env,
      MISSION_VOICE_SPEECH_MODEL_MANIFEST: models.env.MISSION_VOICE_MODEL_MANIFEST!,
      NODE_OPTIONS: "--import=" + new URL("../fixtures/voice-picker-synth.mjs", import.meta.url).href });
  },
});

test("a Settings sample leaves an open, a handoff, a start and an outcome line sharing one job id, and none of its words", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    const group = page.getByRole("region", { name: "Spoken replies" });
    const select = group.getByRole("combobox", { name: "Voice", exact: true });
    await select.selectOption({ label: "Fixture (Enhanced)" });
    await group.getByRole("button", { name: /^Download/ }).click();
    await expect(select.locator('option[value=""]')).toHaveText("Automatic: Mission Control voice F4");
    await select.selectOption({ label: "F4" });
    await expect(group.getByRole("status")).toHaveText("Mission Control voice F4 will speak.");

    const audition = page.waitForResponse(response => response.url().endsWith("/api/voice/speech/audition"));
    await group.getByRole("button", { name: "Play sample" }).click();
    const response = await audition;
    expect(response.ok()).toBe(true);
    const { id } = await response.json() as { id: string };
    await expect.poll(() => speaker.playing).toBe(true);

    const lines = () => daemon.readLog().split("\n").filter(line => line.includes("[voice] speech ") && line.includes("job=" + id));
    // The open, the handoff and the listener's start are already in the log while the sample is still playing.
    await expect.poll(() => lines().length).toBe(3);
    expect(lines()[0]).toMatch(/\[voice\] speech opened purpose=audition textChars=\d+ call=no job=[0-9a-f-]{36}$/u);
    expect(lines()[1]).toMatch(/\[voice\] speech handed purpose=audition part=1\/1 voice=\S+ durationMs=\d+ textChars=\d+ nameChars=0 call=no job=[0-9a-f-]{36}$/u);
    expect(lines()[2]).toMatch(/\[voice\] speech started purpose=audition part=1\/1 voice=\S+ durationMs=\d+ textChars=\d+ nameChars=0 call=no job=[0-9a-f-]{36}$/u);
    expect(daemon.readLog()).not.toMatch(/\[voice\] speech playback .*job=/u);

    await speaker.end();
    await expect.poll(() => lines().length).toBe(4);
    expect(lines()[3]).toMatch(/\[voice\] speech playback purpose=audition outcome=finished cause=- handedOff=yes heard=yes sinceStartMs=\d+ durationMs=\d+ textChars=\d+ nameChars=0 part=1\/1 voice=\S+ call=no job=[0-9a-f-]{36}$/u);

    // Counts and identifiers only: the sample's words appear in no speech line.
    const speech = daemon.readLog().split("\n").filter(line => line.includes("[voice] speech "));
    for (const line of speech) expect(line).not.toMatch(/Steve|Stephen|Shepherd|Sidekick/u);
  } finally { await speaker.exit(); }
});
