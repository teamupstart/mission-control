import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { basename, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tempDir } from "./temp-root.mjs";

// Regression coverage for issue #2736:
// 1. Live session runtime files live under `<state>/runtime/` rather than `$TMPDIR`.
// 2. When `MISSION_API_TOKEN_FILE` cannot be read, the MCP bridge reports the missing/unreadable
//    file explicitly instead of sending an empty `x-harness-token` and returning a silent 401.
// 3. Discovery restores a missing `loopback-token` for a live session (current or legacy `$TMPDIR`
//    home) so the already-running MCP process recovers immediately without restarting the session.
// 4. `maintainScoutSessionCredentials` restores deleted session capability files for live sessions,
//    including legacy `$TMPDIR` capability paths for pre-upgrade sessions.

const root = tempDir("mission-loopback-resilience-");
const state = join(root, "state");
mkdirSync(state, { recursive: true, mode: 0o700 });
const DAEMON_TOKEN = "resilience-daemon-token-abc123";
writeFileSync(join(state, "token"), `${DAEMON_TOKEN}\n`, { mode: 0o600 });
process.env.MISSION_HOME = state;

const daemonRequests: Array<{ url: string; token: string | undefined }> = [];
const daemon = createServer((req: IncomingMessage, res) => {
  req.resume();
  req.on("end", () => {
    const token = req.headers["x-harness-token"] as string | undefined;
    daemonRequests.push({ url: req.url ?? "", token });
    if (token !== DAEMON_TOKEN) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tasks: [] }));
  });
});

let daemonPort = 0;
before(async () => {
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  const address = daemon.address();
  assert.ok(address && typeof address !== "string");
  daemonPort = address.port;
  process.env.MISSION_PORT = String(daemonPort);
});

