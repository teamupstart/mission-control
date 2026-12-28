import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { EXECUTABLE_SPECS } from "../executables/catalog.ts";
import { processInspector } from "../process-inspection/index.ts";
import { flattenProcessText, type ProcessRow, type ProcessTable } from "../process-inspection/contract.ts";
import { coalitionIdOf, readOwnAppCoalition, type CoalitionReader } from "../platform/app-coalition.ts";
import { processArgv, processBirth } from "../util/process-birth.ts";

// What Quit does with the processes an embedded agent session started.
//
// An SDK session's agent is a child of the daemon, and the daemon ends it by closing its input. The
// agent's own children are another matter: each Bash-tool shell is its own session, and a dev
// server started with `&` is reparented to launchd the moment its shell exits. Nothing the daemon
// holds names them, so they outlived every Quit - 26 of them on 2026-12-21: `next dev`, `storybook`,
// `jest`, a `git push` stuck in a pre-push hook, Playwright browsers. They kept the quit app's
// LaunchServices row alive (`(exited-with-subordinates)`, and the Dock's "Stop running in
// background"), kept holding their ports, and blocked the update that was waiting on that row.
//
// The one record that survives reparenting is the app's macOS coalition (`platform/app-coalition.ts`),
// so ownership is: in THIS app's coalition, as the kernel reports it for that pid; no longer attached
// to the app's own process tree; not something the app means to outlive Quit; and working inside a
// checkout one of this daemon's sessions ran in. All four are required.
//
// * Attached processes belong to the daemon's own teardown (a worktree `git`, a workflow check, an
//   LLM run), and cutting one off mid-write could leave a lock behind. Only what has been orphaned,
//   and what runs beneath an orphan, is swept - plus whatever runs beneath an agent that did not
//   finish stopping in time, which nothing else will end once the daemon is gone.
// * A terminal multiplexer's server and every pane beneath it outlive Quit by design.
// * The update helper and the service starter are detached from the app on purpose, and the app's
//   own bundle is the app. The app's processes are protected themselves, not what runs beneath the
//   daemon: that is where an agent that did not finish stopping is.
// * A process that never reported its working directory, or reported one outside every session's
//   checkout, is unverified and is never signalled.
//
// Best effort and bounded: it runs during a shutdown with a deadline, and what it misses is what
// leaked before.

/** SIGTERM first, so a dev server can close its sockets and jest its workers, then SIGKILL. */
export const LEFTOVER_TERM_GRACE_MS = 1_500;
/**
 * The whole sweep, every read included, so a shutdown that is already late is not made later. It
 * runs beside the other drains rather than after them, and a loaded Mac (a load average near 50 was
 * measured) takes seconds over the process table, `lsappinfo` and `lsof` alone.
 */
export const LEFTOVER_DEADLINE_MS = 10_000;
/** Killing a parent orphans its children, who are the next round's candidates. */
const MAX_ROUNDS = 4;
const POLL_MS = 100;

/**
 * The commands that run a terminal multiplexer's server. Agents in its panes outlive Quit by design
 * (`docs/harnesses-and-terminals.md`): derived from the executable catalog for the backends it
 * names, plus the helper names those backends start under.
 */
const MULTIPLEXER_COMMANDS: ReadonlySet<string> = new Set([
  EXECUTABLE_SPECS.tmux.command,
  EXECUTABLE_SPECS.herdr.command,
  EXECUTABLE_SPECS.cmux.command,
  EXECUTABLE_SPECS.wezterm.command,
  "herdr-core", "hc", "wezterm-gui", "wezterm-mux-server",
]);

function argvZero(command: string): string {
  const first = command.trimStart().split(/\s+/, 1)[0] ?? "";
  // `tmux: server (/private/tmp/tmux-501/default) (tmux)`: BSD's setproctitle appends a colon.
  return basename(first).replace(/:$/, "");
}

