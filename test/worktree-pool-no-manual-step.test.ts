import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { WorktreesConfigSchema } from "../src/shared/protocol.ts";
import { deleteAppConfig, openDb, setAppConfig } from "../src/server/db.ts";
import { getWorktreesConfig, resolveWorktreePolicy, setWorktreesConfig } from "../src/server/worktrees/config.ts";
import { NativeWorktreeGit } from "../src/server/worktrees/git.ts";
import { WorktreeManager } from "../src/server/worktrees/manager.ts";
import type { WorktreePolicy } from "../src/server/worktrees/config.ts";
import { gitIn, mkOriginAndClone } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// The sweep and legacy paths these tests cover run on native slots only while
// `lease-owned-slot-state` is off. The flag is default-on, so that is an explicit off here;
// lease-owned slots are covered by worktree-lease-owned-slots.test.ts.
beforeEach(() => {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: "lease-owned-slot-state", enabled: false }).ok, true);
});

// A Terraform-shaped repository: provider caches and lock files are ignored, not dependency roots.
const GITIGNORE = ".terraform.lock.hcl\n**/.terraform/*\n*.tfstate\n";
const TERRAFORM_OUTPUT = [".terraform/providers/registry/okta", ".terraform.lock.hcl",
  "sso_applications/.terraform/providers/registry/okta", "sso_applications/.terraform.lock.hcl"];

afterEach(() => {
  openDb().exec("DELETE FROM worktree_slots; DELETE FROM worktree_pools;");
  deleteAppConfig(APP_CONFIG_ENTRIES.worktrees);
});

function put(root: string, name: string, contents = name) {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), contents);
}

/** Setup that records each run inside the slot, like `terraform init` rebuilding `.terraform/`. */
function terraformInit(): readonly string[] {
  return [process.execPath, "-e", [
    'const fs = require("node:fs");',
    'fs.mkdirSync(".terraform/providers", { recursive: true });',
    'fs.appendFileSync(".terraform/providers/runs", "run\\n");',
  ].join(" ")];
}

async function pool(slots: number, policy: Partial<WorktreePolicy> = {}) {
  const { origin, clone } = mkOriginAndClone("no-manual-step-");
  put(origin, "main.tf", "terraform {}\n");
  put(origin, "sso_applications/main.tf", "terraform {}\n");
  put(origin, ".gitignore", GITIGNORE);
  gitIn(origin, "add", ".");
  gitIn(origin, "commit", "-qm", "terraform layout");
  gitIn(clone, "fetch", "-q", "origin");
  const sha = gitIn(clone, "rev-parse", "origin/main");
  const manager = new WorktreeManager(openDb(), {
    poolsDirectory: tempDir("no-manual-step-pools-"),
    occupancy: async (paths) => new Map(paths.map((path) => [path, { status: "known", occupants: [] }])),
    resolvePolicy: (directory) => ({ ...resolveWorktreePolicy(directory), maxSlots: slots, ...policy }),
  });
  const acquire = (kind: "task" | "check", key: string, baseSha = sha) =>
    manager.acquire({ repositoryPath: clone, baseSha, owner: { kind, key } });
  const leases = [];
  for (let i = 0; i < slots; i++) {
    const acquired = await acquire("task", `task-${i}:0`);
    assert.equal(acquired.outcome, "acquired", JSON.stringify(acquired));
    leases.push(acquired.lease);
  }
  return { origin, clone, manager, acquire, leases, sha };
}

function evidenceFiles(slotPath: string): string[] {
  const evidence = join(dirname(dirname(slotPath)), ".ignored-evidence");
  if (!existsSync(evidence)) return [];
  const found: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), name);
      else found.push(name);
    }
  };
  for (const batch of readdirSync(evidence)) walk(join(evidence, batch), "");
  return found;
}

/** The incident: an upgraded pool with unknown setup history, warm Terraform output in slots 1 and 2. */
async function upgradedOktaPool() {
  const fixture = await pool(3);
  const [one, two, three] = fixture.leases;
  // A pool loaded from before the upgrade gets the migration's unset history bit.
  openDb().prepare("UPDATE worktree_pools SET setup_history_known = 0 WHERE id = ?").run(one!.poolId);
  for (const lease of [one!, two!, three!]) {
    assert.deepEqual(await fixture.manager.release(lease), { outcome: "released" });
  }
  // The output the old build left in idle slots 1 and 2. Slot 3 is clean.
  for (const lease of [one!, two!]) for (const file of TERRAFORM_OUTPUT) put(lease.path, file, "terraform output");
  // The base moves on with a .gitignore change, as a real repository's default branch does.
  put(fixture.origin, ".gitignore", GITIGNORE + "*.tfplan\n");
  gitIn(fixture.origin, "commit", "-qam", "ignore plans");
  gitIn(fixture.clone, "fetch", "-q", "origin");
  return { ...fixture, target: gitIn(fixture.clone, "rev-parse", "origin/main") };
}

