import {
  GUIDANCE_LIMITS, GuidanceCatalogDiscoverySchema, GuidanceCatalogPageSchema, inconsistentCatalogPages,
  type GuidanceCatalogDiscovery, type GuidanceCatalogPage, type GuidanceCatalogRelease, type GuidanceMatchingSetting,
} from "@shared/guidance-matching.ts";
import type { TransportReply } from "../transports/types.ts";

/**
 * Reads a guidance catalog the way a setup review needs it: discovery, then every page of one
 * release, pinned to that release and its digest, or nothing at all. It speaks only through
 * `call`, which setup binds to the opted-in selector's own connection, so sign-in, egress rules,
 * reply caps and scrubbing are the selector's. Nothing here names a server, a tool or a catalog:
 * the tool names come from the manifest and the catalog's name from its own discovery reply.
 *
 * A read is whole or it is discarded. A cancelled, short, repeated, reordered or changed read
 * returns a reason and no rows, so a review never proposes from half a catalog.
 */

export type CatalogToolCall = (tool: string, args: Record<string, unknown>) => Promise<TransportReply>;

export type CatalogFailure =
  | { ok: false; kind: "unavailable" | "no-catalog" | "wrong-catalog" | "unknown-release" | "inconsistent"; reason: string };

export type CatalogDiscoveryResult = { ok: true; discovery: GuidanceCatalogDiscovery } | CatalogFailure;
export type CatalogReleaseResult = { ok: true; release: GuidanceCatalogRelease } | CatalogFailure;

/** A tool's reply as a value: structured, or the JSON text a server without structured replies sends. */
function decoded(data: unknown): unknown {
  if (typeof data !== "string") return data;
  try { return JSON.parse(data); } catch { return undefined; }
}

function unavailable(reply: Exclude<TransportReply, { kind: "data" }>): CatalogFailure {
  return { ok: false, kind: "unavailable", reason: reply.reason };
}

/** The `guidance` object a server's version listing carries, as the catalog's discovery. */
export async function discoverCatalog(call: CatalogToolCall, setting: Pick<GuidanceMatchingSetting, "versionsTool" | "catalog">): Promise<CatalogDiscoveryResult> {
  const reply = await call(setting.versionsTool, {});
  if (reply.kind !== "data") return unavailable(reply);
  const body = decoded(reply.data);
  const guidance = body && typeof body === "object" ? (body as { guidance?: unknown }).guidance : undefined;
  if (guidance === undefined || guidance === null) {
    return { ok: false, kind: "no-catalog", reason: "The configured server does not report a guidance catalog." };
  }
  const parsed = GuidanceCatalogDiscoverySchema.safeParse(guidance);
  if (!parsed.success) return { ok: false, kind: "no-catalog", reason: "The configured server's catalog description is not one this version of Mission Control reads." };
  if (setting.catalog !== undefined && parsed.data.catalog !== setting.catalog) {
    return { ok: false, kind: "wrong-catalog", reason: "The configured server serves a different catalog than the manifest names." };
  }
  return { ok: true, discovery: parsed.data };
}

/**
 * Every page of `release`, in order. The release must be one discovery lists, and every page must
 * carry its digest. More than `GUIDANCE_LIMITS.catalogPages` pages, more than
 * `GUIDANCE_LIMITS.catalogNodes` nodes, a cursor seen twice or a page that does not parse
 * discards the whole read.
 */
export async function readCatalogRelease(
  call: CatalogToolCall,
  setting: Pick<GuidanceMatchingSetting, "nodesTool">,
  discovery: GuidanceCatalogDiscovery,
  release: string,
  signal?: AbortSignal,
): Promise<CatalogReleaseResult> {
  const digest = discovery.versions[release];
  if (digest === undefined) return { ok: false, kind: "unknown-release", reason: `The catalog does not list release ${release}.` };
  const pages: GuidanceCatalogPage[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let nodes = 0;
  for (;;) {
    if (signal?.aborted) return { ok: false, kind: "unavailable", reason: "The catalog read was stopped before every page arrived." };
    if (pages.length >= GUIDANCE_LIMITS.catalogPages) {
      return { ok: false, kind: "inconsistent", reason: `The catalog has more than ${GUIDANCE_LIMITS.catalogPages} pages, so it was not read.` };
    }
    const args: Record<string, unknown> = { catalog: discovery.catalog, schema_version: 2, version: release, ...(cursor !== null ? { cursor } : {}) };
    const reply: TransportReply = await call(setting.nodesTool, args);
    if (reply.kind !== "data") return unavailable(reply);
    const parsed = GuidanceCatalogPageSchema.safeParse(decoded(reply.data));
    if (!parsed.success) return { ok: false, kind: "inconsistent", reason: "A catalog page is not in the shape this version of Mission Control reads." };
    const page = parsed.data;
    nodes += page.nodes.length;
    if (nodes > GUIDANCE_LIMITS.catalogNodes) {
      return { ok: false, kind: "inconsistent", reason: `The catalog has more than ${GUIDANCE_LIMITS.catalogNodes} nodes, so it was not read.` };
    }
    pages.push(page);
    if (page.next_cursor === null) break;
    if (cursors.has(page.next_cursor)) return { ok: false, kind: "inconsistent", reason: "The catalog repeated a page cursor, so it was not read." };
    cursors.add(page.next_cursor);
    cursor = page.next_cursor;
  }
  const problem = inconsistentCatalogPages(pages, { catalog: discovery.catalog, release, indexSha256: digest });
  if (problem) return { ok: false, kind: "inconsistent", reason: problem };
  return { ok: true, release: { catalog: discovery.catalog, release, indexSha256: digest, rows: pages.flatMap((page) => page.nodes) } };
}
