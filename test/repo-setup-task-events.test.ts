import assert from "node:assert/strict";
import { realpathSync, rmSync } from "node:fs";
import { after, test } from "node:test";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Every status change of an agent setup task, and its removal, announces repo_setup_changed for
// its repository (docs/repo-setup.md, "The setup task"). The row is the identity, not the label.

const home = realpathSync(tempDir("mission-repo-setup-events-"));
process.env.MISSION_HOME = home;
const { Registry } = await import("../src/server/registry.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { subscribeRepoSetupTaskEvents } = await import("../src/server/repo-setup/task-events.ts");
after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

test("a setup task's status changes and removal announce its repository; a non-setup task or an unchanged status does not", () => {
  const registry = new Registry();
  const announced: string[] = [];
  registry.subscribe((event) => { if (event.type === "repo_setup_changed") announced.push(event.repoRoot); });
  const stop = subscribeRepoSetupTaskEvents(registry);
  openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run("setup-ev", "/main/checkout", 1);

  const task = mkTask({ id: "setup-ev", status: "backlog", kind: "ship", repoRoot: "/main/checkout/worktree", labels: ["agent-setup"] });
  registry.upsertTask(task);
  assert.deepEqual(announced, ["/main/checkout"], "a new setup task, keyed by its row, not its repoRoot");
  registry.upsertTask({ ...task, title: "renamed" });
  assert.deepEqual(announced, ["/main/checkout"], "no status change, no announcement");
  registry.upsertTask({ ...task, status: "running", labels: [] });
  assert.deepEqual(announced, ["/main/checkout", "/main/checkout"], "the label plays no part");
  registry.removeTask("setup-ev");
  assert.deepEqual(announced, ["/main/checkout", "/main/checkout", "/main/checkout"], "found by its row after the task is gone");

  const plain = mkTask({ id: "plain-ev", status: "backlog" });
  registry.upsertTask(plain);
  registry.upsertTask({ ...plain, status: "running" });
  assert.equal(announced.length, 3, "a non-setup task announces nothing");
  stop();
});
