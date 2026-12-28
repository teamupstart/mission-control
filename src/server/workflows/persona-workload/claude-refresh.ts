import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { homedir, userInfo } from "node:os";
import { promisify } from "node:util";
import { executableChildEnv, locateExecutable } from "../../executables/locator.ts";
import { isSupportedProviderBuild } from "./provider-build.ts";

// Status lets Claude Code perform its ordinary renewal without starting a session.
// Its output (including account details) and exit code are never proof of renewal.
export async function refreshClaudeLogin(signal: AbortSignal): Promise<void> {
  const executable = await locateExecutable("claude", signal);
  if (!executable) return;
  const env = executableChildEnv({ HOME: homedir(), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
  const options = { cwd: "/", env, signal, killSignal: "SIGKILL" as const };
  // Older versions could exit mid-rotation. Use the review provider's verified floor.
  const { stdout } = await promisify(execFile)(executable.path, ["--version"], { ...options, maxBuffer: 4096 });
  if (!isSupportedProviderBuild("claude", stdout) || signal.aborted) return;
  await new Promise<void>(resolve => {
    const child = spawn(executable.path, ["auth", "status", "--json"], { ...options, stdio: "ignore" });
    child.once("error", () => resolve());
    child.once("close", () => resolve());
  });
}

export function standardClaudeHome() {
  if (process.platform !== "darwin") return false;
  const account = userInfo();
  return homedir() === account.homedir &&
      (!process.env.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR === join(account.homedir, ".claude"));
}

export async function readClaudeLogin() {
  if (!standardClaudeHome()) return null;
  const { stdout } = await promisify(execFile)("/usr/bin/security",
    ["find-generic-password", "-s", "Claude Code-credentials", "-a", userInfo().username, "-w"],
    { timeout: 5000, maxBuffer: 256 * 1024 });
  return stdout;
}
