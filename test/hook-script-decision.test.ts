import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tempDir } from "./temp-root.mjs";

/**
 * The terminal hooks exercised as the agents run them, with a subprocess and a local stub
 * daemon. The stub lets the tests check both the forwarded event and the vendor's stdout shape.
 *
 * Why this is worth a subprocess. Everything a hook prints on `UserPromptSubmit` is read by
 * Claude, and anything that is not a decision it understands lands in the model's context - so
 * the failure mode of a stray byte here is not a broken feature, it is every prompt on the
 * machine carrying a line of our JSON. These tests pin the shape and scope of the hook
 * decisions for prompts and edits.
 *
 * The daemon is a stub because the subject is the SCRIPT: what it sends, what it prints, and
 * that it always exits 0. `test/mission-session-closure.test.ts` owns the real route's
 * decision, and `test/hook-bridge-decision.test.ts` owns the transport's fail-open rules.
 */

const home = tempDir("mission-hook-script-");
const HOOK = fileURLToPath(new URL("../hooks/harness-hook.mjs", import.meta.url));

/** Run the hook script against a daemon that answers `reply`, and report what it printed. */
async function runHook(
  event: string,
  reply: { status: number; body?: string },
  { hook = HOOK, payload = { prompt: "keep going" } }: { hook?: string; payload?: Record<string, unknown> } = {},
): Promise<{ stdout: string; stderr: string; code: number; hit: boolean; received: { path?: string; method?: string; body: unknown }[] }> {
  const received: { path?: string; method?: string; body: unknown }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      received.push({ path: req.url, method: req.method, body: JSON.parse(raw) });
      res.writeHead(reply.status, reply.body ? { "content-type": "application/json" } : undefined);
      res.end(reply.body ?? "");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    return await new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        [hook, event],
        {
          timeout: 5_000,
          env: {
            ...process.env,
            MISSION_PORT: String(port),
            MISSION_HOME: home,
            // Cleared: the script declines to POST at all for the daemon's own headless runs.
            MISSION_HEADLESS: "",
          },
        },
        (error, stdout, stderr) => {
          resolve({
            stdout,
            stderr,
            code: error ? (typeof error.code === "number" ? error.code : -1) : 0,
            hit: received.length > 0,
            received,
          });
        },
      );
      child.stdin?.end(JSON.stringify({ session_id: "agent-1", cwd: "/repo", hook_event_name: event, ...payload }));
    });
  } finally {
    server.close();
  }
}

const BLOCK = JSON.stringify({ decision: "block", reason: "This run was concluded." });

test("a refused prompt is printed as the decision Claude reads, and nothing else", async () => {
  const run = await runHook("UserPromptSubmit", { status: 200, body: BLOCK });
  assert.equal(run.hit, true, "the event still reached the daemon");
  assert.deepEqual(JSON.parse(run.stdout), { decision: "block", reason: "This run was concluded." });
  assert.equal(run.code, 0, "a hook never fails the session, even when it refuses a prompt");
});

test("an ordinary prompt prints NOTHING, which is the property the contract rests on", async () => {
  const run = await runHook("UserPromptSubmit", { status: 204 });
  assert.equal(run.hit, true);
  assert.equal(run.stdout, "", "a byte here would be injected into the model's context");
  assert.equal(run.code, 0);
});

test("Claude ignores block replies for unrelated events and pre-tool payloads", async () => {
  for (const event of ["Stop", "PreToolUse", "SessionStart", "Notification"]) {
    const run = await runHook(event, { status: 200, body: BLOCK });
    assert.equal(run.stdout, "", `${event} without an applicable request must not produce a denial`);
    assert.equal(run.code, 0);
  }
});

