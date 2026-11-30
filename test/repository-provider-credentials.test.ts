import assert from "node:assert/strict";
import test from "node:test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { repositoryProviderEnvironment } from "../src/server/workflows/persona-workload/credentials.ts";
import { claudeProviderFailure, ProviderFailure } from "../src/server/llm/provider-failure.ts";
import { tempDir } from "./temp-root.mjs";

const login = {
  env: {},
  readClaudeLogin: async () => JSON.stringify({ claudeAiOauth: { accessToken: "access", refreshToken: "private" } }),
  readCodexLogin: async () => JSON.stringify({ tokens: {
    access_token: "access", id_token: "id", account_id: "account", refresh_token: "private",
  }, secret: "private" }),
};

test("review credentials exclude refresh tokens and use a private Codex file", async () => {
  const root = tempDir("review-credentials-");
  assert.deepEqual(await repositoryProviderEnvironment("claude", root, login), { CLAUDE_CODE_OAUTH_TOKEN: "access" });
  assert.deepEqual(await repositoryProviderEnvironment("codex", root, login), {});
  const path = join(root, "auth.json");
  const stored = await readFile(path, "utf8");
  assert.ok(!stored.includes("private"));
  assert.equal(JSON.parse(stored).tokens.access_token, "access");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("explicit keys take precedence and stay provider scoped", async () => {
  const options = { env: { OPENAI_API_KEY: "openai", ANTHROPIC_API_KEY: "anthropic" },
    readClaudeLogin: async (): Promise<string> => assert.fail(), readCodexLogin: async (): Promise<string> => assert.fail() };
  assert.deepEqual(await repositoryProviderEnvironment("claude", "", options), { ANTHROPIC_API_KEY: "anthropic" });
  assert.deepEqual(await repositoryProviderEnvironment("codex", "", options), { OPENAI_API_KEY: "openai" });
});

test("expired logins give a safe runner-specific repair", async () => {
  const payload = Buffer.from('{"exp":1}').toString("base64url");
  const options = { env: {},
    readClaudeLogin: async () => '{"claudeAiOauth":{"accessToken":"secret","expiresAt":1}}',
    readCodexLogin: async () => JSON.stringify({ tokens: { access_token: "secret." + payload + ".sig", account_id: "id", id_token: "id" } }),
  };
  for (const provider of ["claude", "codex"] as const) {
    await assert.rejects(repositoryProviderEnvironment(provider, "", options), (error: unknown) =>
      error instanceof ProviderFailure && error.kind === "authentication" && error.message.toLowerCase().includes(provider)
      && !error.message.includes("secret"));
  }
});

test("provider diagnostics recognize both CLI authentication responses", () => {
  const failure = claudeProviderFailure({ type: "result", is_error: true, subtype: "success",
    terminal_reason: "api_error", errors: null, result: "Not logged in · Please run /login" });
  assert.equal(failure?.kind, "authentication");
  assert.match(failure.message, /Not logged in/);
  assert.equal(new ProviderFailure("unexpected status 401 Unauthorized: Missing bearer or basic authentication in header").kind, "authentication");
});
