import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Hono } from "hono";
import type { UiPluginStore } from "../../src/server/ui-plugins/store.ts";
import type { PluginOperationInput, PluginOperationName } from "../../src/shared/plugin-api/v1/operations.ts";
import type { UiPluginActivity, UiPluginOperationReply } from "../../src/shared/ui-plugins.ts";
import { pluginManifestText, writePluginFolder } from "./ui-plugin-folder.ts";

const HOST = "127.0.0.1:7317";
export const DASHBOARD = { host: HOST, origin: `http://${HOST}`, "sec-fetch-site": "same-origin", "content-type": "application/json" };

export interface ApprovedPlugin { id: string; fingerprint: string }

/** A plugin the operator approved, which the store says may run. */
export async function approvedPlugin(store: UiPluginStore, root: string, name = "acme-board", files: Record<string, string> = {}): Promise<ApprovedPlugin> {
  const added = await store.add(writePluginFolder(join(root, name), { "plugin.json": pluginManifestText({ name }), ...files }));
  assert.ok(added.ok, JSON.stringify(added));
  const { fingerprint } = added.plugin.waiting!;
  assert.ok((await store.approve(added.plugin.id, fingerprint)).ok);
  return { id: added.plugin.id, fingerprint };
}

/** What the dashboard sends when the plugin's page asks for a change. */
export async function operate<Name extends PluginOperationName>(
  app: Hono, plugin: ApprovedPlugin, operation: Name, input: PluginOperationInput<Name> | object,
  { requestId = randomUUID(), headers = DASHBOARD, extra = {} }: { requestId?: string; headers?: Record<string, string>; extra?: object } = {},
): Promise<{ status: number; body: UiPluginOperationReply }> {
  const reply = await app.request(`/api/plugins/${plugin.id}/operations`, {
    method: "POST", headers, body: JSON.stringify({ fingerprint: plugin.fingerprint, requestId, operation, input, ...extra }),
  });
  return { status: reply.status, body: await reply.json() as UiPluginOperationReply };
}

export async function activityOf(app: Hono, plugin: ApprovedPlugin): Promise<UiPluginActivity[]> {
  const reply = await app.request(`/api/plugins/${plugin.id}/activity`, { headers: DASHBOARD });
  assert.equal(reply.status, 200);
  return (await reply.json() as { activity: UiPluginActivity[] }).activity;
}
