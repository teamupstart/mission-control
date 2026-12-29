import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { PersonaWorkloadRequest, WorkloadProvider } from "@shared/repository-access.ts";
import { executableChildEnv } from "../../executables/locator.ts";
import { geminiSdkCredentialDigest } from "../../llm/gemini-auth-state.ts";
import { geminiGenAiAuth, GEMINI_SDK_NO_CREDENTIAL } from "../../llm/gemini-sdk.ts";
import { ProviderFailure } from "../../llm/provider-failure.ts";
import type { ReviewCredentials } from "./contracts.ts";
import { readClaudeLogin, refreshClaudeLogin, standardClaudeHome } from "./claude-refresh.ts";

const GEMINI_SDK_API_KEY_ENV_KEYS = ["GEMINI_API_KEY", "GOOGLE_API_KEY"] as const;
const GEMINI_SDK_VERTEX_ENV_KEYS = [
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const;
const GEMINI_HEADLESS_ADC_ENV_KEYS = [
  "AGY_ADC_AUTH",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const;
const GEMINI_HEADLESS_CREDENTIAL_ENV_KEYS = [
  "GEMINI_API_KEY",
  ...GEMINI_HEADLESS_ADC_ENV_KEYS,
] as const;

const credentialKeys: Record<WorkloadProvider, readonly string[]> = {
  claude: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["OPENAI_API_KEY"],
  gemini: [...GEMINI_SDK_API_KEY_ENV_KEYS, ...GEMINI_SDK_VERTEX_ENV_KEYS],
};
type Provider = WorkloadProvider;

export function repositoryCredentialKeys(
  provider: Provider,
  transport?: PersonaWorkloadRequest["execution"]["transport"],
): readonly string[] {
  if (provider === "gemini" && transport === "headless") {
    return GEMINI_HEADLESS_CREDENTIAL_ENV_KEYS;
  }
  return credentialKeys[provider];
}

export function credentialRepair(provider: Provider): string {
  if (provider === "claude") {
    return "Sign in to Claude or configure CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY for the daemon, then retry.";
  }
  if (provider === "codex") {
    return "Sign in to Codex or configure OPENAI_API_KEY for the daemon, then retry.";
  }
  return "Sign in to Antigravity with `agy login` for the headless transport, or configure GEMINI_API_KEY (or Vertex AI credentials) for the Gemini SDK transport, then retry.";
}

const providerName: Record<Provider, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

/** The provider refused a credential this review copied, and a fresh resolution returned the same one. */
function rejectedCredentialRepair(provider: Provider, source: CredentialSource): string {
  const name = providerName[provider];
  if (source !== "login") {
    return `${name} rejected the ${source.join(" and ")} configured for the daemon. `
      + "Configure a valid credential for the daemon, then retry.";
  }
  return `${name} rejected the login this review copied, and a fresh read of the ${name} login returned the same rejected credential. `
    + (provider === "claude"
      ? "Open Claude Code and sign in again with /login, then retry."
      : provider === "codex"
        ? "Run codex login, then retry."
        : "Run agy login, then retry.");
}

/** The login is valid but lapses before the review can finish; its own CLI refreshes it when it next runs. */
export function expiringLoginRepair(provider: Provider): string {
  if (provider === "claude") {
    return "The Claude login has expired or expires before this review's deadline, so the review did not start. Open Claude Code so it refreshes the login, or sign in again with /login, then retry.";
  }
  if (provider === "codex") {
    return "The Codex login has expired or expires before this review's deadline, so the review did not start. Open Codex so it refreshes the login, or run codex login, then retry.";
  }
  return "The Gemini login has expired or expires before this review's deadline, so the review did not start. Run agy login, then retry.";
}

/** Daemon-authored sign-in instructions, safe to show without the provider diagnostic. */
export function credentialRefusalRepair(provider: Provider, credentials?: ReviewCredentials): string {
  if (!credentials?.refusedAfterRetry) return credentialRepair(provider);
  return `${providerName[provider]} also rejected a fresh copy of its credential, read after the first copy was rejected. ${credentialRepair(provider)}`;
}

/** Where a copied credential came from: the CLI's stored login, or these daemon environment keys. */
type CredentialSource = "login" | readonly string[];

/** How many fresh reads one review may retry with after its provider refuses a copy. */
export const REVIEW_CREDENTIAL_RETRIES = 1;

export const KEYCHAIN_PROVIDER = "claude";

export interface ClaudeLoginSource {
  readClaudeLogin(): Promise<string | null>;
  refresh(signal: AbortSignal): Promise<void>;
}

export async function tryClaudeRefresh(source: ClaudeLoginSource, signal: AbortSignal, remaining: number) {
  if (signal.aborted || remaining <= 0) return;
  try {
    await source.refresh(AbortSignal.any([signal, AbortSignal.timeout(Math.min(8_000, remaining))]));
  } catch {
    // Process errors and diagnostics are private. Always verify by reading the login again.
  }
}

/**
 * Credentials held as digests only. A copy the provider refused is never sent again, so a retry
 * runs only with a credential that changed.
 */
export class ReviewCredentialMemory implements ReviewCredentials {
  constructor(readonly claude?: ClaudeLoginSource, private resumed = false) {}

  /** Only a failed Keychain preflight can arm the wait. Null means passive checks only. */
  loginWait?: { refreshAt: number | null; rejected: boolean };
  private refreshed = false;
  private rejectedLogin = false;
  private copied: { digest: string; keychain: boolean } | undefined;
  private readonly rejected = new Set<string>();
  private retries = 0;
  private refusedSinceRetry = false;
  /** The provider's scrubbed diagnostic for the first refusal. */
  refusal: string | undefined;

  /** Record the credential handed to the provider, or refuse one the provider already rejected. */
  copy(credential: string, source: CredentialSource, provider: Provider): void {
    const digest = createHash("sha256").update(credential).digest("hex");
    if (this.rejected.has(digest)) {
      if (this.claude && this.rejectedLogin && !this.resumed)
        this.loginWait = { refreshAt: null, rejected: true };
      throw new ProviderFailure([rejectedCredentialRepair(provider, source), this.refusal].filter(Boolean).join(" "), null, "authentication");
    }
    this.copied = { digest, keychain: !!this.claude && provider === KEYCHAIN_PROVIDER && source === "login" };
  }

  /** The provider refused the credential this review last copied. */
  reject(diagnostic: string): void {
    if (!this.copied) return;
    this.rejected.add(this.copied.digest);
    if (this.copied.keychain) this.rejectedLogin = true;
    else this.refusal ??= diagnostic;
    this.copied = undefined;
    this.refusedSinceRetry = true;
  }

  get keychainRejected() { return this.rejectedLogin; }
  get loginResumed() { return this.resumed; }

  takeRetry(): boolean {
    if (!this.refusedSinceRetry || this.retries >= REVIEW_CREDENTIAL_RETRIES) return false;
    this.retries++;
    this.refusedSinceRetry = false;
    return true;
  }

  get refusedAfterRetry(): boolean {
    return this.retries > 0 && this.refusedSinceRetry;
  }

  resume() {
    this.resumed = true;
    this.loginWait = undefined;
  }

  /** Keep the existing rejection fence in memory across the wait. */
  async probeLogin(deadline: number) {
    if (!this.claude) return;
    try {
      const login = await parseClaudeLogin(this.claude);
      if (login.expiresAt === undefined) return;
      if (login.expiresAt <= deadline) return login.expiresAt;
      if (!this.rejected.size || !this.rejected.has(createHash("sha256").update(login.accessToken).digest("hex")))
        return "ready" as const;
    } catch { /* Never surface a failed lookup or parser diagnostic. */ }
  }

  async inspectorLogin(deadline: number, signal: AbortSignal) {
    const source = this.claude!;
    const refresh = async () => {
      this.refreshed = true;
      await tryClaudeRefresh(source, signal, deadline - Date.now());
    };
    const mayRefresh = !this.refreshed && !this.resumed;
    if (mayRefresh && this.rejectedLogin) await refresh();
    try {
      let login = await parseClaudeLogin(source);
      if (mayRefresh && !this.refreshed && login.expiresAt !== undefined && login.expiresAt <= Date.now()) {
        await refresh();
        login = await parseClaudeLogin(source);
      }
      if (!this.resumed && login.expiresAt !== undefined && login.expiresAt <= deadline) {
        this.loginWait = { refreshAt: this.refreshed ? null : login.expiresAt, rejected: this.rejectedLogin };
      }
      return login;
    } catch {
      if (!this.resumed) this.loginWait = { refreshAt: null, rejected: this.rejectedLogin };
      throw Error();
    }
  }
}

export function inspectorClaudeLogin(): ClaudeLoginSource | undefined {
  if (credentialKeys.claude.some(key => process.env[key]?.trim()) || !standardClaudeHome()) return;
  return { readClaudeLogin, refresh: refreshClaudeLogin };
}

const token = z.string().min(1);
const claudeLogin = z.object({ claudeAiOauth: z.object({ accessToken: token, expiresAt: z.number().optional() }) });
async function parseClaudeLogin(source: Pick<ClaudeLoginSource, "readClaudeLogin">) {
  const raw = await source.readClaudeLogin();
  return claudeLogin.parse(JSON.parse(raw ?? "null")).claudeAiOauth;
}
const codexLogin = z.object({ tokens: z.object({ access_token: token, id_token: token, account_id: token }) });

const DEFAULT_SOURCES = {
  env: process.env as Record<string, string | undefined>, readClaudeLogin,
  readCodexLogin: () => readFile(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json"), "utf8"),
};

/** What one review workload asks of the credential read: its ledger and the deadline it must last until. */
export interface ReviewCredentialRequest {
  credentials?: ReviewCredentials;
  signal?: AbortSignal;
  deadline?: number;
  transport?: PersonaWorkloadRequest["execution"]["transport"];
}

/**
 * Read the credential fresh for each review workload. Only the access token is copied: the
 * original login, with its refresh token, remains owned and refreshed by its CLI.
 */
export async function repositoryProviderEnvironment(
  provider: Provider, privateHome: string, review: ReviewCredentialRequest = {}, options?: typeof DEFAULT_SOURCES,
): Promise<Record<string, string>> {
  const { credentials } = review;
  const resolvedOptions = options ?? DEFAULT_SOURCES;
  const sourceEnv = options
    ? options.env
    : provider === "gemini"
      ? executableChildEnv(process.env)
      : process.env;
  if (provider === "gemini") {
    if (review.transport === "headless") {
      // Headless (`agy acp`) authenticates via real HOME / Keychain OAuth by default, and may
      // also use explicit `GEMINI_API_KEY` or `AGY_ADC_AUTH` (+ ADC project/location/file) from
      // the daemon's environment. Never forward SDK-only keys or unrelated provider secrets.
      const scoped: Record<string, string> = {};
      if (sourceEnv.GEMINI_API_KEY?.trim()) {
        scoped.GEMINI_API_KEY = sourceEnv.GEMINI_API_KEY;
      }
      if (sourceEnv.AGY_ADC_AUTH?.trim()) {
        for (const key of GEMINI_HEADLESS_ADC_ENV_KEYS) {
          if (sourceEnv[key]?.trim()) scoped[key] = sourceEnv[key]!;
        }
      }
      const keys = Object.keys(scoped);
      if (keys.length > 0) {
        credentials?.copy(JSON.stringify(scoped), keys, provider);
      }
      return scoped;
    }
    const candidate: Record<string, string> = {};
    for (const key of repositoryCredentialKeys("gemini")) {
      if (sourceEnv[key]?.trim()) candidate[key] = sourceEnv[key]!;
    }
    const auth = geminiGenAiAuth(candidate);
    if (!auth) {
      throw new ProviderFailure(GEMINI_SDK_NO_CREDENTIAL, "unauthenticated", "authentication");
    }
    const scoped: Record<string, string> = {};
    const activeKeys = auth.kind === "vertex" ? GEMINI_SDK_VERTEX_ENV_KEYS : GEMINI_SDK_API_KEY_ENV_KEYS;
    for (const key of activeKeys) {
      if (candidate[key]) scoped[key] = candidate[key]!;
    }
    credentials?.copy(geminiSdkCredentialDigest(auth, scoped), Object.keys(scoped), provider);
    return scoped;
  }
  const env: Record<string, string> = {};
  for (const key of repositoryCredentialKeys(provider)) if (sourceEnv[key]?.trim()) env[key] = sourceEnv[key]!;
  if (Object.keys(env).length) {
    credentials?.copy(JSON.stringify(env), Object.keys(env), provider);
    return env;
  }
  // A copy cannot be refreshed, so it must outlast the review rather than lapse partway through.
  const lastsUntil = Math.max(review.deadline ?? 0, Date.now());
  let expiring = false;
  const requireUsable = (expiresAtMs: number | undefined) => {
    if (expiresAtMs !== undefined && expiresAtMs <= lastsUntil) {
      expiring = true;
      throw Error();
    }
  };
  let accessToken: string;
  let tokens: z.infer<typeof codexLogin>["tokens"] | undefined;
  try {
    if (provider === "claude") {
      const claudeAiOauth = credentials instanceof ReviewCredentialMemory && credentials.claude
        ? await credentials.inspectorLogin(lastsUntil, review.signal ?? new AbortController().signal)
        : await parseClaudeLogin(resolvedOptions);
      requireUsable(claudeAiOauth.expiresAt);
      accessToken = claudeAiOauth.accessToken;
    } else {
      tokens = codexLogin.parse(JSON.parse(await resolvedOptions.readCodexLogin())).tokens;
      const payload = tokens.access_token.split(".")[1];
      const claims = payload ? JSON.parse(Buffer.from(payload, "base64url").toString()) : {};
      requireUsable(typeof claims.exp === "number" ? claims.exp * 1000 : undefined);
      accessToken = tokens.access_token;
    }
  } catch {
    // Lookup failures can contain the entire token bundle. Only these fixed diagnostics escape.
    throw new ProviderFailure(expiring ? expiringLoginRepair(provider) : credentialRepair(provider), null, "authentication");
  }
  credentials?.copy(accessToken, "login", provider);
  if (!tokens) return { CLAUDE_CODE_OAUTH_TOKEN: accessToken };
  await writeFile(join(privateHome, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { ...tokens, refresh_token: "" },
    last_refresh: new Date().toISOString(),
  }), { mode: 0o600, flag: "wx" });
  return {};
}
