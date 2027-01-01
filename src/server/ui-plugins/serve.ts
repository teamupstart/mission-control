import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { Context } from "hono";
import { pluginSdkDir } from "../config.ts";
import { hostIsLoopback } from "../loopback.ts";
import { readKeptFile } from "./files.ts";
import type { UiPluginStore } from "./store.ts";

/**
 * Sending a plugin's approved files, and the two helper files every plugin page can use.
 *
 * Each response seals itself. The `sandbox` rule gives the page an origin of its own, so even
 * opened directly in a tab it cannot read the dashboard's storage or call Mission Control. The
 * rest of the policy lets it load only its own approved files and the helper files.
 */

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};
export const PLUGIN_SDK_PATH = "/api/plugins/sdk/v1/";
/** The only files served from the helper folder, whatever else a build leaves there. */
const SDK_FILES: readonly string[] = ["mission-control.js", "mission-control.css"];

/**
 * The address the browser used. The development server stands in front of the daemon and says so;
 * only a loopback name is believed, and anything else falls back to the request's own host, which
 * the daemon already requires to be loopback.
 */
function requestOrigin(c: Context): string {
  const forwarded = c.req.header("x-forwarded-host");
  return `http://${hostIsLoopback(forwarded) ? forwarded : c.req.header("host")}`;
}

/** The policy of one copy's pages. Paths rather than `'self'`, which would also allow every daemon route. */
export function pluginContentPolicy(origin: string, id: string, fingerprint: string): string {
  const sources = `${origin}/api/plugins/${id}/files/${fingerprint}/ ${origin}${PLUGIN_SDK_PATH}`;
  return [
    "default-src 'none'",
    `script-src ${sources}`,
    `style-src ${sources}`,
    `img-src ${sources} data:`,
    `font-src ${sources} data:`,
    `media-src ${sources}`,
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
    "sandbox allow-scripts",
  ].join("; ");
}

function fileHeaders(path: string): Record<string, string> {
  return {
    "Content-Type": TYPES[extname(path).toLowerCase()] ?? "application/octet-stream",
    // A sealed frame's origin is the word `null`. Module scripts and fonts do not load without this.
    "Access-Control-Allow-Origin": "null",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-DNS-Prefetch-Control": "off",
    // Turning a plugin off must also stop a page that is opened again.
    "Cache-Control": "no-store",
  };
}

/** The path after `prefix`, decoded one part at a time, or null when it cannot name a file. */
function pathAfter(c: Context, prefix: string): string | null {
  const { pathname } = new URL(c.req.url);
  if (!pathname.startsWith(prefix)) return null;
  try {
    const parts = pathname.slice(prefix.length).split("/").map(decodeURIComponent);
    return parts.some((part) => part.includes("/")) ? null : parts.join("/");
  } catch {
    return null;
  }
}

const missing = (c: Context) => c.text("Not found", 404, { "Content-Security-Policy": "default-src 'none'; sandbox" });

export async function servePluginFile(c: Context, store: UiPluginStore, id: string, fingerprint: string): Promise<Response> {
  const running = await store.runnable(id);
  if (!running.ok || running.fingerprint !== fingerprint) return missing(c);
  const path = pathAfter(c, `/api/plugins/${id}/files/${fingerprint}/`);
  const file = running.files.find((candidate) => candidate.path === path);
  const data = file && await readKeptFile(running.dir, file);
  if (!data) return missing(c);
  return c.body(new Uint8Array(data), 200, {
    ...fileHeaders(file.path),
    "Content-Security-Policy": pluginContentPolicy(requestOrigin(c), id, fingerprint),
  });
}

export async function servePluginSdk(c: Context): Promise<Response> {
  const name = pathAfter(c, PLUGIN_SDK_PATH);
  if (!name || !SDK_FILES.includes(name)) return missing(c);
  const data = await readFile(join(pluginSdkDir(), name)).catch(() => null);
  return data ? c.body(new Uint8Array(data), 200, fileHeaders(name)) : missing(c);
}
