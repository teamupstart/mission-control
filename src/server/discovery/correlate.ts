import type { AgentType, NameSource, PaneDialog, PermissionMode } from "@shared/types.ts";
import type { TerminalHandle } from "@shared/terminal.ts";
import { daemonOwnedPids, listProcesses, type Proc } from "./processes.ts";
import { enumerateTerminals, type TerminalEnumeration } from "../terminal/enumerate.ts";
import type {
  EmulatorId,
  EmulatorPane,
  MultiplexerId,
  MuxPane,
} from "../terminal/types.ts";
import { gitInfo, type GitInfo } from "../util/git.ts";
import { readProcCwds } from "./proc-cwd.ts";
import { annotatePaneState } from "./pane-mode.ts";
import { annotateCodexRollouts } from "./codex-rollouts.ts";
import {
  hasMissionLaunchAncestor,
  missionLaunchAncestor,
  missionLaunchMarkers,
  type MissionLaunchMarkers,
} from "../terminal/launch-process.ts";

/** basename of a path, or "" for null/root - used for name fallbacks. */
function basename(p: string | null): string {
  if (!p) return "";
  const parts = p.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] ?? "";
}

/**
 * The passively-observable shape of a session, produced purely from OS state.
 * The registry merges this with hook/state data (agentSessionId, precise state,
 * activity) that discovery can't see.
 */
export interface DiscoveredSession {
  /** Stable synthetic id from tty + root agent pid + start time. */
  syntheticId: string;
  agent: AgentType;
  name: string;
  nameSource: NameSource;
  cwd: string | null;
  gitBranch: string | null;
  /** Root of the checkout `cwd` sits in, resolved through symlinks. */
  gitRoot: string | null;
  /** Root of the repo that checkout belongs to (see `GitInfo.repoRoot`). */
  repoRoot: string | null;
  pid: number;
  tty: string | null;
  /** Every terminal pane this session is reachable through. See `Session.terminals`. */
  terminals: TerminalHandle[];
  /** Agent process start time (epoch ms), 0 when unparseable. */
  startedAt: number;
  /**
   * The agent runs beneath one of Mission Control's own launch wrappers
   * (`hasMissionLaunchAncestor`), read from the same process snapshot. Optional only so a
   * hand-built sweep in a test need not state it; `correlate` always sets it.
   */
  missionLaunched?: boolean;
  /**
   * The private state home of the Mission Control launch the agent runs beneath
   * (`missionLaunchAncestorHome`), or null. Names the launch exactly, so a launch's work unit
   * hand-over (`terminal-launch-work-units.ts`) is taken only by the agent that launch started.
   */
  missionLaunchHome?: string | null;
  missionLaunchOwner?: {pid:number; startMs:number};
  /** Exact passive identity evidence, when the agent process holds its rollout open. */
  agentSessionId?: string | null;
  transcriptPath?: string | null;
  /**
   * A cycle-controlled harness's live permission mode, read off the pane by
   * `annotatePaneState`. Undefined when we couldn't read it (a menu-controlled Codex
   * session, no pane handle, or a dialog covering the mode line) - the registry then
   * keeps whatever another source last reported rather than treating "unknown" as
   * "changed".
   */
  permissionMode?: PermissionMode;
  /**
   * The option dialog on this session's pane, from the same capture the mode line
   * is read off (`annotatePaneState`). Null - not undefined - when the pane was
   * read and showed no menu, because that is a FACT the registry must apply: a
   * dismissed dialog has to clear the card. Undefined only when there was no
   * capture to draw it from, which the registry leaves alone.
   */
  paneDialog?: PaneDialog | null;
}

/**
 * What discovery knows about a session at the moment it decides whether to show it: after the
 * synthetic id and cwd are resolved, before any git, pane, or rollout read.
 */
export interface DiscoveryCandidate {
  syntheticId: string;
  agent: AgentType;
  cwd: string | null;
  missionLaunched: boolean;
}

/**
 * Whether a candidate belongs on the dashboard. Built once per sweep by
 * `Registry.discoveryAdmission`; absent means admit everything. A session it refuses is simply
 * not in the sweep, so the registry's unseen loop evicts any card it already had.
 */
export type DiscoveryAdmit = (candidate: DiscoveryCandidate) => boolean;

/**
 * One sweep's admission: the predicate, and the cwds of the candidates it refused, filled in
 * as the sweep calls it. The poller hands `hiddenCwds` to that same sweep's
 * `Registry.applyDiscovery`, so a set is never committed by a different sweep.
 */
