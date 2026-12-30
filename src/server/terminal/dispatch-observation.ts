import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync,
  readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeSync, type Stats,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { stateDir } from "../../shared/harness-runtime.mjs";
import { type PendingTerminalLaunch, TERMINAL_RECEIPT_NAME } from "@shared/launch-failure.ts";
import { disposableStateRoot, LAUNCH_PID_FILE, legacyDisposableStateRoot, readTerminalWrapperProcess, type LaunchProcess } from "./launch-process.ts";
import { RESUME_START_MS } from "./resume-lease.ts";

const POLL_INTERVAL_MS = 5_000;
// Give a temporarily unavailable process table a minute to recover. The durable receipt
// remains available to restart if this daemon exhausts the consecutive failed probes.
const MAX_UNKNOWN_PROBES = 12;
export const WRAPPER_EXIT_FILE = "terminal-wrapper.exit";

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function privateDirectory(path: string): boolean {
  const info = lstatSync(path);
  return info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0;
}

function receiptDirectory(create = false, root = disposableStateRoot()): string {
  // Only this state store's records belong to it.
  if (!privateDirectory(root)) throw new Error("Unsafe terminal scratch directory");
  const scope = createHash("sha256").update(realpathSync(stateDir())).digest("hex");
  const path = join(root, ".pending-" + scope);
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!privateDirectory(path)) throw new Error("Unsafe terminal receipt directory");
  return path;
}

function receiptRoots(): string[] {
  const current = disposableStateRoot();
  const legacy = legacyDisposableStateRoot();
  return legacy !== current ? [current, legacy] : [current];
}

function receiptName(home: string, file: Stats): string {
  return basename(home) + "." + file.dev + "." + file.ino;
}

function exitMarker(fd: number, file: Stats): string | null {
  const byte = Buffer.alloc(1);
  return file.size === 1 && readSync(fd, byte, 0, 1, 0) === 1 ? byte.toString("latin1") : null;
}

/** The exclusive link is the daemon's claim against the wrapper's exclusive PID creation.
 * Its identity survives a crash between claiming, marking the outcome and removing the home. */
function revokeUnstartedWrapper(home: string, expected: Stats): boolean {
  if (!privateDirectory(home)) return false;
  const exitPath = join(home, WRAPPER_EXIT_FILE);
  const fd = openSync(exitPath, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== process.getuid?.() || !sameFile(file, expected)) return false;
    const claim = join(home, LAUNCH_PID_FILE);
    try { linkSync(exitPath, claim); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!sameFile(file, lstatSync(claim))) return false;
    writeSync(fd, "n", 0);
    rmSync(home, { recursive: true, force: true });
    return true;
  } finally { closeSync(fd); }
}

/** A crash during recursive removal can leave just the receipt and the daemon's marked PID claim. */
function finishInterruptedRevocation(home: string, receiptFd: number): boolean {
  const receipt = fstatSync(receiptFd);
  if (receipt.nlink !== 2 || exitMarker(receiptFd, receipt) !== "n" || !privateDirectory(home)) return false;
  if (lstatSync(join(home, WRAPPER_EXIT_FILE), { throwIfNoEntry: false })) return false;
  const claim = lstatSync(join(home, LAUNCH_PID_FILE), { throwIfNoEntry: false });
  if (!claim || !sameFile(receipt, claim)) return false;
  rmSync(home, { recursive: true, force: true });
  return true;
}

function observe(home: string, fd: number, readOwner: typeof readTerminalWrapperProcess, pinned: boolean) {
  const identity = fstatSync(fd);
  const outcome = () => {
    const file = fstatSync(fd);
    if (file.nlink !== (pinned ? 1 : 0)) return null;
    const marker = exitMarker(fd, file);
    return marker === "x" || marker === "n";
  };
  return {
    confirmed: () => outcome() === true,
    revokeUnstarted: () => revokeUnstartedWrapper(home, identity),
    pinReceipt(): string {
      const root = disposableStateRoot();
      const receipt = receiptName(home, identity);
      const source = join(home, WRAPPER_EXIT_FILE);
      if (!TERMINAL_RECEIPT_NAME.test(receipt) || dirname(home) !== root
        || !privateDirectory(home) || !sameFile(lstatSync(source), identity)) {
        throw new Error("Could not pin the terminal wrapper exit receipt");
      }
      linkSync(source, join(receiptDirectory(true, root), receipt));
      pinned = true;
      return receipt;
    },
    async waitForExit(stillOwned: () => boolean): Promise<boolean> {
      let owner: LaunchProcess | null = null;
      let retriedClaim = false;
      let unknownProbes = 0;
      while (stillOwned()) {
        const exited = outcome();
        if (exited !== null) return exited;
        const current = await readOwner(home, owner?.pid);
        if (current === "unknown") {
          if (++unknownProbes >= MAX_UNKNOWN_PROBES) return outcome() === true;
        } else {
          unknownProbes = 0;
          if (owner && (!current || current.pid !== owner.pid || current.startMs !== owner.startMs)) return outcome() === true;
          if (!current && retriedClaim) return outcome() === true;
          owner = current;
          retriedClaim = true;
        }
        const observed = outcome();
        if (observed !== null) return observed;
        await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS).unref());
      }
      return false;
    },
    close: () => closeSync(fd),
  };
}

export function observeTerminalWrapperExit(home: string, readOwner = readTerminalWrapperProcess) {
  const fd = openSync(join(home, WRAPPER_EXIT_FILE), "wx+", 0o600);
  return observe(home, fd, readOwner, false);
}

/** Restart may retire an unstarted wrapper's scratch directory. Checkout retention is owned by the caller. */
export async function restoredTerminalInactive(pending: PendingTerminalLaunch, stillOwned: () => boolean): Promise<boolean> {
  if (!TERMINAL_RECEIPT_NAME.test(pending.receipt) || !stillOwned()) return false;
  for (const root of receiptRoots()) {
    const home = join(root, pending.receipt.split(".")[0]!);
    let fd: number;
    try {
      const path = join(receiptDirectory(false, root), pending.receipt);
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      continue;
    }
    try {
      const observation = observe(home, fd, readTerminalWrapperProcess, true);
      try {
        const file = fstatSync(fd);
        if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077) !== 0 || receiptName(home, file) !== pending.receipt) return false;
        if (observation.confirmed()) return true;
        const remaining = Math.min(RESUME_START_MS, pending.deadline - Date.now());
        if (remaining > 0) await new Promise<void>((resolve) => setTimeout(resolve, remaining).unref());
        if (!stillOwned()) return false;
        if (observation.confirmed()) return true;
        try {
          if (observation.revokeUnstarted()) return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
          if (finishInterruptedRevocation(home, fd)) return true;
        }
        return await observation.waitForExit(stillOwned);
      } finally { observation.close(); }
    } catch { return false; }
  }
  return false;
}

export function discardTerminalReceipt(receipt: string): void {
  if (!TERMINAL_RECEIPT_NAME.test(receipt)) return;
  for (const root of receiptRoots()) {
    try {
      const dir = receiptDirectory(false, root);
      unlinkSync(join(dir, receipt));
      rmdirSync(dir); // Only the last completed observation can remove the empty directory.
    } catch { /* Another pending launch can still own the directory, or the receipt lives in the other root. */ }
  }
}

export function pruneTerminalReceipts(owned: ReadonlySet<string>): void {
  for (const root of receiptRoots()) {
    try {
      for (const name of readdirSync(receiptDirectory(false, root))) {
        if (!owned.has(name)) discardTerminalReceipt(name);
      }
    } catch { /* No pending records on a fresh install. */ }
  }
}