test("a task lease in an upgraded pool with warm Terraform output launches with no manual step", async () => {
  const { manager, acquire, leases, target } = await upgradedOktaPool();
  const task = await acquire("task", "okta-task:0", target);
  assert.equal(task.outcome, "acquired", JSON.stringify(task));
  assert.equal(gitIn(task.lease.path, "rev-parse", "HEAD"), target);
  assert.equal(manager.store.slot(task.lease.slotId)?.state, "leased");
  // Whatever slot it took, Terraform output it swept went to evidence, never deleted.
  if (task.lease.slotId !== leases[2]!.slotId) {
    for (const file of TERRAFORM_OUTPUT) assert.equal(existsSync(join(task.lease.path, file)), false);
    assert.ok(evidenceFiles(task.lease.path).includes(".terraform.lock.hcl"));
  }
  assert.deepEqual(await manager.release(task.lease), { outcome: "released" });
});

test("every slot of the upgraded pool returns and is reused with no manual step", async () => {
  const { manager, acquire, target } = await upgradedOktaPool();
  const held = [];
  for (let i = 0; i < 3; i++) {
    const task = await acquire("task", `reuse-${i}:0`, target);
    assert.equal(task.outcome, "acquired", JSON.stringify(task));
    held.push(task.lease);
  }
  assert.equal(new Set(held.map(lease => lease.slotId)).size, 3);
  for (const lease of held) {
    put(lease.path, ".terraform/providers/registry/okta", "rebuilt by the task");
    assert.deepEqual(await manager.release(lease), { outcome: "released" });
    assert.equal(manager.store.slot(lease.slotId)?.state, "available");
  }
});

test("a lease return in a pool with setup argv and no saved paths completes and archives the output", async () => {
  const { manager, leases } = await pool(1, { setupArgv: terraformInit() });
  const [lease] = leases;
  assert.equal(readFileSync(join(lease!.path, ".terraform/providers/runs"), "utf8"), "run\n");
  put(lease!.path, ".terraform.lock.hcl", "lock");
  assert.deepEqual(await manager.release(lease!), { outcome: "released" });
  assert.equal(manager.store.slot(lease!.slotId)?.state, "available");
  assert.equal(existsSync(join(lease!.path, ".terraform")), false);
  assert.ok(evidenceFiles(lease!.path).includes(".terraform/providers/runs"));
});

test("setup runs again at the next lease after the sweep archived its output", async () => {
  const { manager, acquire, leases } = await pool(1, { setupArgv: terraformInit() });
  const [first] = leases;
  assert.deepEqual(await manager.release(first!), { outcome: "released" });
  const second = await acquire("task", "second:0");
  assert.equal(second.outcome, "acquired", JSON.stringify(second));
  assert.equal(second.lease.slotId, first!.slotId);
  assert.equal(readFileSync(join(second.lease.path, ".terraform/providers/runs"), "utf8"), "run\n");
});

test("setup does not run again when a return had nothing to sweep", async () => {
  const { manager, acquire, leases } = await pool(1, { setupArgv: terraformInit(), preservePaths: [".terraform"] });
  const [first] = leases;
  assert.deepEqual(await manager.release(first!), { outcome: "released" });
  assert.equal(manager.store.slot(first!.slotId)?.setupStale, false);
  const second = await acquire("task", "second:0");
  assert.equal(second.outcome, "acquired", JSON.stringify(second));
  assert.equal(readFileSync(join(second.lease.path, ".terraform/providers/runs"), "utf8"), "run\n");
});

