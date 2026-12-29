import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { pullRequestEdit } from "../../src/shared/pr-command.mjs";
import type { Registry } from "../../src/server/registry.ts";
import type { WorkflowManager } from "../../src/server/workflows/manager.ts";

/** Real HTTP and MCP, with a stateful GitHub subprocess fixture and no model or GitHub calls. */
export async function prCreationFixture(registry: Registry, home: string, options: {
  port?: number;
  workflows?: WorkflowManager;
} = {}) {
  // Import after the caller establishes its isolated test home.
  const { daemonAgentCapabilitiesRoot } = await import("../../src/shared/harness-runtime.mjs");
  const { ReviewManager } = await import("../../src/server/reviews.ts");
  const { QueueManager } = await import("../../src/server/queue.ts");
  const { buildApp } = await import("../../src/server/routes.ts");
  const { ensureToken } = await import("../../src/server/auth.ts");
  const { TaskManager } = await import("./task-manager-fixture.ts");
  const tasks = new TaskManager(registry);
  const app = buildApp({ registry, tasks, reviews: new ReviewManager(registry), queues: new QueueManager(registry), workflows: options.workflows });
  const token = ensureToken();
  const operations: Array<{ kind: "policy"; alwaysDraftPr: boolean } | { kind: "gh"; args: string[] }> = [];
  const server = serve({ hostname: "127.0.0.1", port: options.port ?? 0, fetch: async (request) => {
    const response = await app.fetch(request);
    if (new URL(request.url).pathname === "/api/skills/pull-request-policy" && response.ok) {
      operations.push({ kind: "policy", ...await response.clone().json() });
    }
    return response;
  } });
  await new Promise<void>((resolve) => server.listening ? resolve() : server.once("listening", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const clients: Client[] = [];
  const connect = async (locator = "") => {
    const client = new Client({ name: "pr-creation-integration", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--import", "tsx", fileURLToPath(new URL("../../src/mcp/server.ts", import.meta.url))],
      env: { ...process.env, MISSION_HOME: home, MISSION_PORT: String(address.port), MISSION_API_TOKEN: token,
        MISSION_AGENT_CAPABILITIES_DIR: daemonAgentCapabilitiesRoot(),
        MISSION_SCOUT_SESSION_LOCATOR: locator } as Record<string, string>,
      stderr: "pipe",
    }));
    return client;
  };
  const close = async () => {
    await Promise.all(clients.map(client => client.close()));
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await tasks.stop();
  };
  let policyClient: Client | undefined;
  return {
    connect,
    operations,
    get reads() {
      return operations.flatMap(operation => operation.kind === "policy" ? [{ alwaysDraftPr: operation.alwaysDraftPr }] : []);
    },
    get commands() {
      return operations.flatMap(operation => operation.kind === "gh" ? [operation.args] : []);
    },
    async setWriting(markdown: string | null) {
      const path = "/api/skills/pull-request-writing";
      const headers = { host: "127.0.0.1", "content-type": "application/json" };
      const before = await app.request(path, { headers });
      assert.equal(before.status, 200, await before.clone().text());
      const { revision } = await before.json();
      const saved = await app.request(path, {
        method: "PUT", headers, body: JSON.stringify({ expectedRevision: revision, markdown }),
      });
      assert.equal(saved.status, 200, await saved.clone().text());
    },
    async setPolicy(alwaysDraftPr: boolean) {
      const response = await app.request("/api/skills/config", { method: "PUT",
        headers: { host: "127.0.0.1", "content-type": "application/json", "x-harness-token": token },
        body: JSON.stringify({ alwaysDraftPr }),
      });
      assert.equal(response.status, 200, await response.clone().text());
    },
    async readPolicy(name = "get_pull_request_policy", caller?: Client, repoSlot?: string): Promise<{ alwaysDraftPr: boolean }> {
      const client = caller ?? (policyClient ??= await connect());
      const result = await client.callTool({ name, arguments: repoSlot ? { repoSlot } : {} });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    },
    async checkEdit(sessionId: string, cwd: string, command: string) {
      // Assert the daemon decision itself. The terminal bridge deliberately treats a
      // timeout as permission to proceed, which cannot prove an edit was authorized.
      const edit = pullRequestEdit(command);
      assert.ok(edit);
      const response = await fetch(`http://127.0.0.1:${address.port}/hooks/PreToolUse`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-harness-token": token },
        body: JSON.stringify({
          agent: "claude", event: "PreToolUse", sessionId, cwd, env: {}, ts: Date.now(),
          toolName: "Bash", pullRequestEdit: edit,
        }),
      });
      if (response.status === 204) return null;
      assert.equal(response.status, 200, await response.clone().text());
      const decision = await response.json();
      assert.equal(decision.decision, "block");
      return decision;
    },
    async gh(args: string[]): Promise<string> {
      operations.push({ kind: "gh", args });
      const { stdout } = await promisify(execFile)(process.execPath, [
        fileURLToPath(new URL("../fixtures/draft-pr-gh.mjs", import.meta.url)), ...args,
      ], { env: { ...process.env, DRAFT_PR_FIXTURE_STORE: join(home, "created-prs.json") } });
      return stdout.trim();
    },
    close,
  };
}
