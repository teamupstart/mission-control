import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { HELD_KINDS, SWEEP_CLASSES, type HeldCheckoutView, type HeldKind, type SweepClass, type SweepTally } from "@shared/worktree-automatic-cleanup.ts";

/**
 * Automatic worktree cleanup's reversible stage.
 *
 * Whatever the sweep removes is not deleted. A finished task's disposable Git checkout that task
 * worktree retention returns, an ownerless folder, an orphaned checkout, and a dead Git
 * registration's administrative folder are each moved into one entry of this directory, beside a
 * manifest naming where it came from, and purged only after the configured hold. Until then
 * Restore moves it back.
 *
 * A checkout moves with `git worktree move`, so its registration, branch and index follow it and
 * Restore is the same move back. Everything else is a plain rename. Either way it is a rename on
 * one volume: atomic, and costing no disk on the volume most likely to be full. Anything on
 * another volume is refused, never copied.
 *
 * Crash safety. The manifest is written (atomically, by a rename of its own) BEFORE anything
 * moves, in state `moving`, naming the source. On reconcile a `moving` entry whose content
 * arrived becomes `held`; one whose content did not is put back where it was taken from and the
 * entry dropped. A `restoring` entry - written before Restore moves anything - is resolved on
 * whichever side its content is: still here, it is held again; at its original path, its Git
 * links are repaired and the entry dropped. A `purging` entry is purged again, but only when the
 * caller allows purging (the sweep is On). A folder Leftover checkouts set aside under a private
 * name before the manifest existed is renamed back to its own name. No state leaves a folder
 * nowhere, and none deletes what Git still registers.
 *
 * What is not held: a pool slot returned to its pool. The slot is not removed, it is reset in
 * place after proofs that every commit is published and nothing local is left but ignored files,
 * which are preserved to evidence.
 */

const MANIFEST = "manifest.json";
const CONTENT = "content";
/** Valid holding-area entry identifier: `<epochMs>-<8 hex chars>`. */
const HOLDING_ENTRY_ID = /^[0-9]+-[0-9a-f]{8}$/;
/** The private name Leftover checkouts sets a folder aside under before it is removed. */
const SET_ASIDE = /^\.(.+)\.leftover-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const ManifestSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  kind: z.enum(HELD_KINDS),
  class: z.enum(SWEEP_CLASSES),
  /** Where Restore puts it back. */
  originalPath: z.string(),
  /** Where it was moved from: the checkout itself, or a leftover's private set-aside name. */
  source: z.string(),
  /** A held checkout's repository, whose `git worktree` commands move and remove it. */
  repoRoot: z.string().nullable().default(null),
  heldAt: z.number().int(),
  purgeAt: z.number().int(),
  bytes: z.number().int().min(0).nullable(),
  state: z.enum(["moving", "held", "restoring", "purging"]),
}).strict();
type Manifest = z.infer<typeof ManifestSchema>;

export type HoldingRefusalCode = "not-found" | "not-stuck" | "occupied" | "fs-error";

export class HoldingRefusal extends Error {
  /** True when the item already left the holding area (a restore Git did not finish), so it is no longer held. */
  constructor(message: string, readonly moved = false, readonly code: HoldingRefusalCode = "fs-error") {
    super(message);
  }
}

/** What one reconcile finished, undid, purged, renamed back, or could not yet repair. */
export interface ReconcileResult {
  restored: number;
  completed: number;
  purged: number;
  unhidden: number;
  /** Checkouts whose Git links could not be repaired, held or restored: kept as they are, and retried. */
  unrepaired: number;
  /** Interrupted restores finished: the item is back where it came from. */
  finishedRestores: number;
  /** Interrupted purges left for later: Off or Dry run, or Git could not remove the registration. */
  unpurged: number;
}

/** One holding-area entry that is not plainly held: stuck mid-move, mid-restore or mid-purge. */
export interface StuckHoldingEntry {
  id: string;
  kind: HeldKind;
  class: SweepClass;
  /** Where it was taken from, and where Restore would put it. */
  originalPath: string;
  /** Where its files are while they are in the holding area. */
  contentPath: string;
  repoRoot: string | null;
  bytes: number | null;
  state: "moving" | "restoring" | "purging";
}

/** What one purge removed, and how many due entries it had to keep because Git refused. */
export interface PurgeResult {
  count: number;
  bytes: number;
  failed: number;
}

