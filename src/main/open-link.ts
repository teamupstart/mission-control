import { OPEN_ACK_PATTERN, OPEN_TARGET_KINDS, openTargetHash } from "../shared/home-dispatch-open.ts";

/** What the desktop app does with a link from `mctl open`: the hash to show, and the word to post back. */
export interface OpenLink {
  hash: string;
  /** The link's one-time word, or null for a link that asks for no acknowledgement. */
  ack: string | null;
}

/**
 * The link `mctl open` asks the running desktop app to follow, or null when it is not one of
 * ours. Only a link on the daemon's own origin, in exactly the shapes `openTargetHash` prints with
 * at most a one-time `ack` word in its query, is followed, so an `open-url` event from anywhere
 * else cannot steer the window. The origin is a parameter because the app's port is read at startup;
 * an app connected to another daemon therefore drops the link and never acknowledges it.
 */
export function parseOpenLink(url: string, origin: string): OpenLink | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin !== new URL(origin).origin || parsed.pathname !== "/") return null;
  const keys = [...parsed.searchParams.keys()];
  const ack = parsed.searchParams.get("ack");
  if (keys.length > 1 || (keys.length === 1 && (keys[0] !== "ack" || ack === null || !OPEN_ACK_PATTERN.test(ack)))) return null;
  const hash = parsed.hash;
  for (const kind of OPEN_TARGET_KINDS) {
    const prefix = openTargetHash(kind, "");
    if (!hash.startsWith(prefix)) continue;
    const id = hash.slice(prefix.length);
    if (id !== "" && /^[A-Za-z0-9%._~-]+$/.test(id)) return { hash, ack };
  }
  return null;
}

/**
 * The script the window runs: show the item, then tell the daemon this window is connected to that
 * the link was followed. The post is a same-origin fetch, so it reaches the daemon the window is
 * actually talking to, whatever port `mctl` guessed.
 */
export function openLinkScript(link: OpenLink): string {
  const show = "window.location.hash = " + JSON.stringify(link.hash) + ";";
  if (link.ack === null) return show;
  return (
    show +
    " fetch('/api/open-ack', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nonce: " +
    JSON.stringify(link.ack) +
    " }) }).catch(() => undefined);"
  );
}
