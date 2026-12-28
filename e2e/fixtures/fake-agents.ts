import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeNativeTerminalProbe } from "./native-terminal-probes.ts";
import {
  PRODUCT_ISSUE_REQUIRED_LABELS,
  PRODUCT_ISSUE_STATUS_LABEL,
} from "../../src/shared/product-issues.ts";

/**
 * Stand-in `claude`, `codex` and `pi` binaries, so this suite spends nothing.
 *
 * This works because of a property of the daemon rather than a trick played on it: NOTHING
 * in `src/` talks to a model API directly. There is no `api.anthropic.com`, no
 * `ANTHROPIC_API_KEY`, and the only `BASE_URL` is the daemon's own loopback address. Every
 * model interaction is a spawned CLI subprocess whose path comes from ONE resolution chain,
 * `resolveBinSpec` in `src/server/harness/bin.ts`:
 *
 *     MISSION_<AGENT>_BIN ?? FLEET_<AGENT>_BIN ?? HARNESS_<AGENT>_BIN ?? <legacy> ?? "<agent>"
 *
 * The Agent SDK runtime goes through the same chain: `claude/sdk-deps.ts` deliberately pins
 * `pathToClaudeCodeExecutable` to the harness's own resolution rather than letting the
 * vendor package find its bundled CLI, precisely so an operator's `MISSION_CLAUDE_BIN`
 * wrapper is honoured. So there is no path - terminal or SDK - that reaches a real model
 * once these three are set.
 *
 * Each fake also RECORDS what it was handed, which turns the mock from a cost dam into an
 * assertion surface: a test can check the argv, the cwd, and the absence of inherited pane
 * env rather than only that the UI moved.
 */
export interface FakeAgents {
  /** Directory the fakes write their invocation records into. */
  recordDir: string;
  bins: {
    claude: string;
    codex: string;
    pi: string;
    /** The Antigravity CLI stand-in (`fake-agy.mjs`), shaped from the recorded agy frames. */
    agy: string;
    cmux: string;
    herdr: string;
    /** Herdr Desktop's window CLI and its `hc` core, both `fake-herdr-desktop.cjs`. */
    herdrApp: string;
    herdrCore: string;
    wezterm: string;
    keepAwake: string;
    gh: string;
    jira: string;
    acli: string;
  };
}

/**
 * `"signed-out"` is not a third flavour of failure: it is Pi answering successfully with
 * an empty model list, which is exactly what a real installation with no provider
 * credentials does. The daemon reads it as `unavailable`, which is the only outcome that
 * identifies a missing sign-in rather than a broken probe.
 */
export type FakePiCatalogMode = "success" | "failure" | "signed-out";

/** Where the Pi fake reads its per-invocation catalog behavior. */
export function piCatalogControlPath(home: string): string {
  return join(home, "fake-pi-catalog-mode.txt");
}

/** Switch the next and later Pi catalog probes without changing daemon environment. */
export function writePiCatalogMode(home: string, mode: FakePiCatalogMode): void {
  writeFileSync(piCatalogControlPath(home), `${mode}\n`);
}

/**
 * Where the managed Pi runtime's stand-in SDK lives, and the models it will accept.
 *
 * Pi is the only harness whose managed runtime has no subprocess, so `MISSION_PI_BIN`
 * cannot reach it: its SDK is imported into the daemon. `MISSION_PI_SDK_MODULE` is the same
 * redirection at the only seam that exists, and it is set for EVERY daemon this suite
 * starts - a run that forgot it would import the real package and could reach a provider.
 */
export function fakePiSdkModulePath(): string {
  return fileURLToPath(new URL("./fake-pi-sdk.mjs", import.meta.url));
}

/** The model ids the fake SDK will launch. Anything else fails the way an absent one does. */
export const FAKE_PI_SDK_MODELS = [
  "amazon-bedrock/deepseek.v3.2",
  "amazon-bedrock/anthropic.claude-sonnet-4-5-20250929-v1:0",
  "openai/gpt-5.6-sol",
  "anthropic/claude-sonnet-5",
] as const;

export function piSdkModelsPath(home: string): string {
  return join(home, "fake-pi-sdk-models.json");
}

/** The Codex catalog probe's response, controlled independently of session launches. */
export type FakeCodexCatalogMode = "success" | "new-sol" | "failure";

/** Where the Codex fake reads its per-request `model/list` behavior. */
export function codexCatalogControlPath(home: string): string {
  return join(home, "fake-codex-catalog-mode.txt");
}

/** Switch the next and later Codex catalog probes without changing daemon environment. */
export function writeCodexCatalogMode(home: string, mode: FakeCodexCatalogMode): void {
  writeFileSync(codexCatalogControlPath(home), `${mode}\n`);
}

/** Present a GitHub identity to the daemon while keeping all Git transport local. */
export function configureFixtureGitHubOrigin(repo: string, cwd: string, repository: string): void {
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args]);
  const origin = join(repo, "..", "..", "origins", "demo-repo.git");
  git("config", "core.sshCommand", `sh -c 'exec git upload-pack "$0"' '${origin.replaceAll("'", "'\\''")}'`);
  git("config", "ssh.variant", "simple");
  git("remote", "set-url", "origin", `ssh://git@github.com/${repository}.git`);
}

/**
 * One pull request `FAKE_GH` will report, in the shape `gh pr list --json …` prints.
 *
 * `cwd` is not a `gh` field - it is which CHECKOUT this pull request belongs to, which is how
 * the fake decides who a `pr list` is answering for. See the fake's header.
 */
