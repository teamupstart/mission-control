import assert from "node:assert/strict";
import test from "node:test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  repositoryProviderEnvironment, ReviewCredentialMemory,
} from "../src/server/workflows/persona-workload/credentials.ts";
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
  assert.deepEqual(await repositoryProviderEnvironment("claude", root, undefined, login), { CLAUDE_CODE_OAUTH_TOKEN: "access" });
  assert.deepEqual(await repositoryProviderEnvironment("codex", root, undefined, login), {});
  const path = join(root, "auth.json");
  const stored = await readFile(path, "utf8");
  assert.ok(!stored.includes("private"));
  assert.equal(JSON.parse(stored).tokens.access_token, "access");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("explicit keys take precedence and stay provider scoped", async () => {
  const options = { env: { OPENAI_API_KEY: "openai", ANTHROPIC_API_KEY: "anthropic" },
    readClaudeLogin: async (): Promise<string> => assert.fail(), readCodexLogin: async (): Promise<string> => assert.fail() };
  assert.deepEqual(await repositoryProviderEnvironment("claude", "", undefined, options), { ANTHROPIC_API_KEY: "anthropic" });
  assert.deepEqual(await repositoryProviderEnvironment("codex", "", undefined, options), { OPENAI_API_KEY: "openai" });
});

