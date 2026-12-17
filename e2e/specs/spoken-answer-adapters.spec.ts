import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { tempDir } from "../../test/temp-root.mjs";
import { expect } from "../fixtures/test.ts";
import { beSpeaker, enableVoice } from "../fixtures/voice.ts";
import { test } from "../fixtures/voice-replies.ts";
import type { Session } from "../../src/shared/types.ts";

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
// A private socket keeps discovery and pane writes inside this fixture's terminal server.
test.use({ outsideSessions: true, daemonEnv: async ({ daemonEnv }, provide) => {
  const dir = tempDir("spoken-adapter-tmux-");
  const tmux = join(dir, "tmux");
  writeFileSync(tmux, "#!/bin/sh\nexec tmux -S " + quote(join(dir, "socket")) + ' "$@"\n', { mode: 0o755 });
  try {
    await provide({ ...daemonEnv, MISSION_TMUX_BIN: tmux, MISSION_POLL_MS: "350", MISSION_PI_EXTENSION: resolve("dist/pi-integration/extension.js"),
      MC_E2E_SPOKEN_PI_EXTENSION: "installed", MISSION_MCP_SERVER: resolve("dist/mcp/server.mjs") });
  } finally { spawnSync(tmux, ["kill-server"]); }
} });

for (const agent of ["claude", "codex", "pi"] as const) for (const runtime of ["sdk", "terminal"] as const) {
  test(`${agent} ${runtime} binds a signed tool retry across bridge reconnect to the delivered native final`, async ({ daemon, daemonEnv, request }) => {
    test.setTimeout(90_000);
    test.skip(runtime === "terminal" && spawnSync("tmux", ["-V"]).status !== 0, "requires a real tmux PTY");
    const api = (path: string) => daemon.baseURL + path;
    // Request markers require a playable voice. Use the fixture model and supervised player.
    await enableVoice(daemon);
    const download = await request.post(api("/api/voice/speech/model/download"));
    expect(download.status(), await download.text()).toBe(202);
    await expect.poll(async () => (await (await request.get(api("/api/voice/mute"))).json()).state.speech.model.status,
      { timeout: 30_000 }).toBe("ready");
    if (agent === "pi") {
      const installed = await request.post(api("/api/setup/install"), { data: { id: "pi-integration" } });
      expect(installed.ok(), await installed.text()).toBe(true);
    }
    if (runtime === "sdk") {
      const configured = await request.put(api("/api/harnesses/config"), { data: { sessionRuntime: { [agent]: "sdk" } } });
      expect(configured.ok(), await configured.text()).toBe(true);
    }
    const name = "spoken-" + agent + "-" + randomUUID();
    const tmux = daemonEnv.MISSION_TMUX_BIN!;
    const sessions = async () => (await (await request.get(api("/api/sessions"))).json()) as Session[];
    let sessionId = "";
    let taskId = "";
    const speaker = await beSpeaker(daemon);
    try {
      if (runtime === "sdk") {
        const task = await request.post(api("/api/tasks"), { data: { kind: "ship", agent, title: name,
          workflowId: null, ...(agent === "pi" && { model: "openai/gpt-5.6-sol" }), intent: "Fix CI for this spoken adapter probe", repoRoot: daemon.repo } });
        expect(task.ok(), await task.text()).toBe(true);
        taskId = (await task.json()).id;
      } else {
        const dir = join(daemon.home, name);
        mkdirSync(dir);
        const bin = join(dir, agent);
        symlinkSync(process.execPath, bin);
        const native = randomUUID();
        const env = { HOME: dir, MISSION_HOME: daemon.home, MISSION_PORT: new URL(daemon.baseURL).port,
          MISSION_API_TOKEN_FILE: join(daemon.home, "token"), TMPDIR: process.env.TMPDIR!,
          MISSION_MCP_SERVER: daemonEnv.MISSION_MCP_SERVER! };
        const command = ["env", "-u", "MISSION_SCOUT_SESSION_LOCATOR", ...Object.entries(env).map(([k,v]) => k + "=" + v),
          bin, resolve("e2e/fixtures/spoken-reply-terminal.mjs"), agent, native, join(dir, "rollout-" + native + ".jsonl")];
        execFileSync(tmux, ["new-session", "-d", "-s", name, "-c", dir, "exec " + command.map(quote).join(" ") + " 2>" + quote(join(dir, "fixture-errors"))]);
      }
      await expect.poll(async () => {
        const session = (await sessions()).find(s => taskId ? s.task?.id === taskId : s.name === name);
        if (session?.agentSessionId && session.runtime === runtime) sessionId = session.id;
        return sessionId;
      }, { timeout: 30_000 }).not.toBe("");
      const checked = async (kind: string, count: number) => {
        await expect.poll(() => withDaemonDb(daemon, db => db.prepare(`SELECT count(*) AS n FROM operator_request_deliveries
          WHERE session_id = ? AND reply_kind = ? AND staged_at IS NOT NULL AND final_record_id IS NOT NULL
          AND caller_identity IS NOT NULL AND answer_policy IS NULL`).get(sessionId, kind))?.n, { timeout: 25_000 }).toBe(count);
      };
      const send = async (text: string) => {
        const sent = await request.post(api("/api/sessions/" + encodeURIComponent(sessionId) + "/inject"), { data: { text, submit: true } });
        expect(sent.ok(), await sent.text()).toBe(true);
        return (await sent.json()).pendingTurn;
      };
      if (runtime === "terminal") await send("Fix CI for this spoken adapter probe");
      await checked("work", 1);
      if (agent === "codex" && runtime === "sdk") {
        expect(withDaemonDb(daemon, db => db.prepare("SELECT receipt FROM operator_request_deliveries WHERE session_id = ? AND reply_kind = 'work'").get(sessionId))?.receipt).toBeNull();
      }
      if (runtime === "sdk") {
        await send("Wait for the probe steer SLOWLY");
        await expect.poll(async () => (await sessions()).find(s => s.id === sessionId)?.state).toBe("working");
      }
      const question = await send("Did the probe pass? This is a spoken adapter probe.");
      if (runtime === "sdk") {
        const steer = await request.post(api(`/api/sessions/${encodeURIComponent(sessionId)}/pending-turns/${question.id}/deliver`),
          { data: { action: "steer", revision: question.revision } });
        expect(steer.ok(), await steer.text()).toBe(true);
      }
      await checked("information", 1);
      if (runtime === "terminal") {
        const native = readFileSync(join(daemon.home, name, readdirSync(join(daemon.home, name)).find(file => file.endsWith(".jsonl"))!), "utf8");
        expect(native).toContain("The probe passed.");
        expect(native).not.toContain("[mission-control:final receipt=");
        expect(withDaemonDb(daemon, db => db.prepare("SELECT receipt FROM operator_request_deliveries WHERE request_id = ?").get(question.id))?.receipt).toBeNull();
      }
      if (agent === "codex" && runtime === "sdk") {
        expect(withDaemonDb(daemon, db => db.prepare("SELECT receipt FROM operator_request_deliveries WHERE request_id = ?").get(question.id))?.receipt).toEqual(expect.any(String));
      }
      expect(withDaemonDb(daemon, db => db.prepare("SELECT reply_kind FROM operator_request_deliveries WHERE request_id = ? AND final_record_id IS NOT NULL").get(question.id))?.reply_kind).toBe("information");
    } catch (error) {
      const errors = join(daemon.home, name, "fixture-errors");
      if (existsSync(errors)) console.log(readFileSync(errors, "utf8").slice(-1200));
      if (taskId) console.log(withDaemonDb(daemon, db => db.prepare("SELECT status, error FROM tasks WHERE id = ?").get(taskId)), readdirSync(daemon.recordDir).filter(s => /pi|runtime|project|trust/.test(s)).slice(-15));
      if (runtime === "terminal") console.log(spawnSync(tmux, ["capture-pane", "-p", "-t", name], { encoding: "utf8" }).stdout);
      else if (sessionId) {
        const session = (await sessions()).find(s => s.id === sessionId);
        console.log("SDK session", session?.state, session?.agentSessionId);
        if (session?.transcriptPath && existsSync(session.transcriptPath)) console.log(readFileSync(session.transcriptPath, "utf8").match(/Probe failed:[^"\n]{0,180}/g));
      }
      console.log(withDaemonDb(daemon, db => db.prepare("SELECT reply_kind, request_seen, final_record_id, caller_identity IS NOT NULL AS identified FROM operator_request_deliveries WHERE session_id = ?").all(sessionId)));
      throw error;
    } finally {
      if (runtime === "terminal") spawnSync(tmux, ["kill-session", "-t", name]);
      await speaker.exit();
    }
  });
}
