import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gitIn } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

test("native Codex receives the inbox rule as developer context without private instructions in argv", { timeout: 45_000 }, async t => {
  const { codexLaunchHooks } = await import("../src/server/harness/codex/launch.ts");
  const root = realpathSync(tempDir("codex-terminal-guidance-"));
  const home = join(root, "codex");
  const cwd = join(root, "project");
  mkdirSync(home);
  mkdirSync(join(cwd, ".codex"), { recursive: true });
  gitIn(cwd, "init", "--quiet");

  const userInstructions = "MISSION_PRIVATE_USER_INSTRUCTIONS_FIXTURE";
  const projectInstructions = "MISSION_PRIVATE_PROJECT_INSTRUCTIONS_FIXTURE";
  writeFileSync(join(cwd, ".codex", "config.toml"), `developer_instructions = "${projectInstructions}"\n`, { mode: 0o600 });
  const hook = fileURLToPath(new URL("../hooks/codex-hook.mjs", import.meta.url));
  const originalHook = process.env.MISSION_CODEX_HOOK;
  process.env.MISSION_CODEX_HOOK = hook;
  t.after(() => {
    if (originalHook === undefined) delete process.env.MISSION_CODEX_HOOK;
    else process.env.MISSION_CODEX_HOOK = originalHook;
  });
  const { args, instrumented } = codexLaunchHooks(true);
  assert.ok(instrumented);
  assert.ok(!args.some(arg => arg.includes(userInstructions) || arg.includes(projectInstructions)));

  const requests: Array<{ input: Array<{ role: string; content?: { text?: string }[] }> }> = [];
  const provider = createServer(async (req, res) => {
    if (req.url !== "/v1/responses") { req.resume(); res.writeHead(404).end(); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const response = { id: "resp-local", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`);
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const port = (provider.address() as AddressInfo).port;
  const bin = fileURLToPath(new URL("../node_modules/@openai/codex/bin/codex.js", import.meta.url));
  try {
    for (const trust of ["untrusted", "trusted"]) {
      const config = [
        `developer_instructions = "${userInstructions}"`,
        'model_provider = "local"',
        "[model_providers.local]",
        'name = "loopback"',
        `base_url = "http://127.0.0.1:${port}/v1"`,
        'wire_api = "responses"',
        "requires_openai_auth = false",
        "[analytics]",
        "enabled = false",
        `[projects.${JSON.stringify(cwd)}]`,
        `trust_level = "${trust}"`,
      ].join("\n");
      writeFileSync(join(home, "config.toml"), config, { mode: 0o600 });
      const child = promisify(execFile)(bin, ["exec", "--ephemeral", ...args, "inspect the fixture"], {
        cwd, env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: home, MISSION_PORT: String(port) },
        timeout: 15_000, signal: t.signal,
      });
      child.child.stdin?.end();
      await child;
      const request = requests.pop();
      assert.ok(request);
      const developer = request.input.filter(message => message.role === "developer")
        .flatMap(message => message.content ?? []).flatMap(content => content.text ? [content.text] : []);
      assert.ok(developer.some(text => text.includes(trust === "trusted" ? projectInstructions : userInstructions)));
      assert.ok(!developer.some(text => text.includes(trust === "trusted" ? userInstructions : projectInstructions)));
      const routing = developer.filter(text => text.includes("including native Plan Mode"));
      assert.equal(routing.length, 1);
      assert.match(routing[0]!, /request_input.*request_plan_decisions.*takes precedence.*request_user_input/);
    }
  } finally {
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
});
