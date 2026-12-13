import { spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { locateExecutable } from "../executables/locator.ts";
import { scrubSecrets } from "../util/scrub-secrets.ts";
import { clipUtf8Bytes } from "../util/utf8.ts";
import { processLifetime } from "../platform/process-lifetime.ts";

interface PatchPrefix {
  prefix: Buffer;
  truncated: boolean;
  code: number | null;
}

const failed: PatchPrefix = { prefix: Buffer.alloc(0), truncated: false, code: null };
const STDERR_LIMIT = 4096;
const TIMEOUT_MS = 15_000;

/** Drain stdout through pipe closure. A parser returning false rejects the stream and stops Git. */
export async function streamGit(
  cwd: string, args: string[], onChunk: (chunk: Buffer) => false | void,
  acceptsExit: (code: number) => boolean = code => code === 0,
): Promise<number | null> {
  const stderr = Buffer.allocUnsafe(STDERR_LIMIT);
  let used = 0;
  try {
    const executable = await locateExecutable("git");
    if (!executable) throw new Error("could not locate executable");
    return await new Promise<number>((resolve, reject) => {
      const child = spawn(executable.path, ["-C", cwd, ...args], {
        env: executable.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
        ...(process.platform !== "win32" ? processLifetime.treeRootOptions : {}),
      });
      let stopped = false;
      const fail = (reason: string): void => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        // Git and its textconv or diff helpers share this dedicated POSIX group.
        try {
          if (child.pid && process.platform !== "win32") processLifetime.signalTree(child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
        child.stdout.destroy();
        child.stderr.destroy();
        reject(new Error(reason));
      };
      // A helper can inherit either pipe and outlive Git.
      const timer = setTimeout(() => fail(`timed out after ${TIMEOUT_MS / 1000} s`), TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer) => {
        if (onChunk(chunk) === false) fail("invalid output");
      });
      child.stderr.on("data", (chunk: Buffer) => { used += chunk.copy(stderr, used); });
      child.once("error", error => fail(`could not run Git: ${error.message}`));
      child.stdout.once("error", error => fail(`stdout read failed: ${error.message}`));
      child.stderr.once("error", error => fail(`stderr read failed: ${error.message}`));
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (code === null) reject(new Error(`terminated by ${signal ?? "unknown signal"}`));
        else if (!acceptsExit(code)) reject(new Error(`exited with code ${code}`));
        else resolve(code);
      });
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const detail = stderr.toString("utf8", 0, used).trim();
    const diagnostic = stripVTControlCharacters(detail ? `${reason}: ${detail}` : reason).replace(/\s+/g, " ");
    console.warn(`[checkout diff] git ${args[0]} ${clipUtf8Bytes(scrubSecrets(diagnostic), STDERR_LIMIT)}`);
    return null;
  }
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
  }, code => code === 0 || (code === 1 && args[0] === "--no-index" && (retained > 0 || truncated)));
  return code === null ? failed : { code, prefix: Buffer.concat(chunks, retained), truncated };
}
