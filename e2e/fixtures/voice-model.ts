import { expect, test as base } from "./test.ts";
import { startModelServer, type ModelServer } from "./voice.ts";
import type { DaemonHandle } from "./daemon.ts";

export { expect };

// The model server has to exist before the daemon starts: its address and manifest are read at
// launch.
export const test = base.extend<{ models: ModelServer }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires destructured fixture dependencies.
  models: async ({}, provide) => {
    const models = await startModelServer();
    try {
      await provide(models);
    } finally {
      await models.close();
    }
  },
  daemonEnv: async ({ models }, provide) => {
    await provide(models.env);
  },
});

/** Only download from the isolated model server. The daemon verifies these fixture bytes itself. */
export async function installPracticeModel(daemon: DaemonHandle, models: ModelServer): Promise<void> {
  const config = await fetch(daemon.baseURL + "/api/voice/config", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ backend: "fluidaudio" }),
  });
  expect(config.ok).toBe(true);
  const state = async () => (await (await fetch(daemon.baseURL + "/api/voice/mute")).json()).state;
  expect((await state()).model.revision).toBe(models.manifest.revision);
  expect((await fetch(daemon.baseURL + "/api/voice/model/download", { method: "POST" })).ok).toBe(true);
  await expect.poll(async () => (await state()).model.status).toBe("ready");
}