/** The update helper's runtime copy, as the executable path (`argv[0]`): `<state>/update-runtimes/attempt-<nonce>/Runtime.app/Contents/MacOS/Mission Control`. */
const UPDATE_RUNTIME_EXECUTABLE = /\/update-runtimes\/[^/]+\/Runtime\.app\/Contents\/MacOS\/[^/]+$/;
/** Runtimes a source-run helper or service starter executes under. */
const SCRIPT_RUNTIMES: ReadonlySet<string> = new Set(["node", "nodejs", "electron", "bun"]);
/**
 * A command line that mentions one of the helpers' files or directories. That is all a flattened command line can
 * say: whether it LAUNCHES one or merely names it depends on where its arguments begin and end, which only
 * the real argument list knows.
 */
const MENTIONS_HELPER = /apply-update\.mjs|start-service\.mjs|\/update-runtimes\/|Runtime\.app\/Contents\//;

/** Which protected helper a real argument list launches: its runtime copy as the executable, or a script runtime whose first argument is its script. */
function launchedHelper(argv: readonly string[]): "update helper" | "service starter" | null {
  const [executable = "", ...rest] = argv;
  if (UPDATE_RUNTIME_EXECUTABLE.test(executable)) return "update helper";
  if (!SCRIPT_RUNTIMES.has(basename(executable))) return null;
  const script = rest.find((argument) => !argument.startsWith("-"));
  if (script === undefined) return null;
  if (/(^|\/)scripts\/apply-update\.mjs$/.test(script)) return "update helper";
  if (/(^|\/)scripts\/start-service\.mjs$/.test(script)) return "service starter";
  return null;
}

/**
 * Why a command is never an agent's tool, or null when it may be.
 *
 * Only the app's own bundle counts as the app: another `.app` in the coalition (a headed Playwright
 * browser, an Electron app under test) was started by an agent's tool and is the sweep's to stop.
 * The test is the START of the command line, the executable, so a tool shell that merely names a
 * path inside the bundle in its arguments is not protected by it.
 *
 * The update helper (`update-helper-runtime.mjs`) and the service starter (`scripts/start-service.mjs`) are
 * recognized by what they LAUNCH, read from the process's real argument list, not guessed from the flattened
 * command line: the runtime copy `<state>/update-runtimes/attempt-<nonce>/Runtime.app/Contents/MacOS/Mission Control`
 * as the executable, or a script runtime whose first argument is the script. A command that merely NAMES
 * those files - a watcher, a linter, `tail -f` of the helper's log - is an agent's tool. A command that
 * mentions them whose arguments cannot be read is unverified, and an unverified process is never signalled.
 * Neither depends on its working directory: the helper inherits its spawner's, and the starter runs
 * from a source checkout, which can itself be a session's.
 */
export function protectedReason(command: string, bundlePaths: readonly string[] = [], argv?: readonly string[] | null): string | null {
  const text = command.trimStart();
  if (bundlePaths.some((bundle) => text.startsWith(`${bundle}/Contents/`))) return "application";
  if (MENTIONS_HELPER.test(text)) {
    if (!argv?.length) return "unverified helper";
    const helper = launchedHelper(argv);
    if (helper) return helper;
  }
  if (MULTIPLEXER_COMMANDS.has(argvZero(text))) return "terminal multiplexer";
  return null;
}

/** Roots too broad to say "this is a session's checkout": everything beneath them would match. */
export function usableRoots(
  roots: Iterable<string>,
  { home = homedir(), stateDirectory, realpath = realpathSync }: { home?: string; stateDirectory?: string; realpath?: (path: string) => string } = {},
): string[] {
  const canonical = (path: string) => { try { return realpath(path); } catch { return path; } };
  const guarded = [home, ...(stateDirectory ? [stateDirectory] : [])].map(canonical);
  const usable = new Set<string>();
  for (const root of roots) {
    if (!root.startsWith("/")) continue;
    const real = canonical(root).replace(/\/+$/, "") || "/";
    if (real === "/") continue;
    // A root that is, or contains, the home directory or the state directory would sweep up the
    // operator's own work. Roots INSIDE them (a worktree pool, a repository under home) are the point.
    if (guarded.some((guard) => guard === real || guard.startsWith(`${real}/`))) continue;
    usable.add(real);
  }
  return [...usable];
}