export interface FakePullRequest {
  headRefName?: string;
  headRepository?: string;
  /** The branch it targets. Defaults to `main`, the fixture repository's default branch. */
  baseRefName?: string;
  /**
   * The base branch's tip, which a review records so a rebased parent under an unchanged
   * head is reviewed again. Defaults to one fixed commit: the base never moves unless a
   * spec says so.
   */
  baseRefOid?: string;
  isDraft?: boolean;
  /** The merge commit once merged, for the stack release check. */
  mergeCommit?: string | null;
  reviewThreads?: { nodes: unknown[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
  issueComments?: { nodes: unknown[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
  reviewError?: boolean;
  diff?: string;
  /** Expose this PR to open-only branch lookup while the poller's all-state lookup sees none. */
  openListOnly?: boolean;
  /** Absolute path of the worktree whose `gh pr list` should report this pull request. */
  cwd: string;
  url: string;
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  /** ISO instant. Must be after the session's work episode started, or adoption refuses it. */
  createdAt: string;
  mergedAt: string | null;
  headRefOid: string;
  headTreeOid?: string;
  /** The reviewed commit at PR creation, before a follow-up push. */
  openingCommit?: { sha: string; tree: string; baseSha?: string };
  /**
   * The head commit's checks, in the shape `gh pr list --json statusCheckRollup` prints: one
   * entry per check RUN, so a check that ran twice on one commit appears twice. Omitted means
   * none reported.
   */
  statusCheckRollup?: unknown[];
  /**
   * The same runs as GraphQL's `statusCheckRollup.contexts` nodes, which carry each run's app
   * and triggering event. The branch poller reads these before it lets a later run clear a
   * failure. Omitted means that read finds no pull request, and the failure stands.
   */
  checkContexts?: unknown[];
  checkRollupState?: "SUCCESS" | "PENDING" | "FAILURE";
  branchUpdate?: { mergeStateStatus: string; baseRefOid: string; isDraft?: boolean; reviewDecision?: string | null; refusal?: string };
  /**
   * What the Inspector's pull request read reports to Shipping's merge gate: the head commit's
   * check rollup state (`SUCCESS`, `PENDING`, `FAILURE`) and GitHub's mergeability. Omitted means
   * neither is reported, so no checks ran and mergeability is unknown, and nothing merges.
   */
  mergeGate?: { checks: string; mergeable?: string };
  /**
   * The repository's default branch as the Inspector's pull request read reports it. Defaults to
   * `main`; a spec sets it to move the default branch along with a retargeted base.
   */
  defaultBranch?: string;
}

/** Where a spec scripts `FAKE_GH`'s pull requests for one daemon. */
export function ghPullRequestsPath(home: string): string {
  return join(home, "gh-prs.json");
}

/** One CI run the fake GitHub started for a pull request: on open, then once per new head. */
export interface FakeCiRun {
  number: number;
  headSha: string;
  event: "opened" | "synchronize";
}

/**
 * The CI runs the fake GitHub has started, in order. A run starts the first time GitHub reports a
 * scripted open pull request at a head it has not reported before, which is when GitHub's own
 * `pull_request` workflows would run.
 */
export function readGhCiRuns(home: string): FakeCiRun[] {
  try {
    return JSON.parse(readFileSync(join(home, "gh-prs-ci-runs.json"), "utf8")) as FakeCiRun[];
  } catch {
    return [];
  }
}

/**
 * Script GitHub's compare API: `"<ancestor>...<head>"` to the `status` it reports (`ahead`,
 * `identical`, `behind`, `diverged`). An unscripted pair fails the call, which the stack
 * release check reads as unknown and holds on.
 */
export function writeGhCompare(home: string, statuses: Record<string, string>): void {
  writeFileSync(join(home, "gh-prs-compare.json"), JSON.stringify(statuses, null, 2));
}

/** Script what `gh` reports, for this daemon, from now on. Re-read by the fake per call. */
export function writeGhPullRequests(home: string, prs: readonly FakePullRequest[]): void {
  writeFileSync(ghPullRequestsPath(home), JSON.stringify(prs, null, 2));
}

/** The issue `FAKE_GH` says it created, and the id the daemon derives from it. */
export const FAKE_GH_ISSUE_URL = "https://github.com/mc-e2e-fixture/demo-repo/issues/123";
export const FAKE_GH_ISSUE_ID = "mc-e2e-fixture/demo-repo#123";

/**
 * How `FAKE_GH` should behave for the public product-report path.
 *
 * The product reporter asks `gh` four read-only questions before it will publish anything -
 * `--version`, `auth status`, `repo view`, and the label listing - and only then runs
 * `issue create`. A spec that wants to see the form's "GitHub CLI is not authenticated"
 * copy has to be able to fail exactly one of those and leave the rest working, which is
 * what `preflight` selects. `issueCreate` then picks between the three terminal outcomes
 * the form draws differently: a created issue, a retry-safe refusal, and an unknown result
 * that must NOT invite a retry.
 *
 * Kept separate from the pull-request script above because they answer different verbs and
 * a spec should be able to set one without disturbing the other.
 */
export interface FakeGhProductScript {
  preflight: "ok" | "gh-unavailable" | "gh-version" | "gh-auth" | "repository" | "labels";
  issueCreate: "created" | "partial" | "partial-no-url" | "refused" | "unknown";
  /** The labels `repos/<target>/labels` reports. Defaults to the full required set. */
  labels?: readonly string[];
  /** CLI diagnostic returned by a failed product-report preflight. */
  preflightError?: string;
}

export const FAKE_GH_PRODUCT_ISSUE_URL = "https://github.com/acme/public-issues/issues/4242";

/** Where a spec scripts `FAKE_GH`'s product-report behavior for one daemon. */
export function ghProductScriptPath(home: string): string {
  return join(home, "gh-product-script.json");
}

export function productAuthorizationScriptPath(home: string): string {
  return join(home, "product-authorization-script.json");
}

export function productAuthorizationBinPath(home: string): string {
  return join(home, "bin", "product-authorization");
}

/**
 * Stand in for the Electron shell's private authorization channel.
 *
 * The shipped daemon asks its parent utility process. This fixture daemon has no Electron
 * parent, so the launch-time command seam supplies the same grant/refusal boundary without
 * making any real external call. A process that chooses the daemon environment has already
 * replaced the daemon, just as with the MISSION_GH_BIN blast dam below.
 */
export function writeProductAuthorizationBin(home: string): string {
  const bin = productAuthorizationBinPath(home);
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(
    bin,
    [
      "#!/usr/bin/env node",
      "const { readFileSync, appendFileSync } = require('node:fs');",
      `const script = ${JSON.stringify(productAuthorizationScriptPath(home))};`,
      `const log = ${JSON.stringify(join(home, "product-authorization-asked.jsonl"))};`,
      "const [requestId, draftIdentity, target, title] = process.argv.slice(2);",
      "appendFileSync(log, JSON.stringify({ requestId, draftIdentity, target, title }) + String.fromCharCode(10));",
      "let answer = 'grant';",
      "try { answer = JSON.parse(readFileSync(script, 'utf8')).answer; } catch {}",
      "process.exit(answer === 'grant' ? 0 : 1);",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  writeProductAuthorizationScript(home, { answer: "grant" });
  return bin;
}

export interface FakeProductAuthorizationScript {
  answer: "grant" | "refuse";
}

export function writeProductAuthorizationScript(
  home: string,
  script: FakeProductAuthorizationScript,
): void {
  writeFileSync(productAuthorizationScriptPath(home), JSON.stringify(script, null, 2));
}

/**
 * Script the product-report path. Re-read by the fake per call, so a spec can move from a
 * blocked preflight to a working one without restarting the daemon.
 */
export function writeGhProductScript(home: string, script: FakeGhProductScript): void {
  writeFileSync(ghProductScriptPath(home), JSON.stringify(script, null, 2));
}

/**
 * How `FAKE_GH` should answer the two write-back verbs.
 *
 * These are the calls a task source makes ONTO an item somebody else is watching, and both
 * are why this fake is a blast dam rather than a cost dam: `gh issue comment` posts on a
 * real thread and `gh issue close` moves real work, and neither is undone by deleting a row
 * in the daemon's ledger. On a developer's machine, where `gh` is signed in, an unfaked run
 * would do both for real.
 *
 * `refused` is the shape a retry-safe refusal has - a non-zero exit with a message and no
 * effect - which is the state the panel's **Retry** exists to clear. Distinguished from the
 * default here rather than from the daemon's side, because the whole point of the failed /
 * unknown split is that it is read off what the process did.
 */
export interface FakeGhWritebackScript {
  comment?: "ok" | "refused" | "no-answer";
  close?: "ok" | "refused" | "already-closed" | "no-answer";
  error?: string;
}

/** Where a spec scripts `FAKE_GH`'s write-back behavior for one daemon. */
export function ghWritebackScriptPath(home: string): string {
  return join(home, "gh-writeback-script.json");
}

export function writeGhWritebackScript(home: string, script: FakeGhWritebackScript): void {
  writeFileSync(ghWritebackScriptPath(home), JSON.stringify(script, null, 2));
}

/**
 * What `FAKE_GH` prints to stderr, failing, for every `gh issue list`: how a spec shows what a
 * refused sweep and preflight read like on the source. Absent or empty, lists answer as usual.
 */
export function ghIssueListRefusalPath(home: string): string {
  return join(home, "gh-issue-list-refusal.txt");
}

export function writeGhIssueListRefusal(home: string, stderr: string): void {
  writeFileSync(ghIssueListRefusalPath(home), stderr);
}

/**
 * The stand-in terminal backend, so a spec can watch what a click asks a terminal to run.
 *
 * cmux, not tmux, and the choice is structural. tmux availability is a question about a
 * PAIR - its sessions open detached, so `terminalTargetViews` reports it unavailable unless
 * an emulator exists to raise them, and CI has neither. cmux is the one backend whose
 * sessions need nobody's help to be seen (`attachArgv: null`), whose binary resolves
 * through an env override (`CMUX_BIN`), and whose launch is a single `new-workspace`
 * subprocess call - one fake, and the continue-in-terminal path is drivable end to end on
 * a machine with no terminal at all.
 *
 * The record it writes is the assertion surface: `--command` carries the exact shell
 * command the workspace would run, which is where a resumed conversation's argv - and the
 * permission mode it must carry - either shows up or provably does not.
 *
 * The runtime is explicit CommonJS. Its extension-less shell entry answers native health
 * probes without booting Node, then execs this runtime for recorded terminal commands.
 */
const FAKE_CMUX = `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const argv = process.argv.slice(2);

const dir = process.env.MC_E2E_RECORD_DIR;
if (dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, \`cmux-\${Date.now()}-\${process.pid}.json\`),
    JSON.stringify({ argv }, null, 2),
  );
}
if (process.env.MC_E2E_CMUX_MODE === "unknown") {
  setInterval(() => {}, 1000);
}
// A legacy task has only its original title. A completed native inventory can still
// contain its renamed home, so a title miss must not authorize checkout removal.
if (argv[0] === "tree" && process.env.MC_E2E_CMUX_MODE === "renamed-home") {
  process.stdout.write(JSON.stringify({ windows: [{ workspaces: [{
    id: "1278A1C0-71C2-477C-8F11-718C14FCB74B", title: "Renamed legacy home",
    panes: [{ surfaces: [{ id: "135BEA69-A106-4BF3-8D26-78B237DA52C4", type: "terminal", tty: null }] }],
  }] }] }) + "\\n");
}
`;

/**
 * A disposable Herdr-compatible default server for the one E2E spec that opts into it.
 * It implements only Mission Control's bounded protocol surface, records every mutation,
 * and starts a free fake `claude` descendant for PID-ancestry discovery. No real Herdr or
 * agent binary is reachable from this process.
 */
const FAKE_HERDR = `#!/usr/bin/env node
const { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:net");
const { join } = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const argv = process.argv.slice(2);
const home = process.env.MISSION_HOME;
const socketPath = join(home, "fake-herdr.sock");
const recordPath = join(process.env.MC_E2E_RECORD_DIR, "herdr-requests.jsonl");
// "newer" is a Herdr past the supported floor on both axes, which is what a real 0.9.0 is.
// Mission Control pins a minimum, not an equality, so this must be as ordinary as the floor.
const newer = process.env.MC_E2E_HERDR_MODE === "newer";
const { version: VERSION, protocol: PROTOCOL } = JSON.parse(readFileSync(
  join(__dirname, "herdr-" + (newer ? "newer" : "stable") + "-true.json"), "utf8",
));
// 0.9.0 renamed the \`pane.split\` response type. It is the one response whose type moved
// without a field moving, so a fake claiming to be 0.9.0 has to answer under the new name or
// it quietly stops standing in for the server it names.
const SPLIT_TYPE = newer ? "pane_info" : "pane_created";
// A server that accepts the command and whose shell never runs it - which is what every Herdr
// dispatch used to be, when the Enter was swallowed inside the bracketed paste. The pane keeps
// answering with its login shell and nothing else, so a launch has something to actually fail
// against rather than only a passing path to confirm.
const stuck = process.env.MC_E2E_HERDR_MODE === "stuck";
if (argv[0] === "server") {
  if (!existsSync(socketPath)) {
    const child = spawn(process.execPath, [__filename, "serve", String(process.ppid)], {
      detached: true,
      env: process.env,
      stdio: "ignore",
    });
    child.unref();
  }
  process.exit(0);
}
if (argv[0] !== "serve") process.exit(0);

rmSync(socketPath, { force: true });
let serial = 0;
const workspaces = new Map();
const agents = new Map();
const record = (request) => appendFileSync(recordPath, JSON.stringify(request) + "\\n");
const stopAgent = (paneId) => {
  const child = agents.get(paneId);
  if (!child) return;
  try { process.kill(-child.pid, "SIGTERM"); } catch {}
  agents.delete(paneId);
};
const ensureAgent = (pane) => {
  if (agents.has(pane.pane_id)) return agents.get(pane.pane_id).pid;
  const fakeDir = join(home, "fake-herdr-agent");
  mkdirSync(fakeDir, { recursive: true });
  const agentBin = join(fakeDir, "claude");
  const script = join(fakeDir, "agent.mjs");
  if (!existsSync(agentBin)) symlinkSync(process.execPath, agentBin);
  const pidPath = join(fakeDir, pane.pane_id + ".pid");
  writeFileSync(script, "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);\\n");
  const command = [agentBin, script, pidPath].map((arg) => JSON.stringify(arg)).join(" ");
  // Discovery deliberately ignores headless agents. The script utility gives this fake the same real
  // controlling tty an agent has inside a Herdr pane, while remaining portable across the
  // two supported hosts. Cleanup kills its detached process group.
  const args = process.platform === "darwin"
    ? ["-q", "/dev/null", agentBin, script, pidPath]
    : ["-q", "-c", command, "/dev/null"];
  const child = spawn("/usr/bin/script", args, {
    cwd: pane.cwd,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  agents.set(pane.pane_id, child);
  pane.shell_pid = child.pid;
  return child.pid;
};
// What the pane is REALLY running, which is what \`pane.process_info\` reports and what the
// launch path now verifies before it calls a launch successful. \`shell_pid\` is the pane's
// shell - here the \`script\` process that owns the tty - and the agent is its child, so the
// two pids differ exactly as they do on a real server. Cached once resolved: the launch polls
// this, and so does discovery on its 100ms tick.
const foregroundProcesses = (pane) => {
  if (!pane) return [];
  // The measured shape of a real stuck pane: one foreground process, and its pid IS the
  // login shell's. Nothing was ever started under it.
  if (pane.stuck) return [{ pid: pane.shell_pid, name: "zsh", cwd: pane.cwd }];
  if (!pane.shell_pid) return [];
  if (pane.foreground_pid) return [{ pid: pane.foreground_pid, name: "node", cwd: pane.cwd }];
  try {
    const found = execFileSync("pgrep", ["-P", String(pane.shell_pid)], { encoding: "utf8" })
      .split("\\n").map((line) => Number(line.trim())).filter((pid) => pid > 0);
    if (found.length) pane.foreground_pid = found[0];
  } catch {
    // pgrep exits 1 when the shell has no children yet. That is "still only the shell",
    // which is the honest answer and the one a launch keeps polling through.
  }
  return pane.foreground_pid
    ? [{ pid: pane.foreground_pid, name: "node", cwd: pane.cwd }]
    : [{ pid: pane.shell_pid, name: "script", cwd: pane.cwd }];
};
// Stable Herdr closes a non-subscription connection after its first response.
const ok = (socket, id, result = { type: "ok" }) => socket.end(JSON.stringify({ id, result }) + "\\n");
const server = createServer((socket) => {
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line) continue;
      const request = JSON.parse(line);
      record(request);
      const p = request.params || {};
      if (request.method === "session.snapshot") {
        const values = [...workspaces.values()];
        ok(socket, request.id, {
          type: "session_snapshot",
          snapshot: {
            version: VERSION, protocol: PROTOCOL,
            workspaces: values.map((x) => ({ workspace_id: x.workspaceId, label: x.label })),
            tabs: values.map((x) => ({ tab_id: x.tabId, workspace_id: x.workspaceId, number: 1, label: "main" })),
            panes: values.flatMap((x) => x.panes.map((pane) => ({ pane_id: pane.pane_id, workspace_id: x.workspaceId, tab_id: x.tabId, cwd: pane.cwd, foreground_cwd: pane.cwd }))),
            layouts: [], agents: [],
          },
        });
      } else if (request.method === "pane.process_info") {
        const pane = [...workspaces.values()].flatMap((x) => x.panes).find((x) => x.pane_id === p.pane_id);
        const foreground = foregroundProcesses(pane);
        // After launch, model an exec-replaced shell using the real fake agent PID.
        // Only the OS boundary changes; production correlation must retain its handle.
        const execPane = join(home, "herdr-exec-pane");
        const pidPath = join(home, "fake-herdr-agent", p.pane_id + ".pid");
        const rootPid = existsSync(execPane) && readFileSync(execPane, "utf8") === p.pane_id
          ? (existsSync(pidPath) ? Number(readFileSync(pidPath, "utf8")) : null)
          : pane?.shell_pid || null;
        ok(socket, request.id, { type: "pane_process_info", process_info: { pane_id: p.pane_id, shell_pid: rootPid, tty: null, foreground_processes: foreground } });
      } else if (request.method === "workspace.create") {
        serial += 1;
        const workspaceId = "fake-workspace-" + serial;
        const tabId = workspaceId + ":tab";
        let cwd = p.cwd;
        if (["cwd-alias", "cwd-mismatch"].includes(process.env.MC_E2E_HERDR_MODE)) {
          cwd = join(home, "herdr-cwd-" + serial);
          symlinkSync(process.env.MC_E2E_HERDR_MODE === "cwd-alias" ? p.cwd : home, cwd, "dir");
        }
        const pane = { pane_id: workspaceId + ":pane", cwd, shell_pid: stuck ? process.pid : null, pasted: "", foreground_pid: null, stuck };
        workspaces.set(workspaceId, { workspaceId, tabId, label: p.label, panes: [pane] });
        ok(socket, request.id, {
          type: "workspace_created",
          workspace: { workspace_id: workspaceId, label: p.label },
          tab: { tab_id: tabId, workspace_id: workspaceId, number: 1, label: "main" },
          root_pane: { pane_id: pane.pane_id, workspace_id: workspaceId, tab_id: tabId, cwd: pane.cwd, foreground_cwd: pane.cwd },
        });
      } else if (request.method === "pane.send_input") {
        // A paste lands in the pane's edit buffer and runs NOTHING until it is submitted.
        // Modelling that is the point: Mission Control used to send the text and its Enter in
        // one call, and at dispatch size the Enter was swallowed by the shell's bracketed
        // paste, so the command sat here unexecuted. The Enter arrives separately below.
        const pane = [...workspaces.values()].flatMap((x) => x.panes).find((x) => x.pane_id === p.pane_id);
        if (pane) pane.pasted = String(p.text || "");
        if (pane && Array.isArray(p.keys) && p.keys.includes("enter")) ensureAgent(pane);
        ok(socket, request.id);
      } else if (request.method === "pane.send_keys") {
        const pane = [...workspaces.values()].flatMap((x) => x.panes).find((x) => x.pane_id === p.pane_id);
        if (!stuck && pane && Array.isArray(p.keys) && p.keys.includes("enter") && pane.pasted) ensureAgent(pane);
        ok(socket, request.id);
      } else if (request.method === "pane.split") {
        const workspace = [...workspaces.values()].find((x) => x.panes.some((pane) => pane.pane_id === p.target_pane_id));
        const pane = { pane_id: workspace.workspaceId + ":side", cwd: p.cwd, shell_pid: null, pasted: "", foreground_pid: null };
        workspace.panes.push(pane);
        ok(socket, request.id, { type: SPLIT_TYPE, pane: { pane_id: pane.pane_id, workspace_id: workspace.workspaceId, tab_id: workspace.tabId, cwd: pane.cwd, foreground_cwd: pane.cwd } });
      } else if (request.method === "pane.read") {
        const pane = [...workspaces.values()].flatMap((x) => x.panes).find((x) => x.pane_id === p.pane_id);
        // Wrapped across two rows the way a real pane wraps a long command, so a reader that
        // matched on layout rather than on content would fail here.
        const shown = pane?.pasted
          ? "~ % " + String(pane.pasted).slice(0, 8) + "\\n" + String(pane.pasted).slice(8)
          : "fake Herdr pane output";
        ok(socket, request.id, { type: "pane_read", read: { pane_id: p.pane_id, text: shown } });
      } else if (request.method === "workspace.rename") {
        const workspace = workspaces.get(p.workspace_id);
        if (workspace) workspace.label = p.label;
        ok(socket, request.id);
      } else if (request.method === "workspace.close") {
        const workspace = workspaces.get(p.workspace_id);
        if (workspace) for (const pane of workspace.panes) stopAgent(pane.pane_id);
        workspaces.delete(p.workspace_id);
        ok(socket, request.id);
      } else {
        ok(socket, request.id);
      }
    }
  });
});
// The server process is deliberately reparented, matching stable Herdr's
// detached_server_daemon capability. Keep the original disposable daemon PID only as a
// cleanup watchdog so a failed E2E worker cannot leave this fake behind.
const parentPid = Number(argv[1]);
const leave = () => {
  for (const paneId of agents.keys()) stopAgent(paneId);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 100).unref();
};
process.on("SIGTERM", leave);
process.on("SIGINT", leave);
setInterval(() => {
  try { process.kill(parentPid, 0); } catch { leave(); }
}, 100).unref();
server.listen(socketPath);
`;

/**
 * The stand-in `wezterm` CLI. It records each argv, and for `cli` it identifies the fixture's
 * socket the way the real client does - the trace line Mission Control reads to find and pin
 * it - then answers `list` with no panes and `spawn` with pane 0.
 *
 * Bash rather than Node, for speed. Every WezTerm operation first runs `wezterm cli list` to
 * locate the socket, under a 2.5 s budget sized for a real CLI; a fake that was itself a cold
 * Node start overran it under four browser workers, so a Herdr launch failed as "pane identity
 * is stale" and a focus opened no window, at random. `[ -S ]` stands in for the connect: the
 * fixture's listener lives as long as the daemon, so a socket of the right type is exactly what
 * a connect would prove. Bash, not `/bin/sh`, for the string substitution the escaping needs -
 * Linux CI's `/bin/sh` is dash.
 */
const FAKE_WEZTERM = [
  "#!/usr/bin/env bash",
  "# One JSON string, escaped without a subprocess: an argv here carries paths and titles.",
  // Quoted pattern and replacement are literal in every bash this runs under (3.2 on macOS,
  // 5.x on Linux CI); an unquoted backslash in a replacement is not.
  "bs='\\'; q='\"'",
  "json() { local s=${1//\"$bs\"/\"$bs$bs\"}; s=${s//\"$q\"/\"$bs$q\"}; out=\"$q$s$q\"; }",
  "has() { local want=$1; shift; for a in \"$@\"; do [ \"$a\" = \"$want\" ] && return 0; done; return 1; }",
  "if [ -n \"$MC_E2E_RECORD_DIR\" ]; then",
  "  mkdir -p \"$MC_E2E_RECORD_DIR\"",
  "  record='{\"argv\":['; sep=",
  "  for arg in \"$@\"; do json \"$arg\"; record+=\"$sep$out\"; sep=,; done",
  "  printf '%s]}\\n' \"$record\" > \"$MC_E2E_RECORD_DIR/wezterm-$$-$RANDOM.json\"",
  "fi",
  "has cli \"$@\" || exit 0",
  "socket=${WEZTERM_UNIX_SOCKET:-$MC_E2E_WEZTERM_SOCKET}",
  "[ -n \"$socket\" ] && [ -S \"$socket\" ] || exit 1",
  "if [ \"$WEZTERM_LOG\" = \"wezterm_client::client=trace\" ]; then",
  "  json \"$socket\"",
  "  printf 'TRACE wezterm_client::client > connect to Socket(%s)\\n' \"$out\" >&2",
  "fi",
  "has list \"$@\" && printf '[]\\n'",
  "has spawn \"$@\" && printf '0\\n'",
  "exit 0",
  "",
].join("\n");

/**
 * What `FAKE_GH` answers the clone service (`gh repo view --json`, `gh api user`, `gh repo clone`)
 * and the `gh auth status` probe. Absent means: signed in as `ada`, no repository known to the
 * account (so a clone is "not found"), which is what every spec that never clones expects.
 */
export interface FakeGhCloneScript {
  /** `gh auth status` and every `gh api` call refuse, as a signed-out gh does. */
  signedOut?: boolean;
  /** The signed-in login (default `ada`). */
  login?: string;
  /** Organization logins the account belongs to. */
  orgs?: string[];
  /** `owner/name` slugs the account can read; every other slug is "not found". */
  known?: string[];
  /** Organizations whose repositories answer with the SAML SSO refusal and its authorize link. */
  sso?: string[];
  /** The bare repository a clone copies. Required to clone. */
  bare?: string;
  /** `diskUsage` in `repo view`, in KB (default 120). */
  sizeKb?: number;
  /**
   * `ok` (default); `network` (fails with a partial folder); `progress` (prints percent lines);
   * `hold` (prints 40% and waits until `holdFile` exists, so a spec can look at a clone mid-way
   * or cancel it).
   */
  clone?: "ok" | "network" | "progress" | "hold";
  holdFile?: string;
  /** `repo view` waits until this file exists before answering, so a spec can move on while a lookup is in flight. */
  viewHoldFile?: string;
  /** Like `viewHoldFile`, for one repository: its `repo view` waits until its own file exists. */
  viewHolds?: Record<string, string>;
  /**
   * The picker's GitHub group (`gh api graphql`: `viewer.repositories` and `search`): the
   * repositories the account sees, most recently pushed first. A string is `owner/name`.
   */
  repositories?: (string | { slug: string; visibility?: "PUBLIC" | "PRIVATE" | "INTERNAL"; fork?: boolean; archived?: boolean })[];
  /** What `rateLimit` reports in every graphql answer (default 4900 remaining, far from the floor). */
  rate?: { remaining: number; resetAt: string };
  /** `totalCount` / `repositoryCount` to report, to say GitHub holds more than the rows returned. */
  total?: number;
  /** Every graphql call appends a line here (`recent` or `search <q>`), so a spec counts them. */
  graphqlLog?: string;
  /**
   * An organization that enforces SAML SSO for the picker's graphql answers: the good rows, then the
   * refusal and its authorize link, and exit 1, as `gh api graphql` does when errors arrive beside data.
   */
  listSso?: string;
  /** A graphql call waits until this file exists before answering, so a spec can look at the picker while GitHub has not. */
  graphqlHoldFile?: string;
}

/** Where a spec scripts `FAKE_GH`'s clone behavior for one daemon. */
export function ghCloneScriptPath(home: string): string {
  return join(home, "gh-clone-script.json");
}

/** Script what `gh` answers the clone service, from now on. Re-read by the fake per call. */
export function writeGhCloneScript(home: string, script: FakeGhCloneScript): void {
  writeFileSync(ghCloneScriptPath(home), JSON.stringify(script, null, 2));
}

/**
 * The stand-in `gh`, so a spec can watch what the daemon asks GitHub to do - and so that it
 * never actually asks.
 *
 * This one is not a cost dam like the agent fakes; it is a BLAST dam. `gh issue create` files
 * an issue into a repository other people are watching, and it cannot be taken back by
 * deleting a row here - so the one place that could do it for real is redirected at this,
 * through `MISSION_GH_BIN` (see `ghBin()` in `src/server/config.ts`). Without it a suite run
 * on a developer's machine, where `gh` is signed in, would file a real issue on every pass.
 *
 * That override is whole-codebase rather than push-only, which has a consequence this fake
 * owns: the PR poller reaches it too. Its `gh pr list --json …` output is parsed as JSON, and
 * a fake that printed nothing would turn every existing spec's PR lookup into a parse error,
 * so `pr list` and `issue list` answer with an empty array - "nothing found", the state every
 * spec that does not care about a PR is already in.
 *
 * A spec that DOES care writes `MC_E2E_GH_PRS` (see `writeGhPullRequests`), and then `pr list`
 * answers for the checkout it was run in and `pr view` answers for the url it was asked about.
 * Keyed on the cwd because that is the only thing that distinguishes one repository's pull
 * request from another's here: a multi-repo task cuts the SAME branch name in every repo, so
 * `--head` cannot tell them apart, and the daemon's whole per-repo fan-out is the claim that
 * it asks in each worktree separately. Re-read on every call, so a spec can merge one pull
 * request and leave its sibling open between two polls.
 *
 * The record it writes is the assertion surface: the argv carries the title, the body and one
 * `--label` per label the source sweeps on, and the cwd is the repo the issue is filed
 * against - which is where a push aimed at the wrong repository would show up.
 *
 * CommonJS `require`, for the reason `FAKE_CMUX` gives: the file is extension-less, which Node
 * treats as CJS, and an `import` here would crash at spawn time in a way that reads as a
 * missing `gh` rather than as a broken fixture.
 */
const FAKE_GH = `#!/usr/bin/env node
const { mkdirSync, writeFileSync, renameSync } = require("node:fs");
const { join } = require("node:path");
const argv = process.argv.slice(2);
const dir = process.env.MC_E2E_RECORD_DIR;
if (dir) {
  mkdirSync(dir, { recursive: true });
  const stamp = \`\${Date.now()}-\${process.pid}\`;
  const pending = join(dir, \`.pending-gh-\${stamp}\`);
  writeFileSync(pending, JSON.stringify({ argv, cwd: process.cwd() }, null, 2));
  renameSync(pending, join(dir, \`gh-\${stamp}.json\`));
}
const command = argv.join(" ");
/** Whatever the spec last scripted, re-read per call. Absent or unreadable means none. */
function scriptedPrs() {
  const path = process.env.MC_E2E_GH_PRS;
  if (!path) return [];
  try {
    return JSON.parse(require("node:fs").readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}
/**
 * The product-report script, re-read per call. Absent means the working default: every
 * preflight question answers yes and a create succeeds, which is what a spec that does not
 * care about this path already expects.
 */
function productScript() {
  const fallback = { preflight: "ok", issueCreate: "created" };
  const path = process.env.MC_E2E_GH_PRODUCT;
  if (!path) return fallback;
  try {
    return { ...fallback, ...JSON.parse(require("node:fs").readFileSync(path, "utf8")) };
  } catch {
    return fallback;
  }
}
/** The write-back script, re-read per call. Absent means both verbs succeed. */
function writebackScript() {
  const fallback = { comment: "ok", close: "ok" };
  const path = process.env.MC_E2E_GH_WRITEBACK;
  if (!path) return fallback;
  try {
    return { ...fallback, ...JSON.parse(require("node:fs").readFileSync(path, "utf8")) };
  } catch {
    return fallback;
  }
}
/** The clone script, re-read per call. Absent means signed in as ada, knowing no repository. */
function cloneScript() {
  const path = process.env.MC_E2E_GH_CLONE;
  if (!path) return {};
  try {
    return JSON.parse(require("node:fs").readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}
const clone = cloneScript();
/** Only a spec that scripted the clone service gets its gh api user answers; the Inspector's own login read keeps its fixed bot login. */
const cloneScripted = Object.keys(clone).length > 0;
/** What a signed-out gh prints, and its exit code. */
function signedOutExit() {
  process.stderr.write("To get started with GitHub CLI, please run:  gh auth login\\n");
  process.exit(4);
}
const REQUIRED_LABELS = ${JSON.stringify(PRODUCT_ISSUE_REQUIRED_LABELS)};
const product = productScript();
/** Fail exactly the scripted preflight question, the way the real CLI fails it. */
function preflightRefusal(stage) {
  if (product.preflight !== stage) return false;
  process.stderr.write(product.preflightError || stage + " unavailable\\n");
  process.exit(1);
}
if (argv[0] === "--version") {
  preflightRefusal("gh-unavailable");
  process.stdout.write(
    product.preflight === "gh-version"
      ? "gh version 2.98.0 (fake)\\n"
      : "gh version 2.101.0 (2026-09-15)\\nhttps://github.com/cli/cli/releases/tag/v2.101.0\\n",
  );
} else if (command.startsWith("auth status")) {
  preflightRefusal("gh-auth");
  if (clone.signedOut) {
    process.stderr.write("You are not logged into any GitHub hosts. To log in, run: gh auth login\\n");
    process.exit(1);
  }
  process.stdout.write("Logged in to github.com as fake\\n");
} else if (command.startsWith("auth login")) {
  // Only a record: the sign-in the daemon opens runs in a terminal the e2e fake never executes.
  process.stdout.write("fake gh: sign-in is not performed\\n");
} else if (cloneScripted && argv[0] === "api" && argv[1] === "user") {
  if (clone.signedOut) signedOutExit();
  process.stdout.write((clone.login || "ada") + "\\n");
} else if (cloneScripted && argv[0] === "api" && argv[1].startsWith("user/orgs")) {
  if (clone.signedOut) signedOutExit();
  for (const org of clone.orgs || []) process.stdout.write(org + "\\n");
} else if (command.startsWith("repo view") && (argv[argv.indexOf("--json") + 1] || "").includes("viewerPermission")) {
  // The clone service's read (it asks for \`viewerPermission\`). The product reporter's preflight and the
  // pull-request default-branch read also pass --json, with other fields, and keep their own answers.
  if (clone.signedOut) signedOutExit();
  const target = argv[2];
  const org = (clone.sso || []).find((name) => target.toLowerCase().startsWith(name.toLowerCase() + "/"));
  if (org) {
    process.stderr.write("GraphQL: Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization. (repository)\\n");
    process.stderr.write("Authorize in your web browser:  https://github.com/orgs/" + org + "/sso?authorization_request=abc123\\n");
    process.exit(1);
  }
  if (!(clone.known || []).some((slug) => slug.toLowerCase() === target.toLowerCase())) {
    process.stderr.write("GraphQL: Could not resolve to a Repository with the name '" + target + "'. (repository)\\n");
    process.exit(1);
  }
  const holdFile = (clone.viewHolds || {})[target] || clone.viewHoldFile;
  if (holdFile) {
    const fs = require("node:fs");
    const until = Date.now() + 60000;
    while (!fs.existsSync(holdFile) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  const [owner] = target.split("/");
  process.stdout.write(JSON.stringify({
    nameWithOwner: target, visibility: "PUBLIC", isFork: false, parent: null, isArchived: false,
    diskUsage: clone.sizeKb || 120, defaultBranchRef: { name: "main" }, viewerPermission: "WRITE",
    owner: { login: owner },
  }) + "\\n");
} else if (cloneScripted && argv[0] === "api" && argv[1] === "rate_limit") {
  // GitHub's own figure, free of charge: what the picker reads before its first graphql call.
  if (clone.signedOut) signedOutExit();
  const rate = clone.rate || { remaining: 4900, resetAt: "2999-01-01T00:00:00Z" };
  const reset = Math.floor(Date.parse(rate.resetAt) / 1000);
  process.stdout.write(JSON.stringify({ resources: { graphql: { limit: 5000, remaining: rate.remaining, reset } } }) + "\\n");
} else if (cloneScripted && command.startsWith("api graphql") && argv.some((a) => a.includes("repositories(") || a.includes("search("))) {
  // The picker's GitHub group. \`viewer.repositories\` (no \`q\`) is the recent list; \`search(\` carries \`-f q=<text> in:name ...\`.
  if (clone.signedOut) signedOutExit();
  const fs = require("node:fs");
  const doc = argv.find((a) => a.startsWith("query=")) || "";
  const searching = doc.includes("search(");
  const qArg = argv.find((a) => a.startsWith("q0=")) || "q0=";
  const needle = qArg.slice(3).split(/\\s+/)[0].toLowerCase();
  if (clone.graphqlLog) fs.appendFileSync(clone.graphqlLog, (searching ? "search " + qArg.slice(3) : "recent") + "\\n");
  if (clone.graphqlHoldFile) {
    const until = Date.now() + 60000;
    while (!fs.existsSync(clone.graphqlHoldFile) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  const all = (clone.repositories || []).map((entry) => typeof entry === "string" ? { slug: entry } : entry);
  // GitHub leaves forks out of a repository search unless the query asks for them.
  const withForks = qArg.includes("fork:true");
  const picked = all.filter((entry) => !searching || (entry.slug.split("/")[1].toLowerCase().includes(needle) && (withForks || !entry.fork))).slice(0, searching ? 20 : 30);
  const nodes = picked.map((entry, index) => ({
    name: entry.slug.split("/")[1], owner: { login: entry.slug.split("/")[0] }, visibility: entry.visibility || "PUBLIC",
    isFork: Boolean(entry.fork), isArchived: Boolean(entry.archived), pushedAt: "2026-12-1" + (index % 9) + "T10:00:00Z", diskUsage: 120 + index,
  }));
  const total = clone.total !== undefined ? clone.total : nodes.length;
  const rate = clone.rate || { remaining: 4900, resetAt: "2999-01-01T00:00:00Z" };
  const data = searching
    ? { s0: { repositoryCount: total, nodes } }
    : { viewer: { repositories: { totalCount: total, nodes } } };
  const body = { data: { ...data, rateLimit: rate } };
  if (clone.listSso) {
    const message = "Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.";
    process.stdout.write(JSON.stringify({ ...body, errors: [{ type: "FORBIDDEN", message }] }) + "\\n");
    process.stderr.write("gh: " + message + "\\nAuthorize in your web browser:  https://github.com/orgs/" + clone.listSso + "/sso?authorization_request=abc123\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(body) + "\\n");
} else if (command.startsWith("repo clone")) {
  if (clone.signedOut) signedOutExit();
  const fs = require("node:fs");
  const slug = argv[2];
  const dest = argv[3];
  const mode = clone.clone || "ok";
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  if (mode === "network") {
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(require("node:path").join(dest, ".partial"), "partial");
    process.stderr.write("fatal: unable to access 'https://github.com/" + slug + "/': Could not resolve host: github.com\\n");
    process.exit(128);
  }
  if (mode === "progress") {
    for (let i = 10; i <= 80; i += 10) { process.stderr.write("Receiving objects: " + i + "% (" + i + "/100)\\r"); sleep(40); }
  }
  if (mode === "hold") {
    // A partial checkout is on disk while it is held, so cancelling must remove it.
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(require("node:path").join(dest, ".partial"), "partial");
    process.stderr.write("Receiving objects:  40% (40/100)\\r");
    const until = Date.now() + 60000;
    while (clone.holdFile && !fs.existsSync(clone.holdFile) && Date.now() < until) sleep(50);
    fs.rmSync(dest, { recursive: true, force: true });
  }
  const git = require("node:child_process").spawnSync("git", ["clone", "--quiet", "--no-hardlinks", clone.bare, dest], { stdio: "inherit" });
  if (git.status !== 0) process.exit(git.status || 1);
  // As gh leaves it: origin is the repository's GitHub address.
  require("node:child_process").spawnSync("git", ["-C", dest, "remote", "set-url", "origin", "https://github.com/" + slug + ".git"]);
  // And later fetches go to the fixture's bare repository, never to GitHub, so a dispatch into the clone needs no network.
  require("node:child_process").spawnSync("git", ["-C", dest, "config", "url." + clone.bare + ".insteadOf", "https://github.com/" + slug + ".git"]);
  process.stderr.write("Receiving objects: 100% (2/2), done.\\nResolving deltas: 100% (1/1), done.\\n");
} else if (command.startsWith("repo view")) {
  preflightRefusal("repository");
  process.stdout.write((argv[2] || "acme/public-issues") + "\\n");
} else if (argv[0] === "api" && command.includes("/labels")) {
  // The --slurp form prints one array of PAGES, each a page of label objects. The daemon parses
  // exactly that shape, so the fake has to nest rather than print a flat list.
  const names = product.preflight === "labels"
    ? REQUIRED_LABELS.filter((name) => name !== "usability")
    : (product.labels || REQUIRED_LABELS);
  process.stdout.write(JSON.stringify([names.map((name) => ({ name }))]) + "\\n");
} else if (command.startsWith("issue comment") || command.startsWith("issue close")) {
  // The two write-back verbs. Recorded above like everything else, so a spec reads the body
  // and the close reason off the argv - and nothing is published either way.
  const verb = argv[1] === "comment" ? "comment" : "close";
  const script = writebackScript();
  const mode = script[verb];
  if (mode === "no-answer") {
    process.kill(process.pid, "SIGKILL");
  } else if (mode === "already-closed" && verb === "close") {
    process.stderr.write("issue is already closed\\n");
    process.exit(1);
  } else if (mode === "refused") {
    process.stderr.write((script.error || ("could not " + verb + " issue: HTTP 403 (fake)")) + "\\n");
    process.exit(1);
  }
} else if (command.startsWith("issue create") && command.includes("${PRODUCT_ISSUE_STATUS_LABEL}")) {
  // A product report, distinguished from every other \`issue create\` by the fixed triage
  // label only the product reporter attaches. Task sources and the PR path keep their
  // existing behavior below.
  const target = argv[argv.indexOf("--repo") + 1];
  const issueUrl = "https://github.com/" + target + "/issues/4242";
  if (product.issueCreate === "refused") {
    process.stderr.write("could not create issue: label not found\\n");
    process.exit(1);
  } else if (product.issueCreate === "unknown") {
    // The shape the daemon must treat as "may have happened": exit 0, no URL.
    process.stdout.write("\\n");
  } else if (product.issueCreate === "partial") {
    process.stdout.write(issueUrl + "\\n");
    process.stderr.write("failed to upload second.png: request failed\\n");
    process.exit(1);
  } else if (product.issueCreate === "partial-no-url") {
    process.stderr.write("attachment publication failed before gh returned the issue URL\\n");
    process.exit(1);
  } else {
    process.stdout.write(issueUrl + "\\n");
  }
} else if (command.startsWith("issue create")) {
  // What the real gh prints on success: the URL of the issue in the requested repository,
  // and nothing else. Task sources always pass --repo (a blank Repository resolves to the
  // fixture checkout's origin, mc-e2e-fixture/<name>); the acme/demo-repo fallback only
  // answers a create that names none.
  const repoIndex = argv.indexOf("--repo");
  const requested = repoIndex >= 0 ? argv[repoIndex + 1] : "acme/demo-repo";
  const parts = requested.split("/");
  const host = parts.length === 3 ? parts.shift() : "github.com";
  process.stdout.write("https://" + host + "/" + parts.join("/") + "/issues/123\\n");
} else if (argv.some(arg => arg.includes("/activity?") || arg.includes("/git/commits/"))) {
  const pr = scriptedPrs().find(p => p.cwd === process.cwd() && p.openingCommit);
  if (!pr) process.exit(1);
  const { sha, tree } = pr.openingCommit;
  const ref = "refs/heads/" + pr.headRefName;
  if (argv.some(arg => arg.endsWith("/git/commits/" + sha))) {
    process.stdout.write(JSON.stringify({ sha, tree: { sha: tree } }));
  } else {
    process.stdout.write(JSON.stringify([
      { id: 2, ref, before: sha, after: pr.headRefOid, activity_type: "push",
        timestamp: new Date(Date.parse(pr.createdAt) + 5000).toISOString() },
      { id: 1, ref, before: "0".repeat(40), after: sha, activity_type: "branch_creation", timestamp: pr.createdAt },
    ]));
  }
} else if (command.startsWith("api graphql") && argv.some((a) => a.includes("reviewThreads"))) {
  const numberArg = argv.find((a) => a.startsWith("number="));
  const pr = scriptedPrs().find((p) => p.cwd === process.cwd() && String(p.number) === numberArg?.slice(7));
  // GitHub's CI trigger for a pull request: one run when it opens and one per new head
  // (pull_request opened / synchronize). The ledger keys a run by pull request and head, so
  // reading the same head again starts nothing. See \`readGhCiRuns\`.
  let firstObservation = false;
  if (pr && pr.state === "OPEN" && !pr.reviewError) {
    const fs = require("node:fs");
    const ledger = process.env.MC_E2E_GH_PRS.slice(0, -".json".length) + "-ci-runs.json";
    let runs = [];
    try { runs = JSON.parse(fs.readFileSync(ledger, "utf8")); } catch {}
    if (!runs.some((run) => run.number === pr.number && run.headSha === pr.headRefOid)) {
      firstObservation = true;
      runs.push({ number: pr.number, headSha: pr.headRefOid, event: runs.some((run) => run.number === pr.number) ? "synchronize" : "opened" });
      fs.writeFileSync(ledger + ".tmp", JSON.stringify(runs));
      fs.renameSync(ledger + ".tmp", ledger);
    }
  }
  if (pr?.reviewError) process.stdout.write(JSON.stringify({ errors: [{ message: "scripted provider unavailable" }] }));
  else process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: pr ? {
    state: pr.state, headRefOid: pr.headRefOid, headRefName: pr.headRefName ?? "fix",
    headRepository: pr.headRepository ? { nameWithOwner: pr.headRepository } : null,
    baseRefName: pr.baseRefName ?? "main",
    baseRefOid: (firstObservation ? pr.openingCommit?.baseSha : null) ?? pr.baseRefOid ?? "ba5e".repeat(10),
    mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null, mergedAt: pr.mergedAt ?? null,
    repository: { defaultBranchRef: { name: pr.defaultBranch ?? "main" } },
    ...(pr.checkRollupState || pr.headTreeOid ? { reviewDecision: null, commits: { nodes: [{ commit: {
      oid: pr.headRefOid, tree: pr.headTreeOid ? { oid: pr.headTreeOid } : undefined,
      statusCheckRollup: pr.checkRollupState ? { state: pr.checkRollupState,
        contexts: { pageInfo: { hasNextPage: false }, nodes: pr.checkContexts } } : null,
    } }] } } : {}),
    isDraft: false, title: "CodeRabbit fixture PR", body: "", createdAt: pr.createdAt,
    ...(pr.mergeGate ? { mergeable: pr.mergeGate.mergeable ?? "MERGEABLE", reviewDecision: null,
      commits: { nodes: [{ commit: {
        ...(pr.headTreeOid ? { oid: pr.headRefOid, tree: { oid: pr.headTreeOid } } : {}),
        statusCheckRollup: { state: pr.mergeGate.checks },
      } }] } } : {}),
    reviewThreads: pr.reviewThreads ?? { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    comments: pr.issueComments ?? { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    reviews: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
  } : null } } }));
} else if (command.startsWith("api graphql") && argv.some((a) => a.includes("mergeCommit"))) {
  // The small pull-request refs read Stacked pull requests makes (state, draft, head, base,
  // merge commit). Answered by number from ANY checkout: the daemon asks from the
  // prerequisite's repository root, not from the worktree that opened the pull request.
  const numberArg = argv.find((a) => a.startsWith("number="));
  const pr = scriptedPrs().find((p) => String(p.number) === numberArg?.slice(7));
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: pr ? {
    state: pr.state, isDraft: pr.isDraft === true, headRefOid: pr.headRefOid, headRefName: pr.headRefName ?? "fix",
    baseRefName: pr.baseRefName ?? "main", baseRefOid: pr.baseRefOid ?? "ba5e".repeat(10),
    mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null, mergedAt: pr.mergedAt ?? null,
    repository: { defaultBranchRef: { name: "main" } },
  } : null } } }));
 } else if (command.startsWith("api graphql") && argv.some((a) => a.includes("mergeStateStatus"))) {
  const numberArg = argv.find((a) => a.startsWith("number="));
  const pr = scriptedPrs().find((p) => p.cwd === process.cwd() && String(p.number) === numberArg?.slice(7));
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: pr?.branchUpdate ? {
    state: pr.state, isDraft: pr.branchUpdate.isDraft ?? false, headRefOid: pr.headRefOid,
    baseRefOid: pr.branchUpdate.baseRefOid, baseRefName: "main", mergeable: "MERGEABLE",
    mergeStateStatus: pr.branchUpdate.mergeStateStatus, reviewDecision: pr.branchUpdate.reviewDecision ?? null,
    commits: { nodes: [{ commit: { oid: pr.headRefOid,
      statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: pr.checkContexts ?? [] } } } }] },
  } : null } } }));
} else if (argv[0] === "api" && argv[2] === "PUT" && (argv[3] || "").includes("/pulls/") && (argv[3] || "").endsWith("/merge")) {
  // YOLO mode's merge: a compare-and-swap on the head it evaluated. GitHub refuses a stale head
  // (409); otherwise the scripted pull request reads as merged from now on. The body is recorded
  // beside the argv so a spec can read which head the daemon asked to land.
  let input = "";
  try { input = require("node:fs").readFileSync(0, "utf8"); } catch {}
  if (dir) writeFileSync(join(dir, \`gh-merge-\${Date.now()}-\${process.pid}.json\`), JSON.stringify({ argv, input }, null, 2));
  // Scoped to the endpoint's repository as well as its number: two repositories can both have a
  // pull request with the same number, and only the addressed one may be read or merged.
  const [, owner, repo, , number] = (argv[3] || "").split("/");
  const path = process.env.MC_E2E_GH_PRS;
  const addressed = (p) => p.url === "https://github.com/" + owner + "/" + repo + "/pull/" + number;
  const pr = scriptedPrs().find(addressed);
  let sha = null;
  try { sha = JSON.parse(input).sha; } catch {}
  if (!pr || pr.headRefOid !== sha || !path) {
    process.stderr.write("HTTP 409: Head branch was modified (fake)\\n");
    process.exitCode = 1;
  } else {
    const now = new Date().toISOString();
    writeFileSync(path, JSON.stringify(scriptedPrs().map((p) => (addressed(p)
      ? { ...p, state: "MERGED", mergedAt: now, mergeCommit: "f".repeat(40) } : p)), null, 2));
    process.stdout.write(JSON.stringify({ merged: true, sha: "f".repeat(40) }) + "\\n");
  }
} else if (argv[0] === "api" && argv[2] === "PUT" && (argv[3] || "").endsWith("/update-branch")) {
  const number = argv[3].split("/").at(-2);
  const pr = scriptedPrs().find((p) => p.cwd === process.cwd() && String(p.number) === number);
  if (pr?.branchUpdate?.refusal) { process.stderr.write(pr.branchUpdate.refusal); process.exitCode = 1; }
  else process.stdout.write(JSON.stringify({ message: "Updating pull request branch." }));
} else if (command.startsWith("api graphql") && argv.some((a) => a.includes("statusCheckRollup"))) {
  // The branch poller confirming a re-run before it clears a failure: the head commit's checks
  // with their app and event. Answered for the checkout it was run in, like \`pr list\`.
  const numberArg = argv.find((a) => a.startsWith("number="));
  const pr = scriptedPrs().find((p) => p.cwd === process.cwd() && String(p.number) === numberArg?.slice(7));
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: pr && pr.checkContexts ? {
    commits: { nodes: [{ commit: { oid: pr.headRefOid,
      statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: pr.checkContexts } } } }] },
  } : null } } }));
} else if (argv[0] === "api" && (argv[1] || "").includes("/compare/")) {
  let statuses = {};
  try { statuses = JSON.parse(require("node:fs").readFileSync(process.env.MC_E2E_GH_PRS.slice(0, -".json".length) + "-compare.json", "utf8")); } catch {}
  const pair = (argv[1] || "").split("/compare/")[1];
  if (statuses[pair]) process.stdout.write(statuses[pair] + "\\n");
  else { process.stderr.write("HTTP 404: No common ancestor (fake)\\n"); process.exitCode = 1; }
} else if (argv[0] === "api" && argv.includes("Accept: application/vnd.github.v3.diff")) {
  const pr = scriptedPrs().find(p => typeof p.diff === "string" && p.cwd === process.cwd() && argv[1] === "repos/" +
    new URL(p.url).pathname.slice(1).replace("/pull/", "/pulls/"));
  process.stdout.write(pr?.diff ?? "");
} else if (argv[0] === "api" && argv[1] === "user") {
  // The Inspector's identity check (\`gh api user --jq .login\`): a fixed bot login, so a
  // spec that arms the Inspector reaches its merge gate instead of abstaining.
  process.stdout.write("mission-e2e-bot\\n");
} else if (argv[0] === "api" && argv[1] === "--method" && argv[2] === "PATCH" && (argv[3] || "").split("/").at(-2) === "pulls") {
  // A pull request base edit. The body is recorded beside the argv so a spec can read WHICH
  // base the daemon asked for; nothing is published.
  let input = "";
  try { input = require("node:fs").readFileSync(0, "utf8"); } catch {}
  if (dir) {
    writeFileSync(join(dir, \`gh-patch-\${Date.now()}-\${process.pid}.json\`), JSON.stringify({ argv, input }, null, 2));
  }
  // GitHub applies the edit: the scripted pull request reads the new base from now on, so a
  // daemon that reconciles the base every tick sees it settled rather than asking again.
  try {
    const base = JSON.parse(input).base;
    const number = (argv[3] || "").split("/").at(-1);
    const path = process.env.MC_E2E_GH_PRS;
    if (typeof base === "string" && path) {
      const prs = scriptedPrs().map((p) => (String(p.number) === number ? { ...p, baseRefName: base } : p));
      writeFileSync(path, JSON.stringify(prs, null, 2));
    }
  } catch {}
  process.stdout.write("{}\\n");
} else if (command.startsWith("pr view")) {
  const url = argv[2];
  const found = scriptedPrs().find((pr) => pr.url === url);
  if (found) process.stdout.write(JSON.stringify({ state: found.state, mergedAt: found.mergedAt ?? null }) + "\\n");
} else if (command.startsWith("pr list")) {
  const openOnly = argv[argv.indexOf("--state") + 1] === "open";
  const here = scriptedPrs().filter((pr) => pr.cwd === process.cwd() && (!pr.openListOnly || openOnly));
  process.stdout.write(JSON.stringify(here) + "\\n");
} else if (command.startsWith("issue list") || command.startsWith("issue view")) {
  let refusal = "";
  try { refusal = require("node:fs").readFileSync(process.env.MC_E2E_GH_ISSUE_LIST_REFUSAL, "utf8"); } catch {}
  if (refusal && command.startsWith("issue list")) {
    process.stderr.write(refusal);
    process.exit(1);
  }
  let items = [];
  try { items = JSON.parse(require("node:fs").readFileSync(process.env.MC_E2E_GH_ISSUES, "utf8")); } catch {}
  if (command.startsWith("issue list")) {
    process.stdout.write(JSON.stringify(items.filter((item) => item.discoverable !== false)) + "\\n");
  } else {
    const item = items.find((item) => item.url === argv[2]);
    if (!item) { process.stderr.write("issue not found\\n"); process.exitCode = 1; }
    else process.stdout.write(JSON.stringify(item) + "\\n");
  }
}
`;

/**
 * The stand-in `jira`, and the sharpest blast dam in this file.
 *
 * `gh issue create` publishes something new, which a person can delete. A Jira write-back
 * MOVES AN ISSUE: `jira issue move MC-431 "Done"` transitions a ticket in somebody's
 * project, on a board other people are working from, and nothing here takes that back. On a
 * machine where the operator ran `jira init` - which is every machine this source was built
 * for - an unfaked binary would do exactly that during a suite run. `jiraBin()`
 * (`src/server/config.ts`) is the single seam every `jira` subprocess resolves through, so
 * `MISSION_JIRA_BIN` closes the sweep and both write-back verbs with one variable.
 *
 * It answers rather than merely exiting, for the reason `FAKE_GH` does: the override is
 * whole-codebase, so a Jira source's sweep reaches this too, and `--raw` output that was not
 * JSON would turn a preflight into a parse error instead of the empty, healthy filter every
 * spec that does not care about Jira is already in.
 *
 * CommonJS `require`, for the reason `FAKE_CMUX` gives: the file is extension-less, which
 * Node treats as CJS, and an `import` here would crash at spawn time in a way that reads as
 * a missing `jira` rather than as a broken fixture.
 */
const FAKE_JIRA = `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const argv = process.argv.slice(2);
const dir = process.env.MC_E2E_RECORD_DIR;
if (dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, \`jira-\${Date.now()}-\${process.pid}.json\`),
    JSON.stringify({ argv, cwd: process.cwd() }, null, 2),
  );
}
const command = argv.join(" ");
if (command.startsWith("issue list")) {
  // The envelope both rungs read, holding nothing: a filter that is simply up to date.
  process.stdout.write('{"issues":[]}\\n');
} else if (command.startsWith("issue comment add") || command.startsWith("issue move")) {
  // What the real CLI prints on success. The record above is the assertion surface.
  process.stdout.write("done\\n");
} else if (argv[0] === "version" || argv[0] === "--version") {
  process.stdout.write("jira version 1.5.0 (fake)\\n");
}
`;

/** Read-only acli contract. Mutable canned state lets specs model a profile switch. */
const FAKE_ACLI = `#!/usr/bin/env node
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const argv = process.argv.slice(2);
const dir = process.env.MC_E2E_RECORD_DIR;
if (dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, \`acli-\${Date.now()}-\${process.pid}.json\`),
    JSON.stringify({ argv, cwd: process.cwd() }, null, 2));
}
const file = dir && join(dir, "fake-acli-state.json");
const state = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const command = argv.slice(0, 3).join(" ");
if (argv[0] === "--version") {
  process.stdout.write("acli version 0.0.0 (fake)\\n");
} else if (state.unauthorized) {
  process.stderr.write("✗ Error: unauthorized: use 'acli jira auth login' to authenticate\\n");
  process.exitCode = 1;
} else if (command === "jira auth status") {
  process.stdout.write(\`✓ Authenticated\\n  Site: \${state.site || "example.atlassian.net"}\\n  Email: operator@example.invalid\\n  Authentication Type: oauth\\n\`);
} else if (command === "jira workitem search") {
  if (state.searchError) {
    process.stderr.write("✗ Error: " + state.searchError + "\\n");
    process.exitCode = 1;
  } else {
    const limit = Number(argv[argv.indexOf("--limit") + 1]);
    process.stdout.write(JSON.stringify((state.issues || []).slice(0, limit)) + "\\n");
    if (file && state.afterSearchSite) {
      writeFileSync(file, JSON.stringify({ ...state, site: state.afterSearchSite }));
    }
  }
} else if (command === "jira workitem view") {
  if (state.viewError || (state.transitioned && state.confirmError)) {
    process.stderr.write("✗ Error: cannot read issue (fake)\\n");
    process.exitCode = 1;
  } else {
    process.stdout.write(JSON.stringify({
      key: argv[3], self: state.self || "https://jira-prod-us-0-0.prod.atl-paas.net/rest/api/3/issue/1",
      fields: {
        status: {
          name: state.status || "In Review",
          ...(state.statusCategory ? { statusCategory: { key: state.statusCategory } } : {}),
        },
      },
      transitions: state.transitions ?? null,
    }) + "\\n");
  }
} else if (command === "jira workitem comment" || command === "jira workitem transition") {
  const transition = command.endsWith("transition");
  const mode = transition ? state.transition : state.comment;
  if (mode === "no-answer") {
    process.kill(process.pid, "SIGKILL");
  } else if (mode === "refused") {
    process.stderr.write("✗ Error: " + (state.reason || "Not allowed from this status (fake)") + "\\n");
    process.exitCode = 1;
  } else {
    const key = argv[argv.indexOf("--key") + 1];
    const result = mode === "json-failure" ? [{ key, success: false, error: state.reason || "Workflow refused (fake)" }]
      : mode === "unrecognized" ? { message: "Operation processed (fake)" }
      : { key, success: true, ...(state.writeSelf ? { self: state.writeSelf } : {}) };
    process.stdout.write(JSON.stringify(state.writeEnvelope ? { [state.writeEnvelope]: result } : result) + "\\n");
    if (file) writeFileSync(file, JSON.stringify({ ...state,
      ...(transition ? { transitioned: true,
        status: mode === "json-failure" || mode === "unchanged" ? state.status || "In Review" : argv[argv.indexOf("--status") + 1],
      } : {}),
      ...(state.afterWriteSite ? { site: state.afterWriteSite } : {}),
    }));
  }
} else {
  process.stderr.write("fake acli refuses unsupported commands\\n");
  process.exitCode = 1;
}
`;

/**
 * The stand-in `caffeinate`, so the keep-awake spec can drive the real manager, routes
 * and SSE path without ever touching host power settings - `MISSION_KEEP_AWAKE_BIN`
 * makes this the provider under test on any platform, which is how Linux CI runs it.
 *
 * It records its argv at start (the assertion surface: `-i -w <daemon PID>` either
 * shows up exactly or provably does not) and an exit record when it goes, then behaves
 * like the real thing: it stays alive until SIGTERM, and it honours `-w <pid>` by
 * exiting when the watched process disappears - which is what keeps a SIGKILLed test
 * daemon from leaking an immortal fake into the operator's process table.
 *
 * CommonJS `require` for the reason FAKE_CMUX gives: the file is extension-less, which
 * Node treats as CJS.
 */
const FAKE_KEEP_AWAKE = `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.env.MC_E2E_RECORD_DIR;
const record = (kind, body) => {
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, \`keep-awake-\${process.pid}-\${kind}.json\`),
    JSON.stringify(body, null, 2),
  );
};
record("start", { argv: process.argv.slice(2), pid: process.pid });
const leave = (reason) => {
  record("exit", { reason });
  process.exit(0);
};
process.on("SIGTERM", () => leave("SIGTERM"));
const at = process.argv.indexOf("-w");
const watched = at >= 0 ? Number(process.argv[at + 1]) : null;
setInterval(() => {
  if (watched === null) return;
  try {
    process.kill(watched, 0);
  } catch {
    leave("watched-pid-gone");
  }
}, 250);
`;

/** Install Codex and the local module its one-shot Voice fixture imports beside it. */
export function writeFakeCodex(path: string): void {
  copyFileSync(fileURLToPath(new URL("./voice-split-answer.ts", import.meta.url)), join(dirname(path), "voice-split-answer.ts"));
  copyFileSync(fileURLToPath(new URL("./fake-codex.mjs", import.meta.url)), path);
  chmodSync(path, 0o755);
}

/**
 * Write the recording fakes into `home` and return their paths.
 *
 * The claude fake is COPIED to an extension-less path rather than symlinked or run in
 * place, because the vendored Agent SDK spawns `node <path>` for anything ending in
 * `.js`/`.mjs`/`.ts`/`.jsx`/`.tsx` and executes everything else directly. Extension-less
 * plus the file's own shebang is the combination that survives that branch.
 */
export function writeFakeAgents(home: string): FakeAgents {
  const binDir = join(home, "fake-bin");
  const recordDir = join(home, "agent-records");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(recordDir, { recursive: true });

  copyFileSync(fileURLToPath(new URL("./fake-repository-review.mjs", import.meta.url)), join(binDir, "fake-repository-review.mjs"));
  writeFileSync(join(binDir, "spoken-reply-probe.mjs"), `export * from ${JSON.stringify(new URL("./spoken-reply-probe.mjs", import.meta.url).href)};`);
  const claude = join(binDir, "fake-claude");
  copyFileSync(fileURLToPath(new URL("./fake-claude.mjs", import.meta.url)), claude);
  chmodSync(claude, 0o755);

  // Copied to an extension-less path for the same reason as its sibling above, though only
  // Claude's vendored SDK actually sniffs the extension: `spawnAppServer` execs the resolved
  // path directly, so the shebang is what picks the interpreter either way.
  const codex = join(binDir, "fake-codex");
  writeFakeCodex(codex);
  writeCodexCatalogMode(home, "success");

  const pi = join(binDir, "fake-pi");
  copyFileSync(fileURLToPath(new URL("./fake-pi.mjs", import.meta.url)), pi);
  chmodSync(pi, 0o755);
  writePiCatalogMode(home, "success");
  // The managed runtime's half of the same dam. Written rather than passed as an env list
  // so a spec can widen it without restarting the daemon.
  writeFileSync(piSdkModelsPath(home), JSON.stringify(FAKE_PI_SDK_MODELS, null, 2));

  const agy = join(binDir, "fake-agy");
  copyFileSync(fileURLToPath(new URL("./fake-agy.mjs", import.meta.url)), agy);
  chmodSync(agy, 0o755);

  const cmux = writeNativeTerminalProbe(binDir, "cmux", FAKE_CMUX);
  const herdr = writeNativeTerminalProbe(binDir, "herdr", FAKE_HERDR);

  // One script under two names; the name picks the role. The core only runs when a daemon
  // opts in with MC_E2E_HERDR_DESKTOP, so these files are inert for every other spec.
  const herdrApp = join(binDir, "fake-herdr-app");
  const herdrCore = join(binDir, "fake-hc");
  for (const bin of [herdrApp, herdrCore]) {
    copyFileSync(fileURLToPath(new URL("./fake-herdr-desktop.cjs", import.meta.url)), bin);
    chmodSync(bin, 0o755);
  }

  const wezterm = join(binDir, "fake-wezterm");
  writeFileSync(wezterm, FAKE_WEZTERM);
  chmodSync(wezterm, 0o755);

  const keepAwake = join(binDir, "fake-caffeinate");
  writeFileSync(keepAwake, FAKE_KEEP_AWAKE);
  chmodSync(keepAwake, 0o755);

  const gh = join(binDir, "fake-gh");
  writeFileSync(gh, FAKE_GH);
  chmodSync(gh, 0o755);

  const jira = join(binDir, "fake-jira");
  writeFileSync(jira, FAKE_JIRA);
  chmodSync(jira, 0o755);

  const acli = join(binDir, "fake-acli");
  writeFileSync(acli, FAKE_ACLI);
  chmodSync(acli, 0o755);

  return { recordDir, bins: { claude, codex, pi, agy, cmux, herdr, herdrApp, herdrCore, wezterm, keepAwake, gh, jira, acli } };
}
