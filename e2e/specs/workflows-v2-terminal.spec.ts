import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { Session } from "../../src/shared/types.ts";
import { tempDir } from "../../test/temp-root.mjs";
import { api } from "../fixtures/session-control.ts";
import { expect, test } from "../fixtures/test.ts";
import { V2_FAST, allowV2, capturer, publishV2 } from "../fixtures/workflow-v2.ts";

/**
 * A session in a terminal has only its own transcript to say that its turn ended. This is a real
 * pane with a pretend Claude in it, which speaks through the real hooks. No model runs.
 */

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

// A private socket keeps discovery inside this spec's own terminal server.
test.use({ outsideSessions: true, daemonEnv: async ({ daemonEnv }, provide) => {
  const dir = tempDir("workflow-v2-tmux-");
  const tmux = join(dir, "tmux");
  writeFileSync(tmux, `#!/bin/sh\nexec tmux -S ${quote(join(dir, "socket"))} "$@"\n`, { mode: 0o755 });
  try {
    await provide({ ...daemonEnv, ...V2_FAST, MISSION_TMUX_BIN: tmux, MISSION_POLL_MS: "350" });
  } finally {
    spawnSync(tmux, ["kill-server"]);
  }
} });
const capture = capturer("workflows-v2-terminal");

/** One turn, as its hooks report it, and then nothing more. */
const AGENT = `
import { execFileSync } from "node:child_process";
const [hook, transcript_path, port, home] = process.argv.slice(2);
const { PATH, TMUX, TMUX_PANE } = process.env;
for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
  execFileSync(process.execPath, [hook, event], {
    input: JSON.stringify({ hook_event_name: event, session_id: "native-terminal", cwd: process.cwd(), transcript_path, prompt: "Go on." }),
    env: { PATH, TMUX, TMUX_PANE, HOME: home, MISSION_HOME: home, MISSION_PORT: port },
  });
}
process.stdin.resume();
setInterval(() => {}, 1 << 30);
`;

test("a terminal session's turn has ended once its transcript says so, however long its last words are", async ({ dashboard: page, daemon, daemonEnv }) => {
  test.setTimeout(90_000);
  test.skip(spawnSync("tmux", ["-V"]).status !== 0, "requires a real tmux");
  await allowV2(daemon);
  const workflowVersionId = await publishV2(daemon, { name: "Terminal", stages: [[{ name: "Easy judge", marker: "E2E_PASS_VERDICT" }]] });

  const dir = join(daemon.home, "terminal-agent");
  mkdirSync(dir);
  symlinkSync(process.execPath, join(dir, "claude"));
  writeFileSync(join(dir, "agent.mjs"), AGENT);
  const transcript = join(dir, "native-terminal.jsonl");
  const write = (record: object) => appendFileSync(transcript, `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`);
  write({ type: "attachment" });
  execFileSync(daemonEnv.MISSION_TMUX_BIN!, ["new-session", "-d", "-s", "terminal-agent", "-c", daemon.repo, `exec ${[
    join(dir, "claude"), join(dir, "agent.mjs"), resolve("hooks/harness-hook.mjs"), transcript, new URL(daemon.baseURL).port, daemon.home,
  ].map(quote).join(" ")}`]);

  let session: Session | undefined;
  await expect.poll(async () => {
    const all = await api(daemon, "/api/sessions") as Session[];
    session = all.find((one) => one.agentSessionId === "native-terminal" && one.runtime === "terminal");
    return session?.state;
  }, { timeout: 30_000 }).toBe("idle");
  await api(daemon, "/api/workflow-bindings", { workflowVersionId, sessionId: session!.id });

  const noEnd = page.getByText("Mission Control didn't find the end of this session's last turn, so it doesn't submit for it. The session submits, or you do.").first();
  await expect(noEnd).toBeVisible({ timeout: 30_000 });
  await capture(page, page, "no-end");

  // Longer than what is read at first.
  const text = "x".repeat(300 * 1024);
  write({ type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] } });
  await expect(page.getByText("There is nothing to review yet: no changed files, no evidence and no saved plan.").first()).toBeVisible({ timeout: 30_000 });
  await expect(noEnd).toHaveCount(0);
  await capture(page, page, "ended");
});
