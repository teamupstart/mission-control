import assert from "node:assert/strict";
import test from "node:test";
import {
  claudeProviderFailure,
  isProviderCapacityMessage,
  isTokenExhaustion,
  isUsageExhaustion,
  ProviderFailure,
} from "../src/server/llm/provider-failure.ts";

test("usage exhaustion is the account half of token exhaustion, read from one phrase list", () => {
  const usage = [
    "You've hit your usage limit · resets 3pm",
    "You've hit your weekly limit · resets Dec 17 at 3am (America/New_York)",
    "You've hit your limit · resets 3pm",
    "Claude AI usage limit reached|1760000000",
    "5-hour limit reached ∙ resets 11pm",
    "Weekly limit reached",
    "You're out of extra usage",
    "Your organization has reached its spend limit",
    "You exceeded your current quota, please check your plan and billing details.",
    "insufficient_quota",
  ];
  for (const message of usage) {
    assert.equal(isUsageExhaustion(message), true, message);
    assert.equal(isTokenExhaustion(message), true, `${message} also fails a one-shot call`);
    assert.equal(new ProviderFailure(message).kind, "token_exhausted", message);
  }
  const context = ["prompt is too long", "This model's maximum context length was exceeded", "prompt_too_long"];
  for (const message of context) {
    assert.equal(isTokenExhaustion(message), true, message);
    assert.equal(isUsageExhaustion(message), false, `${message} is one conversation's problem, not the account's`);
  }
  assert.equal(isUsageExhaustion("Usage limit reached", "prompt_too_long"), false, "a context code wins over the wording");
  assert.equal(isTokenExhaustion("request rejected", "budget_exhausted"), true);
  assert.equal(isUsageExhaustion("request rejected", "budget_exhausted"), true);
  // The API's capacity notice names the usage limit only to say it is not the cause.
  const capacity = "We are temporarily limiting requests (not your usage limit)";
  assert.equal(isUsageExhaustion(capacity), false);
  assert.equal(isTokenExhaustion(capacity), false);
  assert.equal(isProviderCapacityMessage(capacity), true);
});

test("only explicit token exhaustion bypasses provider backoff", () => {
  assert.equal(new ProviderFailure("rate limit exceeded", "api_error").kind, "retryable");
  assert.equal(new ProviderFailure("provider unavailable", "api_error").kind, "retryable");
  assert.equal(new ProviderFailure("request rejected", "prompt_too_long").kind, "token_exhausted");
  assert.equal(isTokenExhaustion("prompt exceeds model token limit"), true);
  assert.equal(isTokenExhaustion("This model's maximum context length was exceeded"), true);
  assert.equal(isTokenExhaustion("HTTP 429 from provider"), false);
});

test("ProviderFailure.message redacts bearer values and standalone provider keys", () => {
  const providerKey = "sk-ant-" + "x".repeat(24);
  const failure = new ProviderFailure(`401 Unauthorized: Bearer opaque-fixture-value, rejected key ${providerKey}`);
  assert.equal(failure.message, "401 Unauthorized: Bearer [redacted], rejected key [redacted]");
});

test("token exhaustion after the retained diagnostic boundary still blocks immediately", () => {
  const failure = new ProviderFailure(`${"provider detail ".repeat(24)}prompt exceeds model token limit`);
  assert.equal(failure.message.length, 300);
  assert.equal(failure.kind, "token_exhausted");
});

