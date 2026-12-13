import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// Google refuses every personal account in the Gemini CLI from 2026-06-18, and signing in again
// cannot change that. These are the errors the scout captured against Gemini CLI 0.72.1
// (`fixtures/gemini/sign-in-errors.json`), plus agy's own `Authentication required`, and what
// Mission Control must say about each now that Gemini sessions run on agy: the real reason, the
// agy sign-in step, and never "sign in to the Gemini CLI again".

const {
  classifyGeminiFailure,
  geminiFailureRemedy,
  geminiLaunchError,
  GeminiInteractivePromptError,
  AGY_SIGNED_OUT_REMEDY,
} = await import("../src/server/harness/gemini/auth-diagnosis.ts");
const { AppServerError } = await import("../src/server/harness/codex/app-server/client.ts");
const { geminiSdkSpec } = await import("../src/server/harness/gemini/sdk.ts");
const { spawnAcpAgent } = await import("../src/server/harness/gemini/sdk-deps.ts");
const { HARNESS_CAPABILITIES } = await import("../src/shared/harness-capabilities.ts");

interface Captured {
  t3AcpNoAuth: { error: { code: number; message: string } };
  t4AcpPersonalAccount: { error: { code: number; message: string }; stderr: string };
  t9PreviousDiagnosis: { personalAccountLaunchError: string; personalAccountKind: string };
  t12bSavedOauthPersonal: { stdoutBeforeInitialize: string[] };
}

const captured = JSON.parse(
  readFileSync(new URL("./fixtures/gemini/sign-in-errors.json", import.meta.url), "utf8"),
) as Captured;

/** The advice that cannot work for a personal account, in every wording it has shipped in. */
const SIGN_IN_TO_GEMINI_AGAIN = /run gemini in a terminal to sign in|choose how to sign in|signed-in google account/i;

