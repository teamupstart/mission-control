import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// The pull request policy a Pull Request skill reads (`GET /api/skills/pull-request-policy`):
// for an agent setup task's session it always asks for a draft, whatever this machine's
// preference; for any other session the preference stands (docs/repo-setup.md, "The setup task").

const home = tempDir("mission-repo-setup-pr-policy-");
process.env.MISSION_HOME = home;
for (const agent of ["CLAUDE", "CODEX", "PI"]) process.env[`${agent}_SKILLS_DIR`] = join(home, agent);

const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { getSkillsConfig } = await import("../src/server/skills/config.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
// The daemon's own credential projection: a session's capability names its active task.
const stopCredentials = maintainScoutSessionCredentials(registry);
after(() => stopCredentials());
const app = buildApp({ registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry) });

/** A task-bound session's credential, issued once the session is registered for its task. */
function sessionFor(id: string, taskId: string, setup: boolean): string {
  if (setup) openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(taskId, home, 1);
  registry.upsertTask(mkTask({ id: taskId, kind: "ship", status: "running", sessionId: id, repoRoot: home }));
  registry.registerSdkSession({ id, name: id, agent: "claude", cwd: home, gitRoot: home, repoRoot: home, agentSessionId: `${id}-native` });
  return readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(id)}`), "utf8").trim();
}
const policyFor = (credential: string) => app.request("/api/skills/pull-request-policy", {
  headers: { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "x-mission-scout-credential": credential },
});

test("a setup task's session reads alwaysDraftPr true with the preference off; another session keeps the preference", async () => {
  assert.equal(getSkillsConfig().alwaysDraftPr, false, "the machine's preference is off");
  const setup = await policyFor(sessionFor("sdk:setup-policy", "setup-policy-task", true));
  assert.equal(setup.status, 200, await setup.clone().text());
  assert.deepEqual(await setup.json(), { alwaysDraftPr: true });
  const plain = await policyFor(sessionFor("sdk:plain-policy", "plain-policy-task", false));
  assert.equal(plain.status, 200, await plain.clone().text());
  assert.deepEqual(await plain.json(), { alwaysDraftPr: false });
});
