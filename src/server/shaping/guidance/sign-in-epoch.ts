import { randomBytes } from "node:crypto";
import { guidanceCacheStore, type GuidanceCacheStore } from "./cache.ts";

/**
 * One random epoch per sign-in connection, part of a signed-in selector's cache partition. A
 * sign-in record carries no account identity Mission Control can read, so the next account to
 * sign in to the same connection is told apart by time instead: every new interactive sign-in
 * rotates the epoch before its token can be used (`ShaperSignInServiceDeps.beforeNewSignIn`), so
 * does every sign-out or ended sign-in (`onSignInEnded`), and a refresh never does. What one
 * account was told is never reused for another.
 *
 * A new sign-in also holds the connection uncached from its rotation until its record is kept
 * (`holdGuidanceSignInEpoch` / `releaseGuidanceSignInEpoch`). The previous account's token stays
 * usable until then, so a launch in that window must not fill the new partition with its answers.
 *
 * Only while the integration is active for the connection: with the preview flag off, or no
 * opted-in selector signing in through it, a sign-in only removes an epoch file that exists, creates
 * nothing and is never refused (`dropGuidanceSignInEpoch`).
 *
 * Every epoch also names the sign-in generation it was written under, a random id the sign-in
 * service replaces on every new interactive sign-in, kept in the daemon's own settings whether or
 * not this feature is in use (`ShapingSignInConfig.generations`). An epoch is trusted only while it
 * names the connection's current generation, so one left behind by an earlier account, even one
 * whose file could not be removed, is never trusted after the next sign-in, across restarts too.
 *
 * Fails closed: an epoch that cannot be kept on disk leaves the connection without one, and a
 * connection without one uses no cache at all until a later write succeeds. A connection that has
 * never had one gets one on first use: no snapshot can predate it, because the cache that would
 * hold one is keyed by it.
 */

/**
 * In memory, by connection. `closed`: a rotation could not be kept, so the epoch on disk, if any,
 * may be the previous account's and is never read again; only a newly written one opens it.
 * `held`: a new sign-in is completing; nothing is cached for the connection until it is released.
 */
interface OpenEpoch { epoch: string; generation: string | null }
const epochs = new Map<string, OpenEpoch | "closed" | "held">();
/** The epoch a held rotation wrote, opened when its sign-in is released. */
const heldEpochs = new Map<string, OpenEpoch | null>();

/**
 * The connection's current sign-in generation: a string, null when it has none (a connection last
 * signed in before generations existed), or undefined when it is not known, which keeps the
 * connection uncached. The daemon reads it from the sign-in service; tests set their own.
 */
let generationOf: (connection: string, options: { mint: boolean }) => string | null | undefined = () => null;
/**
 * `mint`: whether a connection with no generation may be given one now. A read-only reader (a dry
 * run) never may, and treats such a connection as uncached.
 */
export function configureGuidanceSignInGenerations(read: (connection: string, options: { mint: boolean }) => string | null | undefined): void {
  generationOf = read;
}
/**
 * How many times each connection's epoch state has been changed by a rotation, hold, release or
 * drop. A reader that awaited the disk rechecks it afterwards: if anything changed meanwhile it
 * starts over, so it can never open a connection a sign-in has just held or rotated.
 */
const changes = new Map<string, number>();
const changed = (connection: string): void => { changes.set(connection, (changes.get(connection) ?? 0) + 1); };

/**
 * How many times the connection's sign-in state has changed (a hold, rotation, release or drop),
 * read whether or not it has a cache epoch. A launch that sees it move between its call and its
 * delivery has crossed a sign-in change: even an uncached call made while a new sign-in was held
 * may have run under the previous account's token.
 */
export function guidanceSignInChangeCount(connection: string): number {
  return changes.get(connection) ?? 0;
}
/** Rotations still writing, by connection. A reader waits for the last one rather than minting its own. */
const rotating = new Map<string, Promise<void>>();
let defaultStore: GuidanceCacheStore | null = null;
const storeOf = (store?: GuidanceCacheStore): GuidanceCacheStore => store ?? (defaultStore ??= guidanceCacheStore());

const fresh = () => randomBytes(32).toString("hex");

