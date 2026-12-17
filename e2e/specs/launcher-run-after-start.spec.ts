import { expect, test } from "../fixtures/test.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { api } from "../fixtures/round-limited-run.ts";
import { loadModv2Inbox } from "../fixtures/modv2-inbox.ts";
import { token } from "../fixtures/inbox-pane-stand.ts";
import type { registerSession as RegisterSession } from "../../src/mod/client.ts";
import type { StepFacts, StepFlow } from "../../src/modv2/hooks/launcher-steps.ts";

type Host = Parameters<typeof RegisterSession>[0];
type Registration = Parameters<typeof RegisterSession>[1];

/**
 * What is at stake: the launcher files a task from a Claude Code session that has been open for a
 * while. It always names its session, and the daemon used to refuse that run ("the calling session
 * is not a live Mission Control home session") once the session was more than two minutes old,
 * because terminal sessions are not always bound in the registry. The task must now be filed and
 * attributed to the session.
 *
 * The launcher's own request builder and daemon client run against the real built daemon; the
 * session registers through the same route the launcher re-registers on. No model is called: the
 * run is shelved to the backlog, as the launcher's "backlog" choice does.
 */

const SESSION = "e2e-launcher-old-session";
const PROMPT = "File this from a session that started a while ago";

test("the launcher files a run from a session that registered long ago", async ({ daemon }) => {
  test.setTimeout(120_000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "headless-mode", enabled: true }, "PUT");
  const { postRun, registerSession, openFlow, runRequest } = await loadModv2Inbox();
  const host: Host = {
    fetch: async (path, init) => {
      const response = await fetch(`${daemon.baseURL}${path}`, {
        method: init?.method ?? "GET",
        headers: { "content-type": "application/json", "x-harness-token": token(daemon), "x-harness-surface": "mod" },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      return { status: response.status, text: await response.text() };
    },
  };
  const registration: Registration = {
    sessionId: SESSION, harness: "claude", cwd: daemon.repo, clientVersion: "1.0.0", source: "startup", entrypoint: "cli",
    interactive: true, beforeFirstPrompt: false, launcherDisabled: false,
  };
  await registerSession(host, registration);

  // The session started an hour ago, and the registry never discovered it.
  await daemon.shutdown();
  withDaemonDb(daemon, (db) => {
    db.prepare("UPDATE home_dispatch_sessions SET started_at = ? WHERE session_id = ?").run(Date.now() - 60 * 60_000, SESSION);
  });
  await daemon.restart();
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "headless-mode", enabled: true }, "PUT");

  const facts: StepFacts = {
    choices: { afterWorkApplies: false, afterWork: [], agents: [] },
    repos: { current: { path: daemon.repo, name: "repo", refusal: null, trusted: true }, nearby: [] },
  };
  const flow: StepFlow = { ...openFlow("scout"), at: "prompt", facts };
  const request = runRequest(flow, PROMPT, "backlog", SESSION);
  expect(request?.sessionId).toBe(SESSION);

  const answer = await postRun(host, request!);

  if (answer.kind !== "ok") throw new Error(`the run was refused: ${JSON.stringify(answer)}`);
  expect(answer.value.shelved).toBe(true);
  expect(answer.value.title).not.toBe("");
});
