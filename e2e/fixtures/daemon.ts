import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ghProductScriptPath,
  ghWritebackScriptPath,
  ghCloneScriptPath,
  ghIssueListRefusalPath,
  productAuthorizationBinPath,
  productAuthorizationScriptPath,
  writeProductAuthorizationBin,
  ghPullRequestsPath,
  codexCatalogControlPath,
  fakePiSdkModulePath,
  piCatalogControlPath,
  piSdkModelsPath,
  writeFakeAgents,
  writeFakeCodex,
} from "./fake-agents.ts";
import {
  conductorEngineerStatePath,
  FAKE_CONDUCTOR_VERSION,
  makeFakeConductorBundleStale,
  seedConductorInstallerCheckout,
  writeConductorNodeRuntime,
  writeFakeConductor,
  type FakeConductor,
} from "./conductor.ts";
import { tempDir } from "../../test/temp-root.mjs";
import { removeDaemonHome } from "./remove-home.ts";

/**
 * A real Mission Control daemon, isolated from the operator's machine, for a browser to drive.
 *
 * Everything the daemon would otherwise reach for is redirected at a throwaway temp tree:
 * the SQLite database, the workspace it discovers repos in, and - most importantly - the
 * agent binaries it launches. See `fake-agents.ts` for why that last one is what makes this
 * suite free to run.
 */
export interface DaemonHandle {
  /** Origin the dashboard is served from, on an OS-assigned loopback port. */
  baseURL: string;
  /** The throwaway `MISSION_HOME`, holding the DB, the token, and the daemon log. */
  home: string;
  /** Where the fake agent binaries record the argv/env they were launched with. */
  recordDir: string;
  /** The seeded workspace root, normally selected by `MISSION_WORKSPACE_DIRS`. */
  workspace: string;
  /** Absolute path of the seeded git repository a dispatch can branch from. */
  repo: string;
  /**
   * A SECOND seeded repository in the same workspace.
   *
   * Here rather than seeded per spec because a multi-repo dispatch needs it to exist before
   * the daemon does: `listRepos` caches its workspace scan behind a TTL, so a repo created
   * after the first scan can be missing from the picker for reasons that have nothing to do
   * with the spec. Nothing asserts a repo COUNT, so its presence costs the other specs
   * nothing.
   */
  secondRepo: string;
  /**
   * Two checkouts in the same workspace that share a basename, under different parents, or
   * null unless the file asked for them with `test.use({daemonEnv: {MC_E2E_TWIN_REPOS: "1"}})`.
   *
   * The repo picker names a row by its directory name, so this pair is the case where that
   * name is not an identity and the row has to say more. Seeded with the daemon rather than
   * by the spec for `secondRepo`'s reason - the workspace scan is cached, so a repo created
   * after the daemon started can be missing from the picker - and behind a flag because a
   * standing pair would change what every other spec's picker offers.
   */
  twinRepos: [string, string] | null;
  /**
   * Where a spec scripts what the fake `gh` reports, for THIS daemon.
   *
   * On the handle rather than derived in each spec because the daemon has to be told about it
   * at spawn time - the fake reads one env var, and a spec cannot add one afterwards.
   */
  ghPrsPath: string;
  /** Scripted issue discovery and linked reads for task-source specs. */
  ghIssuesPath: string;
  /**
   * Where a spec scripts the fake `gh`'s product-report behavior, for THIS daemon.
   *
   * On the handle for `ghPrsPath`'s reason: the fake reads one env var, set at spawn time.
   */
  ghProductPath: string;
  /**
   * Where a spec scripts the fake `gh`'s write-back behavior, for THIS daemon.
   *
   * On the handle for `ghPrsPath`'s reason: the fake reads one env var, set at spawn time.
   */
  ghWritebackPath: string;
  /** Where a spec scripts the private desktop authorization stand-in. */
  productAuthorizationPath: string;
  /** One JSON line per authorization request the daemon made. */
  productAuthorizationAskedPath: string;
  /**
   * The fake ai-conductor installation this daemon probes, and where a spec scripts the
   * repositories it says it manages.
   *
   * On the handle for `ghPrsPath`'s reason: the fake reads one env var, set at spawn time,
   * so a spec cannot introduce one afterwards.
   */
  conductor: FakeConductor;
  /** Verified local source checkout seeded only for guided-installer specs. */
  conductorCheckout: string | null;
  /** Make the initially missing fake engine resolve on the next real provider probe. */
  installFakeConductor(): void;
  /** Make the opt-in, initially missing fake GitHub CLI resolve on the next Setup read. */
  installFakeGh(): void;
  /** Remove that fake GitHub CLI so a later Setup read observes a regression. */
  removeFakeGh(): void;
  /** Make the next daemon-side fetch from demo-repo's origin report Git's stale-ref race. */
  failNextGitFetchWithRefRace(): void;
  /**
   * Every call to demo-repo's origin since the daemon started, in order: whether it met the
   * armed race, and the command line of the `git` that made it.
   */
  gitFetchRefRaceCalls(): { consumed: boolean; caller: string }[];
  /** Start the real standalone Foreman worker against this isolated daemon and fake agents. */
  startForeman(): Promise<void>;
  /**
   * Everything the daemon has written to stdout/stderr so far. The daemon's structured
   * `[workflow]`/`[llm]` lines are the only view of a server-side failure a spec has -
   * the home dir is deleted on stop, so without this a seeding failure is undebuggable.
   */
  readLog(): string;
  /**
   * SIGKILL the daemon - the CRASH case, with no orderly shutdown of any kind. The
   * port, home and database stay put so `restart()` can bring a successor up on the
   * same coordinates. Exists for the states only an ungraceful death can produce:
   * process-owned state (a keep awake assertion) must be released with no orderly stop,
   * `-w`-style child backstops must fire, and the dashboard must fall to `reconnecting`
   * rather than keep old claims.
   */
  crash(): Promise<void>;
  /** Gracefully suspend SDK sessions, retaining the home and database for restart(). */
  shutdown(): Promise<void>;
  /** Wait for an autonomous graceful shutdown without signalling the daemon. */
  waitForShutdown(): Promise<void>;
  /**
   * Boot a fresh daemon on the same port and home after the previous process exits.
   *
   * `envChanges` alters the successor's environment - an `undefined` value removes a variable -
   * for the states a different launch produces on the same installation, such as a Mac its
   * organization no longer manages.
   */
  restart(envChanges?: Record<string, string | undefined>): Promise<void>;
  /** After crash(), let a desktop fixture own this same isolated daemon via utilityProcess. */
  desktopLaunchConfig(): { entry: string; env: Record<string, string> };
  stop(): Promise<void>;
}

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BOOT_TIMEOUT_MS = 30_000;
const POLL_MS = 100;

/**
 * The feature-flag choices every fixture daemon's fresh database starts with
 * (`MISSION_FEATURE_FLAGS_SEED`, `docs/configuration.md`). An empty value seeds nothing, so the
 * shipped defaults apply: that is `shippedFlagDefaults` in `test.ts`.
 */
export const FIXTURE_FEATURE_FLAGS_SEED = JSON.stringify({ overrides: { copilot: false, achievements: false, voice: false } });

