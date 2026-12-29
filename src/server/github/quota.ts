import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { classifyGitHubSsoRefusal } from "@shared/github-sso.mjs";
import { run, type RunResult } from "../util/exec.ts";

type Component = "capture" | "inspector" | "stacking" | "cost" | "task-sources" | "pr-poll" | "workflows"
  | "repo-clone" | "repo-setup" | "product-issues" | "branch-update" | "setup" | "updater";
type Resource = "graphql" | "core" | "search";
export type GitHubTransient = { kind: "network" } | {
  kind: "primary" | "secondary";
  retryAt: number;
  skipped: boolean;
};
export type GitHubRun = RunResult & { transient?: GitHubTransient };

// The same refs query serves capture, the stacking watcher and Inspector. Keep attribution
// with the caller even when another sweep starts while the first query is in flight.
const caller = new AsyncLocalStorage<Component>();
export function asGitHubComponent<T>(component: Component, work: () => T): T {
  return caller.run(component, work);
}

const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);
let config: { path: string; mtime: number; users: Map<string, string> } | undefined;

// Read only the active login from gh's local configuration. No extra API call, keychain
// request or token in a log. A switch of the active account invalidates the cached name.
function configuredLogin(dir: string, host: string): string | undefined {
  const path = join(dir, "hosts.yml");
  const mtime = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  if (mtime === undefined) return;
  if (config?.path !== path || config.mtime !== mtime) {
    const users = new Map<string, string>();
    const hosts = parse(readFileSync(path, "utf8")) as Record<string, { user?: unknown }>;
    for (const [key, value] of Object.entries(hosts)) {
      if (typeof value?.user === "string" && /^[a-z\d][a-z\d_-]{0,99}$/i.test(value.user)) users.set(key, value.user);
    }
    config = { path, mtime, users };
  }
  return config.users.get(host);
}

function credential(args: string[], env: NodeJS.ProcessEnv) {
  const flag = (name: string) => args[args.indexOf(name) + 1];
  const repo = args.includes("--repo") ? flag("--repo") : undefined;
  const url = args[0] !== "api" && args[2]?.match(/^https:\/\/([^/]+)\//i);
  const host = ((args.includes("--hostname") && flag("--hostname")) || (url && url[1])
    || (repo?.split("/").length === 3 && repo.split("/")[0]) || env.GH_HOST || "github.com").toLowerCase();
  const names = host === "github.com" || host.endsWith(".ghe.com")
    ? ["GH_TOKEN", "GITHUB_TOKEN"] : ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
  const source = names.find(name => env[name]);
  const dir = env.GH_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "gh");
  let identity: string;
  if (source) identity = source + "#" + fingerprint(env[source]!);
  else {
    let login: string | undefined;
    try { login = configuredLogin(dir, host); } catch { /* gh may use another credential store */ }
    identity = login ? "login=" + login : "gh-config#" + fingerprint(dir);
  }
  return (/^[a-z\d.-]+$/.test(host) ? host : fingerprint(host)) + "/" + identity;
}

