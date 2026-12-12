/** Real Pi terminal protocol against a deterministic loopback provider. No account is used. */
import { createServer } from "node:http";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [home, cli, ...args] = process.argv.slice(2);
if (!home || !cli) throw new Error("the plan proof needs its isolated fixture home and pinned CLI");
process.argv = [process.execPath, cli, ...args];
if (args.includes("--mode")) {
  // Catalog discovery retains the suite's fixed fake and its exact invocation contract.
  await import("./fake-pi.mjs");
} else {
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = join(home, "pi-agent");
  process.env.PI_OFFLINE = "1";
  // A real model's first reply takes long enough for the daemon's discovery sweep to match this
  // terminal session. This loopback provider answers at once, so an ask sent straight away can
  // reach the daemon first and meet "no matching session", filing nothing. Ask only once the
  // daemon lists this process (a terminal session id is `proc:<tty>:<pid>:<startMs>`).
  const daemonKnowsThisSession = async () => {
    const { baseURL } = JSON.parse(readFileSync(join(home, "pi-plan-daemon.json"), "utf8"));
    for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
      const sessions = await fetch(`${baseURL}/api/sessions`).then(r => r.json()).catch(() => []);
      if (sessions.some(session => session.id.split(":")[2] === String(process.pid))) return;
      await new Promise(done => setTimeout(done, 100));
    }
    throw new Error(`the daemon never listed Pi process ${process.pid}`);
  };
  const provider = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const snapshot = join(home, "pi-plan-payload.json");
    writeFileSync(`${snapshot}.next`, body);
    renameSync(`${snapshot}.next`, snapshot);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const frame = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: "plan-proof", object: "chat.completion.chunk", model: "pi-probe", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    const payload = JSON.parse(body);
    const toolAnswer = payload.messages.findLast(message => message.role === "tool");
    const hasRouting = payload.messages.some(message => message.role === "system"
      && typeof message.content === "string"
      && message.content.includes("use Mission Control's `request_input` MCP tool"));
    if (!toolAnswer && hasRouting && payload.tools?.some(tool => tool.function.name === "request_input")) {
      await daemonKnowsThisSession();
      frame({ role: "assistant", tool_calls: [{
        index: 0, id: "pi-inbox-proof", type: "function", function: {
          name: "request_input",
          arguments: JSON.stringify({
            question: "Which color should the Pi plan use?",
            options: [{ label: "Blue" }, { label: "Green" }],
          }),
        },
      }] }, null);
      frame({}, "tool_calls");
    } else {
      const content = JSON.stringify(toolAnswer?.content ?? "");
      frame({ role: "assistant", content: content.includes("Green")
        ? "Pi received the inbox answer: Green."
        : "Pi did not receive the expected inbox answer." }, null);
      frame({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise(done => provider.listen(0, "127.0.0.1", done));
  const port = provider.address().port;
  const extension = join(home, "pi-plan-provider.js");
  writeFileSync(extension, `export default function(pi) { pi.registerProvider("mission-test", {
    baseUrl: "http://127.0.0.1:${port}/v1", apiKey: "local-proof", api: "openai-completions",
    models: [{ id: "pi-probe", name: "Pi Plan Proof", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }]
  }); }`);
  // Appended flags select only our provider even when the dispatch carries its catalog model.
  // Mission Control passes its verified extension separately on the dispatch argv.
  process.argv.push("--offline", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes", "--no-approve", "-e", extension, "--provider", "mission-test", "--model", "pi-probe");
  // Confirm the isolated setup exists before importing a CLI that can create sessions.
  JSON.parse(readFileSync(join(home, "pi-extension.json"), "utf8"));
  await import(pathToFileURL(cli).href);
}