const refreshReason = "Refresh the Pull Request skill and prepare the edit again.";
const staleEditReply = { status: 200, body: JSON.stringify({ decision: "block", reason: refreshReason }) };
for (const fixture of [
  {
    name: "Codex", agent: "codex", hook: "../hooks/codex-hook.mjs", before: "PreToolUse", after: "PostToolUse",
    tool: "Bash", ordinary: "",
    denied: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: refreshReason } },
  },
  {
    name: "Gemini", agent: "gemini", hook: "../hooks/gemini-hook.mjs", before: "BeforeTool", after: "AfterTool",
    tool: "run_shell_command", ordinary: "{}\n",
    denied: { decision: "deny", reason: refreshReason },
  },
]) {
  test(`${fixture.name} terminal hook forwards PR edit digests and refuses stale edits in its native format`, async () => {
    const hook = fileURLToPath(new URL(fixture.hook, import.meta.url));
    const stale = "a".repeat(64);
    const current = "b".repeat(64);
    const send = (event: string, digest: string | null, reply: { status: number; body?: string }) => runHook(event, reply, {
      hook,
      payload: {
        tool_name: fixture.tool,
        tool_input: {
          command: digest === null
            ? "gh pr view https://github.com/owner/repo/pull/12"
            : `MISSION_PR_WRITING_DIGEST=${digest} gh pr edit https://github.com/owner/repo/pull/12 --body-file description.md`,
        },
      },
    });
    for (const [event, digest, reply, stdout] of [
      [fixture.before, stale, staleEditReply, `${JSON.stringify(fixture.denied)}\n`],
      [fixture.before, current, { status: 204 }, fixture.ordinary],
      [fixture.after, stale, staleEditReply, fixture.ordinary],
      [fixture.before, null, staleEditReply, fixture.ordinary],
    ] as const) {
      const result = await send(event, digest, reply);
      assert.equal(result.code, 0);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout, stdout);
      assert.equal(result.received.length, 1);
      const { method, path, body } = result.received[0]!;
      assert.equal(method, "POST");
      assert.equal(path, `/hooks/${event}`);
      const isEdit = event === fixture.before && digest !== null;
      assert.partialDeepStrictEqual(body, {
        agent: fixture.agent, event, sessionId: "agent-1", cwd: "/repo", toolName: fixture.tool,
        ...(isEdit ? { pullRequestEdit: { writingDigest: digest, targetPullRequest: { repository: "owner/repo", number: 12 } } } : {}),
      });
      assert.equal("pullRequestEdit" in (body as Record<string, unknown>), isEdit);
      assert.equal(JSON.stringify(body).includes("description.md"), false);
    }
  });
}

test("a daemon that is down neither blocks the prompt nor fails the hook", async () => {
  // Nothing is listening on this port: the script must still print nothing and exit 0.
  const run = await new Promise<{ stdout: string; code: number }>((resolve) => {
    const child = execFile(
      process.execPath,
      [HOOK, "UserPromptSubmit"],
      { env: { ...process.env, MISSION_PORT: "1", MISSION_HOME: home, MISSION_HEADLESS: "" } },
      (error, stdout) => resolve({ stdout, code: error && typeof error.code === "number" ? error.code : 0 }),
    );
    child.stdin?.end(JSON.stringify({ session_id: "agent-1", cwd: "/repo", prompt: "keep going" }));
  });
  assert.equal(run.stdout, "");
  assert.equal(run.code, 0);
});

test("a hook a sub-agent raised forwards its agent_id, and the parent's own hook does not invent one", async () => {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      bodies.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const send = (payload: Record<string, unknown>) => new Promise<void>((resolve) => {
    const child = execFile(
      process.execPath,
      [HOOK, "PreToolUse"],
      { env: { ...process.env, MISSION_PORT: String(port), MISSION_HOME: home, MISSION_HEADLESS: "" } },
      () => resolve(),
    );
    child.stdin?.end(JSON.stringify(payload));
  });
  try {
    await send({ session_id: "agent-1", cwd: "/repo", tool_name: "Grep", agent_id: "sub-7", agent_type: "Explore" });
    await send({ session_id: "agent-1", cwd: "/repo", tool_name: "Grep" });
  } finally {
    server.close();
  }
  assert.equal(bodies[0]?.agentId, "sub-7");
  assert.equal("agentId" in (bodies[1] ?? {}), false);
});

process.on("exit", () => rmSync(home, { recursive: true, force: true }));
