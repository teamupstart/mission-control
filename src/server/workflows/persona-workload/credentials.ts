import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { ProviderFailure } from "../../llm/provider-failure.ts";

const credentialKeys = {
  claude: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["OPENAI_API_KEY"],
} as const;
type Provider = keyof typeof credentialKeys;

export function repositoryCredentialKeys(provider: Provider): readonly string[] {
  return credentialKeys[provider];
}

export function credentialRepair(provider: Provider): string {
  return provider === "claude"
    ? "Sign in to Claude or configure CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY for the daemon, then retry."
    : "Sign in to Codex or configure OPENAI_API_KEY for the daemon, then retry.";
}

async function readClaudeLogin() {
  const account = userInfo();
  if (process.platform !== "darwin" || homedir() !== account.homedir ||
      (process.env.CLAUDE_CONFIG_DIR && process.env.CLAUDE_CONFIG_DIR !== join(account.homedir, ".claude"))) return null;
  const { stdout } = await promisify(execFile)("/usr/bin/security",
    ["find-generic-password", "-s", "Claude Code-credentials", "-a", account.username, "-w"],
    { timeout: 5000, maxBuffer: 256 * 1024 });
  return stdout;
}

const token = z.string().min(1);
const claudeLogin = z.object({ claudeAiOauth: z.object({ accessToken: token, expiresAt: z.number().optional() }) });
const codexLogin = z.object({ tokens: z.object({ access_token: token, id_token: token, account_id: token }) });

/** Resolve once per attempt. The original login remains owned and refreshed by its CLI. */
export async function repositoryProviderEnvironment(provider: Provider, privateHome: string, options = {
  env: process.env, readClaudeLogin,
  readCodexLogin: () => readFile(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json"), "utf8"),
}): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const key of repositoryCredentialKeys(provider)) if (options.env[key]?.trim()) env[key] = options.env[key]!;
  if (Object.keys(env).length) return env;
  let tokens: z.infer<typeof codexLogin>["tokens"];
  try {
    if (provider === "claude") {
      const raw = await options.readClaudeLogin();
      const { claudeAiOauth } = claudeLogin.parse(JSON.parse(raw ?? "null"));
      if (claudeAiOauth.expiresAt !== undefined && claudeAiOauth.expiresAt <= Date.now()) throw Error();
      return { CLAUDE_CODE_OAUTH_TOKEN: claudeAiOauth.accessToken };
    }
    tokens = codexLogin.parse(JSON.parse(await options.readCodexLogin())).tokens;
    const payload = tokens.access_token.split(".")[1];
    if (payload) {
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
      if (typeof claims.exp === "number" && claims.exp * 1000 <= Date.now()) throw Error();
    }
  } catch {
    // Lookup failures can contain the entire token bundle. Only this fixed diagnostic escapes.
    throw new ProviderFailure(credentialRepair(provider), null, "authentication");
  }
  await writeFile(join(privateHome, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { ...tokens, refresh_token: "" },
    last_refresh: new Date().toISOString(),
  }), { mode: 0o600, flag: "wx" });
  return {};
}