test("Claude result frames establish provider origin; local failures do not", () => {
  assert.equal(claudeProviderFailure({ type: "result", is_error: true, terminal_reason: "api_error" })?.kind, "retryable");
  assert.equal(claudeProviderFailure({ type: "result", is_error: true, terminal_reason: "prompt_too_long" })?.kind, "token_exhausted");
  assert.equal(claudeProviderFailure({ type: "result", is_error: true, terminal_reason: "api_error", errors: ["Usage limit reached for this account"] })?.kind, "token_exhausted");
  const authentication = claudeProviderFailure({ type: "result", is_error: true, terminal_reason: "api_error",
    result: "Not logged in", errors: ["Request rejected"] });
  assert.equal(authentication?.kind, "authentication");
  assert.match(authentication.message, /Not logged in; Request rejected/);
  // An expired login closes the turn as an `api_error` whose text says it could not authenticate.
  const expired = claudeProviderFailure({ type: "result", subtype: "success", is_error: true, terminal_reason: "api_error",
    result: "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again" });
  assert.equal(expired?.kind, "authentication");
  assert.equal(claudeProviderFailure({ type: "result", is_error: true, errors: ["Usage limit reached for this account"] }), null);
  assert.equal(claudeProviderFailure({ type: "result", is_error: true, terminal_reason: "tool_error" }), null);
  assert.equal(claudeProviderFailure({ type: "result", is_error: true, terminal_reason: "tool_error", errors: ["prompt exceeds model token limit"] }), null);
  assert.equal(claudeProviderFailure({ type: "system", is_error: true, terminal_reason: "api_error" }), null);
});

test("capacity wording from each harness is recognized, and account limits are not", () => {
  for (const message of [
    "Selected model is at capacity. Please try a different model.",
    "API Error: Repeated 529 Overloaded errors. The API is at capacity - this is usually temporary.",
    "Opus is experiencing high load, please use /model to switch to Sonnet",
    'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    "Server is temporarily limiting requests (not your usage limit)",
    "RESOURCE_EXHAUSTED: model is overloaded, try again shortly",
  ]) {
    assert.equal(isProviderCapacityMessage(message), true, message);
  }
  for (const message of [
    "You've hit your usage limit. Upgrade or try again later.",
    "usage_limit_reached",
    "HTTP 429 from provider",
    "Invalid API key",
    "prompt is too long",
    "RESOURCE_EXHAUSTED: Quota exceeded for quota metric 'generativelanguage.googleapis.com/generate_content_free_tier_requests'",
    "RESOURCE_EXHAUSTED: Quota exceeded for metric 'generativelanguage.googleapis.com/generate_content_free_tier_requests'",
    "RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details.",
    "RESOURCE_EXHAUSTED: daily quota limit reached",
  ]) {
    assert.equal(isProviderCapacityMessage(message), false, message);
  }
});

test("Gemini authentication, persistent quota, and transient per-minute rate limits classify cleanly", () => {
  assert.equal(new ProviderFailure("API_KEY_INVALID: API key not valid").kind, "authentication");
  assert.equal(new ProviderFailure("UNAUTHENTICATED: request missing valid credentials").kind, "authentication");
  assert.equal(new ProviderFailure("auth error", "API_KEY_INVALID").kind, "authentication");
  assert.equal(isTokenExhaustion("The input token count (1200000) exceeds the maximum number of tokens allowed (1048576)."), true);
  assert.equal(isTokenExhaustion("You exceeded your current quota, please check your plan and billing details."), true);
  assert.equal(isTokenExhaustion("RESOURCE_EXHAUSTED: daily quota limit reached"), true);
  assert.equal(isTokenExhaustion("RESOURCE_EXHAUSTED: billing limit reached"), true);

  // Per-minute RPM/TPM quota metric errors are transient and must stay retryable rather than
  // immediately blocking as token exhaustion or masquerading as model overload capacity.
  for (const transient of [
    "Quota exceeded for quota metric 'requests'",
    "Quota exceeded for metric 'generativelanguage.googleapis.com/generate_content_free_tier_requests'",
    "RESOURCE_EXHAUSTED: Quota exceeded for quota metric 'Generate Content API requests per minute'",
  ]) {
    assert.equal(isTokenExhaustion(transient), false, transient);
    assert.equal(new ProviderFailure(transient).kind, "retryable", transient);
    assert.equal(isProviderCapacityMessage(transient), false, transient);
  }
});