test("a task lease skips a slot it cannot use and takes another idle slot", async () => {
  const { manager, acquire, leases } = await pool(2);
  const [unsafe, clean] = leases;
  for (const lease of leases) assert.deepEqual(await manager.release(lease), { outcome: "released" });
  put(unsafe!.path, ".terraform/providers/registry/okta", "terraform output");
  symlinkSync(tempDir("outside-"), join(unsafe!.path, ".terraform/link"));
  const task = await acquire("task", "skip:0");
  assert.equal(task.outcome, "acquired", JSON.stringify(task));
  assert.equal(task.lease.slotId, clean!.slotId);
  // The unsafe slot is held for inspection with its files intact, and no task waits on it.
  assert.equal(manager.store.slot(unsafe!.slotId)?.state, "quarantined");
  assert.equal(existsSync(join(unsafe!.path, ".terraform/providers/registry/okta")), true);
});

test("a report-only task lease passes over a slot with residue instead of failing", async (t) => {
  t.after(() => { delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW; });
  const { manager, acquire, leases } = await pool(2);
  for (const lease of leases) assert.deepEqual(await manager.release(lease), { outcome: "released" });
  process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = "report-only";
  put(leases[0]!.path, ".terraform.lock.hcl", "terraform output");
  const task = await acquire("task", "report-only:0");
  assert.equal(task.outcome, "acquired", JSON.stringify(task));
  assert.equal(task.lease.slotId, leases[1]!.slotId);
  assert.equal(manager.store.slot(leases[0]!.slotId)?.state, "available");
  assert.equal(readFileSync(join(leases[0]!.path, ".terraform.lock.hcl"), "utf8"), "terraform output");
});

test("a pool whose every idle slot was passed over refuses positively so dispatch can fall back", async (t) => {
  t.after(() => { delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW; });
  const { manager, acquire, leases } = await pool(1);
  assert.deepEqual(await manager.release(leases[0]!), { outcome: "released" });
  process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = "report-only";
  put(leases[0]!.path, ".terraform.lock.hcl", "terraform output");
  const task = await acquire("task", "full:0");
  assert.equal(task.outcome, "notAcquired");
  assert.match(task.reason, /capacity 1 is exhausted; skipped slot 1: Report-only sweep found ignored residue/);
  assert.equal(manager.store.slot(leases[0]!.slotId)?.state, "available");
});

test("an upgraded pool with setup argv and no saved paths never waits for review", async () => {
  const { manager, acquire, leases } = await pool(1, { setupArgv: terraformInit() });
  const [lease] = leases;
  openDb().prepare("UPDATE worktree_pools SET setup_history_known = 0 WHERE id = ?").run(lease!.poolId);
  assert.deepEqual(await manager.release(lease!), { outcome: "released" });
  const check = await acquire("check", "check:attempt");
  assert.equal(check.outcome, "acquired", JSON.stringify(check));
  assert.equal(check.lease.slotId, lease!.slotId);
  assert.equal(readFileSync(join(check.lease.path, ".terraform/providers/runs"), "utf8"), "run\n");
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
});

test("a stored retired review marker still parses, never pauses, and is dropped on the next save", () => {
  const root = "/repos/okta/.git";
  setAppConfig(APP_CONFIG_ENTRIES.worktrees, WorktreesConfigSchema.parse({
    repositories: { [root]: { setupArgv: ["terraform", "init"], preservePaths: [".tools"], setupPreservationPending: true } },
  }));
  const policy = resolveWorktreePolicy(root);
  assert.deepEqual(policy.preservePaths, [".tools"]);
  assert.equal("setupPreservationPending" in policy, false);
  const saved = setWorktreesConfig({ repositories: { [root]: { enabled: true } } });
  assert.deepEqual(saved.repositories[root], { setupArgv: ["terraform", "init"], preservePaths: [".tools"], enabled: true });
  assert.equal(getWorktreesConfig().repositories[root]?.setupPreservationPending, undefined);
});

test("a failed setup rerun leaves the slot available to retry instead of quarantining it", async () => {
  const outage = join(tempDir("registry-outage-"), "down");
  const flakyInit = [process.execPath, "-e", [
    'const fs = require("node:fs");',
    `if (fs.existsSync(${JSON.stringify(outage)})) { console.error("registry returned 503"); process.exit(3); }`,
    'fs.mkdirSync(".terraform/providers", { recursive: true });',
    'fs.appendFileSync(".terraform/providers/runs", "run\\n");',
  ].join(" ")];
  const { manager, acquire, leases } = await pool(2, { setupArgv: flakyInit });
  for (const lease of leases) assert.deepEqual(await manager.release(lease), { outcome: "released" });
  writeFileSync(outage, "");
  const blocked = await acquire("task", "outage:0");
  // Both swept slots were passed over and the pool is full, so dispatch can fall back.
  assert.equal(blocked.outcome, "notAcquired", JSON.stringify(blocked));
  assert.match(blocked.reason, /Setup argv failed on a swept slot.*registry returned 503/);
  for (const lease of leases) {
    const slot = manager.store.slot(lease.slotId);
    assert.equal(slot?.state, "available");
    assert.equal(slot?.setupStale, true);
  }
  rmSync(outage);
  const recovered = await acquire("task", "recovered:0");
  assert.equal(recovered.outcome, "acquired", JSON.stringify(recovered));
  assert.equal(readFileSync(join(recovered.lease.path, ".terraform/providers/runs"), "utf8"), "run\n");
  assert.equal(manager.store.slot(recovered.lease.slotId)?.setupStale, false);
});

