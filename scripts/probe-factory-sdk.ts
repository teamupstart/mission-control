import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listFactoryModels, probeFactorySession } from "../src/server/factory-sdk.ts";

const root = await mkdtemp(join(tmpdir(), "mission-factory-probe-"));
try {
  const home = join(root, "home");
  const cwd = join(root, "checkout");
  await Promise.all([mkdir(home), mkdir(cwd)]);
  const options = { apiKey: process.env.FACTORY_API_KEY, executable: process.argv[2], home, cwd };
  const models = await listFactoryModels(options);
  await probeFactorySession(options);
  console.log(`Factory returned ${models.length} model entries and created and resumed a session in the scratch directory.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Factory SDK probe failed.");
  process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true });
}
