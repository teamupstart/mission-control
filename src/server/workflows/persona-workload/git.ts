import { execFile, spawn } from "node:child_process";
import {
  realpath,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
} from "node:fs/promises";
import { REPOSITORY_MAX_BLOB_BYTES } from "@shared/repository-access.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyBackgroundQos } from "../../platform/background-qos.ts";

interface IsolatedOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  windowsHide: boolean;
}

/** Only closed reader commands reach Git. Never load the artifact's Git configuration. */
async function withRepositoryGit<T>(
  directory: string,
  args: string[],
  signal: AbortSignal,
  run: (argv: string[], options: IsolatedOptions) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const root = await realpath(directory);
  for (const path of [
    "objects/info/alternates",
    "objects/info/http-alternates",
    "commondir",
    "info/grafts",
  ]) {
    try {
      await lstat(join(root, path));
      throw new Error("Unsafe object view");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  // A private bare wrapper prevents local includes, worktree paths, mailmaps, hooks,
  // promisor remotes and user diff/filter configuration from becoming ambient authority.
  const wrapper = await mkdtemp(join(tmpdir(), "repository-git-"));
  try {
    await Promise.all([
      mkdir(join(wrapper, "objects")),
      mkdir(join(wrapper, "refs")),
      writeFile(join(wrapper, "HEAD"), "ref: refs/heads/unborn\n"),
    ]);
    try {
      const shallow = await readFile(join(root, "shallow"), "utf8");
      if (!/^(?:[a-f0-9]{40}(?:[a-f0-9]{24})?\n)+$/.test(shallow))
        throw Error("Invalid shallow view");
      await writeFile(join(wrapper, "shallow"), shallow);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // SHA-256 views require an explicit format; infer it from the trusted view's object ids.
    if (
      args.find((arg) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(arg))
        ?.length === 64
    )
      await writeFile(
        join(wrapper, "config"),
        "[core]\nrepositoryformatversion = 1\nbare = true\n[extensions]\nobjectformat = sha256\n",
      );
    const argv = [
      "--no-optional-locks",
      "--literal-pathspecs",
      "--no-replace-objects",
      "-c",
      "core.bare=true",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.attributesFile=/dev/null",
      "-c",
      "diff.external=",
      "-c",
      "core.pager=cat",
      "-c",
      "credential.helper=",
      "-c",
      "protocol.allow=never",
      "-c",
      "core.quotePath=false",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "mailmap.file=/dev/null",
      "-c",
      "mailmap.blob=",
      "--git-dir",
      wrapper,
      ...args,
    ];
    const options = {
      cwd: wrapper,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: wrapper,
        GIT_OBJECT_DIRECTORY: join(root, "objects"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_CONFIG_COUNT: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_OPTIONAL_LOCKS: "0",
        LC_ALL: "C",
      },
      windowsHide: true,
    };
    signal.throwIfAborted();
    return await run(argv, options);
  } finally {
    await rm(wrapper, { recursive: true, force: true });
  }
}

export class RepositoryGitOutputLimit extends RangeError {}

/** Stream bounded inventory output. Any stderr, failed exit or expired deadline invalidates all chunks. */
export function streamRepositoryGit(
  executable: string,
  directory: string,
  args: string[],
  signal: AbortSignal,
  timeout: number,
  maxBytes: number,
  consume: (chunk: Buffer) => void,
): Promise<void> {
  return withRepositoryGit(directory, args, signal, async (argv, options) => {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    const launch = applyBackgroundQos(executable, argv, { searchPath: options.env.PATH });
    const child = spawn(launch.command, launch.args, {
      ...options,
      env: { ...options.env, GIT_ALLOC_LIMIT: String(REPOSITORY_MAX_BLOB_BYTES + 1) },
    });
    let closed = false, sawStderr = false;
    let failure: Error | undefined;
    let escalation: NodeJS.Timeout | undefined;
    const terminate = () => {
      if (closed || escalation) return;
      child.kill("SIGTERM");
      escalation = setTimeout(() => child.kill("SIGKILL"), 500);
    };
    const done = new Promise<number | null>(resolve => child.once("close", code => {
      closed = true;
      clearTimeout(escalation);
      resolve(code);
    }));
    child.on("error", error => { failure ??= error; });
    stop.addEventListener("abort", terminate, { once: true });
    try {
      // A failed spawn can report its error asynchronously without creating pipes.
      if (!child.stdin || !child.stdout || !child.stderr) {
        await done;
        throw failure ?? new Error("Inventory Git pipes unavailable");
      }
      child.stderr.on("data", () => { sawStderr = true; terminate(); });
      child.stdin.end();
      for await (const chunk of child.stdout) {
        stop.throwIfAborted();
        maxBytes -= chunk.length;
        if (maxBytes < 0) throw new RepositoryGitOutputLimit("Inventory output limit");
        consume(chunk);
      }
      const code = await done;
      // A child may handle SIGTERM and exit successfully after the deadline.
      stop.throwIfAborted();
      if (failure) throw failure;
      if (code !== 0 || sawStderr) throw new Error("Inventory Git command failed");
    } finally {
      stop.removeEventListener("abort", terminate);
      terminate();
      // Even a failing consumer must leave the wrapper intact until the child closes.
      await done;
    }
  });
}

/** Buffered repository reader. Preserve execFile's output and error contract. */
export function repositoryGit(
  executable: string,
  directory: string,
  args: string[],
  signal: AbortSignal,
  timeout: number,
  maxBuffer: number,
): Promise<Buffer> {
  return withRepositoryGit(directory, args, signal, (argv, options) =>
    new Promise<Buffer>((resolve, reject) => {
      const launch = applyBackgroundQos(executable, argv, { searchPath: options.env.PATH });
      execFile(
        launch.command, launch.args, { ...options, signal, timeout, encoding: "buffer", maxBuffer },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
    }));
}
