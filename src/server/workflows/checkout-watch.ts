import { createRequire } from "node:module";
import { nativeStateLockAddonPath } from "../state-ownership-native.ts";

interface CheckoutWatchOwner { id: bigint }
interface NativeCheckoutWatch {
  openCheckoutWatch(): CheckoutWatchOwner;
  watchCheckoutPath(id: bigint, path: string, directory: boolean): void;
  checkoutWatchRevision(id: bigint): number;
  closeCheckoutWatch(owner: CheckoutWatchOwner): void;
}

function binding(): NativeCheckoutWatch {
  return createRequire(nativeStateLockAddonPath())(nativeStateLockAddonPath());
}

/** Owned by the caller consuming the receipt. The kernel retains changes even
 * after the scanning worker exits, until the daemon closes this particular watch. */
export function openCheckoutWatch() {
  const native = binding();
  let owner: CheckoutWatchOwner;
  try { owner = native.openCheckoutWatch(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EWATCH") return undefined;
    throw error;
  }
  let compared = 0;
  const revision = () => native.checkoutWatchRevision(owner.id);
  return {
    id: owner.id,
    changed: () => revision() < 0,
    needsComparison: () => revision() !== compared,
    beginComparison: () => { compared = revision(); },
    close: () => native.closeCheckoutWatch(owner),
  };
}

/** Share the watch across nested checkouts and repeated scans of this candidate. */
export function checkoutPathObserver(id: bigint) {
  const native = binding();
  const paths = new Set<string>();
  let incomplete = false;
  return {
    get incomplete() { return incomplete; },
    arm(path: string, directory: boolean) {
      if (paths.has(path)) return true;
      if (!incomplete && paths.size < 128) {
        try {
          native.watchCheckoutPath(id, path, directory);
          paths.add(path);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EWATCH") throw error;
          // Return to the owner before the scan spawns Git again. At a host
          // limit the already-open descriptors may be the ones Git needs.
          incomplete = true;
          throw error;
        }
      }
      // Preserve watches already armed. The caller compares the entire checkout
      // again at handoff for inputs outside this bounded kernel queue.
      incomplete = true;
      return false;
    },
  };
}
