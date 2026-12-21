/**
 * End-to-end workflow regression for GitHub issue #2361:
 *
 * Exercises the real production boundaries without spending model tokens:
 * - Real `SdkSupervisor` launch, stop, and startup `restore()` using a scripted Claude SDK driver
 *   fixture (`HARNESSES.claude.sdk`) while `setSessionBundleSessions(null)` defers global cleanup.
 * - Real startup skills reconciliation (`reconcileSkills`) cleaning up global symlinks, copying
 *   skills into the live SDK bundle, and bumping `generation` / `generationAt` past `startedAt`.
 * - Real live mid-session skill toggle (`applySkillsConfig`) bumping `generation` / `generationAt`
 *   again while the same SDK session remains live.
 * - Real skills reloader (`pendingReloads`, `reloadTargets`, `reloadOne` with default `injectPrompt`
 *   and `setSkillsAck`) verifying no `/reload-skills` command and no `skills_acks` rollback row.
 * - Real `WorkflowManager` using unmocked `requiredSkillCommand` and real
 *   `runtimePromptInjector(supervisor)` delivering the Pull Request session action directly into
 *   the fake Claude SDK driver's `send()` handler without a reload command or second restart.
 * - Terminal contrast verifying a Claude terminal session still blocks with
 *   `required_skill_unavailable` ("Wait for Claude Code to reload its skills") until acked.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type {
  LaunchedSdkSession,
  SdkEvent,
  SdkLaunchOptions,
  SdkTurn,
} from "../src/server/harness/types.ts";
import type { LlmRunner } from "../src/shared/llm.ts";
import type { Session } from "../src/shared/types.ts";
import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-issue-2361-e2e-");
const repoDir = join(home, "repo");
const claudeGlobal = join(home, "claude-skills");
const codexGlobal = join(home, "codex-skills");
const piGlobal = join(home, "pi-skills");
const geminiGlobal = join(home, "gemini-skills");
mkdirSync(repoDir, { recursive: true });
for (const dir of [claudeGlobal, codexGlobal, piGlobal, geminiGlobal]) {
  mkdirSync(dir, { recursive: true });
}

process.env.MISSION_HOME = home;
process.env.CLAUDE_SKILLS_DIR = claudeGlobal;
process.env.CODEX_SKILLS_DIR = codexGlobal;
process.env.PI_SKILLS_DIR = piGlobal;
process.env.GEMINI_SKILLS_DIR = geminiGlobal;
process.env.FLEET_SKILLS_DIR = join(process.cwd(), "skills");

const { closeDb, getSkillsAcks, openDb, setSkillsAck } = await import("../src/server/db.ts");
const { PULL_REQUEST_SKILL, RETRO_SKILL, missionSkillDirName } = await import("../src/shared/skills.ts");
const { PULL_REQUEST_WRITING_FLAG_ID, SESSION_SCOPED_SKILLS_FLAG_ID } = await import(
  "../src/shared/feature-flag-registry.ts"
);
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { HARNESSES } = await import("../src/server/harness/index.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { runtimePromptInjector } = await import("../src/server/sdk/deliver.ts");
const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
const {
  applySkillsConfig,
  getSkillsDeliveryConfig,
  reconcileSkills,
  setSkillsConfig,
} = await import("../src/server/skills/config.ts");
const { pendingReloads, reloadOne, reloadTargets } = await import("../src/server/skills/reload.ts");
const {
  resetSessionBundleState,
  sessionBundleFor,
  setSessionBundleLiveness,
  setSessionBundleSessions,
} = await import("../src/server/skills/session-bundle.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { SessionActionManager } = await import("../src/server/workflows/session-actions.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { fallbackWorkflowContext } = await import("../src/server/workflows/context.ts");

after(() => {
  resetSessionBundleState();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

openDb();
setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repoDir] });
applyFeatureFlagIntent({ kind: "flag", id: SESSION_SCOPED_SKILLS_FLAG_ID, enabled: true });
// Keep PR-draft preflight off so delivery exercises requiredSkillCommand directly.
applyFeatureFlagIntent({ kind: "flag", id: PULL_REQUEST_WRITING_FLAG_ID, enabled: false });

type FakeHandle = LaunchedSdkSession & {
  push: (e: SdkEvent) => void;
  end: () => void;
  stopped: boolean;
  sent: SdkTurn[];
};

function fakeHandle(): FakeHandle {
  const queued: SdkEvent[] = [];
  const sent: SdkTurn[] = [];
  let waiting: ((r: IteratorResult<SdkEvent>) => void) | null = null;
  let ended = false;
  const push = (e: SdkEvent): void => {
    const w = waiting;
    if (w) {
      waiting = null;
      w({ value: e, done: false });
      return;
    }
    queued.push(e);
  };
  const end = (): void => {
    ended = true;
    const w = waiting;
    if (w) {
      waiting = null;
      w({ value: undefined as never, done: true });
    }
  };
  const handle: FakeHandle = {
    acceptedPromptFingerprint: null,
    push,
    end,
    sent,
    stopped: false,
    events: {
      async *[Symbol.asyncIterator](): AsyncGenerator<SdkEvent> {
        for (;;) {
          const next = queued.shift();
          if (next) {
            yield next;
            continue;
          }
          if (ended) return;
          const m = await new Promise<IteratorResult<SdkEvent>>((r) => (waiting = r));
          if (m.done) return;
          yield m.value;
        }
      },
    },
    async send(turn: SdkTurn) {
      sent.push(turn);
      return "started" as const;
    },
    async sendIfIdle(turn: SdkTurn) {
      sent.push(turn);
      return "started" as const;
    },
    async interrupt() {},
    async answer() {},
    setPermissionMode: null,
    setEffort: null,
    setModel: null,
    clearContext: null,
    async stop() {
      handle.stopped = true;
      push({ kind: "exited", reason: "stopped", resumable: true });
      end();
    },
  };
  return handle;
}

function withFakeClaudeDriver(
  launch: (opts: SdkLaunchOptions) => Promise<LaunchedSdkSession>,
): { restore: () => void; calls: SdkLaunchOptions[] } {
  const calls: SdkLaunchOptions[] = [];
  const real = HARNESSES.claude.sdk;
  HARNESSES.claude.sdk = {
    answersRequests: true,
    launch: (opts) => {
      calls.push(opts);
      return launch(opts);
    },
  };
  return { restore: () => (HARNESSES.claude.sdk = real), calls };
}

const PASSING_RUNNER: LlmRunner = {
  id: "claude",
  label: "fake",
  runInThread: null,
  structuredOutput: null,
  sandbox: null,
  price: () => null,
  litter: null,
  killLiveRuns() {},
  async run() {
    return JSON.stringify({
      verdict: "pass",
      summary: "Looks right.",
      approvalDetails: { reason: "Verified.", evidence: [] },
      confidence: 1,
    });
  },
};

async function waitFor(check: () => boolean, message: string | (() => string)): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(typeof message === "function" ? message() : message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function createWorkflowHarness(
  registry: InstanceType<typeof Registry>,
  inject: NonNullable<ConstructorParameters<typeof WorkflowManager>[2]>["inject"],
) {
  const personas = new PersonaManager(registry);
  const store = personas.store;
  const actions = new SessionActionManager(registry, store);
  let diffSeq = 0;

  // Do NOT pass `requireSkill`: WorkflowManager uses the real production `requiredSkillCommand`.
  const manager = new WorkflowManager(registry, store, {
    inject,
    recordInjection: (() => {}) as never,
    readPostReviewRepairEvidence: async () => null,
    resolveGitHubOrigin: async () => "owner/repo",
    publicationCheckoutRevision: () => "b".repeat(40),
    assessPullRequestDraft: async () => ({
      kind: "ok",
      value: { verdict: "pass", summary: "OK" },
    }),
    readRepositoryHead: async () => ({
      repositoryId: repoDir,
      root: repoDir,
      branch: "feature/issue-2361",
      headOid: "a".repeat(40),
      headCommittedAt: null,
    }),
    readUnchangedRepository: async () => null,
    readPublishedCheckout: async () => ({
      treeOid: "b".repeat(40),
      headOid: "a".repeat(40),
      publicationTreeOid: "b".repeat(40),
      unpublishedPaths: [],
    }),
    capturePullRequestCandidateCheckout: async () => ({
      headOid: "a".repeat(40),
      treeOid: "b".repeat(40),
    }),
    resolveCommit: async () => "a".repeat(40),
    resolveCommitTree: async () => "b".repeat(40),
    readRepositoryId: async (root) => root,
    adoptedPullRequests: () => [],
    readContextRaw: async (_registry, binding) => {
      const fingerprint = `diff-2361-${++diffSeq}`;
      const raw = {
        primaryGoal: { rawPrompt: "Fix issue 2361", refined: null, sourceNoteKey: binding.noteKey },
        humanDecisions: [],
        priorPersonaFeedback: [],
        session: { agent: "claude" as const, name: "worker", cwd: binding.sessionCwd, branch: "feature/issue-2361" },
        evidence: {
          headSha: "a".repeat(40),
          contentTreeOid: "b".repeat(40),
          diffFingerprint: fingerprint,
          diff: `diff --git a/x b/x\n# ${fingerprint}`,
          diffTruncated: false,
          workingTreeDirty: false,
          workingTreeStatus: [],
          workingTreeStatusTruncated: false,
          transcript: [],
          transcriptAnchor: 1,
          transcriptTruncated: false,
          standards: [],
          standardsTruncated: false,
        },
      };
      return {
        raw,
        context: fallbackWorkflowContext(raw, null),
        boundary: {
          noteKey: binding.noteKey,
          sessionId: binding.sessionId!,
          headSha: "a".repeat(40),
          transcriptPath: null,
          transcriptSize: 0,
          repositoryFingerprint: "repo-2361",
        },
      };
    },
    boundaryChanged: async () => false,
    compactContext: async (raw) => fallbackWorkflowContext(raw, null),
    engine: {
      runnerFor: () => PASSING_RUNNER,
      resolveExecution: () => ({
        runner: { id: "claude", source: "config", unknown: null },
        model: { id: "fake", source: "config" },
      }),
    },
  });

  const reviewer = personas.create({
    name: `reviewer-2361-${Math.random().toString(36).slice(2, 8)}`,
    description: "",
    guidanceMarkdown: "# Review",
    runner: "claude",
    model: "fake",
  });
  assert.equal(reviewer.ok, true);
  const prAction = actions.create({
    name: `pull-request-2361-${Math.random().toString(36).slice(2, 8)}`,
    description: "",
    promptMarkdown: "Open the pull request for this branch.",
    requiredSkillId: PULL_REQUEST_SKILL,
    completion: { kind: "pull_request" },
  });
  assert.equal(prAction.ok, true);
  const workflow = manager.create({
    name: `Issue 2361 workflow ${Math.random().toString(36).slice(2, 8)}`,
    description: "",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "review", kind: "persona", personaId: reviewer.ok ? reviewer.persona.id : "", position: { x: 150, y: 0 } },
        { id: "pull-request", kind: "session_action", sessionActionId: prAction.ok ? prAction.action.id : "", position: { x: 300, y: 0 } },
        { id: "end", kind: "end", outcome: "Approved", position: { x: 450, y: 0 } },
      ],
      edges: [
        { id: "e-start", source: "session", sourcePort: "submitted", target: "review", targetPort: "activate" },
        { id: "e-fail", source: "review", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        { id: "e-pr", source: "review", sourcePort: "pass", target: "pull-request", targetPort: "activate" },
        { id: "e-end", source: "pull-request", sourcePort: "complete", target: "end", targetPort: "terminal" },
      ],
    } as never,
    completionPolicy: { kind: "none" },
    evidenceReadinessPolicy: "off",
    resumptionPolicy: "manual",
    bindingDefaults: { triggerMode: "manual", deliveryMode: "live", maxRepairRounds: 4 },
  });
  assert.equal(workflow.ok, true);
  const published = manager.publish(workflow.ok ? workflow.workflow.id : "", 1);
  assert.equal(published.ok, true);
  const versionId = published.ok ? published.version.id : "";

  return { manager, store, versionId };
}

test("issue #2361: real startup reconcileSkills and live applySkillsConfig deliver Pull Request actions through runtimePromptInjector to a restored Claude SDK driver", async (t) => {
  const initialHandle = fakeHandle();
  const restoredHandle = fakeHandle();
  const handles = [initialHandle, restoredHandle];
  const fakeDriver = withFakeClaudeDriver(async () => handles.shift()!);
  t.after(fakeDriver.restore);

  // 1. Pre-update state: Skills enabled with global links present (prior to session-scoped cleanup),
  //    and a live Claude SDK session running and suspended across daemon restart.
  setSkillsConfig({
    enabled: true,
    globalInstall: false,
    skills: { [PULL_REQUEST_SKILL]: true, [RETRO_SKILL]: true },
  });
  const globalPrLink = join(claudeGlobal, missionSkillDirName(PULL_REQUEST_SKILL));
  symlinkSync(join(process.cwd(), "skills", PULL_REQUEST_SKILL), globalPrLink, "dir");

  const initialRegistry = new Registry();
  setSessionBundleLiveness((id) => initialRegistry.getSession(id) !== undefined);
  setSessionBundleSessions(null);
  const initialSupervisor = new SdkSupervisor(initialRegistry, MISSION_TEST_MCP_DEPS);
  const started = await initialSupervisor.start({
    agent: "claude",
    name: "issue-2361-sdk",
    cwd: repoDir,
    prompt: "implement fix",
    model: null,
    effort: null,
    permissionMode: null,
    mcp: null,
    taskId: null,
  });
  const sdkId = started.id;
  initialHandle.push({
    kind: "bound",
    agentSessionId: "claude-sdk-conv-2361",
    transcriptPath: null,
    modelId: "claude-sonnet-4-6",
    pid: null,
  });
  initialHandle.push({ kind: "state", state: "idle", activity: null });
  await waitFor(
    () => initialRegistry.getSession(sdkId)?.agentSessionId === "claude-sdk-conv-2361",
    "initial SDK session did not bind before restart",
  );
  await initialSupervisor.stopAll();

  // 2. Daemon update restart: `setSessionBundleSessions(null)` defers global-link cleanup while
  //    `SdkSupervisor.restore()` restores the Claude SDK session with `startedAt = T_RESTORE`.
  const registry = new Registry();
  setSessionBundleLiveness((id) => registry.getSession(id) !== undefined);
  setSessionBundleSessions(null);
  const restoredSupervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  t.after(() => restoredSupervisor.stopAll());

  await restoredSupervisor.restore();
  assert.equal(fakeDriver.calls[1]?.resume, "claude-sdk-conv-2361");
  assert.ok(
    fakeDriver.calls[1]?.sessionSkillsDir,
    "restored SDK driver received its session-scoped skills folder",
  );
  assert.equal(
    fakeDriver.calls[1]?.sessionSkillsDir,
    fakeDriver.calls[0]?.sessionSkillsDir,
    "restore reuses the same session-scoped skills folder",
  );
  restoredHandle.push({
    kind: "bound",
    agentSessionId: "claude-sdk-conv-2361",
    transcriptPath: null,
    modelId: "claude-sonnet-4-6",
    pid: null,
  });
  restoredHandle.push({ kind: "state", state: "idle", activity: null });
  await waitFor(
    () => registry.getSession(sdkId)?.state === "idle",
    "restored SDK session did not reach idle",
  );
  const sdkSession = registry.getSession(sdkId)!;
  assert.equal(sdkSession.runtime, "sdk");
  assert.equal(sdkSession.hooksSeen, true);
  assert.ok(sdkSession.startedAt !== null, "restored SDK session records startedAt");
  assert.equal(existsSync(globalPrLink), true, "global link still exists while cleanup is deferred");

  // 3. Discovery completes and real `reconcileSkills` runs ~33s later (exact src/server/index.ts path):
  //    global links are cleaned up, skills are copied into the live SDK bundle, and generation bumps
  //    with `generationAt > sdkSession.startedAt`.
  registry.applyDiscovery([]);
  setSessionBundleSessions(() => registry.sessionList());
  const genBeforeReconcile = getSkillsDeliveryConfig().generation;
  const reconcileAt = Math.max(Date.now(), sdkSession.startedAt + 33_000);
  const reconciled = reconcileSkills(reconcileAt);

  assert.equal(reconciled.changed, true, "startup reconcileSkills moved global links into live bundle");
  assert.ok(reconciled.config.generation > genBeforeReconcile, "reconcileSkills bumped generation");
  assert.equal(reconciled.config.generationAt, reconcileAt);
  assert.ok(reconciled.config.generationAt > sdkSession.startedAt, "generationAt is newer than restored startedAt");
  assert.equal(existsSync(globalPrLink), false, "global pull-request symlink was removed by startup reconcile");
  assert.ok(
    sessionBundleFor(sdkSession)?.skills.includes(PULL_REQUEST_SKILL),
    "live SDK bundle now carries pull-request after startup reconcile",
  );

  // Reloader must not count, select, or ack-then-rollback the SDK session, and sends no `/reload-skills`.
  const cfgAfterReconcile = getSkillsDeliveryConfig();
  assert.equal(pendingReloads([sdkSession], getSkillsAcks(), cfgAfterReconcile), 0);
  assert.deepEqual(reloadTargets([sdkSession], getSkillsAcks(), cfgAfterReconcile, reconcileAt + 60_000), []);
  assert.equal(await reloadOne(sdkSession, cfgAfterReconcile.generation, 0), false);
  assert.equal(getSkillsAcks().has(noteKeyFor(sdkSession)), false, "no generation-0 rollback row written");
  assert.equal(
    restoredHandle.sent.some((turn) => turn.text.includes("/reload-skills")),
    false,
    "no /reload-skills sent to SDK driver",
  );
  const sentBeforePr = restoredHandle.sent.length;

  // 4. Real `WorkflowManager` wired with real `runtimePromptInjector(restoredSupervisor)` delivers the
  //    Pull Request session action straight to the restored Claude SDK driver without a reload or restart.
  const { manager, store, versionId } = createWorkflowHarness(
    registry,
    runtimePromptInjector(restoredSupervisor),
  );
  try {
    manager.start();

    const binding1 = manager.createBinding({ workflowVersionId: versionId, sessionId: sdkId });
    assert.equal(binding1.ok, true);
    const submit1 = await manager.submit(binding1.ok ? binding1.value.id : "", { requestId: "submit-sdk-reconcile" });
    assert.equal(submit1.ok, true, JSON.stringify(submit1));
    const runId1 = submit1.ok ? submit1.value.run.id : "";

    await waitFor(
      () => store.listDeliveries(runId1).some((d) => d.kind === "session_action" && d.state === "delivered"),
      () => `Post-reconcile PR action not delivered: run=${JSON.stringify(store.getRun(runId1))} events=${JSON.stringify(store.listEvents(runId1).map((e) => ({ kind: e.kind, payload: e.payload })))}`,
    );
    const run1 = store.getRun(runId1)!;
    assert.notEqual(run1.status, "blocked");
    assert.notEqual(run1.currentPhase, "session_action_blocked");
    const prTurnsAfterReconcile = restoredHandle.sent.slice(sentBeforePr);
    assert.equal(prTurnsAfterReconcile.length, 1);
    assert.match(prTurnsAfterReconcile[0]!.text, /^\/pull-request\n/);
    assert.equal(
      restoredHandle.sent.some((turn) => turn.text.includes("/reload-skills")),
      false,
      "no /reload-skills turn was ever sent to the Claude SDK driver",
    );

    // 5. Live mid-session skill toggle via real `applySkillsConfig` bumps generation again while the
    //    same SDK session is still running; a second Pull Request action delivers through the SDK
    //    driver with no reload command and no daemon restart.
    restoredHandle.push({ kind: "state", state: "idle", activity: null });
    await waitFor(() => registry.getSession(sdkId)?.state === "idle", "SDK session did not return to idle");
    const toggleAt = reconcileAt + 120_000;
    const toggled = applySkillsConfig({ skills: { [RETRO_SKILL]: false } }, toggleAt);
    assert.deepEqual(toggled.refused, [], "live applySkillsConfig succeeded");
    assert.ok(toggled.config.generation > reconciled.config.generation, "live toggle bumped generation again");
    assert.equal(toggled.config.generationAt, toggleAt);
    assert.equal(
      sessionBundleFor(sdkSession)?.skills.includes(RETRO_SKILL),
      false,
      "live SDK bundle dropped the toggled-off retro skill",
    );
    assert.equal(
      sessionBundleFor(sdkSession)?.skills.includes(PULL_REQUEST_SKILL),
      true,
      "live SDK bundle still holds pull-request",
    );
    assert.equal(pendingReloads([registry.getSession(sdkId)!], getSkillsAcks(), toggled.config), 0);
    assert.equal(await reloadOne(registry.getSession(sdkId)!, toggled.config.generation, 0), false);
    assert.equal(getSkillsAcks().has(noteKeyFor(sdkSession)), false);

    const cancelled = manager.cancel(runId1, "cancel-before-toggle-run");
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    const submit2 = await manager.submit(binding1.ok ? binding1.value.id : "", { requestId: "submit-sdk-after-toggle" });
    assert.equal(submit2.ok, true, JSON.stringify(submit2));
    const runId2 = submit2.ok ? submit2.value.run.id : "";
    await waitFor(
      () => store.listDeliveries(runId2).some((d) => d.kind === "session_action" && d.state === "delivered"),
      () => `Post-toggle PR action not delivered: run=${JSON.stringify(store.getRun(runId2))} deliveries=${JSON.stringify(store.listDeliveries(runId2))}`,
    );
    const run2 = store.getRun(runId2)!;
    assert.notEqual(run2.status, "blocked");
    assert.notEqual(run2.currentPhase, "session_action_blocked");
    const prTurnsAfterToggle = restoredHandle.sent.slice(sentBeforePr);
    assert.equal(prTurnsAfterToggle.length, 2);
    assert.match(prTurnsAfterToggle[1]!.text, /^\/pull-request\n/);
    assert.equal(
      restoredHandle.sent.some((turn) => turn.text.includes("/reload-skills")),
      false,
      "still no /reload-skills turn after mid-session skill toggle",
    );
  } finally {
    await manager.stop();
  }
});

test("issue #2361 contrast: a live Claude terminal session still blocks on reload after reconcile until acked, then delivers", async () => {
  const registry = new Registry();
  setSessionBundleLiveness((id) => registry.getSession(id) !== undefined);
  setSessionBundleSessions(() => registry.sessionList());

  // Establish global skill installation and a real generation bump within this test so it
  // passes when run alone or reordered.
  const globalPrLink = join(claudeGlobal, missionSkillDirName(PULL_REQUEST_SKILL));
  rmSync(globalPrLink, { recursive: true, force: true });
  const synced = applySkillsConfig({
    enabled: true,
    globalInstall: true,
    skills: { [PULL_REQUEST_SKILL]: true },
  }, Date.now() + 60_000);
  assert.deepEqual(synced.refused, [], "terminal skills sync succeeded");
  assert.equal(synced.changed, true, "creating the global pull-request link advanced generation");
  const cfg = synced.config;
  assert.ok(cfg.generation > 0, "generation is above 0 from live skills reconciliation");
  assert.equal(existsSync(globalPrLink), true, "global pull-request symlink is installed");

  const termStartedAt = cfg.generationAt - 30_000;
  const termId = "proc:ttys2361:2361:2000";
  const discovered: DiscoveredSession = {
    syntheticId: termId,
    agent: "claude",
    name: "issue-2361-terminal",
    nameSource: "process",
    cwd: repoDir,
    gitBranch: "feature/issue-2361",
    gitRoot: repoDir,
    repoRoot: repoDir,
    pid: 2361,
    tty: "ttys2361",
    terminals: [mkMuxHandle({ paneId: "%2361" })],
    startedAt: termStartedAt,
  } as DiscoveredSession;
  registry.applyDiscovery([discovered]);
  registry.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: "claude-term-conv-2361",
    cwd: repoDir,
    transcriptPath: null,
    env: { tmuxPane: "%2361" },
    prCreated: false,
    ts: termStartedAt,
  });

  const termSession = registry.getSession(termId)!;
  assert.equal(termSession.runtime, "terminal");
  assert.equal(pendingReloads([termSession], getSkillsAcks(), cfg), 1);
  assert.deepEqual(
    reloadTargets([termSession], getSkillsAcks(), cfg, cfg.generationAt + 60_000).map((s) => s.id),
    [termId],
  );

  const injected: Array<{ sessionId: string; payload: string }> = [];
  const { manager, store, versionId } = createWorkflowHarness(
    registry,
    (async (session: Session, payload: string) => {
      injected.push({ sessionId: session.id, payload });
      return { ok: true, pasted: true, submitVerified: true };
    }) as never,
  );
  try {
    manager.start();

    const termBinding = manager.createBinding({ workflowVersionId: versionId, sessionId: termId });
    assert.equal(termBinding.ok, true);
    const termSubmit = await manager.submit(termBinding.ok ? termBinding.value.id : "", { requestId: "submit-term-2361" });
    assert.equal(termSubmit.ok, true, JSON.stringify(termSubmit));
    const termRunId = termSubmit.ok ? termSubmit.value.run.id : "";

    await waitFor(
      () => store.getRun(termRunId)?.currentPhase === "session_action_blocked",
      "terminal session without skills ack did not block at session_action_blocked",
    );
    const blockedRun = store.getRun(termRunId)!;
    assert.equal(blockedRun.status, "blocked");
    const blockedAttempt = store.listSubmissions(termRunId)
      .flatMap((s) => store.listAttempts(s.id))
      .find((a) => a.nodeId === "pull-request");
    const blockedOutput = blockedAttempt?.output as { blocked?: { code: string; detail: string } } | null;
    assert.equal(blockedOutput?.blocked?.code, "required_skill_unavailable");
    assert.match(blockedOutput?.blocked?.detail ?? "", /Wait for Claude Code to reload its skills/);
    assert.match(blockedAttempt?.error ?? "", /required_skill_unavailable: Wait for Claude Code to reload its skills/);
    assert.equal(injected.length, 0);

    // Once the terminal session reloads and records the current generation, resubmitting delivers cleanly.
    setSkillsAck(noteKeyFor(termSession), cfg.generation);
    const termRetry = await manager.resubmit(termRunId, { requestId: "resubmit-term-2361" });
    assert.equal(termRetry.ok, true, JSON.stringify(termRetry));
    await waitFor(
      () => store.listDeliveries(termRunId).some((d) => d.kind === "session_action" && d.state === "delivered"),
      "terminal Pull Request action did not deliver after acknowledging current generation",
    );
    assert.equal(injected.length, 1);
    assert.equal(injected[0]!.sessionId, termId);
    assert.match(injected[0]!.payload, /^\/pull-request\n/);
  } finally {
    await manager.stop();
  }
});