/**
 * A terminal identity for the daemon to leak, seeded so that "it did not leak" can fail.
 *
 * `sdkSubprocessEnv` strips these three before launching an agent, and the launch spec
 * asserts the child received none of them. That assertion is worth nothing unless the
 * daemon HAD them: CI starts with no `TMUX_PANE`, `WEZTERM_PANE` or `TERM_PROGRAM`, so
 * inheriting `process.env` means the fake records `null` whether the stripping still works
 * or not - and a regression that forwarded the daemon's pane down to every session it
 * launches would sail through the one path CI actually requires.
 *
 * The values are deliberately recognisable rather than realistic. If one ever shows up in a
 * recorded invocation, the failure message names exactly what leaked and from where.
 *
 * This is not a hypothetical defect. Inheriting the spawner's pane env once fused two
 * different real cards onto one headless run's uuid, which is what `sdkSubprocessEnv`'s own
 * comment documents.
 */
export const DAEMON_TERMINAL_IDENTITY = {
  TMUX_PANE: "%e2e-daemon-tmux-pane",
  WEZTERM_PANE: "e2e-daemon-wezterm-pane",
  ITERM_SESSION_ID: "w9t9p9:e2e-daemon-iterm-session",
  TERM_PROGRAM: "e2e-daemon-term-program",
} as const;

/**
 * A port the OS has just confirmed is free on loopback.
 *
 * NOT a fixed port derived from the worker index, which is what this was and which had a
 * bad failure mode: if anything already held the port - a concurrent `test:e2e`, a daemon
 * left behind by a killed run, an unrelated local service - the child would fail to bind
 * while `/api/health` kept answering, because the SQUATTER answered it. When the squatter is
 * itself a Mission Control daemon, the service check passes, and the fixture then rewrites
 * that daemon's harness config and dispatches sessions into it. A test suite quietly driving
 * someone else's daemon is the same class of hazard `MISSION_POLL_MS=0` exists to close.
 *
 * Binding port 0 makes the kernel pick, so two workers cannot collide by construction. There
 * is still a window between closing this probe and the daemon binding, which is why the boot
 * check below verifies the daemon's identity rather than trusting the port.
 *
 * Exported for `dev-dashboard.ts`, which needs a second free port on the same terms. A
 * hand-rolled copy there would be a second answer to "is this port free", and the answer
 * that matters is the kernel's.
 */
export async function freeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (typeof address !== "object" || address === null) {
        probe.close(() => reject(new Error("could not read the probe socket's assigned port")));
        return;
      }
      const { port } = address;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * A real git repository for a dispatch to branch a worktree off.
 *
 * Real git rather than a stub directory because dispatch does real work with it - it cuts a
 * worktree and reads the branch. A fixture
 * that only looked like a repo would fail at the first `git` call, inside the daemon, where
 * the failure surfaces as an inscrutable dispatch error rather than as a broken fixture.
 *
 * Exported for the specs that need a SECOND repo in the same workspace - anything asserting
 * that a control is scoped to one repo has to have another one for it to be scoped away from.
 * Routes that take a repo path resolve it to a git root and refuse anything else, so a bare
 * `mkdir` cannot stand in for this.
 */