export interface DiscoveryAdmission {
  admit: DiscoveryAdmit | undefined;
  hiddenCwds: ReadonlySet<string>;
}

export interface DiscoveryInput {
  procs: Proc[];
  /**
   * What each terminal backend can see, in naming-priority order (see `enumerateTerminals`).
   *
   * A LIST, not the `{ tmux, wezterm }` pair of named fields this used to be. That struct was
   * the structural blocker for the whole terminal migration: it made "how many backends are
   * there" a fact of the type rather than of the registries, so a third one had nowhere to
   * go and every consumer below had to be taught its name.
   */
  terminals: TerminalEnumeration[];
}

/**
 * Gather the raw sources. Exposed separately so tests can inject input.
 *
 * Sequential, where this used to be a `Promise.all`: the sweep now takes the process table,
 * because a backend that declares a `hostProcess` must not be asked anything when its GUI is
 * not running (see `enumerateTerminals`). The lost overlap is one `ps` read; what it buys is
 * that the same reading answers both the gate and the correlation, instead of an adapter
 * growing a private second way to ask whether its app is up.
 */
export async function gatherDiscoveryInput(
  emulators?: Parameters<typeof enumerateTerminals>[1],
): Promise<DiscoveryInput> {
  const procs = await listProcesses();
  const terminals = await enumerateTerminals(procs, emulators);
  return { procs, terminals };
}

/**
 * One backend's pane on one tty, plus the name that backend offers for a session sitting on
 * it.
 *
 * `name` is precomputed because it is the ONE thing the two axes answer differently - a
 * multiplexer names by session, an emulator by tab title - and resolving it here is what
 * lets the correlation loop pick a namer by priority instead of by an `if/else` chain whose
 * arm order silently IS the priority.
 *
 * The pane is carried whole rather than reduced to a handle at this point, because the
 * naming walk wants the whole pane (its cwd fallback, its title) while `handleOf` wants only
 * what a `Session` records.
 */
type TerminalCandidate =
  | { kind: "multiplexer"; backend: MultiplexerId; name: string; pane: MuxPane }
  | { kind: "emulator"; backend: EmulatorId; name: string; pane: EmulatorPane };

/** One representative agent tty. Cwd is display metadata, never a pane address. */
interface AgentTty {
  tty: string;
}

/**
 * Index every enumerated pane by the agent tty it belongs to, using exact keys.
 *
 * The tty a backend reports itself is the strong key and always wins. A tty-less
 * multiplexer pane gets an exact second key when its root process is a unique closest
 * ancestor of, or identical to, the representative agent in this same process snapshot.
 * A tty-less emulator is not paired by cwd or elimination. Its launch UUID can be
 * retained by the Registry only after its exact process lifetime has been verified.
 *
 * Declining is the important half. A wrong pairing does not degrade, it MISDIRECTS - the
 * card would focus someone else's tab and type a prompt into it, which is the failure mode
 * every write path in this codebase is arranged to avoid. An unpaired session is the
 * already-tested handleless one: it is named `<agent> <pid>`, its Send is disabled and its
 * Focus refuses. That is a visible absence, and it is what "degrades correctly" means here.
 */