function within(path: string, roots: readonly string[], canonical: (path: string) => string): boolean {
  const real = canonical(path);
  return roots.some((root) => real === root || real.startsWith(`${root}/`));
}

/** An agent that did not finish stopping, with the identity it had when the drain gave up on it. */
export interface StuckDriver {
  pid: number;
  /** Null when it could not be read then, which leaves the agent out: a pid alone says nothing about which process holds it now. */
  birth: string | null;
}

/** What a caller knows that the machine does not say: where the sessions ran, and which agents are still stopping. */
export interface LeftoverOptions {
  stateDirectory?: string;
  /** Agents that did not finish stopping in time. They and what runs beneath them are in scope although still attached. */
  stuckDrivers?: readonly StuckDriver[];
}

export interface LeftoverDeps {
  platform: NodeJS.Platform;
  /** Whether this daemon is an Electron utility process: the only kind that belongs to an app. */
  appOwned: () => boolean;
  pid: number;
  /** The app main process, parent of this utility process. */
  parentPid: number;
  uid: number | null;
  executable: string;
  home: string;
  readCoalition: CoalitionReader;
  /** The coalition id the kernel reports for a pid, or null. */
  coalitionOf: (pid: number) => number | null;
  listProcesses: () => Promise<ProcessTable>;
  readCwds: (pids: readonly number[]) => Promise<Map<number, string>>;
  /** What identifies one process for as long as it lives; a pid handed to another process reads differently. */
  birth: (pid: number) => string | null;
  /** The start time and command line a process has right now, as `ps` prints them, or null when it cannot be read. */
  readIdentity: (pid: number) => { start: string; command: string } | null;
  /** A process's real argument list, or null when it cannot be read. Only asked about commands that mention a protected helper. */
  readArguments: (pid: number) => readonly string[] | null;
  /** How long the whole sweep may take. Tests give a loaded machine more. */
  deadlineMs: number;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  realpath: (path: string) => string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
}

function defaults(): LeftoverDeps {
  return {
    platform: process.platform,
    appOwned: () => Boolean((process as NodeJS.Process & { parentPort?: unknown }).parentPort),
    pid: process.pid,
    parentPid: process.ppid,
    uid: process.getuid?.() ?? null,
    executable: process.execPath,
    home: homedir(),
    readCoalition: readOwnAppCoalition,
    coalitionOf: coalitionIdOf,
    listProcesses: () => processInspector().listProcesses(),
    readCwds: async (pids) => (await processInspector().readCwds(pids)).cwds,
    birth: (pid) => { try { return processBirth(pid); } catch { return null; } },
    readIdentity: (pid) => processInspector().readStartAndCommandSync(pid),
    readArguments: processArgv,
    deadlineMs: LEFTOVER_DEADLINE_MS,
    kill: (pid, signal) => { process.kill(pid, signal); },
    realpath: realpathSync,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (message) => console.log(message),
  };
}

export interface LeftoverReport {
  /** Why nothing was swept, or null when the sweep ran. */
  skipped: string | null;
  /** Processes that took a signal. */
  signalled: number;
  /** Candidates still alive when the sweep ended. */
  remaining: number;
}

const skipped = (reason: string): LeftoverReport => ({ skipped: reason, signalled: 0, remaining: 0 });

/** The set of pids that are `seeds` or run beneath one of them, by the snapshot's parentage. */
function closure(seeds: Iterable<number>, rows: readonly ProcessRow[]): Set<number> {
  const children = new Map<number, number[]>();
  for (const row of rows) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row.pid]);
  const found = new Set<number>();
  const queue = [...seeds];
  while (queue.length) {
    const pid = queue.pop()!;
    if (found.has(pid)) continue;
    found.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return found;
}

const TIMED_OUT = Symbol("the sweep's deadline passed");