test("expired logins give a safe runner-specific repair", async () => {
  const payload = Buffer.from('{"exp":1}').toString("base64url");
  const options = { env: {},
    readClaudeLogin: async () => '{"claudeAiOauth":{"accessToken":"secret","expiresAt":1}}',
    readCodexLogin: async () => JSON.stringify({ tokens: { access_token: "secret." + payload + ".sig", account_id: "id", id_token: "id" } }),
  };
  for (const provider of ["claude", "codex"] as const) {
    await assert.rejects(repositoryProviderEnvironment(provider, "", undefined, options), (error: unknown) =>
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

test("a login that expires before the review deadline is refused before it is copied", async () => {
  const claude = (expiresAt: number) => ({ env: {}, readCodexLogin: async (): Promise<string> => assert.fail(),
    readClaudeLogin: async () => JSON.stringify({ claudeAiOauth: { accessToken: "secret-soon", expiresAt } }) });
  const codex = (exp: number) => ({ env: {}, readClaudeLogin: async (): Promise<string> => assert.fail(),
    readCodexLogin: async () => JSON.stringify({ tokens: { account_id: "id", id_token: "id",
      access_token: "secret-soon." + Buffer.from(JSON.stringify({ exp })).toString("base64url") + ".sig" } }) });
  // A 20-minute review: a login with 8 minutes left would lapse mid-review, so it is not copied.
  const deadline = Date.now() + 20 * 60_000, soon = Date.now() + 8 * 60_000, later = deadline + 60_000;
  await assert.rejects(repositoryProviderEnvironment("claude", "", { deadline }, claude(soon)), (error: unknown) =>
    error instanceof ProviderFailure && error.kind === "authentication" && !error.message.includes("secret")
    && error.message.startsWith("The Claude login has expired or expires before this review's deadline")
    && /Open Claude Code so it refreshes the login/.test(error.message) && !/Sign in to Claude/.test(error.message));
  await assert.rejects(repositoryProviderEnvironment("codex", tempDir("review-credentials-"), { deadline }, codex(soon / 1000)),
    (error: unknown) => error instanceof ProviderFailure && error.message.startsWith("The Codex login has expired or expires before"));
  assert.deepEqual(await repositoryProviderEnvironment("claude", "", { deadline }, claude(later)), { CLAUDE_CODE_OAUTH_TOKEN: "secret-soon" });
  assert.deepEqual(await repositoryProviderEnvironment("codex", tempDir("review-credentials-"), { deadline }, codex(later / 1000)), {});
  // A missing login is not an expiry: it keeps the sign-in repair.
  await assert.rejects(repositoryProviderEnvironment("claude", "", { deadline }, { ...claude(later), readClaudeLogin: async () => null as never }),
    (error: unknown) => error instanceof ProviderFailure && error.message.startsWith("Sign in to Claude"));
});

test("a review never resends a credential its provider refused", async () => {
  let token = "secret-first";
  const options = { env: {}, readCodexLogin: async (): Promise<string> => assert.fail(),
    readClaudeLogin: async () => JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: "secret-refresh" } }) };
  const memory = new ReviewCredentialMemory();
  memory.reject("ignored before any copy");
  assert.equal(memory.takeRetry(), false, "nothing was refused yet");
  assert.deepEqual(await repositoryProviderEnvironment("claude", "", { credentials: memory }, options), { CLAUDE_CODE_OAUTH_TOKEN: "secret-first" });
  memory.reject("Claude success (api_error): Failed to authenticate: OAuth token revoked");
  assert.equal(memory.takeRetry(), true);
  await assert.rejects(repositoryProviderEnvironment("claude", "", { credentials: memory }, options), (error: unknown) => {
    assert.ok(error instanceof ProviderFailure && error.kind === "authentication");
    assert.match(error.message, /^Claude rejected the login this review copied, and a fresh read of the Claude login returned the same rejected credential\. Open Claude Code and sign in again with \/login, then retry\. Claude success \(api_error\): Failed to authenticate: OAuth token revoked$/);
    assert.ok(!error.message.includes("secret"));
    return true;
  });
  token = "secret-second";
  assert.deepEqual(await repositoryProviderEnvironment("claude", "", { credentials: memory }, options), { CLAUDE_CODE_OAUTH_TOKEN: "secret-second" });
  assert.equal(memory.refusedAfterRetry, false, "a fresh copy is not rejected until its provider refuses it");
  assert.ok(!JSON.stringify(memory).includes("secret"), "the memory holds digests, never a credential");
});

test("a refused environment credential is named without its value", async () => {
  const memory = new ReviewCredentialMemory();
  const options = { env: { OPENAI_API_KEY: "secret-env" },
    readClaudeLogin: async (): Promise<string> => assert.fail(), readCodexLogin: async (): Promise<string> => assert.fail() };
  await repositoryProviderEnvironment("codex", "", { credentials: memory }, options);
  memory.reject("Unexpected status 401 Unauthorized");
  await assert.rejects(repositoryProviderEnvironment("codex", "", { credentials: memory }, options), (error: unknown) =>
    error instanceof ProviderFailure && error.message.startsWith("Codex rejected the OPENAI_API_KEY configured for the daemon.")
    && !error.message.includes("secret"));
});

test("revoked and expired OAuth wording is an authentication failure", () => {
  for (const text of ["OAuth token revoked", "OAuth token has been revoked", "OAuth token has expired",
    "API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"token_revoked\"}}", "The OAuth access token is expired"]) {
    assert.equal(new ProviderFailure(text, "api_error").kind, "authentication", text);
  }
  assert.equal(new ProviderFailure("cache token expired; retrying", "api_error").kind, "retryable");
});

test("the ledger grants one retry per review, and only after a refusal", () => {
  const memory = new ReviewCredentialMemory();
  memory.copy("secret-one", "login", "claude");
  assert.equal(memory.takeRetry(), false, "a launch that was not refused earns nothing");
  memory.reject("refused");
  assert.equal(memory.takeRetry(), true);
  assert.equal(memory.takeRetry(), false, "the retry is spent once");
  assert.equal(memory.refusedAfterRetry, false);
  memory.copy("secret-two", "login", "claude");
  memory.reject("refused again");
  assert.equal(memory.refusedAfterRetry, true);
  assert.equal(memory.takeRetry(), false, "a second refusal never earns another retry");
  assert.ok(!JSON.stringify(memory).includes("secret"));
});

test("an expired Inspector login refreshes and rereads once before the first provider launch", async () => {
  let reads = 0, refreshes = 0;
  const source = {
    ...login,
    readClaudeLogin: async () => {
      reads++;
      return JSON.stringify({ claudeAiOauth: { accessToken: String(reads), expiresAt: refreshes ? Date.now() + 3600_000 : 1 } });
    },
    refresh: async (signal: AbortSignal) => {
      assert.equal(signal.aborted, false);
      refreshes++;
    },
  };
  const credentials = new ReviewCredentialMemory(source);
  await repositoryProviderEnvironment("claude", "", { credentials, deadline: Date.now() + 1200_000 }, source);
  assert.deepEqual([refreshes, reads, credentials.loginWait], [1, 2, undefined]);
  assert.equal(credentials.takeRetry(), false);
});

test("a refused Keychain copy gets one CLI check, and neither process nor provider diagnostics escape", async () => {
  let refreshes = 0;
  const source = { ...login, refresh: async () => { refreshes++; throw Error("private CLI output"); } };
  const credentials = new ReviewCredentialMemory(source);
  const read = () => repositoryProviderEnvironment("claude", "", { credentials, deadline: Date.now() + 1200_000 }, source);
  await read();
  credentials.reject("private provider output");
  assert.equal(credentials.takeRetry(), true);
  await assert.rejects(read(), (error: Error) => {
    assert.match(error.message, /same rejected credential/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  assert.equal(refreshes, 1);
  assert.deepEqual(credentials.loginWait, { refreshAt: null, rejected: true });
  assert.equal(await credentials.probeLogin(Date.now()), undefined);
  assert.equal(credentials.takeRetry(), false);
});

test("Inspector leaves an explicit daemon credential and an unreadable login alone", async () => {
  let refreshes = 0, reads = 0;
  const source = {
    ...login,
    readClaudeLogin: async () => { reads++; throw new Error("private lookup output"); },
    refresh: async () => { refreshes++; },
  };
  const credentials = new ReviewCredentialMemory(source);
  await repositoryProviderEnvironment("claude", "", { credentials }, { ...source, env: { ANTHROPIC_API_KEY: "fixture" } });
  assert.equal(reads, 0);
  await assert.rejects(repositoryProviderEnvironment("claude", "", { credentials }, source),
    (error: Error) => !/private/.test(error.message) && /Sign in to Claude/.test(error.message));
  assert.equal(reads, 1);
  assert.equal(refreshes, 0);
});

test("only a supported Claude CLI gets a prompt-free status check with closed stdin, isolated cwd and a deadline", async t => {
  const { executableLocator } = await import("../src/server/executables/locator.ts");
  const { refreshClaudeLogin } = await import("../src/server/workflows/persona-workload/claude-refresh.ts");
  const { tryClaudeRefresh } = await import("../src/server/workflows/persona-workload/credentials.ts");
  const { writeFile } = await import("node:fs/promises");
  const root = tempDir("inspector-cli-");
  const path = join(root, "claude"), record = join(root, "calls");
  t.mock.method(executableLocator, "resolve", async () => ({ path }));
  const source = { ...login, refresh: refreshClaudeLogin };
  const cli = async (version: string) => writeFile(path, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "${version} (Claude Code)"; exit 0; fi
test "$PWD" = / && test -z "$MISSION_HOME" && ! read -r input || exit 2
echo "$*" >> "${record}"
echo "private stdout"
echo "private stderr" >&2
exec /bin/sleep 20
`, { mode: 0o700 });
  await cli("2.1.311");
  const signal = new AbortController().signal;
  await tryClaudeRefresh(source, signal, 2000);
  await assert.rejects(readFile(record), { code: "ENOENT" });
  await cli("2.1.358");
  const start = performance.now();
  await tryClaudeRefresh(source, signal, 1000);
  assert.ok(performance.now() - start < 5000);
  assert.equal(await readFile(record, "utf8"), "auth status --json\n");
});