function panesByTty(
  terminals: readonly TerminalEnumeration[],
  procs: readonly Proc[],
  agentTtys: readonly AgentTty[],
  roots: ReadonlyMap<string, Proc>,
): Map<string, TerminalCandidate[]> {
  const byTty = new Map<string, TerminalCandidate[]>();
  const add = (tty: string | null, c: TerminalCandidate): void => {
    if (!tty) return;
    let list = byTty.get(tty);
    if (!list) byTty.set(tty, (list = []));
    // At most one candidate per backend per tty, LAST reported winning - which is what the
    // `Map.set` this replaced did, and the two are not the same by accident. One backend can
    // report the same pane twice: `tmux list-panes -a` walks sessions then windows, so a
    // window linked into two sessions (`new-session -t`, `link-window`) yields that pane once
    // per session, with a different `session_name` each time. Appending both would let the
    // arrival order of a duplicate decide a card's name - and, through `MuxHandle.session`,
    // which session `rename-session` and `kill-session` target.
    const at = list.findIndex((x) => x.backend === c.backend);
    if (at >= 0) list[at] = c;
    else list.push(c);
  };

  for (const e of terminals) {
    if (e.kind === "multiplexer") {
      // A multiplexer session always has a name, so this never falls through to the cwd.
      //
      // `sessionName`, NOT `session`: the second is the target spec, and the two are one
      // string only in tmux. Naming a card by the address would title every cmux session
      // with a UUID.
      for (const p of e.panes ?? []) add(p.tty, { kind: "multiplexer", backend: e.backend, name: p.sessionName, pane: p });
    } else {
      // The explicit tab title, and NOT the OS window title, which agents overwrite with a
      // noisy status/spinner. An untitled tab falls back to the cwd basename below - it
      // still names its session, and its `nameSource` is still this backend.
      for (const p of e.panes ?? []) add(p.tty, { kind: "emulator", backend: e.backend, name: p.tabTitle, pane: p });
    }
  }

  // Exact second key for multiplexers that cannot report a tty. The pane's root process
  // must be the representative agent itself (an exec-replaced shell) or on its real parent
  // chain in this same snapshot; a missing or merely nearby pid proves nothing. The closest
  // match within a backend wins only when unique, and an existing tty candidate suppresses
  // this fallback entirely.
  const byPid = new Map(procs.map((proc) => [proc.pid, proc]));
  const muxPanes = new Map<MultiplexerId, MuxPane[]>();
  for (const terminal of terminals) {
    if (terminal.kind !== "multiplexer") continue;
    const panes = muxPanes.get(terminal.backend);
    if (panes) panes.push(...terminal.panes ?? []);
    else muxPanes.set(terminal.backend, [...terminal.panes ?? []]);
  }
  for (const { tty } of agentTtys) {
    const root = roots.get(tty);
    if (!root) continue;
    const distances = ancestorDistances(root, byPid);
    for (const [backend, panes] of muxPanes) {
      if ((byTty.get(tty) ?? []).some((candidate) => candidate.backend === backend)) continue;
      const matches = panes.flatMap((pane) => {
        if (pane.tty !== null || pane.panePid === null || pane.panePid <= 0) return [];
        const distance = distances.get(pane.panePid);
        return distance === undefined ? [] : [{ pane, distance }];
      });
      const nearest = Math.min(...matches.map((match) => match.distance));
      const closest = matches.filter((match) => match.distance === nearest);
      if (closest.length !== 1) continue;
      const pane = closest[0]!.pane;
      add(tty, { kind: "multiplexer", backend, name: pane.sessionName, pane });
    }
  }

  // Fallbacks are added after the direct-tty pass, so restore terminal enumeration order
  // before naming and handle composition consume each list. That keeps registry priority
  // authoritative even when an earlier backend needed a later correlation pass.
  const order = new Map(
    terminals.map((terminal, index) => [`${terminal.kind}:${terminal.backend}`, index]),
  );
  for (const candidates of byTty.values()) {
    candidates.sort((a, b) =>
      (order.get(`${a.kind}:${a.backend}`) ?? Number.MAX_SAFE_INTEGER) -
      (order.get(`${b.kind}:${b.backend}`) ?? Number.MAX_SAFE_INTEGER));
  }
  return byTty;
}

/** The agent itself and every resolvable parent, keyed by exact distance from the agent. */
function ancestorDistances(root: Proc, byPid: ReadonlyMap<number, Proc>): Map<number, number> {
  const distances = new Map<number, number>([[root.pid, 0]]);
  const visited = new Set([root.pid]);
  let current = root;
  let distance = 0;
  while (true) {
    const parent = byPid.get(current.ppid);
    if (!parent || visited.has(parent.pid)) break;
    visited.add(parent.pid);
    distance += 1;
    distances.set(parent.pid, distance);
    current = parent;
  }
  return distances;
}

/**
 * Reduce an enumerated pane to the handle a `Session` carries.
 *
 * What `legacyHandles` was, with the vendor names gone: it projected onto `Session.tmux` /
 * `Session.wezterm`, so a backend with no field of its own correlated, named its session,
 * and then silently recorded no handle - discovered but unreachable. Phase 3 replaced those
 * two named siblings with a list, and this is the whole of what was left to write. Nothing
 * here can recognise a vendor, and there is no longer a `Number` cast either: the adapters
 * normalize pane ids to strings and the handle keeps them that way.
 */
function handleOf(c: TerminalCandidate): TerminalHandle {
  if (c.kind === "multiplexer") {
    const p = c.pane;
    return {
      kind: "multiplexer",
      backend: c.backend,
      session: p.session,
      sessionName: p.sessionName,
      windowIndex: p.windowIndex,
      windowName: p.windowName,
      paneId: p.paneId,
    };
  }
  const p = c.pane;
  return {
    kind: "emulator",
    backend: c.backend,
    paneId: p.paneId,
    tabId: p.tabId,
    ...(p.incarnation ? { incarnation: p.incarnation } : {}),
    windowId: p.windowId,
    tabTitle: p.tabTitle,
    isActive: p.isActive,
  };
}