/** A rotation could neither write a new epoch nor remove the old one, so the old one is still on disk. */
export class GuidanceEpochKeptError extends Error {
  constructor() {
    super("The previous sign-in's cache epoch could neither be replaced nor removed.");
    this.name = "GuidanceEpochKeptError";
  }
}

/**
 * Start a new partition for `connection`. The old epoch is closed synchronously, before the first
 * await, so a caller that does not wait still never reads it again. Resolves once the new epoch is
 * on disk, or the connection has none.
 */
export function rotateGuidanceSignInEpoch(connection: string, store?: GuidanceCacheStore, options: { hold?: boolean } = {}): Promise<void> {
  // Closed at once: a launch that reads meanwhile waits for this rotation, never the old epoch.
  changed(connection);
  epochs.set(connection, options.hold ? "held" : "closed");
  if (options.hold) heldEpochs.set(connection, null);
  const previous = rotating.get(connection) ?? Promise.resolve();
  const done = previous.then(async () => {
    const target = storeOf(store);
    const epoch = fresh();
    // Written under the generation of the sign-in it belongs to. One that is not known opens nothing.
    const generation = generationOf(connection, { mint: true });
    if (generation !== undefined && await target.writeEpoch(connection, epoch, generation)) {
      // Only the latest rotation may open the connection: an earlier one finishing later never reopens it.
      if (rotating.get(connection) !== done) return;
      if (options.hold) heldEpochs.set(connection, { epoch, generation });
      else epochs.set(connection, { epoch, generation });
      return;
    }
    // The old epoch must not come back after a restart either. When it cannot be removed, the
    // rotation fails: a new sign-in is then not kept (`beforeNewSignIn`), so no later account can
    // ever be given the old partition, in this run or after a restart.
    if (!(await target.removeEpoch(connection))) {
      // A held sign-in is refused, so it is never released: it ends closed here instead.
      if (options.hold && rotating.get(connection) === done) {
        heldEpochs.delete(connection);
        epochs.set(connection, "closed");
      }
      throw new GuidanceEpochKeptError();
    }
  });
  rotating.set(connection, done);
  void done.finally(() => { if (rotating.get(connection) === done) rotating.delete(connection); }).catch(() => {});
  return done;
}

/**
 * The connection's epoch, or null when none can be kept. `readOnly` (a dry run): an epoch already
 * open or on disk is used, but none is written, the in-memory state is left as it was, and a
 * connection without one is uncached.
 */
export async function guidanceSignInEpoch(connection: string, store?: GuidanceCacheStore, options: { readOnly?: boolean } = {}): Promise<string | null> {
  const readOnly = options.readOnly === true;
  // Bounded: a reader that keeps losing to rotations gives up uncached rather than spinning.
  for (let attempt = 0; attempt < 8; attempt++) {
    const outcome = await readEpochOnce(connection, store, readOnly);
    if (outcome !== "changed") return outcome;
  }
  return null;
}

/** One attempt: the epoch, null, or `changed` when a rotation, hold or drop ran while it awaited the disk. */
async function readEpochOnce(connection: string, store: GuidanceCacheStore | undefined, readOnly: boolean): Promise<string | null | "changed"> {
  // A rotation in flight decides the epoch: wait for it, and for any started meanwhile.
  for (let pending = rotating.get(connection); pending; pending = rotating.get(connection)) {
    await pending.catch(() => {});
    if (rotating.get(connection) === pending) break;
  }
  const seen = changes.get(connection) ?? 0;
  const stale = () => (changes.get(connection) ?? 0) !== seen || rotating.has(connection);
  const known = epochs.get(connection);
  // A sign-in is completing: neither the old account nor the new one may use the cache yet.
  if (known === "held") return null;
  // Not known whose sign-in this is: nothing is cached.
  const generation = generationOf(connection, { mint: !readOnly });
  if (generation === undefined || (readOnly && generation === null)) return null;
  if (known !== undefined && known !== "closed" && known.generation === generation) return known.epoch;
  const target = storeOf(store);
  // An epoch on disk is trusted only when it names the current generation. One from an earlier
  // sign-in, even one that should have been removed, is passed over for a new one.
  if (known === undefined) {
    const kept = await target.readEpoch(connection);
    if (stale()) return "changed";
    if (kept && kept.generation === generation) {
      if (!readOnly) epochs.set(connection, kept);
      return kept.epoch;
    }
  }
  if (readOnly) return null;
  const epoch = fresh();
  const written = await target.writeEpoch(connection, epoch, generation);
  // A sign-in held or rotated the connection while this wrote: its state wins, and this starts over.
  if (stale()) return "changed";
  if (written) {
    epochs.set(connection, { epoch, generation });
    return epoch;
  }
  epochs.set(connection, "closed");
  return null;
}

