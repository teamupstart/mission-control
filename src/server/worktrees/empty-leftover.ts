import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, statfsSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { nativePlanFiles } from "../plans/native.ts";

function hold(stack: DisposableStack, fd: number) {
  stack.defer(() => closeSync(fd));
  return fd;
}

function identity(fd: number) {
  const stat = fstatSync(fd, { bigint: true });
  return createHash("sha256").update(JSON.stringify([String(stat.dev), String(stat.ino)])).digest("hex");
}

// Walk from the filesystem root without following even an intermediate symlink.
function openChain(path: string) {
  const io = nativePlanFiles();
  let fd = openSync("/", constants.O_RDONLY | constants.O_DIRECTORY);
  for (const part of path.split("/").filter(Boolean)) {
    const parent = fd;
    try { fd = io.openPlanDirectory(parent, Buffer.from(part)); }
    finally { closeSync(parent); }
  }
  return fd;
}

/** Hold the inspected directory through occupancy checks. Even a matching
 * pin cannot authorize a name-based move or removal on shared storage. */
export function pinEmptyLeftover(root: string, name: string, physical: string, settledBefore: number) {
  if (process.platform !== "darwin" || !isAbsolute(root)) return null;
  using stack = new DisposableStack();
  try {
    const io = nativePlanFiles();
    const open = (parent: number, entry: string) => io.openPlanDirectory(parent, Buffer.from(entry));
    const home = hold(stack, openChain(dirname(root)));
    const parent = hold(stack, open(home, basename(root)));
    const child = hold(stack, open(parent, name));
    const path = join(root, name);
    const stat = fstatSync(child);
    if (statfsSync(path).type !== 26 || identity(child) !== physical || stat.mtimeMs > settledBefore ||
        [home, parent, child].some(fd => {
          const s = fstatSync(fd);
          return s.uid !== process.geteuid!() || s.dev !== stat.dev || (s.mode & 0o022) !== 0;
        })) return null;

    function matches(fd: number, entry: string, expected: number) {
      using check = new DisposableStack();
      return identity(hold(check, open(fd, entry))) === identity(expected);
    }
    function sameRoot() {
      using check = new DisposableStack();
      return identity(hold(check, openChain(dirname(root)))) === identity(home) && matches(home, basename(root), parent);
    }
    const empty = () => io.readPlanDirectoryEntriesStrict(child, 1, 500).length === 0;
    const current = () => sameRoot() && matches(parent, name, child) &&
      fstatSync(child).mtimeMs === stat.mtimeMs && empty();
    if (!current()) return null;

    const handles = stack.move();
    return { current, [Symbol.dispose]: () => handles.dispose() };
  } catch {
    return null;
  }
}