/**
 * The representative agent process for a tty's process group: the real
 * interactive agent, not a launcher. We prefer a *native* agent (the actual
 * `claude`/`codex` binary) over a wrapper match (`make claude`, `sh -c claude`),
 * then the ancestor-most process in that pool (its parent isn't another agent of
 * the pool). This matters because a launcher's cwd is where it was invoked -
 * often the main repo - while the agent runs in, and writes its transcript
 * under, its own cwd (e.g. a worktree). Deterministic across polls: ties break
 * by earliest start then lowest pid.
 */
export function chooseAgentRoot(group: Proc[]): Proc | null {
  const natives = group.filter((p) => p.agentNative);
  const pool = natives.length > 0 ? natives : group;
  const pids = new Set(pool.map((p) => p.pid));
  const roots = pool.filter((p) => !pids.has(p.ppid));
  const cands = roots.length > 0 ? roots : pool;
  return [...cands].sort((a, b) => a.startMs - b.startMs || a.pid - b.pid)[0] ?? null;
}

/**
 * Group tty-attached agent processes by tty, skipping the ones we spawned ourselves.
 *
 * This is what a session IS, and it is asked in exactly one place so that the two callers -
 * `correlate`, which builds the cards, and `representativeAgentPids`, which resolves their
 * cwds - cannot come to different answers about what is on the dashboard.
 *
 * Only a live process can represent the session. Being an agent is `processes.ts`'s
 * question. Having a tty is what makes it somebody's INTERACTIVE session rather than a
 * headless run. Not being ours (`daemonOwnedPids`) is what stops an embedded session's own
 * CLI subprocess - which inherits the daemon's controlling terminal, because the vendor SDK
 * owns that spawn - from being carded a second time as a terminal session beside the SDK
 * card it already has.
 */
function groupAgentsByTty(procs: Proc[]): Map<string, Proc[]> {
  const ours = daemonOwnedPids(procs);
  const byTty = new Map<string, Proc[]>();
  for (const p of procs) {
    if (p.zombie || !p.agent || !p.tty || ours.has(p.pid)) continue;
    let g = byTty.get(p.tty);
    if (!g) byTty.set(p.tty, (g = []));
    g.push(p);
  }
  return byTty;
}

/** The representative agent pid on each tty - the pids whose real cwd we resolve. */
export function representativeAgentPids(procs: Proc[]): number[] {
  const pids: number[] = [];
  for (const [, group] of groupAgentsByTty(procs)) {
    const root = chooseAgentRoot(group);
    if (root) pids.push(root.pid);
  }
  return pids;
}

/**
 * Correlate processes with terminal panes to produce one session per agent.
 *
 * The strongest join is process -> controlling tty -> pane. A multiplexer that cannot
 * report a tty may instead join through an exact root PID or ancestor in the same process
 * snapshot. We group agent processes by tty, pick the representative agent process on each tty
 * (`chooseAgentRoot`), and name the session by the highest-priority terminal backend
 * holding a pane on that tty - which no longer means "tmux, else wezterm, else the pid",
 * because this function names no backend at all. It reads the enumerations the registries
 * produced, in the order they declared, and a machine running neither shipped backend gets
 * the same already-tested `process` path a machine running both would if their panes moved.
 *
 * `procCwds` maps a representative pid to its real working directory (from
 * `readProcCwds`); it takes precedence over the pane's reported path, which only
 * tracks where the pane's launcher was invoked. Absent an entry we fall back to
 * the pane path, preserving the old behavior.
 *
 * `readGit` is the per-session Git read, injectable so a test can observe which sessions
 * reach it; admission must keep a hidden session from ever getting there.
 */
