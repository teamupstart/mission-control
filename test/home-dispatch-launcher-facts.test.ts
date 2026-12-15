// The step launcher's daemon facts under `/dispatch/launcher/*`: nearby repositories, a kind's
// choices, and the two trust changes. Each is checked against the rule it must agree with: the
// listing rule, what `POST /dispatch/run` accepts, and what `mctl trust` writes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// The fixture tree. `work` holds the checkouts and `work/guarded` also holds Mission Control's state
// directory, so the trusted-folders guard refuses it ("contains Mission Control's state directory").
const base = realpathSync(tempDir("mission-launcher-facts-"));
const work = join(base, "work");
const home = join(work, "guarded", "state");
mkdirSync(home, { recursive: true });
// Above the imports: `openDb` refuses a state dir this file did not name.
process.env.MISSION_HOME = home;
const fakeBin = (name: string): string => {
  const path = join(base, name);
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, 0o755);
  return path;
};
process.env.MISSION_CLAUDE_BIN = fakeBin("fake-claude");
process.env.MISSION_CODEX_BIN = fakeBin("fake-codex");

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const shared = await import("../src/shared/home-dispatch.ts");
const { getWorkflowPolicy, patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { NEARBY_REPOS_MAX } = await import("../src/server/home-dispatch/launcher-facts.ts");
const { effortPickerLevels } = await import("../src/shared/harness-capabilities.ts");

after(() => { closeDb(); rmSync(base, { recursive: true, force: true }); });

const registry = new Registry();
const workflows = new WorkflowManager(registry, new PersonaManager(registry).store);
const app = buildApp({ registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry), workflows });
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "content-type": "application/json" };
const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers, body: JSON.stringify(body) });

function git(path: string): string {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", path]);
  return realpathSync(path);
}
const alpha = git(join(work, "alpha"));
const beta = git(join(work, "beta"));
const gamma = git(join(work, "gamma"));
const guarded = git(join(work, "guarded"));
mkdirSync(join(alpha, "src"));
git(join(work, ".hidden"));
mkdirSync(join(work, "plain"));
// One level deep only: a checkout inside a plain folder is not listed.
git(join(work, "plain", "deep"));
const outside = join(base, "outside");
mkdirSync(outside);
const elsewhere = git(join(base, "elsewhere"));

async function register(sessionId: string, cwd: string): Promise<void> {
  const res = await post("/dispatch/sessions", {
    sessionId, harness: "claude", cwd, clientVersion: "1.0.0", source: "startup",
    entrypoint: "cli", interactive: true, beforeFirstPrompt: true, launcherDisabled: false,
  });
  assert.equal(res.status, 200);
}

beforeEach(async () => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
  openDb().exec("DELETE FROM home_dispatch_sessions");
  patchWorkflowPolicy({ autoTrustRepos: false, repoAllowlist: [beta], liveEnabled: true });
  await register("s1", alpha);
});

const nearby = async (cwd: string) => {
  const res = await post("/dispatch/launcher/repos", { sessionId: "s1", cwd });
  assert.equal(res.status, 200);
  return shared.HomeDispatchLauncherReposResponseSchema.parse(await res.json());
};

/* ------------------------------------------------------------------------ nearby repos */

test("inside a repository: it leads, then its sibling checkouts sorted, hidden and nested ones left out", async () => {
  const answer = await nearby(join(alpha, "src"));
  assert.equal(answer.current?.path, alpha);
  assert.equal(answer.current?.name, "alpha");
  assert.deepEqual(answer.nearby.map((r) => r.name), ["beta", "gamma", "guarded"], "the current repository is not repeated and `.hidden`, `plain` and `plain/deep` are absent");
  assert.equal(answer.truncated, false);
});

test("outside a repository: the git repositories directly inside the folder", async () => {
  const answer = await nearby(work);
  assert.equal(answer.current, null);
  assert.deepEqual(answer.nearby.map((r) => r.name), ["alpha", "beta", "gamma", "guarded"]);
  assert.deepEqual((await nearby(outside)).nearby, [], "an empty folder lists nothing");
});

