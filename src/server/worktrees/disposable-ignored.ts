import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { STATE_DIR } from "../config.ts";
import { readFailureClass } from "../git/worktree-activity.ts";

/** Preserve everything Git marked ignored. Disposable worktrees have no next lease to keep warm. */
export async function preserveDisposableIgnored(
  checkout: string, entries: readonly string[], blocker: () => string | null,
): Promise<string | null> {
  try {
    const path = join(await realpath(dirname(checkout)), basename(checkout));
    if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) {
      return "disposable checkout path changed before ignored files could be preserved";
    }
    const state = await realpath(STATE_DIR);
    const evidence = join(state, "worktree-ignored-evidence");
    const slot = join(evidence, basename(path));
    for (const dir of [evidence, slot]) {
      await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      if (await realpath(dir) !== dir || !(await lstat(dir)).isDirectory()) throw new Error("Indirect evidence directory");
    }
    const batch = join(slot, `${Date.now()}-${randomUUID()}`);
    await mkdir(batch, { mode: 0o700 });
    for (const entry of entries) {
      if (entry.includes("\uFFFD") || entry.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
        return "ignored checkout paths could not be verified";
      }
      const source = join(path, entry);
      const dest = join(batch, entry);
      await mkdir(dirname(dest), { recursive: true });
      if (await realpath(dirname(source)) !== dirname(source) || await realpath(dirname(dest)) !== dirname(dest)) {
        return "an ignored checkout path changed before it could be preserved";
      }
      const held = blocker();
      if (held) return held;
      await rename(source, dest);
    }
    return null;
  } catch (error) {
    // A partial preservation leaves the moved entries in evidence and everything else in the checkout.
    const reason = readFailureClass(error);
    return reason === "unknown" ? "ignored checkout files could not be preserved"
      : `ignored checkout files could not be preserved (${reason})`;
  }
}