export function correlate(
  input: DiscoveryInput,
  procCwds: Map<number, string> = new Map(),
  admit?: DiscoveryAdmit,
  markers: MissionLaunchMarkers = missionLaunchMarkers(),
  readGit: (cwd: string | null) => GitInfo = gitInfo,
): DiscoveredSession[] {
  const byPid = new Map(input.procs.map((proc) => [proc.pid, proc]));
  // Build representative processes before the exact multiplexer ancestry join.
  const groups = [...groupAgentsByTty(input.procs)];
  const roots = new Map<string, Proc>();
  const agentTtys: AgentTty[] = [];
  for (const [tty, group] of groups) {
    const root = chooseAgentRoot(group);
    if (!root) continue;
    roots.set(tty, root);
    agentTtys.push({ tty });
  }

  const byTty = panesByTty(input.terminals, input.procs, agentTtys, roots);
  const sessions: DiscoveredSession[] = [];

  for (const [tty] of groups) {
    const root = roots.get(tty);
    if (!root) continue;
    const agent = root.agent!;

    const candidates = byTty.get(tty) ?? [];
    // The highest-priority backend holding a pane on this tty names the session and supplies
    // the fallback cwd. Multiplexers outrank emulators (see `enumerateTerminals`), which is
    // the old tmux-beats-wezterm arm order, now decided by the registries.
    const primary = candidates[0];
    // The agent process's real cwd is authoritative; the pane path is a fallback.
    const realCwd = procCwds.get(root.pid) ?? null;
    const cwd = realCwd ?? primary?.pane.cwd ?? null;
    const syntheticId = `proc:${tty}:${root.pid}:${root.startMs}`;
    const missionLaunched = hasMissionLaunchAncestor(root.pid, byPid, markers);
    // Admission precedes every per-session read below and in `discover`: a session that is
    // not shown costs no `gitInfo`, no pane capture, and no rollout `lsof`.
    if (admit && !admit({ syntheticId, agent, cwd, missionLaunched })) continue;
    const fallbackName = `${agent} ${root.pid}`;
    // The cwd basename is a backend's fallback, not the absence of one: a pane that offers
    // no name (an untitled tab) is still what named this session, so `nameSource` stays that
    // backend. With no pane at all there is nothing to have named it, and the session falls
    // straight to `<agent> <pid>` rather than borrowing a directory name it was not told.
    const name = primary ? primary.name || basename(cwd) || fallbackName : fallbackName;
    const nameSource: NameSource = primary?.backend ?? "process";

    // A session may hold one handle per AXIS, and both at once - a multiplexer pane lives
    // inside an emulator pane, which is why the two interfaces exist. Taking the first of
    // each IS the composition rule; it replaces a "keep the wezterm handle too" fixup that
    // ran after the naming branch and had to restate what that branch had just decided.
    const terminals = [
      candidates.find((c) => c.kind === "multiplexer"),
      candidates.find((c) => c.kind === "emulator"),
    ]
      .filter((c) => c !== undefined)
      .map(handleOf);

    const launch = missionLaunched ? missionLaunchAncestor(root.pid, byPid, markers) : null;
    const git = readGit(cwd);
    sessions.push({
      syntheticId,
      agent,
      name,
      nameSource,
      cwd,
      gitBranch: git.branch,
      gitRoot: git.root,
      repoRoot: git.repoRoot,
      pid: root.pid,
      tty,
      terminals,
      startedAt: root.startMs,
      missionLaunched,
      missionLaunchHome: launch?.home ?? null,
      ...(launch && {missionLaunchOwner:{pid:launch.pid,startMs:launch.startMs}}),
    });
  }

  sessions.sort((a, b) => a.name.localeCompare(b.name) || a.pid - b.pid);
  return sessions;
}

/** The OS reads `discover` composes, injectable so a test can drive a sweep without a machine. */
export interface DiscoverDeps {
  gather: () => Promise<DiscoveryInput>;
  readCwds: (pids: number[]) => Promise<Map<number, string>>;
  annotateRollouts: (sessions: DiscoveredSession[]) => Promise<void>;
  annotatePanes: (sessions: DiscoveredSession[]) => Promise<void>;
  markers: () => MissionLaunchMarkers;
  gitInfo: (cwd: string | null) => GitInfo;
}

export const defaultDiscoverDeps: DiscoverDeps = {
  gather: gatherDiscoveryInput,
  readCwds: readProcCwds,
  annotateRollouts: annotateCodexRollouts,
  annotatePanes: annotatePaneState,
  markers: missionLaunchMarkers,
  gitInfo,
};

/**
 * Convenience: gather + correlate in one call and add passive session annotations.
 *
 * `admit` is applied inside `correlate`, so the annotations only ever see admitted sessions.
 * The batched cwd read still covers every representative agent, because admission needs the
 * cwd to recognize a pipeline worker.
 */
export async function discover(
  admit?: DiscoveryAdmit,
  deps: DiscoverDeps = defaultDiscoverDeps,
): Promise<{
  sessions: DiscoveredSession[];
  terminals: TerminalEnumeration[];
}> {
  const input = await deps.gather();
  const procCwds = await deps.readCwds(representativeAgentPids(input.procs));
  const sessions = correlate(input, procCwds, admit, deps.markers(), deps.gitInfo);
  await Promise.all([
    deps.annotateRollouts(sessions),
    deps.annotatePanes(sessions),
  ]);
  return { sessions, terminals: input.terminals };
}