after(async () => {
  await new Promise<void>((resolve) => daemon.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

test("MCP server reports missing token file clearly and recovers immediately once discovery restores it", async () => {
  const { openDb } = await import("../src/server/db.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { agentSubprocessEnv, cleanupAgentSubprocessEnv } = await import("../src/server/agent-subprocess-env.ts");
  const { MISSION_API_TOKEN_FILE_ENV } = await import("../src/shared/harness-runtime.mjs");

  openDb();
  const registry = new Registry();
  const childEnv = agentSubprocessEnv({}, { loopbackAccess: true });
  const stateHome = childEnv.MISSION_HOME!;
  const tokenFile = childEnv[MISSION_API_TOKEN_FILE_ENV]!;
  assert.ok(stateHome.startsWith(join(state, "runtime", "agent-state", "session-")));

  const client = new Client({ name: "loopback-resilience-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
      env: {
        ...process.env,
        ...childEnv,
        MISSION_PORT: String(daemonPort),
      } as Record<string, string>,
      stderr: "pipe",
    }));

    // Baseline: tool succeeds with the provisioned loopback-token.
    const baseline = await client.callTool({ name: "list_tasks", arguments: {} });
    assert.equal(Boolean(baseline.isError), false);
    const countAfterBaseline = daemonRequests.length;
    assert.ok(countAfterBaseline >= 1, "baseline tool call reached the daemon");
    for (const req of daemonRequests) assert.equal(req.token, DAEMON_TOKEN);

    // Simulate OS cleanup deleting `loopback-token` out from under the running session.
    rmSync(tokenFile);
    assert.equal(existsSync(tokenFile), false);

    // Tool call fails locally with a clear error naming the missing token file, and sends no
    // empty-token request to the daemon.
    const failed = await client.callTool({ name: "list_tasks", arguments: {} });
    const failedText = (failed.content as Array<{ type: string; text: string }>).map((c) => c.text).join("\n");
    assert.equal(Boolean(failed.isError), true);
    assert.match(failedText, /token file is missing/i);
    assert.ok(failedText.includes(tokenFile), `expected error to name ${tokenFile}, got: ${failedText}`);
    assert.equal(daemonRequests.length, countAfterBaseline, "no empty-token HTTP request should be sent to the daemon");

    // Discovery observes the live terminal session and restores its missing loopback-token.
    registry.applyDiscovery([
      {
        syntheticId: "proc:ttys9:99001:1000",
        agent: "claude",
        name: "resilience-session",
        nameSource: "process",
        cwd: root,
        gitBranch: null,
        gitRoot: null,
        repoRoot: null,
        pid: 99001,
        tty: "ttys9",
        terminals: [],
        startedAt: 1000,
        missionLaunched: true,
        missionLaunchHome: stateHome,
      },
    ]);
    assert.equal(existsSync(tokenFile), true, "discovery restored the missing loopback-token");
    assert.equal(readFileSync(tokenFile, "utf8").trim(), DAEMON_TOKEN);

    // The already-running MCP process immediately succeeds again with no restart.
    const recovered = await client.callTool({ name: "list_tasks", arguments: {} });
    assert.equal(Boolean(recovered.isError), false);
    assert.ok(daemonRequests.length > countAfterBaseline, "recovered tool call reached the daemon");
    for (const req of daemonRequests) assert.equal(req.token, DAEMON_TOKEN);
  } finally {
    await client.close();
    cleanupAgentSubprocessEnv(childEnv);
  }
});

test("maintainScoutSessionCredentials restores deleted session capability files including legacy temp paths", async () => {
  const { openDb } = await import("../src/server/db.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
  const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
  const { legacyDisposableStateRoot } = await import("../src/server/terminal/launch-process.ts");
  const { legacySessionScoutCredentialPath, sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");

  openDb();
  const registry = new Registry();
  const stop = maintainScoutSessionCredentials(registry);
  const legacyRoot = legacyDisposableStateRoot();
  mkdirSync(legacyRoot, { recursive: true, mode: 0o700 });
  const legacyHome = mkdtempSync(join(legacyRoot, "session-"));
  const foreignLegacyHome = mkdtempSync(join(legacyRoot, "session-"));
  const unownedLegacyHome = mkdtempSync(join(legacyRoot, "session-"));
  const stateWorktree = join(state, "worktree-pools", "legacy-wt");
  const unrelatedCwd = join(root, "unrelated-checkout");
  mkdirSync(stateWorktree, { recursive: true });
  mkdirSync(unrelatedCwd, { recursive: true });
  writeFileSync(
    join(foreignLegacyHome, "launch-and-cleanup.sh"),
    `#!/bin/sh\nexport MISSION_PORT='${daemonPort + 1000}'\n`,
    { mode: 0o700 },
  );
  const sessionId = "proc:ttys8:88001:2000";
  const foreignId = "proc:ttys7:88002:2000";
  const unownedId = "proc:ttys6:88003:2000";

  try {
    const discovered = [
      {
        syntheticId: sessionId,
        agent: "claude" as const,
        name: "legacy-session",
        nameSource: "process" as const,
        cwd: stateWorktree,
        gitBranch: null,
        gitRoot: null,
        repoRoot: null,
        pid: 88001,
        tty: "ttys8",
        terminals: [],
        startedAt: 2000,
        agentSessionId: "legacy-agent-session-1",
        transcriptPath: join(stateWorktree, "transcript.jsonl"),
        missionLaunched: true,
        missionLaunchHome: legacyHome,
      },
      {
        syntheticId: foreignId,
        agent: "claude" as const,
        name: "foreign-daemon-session",
        nameSource: "process" as const,
        cwd: stateWorktree,
        gitBranch: null,
        gitRoot: null,
        repoRoot: null,
        pid: 88002,
        tty: "ttys7",
        terminals: [],
        startedAt: 2000,
        missionLaunched: true,
        missionLaunchHome: foreignLegacyHome,
      },
      {
        syntheticId: unownedId,
        agent: "claude" as const,
        name: "unowned-legacy-session",
        nameSource: "process" as const,
        cwd: unrelatedCwd,
        gitBranch: null,
        gitRoot: null,
        repoRoot: null,
        pid: 88003,
        tty: "ttys6",
        terminals: [],
        startedAt: 2000,
        missionLaunched: true,
        missionLaunchHome: unownedLegacyHome,
      },
    ];

    registry.applyDiscovery(discovered);
    const locator = sessionScoutCredentialLocator(sessionId);
    const currentFile = sessionScoutCredentialPath(`session:${locator}`, state);
    const legacyFile = legacySessionScoutCredentialPath(`session:${locator}`);
    assert.equal(existsSync(join(legacyHome, "loopback-token")), true, "restored missing legacy loopback-token for daemon-owned session");
    assert.equal(existsSync(join(foreignLegacyHome, "loopback-token")), false, "never writes this daemon's token into a foreign-port legacy home");
    assert.equal(existsSync(join(unownedLegacyHome, "loopback-token")), false, "never writes this daemon's token into an unowned legacy home");
    assert.equal(existsSync(currentFile), true, "provisioned capability under <state>/runtime/agent-capabilities");
    assert.equal(existsSync(legacyFile), true, "also provisioned legacy capability for pre-upgrade session");

    // Delete both capability files (simulating OS cleanup) and verify a subsequent session_upsert
    // restores them even though the session's authority fingerprint did not change.
    rmSync(currentFile);
    rmSync(legacyFile);
    assert.equal(existsSync(currentFile), false);
    assert.equal(existsSync(legacyFile), false);

    registry.applyHook({
      agent: "claude",
      event: "PreToolUse",
      sessionId: "legacy-agent-session-1",
      cwd: stateWorktree,
      transcriptPath: join(stateWorktree, "transcript.jsonl"),
      env: { agentPid: 88001 },
    });
    assert.equal(existsSync(currentFile), true, "restored missing current capability file");
    assert.equal(existsSync(legacyFile), true, "restored missing legacy capability file");
  } finally {
    stop();
    rmSync(legacyHome, { recursive: true, force: true });
    rmSync(foreignLegacyHome, { recursive: true, force: true });
    rmSync(unownedLegacyHome, { recursive: true, force: true });
  }
});

test("legacy temp-dir cleanup, receipt observation, and resume lease reconciliation work across upgrades", async () => {
  const {
    observeTerminalWrapperExit,
    reconcileDisposableAgentStateHomes,
    restoreMissingLoopbackToken,
  } = await import("../src/server/agent-subprocess-env.ts");
  const {
    WRAPPER_EXIT_FILE,
    discardTerminalReceipt,
    pruneTerminalReceipts,
    restoredTerminalInactive,
  } = await import("../src/server/terminal/dispatch-observation.ts");
  const { legacyDisposableStateRoot } = await import("../src/server/terminal/launch-process.ts");
  const { recheckManagedResumes } = await import("../src/server/harness/resume.ts");
  const {
    beginResumeLaunch,
    claimResumeLease,
    createResumeLease,
    legacyResumeLeaseRootPath,
    resumeLeaseStatus,
  } = await import("../src/server/terminal/resume-lease.ts");

  const legacyRoot = legacyDisposableStateRoot();
  mkdirSync(legacyRoot, { recursive: true, mode: 0o700 });

  // (1) `reconcileDisposableAgentStateHomes` cleans stale turn-one outcomes and expired pipeline
  // credentials under `legacyDisposableStateRoot()` while keeping unexpired credentials.
  const tag = `${process.pid}-${Date.now()}`;
  const staleLegacyOutcome = join(legacyRoot, `session-legacy-orphan-${tag}.turn-one`);
  const legacyCredHome = mkdtempSync(join(legacyRoot, "session-"));
  const expiredCred = join(legacyCredHome, "pipeline-caller-expired.json");
  const freshCred = join(legacyCredHome, "pipeline-caller-fresh.json");
  writeFileSync(staleLegacyOutcome, "shaped");
  const longAgo = new Date(Date.now() - 60 * 60 * 1000);
  utimesSync(staleLegacyOutcome, longAgo, longAgo);
  writeFileSync(expiredCred, JSON.stringify({ credential: "old", expiresAt: Date.now() - 10_000 }), { mode: 0o600 });
  writeFileSync(freshCred, JSON.stringify({ credential: "new", expiresAt: Date.now() + 60_000 }), { mode: 0o600 });

  try {
    reconcileDisposableAgentStateHomes();
    assert.equal(existsSync(staleLegacyOutcome), false, "reclaimed orphaned legacy .turn-one outcome");
    assert.equal(existsSync(expiredCred), false, "removed expired legacy pipeline caller credential");
    assert.equal(existsSync(freshCred), true, "kept unexpired legacy pipeline caller credential");

    // (2) `pinReceipt` refuses a home outside `disposableStateRoot()` (including legacy homes).
    const legacyObserver = observeTerminalWrapperExit(legacyCredHome);
    try {
      assert.throws(() => legacyObserver.pinReceipt(), /Could not pin the terminal wrapper exit receipt/);
    } finally {
      legacyObserver.close();
    }

    // (3) Pre-upgrade receipts under `legacyDisposableStateRoot()` are handled by
    // `restoredTerminalInactive`, `pruneTerminalReceipts`, and `discardTerminalReceipt`.
    const scope = createHash("sha256").update(realpathSync(state)).digest("hex");
    const legacyReceiptDir = join(legacyRoot, `.pending-${scope}`);
    mkdirSync(legacyReceiptDir, { recursive: true, mode: 0o700 });

    const pendingHome = mkdtempSync(join(legacyRoot, "session-"));
    const pendingExit = join(pendingHome, WRAPPER_EXIT_FILE);
    writeFileSync(pendingExit, "", { mode: 0o600 });
    const pendingStat = statSync(pendingExit);
    const pendingReceipt = `${basename(pendingHome)}.${pendingStat.dev}.${pendingStat.ino}`;
    linkSync(pendingExit, join(legacyReceiptDir, pendingReceipt));

    const inactive = await restoredTerminalInactive(
      { receipt: pendingReceipt, deadline: Date.now() - 1_000 },
      () => true,
    );
    assert.equal(inactive, true, "restoredTerminalInactive revokes and confirms an unstarted legacy launch");
    assert.equal(existsSync(pendingHome), false, "unstarted legacy launch home was removed");

    const ownedReceipt = "session-Own001.1.1";
    const staleReceipt = "session-Stl002.1.2";
    writeFileSync(join(legacyReceiptDir, ownedReceipt), "x", { mode: 0o600 });
    writeFileSync(join(legacyReceiptDir, staleReceipt), "x", { mode: 0o600 });
    pruneTerminalReceipts(new Set([ownedReceipt]));
    assert.equal(existsSync(join(legacyReceiptDir, staleReceipt)), false, "pruneTerminalReceipts removed unowned legacy receipt");
    assert.equal(existsSync(join(legacyReceiptDir, pendingReceipt)), false, "pruneTerminalReceipts removed retired legacy receipt");
    assert.equal(existsSync(join(legacyReceiptDir, ownedReceipt)), true, "pruneTerminalReceipts kept owned legacy receipt");
    discardTerminalReceipt(ownedReceipt);
    assert.equal(existsSync(join(legacyReceiptDir, ownedReceipt)), false, "discardTerminalReceipt removed remaining legacy receipt");
    assert.equal(existsSync(legacyReceiptDir), false, "discardTerminalReceipt removed empty legacy receipt directory");

    // (4) `recheckManagedResumes` reconciles `legacyResumeLeaseRootPath(STATE_DIR)`: revokes expired
    // legacy attempts while preserving live claimed legacy leases (and their state-partitioned homes).
    const legacyLeaseRoot = legacyResumeLeaseRootPath(state);
    for (const dir of [join(legacyLeaseRoot, ".."), legacyLeaseRoot, join(legacyLeaseRoot, "leases"), join(legacyLeaseRoot, "homes")]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    try {
      const expiredLease = createResumeLease(legacyLeaseRoot, "claude:legacy-expired", new Set());
      beginResumeLaunch(expiredLease, Date.now() - 10 * 60_000);
      const liveLease = createResumeLease(legacyLeaseRoot, "claude:legacy-live", new Set());
      beginResumeLaunch(liveLease, Date.now());
      assert.equal(claimResumeLease(liveLease, process.pid, 12345), true);
      // State-partitioned legacy resume home heals missing loopback-token directly without extra proof.
      assert.equal(restoreMissingLoopbackToken(liveLease.home), true);
      assert.equal(readFileSync(join(liveLease.home, "loopback-token"), "utf8").trim(), DAEMON_TOKEN);

      const { managedResumeRoot } = await import("../src/server/harness/resume.ts");
      recheckManagedResumes();
      assert.equal(resumeLeaseStatus(expiredLease).state, "revoked", "expired legacy resume lease was revoked");
      assert.equal(existsSync(expiredLease.home), false, "expired legacy resume home was cleaned up");
      assert.equal(resumeLeaseStatus(liveLease).state, "claimed", "live legacy resume lease stays claimed");
      assert.equal(existsSync(join(liveLease.home, "loopback-token")), true, "live legacy resume token stays intact");
      assert.throws(
        () => createResumeLease(managedResumeRoot(), "claude:legacy-live", new Set(), "", [legacyLeaseRoot]),
        /is claimed/,
        "admission refuses a duplicate resume while a claimed lease exists in the legacy root",
      );
    } finally {
      rmSync(legacyLeaseRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(staleLegacyOutcome, { force: true });
    rmSync(legacyCredHome, { recursive: true, force: true });
  }
});

test("maintainScoutSessionCredentials restores deleted SDK session capability files on sessions-observed sweep and 30s interval", async (t) => {
  const { openDb } = await import("../src/server/db.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
  const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
  const { sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");

  openDb();
  const registry = new Registry();
  t.mock.timers.enable({ apis: ["setInterval"] });
  const stop = maintainScoutSessionCredentials(registry);
  t.after(stop);

  const sdkCwd = join(root, "sdk-capability-checkout");
  mkdirSync(sdkCwd, { recursive: true });
  const sdkSessionId = "sdk:00000000-0000-4000-8000-000000002736";
  registry.registerSdkSession({
    id: sdkSessionId,
    agent: "claude",
    name: "sdk-capability-session",
    cwd: sdkCwd,
    agentSessionId: "sdk-native-capability-1",
  });

  const locator = sessionScoutCredentialLocator(sdkSessionId);
  const capabilityFile = sessionScoutCredentialPath(`session:${locator}`, state);
  assert.equal(existsSync(capabilityFile), true, "provisioned capability for embedded SDK session");
  const initialToken = readFileSync(capabilityFile, "utf8").trim();
  assert.ok(initialToken.length > 0);

  // Path 1: Delete the file and trigger the initial `sessions_observed` sweep with no terminal
  // sessions and no `session_upsert` for the SDK session.
  rmSync(capabilityFile);
  assert.equal(existsSync(capabilityFile), false);
  registry.applyDiscovery([]);
  assert.equal(existsSync(capabilityFile), true, "onSessionsObserved sweep restored deleted SDK capability file");

  // Path 2: Delete the file again for an idle SDK session (zero upserts/hooks) and advance the
  // 30-second periodic reconcile timer.
  rmSync(capabilityFile);
  assert.equal(existsSync(capabilityFile), false);
  t.mock.timers.tick(30_000);
  assert.equal(existsSync(capabilityFile), true, "30s reconcile interval restored deleted SDK capability file");

  // Stopping maintenance clears the interval.
  stop();
  rmSync(capabilityFile);
  t.mock.timers.tick(30_000);
  assert.equal(existsSync(capabilityFile), false, "stopped interval no longer rewrites deleted capability file");
});

test("pre-upgrade restarted MCP children fall back to legacy capability path and external sessions retain legacy credentials until exit", async (t) => {
  const { openDb } = await import("../src/server/db.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { setTerminalsConfig } = await import("../src/server/terminals-config.ts");
  const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
  const { provisionSessionScoutCredential, sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
  const {
    AGENT_CAPABILITIES_DIR_ENV,
    SCOUT_SESSION_LOCATOR_ENV,
    legacySessionScoutCredentialPath,
    readSessionScoutSubmissionCredential,
    sessionScoutCredentialPath,
  } = await import("../src/shared/harness-runtime.mjs");

  openDb();
  setTerminalsConfig({ externalSessions: true });
  t.after(() => { setTerminalsConfig({ externalSessions: false }); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const registry = new Registry();
  const stop = maintainScoutSessionCredentials(registry);
  t.after(stop);

  const extCwd = join(root, "external-legacy-checkout");
  mkdirSync(extCwd, { recursive: true });
  const preUpgradeExtId = "proc:ttys5:55111:5000";
  const postUpgradeExtId = "proc:ttys6:55222:6000";
  const preLocator = sessionScoutCredentialLocator(preUpgradeExtId);
  const postLocator = sessionScoutCredentialLocator(postUpgradeExtId);

  // Seed a pre-upgrade daemon-signed legacy file BEFORE the upgraded daemon's first discovery sweep.
  provisionSessionScoutCredential(
    {
      sessionId: preUpgradeExtId,
      episodeId: "pre-upgrade-episode-1",
      taskId: null,
      cwd: extCwd,
      pid: 55111,
      agentSessionId: "ext-agent-pre-1",
    },
    { includeLegacy: true },
  );
  const preLegacyPath = legacySessionScoutCredentialPath(`session:${preLocator}`);
  const preCurrentPath = sessionScoutCredentialPath(`session:${preLocator}`, state);
  const postLegacyPath = legacySessionScoutCredentialPath(`session:${postLocator}`);
  const postCurrentPath = sessionScoutCredentialPath(`session:${postLocator}`, state);
  assert.equal(existsSync(preLegacyPath), true);
  assert.equal(existsSync(postLegacyPath), false);

  const externalDiscovered = [
    {
      syntheticId: preUpgradeExtId,
      agent: "claude" as const,
      name: "pre-upgrade-external",
      nameSource: "process" as const,
      cwd: extCwd,
      gitBranch: null,
      gitRoot: null,
      repoRoot: extCwd,
      pid: 55111,
      tty: "ttys5",
      terminals: [],
      startedAt: 5000,
      agentSessionId: "ext-agent-pre-1",
    },
    {
      syntheticId: postUpgradeExtId,
      agent: "claude" as const,
      name: "post-upgrade-external",
      nameSource: "process" as const,
      cwd: extCwd,
      gitBranch: null,
      gitRoot: null,
      repoRoot: extCwd,
      pid: 55222,
      tty: "ttys6",
      terminals: [],
      startedAt: 6000,
      agentSessionId: "ext-agent-post-2",
    },
  ];

  // First discovery sweep triggers onSessionsObserved reconciliation of the legacy directory:
  // the pre-upgrade external session retains its legacy credential, while the post-upgrade one
  // stays exclusively in <state>/runtime/agent-capabilities.
  registry.applyDiscovery(externalDiscovered);
  assert.equal(existsSync(preLegacyPath), true, "pre-upgrade external session retained legacy credential across reconciliation");
  assert.equal(existsSync(preCurrentPath), true, "pre-upgrade external session also has runtime credential");
  assert.equal(existsSync(postCurrentPath), true, "post-upgrade external session has runtime credential");
  assert.equal(existsSync(postLegacyPath), false, "post-upgrade external session does not write to legacy temp dir");

  // Simulate a restarted pre-upgrade MCP child: legacy MISSION_HOME with no MISSION_AGENT_CAPABILITIES_DIR.
  const prevHome = process.env.MISSION_HOME;
  const prevCapDir = process.env[AGENT_CAPABILITIES_DIR_ENV];
  const prevLocator = process.env[SCOUT_SESSION_LOCATOR_ENV];
  try {
    process.env.MISSION_HOME = join(root, "legacy-session-home-without-runtime");
    delete process.env[AGENT_CAPABILITIES_DIR_ENV];
    process.env[SCOUT_SESSION_LOCATOR_ENV] = preLocator;
    const expected = readFileSync(preLegacyPath, "utf8").trim();
    assert.equal(
      readSessionScoutSubmissionCredential(extCwd),
      expected,
      "restarted pre-upgrade child falls back to legacy temp capability path when MISSION_AGENT_CAPABILITIES_DIR is unset",
    );

    // When MISSION_AGENT_CAPABILITIES_DIR is explicitly set (post-upgrade launch), never fall back to $TMPDIR.
    process.env[AGENT_CAPABILITIES_DIR_ENV] = join(root, "empty-explicit-capabilities");
    assert.equal(
      readSessionScoutSubmissionCredential(extCwd),
      "",
      "explicit MISSION_AGENT_CAPABILITIES_DIR does not fall back to legacy temp dir",
    );
  } finally {
    process.env.MISSION_HOME = prevHome;
    if (prevCapDir === undefined) delete process.env[AGENT_CAPABILITIES_DIR_ENV];
    else process.env[AGENT_CAPABILITIES_DIR_ENV] = prevCapDir;
    if (prevLocator === undefined) delete process.env[SCOUT_SESSION_LOCATOR_ENV];
    else process.env[SCOUT_SESSION_LOCATOR_ENV] = prevLocator;
  }

  // Once the pre-upgrade external session exits and its linger timer completes, its legacy credential is removed.
  registry.applyDiscovery([]);
  t.mock.timers.tick(60_000);
  assert.equal(existsSync(preLegacyPath), false, "exited pre-upgrade external session legacy credential was removed");
});
