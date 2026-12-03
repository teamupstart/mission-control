// A raw PTY receives the production paste and Enter. Only the provider's reply is scripted.
import { execFileSync } from "node:child_process";
import { openSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { piBridge, probeFinal, stdioBridge } from "./spoken-reply-probe.mjs";

const [agent, nativeId, path] = process.argv.slice(2);
const fd = openSync(path, "a");
const append = record => writeSync(fd, JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + "\n");
const event = payload => append({ type: "event_msg", payload });
let parent = null;
const write = (role, text) => {
  const id = randomUUID();
  if (agent === "codex") event({ type: role === "user" ? "user_message" : "agent_message", message: text });
  else if (agent === "claude") append({ type: role, uuid: id, parentUuid: parent, message: { role, content: text, stop_reason: role === "assistant" ? "end_turn" : null } });
  else append({ type: "message", id, parentId: parent, message: { role, content: [{ type: "text", text }], stopReason: role === "assistant" ? "stop" : undefined } });
  parent = id;
};
append(agent === "codex" ? { type: "session_meta", payload: { id: nativeId, cwd: process.cwd(), source: "cli" } }
  : { type: "session", version: 3, id: nativeId, cwd: process.cwd() });
const pi = agent === "pi" ? piBridge((await import(join(process.env.MISSION_HOME, "pi-extensions/mission-control.js"))).default, {
  cwd: process.cwd(), sessionManager: { getSessionId: () => nativeId, getSessionFile: () => path },
}) : null;
const connect = pi?.connect ?? stdioBridge({ command: process.execPath, args: [process.env.MISSION_MCP_SERVER] });
async function hook(name, prompt) {
  if (pi) {
    if (name === "SessionStart") await pi.connect();
    else await pi.emit(name === "Stop" ? "agent_settled" : "input", { text: prompt, source: "interactive" });
  } else {
    const script = new URL(agent === "codex" ? "../../hooks/codex-hook.mjs" : "../../hooks/harness-hook.mjs", import.meta.url);
    execFileSync(process.execPath, [fileURLToPath(script), name], {
      input: JSON.stringify({ session_id: nativeId, cwd: process.cwd(), transcript_path: path, prompt }),
    });
  }
}

await hook("SessionStart");
await hook("Stop");
process.stdin.setRawMode(true);
process.stdout.write("\x1b[?2004hReady\r\n› ");
let buffer = "";
let submitting = false;
process.stdin.on("data", async bytes => {
  buffer += bytes.toString();
  if (submitting || !buffer.endsWith("\r") || (buffer.includes("\x1b[200~") && !buffer.includes("\x1b[201~"))) return;
  const text = buffer.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "").trim().replace(/\r\n?/gu, "\n");
  buffer = "";
  if (!text) return;
  submitting = true;
  try {
    const turnId = randomUUID();
    if (agent === "codex") event({ type: "task_started", turn_id: turnId, started_at: Math.floor(Date.now()/1000) });
    write("user", text);
    await hook("UserPromptSubmit", text);
    const final = await probeFinal(text, connect);
    write("assistant", final);
    if (agent === "codex") event({ type: "task_complete", turn_id: turnId, last_agent_message: final, completed_at: Math.floor(Date.now()/1000) });
    await hook("Stop");
    process.stdout.write("The probe passed.\r\n› ");
  } catch (error) { process.stderr.write("Probe failed: " + error.message + "\n"); }
  finally { submitting = false; }
});