/** One `git -C <repoRoot> <args>` run. Resolves whether Git positively succeeded. */
export type HoldingGit = (repoRoot: string, args: readonly string[]) => Promise<{ ok: boolean; detail: string }>;

export interface WorktreeHoldingDeps {
  root: string;
  now: () => number;
  /** The recursive delete used at purge. `removeTree` in the daemon; it never follows a link. */
  remove: (path: string) => Promise<void>;
  /** Size of a folder before it is held. Null when it could not be measured. */
  measure: (path: string) => Promise<number | null>;
  /** Git, for held checkouts. Absent means a checkout cannot be held. */
  git?: HoldingGit;
}

export interface HoldInput {
  /** The folder to move. */
  source: string;
  /** Where Restore returns it. */
  originalPath: string;
  kind: HeldKind;
  class: SweepClass;
  holdMs: number;
  /** Required for `kind: "checkout"`: the repository the checkout is a worktree of. */
  repoRoot?: string;
  /**
   * The caller's last proofs, run after every preparation (the wait for the holding area's turn,
   * the size measurement, the entry and its manifest) and immediately before the move itself.
   * A reason refuses the move: the entry is dropped and nothing moves.
   */
  beforeMove?: () => Promise<string | null>;
}

/** What a purge or recovery asks before each destructive step: false stops it there. */
export type PurgeAllowed = () => boolean;