/** A read that outlasts what is left of the sweep's deadline is abandoned, never waited for. */
function bounded<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  if (ms <= 0) { void work.catch(() => {}); return Promise.resolve(TIMED_OUT); }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMED_OUT), ms);
    work.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}

/**
 * Stop what this daemon's sessions' agents left running, once the sessions themselves are stopped.
 *
 * `roots` are the checkouts those sessions ran in. Never throws: a shutdown must finish whether or
 * not this could read the machine, and a read that did not answer completely signals nothing. A
 * daemon that belongs to an app and could not sweep says why in its log.
 */
export async function reapSessionLeftovers(
  roots: Iterable<string>,
  options: LeftoverOptions = {},
  overrides: Partial<LeftoverDeps> = {},
): Promise<LeftoverReport> {
  const deps = { ...defaults(), ...overrides };
  try {
    const report = await sweep(roots, options, deps);
    if (report.skipped && deps.platform === "darwin" && deps.appOwned() && !QUIET_SKIPS.has(report.skipped)) {
      deps.log(`[sdk] did not stop what session agents left running: ${report.skipped}`);
    }
    return report;
  } catch (error) {
    deps.log(`[sdk] could not stop what session agents left running: ${error instanceof Error ? error.message : String(error)}`);
    return skipped("failed");
  }
}

/** Skips that are not a failure: there was nothing to look in, or this daemon is not an app's. */
const QUIET_SKIPS: ReadonlySet<string> = new Set(["no session checkout to look in", "the daemon is not in a Mission Control app's coalition"]);

async function sweep(allRoots: Iterable<string>, options: LeftoverOptions, deps: LeftoverDeps): Promise<LeftoverReport> {
  if (deps.platform !== "darwin") return skipped("no coalition on this platform");
  if (!deps.appOwned()) return skipped("the daemon does not belong to an app");
  const roots = usableRoots(allRoots, { home: deps.home, stateDirectory: options.stateDirectory, realpath: deps.realpath });
  if (!roots.length) return skipped("no session checkout to look in");

  const canonical = (path: string) => { try { return deps.realpath(path); } catch { return path; } };
  const deadline = deps.now() + deps.deadlineMs;
  const left = () => deadline - deps.now();
  const births = new Map<number, string>();
  const signalled = new Set<number>();
  // What an earlier round spared - attached to the app, or protected, or beneath either - by identity. Its parent
  // exiting does not make it an orphan of an agent: a hook the daemon's own `git` was running stays the daemon's,
  // and a pane whose multiplexer server exited meanwhile stays the operator's.
  const spared = new Map<number, string>();
  let remaining = 0;
  // Why a later look gave up, when one did. The sweep had already signalled by then, so it is not a skipped sweep and
  // must still say what it stopped; its reason goes on that line.
  let gaveUp: string | null = null;

  const alive = (pid: number): boolean => {
    const born = births.get(pid);
    return born !== undefined && deps.birth(pid) === born;
  };
  // Right before a signal, so a pid handed to another process since the snapshot is never signalled.
  const signal = (pid: number, name: NodeJS.Signals): boolean => {
    if (!alive(pid)) return false;
    // The budget is checked last, after the identity read that can itself take seconds on a loaded Mac, and
    // right before the signal: a batch that crosses the deadline stops mid-way, and a late wake sends nothing.
    if (left() <= 0) return false;
    try { deps.kill(pid, name); signalled.add(pid); return true; } catch { return false; /* It exited between the check and the signal. */ }
  };

  for (let round = 0; round < MAX_ROUNDS && left() > 0; round += 1) {
    const found = await findLeftovers(roots, options, deps, canonical, left, spared);
    if (typeof found === "string") {
      if (round === 0) return skipped(found);
      gaveUp = found;
      break;
    }
    if (!found.length) { remaining = 0; break; }
    remaining = found.length;
    for (const { pid, birth } of found) births.set(pid, birth);
    // The budget can run out while processes are inspected: nothing is signalled after it.
    if (left() <= 0) break;
    // Each process's grace period runs from ITS OWN SIGTERM: signalling the first ones takes time the last ones must not lose.
    const askedAt = new Map<number, number>();
    for (const { pid } of found) if (signal(pid, "SIGTERM")) askedAt.set(pid, deps.now());
    const dueAt = (pid: number) => (askedAt.get(pid) ?? Number.POSITIVE_INFINITY) + LEFTOVER_TERM_GRACE_MS;
    // Only a process whose whole grace period fits in the budget can be escalated. A process asked too close to the
    // end is left as SIGTERM left it, whatever time a late wake finds: killing it early would turn "asked to stop"
    // into "cut off mid-shutdown".
    const escalable = () => found.filter(({ pid }) => askedAt.has(pid) && dueAt(pid) <= deadline && alive(pid));
    while (deps.now() < deadline && escalable().some(({ pid }) => deps.now() < dueAt(pid))) await deps.sleep(POLL_MS);
    for (const { pid } of escalable()) if (deps.now() >= dueAt(pid)) signal(pid, "SIGKILL");
    await deps.sleep(POLL_MS);
    remaining = found.filter(({ pid }) => alive(pid)).length;
    // Something was asked to stop too late for its grace period to fit: the budget cannot cover another round either.
    if (found.some(({ pid }) => askedAt.has(pid) && dueAt(pid) > deadline && alive(pid))) break;
  }

  // However the loop ended, what is still running is everything it ever found that has not exited.
  remaining = [...births.keys()].filter(alive).length;
  if (signalled.size) {
    deps.log(`[sdk] stopped ${signalled.size} process${signalled.size === 1 ? "" : "es"} that session agents left running`
      + (remaining ? ` (${remaining} still running)` : "")
      + (gaveUp ? `; the next look failed: ${gaveUp}` : ""));
  } else if (gaveUp) {
    deps.log(`[sdk] did not stop what session agents left running: ${gaveUp}`);
  }
  return { skipped: null, signalled: signalled.size, remaining };
}