test("each entry says whether it is trusted, and a guarded folder is marked with the reason and never trusted", async () => {
  patchWorkflowPolicy({ repoAllowlist: [beta, guarded] });
  const answer = await nearby(work);
  const byName = Object.fromEntries(answer.nearby.map((r) => [r.name, r]));
  assert.deepEqual([byName.alpha!.trusted, byName.beta!.trusted, byName.gamma!.trusted], [false, true, false]);
  assert.equal(byName.alpha!.refusal, null);
  assert.match(byName.guarded!.refusal ?? "", /Mission Control's state directory/);
  assert.equal(byName.guarded!.trusted, false, "an entry stored before the guard is still never offered as trusted");
});

test("the list is capped and says so", async () => {
  const many = join(base, "many");
  for (let i = 0; i < NEARBY_REPOS_MAX + 3; i++) git(join(many, "r" + String(i).padStart(3, "0")));
  const answer = await nearby(many);
  assert.equal(answer.nearby.length, NEARBY_REPOS_MAX);
  assert.equal(answer.truncated, true);
  assert.equal(answer.nearby[0]!.name, "r000");
});

test("a symlink to a checkout lists the checkout's own root, so a grant to it shows as trusted", async () => {
  const links = join(base, "links");
  mkdirSync(links);
  symlinkSync(gamma, join(links, "gamma-link"));
  patchWorkflowPolicy({ repoAllowlist: [] });
  assert.equal((await nearby(links)).nearby[0]!.trusted, false);
  assert.equal((await trust({ op: "grant-repo", repo: join(links, "gamma-link") })).status, 200);
  const [entry] = (await nearby(links)).nearby;
  assert.deepEqual({ name: entry!.name, path: entry!.path, trusted: entry!.trusted }, { name: "gamma-link", path: gamma, trusted: true });
});

test("a stale worktree, whose .git file points at a moved checkout, is not listed", async () => {
  const dir = join(base, "stale");
  git(join(dir, "good"));
  mkdirSync(join(dir, "moved"), { recursive: true });
  writeFileSync(join(dir, "moved", ".git"), "gitdir: " + join(base, "gone", ".git", "worktrees", "moved") + "\n");
  assert.deepEqual((await nearby(dir)).nearby.map((r) => r.name), ["good"]);
});

test("a session that is not a registered home session is refused, on every launcher route", async () => {
  for (const [path, body] of [
    ["/dispatch/launcher/repos", { cwd: work }],
    ["/dispatch/launcher/choices", { kind: "ship" }],
    ["/dispatch/launcher/trust", { op: "enable-live" }],
  ] as const) {
    assert.equal((await post(path, { sessionId: "ghost", ...body })).status, 403, path);
  }
});

/* ------------------------------------------------------------------------- choices */

const choicesFor = async (kind: string) => {
  const res = await post("/dispatch/launcher/choices", { sessionId: "s1", kind });
  assert.equal(res.status, 200);
  return shared.HomeDispatchLauncherChoicesResponseSchema.parse(await res.json());
};

test("effort levels per model are exactly what the run route accepts, and nothing else is accepted", async () => {
  patchWorkflowPolicy({ repoAllowlist: [alpha] });
  const choices = await choicesFor("ship");
  assert.ok(choices.agents.length >= 2, "both fake agent binaries resolve");
  for (const agent of choices.agents) {
    assert.ok(agent.models.length > 0, agent.label);
    for (const model of agent.models) {
      assert.deepEqual(model.efforts, [...effortPickerLevels(agent.value, model.id)]);
      for (const effort of model.efforts) {
        const res = await post("/dispatch/run", { repo: alpha, prompt: "x", kind: "ship", agent: agent.value, model: model.id, effort, workflowId: null, dryRun: true });
        assert.equal(res.status, 200, agent.value + " " + model.id + " " + effort);
      }
      const refused = await post("/dispatch/run", { repo: alpha, prompt: "x", kind: "ship", agent: agent.value, model: model.id, effort: "not-a-level", workflowId: null, dryRun: true });
      assert.equal(refused.status, 400);
    }
  }
});

test("a kind with no diff offers no After work, and the run route refuses one", async () => {
  const ship = await choicesFor("ship");
  assert.equal(ship.kindLabel, "ship");
  assert.equal(ship.afterWorkApplies, true);
  const scout = await choicesFor("scout");
  assert.equal(scout.afterWorkApplies, false);
  assert.deepEqual(scout.afterWork, []);
  const refused = await post("/dispatch/run", { repo: alpha, prompt: "x", kind: "scout", workflowId: "builtin-workflow:no-mistakes-review", dryRun: true });
  assert.equal(refused.status, 400, "the run route refuses what the launcher did not offer");
});

test("After work lists the default first, includes None, and needsLive matches what the run route requires", async () => {
  patchWorkflowPolicy({ repoAllowlist: [alpha], liveEnabled: false });
  const choices = await choicesFor("ship");
  assert.equal(choices.liveEnabled, false);
  assert.equal(choices.afterWork[0]!.default, true);
  assert.equal(choices.afterWork.filter((c) => c.default).length, 1);
  assert.ok(choices.afterWork.some((c) => c.value === null && c.label === "None"));
  assert.ok(choices.afterWork.some((c) => c.needsLive) && choices.afterWork.some((c) => !c.needsLive), "the fixture needs both kinds of choice");
  for (const choice of choices.afterWork) {
    const res = await post("/dispatch/run", { repo: alpha, prompt: "x", kind: "ship", workflowId: choice.value, dryRun: true });
    const body = (await res.json()) as { fix?: string };
    // With Live delivery off, a run is refused for it exactly when the launcher said it needs it.
    assert.equal(body.fix === "workflow-live-delivery", choice.needsLive, choice.label + ": " + res.status + " " + JSON.stringify(body));
  }
  patchWorkflowPolicy({ liveEnabled: true });
  assert.equal((await choicesFor("ship")).liveEnabled, true);
});

test("a kind a run does not start from here is refused by the choices route and by the run route alike", async () => {
  const choices = await post("/dispatch/launcher/choices", { sessionId: "s1", kind: "pipeline" });
  assert.equal(choices.status, 400);
  const refusal = ((await choices.json()) as { error: string }).error;
  assert.ok(refusal.length > 0);
  const run = await post("/dispatch/run", { repo: alpha, prompt: "x", kind: "pipeline", dryRun: true });
  assert.equal(run.status, 400);
  assert.equal(((await run.json()) as { error: string }).error, refusal, "one sentence for both routes");
});

test("a default workflow that is not published leads as an unavailable choice that needs no Live delivery", async () => {
  patchWorkflowPolicy({ repoAllowlist: [alpha], kindWorkflowDefaults: { ship: "builtin-workflow:does-not-exist" } });
  try {
    const choices = await choicesFor("ship");
    const first = choices.afterWork[0]!;
    assert.deepEqual(
      { value: first.value, label: first.label, default: first.default, needsLive: first.needsLive },
      { value: "builtin-workflow:does-not-exist", label: "Unavailable workflow", default: true, needsLive: false },
    );
    assert.equal(choices.afterWork.filter((c) => c.default).length, 1);
    // The run route names the same default the same way when none is chosen.
    const run = await post("/dispatch/run", { repo: alpha, prompt: "x", kind: "ship", dryRun: true });
    const body = (await run.json()) as { plan?: { afterWork: { value: string | null; label: string; default: boolean } }; error?: string };
    if (run.status === 200) assert.deepEqual(body.plan!.afterWork, { value: "builtin-workflow:does-not-exist", label: "Unavailable workflow", default: true });
    else assert.ok(body.error, "a refusal carries the daemon's sentence");
  } finally {
    patchWorkflowPolicy({ kindWorkflowDefaults: {} });
  }
});

/* ---------------------------------------------------------------------------- trust */

const trust = (body: Record<string, unknown>) => post("/dispatch/launcher/trust", { sessionId: "s1", ...body });

test("a repo-only grant trusts the repository and leaves Live delivery exactly as it was, on or off", async () => {
  for (const liveEnabled of [false, true]) {
    patchWorkflowPolicy({ repoAllowlist: [], liveEnabled });
    const res = await trust({ op: "grant-repo", repo: join(gamma, "..", "gamma") });
    assert.equal(res.status, 200);
    const answer = shared.HomeDispatchLauncherTrustResponseSchema.parse(await res.json());
    assert.deepEqual(answer, { liveEnabled, repoTrusted: true, repoChanged: true, liveChanged: false });
    assert.deepEqual(getWorkflowPolicy().repoAllowlist, [gamma]);
    assert.equal(getWorkflowPolicy().liveEnabled, liveEnabled);
  }
});

test("a repeat grant changes nothing, and a grant is applied to the allowlist as it stands", async () => {
  patchWorkflowPolicy({ repoAllowlist: [beta] });
  assert.equal(shared.HomeDispatchLauncherTrustResponseSchema.parse(await (await trust({ op: "grant-repo", repo: gamma })).json()).repoChanged, true);
  patchWorkflowPolicy({ repoAllowlist: [...getWorkflowPolicy().repoAllowlist, elsewhere] });
  const again = shared.HomeDispatchLauncherTrustResponseSchema.parse(await (await trust({ op: "grant-repo", repo: gamma })).json());
  assert.equal(again.repoChanged, false);
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, [beta, gamma, elsewhere], "entries added in between are kept");
});