export class WorktreeHolding {
  /**
   * Every move into, out of and purge from the holding area runs after the one before it. A
   * Restore that races a purge of the same due entry therefore finds it either still held, and
   * takes it back, or already gone, and refuses. It is never restored and purged both.
   */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: WorktreeHoldingDeps) {}

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = this.chain.then(work);
    this.chain = result.catch(() => {});
    return result;
  }

  get root(): string {
    return this.deps.root;
  }

  hold(input: HoldInput): Promise<HeldCheckoutView> {
    return this.serialized(() => this.holdNow(input));
  }

  private async holdNow(input: HoldInput): Promise<HeldCheckoutView> {
    const checkout = input.kind === "checkout";
    if (checkout && (!input.repoRoot || !this.deps.git)) throw new HoldingRefusal("a checkout needs its repository to be held");
    await mkdir(this.deps.root, { recursive: true, mode: 0o700 });
    const [from, into] = await Promise.all([lstat(input.source), stat(this.deps.root)]);
    if (from.isSymbolicLink() || !from.isDirectory()) throw new HoldingRefusal("it is not a plain folder");
    // Never a copy: anything on another volume stays where it is.
    if (Number(from.dev) !== Number(into.dev)) {
      throw new HoldingRefusal("it is on a different volume than the holding area, and it is never copied");
    }
    const bytes = await this.deps.measure(input.source).catch(() => null);
    const id = `${this.deps.now()}-${randomUUID().slice(0, 8)}`;
    const entry = join(this.deps.root, id);
    const now = this.deps.now();
    const manifest: Manifest = {
      version: 1, id, kind: input.kind, class: input.class, originalPath: input.originalPath,
      source: input.source, repoRoot: input.repoRoot ?? null, heldAt: now, purgeAt: now + input.holdMs, bytes, state: "moving",
    };
    await mkdir(entry, { mode: 0o700 });
    await this.writeManifest(entry, manifest);
    const refused = input.beforeMove ? await input.beforeMove().catch((error: unknown) => String(error)) : null;
    if (refused) {
      await this.drop(entry);
      throw new HoldingRefusal(refused);
    }
    if (checkout) {
      const moved = await this.deps.git!(input.repoRoot!, ["worktree", "move", input.source, join(entry, CONTENT)]);
      if (!moved.ok || !(await present(join(entry, CONTENT))) || await present(input.source)) {
        // `git worktree move` is a rename plus two link rewrites. One that did not finish is
        // left for reconcile to resolve, never guessed at here.
        if (!(await present(join(entry, CONTENT)))) await this.drop(entry);
        throw new HoldingRefusal(`the checkout could not be moved to the holding area (${moved.detail.slice(0, 120)})`);
      }
    } else {
      try {
        await rename(input.source, join(entry, CONTENT));
      } catch (error) {
        await this.drop(entry);
        throw new HoldingRefusal(`it could not be moved to the holding area (${(error as NodeJS.ErrnoException).code ?? "error"})`);
      }
    }
    await this.writeManifest(entry, { ...manifest, state: "held" });
    return view({ ...manifest, state: "held" });
  }

  async list(): Promise<HeldCheckoutView[]> {
    return (await this.manifests()).filter((m) => m.state === "held").map(view).sort((a, b) => b.heldAt - a.heldAt);
  }

  /**
   * Entries reconcile or a purge could not finish: a move or restore whose Git links could not
   * be repaired, or a purge Git refused. Each is one record the operator can act on, rather
   * than the counts `reconcile` and `purgeDue` return. Read on the holding area's own chain, so
   * a hold, restore or purge in flight is never mistaken for a stuck one.
   *
   * Rejects when the holding area or an entry's manifest could not be read: an incomplete read
   * proves nothing resolved, so a caller keeps what it already knew. A missing area is empty.
   */
  listStuck(): Promise<StuckHoldingEntry[]> {
    return this.serialized(async () => (await this.manifests(true, "read"))
      .filter((manifest): manifest is Manifest & { state: StuckHoldingEntry["state"] } => manifest.state !== "held")
      .map((manifest) => ({
        id: manifest.id, kind: manifest.kind, class: manifest.class, originalPath: manifest.originalPath,
        contentPath: join(this.deps.root, manifest.id, CONTENT), repoRoot: manifest.repoRoot, bytes: manifest.bytes,
        state: manifest.state,
      })));
  }

  /**
   * Where every entry came from, whatever its state: held, or part-way through a move, a restore
   * or a purge. One pass, so an entry that changes state meanwhile is never missed, and unqueued,
   * so a long purge does not hold it up. Rejects when the area or a manifest could not be read, or
   * a manifest does not parse: what that entry protects is unknown.
   */
  async origins(): Promise<string[]> {
    return (await this.manifests(true, "parsed")).map((manifest) => manifest.originalPath);
  }

  async total(): Promise<SweepTally> {
    const held = await this.list();
    return { count: held.length, bytes: held.reduce((sum, item) => sum + (item.bytes ?? 0), 0) };
  }

  /**
   * Finish what a daemon that stopped part-way left: a `moving` entry becomes `held` if its
   * content arrived and is put back if it did not; a `purging` entry is purged again; and a
   * folder set aside under a private name in one of `setAsideRoots`, with no manifest, gets its
   * own name back. Run on the cleanup queue, so no removal is in flight while it does.
   */
  /**
   * `purge` allows finishing an interrupted purge, the one destructive step recovery can take.
   * The sweep allows it only in On; otherwise the entry stays `purging`, untouched, for later.
   */
  reconcile(setAsideRoots: readonly string[] = [], options: { purge?: PurgeAllowed } = {}): Promise<ReconcileResult> {
    return this.serialized(() => this.reconcileNow(setAsideRoots, options.purge ?? (() => false)));
  }

  private async reconcileNow(setAsideRoots: readonly string[], purge: PurgeAllowed): Promise<ReconcileResult> {
    const result: ReconcileResult = { restored: 0, completed: 0, purged: 0, unhidden: 0, unrepaired: 0, finishedRestores: 0, unpurged: 0 };
    const manifests = await this.manifests(true);
    for (const manifest of manifests) {
      const entry = join(this.deps.root, manifest.id);
      if (manifest.state === "purging") {
        if (purge() && await this.purgeEntry(entry, manifest)) result.purged += 1;
        else result.unpurged += 1;
      } else if (manifest.state === "restoring") {
        const hereSeen = await seen(join(entry, CONTENT));
        const backSeen = await seen(manifest.originalPath);
        const here = hereSeen === "present";
        const back = backSeen === "present";
        if (!here && !back && (hereSeen === "unknown" || backSeen === "unknown")) {
          // A side that cannot be read is not a side that is empty: the manifest is the only
          // record that can finish this, so it stays until both sides answer.
          result.unrepaired += 1;
          continue;
        }
        if (here) {
          // The move back never happened (it is one rename): still held.
          await this.writeManifest(entry, { ...manifest, state: "held" });
        } else if (back) {
          // It moved back. A checkout also needs its links pointed at where it is now.
          if (manifest.kind === "checkout") {
            const repaired = manifest.repoRoot && this.deps.git
              ? await this.deps.git(manifest.repoRoot, ["worktree", "repair", manifest.originalPath]).catch(() => null)
              : null;
            if (!repaired?.ok) {
              result.unrepaired += 1;
              continue;
            }
          }
          await this.drop(entry);
          result.finishedRestores += 1;
        } else {
          // Neither side holds it: nothing is left to restore or to keep.
          await this.drop(entry);
        }
      } else if (manifest.state === "moving") {
        const contentSeen = await seen(join(entry, CONTENT));
        if (contentSeen === "unknown") {
          // Unreadable is not absent: the content may well be here. Keep the entry and retry.
          result.unrepaired += 1;
          continue;
        }
        if (contentSeen === "present") {
          // `git worktree move` renames the folder and then rewrites the two links between it and
          // its repository. Stopped in between, the files are here and Git still names the old
          // path; `git worktree repair` points both links at where the files are now.
          if (manifest.kind === "checkout") {
            // A checkout is only restorable through Git. Until its links are repaired it stays
            // `moving`: never listed, never offered for Restore, never purged, and retried by the
            // next reconcile. Its files stay exactly where they are.
            const repaired = manifest.repoRoot && this.deps.git
              ? await this.deps.git(manifest.repoRoot, ["worktree", "repair", join(entry, CONTENT)]).catch(() => null)
              : null;
            if (!repaired?.ok) {
              result.unrepaired += 1;
              continue;
            }
          }
          await this.writeManifest(entry, { ...manifest, state: "held" });
          result.completed += 1;
        } else {
          if (manifest.kind !== "checkout" && await present(manifest.source) && !(await present(manifest.originalPath))) {
            await rename(manifest.source, manifest.originalPath).catch(() => {});
          }
          await this.drop(entry);
          result.restored += 1;
        }
      }
    }
    const sources = new Set(manifests.map((manifest) => manifest.source));
    for (const root of setAsideRoots) {
      for (const name of await readdir(root).catch(() => [] as string[])) {
        const match = SET_ASIDE.exec(name);
        const aside = join(root, name);
        if (!match || sources.has(aside)) continue;
        const original = join(root, match[1]!);
        if (await present(original)) continue;
        try {
          await rename(aside, original);
          result.unhidden += 1;
        } catch {
          // Left as it is; the next reconcile tries again.
        }
      }
    }
    return result;
  }

  /** Purge every held entry whose hold has passed. */
  /** Purge what is due. `allowed` is asked before each entry, so a purge stops where it is told to. */
  purgeDue(allowed: PurgeAllowed = () => true): Promise<PurgeResult> {
    return this.serialized(() => this.purgeDueNow(allowed));
  }

  private async purgeDueNow(allowed: PurgeAllowed): Promise<PurgeResult> {
    const now = this.deps.now();
    const result = { count: 0, bytes: 0, failed: 0 };
    for (const listed of await this.manifests()) {
      if (!allowed()) break;
      const entry = join(this.deps.root, listed.id);
      // Read again right before the purge: only an entry still held, and still due, goes.
      const manifest = await this.readManifest(entry);
      if (!manifest || manifest.state !== "held" || manifest.purgeAt > now) continue;
      await this.writeManifest(entry, { ...manifest, state: "purging" });
      // Asked again after the intent is journaled: a switch to Dry run or Off during those
      // awaits puts the entry back as held, untouched.
      if (!allowed()) {
        await this.writeManifest(entry, { ...manifest, state: "held" });
        break;
      }
      if (await this.purgeEntry(entry, manifest)) {
        result.count += 1;
        result.bytes += manifest.bytes ?? 0;
      } else {
        result.failed += 1;
      }
    }
    return result;
  }

  /** Held entries a purge would remove now. Dry run reports them without purging. */
  async due(): Promise<SweepTally> {
    const now = this.deps.now();
    const due = (await this.list()).filter((item) => item.purgeAt <= now);
    return { count: due.length, bytes: due.reduce((sum, item) => sum + (item.bytes ?? 0), 0) };
  }

  /** Put one held entry back where it was. Refuses when something already stands there. */
  restore(id: string): Promise<HeldCheckoutView> {
    return this.serialized(() => this.restoreNow(id));
  }

  /**
   * Operator force-purge for one stuck entry (`moving`, `restoring`, or `purging`).
   * Refuses missing entries and plain `held` entries (those go through Restore or normal expiry).
   * Persists `state: "purging"` before any destructive step so a partial failure can never be
   * reclassified as `held`, runs best-effort Git unlock/remove, unconditionally removes
   * `<entry>/content` via the symlink-safe remover, prunes Git only after content is confirmed
   * gone, and drops the manifest once content is absent.
   *
   * Optional `withContentGuard` wraps the destructive steps whenever `<entry>/content` exists so
   * callers can hold a cleanup reservation and verify zero occupancy without hard-coding the
   * holding area's on-disk layout.
   */
  forcePurge(
    id: string,
    withContentGuard?: (contentPath: string, proceed: () => Promise<void>) => Promise<void>,
  ): Promise<StuckHoldingEntry> {
    return this.serialized(() => this.forcePurgeNow(id, withContentGuard));
  }

  private async forcePurgeNow(
    id: string,
    withContentGuard?: (contentPath: string, proceed: () => Promise<void>) => Promise<void>,
  ): Promise<StuckHoldingEntry> {
    if (!HOLDING_ENTRY_ID.test(id)) throw new HoldingRefusal("no stuck holding entry has that id", false, "not-found");
    const entry = join(this.deps.root, id);
    const manifest = await this.readManifest(entry);
    if (!manifest) throw new HoldingRefusal("no stuck holding entry has that id", false, "not-found");
    if (manifest.state === "held") throw new HoldingRefusal("holding entry is held, not stuck", false, "not-stuck");
    const content = join(entry, CONTENT);
    const executePurge = async (): Promise<void> => {
      // Journal `purging` before any destructive step so a partial removal failure on a `moving`
      // or `restoring` entry is retried as a purge rather than turned back into `held`.
      if (manifest.state !== "purging") {
        await this.writeManifest(entry, { ...manifest, state: "purging" });
      }
      if (manifest.kind === "checkout" && manifest.repoRoot && this.deps.git && await present(content)) {
        await this.deps.git(manifest.repoRoot, ["worktree", "unlock", content]).catch(() => null);
        await this.deps.git(manifest.repoRoot, ["worktree", "remove", "--force", content]).catch(() => null);
      }
      if (await present(content)) {
        await this.deps.remove(content);
      }
      if (await present(content)) {
        throw new HoldingRefusal("the stuck holding entry's files could not be removed");
      }
      // Prune only after content is positively gone so Git drops stale admin metadata.
      if (manifest.kind === "checkout" && manifest.repoRoot && this.deps.git) {
        await this.deps.git(manifest.repoRoot, ["worktree", "prune"]).catch(() => null);
      }
      await this.drop(entry);
    };
    if (withContentGuard && await present(content)) {
      await withContentGuard(content, executePurge);
    } else {
      await executePurge();
    }
    return {
      id: manifest.id,
      kind: manifest.kind,
      class: manifest.class,
      originalPath: manifest.originalPath,
      contentPath: content,
      repoRoot: manifest.repoRoot,
      bytes: manifest.bytes,
      state: manifest.state,
    };
  }

  private async restoreNow(id: string): Promise<HeldCheckoutView> {
    if (!HOLDING_ENTRY_ID.test(id)) throw new HoldingRefusal("no held checkout has that id", false, "not-found");
    const entry = join(this.deps.root, id);
    const manifest = await this.readManifest(entry);
    if (!manifest || manifest.state !== "held") throw new HoldingRefusal("no held checkout has that id");
    if (await present(manifest.originalPath)) throw new HoldingRefusal("something already exists where it came from");
    if (!(await present(dirname(manifest.originalPath)))) throw new HoldingRefusal("the folder it came from no longer exists");
    if (manifest.kind === "checkout" && (!manifest.repoRoot || !this.deps.git)) {
      throw new HoldingRefusal("the checkout's repository is not known");
    }
    // Recorded before anything moves, so a stop part-way is finished by reconcile on either side.
    await this.writeManifest(entry, { ...manifest, state: "restoring" });
    if (manifest.kind === "checkout") {
      const moved = await this.deps.git!(manifest.repoRoot!, ["worktree", "move", join(entry, CONTENT), manifest.originalPath]);
      if (!moved.ok) {
        if (await present(join(entry, CONTENT))) {
          await this.writeManifest(entry, { ...manifest, state: "held" });
          throw new HoldingRefusal(`Git could not move the checkout back (${moved.detail.slice(0, 120)})`);
        }
        // The files moved and Git did not finish: reconcile repairs its links at the next sweep.
        throw new HoldingRefusal("the checkout moved back but Git did not finish; the next sweep repairs it", true);
      }
    } else {
      try {
        await rename(join(entry, CONTENT), manifest.originalPath);
      } catch (error) {
        await this.writeManifest(entry, { ...manifest, state: "held" });
        throw new HoldingRefusal(`it could not be moved back (${(error as NodeJS.ErrnoException).code ?? "error"})`);
      }
    }
    await this.drop(entry);
    return view(manifest);
  }

  /**
   * Purge one entry. True when it is gone. A held checkout goes through Git, so its registration
   * goes with its files; when Git refuses while the repository still stands, nothing is deleted,
   * the entry stays `purging`, and the next purge tries again. Only a repository that is provably
   * gone - its registration went with it - lets the files be deleted without Git.
   */
  private async purgeEntry(entry: string, manifest: Manifest): Promise<boolean> {
    const content = join(entry, CONTENT);
    if (manifest.kind === "checkout" && await present(content)) {
      const removed = manifest.repoRoot && this.deps.git
        ? await this.deps.git(manifest.repoRoot, ["worktree", "remove", "--force", content]).catch(() => null)
        : null;
      // Without Git's removal, only a repository positively shown to be gone (not found, not
      // merely unreadable) lets its files go: its registration went with it.
      if (!removed?.ok && !(manifest.repoRoot && await provablyAbsent(manifest.repoRoot))) return false;
    }
    if (await present(content)) await this.deps.remove(content);
    await this.drop(entry);
    return true;
  }

  /** Drop an entry whose content is gone: its manifest, any half-written one, then the folder. */
  private async drop(entry: string): Promise<void> {
    const names = await readdir(entry).catch(() => [] as string[]);
    for (const name of names) {
      if (name === MANIFEST || name.startsWith(`.${MANIFEST}.`)) await unlink(join(entry, name)).catch(() => {});
    }
    await rmdir(entry).catch(() => {});
  }

  /**
   * `strict` rethrows a read that failed for any reason but absence, rather than reading it as
   * no entry. With "read", a manifest that was read but does not parse is still skipped; with
   * "parsed" it throws too.
   */
  private async manifests(includeAll = false, strict: false | "read" | "parsed" = false): Promise<Manifest[]> {
    let names: string[];
    try {
      names = await readdir(this.deps.root);
    } catch (error) {
      if (strict && !isAbsence(error)) throw error;
      return [];
    }
    const found: Manifest[] = [];
    for (const name of names.sort()) {
      const manifest = await this.readManifest(join(this.deps.root, name), strict);
      if (manifest && (includeAll || manifest.state !== "moving")) found.push(manifest);
    }
    return found;
  }

  private async readManifest(entry: string, strict: false | "read" | "parsed" = false): Promise<Manifest | null> {
    let text: string;
    try {
      text = await readFile(join(entry, MANIFEST), "utf8");
    } catch (error) {
      if (strict && !isAbsence(error)) throw error;
      return null;
    }
    try {
      return ManifestSchema.parse(JSON.parse(text));
    } catch (error) {
      if (strict === "parsed") throw new Error(`the manifest of holding entry ${basename(entry)} does not parse`, { cause: error });
      return null;
    }
  }

  /** Written beside, then renamed over, so a crash never leaves half a manifest. */
  private async writeManifest(entry: string, manifest: Manifest): Promise<void> {
    const temporary = join(entry, `.${MANIFEST}.${randomUUID().slice(0, 8)}`);
    await writeFile(temporary, JSON.stringify(manifest), { mode: 0o600 });
    await rename(temporary, join(entry, MANIFEST));
  }
}

function view(manifest: Manifest): HeldCheckoutView {
  return {
    id: manifest.id, kind: manifest.kind, class: manifest.class, originalPath: manifest.originalPath,
    heldAt: manifest.heldAt, purgeAt: manifest.purgeAt, bytes: manifest.bytes,
  };
}

/** An error that says the path is positively not there, rather than that it could not be read. */
function isAbsence(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** True only when `path` is positively not there. Unreadable, denied or unknown is not absence. */
async function provablyAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    return isAbsence(error);
  }
}

/** Whether a path is there, provably not there, or cannot be told (an error other than not-found). */
async function seen(path: string): Promise<"present" | "absent" | "unknown"> {
  try {
    await lstat(path);
    return "present";
  } catch (error) {
    return isAbsence(error) ? "absent" : "unknown";
  }
}

async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}
