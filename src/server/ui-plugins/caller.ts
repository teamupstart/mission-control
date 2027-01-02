import type { Hono } from "hono";
import { OPERATION_ACTOR_HEADER, OPERATION_ID_HEADER, OPERATION_SURFACE_HEADER } from "@shared/telemetry-ingress.ts";
import type { PluginRef } from "@shared/ui-plugins.ts";

/**
 * Which plugin is behind a request the daemon made to itself.
 *
 * Bound to the exact in-process `Request`, like session control's `delegatedActors`. Only
 * `sendAsPlugin` writes here, after the operations route has checked the plugin, so no header or
 * body from outside can claim one.
 */
const callers = new WeakMap<Request, PluginRef>();

export const pluginCaller = (request: Request): PluginRef | undefined => callers.get(request);

/** Make one request to one of the daemon's own handlers, as the operator using `plugin`. */
export async function sendAsPlugin(
  app: Hono, plugin: PluginRef, requestId: string, method: "POST" | "PUT", path: string, body: unknown,
): Promise<Response> {
  const text = JSON.stringify(body);
  const request = new Request(`http://localhost${path}`, {
    method,
    headers: {
      host: "localhost",
      "content-type": "application/json",
      // Said up front, so a size limit on the way reads it and passes on this same request.
      "content-length": String(Buffer.byteLength(text)),
      [OPERATION_ID_HEADER]: requestId.replaceAll("-", ""),
      [OPERATION_SURFACE_HEADER]: "plugin",
      [OPERATION_ACTOR_HEADER]: "human",
    },
    body: text,
  });
  callers.set(request, plugin);
  try {
    return await app.request(request);
  } finally {
    callers.delete(request);
  }
}
