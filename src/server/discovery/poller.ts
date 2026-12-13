import { pollIntervalMs } from "../config.ts";
import type { Registry } from "../registry.ts";
import { unref } from "../util/timers.ts";
import { readCheckoutBranch } from "../util/git.ts";
import { configuredTerminalDeps } from "../terminals-config.ts";
import { defaultDiscoverDeps, discover, gatherDiscoveryInput } from "./correlate.ts";

const configuredDiscoverDeps = {
  ...defaultDiscoverDeps,
  gather: () => gatherDiscoveryInput(configuredTerminalDeps.emulators),
};

// A deadline can release the sweep before the OS releases its read. Keep the path
// occupied until that original operation settles, including across later sweeps.
const pendingReads = new Set<string>();
type BranchSnapshot = Awaited<ReturnType<typeof readCheckoutBranch>>;

async function readDriverCheckout(
  cwd: string,
  read: typeof readCheckoutBranch,
  timeoutMs: number,
): Promise<BranchSnapshot | null> {
  if (pendingReads.has(cwd)) return null;
  pendingReads.add(cwd);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const operation = Promise.resolve().then(() => read(cwd)).finally(() => pendingReads.delete(cwd));
    const deadline = new Promise<null>(resolve => {
      timer = setTimeout(() => {
        console.warn(`[poller] Git branch read timed out after ${timeoutMs}ms for ${cwd}`);
        resolve(null);
      }, timeoutMs);
    });
    return await Promise.race([operation, deadline]);
  } catch (error) {
    console.warn(`[poller] Git branch read failed for ${cwd}`, error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Try each distinct checkout once per tick. A missing snapshot preserves its branch. */
export async function refreshDriverGit(
  registry: Registry,
  read = readCheckoutBranch,
  timeoutMs = 10_000,
): Promise<void> {
  const snapshots = new Map<string, { cwd: string; branch: string | null }>();
  const checkouts = new Map<string, BranchSnapshot | null>();
  for (const { id, cwd } of registry.driverGitTargets()) {
    if (!checkouts.has(cwd)) checkouts.set(cwd, await readDriverCheckout(cwd, read, timeoutMs));
    const snapshot = checkouts.get(cwd);
    if (snapshot) snapshots.set(id, { cwd, ...snapshot });
  }
  registry.applyDriverGit(snapshots);
}

export async function pollOnce(
  registry: Registry,
  find: typeof discover = discover,
  refresh: (registry: Registry) => Promise<void> | void = refreshDriverGit,
): Promise<void> {
  try {
    // The admission policy is read once per tick, before the sweep, so every candidate in it
    // is judged against one setting and one view of tasks, invites, and pipeline runs.
    // What it hid travels with the sweep, not through the registry, so only this sweep's
    // `applyDiscovery` can commit it.
    const { admit, hiddenCwds } = registry.discoveryAdmission();
    const { sessions, terminals } = await find(admit);
    registry.applyDiscovery(sessions, terminals, hiddenCwds);
  } catch (err) {
    console.error("[poller] sweep failed:", err);
  }

  // Driver-run sessions are not represented by terminal discovery: any agent subprocesses
  // they own are excluded with the rest of the daemon's subtree. Their filesystem refresh
  // therefore must not depend on terminal discovery succeeding.
  try {
    await refresh(registry);
  } catch (err) {
    console.error("[poller] driver Git refresh failed:", err);
  }
}

/**
 * Drive passive discovery on a fixed interval. Each tick sweeps the OS, then
 * reconciles the registry (which emits SSE events for anything that changed).
 * Ticks never overlap: a slow sweep just delays the next one.
 */
export function startPoller(registry: Registry): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  // `MISSION_POLL_MS=0` switches passive discovery off entirely - not one sweep, none. The
  // first tick fires immediately, so a check that only skipped the RESCHEDULE would still
  // walk every process on the machine once and card whatever it found, which is the whole
  // thing the off switch exists to prevent.
  const interval = pollIntervalMs();
  if (interval === null) {
    // Off is a FINAL answer about terminal sessions, not a pending one, and it has to be
    // reported as such. Everything gated on `sessionsObserved()` - the workflow engine's
    // start, delivery recovery, binding reconciliation - waits for the first completed
    // sweep so it does not act on a session map that is still filling in; with polling
    // disabled that sweep would never come, and a daemon that could capture workflow
    // submissions but never review them is what actually shipped (found by the browser
    // e2e suite, whose daemon runs with discovery off). An empty COMPLETED sweep is the
    // truthful translation: no terminal session will ever be discovered here, and the
    // eviction loop it drives is scoped to `runtime === "terminal"`, so daemon-owned SDK
    // sessions are untouched by construction.
    registry.applyDiscovery([]);
    return () => {};
  }

  const tick = async (): Promise<void> => {
    if (stopped) return;
    // Refresh after the sweep attempt, so a rediscovered pane-backed session and one the
    // daemon runs itself are both current before the PR poller reads either.
    await pollOnce(registry, (admit) => discover(admit, configuredDiscoverDeps));
    if (stopped) return;
    timer = unref(setTimeout(tick, interval));
  };

  void tick();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