export function seedRepo(workspace: string, name: string): string {
  const repo = join(workspace, name);
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]): void => {
    execFileSync("git", ["-C", repo, ...args], {
      stdio: "pipe",
      env: { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.com", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.com" },
    });
  };
  execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "pipe" });
  writeFileSync(join(repo, "README.md"), `# ${name}\n`);
  git("add", "-A");
  git("-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "commit", "-qm", "base");
  // Native return resets to the freshly fetched remote default. Give every fixture repo the
  // same local bare origin a real developer clone has, kept outside the scanned workspace so
  // it cannot appear as another dispatch target.
  const origins = join(dirname(workspace), "origins");
  const origin = join(origins, `${name}.git`);
  mkdirSync(origins, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", origin], { stdio: "pipe" });
  // `origin` reads as a GitHub repository, because every `gh` call resolves its `--repo` from
  // it (`checkoutGitHubRepository`) and refuses a checkout that names none; `insteadOf` sends
  // git's own fetches and pushes to the bare repository. The owner matches no spec's PR URLs,
  // so no repository-provenance gate starts accepting one.
  const githubUrl = `https://github.com/mc-e2e-fixture/${name}.git`;
  git("config", `url.${origin}.insteadOf`, githubUrl);
  git("remote", "add", "origin", githubUrl);
  git("push", "-qu", "origin", "main");
  execFileSync("git", ["-C", origin, "symbolic-ref", "HEAD", "refs/heads/main"], { stdio: "pipe" });
  return realpathSync(repo);
}

function geminiReviewDaemon(home: string): string {
  // The worker has a deliberately private environment. Give just this daemon a
  // sibling provider entry point so no test hook or endpoint override ships.
  const root = join(home, "sdk-fixture");
  const entry = join(root, "dist/server/index.mjs");
  const worker = join(root, "dist/repository-mcp");
  mkdirSync(dirname(entry), { recursive: true });
  mkdirSync(worker, { recursive: true });
  copyFileSync(join(REPO_ROOT, "dist/server/index.mjs"), entry);
  for (const file of readdirSync(join(REPO_ROOT, "dist/server"))) {
    if (file !== "index.mjs") symlinkSync(join(REPO_ROOT, "dist/server", file), join(dirname(entry), file));
  }
  for (const path of ["node_modules", "personas", "skills", "dist/native", "dist/mcp", "dist/copilot", "dist/satellites"]) {
    symlinkSync(join(REPO_ROOT, path), join(root, path));
  }
  symlinkSync(join(REPO_ROOT, "dist/repository-mcp/server.mjs"), join(worker, "server.mjs"));
  symlinkSync(join(REPO_ROOT, "dist/repository-mcp/provider.mjs"), join(worker, "real-provider.mjs"));
  copyFileSync(fileURLToPath(new URL("./fake-gemini-review-sdk.mjs", import.meta.url)), join(worker, "provider.mjs"));
  return entry;
}

/**
 * Boot the built daemon bundle against a throwaway state dir and wait for `/api/health`.
 *
 * Runs `dist/server/index.mjs`, not `src/`, because the browser needs `dist/web` to exist
 * anyway - there is no version of this suite that does not require a build first. That is
 * also why this suite lives outside `test/`: everything in `test/` must pass on a fresh
 * checkout without one, and `scripts/smoke-bundles.mjs` already draws that same line.
 * The terminal-boundary opt-in builds this same entry with scripted OS/terminal I/O;
 * dispatch, discovery correlation, Registry, routes and SSE stay production code.
 * `MC_E2E_DAEMON_RUNTIME=electron` runs the bundle under Electron's Node, as the packaged app
 * does, so helpers the daemon forks with its own runtime also run inside Electron.
 */
export async function startDaemon(extraEnv: Record<string, string> = {}): Promise<DaemonHandle> {
  // `realpathSync` because macOS resolves /var -> /private/var, and the daemon reports the
  // resolved cwd for a session. The transcript path is derived from that cwd, so an
  // unresolved fixture path and the daemon's own view would disagree by a prefix and the
  // conversation would silently never be found.
  const home = realpathSync(tempDir("mc-e2e-"));
  // Normally the OS home and the state directory are one temp dir. A real machine keeps them
  // apart - the state directory sits beside `~/workspace`, never around it - and Trusted folders
  // refuses a folder inside Mission Control's state, so a spec that needs the home's default
  // folders trusted on a fresh install (`trusted-folders-defaults.spec.ts`) asks for an OS home of
  // its own with `MC_E2E_HOME_OUTSIDE_STATE`. The seeded workspace lives in that home.
  const osHome = extraEnv.MC_E2E_HOME_OUTSIDE_STATE === "1" ? realpathSync(tempDir("mc-e2e-os-home-")) : home;
  const workspace = join(osHome, "workspace");
  const port = await freeLoopbackPort();
  const { recordDir, bins } = writeFakeAgents(home);
  // agy has run on this machine: its conversation store exists, as it does after a real login.
  // A Resident or session-skills Gemini launch links it into its private `--gemini-dir`.
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  if (extraEnv.MC_E2E_RESUME_PRIVATE_MCP === "1") {
    copyFileSync(join(REPO_ROOT, "dist/mcp/server.mjs"), join(home, "resume-mcp.mjs"));
    extraEnv = { ...extraEnv, MISSION_MCP_SERVER: join(home, "resume-mcp.mjs") };
  }
  writeProductAuthorizationBin(home);
  const herdrEnabled = extraEnv.MC_E2E_HERDR === "1";
  const herdrDesktopEnabled = extraEnv.MC_E2E_HERDR_DESKTOP === "1";
  const piOnLoginShellOnly = extraEnv.MC_E2E_PI_LOGIN_SHELL_ONLY === "1";
  const ghOnLoginShellWithOlderShim = extraEnv.MC_E2E_GH_LOGIN_SHELL_WITH_OLDER_SHIM === "1";
  const piOnVersionManagerShimOnly =
    extraEnv.MC_E2E_PI_VERSION_MANAGER_SHIM_ONLY === "1";
  const codexOnDaemonPathOnly = extraEnv.MC_E2E_CODEX_ON_DAEMON_PATH_ONLY === "1";
  const gitFetchRefRace = extraEnv.MC_E2E_GIT_FETCH_REF_RACE === "1";
  const gitCheckHandBackTimeout = extraEnv.MC_E2E_GIT_CHECK_HAND_BACK_TIMEOUT === "1";
  const gitReviewSnapshotHold = extraEnv.MC_E2E_GIT_REVIEW_SNAPSHOT_HOLD === "1";
  const pluginGitHost = extraEnv.MC_E2E_PLUGIN_GIT_HOST === "1";
  const conductorNodeVersion = extraEnv.MC_E2E_CONDUCTOR_NODE_VERSION;
  const loginShell = join(home, "fake-login-shell");
  const loginPiBin = join(home, "login-bin", "pi");
  const loginGhBin = join(home, "login-bin", "gh");
  const shimGhBin = join(home, ".local", "share", "mise", "shims", "gh");
  const versionManagerPiBin = join(home, "tool-data", "mise-shims", "pi");
  const versionManagerRuntimeBin = join(home, "version-manager-runtime-bin");
  const daemonPathBin = join(home, "daemon-path-bin");
  const gitFetchRefRaceMarker = join(home, "git-fetch-ref-race");
  const gitFetchRefRaceCallsLog = join(home, "git-fetch-ref-race-calls.jsonl");
  // The fetch ref race is not here: it is injected through demo-repo's upload-pack below.
  if (gitCheckHandBackTimeout || gitReviewSnapshotHold || pluginGitHost) {
    const fakeGit = join(home, "bin", "git");
    mkdirSync(dirname(fakeGit), { recursive: true });
    writeFileSync(
      fakeGit,
      [
        "#!/usr/bin/env node",
        "const { existsSync, readFileSync, writeFileSync } = require('node:fs');",
        "const { spawnSync } = require('node:child_process');",
        `const realPath = ${JSON.stringify(process.env.PATH ?? "")};`,
        "const args = process.argv.slice(2);",
        ...(gitCheckHandBackTimeout ? [
          `const stalled = ${JSON.stringify(join(home, "git-check-hand-back-stalled"))};`,
          "const reviews = process.env.MC_E2E_RECORD_DIR + '/coderabbit.jsonl';",
          "if (args.slice(2).join(' ') === 'ls-remote --symref origin HEAD' && !existsSync(stalled)",
          "    && existsSync(reviews) && readFileSync(reviews, 'utf8').includes('\"args\":[\"review\"')) {",
          "  writeFileSync(stalled, '', { flag: 'wx' });",
          // Leave the probe unanswered until the daemon's real 30-second deadline.
          "  setInterval(() => {}, 1000);",
          "  return;",
          "}",
        ] : []),
        ...(gitReviewSnapshotHold ? [
          `const hold = ${JSON.stringify(join(home, "git-review-snapshot-hold"))};`,
          `const held = ${JSON.stringify(join(home, "git-review-snapshot-held"))};`,
          // Review-snapshot creation checks HEAD's tree under its explicit Git identity.
          // The pre-acceptance repository probe does not use this identity.
          "if (process.env.GIT_AUTHOR_EMAIL === 'mission-control@localhost' && args[2] === 'rev-parse'",
          "    && args[3] === '--verify' && args[4]?.endsWith('^{tree}') && existsSync(hold)) {",
          "  writeFileSync(held, '');",
          "  const parent = process.ppid;",
          "  setInterval(() => { if (process.ppid !== parent || !existsSync(hold)) process.exit(1); }, 50);",
          "  return;",
          "}",
        ] : []),
        // `PluginGitHost` in `plugins.ts`: one https address that is a folder of this test.
        ...(pluginGitHost ? [
          `const web = ${JSON.stringify(`file://${join(home, "plugin-git-host")}/`)};`,
          "args.forEach((arg, i) => {",
          "  if (!arg.startsWith('https://git.example.com/')) return;",
          "  args[i] = web + arg.slice('https://git.example.com/'.length);",
          "  process.env.GIT_ALLOW_PROTOCOL = 'file';",
          "});",
        ] : []),
        "const result = spawnSync('git', args, { env: { ...process.env, PATH: realPath }, stdio: 'inherit' });",
        "if (result.error) throw result.error;",
        "process.exit(result.status ?? 1);",
        "",
      ].join("\n"),
    );
    chmodSync(fakeGit, 0o755);
  }
  if (codexOnDaemonPathOnly) {
    mkdirSync(daemonPathBin, { recursive: true });
    writeFakeCodex(join(daemonPathBin, "codex"));
  }
  if (ghOnLoginShellWithOlderShim) {
    mkdirSync(dirname(loginGhBin), { recursive: true });
    copyFileSync(bins.gh, loginGhBin);
    chmodSync(loginGhBin, 0o755);
    mkdirSync(dirname(shimGhBin), { recursive: true });
    writeFileSync(
      shimGhBin,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then\n  printf "gh version 2.98.0 (fake)\\n"\nelse\n  exec ' +
        '"${0%/*}/../../../../bin/gh" "$@"\nfi\n',
      { mode: 0o755 },
    );
  }
  if (piOnLoginShellOnly || ghOnLoginShellWithOlderShim || conductorNodeVersion !== undefined) {
    if (piOnLoginShellOnly) {
      mkdirSync(dirname(loginPiBin), { recursive: true });
      copyFileSync(bins.pi, loginPiBin);
      chmodSync(loginPiBin, 0o755);
    }
    writeFileSync(
      loginShell,
      '#!/bin/sh\nprintf \'__MISSION_PATH__%s__MISSION_PATH__\' "$MC_E2E_LOGIN_SHELL_PATH"\n',
    );
    chmodSync(loginShell, 0o755);
  }
  if (piOnVersionManagerShimOnly) {
    mkdirSync(dirname(versionManagerPiBin), { recursive: true });
    copyFileSync(bins.pi, versionManagerPiBin);
    chmodSync(versionManagerPiBin, 0o755);
    mkdirSync(versionManagerRuntimeBin, { recursive: true });
    symlinkSync(process.execPath, join(versionManagerRuntimeBin, "node"));
  }
  if (conductorNodeVersion !== undefined) {
    writeConductorNodeRuntime(home, conductorNodeVersion);
  }
  const conductor = writeFakeConductor(home);
  if (extraEnv.MC_E2E_CONDUCTOR_STALE_BUNDLE === "1") {
    makeFakeConductorBundleStale(conductor);
  }
  mkdirSync(workspace, { recursive: true });
  const repo = seedRepo(workspace, "demo-repo");
  if (gitFetchRefRace) {
    // The race is injected where git talks to origin, not by a fake `git` on the daemon's
    // PATH. A PATH fake sits in front of every git call the daemon makes, which slows a seed
    // `rev-parse` on a loaded runner and makes the spec about the fake instead of the race.
    // Git runs `remote.origin.uploadpack` only for a fetch or `ls-remote` against
    // demo-repo's origin, and its stderr reaches the fetch's own. Upload-pack is started the
    // same way for both, so each call logs the `git` above it: only that shows whether the
    // dispatch's fetch, rather than an earlier `ls-remote`, met the race.
    const uploadPack = join(home, "ref-race-upload-pack");
    writeFileSync(
      uploadPack,
      [
        "#!/usr/bin/env node",
        "const { appendFileSync, existsSync, unlinkSync } = require('node:fs');",
        "const { spawnSync } = require('node:child_process');",
        `const marker = ${JSON.stringify(gitFetchRefRaceMarker)};`,
        `const calls = ${JSON.stringify(gitFetchRefRaceCallsLog)};`,
        "let caller = 'unknown';",
        "for (let pid = process.ppid, depth = 0; pid > 1 && depth < 4; depth += 1) {",
        "  const row = spawnSync('ps', ['-ww', '-o', 'ppid=', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout ?? '';",
        "  const parsed = /^\\s*(\\d+)\\s+(.*)$/s.exec(row.trim());",
        "  if (!parsed) break;",
        "  if (/\\bgit\\b.*\\s(fetch|ls-remote)\\b/.test(parsed[2])) { caller = parsed[2]; break; }",
        "  pid = Number(parsed[1]);",
        "}",
        "const consumed = existsSync(marker);",
        "appendFileSync(calls, JSON.stringify({ consumed, caller }) + '\\n');",
        "if (consumed) {",
        "  unlinkSync(marker);",
        "  process.stderr.write(\"error: cannot lock ref 'refs/remotes/origin/main': is at \" + '1'.repeat(40) + \" but expected \" + '2'.repeat(40) + \"\\n\");",
        "  process.exit(1);",
        "}",
        "const result = spawnSync('git', ['upload-pack', ...process.argv.slice(2)], { stdio: 'inherit' });",
        "if (result.error) throw result.error;",
        "process.exit(result.status ?? 1);",
        "",
      ].join("\n"),
    );
    chmodSync(uploadPack, 0o755);
    // Git hands this to `sh -c`; the quotes keep a path with a space in it a single word.
    const shellPath = `'${uploadPack.replaceAll("'", "'\\''")}'`;
    execFileSync("git", ["-C", repo, "config", "remote.origin.uploadpack", shellPath], { stdio: "pipe" });
  }
  const secondRepo = seedRepo(workspace, "second-repo");
  // Two checkouts that share a basename, in different parents. The repo picker draws a
  // checkout by its DIRECTORY NAME, which makes a shared basename the one case where a name
  // is not an identity, and this pair is what a browser can be pointed at to prove the row
  // still says which is which.
  //
  // Seeded HERE for `secondRepo`'s reason - the workspace scan is cached behind a TTL, so a
  // repo a spec creates after the daemon started may simply be missing from the picker - but
  // OPT-IN, unlike `secondRepo`, and the guided pass is why: it asserts the picker offers
  // exactly two rows, so a standing pair would make a repo COUNT wrong elsewhere in the
  // suite. Every test here gets its own daemon, so the sixteen extra git subprocesses would
  // also be paid roughly six hundred times over for the three tests that want them.
  //
  // Nested names rather than a nested `workspace` argument: `seedRepo` derives each bare
  // origin from the directory ABOVE the one it is given, so seeding both from `workspace`
  // keeps the two origins distinct (`origins/alpha/…` and `origins/beta/…`) and keeps them
  // outside the scanned tree, which is what that function's own note asks for.
  const twinRepos: [string, string] | null =
    extraEnv.MC_E2E_TWIN_REPOS === "1"
      ? [seedRepo(workspace, "alpha/shared-lib"), seedRepo(workspace, "beta/shared-lib")]
      : null;
  const conductorCheckout =
    extraEnv.MC_E2E_CONDUCTOR_CHECKOUT === "1"
      ? seedConductorInstallerCheckout(seedRepo(workspace, "ai-conductor"))
      : null;
  const startsMissing = extraEnv.MC_E2E_CONDUCTOR_STARTS_MISSING === "1";
  const useRepoIndexDefaults = extraEnv.MC_E2E_USE_REPO_INDEX_DEFAULTS === "1";
  const installRoot = join(home, "installed-conductor");
  const installBin = join(installRoot, "bin/conduct-ts");
  const ghStartsMissing = extraEnv.MC_E2E_GH_STARTS_MISSING === "1";
  const ghInstallBin = join(home, "installed-gh", "bin", "gh");

  const installFakeConductor = (): void => {
    if (!startsMissing) return;
    mkdirSync(join(installRoot, "bin"), { recursive: true });
    copyFileSync(conductor.bin, installBin);
    chmodSync(installBin, 0o755);
    writeFileSync(join(installRoot, "VERSION"), `${FAKE_CONDUCTOR_VERSION}\n`);
  };

  const installFakeGh = (): void => {
    if (!ghStartsMissing) return;
    mkdirSync(dirname(ghInstallBin), { recursive: true });
    copyFileSync(bins.gh, ghInstallBin);
    chmodSync(ghInstallBin, 0o755);
  };

  const removeFakeGh = (): void => {
    if (!ghStartsMissing) return;
    rmSync(ghInstallBin, { force: true });
  };

  const failNextGitFetchWithRefRace = (): void => {
    if (!gitFetchRefRace) {
      throw new Error("this daemon did not enable the fake Git fetch ref race");
    }
    writeFileSync(gitFetchRefRaceMarker, "fail once\n");
  };

  const gitFetchRefRaceCalls = (): { consumed: boolean; caller: string }[] =>
    existsSync(gitFetchRefRaceCallsLog)
      ? readFileSync(gitFetchRefRaceCallsLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { consumed: boolean; caller: string })
      : [];

  const isolatedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    // The OS home, NOT the state dir. Claude transcripts are derived from `homedir()` as
    // `~/.claude/projects/<mangled cwd>/<session id>.jsonl`, so without this the fake
    // agent would write conversations into the operator's real ~/.claude.
    HOME: osHome,
    CODEX_HOME: join(home, ".codex"),
    // Keep Claude's global MCP catalog at the fixture's ~/.claude.json. An explicit
    // config directory relocates that file too, so clear any inherited override.
    CLAUDE_CONFIG_DIR: undefined,
    // The daemon reads its token from these before the state directory, so a developer or agent session
    // that exports them would point the fixture at another Mission Control's token.
    MISSION_API_TOKEN: undefined,
    MISSION_API_TOKEN_FILE: undefined,
    // A session started by the installed app, or its background service, inherits these, and a daemon that
    // has them takes itself for the packaged one: turning Headless mode off then removes the service, and the
    // failed removal shows in Settings > Setup. CI has none of them. A spec that needs one passes `daemonEnv`.
    MISSION_APP_ROOT: undefined,
    MISSION_APP_EXECUTABLE: undefined,
    MISSION_BACKGROUND_SERVICE: undefined,
    // A Codex session's private home passes an inherited value on rather than the fixture's Codex
    // home, so a runner that exports it would see another database location than the specs expect.
    CODEX_SQLITE_HOME: undefined,
    CLAUDE_SETTINGS_PATH: join(home, ".claude", "settings.json"),
    MISSION_HOME: home,
    MISSION_PORT: String(port),
    MISSION_WORKSPACE_DIRS: workspace,
    // A later Vite build clears dist/web. Existing pages must keep the assets named
    // by the index they already received, even if another command rebuilds the checkout.
    MISSION_WEB_DIR: process.env.MC_E2E_WEB_SNAPSHOT ?? join(REPO_ROOT, "dist/web"),
    // Installer specs opt into a controllable bare `node --version`, matching upstream
    // bin/install without placing a process wrapper in front of every unrelated fixture.
    PATH:
      conductorNodeVersion === undefined
        ? [
            ...(gitCheckHandBackTimeout || gitReviewSnapshotHold || pluginGitHost ? [join(home, "bin")] : []),
            ...(codexOnDaemonPathOnly ? [daemonPathBin] : []),
            process.env.PATH ?? "",
          ].filter(Boolean).join(delimiter)
        : `${join(home, "bin")}${delimiter}${process.env.PATH ?? ""}`,
    // Every agent the daemon can launch, redirected at a fake. Missing even one would
    // let a real CLI start and spend real tokens.
    MISSION_CLAUDE_BIN: bins.claude,
    MISSION_CODEX_BIN: codexOnDaemonPathOnly ? "codex" : bins.codex,
    MISSION_PI_BIN: bins.pi,
    // Every Gemini session runs on the Antigravity CLI, so it is the scripted `fake-agy.mjs`:
    // a developer's real, signed-in `agy` is never run. It reads `$HOME/.gemini`, the fixture's
    // disposable home above. Specs flip its sign-in and version through `fake-agy-state.json`
    // in the record directory.
    MISSION_AGY_BIN: bins.agy,
    // Catalog-only fake has no installed extension unless a spec explicitly supplies one.
    MISSION_PI_EXTENSION: join(home, "missing-pi-extension.js"),
    // Pi's MANAGED runtime has no subprocess - its SDK is imported into the daemon - so the
    // binary override above cannot reach it. This is the same redirection at the only other
    // seam Pi has, and it is set unconditionally for the reason the bins are: a daemon that
    // missed it would load the real `@earendil-works/pi-coding-agent` and could reach a
    // provider. See `fake-pi-sdk.mjs`.
    MISSION_PI_SDK_MODULE: fakePiSdkModulePath(),
    MC_E2E_PI_SDK_MODELS: piSdkModelsPath(home),
    // Pi's own configuration directory, inside the disposable home. The fake refuses to run
    // without it, so nothing here can read or write the operator's real `~/.pi` - which is
    // also where its session transcripts would otherwise land.
    PI_CODING_AGENT_DIR: join(home, "pi-agent"),
    // The one terminal backend this suite installs, so continue-in-terminal is drivable on
    // a machine with no terminal: cmux resolves through this env override, needs no
    // emulator to raise its workspaces, and the fake records the `new-workspace --command`
    // it was handed - the exact command line a click asked a terminal to run. See
    // `FAKE_CMUX` in fake-agents.ts for why the other backends cannot play this role.
    CMUX_BIN: bins.cmux,
    // cmux's own config file, redirected into the disposable home. The Setup repair button
    // edits this for real, and without the redirect one browser test would rewrite the
    // config of whichever cmux the machine running it happens to have installed.
    MISSION_CMUX_CONFIG_PATH: join(home, "cmux-config", "cmux.json"),
    // Herdr is opt-in because its fake owns a real disposable Unix socket and process tree.
    // Every other spec sees a known missing path, never the operator's installed Herdr.
    HERDR_BIN: herdrEnabled ? bins.herdr : join(home, "missing-herdr"),
    // Setup reports these registered emulators too. Pin both to absent paths inside the
    // disposable home so a developer's installed apps cannot make the browser result differ
    // from CI. Specs that need one can still override it through `daemonEnv` below.
    WEZTERM_BIN: herdrEnabled ? bins.wezterm : join(home, "missing-wezterm"),
    MC_E2E_WEZTERM_SOCKET: herdrEnabled ? join(home, "wez.sock") : undefined,
    GHOSTTY_BIN: join(home, "missing-ghostty"),
    ITERM_BIN: join(home, "missing-iterm"),
    // Herdr Desktop and its core, plus the core's socket, so no spec can reach the window or
    // terminals of a Herdr Desktop installed on the machine running it. Only a spec that sets
    // MC_E2E_HERDR_DESKTOP gets the fakes, and their socket lives in the disposable home.
    MISSION_HERDR_APP_BIN: herdrDesktopEnabled ? bins.herdrApp : join(home, "missing-herdr-app"),
    MISSION_HERDR_CORE_BIN: herdrDesktopEnabled ? bins.herdrCore : join(home, "missing-hc"),
    HC_SOCKET: join(home, herdrDesktopEnabled ? "hc.sock" : "missing-hc.sock"),
    // The keep-awake provider, redirected at a fake that records its argv. With the
    // override present this daemon is "supported" on any platform - which is the point:
    // Linux CI drives the full manager/route/SSE path, and no test run ever places a
    // real power assertion on the machine it runs on.
    MISSION_KEEP_AWAKE_BIN: bins.keepAwake,
    // CodeRabbit probes and reviews use only this local scripted fake.
    MISSION_CODERABBIT_BIN: fileURLToPath(new URL("./fake-coderabbit.mjs", import.meta.url)),
    MC_E2E_CODERABBIT_SCRIPT: join(home, "coderabbit-script.json"),
    // Every `gh` call the daemon makes, redirected at a fake. This is the one override here
    // that is not about cost: `gh issue create` PUBLISHES to a repository other people watch,
    // and on a machine where `gh` is signed in - which is every machine this is developed on -
    // an unfaked binary would file a real issue on every run of the push spec. `ghBin()` is the
    // single seam every `gh` call in the daemon goes through, so the PR poller and the Inspector
    // are covered by this one variable rather than each needing its own.
    MISSION_GH_BIN: ghStartsMissing ? ghInstallBin : bins.gh,
    // The same door, on the source that can do worse. A Jira write-back MOVES an issue -
    // `jira issue move MC-431 "Done"` transitions a ticket on somebody's board - and on a
    // machine where the operator ran `jira init` an unfaked binary would do it for real on
    // every run that reaches the write path. `jiraBin()` is the single seam every `jira`
    // subprocess resolves through, so this one variable covers the sweep and both verbs.
    MISSION_JIRA_BIN: bins.jira,
    // All acli reads and writes stay inside the fixture, regardless of the host's OAuth login.
    MISSION_ACLI_BIN: bins.acli,
    // The external SDLC engine, redirected at a fake. Not about cost either: the probe is
    // a subprocess, and on a machine where the operator actually uses conductor an
    // unfaked binary would list THEIR repositories in the Settings panel and read THEIR
    // state files - non-deterministic against CI, where there are none, and an
    // observation of somebody's real work. `AI_CONDUCTOR_REGISTRY` closes the other door:
    // the probe falls back to the registry FILE when the CLI cannot answer, and that file
    // lives in the operator's home unless it is pointed somewhere throwaway.
    MISSION_CONDUCTOR_BIN: startsMissing ? installBin : conductor.bin,
    AI_CONDUCTOR_REGISTRY: conductor.registryPath,
    MC_E2E_CONDUCTOR_PROJECTS: conductor.projectsPath,
    MC_E2E_CONDUCTOR_ENGINEER_STATE: conductorEngineerStatePath(home),
    // Where that fake records the verbs it is asked for. Set for every daemon so a spec only
    // has to read the file; a daemon that never spawns a control verb simply leaves it absent.
    MC_E2E_CONDUCTOR_LOG: conductor.logPath,
    MC_E2E_RECORD_DIR: recordDir,
    // Re-read on every prompt-free Pi catalog probe so a spec can move from live discovery
    // to failure across a daemon restart without ever allowing a launch-shaped invocation.
    MC_E2E_PI_CATALOG_CONTROL: piCatalogControlPath(home),
    // The same seam for Codex's `model/list` probe, re-read per request.
    MC_E2E_CODEX_CATALOG_CONTROL: codexCatalogControlPath(home),
    // Where that fake reads its scripted pull requests from. Set for every daemon so a spec
    // only has to write the file; absent content simply means "no pull requests anywhere",
    // which is what every spec that does not script one already expects.
    MC_E2E_GH_PRS: ghPullRequestsPath(home),
    MC_E2E_GH_ISSUES: join(home, "gh-issues.json"),
    // Where that fake reads its scripted product-report behavior from. Set for every daemon
    // so a spec only has to write the file; absent content is the working default, which is
    // what every spec that never opens the Feedback form already expects.
    MC_E2E_GH_PRODUCT: ghProductScriptPath(home),
    // And where it reads its scripted write-back behavior from. Set for every daemon for
    // the same reason: absent content means both verbs succeed, which is what every spec
    // that never turns a source's write-back switch on already expects.
    MC_E2E_GH_WRITEBACK: ghWritebackScriptPath(home),
    // The clone service's answers (`writeGhCloneScript`). Absent: signed in as ada, knowing no repository.
    MC_E2E_GH_CLONE: ghCloneScriptPath(home),
    // And the stderr a refused `gh issue list` prints. Absent means every list answers.
    MC_E2E_GH_ISSUE_LIST_REFUSAL: ghIssueListRefusalPath(home),
    // The public repository product reports would target. Pointed at a fixture owner/name so
    // no run - not even one whose `gh` override somehow failed - names the real tracker. The
    // blast dam is `MISSION_GH_BIN` above; this is the second lock on the same door.
    MISSION_PRODUCT_ISSUES_REPO: "acme/public-issues",
    // Stand in for the Electron utility-process channel. The command is selected only at
    // daemon launch and never by a browser request.
    MISSION_PRODUCT_ISSUE_AUTHORIZATION_CMD: productAuthorizationBinPath(home),
    // Native pools live inside this disposable MISSION_HOME. Keep their maintenance pass
    // deterministic during browser assertions; focused maintenance behavior belongs to the
    // allocator unit suite, while e2e specs drive explicit task cleanup.
    MISSION_WORKTREE_SWEEP_MS: "0",
    // Neither is terminal discovery. It walks EVERY process on the machine and cards
    // anything that looks like an agent, so on a developer's laptop this daemon adopts
    // their real sessions - non-deterministic against CI, where there are none, and
    // unsafe, because the dashboard's Kill and Reset controls would then act on them.
    // 0 switches passive discovery off entirely.
    MISSION_POLL_MS: "0",
    // Shaper sign-in keeps its fake tokens in daemon memory, so no browser run ever writes an
    // item to the developer's login Keychain.
    MISSION_SHAPER_SIGN_IN_STORE: "memory",
    // A fake agent answers instantly, so the dispatch settle windows are pure latency here.
    MISSION_DISPATCH_SETTLE_MS: "0",
    // The same reasoning for the workflow sweep, which is what advances a session action
    // once its turn has settled. Shipped at 15s for a laptop with real agents on it; here
    // every turn is already over by the time the first sweep would have looked, so the
    // default is pure wall clock in every action spec.
    //
    // A second and lower, deliberately: this runs in EVERY daemon this suite starts, not
    // only the ones running an action, and four workers each hold a daemon and a browser.
    // `queued-turn-recall` has a real five-second budget between two submits, so background
    // work here is not free - and a sweep fifteen times faster than shipped is already far
    // more than the action specs need.
    MISSION_WORKFLOW_SWEEP_MS: "1000",
    // Same reasoning as the sweep above. The retro-worthiness scan decides whether the
    // dashboard offers a retrospective, and it is deliberately lazy in production - a stat
    // per unflipped live session every ten seconds, and nothing at all once one flips. Here
    // the transcripts are three turns long and a spec would otherwise spend that ten seconds
    // as pure wall clock waiting for a button to appear.
    MISSION_RETRO_SCAN_MS: "400",
    // Belt and braces: if some path ever escaped the fake bins, an unset key fails loudly
    // instead of quietly spending.
    ANTHROPIC_API_KEY: "",
    // No organization manages a fixture daemon, whatever Mac runs the suite. The temp-dir
    // state home already refuses detection; this says so outright. A spec that drives the
    // managed panel opts in through `daemonEnv` with `MISSION_ORGANIZATION=upstart` and a
    // loopback `MISSION_ORGANIZATION_ENDPOINT`.
    MISSION_ORGANIZATION: "none",
    // Keep fake Copilot sessions, achievement celebrations and Voice call signs and controls
    // out of unrelated specs. Tests opt into each feature or use shippedFlagDefaults in test.ts.
    MISSION_FEATURE_FLAGS_SEED: FIXTURE_FEATURE_FLAGS_SEED,
    // No spec reads the real managed Claude Code policy on the Mac that runs the suite. This
    // root holds no policy, so Settings > Cost reads as it does on an unmanaged machine. A
    // spec that drives the managed-policy warning points it at a fixture through `daemonEnv`.
    MISSION_MANAGED_SETTINGS_ROOT: join(home, "managed-settings-root"),
    // No spec downloads the real speech model. A Download pressed without the fixture server
    // (`startModelServer` in `voice.ts`, passed through `daemonEnv`) reaches a closed loopback
    // port and fails, rather than fetching half a gigabyte from Hugging Face.
    MISSION_VOICE_MODEL_BASE_URL: "http://127.0.0.1:9",
    // No spec reaches a real decision-model provider (voice Phase 4). A key the machine running
    // the suite holds is not inherited, so the decision model is off unless a spec supplies one
    // through `daemonEnv`, and even then both providers point at a closed loopback port unless
    // the spec points them at its own stand-in server.
    OPENAI_API_KEY: undefined,
    TYPESAFE_API_KEY: undefined,
    MISSION_VOICE_OPENAI_DECISIONS_URL: "http://127.0.0.1:9",
    MISSION_VOICE_JEV_URL: "http://127.0.0.1:9",
    // Give the daemon a terminal identity to leak. See DAEMON_TERMINAL_IDENTITY.
    ...DAEMON_TERMINAL_IDENTITY,
    // Last, so a spec that needs a different cadence or feature switch can say so through
    // the `daemonEnv` fixture option rather than by editing this shared list.
    ...extraEnv,
  };

  if (piOnLoginShellOnly) {
    delete isolatedEnv.MISSION_PI_BIN;
    isolatedEnv.PATH = `/usr/bin${delimiter}/bin`;
    isolatedEnv.SHELL = loginShell;
    isolatedEnv.MC_E2E_LOGIN_SHELL_PATH =
      `${dirname(loginPiBin)}${delimiter}${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`;
    delete isolatedEnv.MC_E2E_PI_LOGIN_SHELL_ONLY;
  } else if (ghOnLoginShellWithOlderShim) {
    // Both candidates are local fakes. Keep them ahead of the host's real gh even when
    // resolution picks the wrong version or preserves the inherited order.
    isolatedEnv.MISSION_GH_BIN = "";
    isolatedEnv.FLEET_GH_BIN = "";
    isolatedEnv.HARNESS_GH_BIN = "";
    isolatedEnv.MISSION_EXECUTABLE_PATHS = "";
    isolatedEnv.FLEET_EXECUTABLE_PATHS = "";
    isolatedEnv.HARNESS_EXECUTABLE_PATHS = "";
    isolatedEnv.MISE_SHIMS_DIR = dirname(shimGhBin);
    isolatedEnv.PATH = [dirname(shimGhBin), dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter);
    isolatedEnv.SHELL = loginShell;
    isolatedEnv.MC_E2E_LOGIN_SHELL_PATH =
      [dirname(loginGhBin), isolatedEnv.PATH].join(delimiter);
  } else if (piOnVersionManagerShimOnly) {
    delete isolatedEnv.MISSION_PI_BIN;
    isolatedEnv.PATH = `${versionManagerRuntimeBin}${delimiter}/usr/bin${delimiter}/bin`;
    isolatedEnv.SHELL = join(home, "missing-login-shell");
    isolatedEnv.MISE_SHIMS_DIR = dirname(versionManagerPiBin);
    delete isolatedEnv.MC_E2E_PI_VERSION_MANAGER_SHIM_ONLY;
  } else if (conductorNodeVersion !== undefined) {
    // Setup forces a login-shell PATH refresh before inspecting installer prerequisites.
    // Keep that refresh inside the same controlled fake Node runtime as the daemon's
    // inherited PATH so an operator's shell cannot replace the version this fixture owns.
    isolatedEnv.SHELL = loginShell;
    isolatedEnv.MC_E2E_LOGIN_SHELL_PATH = isolatedEnv.PATH;
  }

  // One repository-settings spec must exercise the config-backed defaults. Scrub every
  // supported spelling so an operator's shell cannot quietly keep the panel environment-owned.
  if (useRepoIndexDefaults) {
    for (const prefix of ["MISSION", "FLEET", "HARNESS"]) {
      delete isolatedEnv[`${prefix}_WORKSPACE_DIRS`];
      delete isolatedEnv[`${prefix}_WORKSPACE_DIR`];
    }
  }

  let log = "";
  let exited: { code: number | null; signal: string | null } | null = null;
  const daemonBundle = extraEnv.MC_E2E_TERMINAL_BOUNDARY === "1"
    ? await (await import("./terminal-boundary-build.ts")).buildTerminalBoundaryDaemon(
        REPO_ROOT, `${process.pid}-${Date.now()}`, extraEnv.MC_E2E_WEZTERM_BOUNDARY === "1",
        extraEnv.MC_E2E_MIXED_EPISODE === "1",
      )
    : extraEnv.MC_E2E_GEMINI_REVIEW_SDK === "1"
      ? geminiReviewDaemon(home)
      : extraEnv.MC_E2E_FEATURE_FLAGS_BUNDLE ?? join(REPO_ROOT, "dist/server/index.mjs");

  // Herdr's host CLI must expose a real socket identity to the WezTerm adapter. The
  // fixture owns its lifetime; the fake CLI only connects and never starts a server.
  const weztermSocket = herdrEnabled ? createServer((client) => client.end()) : null;
  if (weztermSocket) {
    await new Promise<void>((resolve, reject) => {
      weztermSocket.once("error", reject);
      weztermSocket.listen(isolatedEnv.MC_E2E_WEZTERM_SOCKET!, resolve);
    });
    weztermSocket.unref();
  }

  // The fake herdr-core is a process of its own, as the real one is, so the daemon reaches it
  // only through its socket. The window CLI the daemon execs asks this core for every answer.
  let herdrDesktopCore: ChildProcess | null = null;
  if (herdrDesktopEnabled) {
    herdrDesktopCore = spawn(process.execPath, [bins.herdrCore, "serve", isolatedEnv.HC_SOCKET!, String(process.pid)], {
      env: isolatedEnv,
      stdio: "ignore",
    });
    const deadline = Date.now() + 5_000;
    while (!existsSync(isolatedEnv.HC_SOCKET!)) {
      if (Date.now() > deadline) {
        herdrDesktopCore.kill("SIGKILL");
        throw new Error("the fake herdr-core did not open its socket");
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /** Spawn the daemon bundle and wire its log and exit tracking to the shared state. */
  const spawnDaemon = (): ChildProcess => {
    exited = null;
    const electron = extraEnv.MC_E2E_DAEMON_RUNTIME === "electron";
    const runtime = electron ? createRequire(import.meta.url)("electron") as string : process.execPath;
    const spawned = spawn(runtime, [daemonBundle], {
      cwd: REPO_ROOT,
      env: electron ? { ...isolatedEnv, ELECTRON_RUN_AS_NODE: "1" } : isolatedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    spawned.stdout?.on("data", (d: Buffer) => (log += d.toString()));
    spawned.stderr?.on("data", (d: Buffer) => (log += d.toString()));
    spawned.on("exit", (code, signal) => (exited = { code, signal }));
    return spawned;
  };

  let child: ChildProcess = spawnDaemon();

  const baseURL = `http://127.0.0.1:${port}`;
  let foreman: ChildProcess | null = null;
  let foremanExited: { code: number | null; signal: string | null } | null = null;

  const startForeman = async (): Promise<void> => {
    if (foreman && !foremanExited) return;
    if (foremanExited) {
      throw new Error(
        `the isolated Foreman worker already exited (code ${foremanExited.code}, ` +
          `signal ${foremanExited.signal}):\n${log}`,
      );
    }

    const logStart = log.length;
    // The standalone worker is deliberately started only by specs that need its policy.
    // It receives the same isolated home and fake agent binaries as the daemon, closing
    // every route to operator state or paid model calls. A zero settle window removes only
    // test latency; the spec still waits for the worker's durable completion stamp.
    foreman = spawn(
      process.execPath,
      ["--import", "tsx", join(REPO_ROOT, "src/server/foreman/worker.ts")],
      {
        cwd: REPO_ROOT,
        env: {
          ...isolatedEnv,
          FOREMAN_QUEUE_SETTLE_MS: "0",
          FOREMAN_EVAL_DEBOUNCE_MS: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    foreman.stdout?.on("data", (d: Buffer) => (log += d.toString()));
    foreman.stderr?.on("data", (d: Buffer) => (log += d.toString()));
    foreman.on("exit", (code, signal) => (foremanExited = { code, signal }));

    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    for (;;) {
      if (foremanExited) {
        throw new Error(
          `Foreman exited before acquiring its lease (code ${foremanExited.code}, ` +
            `signal ${foremanExited.signal}):\n${log}`,
        );
      }
      if (log.slice(logStart).includes("[foreman] acquired the lease")) return;
      if (Date.now() > deadline) {
        throw new Error(`Foreman did not acquire its lease in ${BOOT_TIMEOUT_MS}ms:\n${log}`);
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  };

  const stop = async (): Promise<void> => {
    if (foreman && !foremanExited) {
      foreman.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 200));
      if (!foremanExited) foreman.kill("SIGKILL");
    }
    if (!exited) {
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 200));
      if (!exited) child.kill("SIGKILL");
    }
    if (extraEnv.MC_E2E_TERMINAL_BOUNDARY === "1") rmSync(daemonBundle, { force: true });
    if (weztermSocket?.listening) {
      await new Promise<void>((resolve) => weztermSocket.close(() => resolve()));
    }
    herdrDesktopCore?.kill("SIGTERM");
    // Retried past late `git` writers, and through directories the daemon left without a search
    // bit, such as a repository snapshot's removal-slot guard in transit. See `removeDaemonHome`.
    removeDaemonHome(home);
  };

  const awaitBoot = async (): Promise<void> => {
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    for (;;) {
      // Report a crash the moment it happens. Waiting out the full timeout to say "did not
      // boot" buries the stack trace that says why.
      if (exited) {
        await stop();
        throw new Error(`daemon exited (code ${exited.code}, signal ${exited.signal}):\n${log}`);
      }
      if (Date.now() > deadline) {
        await stop();
        throw new Error(`daemon did not answer /api/health in ${BOOT_TIMEOUT_MS}ms:\n${log}`);
      }
      const res = await fetch(`${baseURL}/api/health`).catch(() => null);
      if (res?.ok) {
        const body = (await res.json().catch(() => ({}))) as { service?: string; pid?: number };
        if (body.service !== "mission-control") {
          await stop();
          throw new Error(`/api/health answered as ${JSON.stringify(body.service)}`);
        }
        // The daemon answering has to be the one we just spawned, not merely A daemon.
        //
        // `service` alone cannot tell those apart: a Mission Control daemon already holding
        // this port answers it perfectly, and everything after this point - the harness config
        // write, every dispatch - would land on that daemon's real database instead of the
        // throwaway one. `/api/health` reports `pid`, so identity is checkable rather than
        // assumed, and a lost race fails loudly here instead of silently driving someone
        // else's fleet.
        if (body.pid !== child.pid) {
          await stop();
          throw new Error(
            `port ${port} is held by a different Mission Control daemon (pid ${body.pid}, ` +
              `expected the spawned child's pid ${child.pid}). Refusing to run against it.`,
          );
        }
        return;
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  };
  await awaitBoot();

  const crash = async (): Promise<void> => {
    if (exited) return;
    const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await gone;
  };

  const restart = async (envChanges: Record<string, string | undefined> = {}): Promise<void> => {
    if (!exited) throw new Error("restart() requires the previous daemon process to have exited");
    for (const [key, value] of Object.entries(envChanges)) {
      if (value === undefined) delete isolatedEnv[key];
      else isolatedEnv[key] = value;
    }
    // Same port, same home, same env: the successor is the same installation coming back,
    // which is exactly the case process-owned state (a keep awake assertion) must be
    // reacquired across, from the operator's saved choice rather than from the dead process. The boot
    // check re-verifies identity by pid, so a squatter that stole the freed port between
    // the crash and this bind still fails loudly rather than being driven silently.
    child = spawnDaemon();
    await awaitBoot();
  };

  const waitForShutdown = async (): Promise<void> => {
    const { code, signal } = exited ?? await new Promise<{ code: number | null; signal: string | null }>(resolve => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    if (code !== 0 || signal !== null) {
      throw new Error(`daemon did not shut down gracefully (code ${code}, signal ${signal}):\n${log}`);
    }
  };

  const shutdown = async (): Promise<void> => {
    if (exited) throw new Error("shutdown() requires a running daemon");
    const gone = waitForShutdown();
    child.kill("SIGTERM");
    await gone;
  };

  // Prove the isolation held before any test writes through it.
  //
  // `openDb`'s own `assertTestStateIsolation` guard does not cover this suite: it keys on
  // `NODE_TEST_CONTEXT`, which the node:test runner sets and Playwright does not. So the
  // only thing standing between a mistyped env var and the operator's live database is
  // `MISSION_HOME` itself, and that deserves to be checked rather than assumed - the
  // failure it prevents is a test run that silently deletes real sessions and real tasks.
  if (!existsSync(join(home, "harness.db"))) {
    await stop();
    throw new Error(
      `the daemon did not create its database under ${home} - MISSION_HOME was not honoured, ` +
        "and it may be writing to the operator's real state dir",
    );
  }

  return {
    baseURL,
    home,
    recordDir,
    workspace,
    repo,
    secondRepo,
    twinRepos,
    ghPrsPath: ghPullRequestsPath(home),
    ghIssuesPath: join(home, "gh-issues.json"),
    ghProductPath: ghProductScriptPath(home),
    ghWritebackPath: ghWritebackScriptPath(home),
    productAuthorizationPath: productAuthorizationScriptPath(home),
    productAuthorizationAskedPath: join(home, "product-authorization-asked.jsonl"),
    conductor,
    conductorCheckout,
    installFakeConductor,
    installFakeGh,
    removeFakeGh,
    failNextGitFetchWithRefRace,
    gitFetchRefRaceCalls,
    readLog: () => log,
    startForeman,
    crash,
    shutdown,
    waitForShutdown,
    restart,
    desktopLaunchConfig: () => {
      if (!exited) throw new Error("Crash the fixture daemon before transferring its home to Electron");
      return { entry: daemonBundle, env: Object.fromEntries(Object.entries(isolatedEnv).filter((entry): entry is [string, string] => entry[1] !== undefined)) };
    },
    stop,
  };
}
