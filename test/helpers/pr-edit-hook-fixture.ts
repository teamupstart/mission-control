import assert from "node:assert/strict";
import type { TestContext } from "node:test";

export function prEditHookFixture(t: TestContext, beforeCurrentResponse?: () => Promise<void>) {
  const stale = "a".repeat(64);
  const current = "b".repeat(64);
  const reason = "Refresh the Pull Request skill and prepare the edit again.";
  const command = (digest: string) =>
    `MISSION_PR_WRITING_DIGEST=${digest} gh pr edit https://github.com/owner/repo/pull/12 --body-file description.md`;
  const requests: unknown[] = [];
  // The adapter and command parser are real. Only the daemon response is scripted here.
  t.mock.method(globalThis, "fetch", async (...[input, init]: Parameters<typeof fetch>) => {
    const body = JSON.parse(String(init?.body));
    requests.push({
      path: new URL(String(input)).pathname, method: init?.method,
      agent: body.agent, event: body.event, sessionId: body.sessionId, cwd: body.cwd,
      edit: body.pullRequestEdit,
    });
    if (body.pullRequestEdit?.writingDigest !== current) return Response.json({ decision: "block", reason });
    if (beforeCurrentResponse) await beforeCurrentResponse();
    return new Response(null, { status: 204 });
  });
  return {
    staleCommand: command(stale),
    currentCommand: command(current),
    reason,
    assertRequests(agent: string, sessionId: string, cwd: string) {
      assert.deepEqual(requests, [stale, current].map(writingDigest => ({
        path: "/hooks/PreToolUse", method: "POST", agent, event: "PreToolUse", sessionId, cwd,
        edit: { writingDigest, targetPullRequest: { repository: "owner/repo", number: 12 }, checkOnly: true },
      })));
    },
  };
}
