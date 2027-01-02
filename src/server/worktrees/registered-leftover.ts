import { lstat, opendir, readlink, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { LeftoverCheckoutView, WorktreeLeftoversView } from "@shared/worktrees.ts";
import { worktreeReturnBlocker } from "../git/worktree-return-safety.ts";
import { LEFTOVER_SETTLE_MS } from "./leftovers.ts";
import { pathContains, type WorktreeOccupancy } from "./occupancy.ts";
import type { AutomaticLeftoverOutcome } from "./operations.ts";
import { reserveWorktreeCleanup } from "./use-reservation.ts";

/**
 * A checkout Git still registers that nothing references: a finished check's worktree whose
 * lease was returned or never written, or a task checkout whose task row is gone. Leftover
 * checkouts lists it and never removes it, because removing it needs Git. Automatic worktree
 * cleanup does, and only when every proof below passes, by moving it into the holding area with
 * `git worktree move` - so it stays a working, restorable worktree until its hold ends.
 *
 * Proofs, on the cleanup queue, with the path reserved for cleanup throughout so a dispatch,
 * launch or resume that would claim it is refused until the move is done:
 *  - it is listed as an ownerless registered leftover (no task, check lease, slot or managed
 *    session names it), read before the proofs and again right before the move;
 *  - it has not changed in the last ten minutes (a checkout being created looks the same);
 *  - no process is in it, occupancy is known, read before the proofs and again before the move;
 *  - its repository registers it, and the registration is not locked;
 *  - task worktree retention's own return proof: against freshly fetched `origin`, every commit
 *    is published (pushed, or merged), the tree has no tracked changes or untracked files, the
 *    index hides nothing, and no Git operation is unfinished (ignored files move with it);
 *  - nothing in it is a link that resolves outside it.
 *
 * The proofs take time, and so does the holding area's own preparation (waiting its turn,
 * measuring, writing the manifest). A process can arrive, write and leave meanwhile. So the last
 * proofs run inside the holding area, after all of that and immediately before the move: the
 * owners are read again, the occupancy is scanned again, and then the tree is proved again
 * locally - HEAD is the commit the first proof saw, the return proof passes against the origin
 * refs the first proof just refreshed (clean, nothing hidden, every commit published), and no
 * link escapes. Anything that changed refuses the move, and the checkout stays where it is.
 */

export type LeftoverGit = (cwd: string, args: readonly string[]) => Promise<{ ok: boolean; stdout: string; detail: string }>;

export interface RegisteredLeftoverDeps {
  git: LeftoverGit;
  occupancy: (paths: readonly string[]) => Promise<Map<string, WorktreeOccupancy>>;
  now: () => number;
  /**
   * Retention's return proof; `fetch` refreshes `origin` first. A seam so a test can stand in
   * for the network fetch, or change the tree while a proof runs.
   */
  returnBlocker?: (path: string, options: { fetch: boolean }) => Promise<string | null>;
}

export type RegisteredLeftoverProof =
  | { ok: true; repoRoot: string; head: string }
  /** `inconclusive`: a read the proof needed could not complete, so it proves nothing either way. */
  | { ok: false; reason: string; needsOperator: boolean; inconclusive?: boolean };

/** How many entries the link walk visits before it refuses to vouch for a checkout. */
export const LINK_WALK_LIMIT = 500_000;

/**
 * Where a link really leads, as the kernel resolves it: hop by hop, with `..` applied after each
 * link is followed, never before. A link that resolves is answered by `realpath`. A dangling one
 * is answered from its deepest existing ancestor, unless its target walks back with `..`, which
 * cannot be vouched for without the missing hops. Null when it cannot be told (a loop, an
 * unreadable hop, or a dangling `..`).
 */
async function physicalDestination(link: string): Promise<string | null> {
  try {
    return await realpath(link);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return null;
  }
  const target = await readlink(link).catch(() => null);
  if (target === null || target.split("/").includes("..")) return null;
  let probe = resolve(await realpath(dirname(link)).catch(() => dirname(link)), target);
  const rest: string[] = [];
  for (let depth = 0; depth < 4096; depth += 1) {
    try {
      return join(await realpath(probe), ...rest.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    }
    const parent = dirname(probe);
    if (parent === probe) return null;
    rest.push(basename(probe));
    probe = parent;
  }
  return null;
}

/**
 * The first link under `root` that resolves outside it, as a path relative to `root`, or a
 * reason the walk could not finish. Null when every link stays inside. Each link is checked
 * twice: its target as written, against the folder it sits in, and where the kernel really takes
 * it (`physicalDestination`), so a link that escapes through another link, such as
 * `x -> sub/up/../outside` beside `sub/up -> ..`, is caught. The walk never descends a link.
 */
export async function linkEscaping(root: string, limit = LINK_WALK_LIMIT): Promise<string | null> {
  const realRoot = await realpath(root).catch(() => null);
  if (realRoot === null) return ". could not be read";
  const pending = [root];
  let seen = 0;
  while (pending.length > 0) {
    const dir = pending.pop()!;
    // Listed as a folder, but opened later by name: one replaced by a link meanwhile would be
    // followed by `opendir`, out of the checkout. Confirm it is still a real folder first.
    const now = await lstat(dir).catch(() => null);
    if (!now || now.isSymbolicLink() || !now.isDirectory()) return `${relative(root, dir) || "."} changed while it was being checked`;
    let handle;
    try {
      handle = await opendir(dir);
    } catch {
      return `${relative(root, dir) || "."} could not be read`;
    }
    for await (const entry of handle) {
      if (++seen > limit) return "it holds too many files to check every link";
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await readlink(path).catch(() => null);
        if (target === null || !pathContains(root, resolve(dirname(path), target))) {
          return `a link escapes it: ${relative(root, path)}`;
        }
        const destination = await physicalDestination(path);
        if (destination === null) return `a link could not be resolved: ${relative(root, path)}`;
        if (!pathContains(realRoot, destination)) return `a link escapes it: ${relative(root, path)}`;
      } else if (entry.isDirectory()) {
        pending.push(path);
      }
    }
  }
  return null;
}

const OCCUPANCY_UNVERIFIED = "its process occupancy could not be verified";

async function occupied(path: string, deps: RegisteredLeftoverDeps): Promise<string | null> {
  const seen = (await deps.occupancy([path]).catch(() => null))?.get(path);
  if (!seen || seen.status !== "known") return OCCUPANCY_UNVERIFIED;
  return seen.occupants.length > 0 ? "a process is still in it" : null;
}

/** Prove one registered leftover may be held. Read-only, apart from refreshing `origin`. */
export async function proveRegisteredLeftover(path: string, deps: RegisteredLeftoverDeps): Promise<RegisteredLeftoverProof> {
  const refuse = (reason: string, needsOperator = false): RegisteredLeftoverProof => ({ ok: false, reason, needsOperator });
  const info = await lstat(path).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return refuse("it is no longer a plain folder");
  if (deps.now() - Number(info.mtimeMs) < LEFTOVER_SETTLE_MS) {
    return refuse("Changed in the last ten minutes, so it may still be being created. Check again later.");
  }
  const busy = await occupied(path, deps);
  if (busy === OCCUPANCY_UNVERIFIED) return { ok: false, reason: busy, needsOperator: false, inconclusive: true };
  if (busy) return refuse(busy);

  const listed = await deps.git(path, ["worktree", "list", "--porcelain"]);
  if (!listed.ok) return refuse("its Git registration could not be read");
  const blocks = listed.stdout.split("\n\n").map((block) => block.split("\n").filter(Boolean));
  const main = blocks[0]?.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
  const own = blocks.find((block) => block.some((line) => line.startsWith("worktree ") &&
    resolve(line.slice("worktree ".length)) === resolve(path)));
  if (!main || !own) return refuse("its repository no longer registers it");
  if (own.some((line) => line === "locked" || line.startsWith("locked "))) return refuse("its Git registration is locked", true);
  const head = own.find((line) => line.startsWith("HEAD "))?.slice("HEAD ".length);
  if (!head) return refuse("its HEAD could not be read");

  // Retention's return proof, unchanged: pushed or merged against a refreshed origin, clean,
  // nothing hidden in the index, no unfinished operation. Ignored files are allowed because
  // the whole folder moves into the holding area with them.
  const blocker = await returnProof(path, deps, true);
  if (blocker) return refuse(blocker, blocker !== "origin could not be refreshed");

  const escaping = await linkEscaping(path);
  if (escaping) return refuse(escaping, true);
  return { ok: true, repoRoot: main, head };
}

function returnProof(path: string, deps: RegisteredLeftoverDeps, fetch: boolean): Promise<string | null> {
  return deps.returnBlocker
    ? deps.returnBlocker(path, { fetch })
    : worktreeReturnBlocker(path, { fetch, strictIndex: true, ignoredFiles: "allow" });
}

/**
 * The proof again, at the move: local only, so it is quick and leaves the least time for a
 * change. Null when the tree is still exactly what was proved, or why it is not.
 */
export async function reproveAtMove(
  path: string, proof: { head: string }, deps: RegisteredLeftoverDeps,
  /** Run between the slow link walk and the quick Git reads: the occupancy scan. */
  between: () => Promise<string | null> = async () => null,
): Promise<{ reason: string; changed: boolean } | null> {
  // Slowest first, so the reads the move relies on most are the newest: the link walk, then the
  // occupancy scan, then the Git reads, with nothing awaited after them but the move.
  const escaping = await linkEscaping(path);
  if (escaping) return { reason: `it changed while it was being checked: ${escaping}`, changed: true };
  const busy = await between();
  if (busy) return { reason: busy, changed: false };
  const head = await deps.git(path, ["rev-parse", "HEAD"]);
  if (!head.ok) return { reason: "its HEAD could not be read again", changed: true };
  if (head.stdout.trim() !== proof.head) return { reason: "it changed while it was being checked: its HEAD moved", changed: true };
  const blocker = await returnProof(path, deps, false);
  if (blocker) return { reason: `it changed while it was being checked: ${blocker}`, changed: true };
  return null;
}

/**
 * One automatic removal of a registered leftover: confirm it is still one, reserve it, prove it,
 * confirm it again, then hold it - or, without `hold`, report what would happen (Dry run). Run
 * it on the cleanup queue.
 */
export async function automaticRegisteredLeftover(input: {
  entry: Pick<LeftoverCheckoutView, "id" | "path">;
  inventory: () => Promise<WorktreeLeftoversView | null>;
  deps: RegisteredLeftoverDeps;
  /** Hold it, running `beforeMove` immediately before the move; a reason it returns refuses the move. */
  hold: ((path: string, repoRoot: string, beforeMove: () => Promise<string | null>) => Promise<void>) | null;
}): Promise<AutomaticLeftoverOutcome> {
  const { entry } = input;
  /** Why this is no longer the registered leftover the sweep listed, or null while it is. */
  const changed = async (): Promise<AutomaticLeftoverOutcome | null> => {
    const current = (await input.inventory())?.entries.find((candidate) => candidate.id === entry.id);
    if (current?.kind === "registered" && current.path === entry.path) return null;
    // Still listed, as something else: a Delete that failed part way takes the registration and
    // leaves the folder. This pass proved nothing about it, so an earlier record of it stands.
    return { kind: "skipped", reasons: [`${entry.id} is no longer an ownerless registered leftover`], targets: [],
      ...(current && { inconclusive: true }) };
  };
  const stale = await changed();
  if (stale) return stale;
  // Held from the first proof to the move: a dispatch or launch naming this path is refused
  // meanwhile, and one already reserved refuses this cleanup.
  using reservation = reserveWorktreeCleanup([entry.path]);
  if (!reservation) return { kind: "skipped", reasons: ["a launch, resume or dispatch has reserved it"], targets: [] };
  const proof = await proveRegisteredLeftover(entry.path, input.deps);
  if (!proof.ok) {
    return { kind: "skipped", reasons: [proof.reason], targets: [], needsOperator: proof.needsOperator,
      ...(proof.inconclusive ? { inconclusive: true } : {}) };
  }
  if (!input.hold) return { kind: "would-act", targets: [{ id: entry.id, path: entry.path }] };
  // The proofs and the holding area's preparation take time. Owners and processes are read once
  // more, then the tree itself is proved again, last, inside the holding area at the move.
  let refusal: AutomaticLeftoverOutcome | null = null;
  let checkedAtMove = false;
  const beforeMove = async (): Promise<string | null> => {
    checkedAtMove = true;
    refusal = await changed();
    const failed = refusal ? null : await reproveAtMove(entry.path, proof, input.deps, () => occupied(entry.path, input.deps));
    if (failed) refusal = { kind: "skipped", reasons: [failed.reason], targets: [], needsOperator: failed.changed };
    return refusal?.kind === "skipped" ? refusal.reasons[0] ?? "it no longer passes its proofs" : null;
  };
  try {
    await input.hold(entry.path, proof.repoRoot, beforeMove);
  } catch (error) {
    return refusal ?? { kind: "skipped", reasons: [error instanceof Error ? error.message : String(error)], targets: [] };
  }
  // A hold that moved without asking skipped the last proofs: never report that as clean work.
  if (!checkedAtMove) throw new Error("the holding area moved a registered leftover without its final proofs");
  return { kind: "acted", targets: [{ id: entry.id, path: entry.path }] };
}