interface Leftover { pid: number; birth: string }

/** One look: the processes that are the sweep's to stop, or why this look cannot say. */
async function findLeftovers(
  roots: readonly string[],
  options: LeftoverOptions,
  deps: LeftoverDeps,
  canonical: (path: string) => string,
  left: () => number,
  spared: Map<number, string>,
): Promise<Leftover[] | string> {
  const own = await bounded(deps.readCoalition({ pid: deps.pid, executable: deps.executable, timeoutMs: Math.max(1, Math.min(4_000, left())) }), left());
  if (own === TIMED_OUT) return "the sweep ran out of time reading the daemon's coalition";
  if (own.kind === "not-an-app") return "the daemon is not in a Mission Control app's coalition";
  if (own.kind === "unreadable") return `the daemon's coalition could not be read (${own.reason})`;

  // Which agents are still the ones the drain gave up on is settled BEFORE the table is read: an agent that exits
  // while the table is read leaves its children orphaned in that table (swept), and one that exits after it was
  // known to be stuck still has its children counted as its own, not as the daemon's work they only look like.
  const stuck = (options.stuckDrivers ?? []).filter(({ pid, birth }) => birth !== null && deps.birth(pid) === birth).map(({ pid }) => pid);
  const read = await bounded(deps.listProcesses(), left());
  if (read === TIMED_OUT) return "the sweep ran out of time reading the process table";
  const table = read;
  // A snapshot that left a process out cannot show that a candidate is orphaned or unprotected.
  if (table.failure || table.incompleteRows || table.overflowed) return "the process table could not be read completely";

  const rows = table.rows;
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  // The daemon's ancestors, which can never be its leftovers.
  const ancestors = new Set<number>();
  for (let pid = deps.pid, hops = 0; pid > 1 && hops < 64; hops += 1) {
    ancestors.add(pid);
    pid = byPid.get(pid)?.ppid ?? 0;
  }
  // The app's own tree: everything still attached to the process that is running this daemon. Its
  // teardown is not this sweep's - except beneath an agent that is still stopping, which nothing
  // else will end once the daemon is gone.
  const attached = closure([deps.pid, ...(deps.parentPid > 1 ? [deps.parentPid] : [])], rows);
  for (const pid of closure(stuck, rows)) attached.delete(pid);
  for (const pid of ancestors) attached.add(pid);
  const bundles = [...new Set([own.bundlePath, canonical(own.bundlePath)])];
  const kept = rows.flatMap((row) => {
    const reason = protectedReason(row.command, bundles, MENTIONS_HELPER.test(row.command) ? deps.readArguments(row.pid) : null);
    return reason === null ? [] : [{ pid: row.pid, reason }];
  });
  // The app's own processes are protected themselves. What runs BENEATH the daemon is not: an agent
  // that did not finish stopping, and its tools, are exactly that. Everything else kept keeps what runs beneath it.
  const protectedPids = new Set([...kept.map(({ pid }) => pid), ...closure(kept.filter(({ reason }) => reason !== "application").map(({ pid }) => pid), rows)]);
  // The first time a process is seen attached or protected, remember which process it was. A later round that finds it
  // orphaned (its parent finished, or its multiplexer exited) still leaves it alone, while a pid handed to another
  // process does not inherit the exclusion.
  for (const pid of [...attached, ...protectedPids]) {
    if (ancestors.has(pid) || spared.has(pid)) continue;
    const identity = deps.birth(pid);
    if (identity !== null) spared.set(pid, identity);
  }

  const contenders = rows.filter((row) =>
    row.pid > 1 && row.pid !== deps.pid
    && (deps.uid === null || row.uid === deps.uid)
    && !/^[ZX]/.test(row.state)
    && !attached.has(row.pid) && !protectedPids.has(row.pid)
    // A command the snapshot could not read cannot be shown not to be protected.
    && row.command !== "");
  // The kernel's own answer for this pid, not a listing that stops at 80. Read here only to keep the next
  // step to the dozens of processes that could be ours; the answer that counts is the one inside it.
  const inCoalition = contenders.filter((row) => deps.coalitionOf(row.pid) === own.coalition);
  // Identity next, and bound to the row everything above was decided from. The process at this pid must
  // still have the start time AND command line the snapshot recorded, and its coalition is read BETWEEN the
  // two birth reads that bracket that check, so the membership, the start, the command and the identity that
  // authorizes the signal are all about one process: a pid handed to another one - in the same second, running
  // the same command, in the same checkout, in another coalition - fails one of them.
  const identities = new Map<number, string>();
  for (const row of inCoalition) {
    if (left() <= 0) return "the sweep ran out of time inspecting processes";
    const before = deps.birth(row.pid);
    const member = deps.coalitionOf(row.pid) === own.coalition;
    const now = deps.readIdentity(row.pid);
    const after = deps.birth(row.pid);
    if (before === null || before !== after || !member || !now) continue;
    if (flattenProcessText(now.start) !== flattenProcessText(row.start) || flattenProcessText(now.command) !== flattenProcessText(row.command)) continue;
    if (spared.get(row.pid) === before) continue;
    identities.set(row.pid, before);
  }
  const members = inCoalition.filter((row) => identities.has(row.pid));
  if (!members.length) return [];

  const cwdRead = await bounded(deps.readCwds(members.map((row) => row.pid)), left());
  if (cwdRead === TIMED_OUT) return "the sweep ran out of time reading working directories";
  const found: Leftover[] = [];
  for (const row of members) {
    if (left() <= 0) return "the sweep ran out of time inspecting processes";
    const cwd = cwdRead.get(row.pid);
    if (cwd === undefined || !within(cwd, roots, canonical)) continue;
    // Still the process every observation above was about, now that the last of them is in.
    const birth = identities.get(row.pid)!;
    if (deps.birth(row.pid) === birth) found.push({ pid: row.pid, birth });
  }
  return found;
}