/** A new sign-in's rotation, holding the connection uncached until `releaseGuidanceSignInEpoch`. */
export function holdGuidanceSignInEpoch(connection: string, store?: GuidanceCacheStore): Promise<void> {
  return rotateGuidanceSignInEpoch(connection, store, { hold: true });
}

/**
 * The new sign-in's attempt ended, kept or not: open the epoch its rotation wrote. Whoever holds the
 * connection's token from now on is the only one that ever used it. Without one, it stays closed.
 */
export function releaseGuidanceSignInEpoch(connection: string): void {
  if (epochs.get(connection) !== "held") return;
  changed(connection);
  const held = heldEpochs.get(connection) ?? null;
  heldEpochs.delete(connection);
  epochs.set(connection, held ?? "closed");
}

/**
 * The integration is not active for the connection: forget its epoch, removing the file when there
 * is one, and create nothing. Never fails: a sign-in is never refused for a feature that is off.
 */
export async function dropGuidanceSignInEpoch(connection: string, store?: GuidanceCacheStore): Promise<boolean> {
  changed(connection);
  epochs.set(connection, "closed");
  heldEpochs.delete(connection);
  try {
    return await storeOf(store).dropEpoch(connection);
  } catch {
    // The in-memory state is already closed for this run; the caller learns the file may remain.
    return false;
  }
}

/** The three sign-in service hooks (`ShaperSignInServiceDeps`) for cached guidance. */
export interface GuidanceSignInHooks {
  /**
   * Resolves `{ keepInMemory: true }` in the one case a new sign-in must not outlive this run: its
   * generation could not be saved (so the settings still name the previous account's) and the
   * previous account's epoch could not be confirmed gone, so after a restart the two could match.
   */
  beforeNewSignIn(connection: string): Promise<void | { keepInMemory: true }>;
  afterNewSignIn(connection: string): void;
  onSignInEnded(connection: string): void;
}

/**
 * The hooks, acting only where `active` says the integration applies to the connection. Where it
 * does not, every hook only drops an existing epoch: it creates no file and never refuses a sign-in.
 */
export function guidanceSignInHooks(active: (connection: string) => Promise<boolean>, store?: GuidanceCacheStore, warn: (message: string) => void = console.warn): GuidanceSignInHooks {
  const isActive = (connection: string) => active(connection).catch(() => false);
  return {
    async beforeNewSignIn(connection) {
      // Active: the hold writes a new epoch or removes the old one, or refuses the sign-in.
      if (await isActive(connection)) {
        await holdGuidanceSignInEpoch(connection, store);
        return;
      }
      // Inactive: a sign-in is never refused. With the old epoch gone, or the generation saved, a
      // stored sign-in can never reach the old partition, so it is kept as it always was.
      const gone = await dropGuidanceSignInEpoch(connection, store);
      if (!gone && generationOf(connection, { mint: false }) === undefined) return { keepInMemory: true };
    },
    afterNewSignIn: (connection) => releaseGuidanceSignInEpoch(connection),
    onSignInEnded(connection) {
      // Closed in memory at once; the new epoch, or the old one's removal, reaches disk in the background.
      changed(connection);
      epochs.set(connection, "closed");
      const seen = changes.get(connection) ?? 0;
      void (async () => {
        const active = await isActive(connection);
        // A newer sign-in held or rotated the connection meanwhile: its rotation replaces the old
        // epoch, and this late one must never close or reopen what that sign-in holds.
        if ((changes.get(connection) ?? 0) !== seen) return;
        if (active) await rotateGuidanceSignInEpoch(connection, store);
        else await dropGuidanceSignInEpoch(connection, store);
      })().catch((error: unknown) => {
        warn(`[guidance-cache] the epoch of an ended sign-in could not be rotated: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
  };
}

/** For tests: forget what is held in memory, as a restart does. */
export function forgetGuidanceSignInEpochs(): void {
  epochs.clear();
  changes.clear();
  heldEpochs.clear();
  rotating.clear();
}
