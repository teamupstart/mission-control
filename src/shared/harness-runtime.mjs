// Single source of truth for the daemon's runtime coordinates - port, host, and
// the state-dir/token paths - plus the harness's lease identity and the tiny client
// helpers the hook and the MCP bridge both need to reach the daemon.
//
// This is plain JavaScript (.mjs) on purpose: the Claude hook (hooks/harness-hook.mjs)
// runs under bare `node` at hook-invocation time with no build step, so it cannot
// import the TypeScript config. Every consumer - the daemon (via src/server/config.ts),
// the MCP bridge (src/mcp/server.ts, bundled by esbuild), the hook, the service
// installer, scripts/new-session.mjs, and vite.config.ts - imports this file so the
// port, token path, and lease holder can never drift. A drift here fails silently
// (the hook swallows fetch errors; a mismatched lease holder just stops the reaper
// from ever matching), which is exactly why these must live in one place. A .d.mts
// alongside gives the TS side types.

// oxlint-disable-next-line no-restricted-imports -- Native harness provisioning shared with hook and install entry points.
import { createHash, randomBytes } from "node:crypto";
// oxlint-disable-next-line no-restricted-imports -- Native harness provisioning shared with hook and install entry points.
import { readFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
// oxlint-disable-next-line no-restricted-imports -- Native harness provisioning shared with hook and install entry points.
import { homedir, tmpdir } from "node:os";
// oxlint-disable-next-line no-restricted-imports -- Native harness provisioning shared with hook and install entry points.
import { dirname, join, resolve } from "node:path";

/**
 * Read a config env var by its `MISSION_` name, falling back to the names this app
 * used before - `FLEET_` (Fleet Control), then `HARNESS_` (ai-harness) - so an
 * existing install's environment keeps working across both renames. Prefer setting
 * the `MISSION_` names going forward.
 *
 * Oldest-last, and every one kept: these are read by the Claude hook and the MCP
 * bridge, which are installed into `~/.claude/settings.json` ONCE and keep running
 * with whatever environment they were installed with. Dropping a prefix wouldn't
 * fail loudly - the hook swallows its fetch errors - it would just quietly stop
 * reporting until someone reinstalled it.
 */
export function envVar(suffix, env = process.env) {
  return (
    env[`MISSION_${suffix}`] ??
    env[`FLEET_${suffix}`] ??
    env[`HARNESS_${suffix}`]
  );
}

/** Port the daemon binds on (loopback only). */
export const PORT = Number(envVar("PORT") ?? 7317);

/** Loopback host the daemon binds to. */
export const HOST = "127.0.0.1";

/** Base URL clients use to reach the daemon. */
export const BASE_URL = `http://${HOST}:${PORT}`;

/**
 * State dirs this app has used, newest first - the directory NAMES, relative to `homedir()`.
 * See `stateDir` / `migrateStateDir`.
 *
 * Exported because `db.ts`'s test-runner refusal has to recognise the operator's real state
 * dir under every name it has ever had, and a second hand-written copy of this list is a
 * guard that silently stops covering the name added next. Append here on a rename; never
 * remove, because persisted state can still live under an older name.
 */
export const STATE_DIRS = [".mission-control", ".fleet-control", ".ai-harness"];

/**
 * Where the daemon keeps its state (db, token, logs). `~/.mission-control` for a fresh
 * install, but an existing dir from an older name (token + db already there) is used
 * where it lies, so merely READING this never orphans a running install. `migrateStateDir`
 * is what actually moves an old dir onto the new name, once, under the daemon's control.
 *
 * Resolution is newest-first and never creates anything: this is called by the hook and
 * the MCP bridge as well as the daemon, and a path resolver that had side effects would
 * have several processes racing to invent a state dir.
 */
export function stateDir() {
  return resolveStateDir(process.env, homedir());
}

/**
 * The rule behind `stateDir`, over an explicit environment and home directory, so a caller that
 * is handed its environment (`mctl`, whose tests run against a temporary home) resolves the same
 * directory the daemon does instead of keeping a second copy of the rule.
 */
export function resolveStateDir(env, home) {
  const override = envVar("HOME", env);
  if (override) return override;
  for (const name of STATE_DIRS) {
    const p = join(home, name);
    if (existsSync(p)) return p;
  }
  return join(home, STATE_DIRS[0]);
}

/**
 * Persistent per-daemon runtime scratch under the daemon's state directory, outside the
 * OS temp directory so macOS `dirhelper` (3-day cleanup) never deletes active session
 * credentials, wrappers, or resume leases.
 */
export function runtimeDir(home = stateDir()) {
  return join(home, "runtime");
}

/** Where active launches keep their private `session-*` homes. */
export function agentStateRoot(home = stateDir()) {
  return join(runtimeDir(home), "agent-state");
}

/** Previous temp-dir location for `session-*` homes, retained for upgrade recognition and cleanup. */
export function legacyAgentStateRoot() {
  return join(tmpdir(), "mission-control-agent-state");
}

/** Public TLS identity published by the daemon that owns this state home and API port. */
export function desktopVoiceEndpointPath(home = stateDir(), port = PORT) {
  return join(home, `desktop-voice-${port}.json`);
}

/** Where the background service says how the desktop app can prove a click to it. */
export function desktopLinkPath(home = stateDir(), port = PORT) {
  return join(home, `desktop-link-${port}.json`);
}

/**
 * Move a state dir left behind by an older name onto the current one. Returns the
 * `{ from, to }` it moved, or null when there was nothing to do.
 *
 * Called once at daemon startup, BEFORE the db is opened - which is the only safe
 * moment for it. Doing it here rather than in `stateDir` is deliberate: `stateDir` is
 * a resolver that the hook and MCP bridge call constantly, and a rename racing an open
 * sqlite handle is how a database gets lost.
 *
 * Moves the newest old dir that exists - the same one `stateDir` would have resolved to,
 * i.e. the live install - and leaves any older ones untouched (this machine has both a
 * `.fleet-control` and a stale `.ai-harness`). Never runs when the new dir already
 * exists, so it can't merge two installs' state or overwrite a real dir.
 *
 * `renameSync` is atomic within a filesystem, so this either moves or it doesn't - and
 * the daemon carries on either way, because a state dir under its old name still works
 * (see `stateDir`). Tidiness, not a dependency.
 */
export function migrateStateDir() {
  if (envVar("HOME")) return null; // an explicit override owns its own path
  const to = join(homedir(), STATE_DIRS[0]);
  if (existsSync(to)) return null;
  for (const name of STATE_DIRS.slice(1)) {
    const from = join(homedir(), name);
    if (!existsSync(from)) continue;
    try {
      renameSync(from, to);
      return { from, to };
    } catch {
      return null; // in use, cross-device, permissions - the old dir still works
    }
  }
  return null;
}

/** Path to the shared auth token the daemon writes and clients present. */
export function tokenPath() {
  return join(stateDir(), "token");
}

/** Direct loopback credential for a child that must not learn the daemon's state path. */
export const MISSION_API_TOKEN_ENV = "MISSION_API_TOKEN";

/** Restrictive token file supplied to an isolated child without putting the bearer in argv. */
export const MISSION_API_TOKEN_FILE_ENV = "MISSION_API_TOKEN_FILE";

/** Read the daemon auth token, or "" when it isn't present yet. */
export function readToken() {
  try {
    return readFileSync(tokenPath(), "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * Resolve the client credential with an explicit error when an isolated launch's supplied
 * token file (`MISSION_API_TOKEN_FILE`) is missing, unreadable, or empty.
 */
export function resolveClientToken(env = process.env) {
  const supplied = env[MISSION_API_TOKEN_ENV]?.trim();
  if (supplied) return { ok: true, token: supplied, source: "env" };
  const suppliedFile = env[MISSION_API_TOKEN_FILE_ENV]?.trim();
  if (suppliedFile) {
    try {
      const token = readFileSync(suppliedFile, "utf8").trim();
      if (!token) {
        return {
          ok: false,
          token: "",
          source: "file",
          path: suppliedFile,
          code: "EMPTY",
          message: `Mission Control cannot authenticate: session token file is empty (${suppliedFile}).`,
        };
      }
      return { ok: true, token, source: "file", path: suppliedFile };
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? error.code
          : "ERR";
      const detail =
        code === "ENOENT"
          ? `session token file is missing (${suppliedFile}). Mission Control restores missing token files automatically for live sessions; retry shortly, or restart the session or Mission Control if this persists.`
          : `session token file could not be read (${suppliedFile}: ${code}).`;
      return {
        ok: false,
        token: "",
        source: "file",
        path: suppliedFile,
        code,
        message: `Mission Control cannot authenticate: ${detail}`,
      };
    }
  }
  return { ok: true, token: readToken(), source: "state" };
}

/** Read a client credential supplied directly to an isolated child, then the normal file. */
export function readClientToken() {
  const resolved = resolveClientToken();
  return resolved.ok ? resolved.token : "";
}

/**
 * The daemon auth token, minting one if the file does not exist yet.
 *
 * Lives here rather than only in the daemon because the installer needs it too, and
 * needs the SAME value: it bakes the token into `~/.claude/settings.json` as an OTLP
 * header, and `npm run setup` runs before the daemon has ever booted. `readToken()`
 * answers "" there, which would write an empty header, get every export answered 401,
 * and show up nowhere - the panel would read exactly like a fresh install waiting for
 * its first session. One minter, so the two can never disagree about the value.
 */
export function ensureToken() {
  const existing = readToken();
  if (existing) return existing;
  const path = tokenPath();
  mkdirSync(dirname(path), { recursive: true });
  const minted = randomBytes(24).toString("hex");
  writeFileSync(path, minted + "\n", { mode: 0o600 });
  return minted;
}

/** The scoped bearer the Mission MCP bridge adds only to scout submission requests. */
export const SCOUT_SUBMISSION_CREDENTIAL_HEADER = "x-mission-scout-credential";

/** Direct scout capability for an isolated MCP child. */
export const SCOUT_SUBMISSION_CREDENTIAL_ENV = "MISSION_SCOUT_SUBMISSION_CREDENTIAL";

/** Rotatable scout capability file for an isolated MCP child. */
export const SCOUT_SUBMISSION_CREDENTIAL_FILE_ENV = "MISSION_SCOUT_SUBMISSION_CREDENTIAL_FILE";

/** Private SDK launch locator, issued by the daemon rather than chosen from visible ids. */
export const SCOUT_SESSION_LOCATOR_ENV = "MISSION_SCOUT_SESSION_LOCATOR";

/** Daemon-issued identity that binds a launch-scoped MCP process to its SDK session. */
export const MISSION_SESSION_ID_ENV = "MISSION_SESSION_ID";

/** Launch-pinned Pi terminal instructions. An empty value still marks a dispatch. */
export const MISSION_PI_DISPATCH_INSTRUCTIONS_ENV = "MISSION_PI_DISPATCH_INSTRUCTIONS";

/** Native conversation identity reported by an in-process terminal extension. */
export const MISSION_AGENT_SESSION_ID_ENV = "MISSION_AGENT_SESSION_ID";

/**
 * Where the daemon leaves the opaque credential for the one checkout an MCP process is in.
 *
 * The digest is a filename, never authentication. It keeps an absolute checkout path out of
 * the state-directory layout; the signed credential inside is what the daemon authenticates.
 */
export function scoutSubmissionCredentialPath(cwd) {
  const key = createHash("sha256").update(resolve(cwd)).digest("hex");
  return join(stateDir(), "scout-submission-credentials", key);
}

/** Capabilities root passed to isolated children whose `MISSION_HOME` is a private `session-*` dir. */
export const AGENT_CAPABILITIES_DIR_ENV = "MISSION_AGENT_CAPABILITIES_DIR";

/** Daemon-owned agent capabilities directory under the daemon's state home (never reads the child env override). */
export function daemonAgentCapabilitiesRoot(home = stateDir()) {
  return join(runtimeDir(home), "agent-capabilities");
}

/** Client-side agent capabilities root: explicit launch override for isolated children, else state home. */
export function clientAgentCapabilitiesRoot() {
  const supplied = process.env[AGENT_CAPABILITIES_DIR_ENV]?.trim();
  if (supplied) return supplied;
  return daemonAgentCapabilitiesRoot();
}

/**
 * Capability path handed to isolated MCP children, stored under `<state>/runtime/agent-capabilities`
 * so OS temp cleanup never deletes credentials of long-running sessions.
 *
 * A running MCP child can outlive several task assignments. The daemon replaces this file
 * at each assignment so the child reads the current credential without touching the daemon's
 * database or state files directly.
 */
export function isolatedScoutSubmissionCredentialPath(cwd, home = stateDir()) {
  const key = createHash("sha256").update(resolve(cwd)).digest("hex");
  return join(daemonAgentCapabilitiesRoot(home), key);
}

/** Read this checkout's daemon-issued credential, or "" when none was provisioned. */
export function readScoutSubmissionCredential(cwd) {
  const supplied = process.env[SCOUT_SUBMISSION_CREDENTIAL_ENV]?.trim();
  if (supplied) return supplied;
  const suppliedFile = process.env[SCOUT_SUBMISSION_CREDENTIAL_FILE_ENV]?.trim();
  if (suppliedFile) {
    try {
      return readFileSync(suppliedFile, "utf8").trim();
    } catch {
      return "";
    }
  }
  try {
    return readFileSync(scoutSubmissionCredentialPath(cwd), "utf8").trim();
  } catch {
    return "";
  }
}

/** Session capabilities live under `<state>/runtime/agent-capabilities`, namespaced by daemon port. */
export function sessionScoutCredentialDirectory(home) {
  const root = home === undefined ? clientAgentCapabilitiesRoot() : daemonAgentCapabilitiesRoot(home);
  return join(root, `scouts-${PORT}`);
}

/** Previous temp-dir location for session capabilities, kept so pre-upgrade MCP processes keep working. */
export function legacySessionScoutCredentialDirectory() {
  return join(tmpdir(), "mission-control-agent-capabilities", `scouts-${PORT}`);
}

export function sessionScoutCredentialPath(identity, home) {
  const key = createHash("sha256").update(identity).digest("hex");
  return join(sessionScoutCredentialDirectory(home), key);
}

export function legacySessionScoutCredentialPath(identity) {
  const key = createHash("sha256").update(identity).digest("hex");
  return join(legacySessionScoutCredentialDirectory(), key);
}

/** OS parent identity or a private SDK launch locator; public session ids grant nothing. */
export function readSessionScoutSubmissionCredential(_cwd) {
  const locator = process.env[SCOUT_SESSION_LOCATOR_ENV]?.trim();
  if (locator && !/^[a-f0-9]{64}$/.test(locator)) return "";
  const identity = locator ? `session:${locator}` : `pid:${process.ppid}`;
  try {
    return readFileSync(sessionScoutCredentialPath(identity), "utf8").trim();
  } catch {
    // A pre-upgrade launch whose MCP child restarted keeps its old MISSION_HOME without
    // MISSION_AGENT_CAPABILITIES_DIR, so fall back to the legacy temp capability path.
    if (!process.env[AGENT_CAPABILITIES_DIR_ENV]?.trim()) {
      try {
        return readFileSync(legacySessionScoutCredentialPath(identity), "utf8").trim();
      } catch { /* The Registry may not have observed the process yet. */ }
    }
    return ""; /* The Registry may not have observed the process yet. */
  }
}

/**
 * Capture the terminal env the daemon uses to bind an event to a discovered
 * session (tmux/wezterm pane ids, then the pid it started from for hosts with no pane
 * env). Values are `undefined` when unset so they drop out of JSON rather than
 * serializing as empty strings.
 *
 * `agentPid` is only where the walk to the agent starts: the hook's parent, or this process
 * for a caller running inside the agent (`inProcess`, the Pi extension). The ancestry is
 * resolved by the daemon, and only when no pane key or conversation id already identified the
 * session, so a one-shot hook never waits on a process-table read.
 */
export function captureTerminalEnv({ inProcess = false } = {}) {
  return {
    agentPid: inProcess ? process.pid : process.ppid,
    tmuxPane: process.env.TMUX_PANE || undefined,
    weztermPane: process.env.WEZTERM_PANE || undefined,
    itermSession: process.env.ITERM_SESSION_ID || undefined,
    termProgram: process.env.TERM_PROGRAM || undefined,
  };
}
