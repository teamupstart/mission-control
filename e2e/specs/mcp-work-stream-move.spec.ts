import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Task } from "../../src/shared/types.ts";
import { expect, test } from "../fixtures/test.ts";
import { createTask, createWorkStream, enableWorkStreams, setLayout, shootEvidence } from "../fixtures/work-streams.ts";

test("MCP creates a stream and moves a running task on the open dashboard", async ({
  dashboard: page,
  daemon,
}) => {
  await enableWorkStreams(daemon.baseURL);
  await setLayout(daemon.baseURL, "board");
  // The dashboard fixture opens in Console. Load the saved Board layout before testing the live move.
  await page.reload();
  const source = await createWorkStream(daemon.baseURL, "API migration");
  const task = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Review request routing",
    intent: "Review request routing",
    workStreamId: source.id,
    backlog: false,
  });

  async function readTask(): Promise<Task | undefined> {
    const response = await fetch(`${daemon.baseURL}/api/tasks`);
    expect(response.ok).toBe(true);
    const tasks: Task[] = await response.json();
    return tasks.find(candidate => candidate.id === task.id);
  }
  await expect.poll(async () => (await readTask())?.status).toBe("running");
  const sessionId = (await readTask())?.sessionId;
  expect(sessionId).toBeTruthy();

  const card = page.locator(".tile").filter({ hasText: "Review request routing" });
  const streamTag = card.locator(".ws-tag");
  await expect(streamTag).toHaveText("API migration");
  const navigationStart = await page.evaluate(() => performance.timeOrigin);

  const client = new Client({ name: "work-stream-move-browser-proof", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../../dist/mcp/server.mjs", import.meta.url))],
      env: {
        ...process.env,
        MISSION_HOME: daemon.home,
        MISSION_PORT: new URL(daemon.baseURL).port,
        MISSION_API_TOKEN: readFileSync(join(daemon.home, "token"), "utf8").trim(),
      } as Record<string, string>,
      stderr: "pipe",
    }));
    const created = await client.callTool({
      name: "create_work_stream",
      arguments: { name: "Agent Platform", color: "#7b7ef0" },
    });
    expect(created.isError, JSON.stringify(created)).not.toBe(true);
    const [creation] = created.content as { text: string }[];
    const { stream: destination } = JSON.parse(creation!.text);
    expect(destination.name).toBe("Agent Platform");
    const result = await client.callTool({
      name: "move_tasks_to_work_stream",
      arguments: { taskIds: [task.id], workStream: destination.id },
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const [content] = result.content as { text: string }[];
    expect(JSON.parse(content!.text)).toEqual({
      ok: true,
      results: [{ taskId: task.id, status: "moved" }],
    });
    await expect(streamTag).toHaveText("Agent Platform");
    expect(await readTask()).toMatchObject({ status: "running", sessionId });
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(navigationStart);
    await shootEvidence(page, "mcp-move-running-task");
  } finally {
    await client.close();
  }
});
