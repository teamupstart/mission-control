import { createHmac, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { locateExecutable } from "../executables/locator.ts";
import { claudeAuthStatusProblem, isClaudeAuthFailureText } from "../harness/claude/auth-diagnosis.ts";
import { run } from "../util/exec.ts";
import { parseReplyObject } from "./structured.ts";
import { claudeProviderFailure, ProviderFailure, isUsageExhaustion } from "./provider-failure.ts";

type Subscription = "claude" | "codex";
const generationKey = randomBytes(32);

export function opaqueCredentialGeneration(value: string): string {
  return createHmac("sha256", generationKey).update(value).digest("hex");
}

const BASE_ENV = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "SystemRoot", "APPDATA", "LOCALAPPDATA", "USERPROFILE"];

/** An allowlist prevents another provider, connector, hook or daemon credential being inherited. */
function formSubscriptionEnv(provider: Subscription): Record<string, string> {
  const names = [...BASE_ENV, provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"];
  return Object.fromEntries(names.flatMap(name => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value]];
  }));
}

function fileGeneration(path: string): string {
  try {
    const stat = statSync(path);
    return JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
  } catch {
    return "";
  }
}

export const PRIVATE_CLAUDE_SETTINGS = JSON.stringify({
  disableClaudeAiConnectors: true, disableAllHooks: true, permissions: { deny: ["mcp__*"] },
});

function privateClaudeEnv(env: Record<string, string>): Record<string, string> {
  return {
    ...env,
    MISSION_HEADLESS: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    ENABLE_TOOL_SEARCH: "false",
  };
}

export async function probeFormSubscription(provider: Subscription, signal: AbortSignal) {
  const binary = await locateExecutable(provider, signal);
  if (!binary) return null;
  const allowed = formSubscriptionEnv(provider);
  const env = provider === "claude" ? privateClaudeEnv(allowed) : allowed;
  const home = env.HOME || homedir();
  const auth = await run(binary.path, provider === "claude" ? ["auth", "status", "--json"] : ["login", "status"], {
    env, cwd: tmpdir(), signal, timeoutMs: 2_000, maxBuffer: 16_384, input: "",
  });
  signal.throwIfAborted();
  if (auth.outcomeUnknown || auth.overflowed) return null;
  let account: unknown;
  let generation: string[];
  if (provider === "claude") {
    const status = parseReplyObject(auth.stdout);
    if (status?.loggedIn === false || claudeAuthStatusProblem(auth.stdout)) return "signed-out";
    if (auth.code !== 0 || status?.loggedIn !== true || status.authMethod !== "claude.ai" || status.apiProvider !== "firstParty") return null;
    const config = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    account = [status.email, status.orgId, status.loginExpiresAt];
    generation = [fileGeneration(join(config, ".credentials.json"))];
  } else {
    const status = (auth.stdout + "\n" + auth.stderr).split(/\r?\n/).map(line => line.trim());
    if (status.some(line => /^not logged in$/i.test(line))) return "signed-out";
    if (auth.code !== 0 || !status.includes("Logged in using ChatGPT")) return null;
    const config = env.CODEX_HOME || join(home, ".codex");
    generation = [fileGeneration(join(config, "auth.json"))];
  }
  return { executable: binary.path, env, credential: opaqueCredentialGeneration(JSON.stringify([home, account, env.CLAUDE_CONFIG_DIR, env.CODEX_HOME, generation])) };
}

export type FormSubscriptionAccount = Exclude<Awaited<ReturnType<typeof probeFormSubscription>>, null | "signed-out">;
export const FORM_RUN_REPLY_LIMIT = 256 * 1024;

/** Reduce vendor output to health metadata before it leaves the private transport boundary. */
export function privateFormFailure(message: string, failure?: ProviderFailure | null, status?: unknown, resetAt?: unknown): Error {
  const kind = failure?.kind ?? new ProviderFailure(message).kind;
  if (kind === "authentication" || status === 401 || status === 403 || isClaudeAuthFailureText(message) ||
      /\b(?:not signed in|(?:sign|log) in again|refresh token (?:has already been used|revoked|expired))\b/i.test(message)) {
    return new ProviderFailure("Subscription authentication failed", null, "authentication");
  }
  if (status === 429 || isUsageExhaustion(message) || /\b(?:rate[_ -]limit(?:ed|_exceeded)?|429 Too Many Requests)\b/i.test(message)) {
    return new ProviderFailure("Subscription rate or usage limit", null, "token_exhausted",
      typeof resetAt === "number" && Number.isFinite(resetAt) ? resetAt : undefined);
  }
  return new Error("Form subscription attempt failed");
}

/** Claude SDK subscription limits arrive in a separate event, with Unix seconds. */
export function claudeFormRateLimit(frame: Record<string, unknown>): number | undefined {
  const info = frame.rate_limit_info;
  if (frame.type !== "rate_limit_event" || !info || typeof info !== "object") return undefined;
  const window = info as Record<string, unknown>;
  if (window.status !== "rejected" || typeof window.resetsAt !== "number" || !Number.isFinite(window.resetsAt)) return undefined;
  return window.resetsAt * 1_000;
}

export function privateClaudeFailure(frame: Record<string, unknown>, rateLimitAt?: number): Error {
  const detail = [frame.result, frame.terminal_reason, ...(Array.isArray(frame.errors) ? frame.errors : [])]
    .filter(value => typeof value === "string").join(" ");
  return privateFormFailure(detail, claudeProviderFailure(frame), frame.status, rateLimitAt ?? frame.resetAt);
}