test("a guarded folder is refused with the guard's reason and nothing is written", async () => {
  patchWorkflowPolicy({ repoAllowlist: [], liveEnabled: false });
  const res = await trust({ op: "grant-repo", repo: guarded });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { error: string; code: string };
  assert.equal(body.code, "guarded");
  assert.match(body.error, /Mission Control's state directory/);
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, []);
  assert.equal(getWorkflowPolicy().liveEnabled, false);
});

test("a folder that is not a repository is refused", async () => {
  const res = await trust({ op: "grant-repo", repo: outside });
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { code: string }).code, "not-a-repo");
});

test("Live enable turns Live delivery on and changes nothing else; a second call changes nothing", async () => {
  patchWorkflowPolicy({ repoAllowlist: [beta], liveEnabled: false });
  const before = getWorkflowPolicy();
  const first = shared.HomeDispatchLauncherTrustResponseSchema.parse(await (await trust({ op: "enable-live" })).json());
  assert.deepEqual(first, { liveEnabled: true, repoTrusted: null, repoChanged: false, liveChanged: true });
  assert.deepEqual({ ...getWorkflowPolicy(), liveEnabled: false }, { ...before, liveEnabled: false }, "no other policy field moved");
  const second = shared.HomeDispatchLauncherTrustResponseSchema.parse(await (await trust({ op: "enable-live" })).json());
  assert.equal(second.liveChanged, false);
});

test("a trust request must name its op, and the launcher routes answer 404 with the flag off", async () => {
  assert.equal((await trust({ op: "grant-repo" })).status, 400, "a grant without a repository");
  assert.equal((await trust({ op: "revoke", repo: beta })).status, 400, "the launcher never revokes");
  flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: false });
  assert.equal((await trust({ op: "enable-live" })).status, 404);
});
