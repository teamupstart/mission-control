import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

/** Observe the Git inventory and file identities across a bounded capture operation. */
export function readCheckoutRevision(checkout: string, retained: readonly { path: string }[], deadline: number,
  gitPath: string, env: NodeJS.ProcessEnv, purpose: "capture" | "publication", expectedHead?: string,
  watch?: (path: string, directory: boolean) => boolean,
  observed?: (head: string | null, inventory: string) => void, failed?: (reason: string) => void): string | null {
  const capture = purpose === "capture";
  const timedOut = () => {
    failed?.("checkout revision deadline exceeded");
    return null;
  };
  try {
    if (performance.now() >= deadline) return timedOut();
    const git = (cwd: string, args: string[]) => {
      const timeout = Math.ceil(deadline - performance.now());
      if (timeout <= 0) throw Object.assign(new Error("Checkout revision timed out"), { code: "ETIMEDOUT" });
      return execFileSync(gitPath, ["-c", "core.untrackedCache=false", "-c", "core.fsmonitor=false", "-C", cwd, ...args], {
        env, stdio: ["ignore", "pipe", "pipe"], timeout, killSignal: "SIGKILL", maxBuffer: (capture ? 64 : 4) * 1024 * 1024,
      });
    };
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const checkoutFacts = () => {
      const args = ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir",
        "--git-common-dir", "--git-path", "index", "--git-path", "shallow"];
      // --revs-only emits an empty result for an unborn HEAD.
      return capture ? Buffer.concat([git(checkout, args), git(checkout, ["rev-parse", "--revs-only", "HEAD"])])
        : git(checkout, [...args, "HEAD"]);
    };
    const facts = checkoutFacts();
    const fields = decoder.decode(facts).trimEnd().split("\n");
    const [root, admin, common, index, shallow, head] = fields;
    if (!root || !admin || !common || !index || !shallow
      || (fields.length !== 6 && !(capture && fields.length === 5))
      || (head && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head))
      || (expectedHead !== undefined && head !== expectedHead)) return null;
    const inventory = git(root, ["ls-files", "-v", "--stage", "--others", "--exclude-standard", "-z"]);
    observed?.(head ?? null, createHash("sha256").update(inventory).digest("hex"));
    const digest = createHash("sha256").update(facts).update(inventory);
    function observePath(file: string, stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })) {
      if (!watch) return;
      if (stat) { watch(file, stat.isDirectory()); return; }
      // A missing leaf has no inode. Watch the nearest existing parent for creation.
      for (let parent = dirname(file);; parent = dirname(parent)) {
        const existing = lstatSync(parent, { throwIfNoEntry: false });
        if (existing) { watch(parent, existing.isDirectory()); return; }
        if (parent === dirname(parent)) throw new Error("Missing checkout root");
      }
    }
    const recordStat = (file: string) => {
      const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (watch) observePath(file, stat);
      digest.update(JSON.stringify([file, stat
        ? (capture && stat.isDirectory() ? [stat.dev, stat.ino, stat.mode]
          : [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs]).map(String)
        : null]));
      return stat;
    };
    const paths = new Set(retained.map(item => item.path));
    const records = decoder.decode(inventory).split("\0");
    for (const record of records) {
      if (!record) continue;
      paths.add(record.startsWith("? ") ? record.slice(2) : record.slice(record.indexOf("\t") + 1));
    }
    const metadata = new Set([root, join(root, ".git"), admin, common, index, shallow,
      join(admin, "HEAD"), join(common, "config"), join(admin, "config.worktree"),
      join(common, "info", "attributes"), join(common, "info", "exclude")]);
    if (watch) {
      // A branch may be loose, packed, or still unborn. Ask Git for its path so
      // linked worktrees keep using their common refs and worktree-specific HEAD.
      const ref = git(root, head ? ["rev-parse", "--symbolic-full-name", "HEAD"] : ["symbolic-ref", "HEAD"]).toString().trimEnd();
      const headInputs = [join(common, "packed-refs"), join(common, "reftable", "tables.list")];
      if (ref.startsWith("refs/")) {
        headInputs.push(git(root, ["rev-parse", "--path-format=absolute", "--git-path", ref]).toString().trimEnd());
      }
      for (const file of headInputs) {
        observePath(file);
        observePath(dirname(file));
      }
    }
    for (const path of paths) {
      if (performance.now() >= deadline) return timedOut();
      const file = join(root, path);
      for (let parent = dirname(file); !metadata.has(parent); parent = dirname(parent)) {
        if (dirname(parent) === parent) return null;
        metadata.add(parent);
      }
      const stat = recordStat(file);
      // Publication reuse requires a clean submodule. Capture can hold a dirty nested
      // checkout fixed by including its own inventory in the revision.
      if (stat?.isDirectory()) {
        if (git(file, ["rev-parse", "--show-prefix"]).toString().trim()) {
          if (capture) continue; // Uninitialized gitlink or a directory replacing a tracked file.
          return null;
        }
        if (capture) {
          const nested = readCheckoutRevision(file, [], deadline, gitPath, env, "capture", undefined, watch, undefined, failed);
          if (!nested) return null;
          digest.update(nested);
        } else {
          if (git(file, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]).length) return null;
          digest.update(git(file, ["rev-parse", "HEAD"]));
        }
      }
    }
    for (const file of metadata) {
      if (performance.now() >= deadline) return timedOut();
      recordStat(file);
    }
    if (watch) {
      // --directory also exposes empty untracked directories and ones containing
      // only ignored files. Git prunes ignored subtrees at each level.
      const dirs = (args: string[]) => decoder.decode(git(root, ["--literal-pathspecs", "ls-files",
        "--others", "--directory", "--exclude-standard", "-z", "--", ...args])).split("\0").filter(p => p.endsWith("/"));
      const pending = dirs([]);
      while (pending.length) {
        const dir = pending.pop()!;
        const path = join(root, dir.slice(0, -1));
        if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return null;
        if (!watch(path, true)) break;
        if (lstatSync(join(path, ".git"), { throwIfNoEntry: false })) continue;
        const children = readdirSync(path, { withFileTypes: true })
          .filter(item => item.isDirectory() && item.name !== ".git").map(item => dir + item.name + "/");
        for (let i = 0; i < children.length; i += 128) pending.push(...dirs(children.slice(i, i + 128)));
      }
    }
    if (!checkoutFacts().equals(facts)) return null;
    return performance.now() < deadline ? digest.digest("hex") : timedOut();
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { status?: number };
    if (failure.code !== "EWATCH") {
      const cause = failure.code ?? (typeof failure.status === "number" ? "Git exit " + failure.status : failure.name);
      failed?.("unverifiable checkout revision (" + cause + ")");
    }
    return null;
  }
}