test("a failed setup rerun that leaves unignored files holds that slot with them, and the lease moves on", async () => {
  const outage = join(tempDir("registry-outage-"), "down");
  const partialInit = [process.execPath, "-e", [
    'const fs = require("node:fs");',
    `if (fs.existsSync(${JSON.stringify(outage)})) { fs.writeFileSync("setup.tmp", "partial"); process.exit(3); }`,
    'fs.mkdirSync(".terraform/providers", { recursive: true });',
    'fs.appendFileSync(".terraform/providers/runs", "run\\n");',
  ].join(" ")];
  const { manager, acquire, leases } = await pool(1, { setupArgv: partialInit });
  const [lease] = leases;
  assert.deepEqual(await manager.release(lease!), { outcome: "released" });
  writeFileSync(outage, "");
  const blocked = await acquire("task", "partial:0");
  assert.equal(blocked.outcome, "notAcquired", JSON.stringify(blocked));
  assert.match(blocked.reason, /left changes Git does not ignore/);
  assert.equal(manager.store.slot(lease!.slotId)?.state, "quarantined");
  assert.equal(readFileSync(join(lease!.path, "setup.tmp"), "utf8"), "partial");
});

test("an unanswered inspection after a failed setup rerun is an observation quarantine reconcile can recover", async (t) => {
  const outage = join(tempDir("registry-outage-"), "down");
  const attemptedInit = [process.execPath, "-e", [
    'const fs = require("node:fs");',
    'fs.mkdirSync(".terraform/providers", { recursive: true });',
    `if (fs.existsSync(${JSON.stringify(outage)})) { fs.writeFileSync(".terraform/attempted", ""); process.exit(3); }`,
    'fs.appendFileSync(".terraform/providers/runs", "run\\n");',
  ].join(" ")];
  const { manager, acquire, leases } = await pool(1, { setupArgv: attemptedInit });
  const [lease] = leases;
  assert.deepEqual(await manager.release(lease!), { outcome: "released" });
  writeFileSync(outage, "");
  const inspect = NativeWorktreeGit.prototype.inspect;
  const unanswered = t.mock.method(NativeWorktreeGit.prototype, "inspect", function (this: NativeWorktreeGit, ...args: Parameters<NativeWorktreeGit["inspect"]>) {
    return existsSync(join(args[0], ".terraform/attempted"))
      ? Promise.resolve({ ok: false as const, reason: "git status timed out after 15 s", outcomeUnknown: true })
      : inspect.apply(this, args);
  });
  const blocked = await acquire("task", "unanswered:0");
  assert.equal(blocked.outcome, "notAcquired", JSON.stringify(blocked));
  assert.match(blocked.reason, /Git could not inspect it afterwards/);
  const slot = manager.store.slot(lease!.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot?.quarantineCategory, "observation");
  assert.equal(slot?.quarantineReason, "git status timed out after 15 s");

  // Git answers again: reconciliation recovers the slot, still marked, and the next lease reruns setup.
  unanswered.mock.restore();
  rmSync(outage);
  await manager.reconcile();
  const recovered = manager.store.slot(lease!.slotId);
  assert.equal(recovered?.state, "available", recovered?.quarantineReason ?? "");
  assert.equal(recovered?.setupStale, true);
  const retried = await acquire("task", "retried:0");
  assert.equal(retried.outcome, "acquired", JSON.stringify(retried));
  assert.equal(retried.lease.slotId, lease!.slotId);
  assert.equal(readFileSync(join(retried.lease.path, ".terraform/providers/runs"), "utf8"), "run\n");
  assert.equal(manager.store.slot(lease!.slotId)?.setupStale, false);
});
