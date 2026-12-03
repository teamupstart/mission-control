import { spawn } from "node:child_process";
import { locateExecutable } from "../executables/locator.ts";

interface PatchPrefix {
  prefix: Buffer;
  truncated: boolean;
  code: number | null;
}

const failed: PatchPrefix = { prefix: Buffer.alloc(0), truncated: false, code: null };

/** Drain the whole pipe so a Git failure after the retained prefix still reaches the caller. */
export async function readPatchPrefix(
  cwd: string, args: string[], limit: number, onChunk?: (chunk: Buffer) => void,
): Promise<PatchPrefix> {
  const executable = await locateExecutable("git");
  if (!executable) return failed;
  return new Promise<PatchPrefix>((resolve) => {
    const child = spawn(executable.path, ["-C", cwd, "diff", ...args], {
      env: executable.env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
      detached: process.platform !== "win32",
    });
    const chunks: Buffer[] = [];
    let retained = 0;
    let truncated = false;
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
      resolve(failed);
    };
    // Also close our pipe on timeout: a Git helper can inherit stdout and outlive Git.
    const timer = setTimeout(fail, 15_000);
    child.stdout.on("data", (chunk: Buffer) => {
      onChunk?.(chunk);
      const take = Math.min(chunk.length, limit - retained);
      if (take > 0) chunks.push(chunk.subarray(0, take));
      retained += take;
      if (take < chunk.length) truncated = true;
    });
    child.once("error", fail);
    child.stdout.once("error", fail);
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, prefix: Buffer.concat(chunks, retained), truncated });
    });
  }).catch(() => failed);
}
