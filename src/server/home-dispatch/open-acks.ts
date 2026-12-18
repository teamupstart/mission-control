import type { Handler } from "hono";
import { HEADLESS_MODE_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { OPEN_ACK_PATTERN, OpenAckRequestSchema, type OpenAckStatusSchema } from "@shared/home-dispatch-open.ts";
import type { z } from "zod";
import { disabledFeatureResponse, featureEnabled } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";

// `mctl open` hands a link to the desktop app and waits for the app's window to say it followed
// it: the window posts the link's one-time word to `POST /api/open-ack`, and `mctl` reads it back
// with `GET /dispatch/open-acks/:nonce`. The words live in memory for a minute, so a restart or a
// stale word answers "not acknowledged" and nothing is written to disk.

export const OPEN_ACK_TTL_MS = 60_000;
const MAX_ACKS = 200;

const acks = new Map<string, number>();

export function recordOpenAck(nonce: string, now = Date.now()): void {
  for (const [word, at] of acks) if (now - at > OPEN_ACK_TTL_MS) acks.delete(word);
  while (acks.size >= MAX_ACKS) acks.delete(acks.keys().next().value as string);
  acks.set(nonce, now);
}

export function openAckSeen(nonce: string, now = Date.now()): boolean {
  const at = acks.get(nonce);
  return at !== undefined && now - at <= OPEN_ACK_TTL_MS;
}

/**
 * `POST /api/open-ack {nonce}`: called by the dashboard window itself, which has no token, so it
 * sits beside the other `/api` routes. It follows headless mode like the rest of `mctl open`.
 */
export const openAckPostHandler: Handler = async (c) => {
  if (!featureEnabled(HEADLESS_MODE_FLAG_ID)) return disabledFeatureResponse(c, HEADLESS_MODE_FLAG_ID);
  const parsed = await parseBody(c, OpenAckRequestSchema);
  if (!parsed.ok) return parsed.res;
  recordOpenAck(parsed.data.nonce);
  return c.body(null, 204);
};

/** `GET /dispatch/open-acks/:nonce`, behind the token and the flag like every `/dispatch` route. */
export const openAckStatusHandler: HomeDispatchHandler = (_deps: HomeDispatchDeps): Handler => (c) => {
  const nonce = c.req.param("nonce") ?? "";
  const body: z.infer<typeof OpenAckStatusSchema> = { acknowledged: OPEN_ACK_PATTERN.test(nonce) && openAckSeen(nonce) };
  return c.json(body);
};
