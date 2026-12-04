import { spawn } from "node:child_process";
import { locateExecutable } from "../executables/locator.ts";

interface PatchPrefix {
  prefix: Buffer;
  truncated: boolean;
  code: number | null;
}

const failed: PatchPrefix = { prefix: Buffer.alloc(0), truncated: false, code: null };

/** Drain stdout through pipe closure. A parser returning false rejects the stream and stops Git. */
export async function streamGit(
  cwd: string, args: string[], onChunk: (chunk: Buffer) => false | void,
): Promise<number | null> {
  const executable = await locateExecutable("git");
  if (!executable) return null;
  return new Promise<number | null>((resolve) => {
    const child = spawn(executable.path, ["-C", cwd, ...args], {
      env: executable.env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
      detached: process.platform !== "win32",
    });
    const fail = (): void => {
      clearTimeout(timer);
      // Git and its textconv or diff helpers share this dedicated POSIX group.
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      child.stdout.destroy();
      resolve(null);
    };
    // Also close our pipe on timeout: a Git helper can inherit stdout and outlive Git.
    const timer = setTimeout(fail, 15_000);
    child.stdout.on("data", (chunk: Buffer) => {
      if (onChunk(chunk) === false) fail();
    });
    child.once("error", fail);
    child.stdout.once("error", fail);
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  }).catch(() => null);
}

export async function readPatchPrefix(
  cwd: string, args: string[], limit: number, onChunk?: (chunk: Buffer) => void,
): Promise<PatchPrefix> {
  const chunks: Buffer[] = [];
  let retained = 0;
  let truncated = false;
  const code = await streamGit(cwd, ["diff", ...args], (chunk) => {
    onChunk?.(chunk);
    const take = Math.min(chunk.length, limit - retained);
    if (take > 0) chunks.push(chunk.subarray(0, take));
    retained += take;
    if (take < chunk.length) truncated = true;
  });
  return code === null ? failed : { code, prefix: Buffer.concat(chunks, retained), truncated };
}