test("Google's refusal of a personal account (T4) is unsupported-account, with the Antigravity remedy", () => {
  const { code, message } = captured.t4AcpPersonalAccount.error;
  const failure = classifyGeminiFailure(new AppServerError(code, message));
  assert.equal(failure.kind, "unsupported-account");
  assert.notEqual(failure.kind, captured.t9PreviousDiagnosis.personalAccountKind, "T9 called it authentication");
  assert.equal(failure.code, -32000);

  const error = geminiLaunchError("start a session", new AppServerError(code, message));
  assert.match(error.message, /^agy could not start a session: This client is no longer supported/);
  assert.match(error.message, /Google stopped serving personal accounts in the Gemini CLI on 2026-06-18\. Sign in to Antigravity \(`agy acp --login`\); Mission Control's Gemini sessions move to it\.$/);
  assert.doesNotMatch(error.message, SIGN_IN_TO_GEMINI_AGAIN);
  assert.match(captured.t9PreviousDiagnosis.personalAccountLaunchError, SIGN_IN_TO_GEMINI_AGAIN, "the pattern catches what T9 said");
  // Resuming does not turn an account refusal back into a sign-in problem.
  assert.doesNotMatch(geminiLaunchError("reopen conversation x", new AppServerError(code, message)).message, SIGN_IN_TO_GEMINI_AGAIN);
});

test("the refusal is recognised by its stderr class name and the API's UNSUPPORTED_CLIENT reason too", () => {
  assert.equal(classifyGeminiFailure(new Error(captured.t4AcpPersonalAccount.stderr)).kind, "unsupported-account");
  // Wrapped the way Gemini CLI wraps what it did not anticipate: the reason in `data.details`.
  const wrapped = new AppServerError(-32603, "Internal error", { details: "403 PERMISSION_DENIED: reason UNSUPPORTED_CLIENT" });
  assert.equal(classifyGeminiFailure(wrapped).kind, "unsupported-account");
});

test("a missing sign-in is signed-out, with agy's login step and the API-key and Vertex settings agy reads", () => {
  // agy's own refusal (plan section 6), and the -32000 the scout captured from Gemini CLI (T3).
  for (const { code, message } of [{ code: -32000, message: "Authentication required" }, captured.t3AcpNoAuth.error]) {
    const failure = classifyGeminiFailure(new AppServerError(code, message));
    assert.equal(failure.kind, "signed-out", message);
    const error = geminiLaunchError("start a session", new AppServerError(code, message));
    assert.match(error.message, /Not signed in to Antigravity\. Run `agy acp --login` in a terminal, then try again\./);
    assert.match(error.message, /GEMINI_API_KEY/);
    assert.match(error.message, /AGY_ADC_AUTH/);
    assert.match(error.message, /Mission Control never writes agy's settings\.$/);
    assert.doesNotMatch(error.message, SIGN_IN_TO_GEMINI_AGAIN);
  }
  // Phase 1's `authentication` kind is kept, and gets the same agy step.
  assert.equal(geminiFailureRemedy("authentication"), AGY_SIGNED_OUT_REMEDY);
  assert.equal(geminiFailureRemedy("capacity"), null);
  assert.equal(geminiFailureRemedy("other"), null);
});

test("the model catalog's sign-in hint names Antigravity and never says to run gemini to sign in", () => {
  const hint = HARNESS_CAPABILITIES.gemini.modelProviderSignIn;
  assert.ok(hint, "Gemini discovers models, so it carries a sign-in hint");
  assert.doesNotMatch(hint, SIGN_IN_TO_GEMINI_AGAIN);
  assert.match(hint, /agy acp --login/);
});

test("an interactive-login error is its own kind and names agy's login step", () => {
  const failure = classifyGeminiFailure(new GeminiInteractivePromptError());
  assert.equal(failure.kind, "interactive-prompt");
  const error = geminiLaunchError("start its Agent Client Protocol server", new GeminiInteractivePromptError());
  assert.match(error.message, /asked for an interactive login/);
  assert.match(error.message, /agy acp --login/);
});

test("an agent that prints a login prompt (T12b) fails the launch at the first prompt line, not after the 60 s timeout", { skip: process.platform === "win32" }, async (t) => {
  const dir = tempDir("gemini-oauth-prompt-");
  // What Gemini CLI 0.72.1 did: print the OAuth prompt on stdout, then sit reading stdin (our
  // `initialize`) as the authorization code, never answering and ignoring end of input.
  const agent = join(dir, "agy");
  writeFileSync(agent, `#!${process.execPath}
process.stdout.write(${JSON.stringify(`${captured.t12bSavedOauthPersonal.stdoutBeforeInitialize.join("\n")}`)});
process.stdin.resume();
process.stdin.on("end", () => {});
setInterval(() => {}, 1000);
`);
  chmodSync(agent, 0o755);
  const transports: Array<{ close(): Promise<void> }> = [];
  t.after(async () => {
    for (const transport of transports) await transport.close().catch(() => {});
  });
  const spec = geminiSdkSpec({
    connect: async (args, cwd) => {
      const transport = spawnAcpAgent(agent, args, cwd, { PATH: process.env.PATH });
      transports.push(transport);
      return transport;
    },
    // The production default, stated: the point is that the launch does not wait for it.
  });
  const started = Date.now();
  await assert.rejects(
    spec.launch({
      cwd: dir, stateHome: tempDir("gemini-oauth-state-"), prompt: "", model: null, effort: null, permissionMode: null,
      mcp: null, extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "", resume: null,
    }),
    (err: Error) => {
      assert.match(err.message, /^agy could not start its Agent Client Protocol server: agy asked for an interactive login/);
      assert.match(err.message, /agy acp --login/);
      assert.doesNotMatch(err.message, /did not answer initialize within/);
      // The prompt's URL is the terminal's business, not the card's.
      assert.doesNotMatch(err.message, /accounts\.google\.com/);
      return true;
    },
  );
  const elapsed = Date.now() - started;
  // Closing waits out the agent's grace period (3 s) and the group's SIGTERM (1 s) at most.
  assert.ok(elapsed < 10_000, `the launch failed in ${elapsed} ms, not at the first prompt line`);
});
