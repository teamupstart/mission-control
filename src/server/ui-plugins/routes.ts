import type { Context, Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { JSON_UTF8_MAX_BYTES_PER_CHAR } from "@shared/workflow.ts";
import { PLUGINS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { PLUGIN_STORAGE_MAX_BYTES, PluginStorageKeySchema } from "@shared/plugin-api/v1/messages.ts";
import {
  PLUGIN_CHANGES_PER_MINUTE, PLUGIN_OPERATIONS, type PluginOperationInput, type PluginRefusalCode,
} from "@shared/plugin-api/v1/operations.ts";
import {
  AddUiPluginSchema, ApproveUiPluginSchema, RunUiPluginOperationSchema, SetUiPluginEnabledSchema, SetUiPluginStorageSchema, UI_PLUGIN_SERVICE_APPROVAL,
  UI_PLUGIN_STORAGE_FULL, UiPluginFingerprintSchema, UiPluginIdSchema, type UiPluginActivityReply, type UiPluginOperationReply, type UiPluginsReply,
} from "@shared/ui-plugins.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import { loopbackOriginOnly } from "../loopback.ts";
import { expandHome } from "../repo-index-config.ts";
import { uiPluginApproval, type AuthorizeUiPluginApproval } from "../session-control-authorization.ts";
import { isOperatorDashboardRequest } from "../session-control.ts";
import { PluginActivity, type PluginOutcome } from "./activity.ts";
import { sendAsPlugin } from "./caller.ts";
import { operationTarget, runOperation, type PluginOperationContext } from "./operations.ts";
import { servePluginFile, servePluginSdk } from "./serve.ts";
import { deletePluginStorage, readPluginStorage, writePluginStorage } from "./storage.ts";
import { uiPluginStore, type UiPluginRefusal, type UiPluginStore } from "./store.ts";

export interface UiPluginRouteDeps {
  /** Whether a request carries this machine's token, as `mctl` and every agent does. */
  authed: (c: Context) => boolean;
  /** Ask the desktop app whether the operator just clicked Approve. Defaults to its private channel. */
  authorize?: AuthorizeUiPluginApproval;
  store?: UiPluginStore;
  activity?: PluginActivity;
  /** The questions and names an operation reads. Without them a plugin can still run, and change nothing. */
  operations?: Pick<PluginOperationContext, "review" | "names">;
}

/**
 * The plugin routes, all behind the `plugins` flag: with it off each answers 404 before its
 * handler runs.
 *
 * - `GET /api/plugins` returns `{ plugins, approval }`, checking the approved copies first.
 * - `POST /api/plugins` copies the plugin in a folder and leaves it waiting.
 * - `POST /api/plugins/:id/approve` approves one exact waiting copy. Besides coming from the
 *   dashboard it must spend one real click, which the desktop app confirms over its private
 *   channel, for this request, plugin and fingerprint.
 * - `PUT /api/plugins/:id/enabled` and `DELETE /api/plugins/:id` turn a plugin on or off, and remove it.
 * - `GET /api/plugins/:id/files/:fingerprint/*` sends one approved file of a plugin that may run,
 *   and `GET /api/plugins/sdk/v1/*` the helper script and stylesheet. Neither needs the dashboard:
 *   a sealed frame has no origin to show, and what they send is sealed wherever it is opened.
 * - `/api/plugins/:id/storage/:key` reads, writes and deletes what a plugin keeps for itself. The
 *   dashboard calls it for the plugin, which cannot make requests of its own.
 * - `POST /api/plugins/:id/operations` makes one change for a plugin, through the handler the
 *   dashboard's own button uses, and `GET /api/plugins/:id/activity` lists what it did.
 * - `POST /mcp/plugins` is the one an agent can use, through `mctl plugin add`. It can only add.
 */
export function registerUiPluginRoutes(app: Hono, deps: UiPluginRouteDeps): void {
  const feature = requireFeature(PLUGINS_FLAG_ID);
  const store = deps.store ?? uiPluginStore();
  const authorize = deps.authorize ?? uiPluginApproval();
  // Only the desktop app gives a daemon this channel. The background service has none yet.
  const approval = deps.authorize || process.parentPort ? "app" : "none";

  const operator: MiddlewareHandler = async (c, next) => {
    if (loopbackOriginOnly(c) && isOperatorDashboardRequest(c)) return next();
    return c.json({ error: "Only the Mission Control dashboard can change plugins." }, 403);
  };
  const refused = (c: Context, refusal: UiPluginRefusal) =>
    c.json({ error: refusal.problems.join(" "), problems: refusal.problems }, refusal.status);
  const notFound = (c: Context) => refused(c, { ok: false, status: 404, problems: ["This plugin is no longer in Mission Control."] });

  app.get("/api/plugins", feature, async (c) => {
    await store.refresh();
    return c.json({ plugins: store.list(), approval } satisfies UiPluginsReply);
  });

  app.post("/api/plugins", feature, operator, async (c) => {
    const parsed = await parseBody(c, AddUiPluginSchema);
    if (!parsed.ok) return parsed.res;
    const added = await store.add(expandHome(parsed.data.path));
    return added.ok ? c.json({ plugin: added.plugin, waiting: added.waiting }) : refused(c, added);
  });

  app.post("/api/plugins/:id/approve", feature, operator, async (c) => {
    const parsed = await parseBody(c, ApproveUiPluginSchema);
    if (!parsed.ok) return parsed.res;
    const id = UiPluginIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return notFound(c);
    if (approval === "none") return c.json({ code: "plugin_approval_channel_unavailable", error: UI_PLUGIN_SERVICE_APPROVAL }, 409);
    const { requestId, fingerprint } = parsed.data;
    // What is asked for is checked first, so an approval that cannot succeed does not spend the click.
    const refusal = store.approvalRefusal(id.data, fingerprint);
    if (refusal) return refused(c, refusal);
    if (!await authorize({ requestId, pluginId: id.data, fingerprint })) {
      return c.json({ error: "The desktop app could not confirm your click. Choose Approve again." }, 403);
    }
    const approved = await store.approve(id.data, fingerprint);
    return approved.ok ? c.json({ plugin: approved.plugin }) : refused(c, approved);
  });

  app.put("/api/plugins/:id/enabled", feature, operator, async (c) => {
    const parsed = await parseBody(c, SetUiPluginEnabledSchema);
    if (!parsed.ok) return parsed.res;
    const id = UiPluginIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return notFound(c);
    const changed = await store.setEnabled(id.data, parsed.data.enabled);
    return changed.ok ? c.json({ plugin: changed.plugin }) : refused(c, changed);
  });

  app.delete("/api/plugins/:id", feature, operator, async (c) => {
    const id = UiPluginIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return notFound(c);
    const removed = await store.remove(id.data);
    return removed.ok ? c.json({ ok: true }) : refused(c, removed);
  });

  app.get("/api/plugins/sdk/v1/*", feature, servePluginSdk);

  app.get("/api/plugins/:id/files/:fingerprint/*", feature, async (c) => {
    const id = UiPluginIdSchema.safeParse(c.req.param("id"));
    const fingerprint = UiPluginFingerprintSchema.safeParse(c.req.param("fingerprint"));
    return id.success && fingerprint.success ? servePluginFile(c, store, id.data, fingerprint.data) : c.notFound();
  });

  /** The plugin and name a storage request is for, once the plugin is one that may run. */
  const storage = async (c: Context): Promise<{ id: string; key: string } | Response> => {
    const id = UiPluginIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return notFound(c);
    const key = PluginStorageKeySchema.safeParse(c.req.param("key"));
    if (!key.success) return c.json({ error: "This is not a name a plugin can use." }, 400);
    const running = await store.runnable(id.data);
    if (running.ok) return { id: id.data, key: key.data };
    return running.reason === "unknown" ? notFound(c) : c.json({ error: "This plugin is not running." }, 409);
  };

  app.get("/api/plugins/:id/storage/:key", feature, operator, async (c) => {
    const asked = await storage(c);
    return asked instanceof Response ? asked : c.json({ value: readPluginStorage(asked.id, asked.key) });
  });

  // Six bytes for one is the most JSON can add, so this refuses nothing that would have fitted.
  const storageBody = bodyLimit({ maxSize: PLUGIN_STORAGE_MAX_BYTES * JSON_UTF8_MAX_BYTES_PER_CHAR + 1024, onError: (c) => c.json({ error: UI_PLUGIN_STORAGE_FULL }, 413) });
  app.put("/api/plugins/:id/storage/:key", feature, operator, storageBody, async (c) => {
    const parsed = await parseBody(c, SetUiPluginStorageSchema);
    if (!parsed.ok) return parsed.res;
    const asked = await storage(c);
    if (asked instanceof Response) return asked;
    return writePluginStorage(asked.id, asked.key, parsed.data.value) ? c.json({ ok: true }) : c.json({ error: UI_PLUGIN_STORAGE_FULL }, 413);
  });

  app.delete("/api/plugins/:id/storage/:key", feature, operator, async (c) => {
    const asked = await storage(c);
    if (asked instanceof Response) return asked;
    deletePluginStorage(asked.id, asked.key);
    return c.json({ ok: true });
  });

  const activity = deps.activity ?? new PluginActivity();
  app.post("/api/plugins/:id/operations", feature, operator, async (c) => {
    const refuse = (status: 400 | 404 | 409 | 429, code: PluginRefusalCode, error: string) =>
      c.json({ ok: false, code, error } satisfies UiPluginOperationReply, status);
    const parsed = await parseBody(c, RunUiPluginOperationSchema);
    if (!parsed.ok) return refuse(400, "input", parsed.error);
    const id = UiPluginIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return refuse(404, "not-running", "This plugin is no longer in Mission Control.");
    const { fingerprint, requestId, operation } = parsed.data;
    const answer = ({ status, reply }: PluginOutcome): Response => Response.json(reply, { status });
    // Asked first, and again after the wait below. A change already made, or being made, answers
    // the same whatever became of the plugin since, and is never made again.
    const before = activity.earlier(id.data, requestId);
    if (before) return answer(await before);
    const running = await store.runnable(id.data);
    if (!running.ok) return refuse(running.reason === "unknown" ? 404 : 409, "not-running", "This plugin is not running.");
    if (running.fingerprint !== fingerprint) return refuse(409, "replaced", "A newer version of this plugin is running. Open its page again.");
    const input = PLUGIN_OPERATIONS[operation].input.safeParse(parsed.data.input);
    if (!input.success) return refuse(400, "input", `"${operation}" was called with something it does not accept.`);
    // Checking the files took a moment, and a retry may have arrived in it. Nothing is awaited from
    // here until `run` has written its row, so two with one request id cannot both go on.
    const meanwhile = activity.earlier(id.data, requestId);
    if (meanwhile) return answer(await meanwhile);
    if (!deps.operations) return refuse(409, "refused", "Mission Control cannot do this now.");
    if (activity.overLimit(id.data)) {
      return refuse(429, "limit", `A plugin can make ${PLUGIN_CHANGES_PER_MINUTE} changes a minute, and this one has. Try again in a moment.`);
    }
    const plugin = { id: id.data, name: running.manifest.displayName };
    const context: PluginOperationContext = {
      ...deps.operations, requestId,
      send: (method, path, body) => sendAsPlugin(app, plugin, requestId, method, path, body),
    };
    const change = input.data as PluginOperationInput<typeof operation>;
    return answer(await activity.run(id.data, requestId, operation, operationTarget(operation, change, context),
      () => runOperation(operation, change, context)));
  });

  app.get("/api/plugins/:id/activity", feature, operator, (c) => {
    const id = UiPluginIdSchema.safeParse(c.req.param("id"));
    return id.success ? c.json({ activity: activity.list(id.data) } satisfies UiPluginActivityReply) : notFound(c);
  });

  // An agent can put a plugin in front of the operator. Approving it is not something a token can do.
  app.post("/mcp/plugins", feature, async (c) => {
    if (!deps.authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, AddUiPluginSchema);
    if (!parsed.ok) return parsed.res;
    const added = await store.add(expandHome(parsed.data.path));
    return added.ok ? c.json({ plugin: added.plugin, waiting: added.waiting }) : refused(c, added);
  });
}