function resourceOf(args: string[]): Resource {
  if (args[0] === "api") {
    if (args.includes("graphql")) return "graphql";
    return args.some(arg => /^\/?search\//.test(arg)) ? "search" : "core";
  }
  return ["issue", "pr", "repo"].includes(args[0] ?? "") ? "graphql" : "core";
}

const WINDOW = 60_000;
const MAX_DELAY = 24 * 60 * 60_000;
type Response = { stdout: string; stderr: string; code: number | null; timedOut?: boolean };
type Limit = Exclude<GitHubTransient, { kind: "network" }>;

// Only examine the error envelope. A PR body, diff or review may itself discuss rate limits.
export function classifyGitHubFailure(result: Response, headers = "", graphql = false, now = Date.now()): GitHubTransient | undefined {
  if (result.timedOut) return { kind: "network" };
  let detail = result.stderr;
  let resetAt = NaN;
  let rateLimited = false;
  if (result.code === 0 && (!graphql || !result.stdout.includes('"errors"'))) return;
  try {
    const body = JSON.parse(result.stdout);
    if (Array.isArray(body?.errors)) {
      rateLimited = body.errors.some((entry: { type?: string }) => entry?.type === "RATE_LIMITED");
      detail += "\n" + body.errors.map((entry: { message?: string }) => entry?.message).join("\n");
      resetAt = Date.parse(body.data?.rateLimit?.resetAt);
    } else if (result.code !== 0 && typeof body?.message === "string") detail += "\n" + body.message;
    else if (result.code === 0) return;
  } catch {
    if (result.code === 0) return;
    if (!detail) detail = result.stdout;
  }
  // Discard echoed arguments before looking for status codes or diagnostic
  // phrases. A missing label can itself be named "secondary rate limit".
  detail = detail.replace(/\s(?:'[^'\r\n]*'|"[^"\r\n]*"|`[^`\r\n]*`|https?:\/\/\S+)/gi, " ");
  const status = Number(/^HTTP\/\S+ (\d{3})/i.exec(headers)?.[1]
    ?? [...detail.matchAll(/\b(?:HTTP(?:\/\S+)?|requested URL returned error:)\s+(\d{3})\b/gi)].at(-1)?.[1]);
  if (classifyGitHubSsoRefusal(detail) || status === 401 || status === 404 || status === 422
    || (status === 403 && /resource not accessible|permission denied|must have .* access/i.test(detail))) return;
  const retry = /^retry-after:\s*([^\r\n]+)/im.exec(headers)?.[1]?.trim();
  const remaining = /^x-ratelimit-remaining:\s*0\s*$/im.test(headers);
  const secondary = /secondary rate limit|abuse detection/i.test(detail);
  // gh echoes repository and branch names in permanent refusals. Only trust
  // RATE_LIMITED as a structured error type, never as part of a name.
  const limited = rateLimited || /\b(?:API rate limit|rate limit (?:already )?exceeded)\b/i.test(detail)
    || (status === 403 && /\brate limit(?:ed)?\b/i.test(detail));
  if (secondary || limited || status === 429 || (status === 403 && (remaining || retry))) {
    const delay = retry && /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry ?? "");
    const reset = Number(/^x-ratelimit-reset:\s*(\d+)/im.exec(headers)?.[1]) * 1000;
    const valid = (time: number) => time > now && time <= now + MAX_DELAY;
    // A secondary refusal with points left gives no information about its duration
    // in the primary window headers. Retry-After applies across REST and GraphQL.
    const broad = secondary || (!remaining && !!retry && !limited);
    const times = broad && !remaining ? [delay] : [delay, reset, resetAt];
    return { kind: broad ? "secondary" : "primary", retryAt: times.find(valid) ?? now + WINDOW, skipped: false };
  }
  if ((status >= 500 && status < 600)
    || /TLS handshake timeout|connection (?:reset|refused|timed out)|ECONNRESET|ETIMEDOUT|EAI_AGAIN|i\/o timeout/i.test(detail)
    || /network is unreachable|unexpected EOF|error connecting to api\.github\.com|temporary failure in name resolution|could not resolve host:/i.test(detail)) {
    return { kind: "network" };
  }
  return;
}

export function transientRetryAt(failure: GitHubTransient, now: number, attempt = 1): number {
  return failure.kind === "network" ? now + Math.min(30_000, 5_000 * attempt) : failure.retryAt;
}

export function githubTransientMessage(failure: GitHubTransient): string {
  return failure.kind === "network"
    ? "GitHub is temporarily unavailable. Try again shortly."
    : `GitHub ${failure.kind} rate limit, paused until ${new Date(failure.retryAt).toISOString()}`;
}

export class GitHubQuota {
  private pauses = new Map<string, Limit>();
  private counts = new Map<string, number>();
  private timer?: ReturnType<typeof setTimeout>;

  private report() {
    this.timer = undefined;
    const pauses: Record<string, string> = {};
    for (const [key, limit] of this.pauses) {
      if (limit.retryAt <= Date.now()) this.pauses.delete(key);
      else pauses[key] = new Date(limit.retryAt).toISOString();
    }
    console.info("[github] " + JSON.stringify({ windowMs: WINDOW, calls: Object.fromEntries(this.counts), pausedUntil: pauses }));
    this.counts.clear();
    if (this.pauses.size) this.schedule();
  }

  private schedule() {
    this.timer ??= setTimeout(() => this.report(), WINDOW).unref();
  }

  private held(id: string, resource: Resource) {
    const keys = [id + "/all", id + "/" + resource];
    let hold: Limit | undefined;
    for (const key of keys) {
      const limit = this.pauses.get(key);
      if (!limit) continue;
      if (limit.retryAt <= Date.now()) this.pauses.delete(key);
      else if (!hold || limit.retryAt > hold.retryAt) hold = limit;
    }
    return hold;
  }

  pause(args: string[], env = process.env) {
    return this.held(credential(args, env), resourceOf(args));
  }

  async execute<T extends Response>(owner: Component, args: string[], env: NodeJS.ProcessEnv,
    invoke: (argv: string[]) => Promise<T>, refused: (reason: string) => T): Promise<T & { transient?: GitHubTransient }> {
    if (args[0] === "--version") return invoke(args);
    const id = credential(args, env);
    const resource = resourceOf(args);
    const hold = this.held(id, resource);
    if (hold) {
      return { ...refused(githubTransientMessage(hold)), transient: { ...hold, skipped: true } };
    }
    const key = id + "/" + resource + "/" + (caller.getStore() ?? owner);
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    this.schedule();
    // gh api --include prints the status and headers on stdout, including on a
    // GraphQL HTTP 200 refusal. Remove that envelope before any adapter sees the body.
    // A paginated response can interleave headers with JSON pages. Binary
    // downloads must remain byte-identical. Both still supply gh's diagnostic.
    const api = args[0] === "api" && !args.includes("--paginate") && !args.includes("Accept: application/octet-stream");
    const result = await invoke(api ? [...args, "--include"] : args);
    const headers = api ? /^HTTP\/\S+ \d{3}[^\n]*\n(?:[^\r\n]+\r?\n)*\r?\n/.exec(result.stdout)?.[0] ?? "" : "";
    if (headers) result.stdout = result.stdout.slice(headers.length);
    const transient = classifyGitHubFailure(result, headers, api && resource === "graphql");
    if (!transient) return result;
    if (transient.kind !== "network") {
      const bucket = id + "/" + (transient.kind === "secondary" ? "all" : resource);
      const previous = this.pauses.get(bucket);
      if (!previous || previous.retryAt < transient.retryAt) this.pauses.set(bucket, transient);
      this.schedule();
    }
    const fallback = transient.kind === "network"
      ? (result.timedOut ? "GitHub request timed out" : "GitHub network or server error")
      : "GitHub rate limit exceeded";
    return { ...result, code: result.code || 1, stderr: result.stderr || fallback, transient };
  }
}

export const gitHubQuota = new GitHubQuota();

export function githubRunner(component: Component) {
  return (bin: string, args: string[], options: NonNullable<Parameters<typeof run>[2]> = {}): Promise<GitHubRun> =>
    gitHubQuota.execute(component, args, options.env ?? process.env, argv => run(bin, argv, options),
      stderr => ({ code: 1, stdout: "", stderr, childPid: null, outcomeUnknown: false, overflowed: false }));
}
