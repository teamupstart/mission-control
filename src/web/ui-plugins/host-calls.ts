import type { PLUGIN_OPEN_PAGES, PluginCallInput, PluginCallName } from "@shared/plugin-api/v1/messages.ts";
import { api, type ActionResult } from "../lib/api.ts";
import { openExternalChecked } from "../lib/open-external.ts";
import type { FollowedConversations } from "./conversation.ts";

/**
 * Everything a plugin's page can ask the dashboard to do. The names and what each accepts are in
 * `@shared/plugin-api/v1/messages.ts`, and `channel.ts` has already checked the input. Each
 * handler returns the answer, or throws the reason the page is told.
 */

/** What the dashboard can open. Each says false when it has nothing with that id. */
export interface PluginOpeners {
  session(id: string): boolean;
  task(id: string): boolean;
  question(id: string): boolean;
  page(page: (typeof PLUGIN_OPEN_PAGES)[number]): void;
  /** One of the asking plugin's own pages. */
  screen(pluginId: string, screenId: string): boolean;
}

export interface PluginCaller {
  pluginId: string;
  open: PluginOpeners;
  /** Whether the operator just clicked or pressed a key in the asking page. */
  clicked(): Promise<boolean>;
  hasSession(id: string): boolean;
  /** What the asking page follows. */
  conversations: Pick<FollowedConversations, "follow" | "stop" | "loadOlder">;
}

type Handlers = { [Name in PluginCallName]: (input: PluginCallInput<Name>, caller: PluginCaller) => unknown };

const found = (opened: boolean, what: string): void => {
  if (!opened) throw new Error(`Mission Control has no ${what} with that id.`);
};

function webAddress(text: string): string {
  let url: URL;
  try { url = new URL(text); } catch { throw new Error("This is not a web address."); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Only http and https links can be opened.");
  return url.href;
}
/** One link at a time, so one click cannot open a pile of tabs. */
let opening = false;
let openedAt = 0;
const LINK_EVERY_MS = 1_000;

async function stored<Reply extends ActionResult>(asked: Promise<Reply>): Promise<Reply> {
  const reply = await asked;
  if (!reply.ok) throw new Error(reply.error ?? "Mission Control could not reach this plugin's settings.");
  return reply;
}

export const HOST_CALLS: Handlers = {
  "open-session": ({ id }, { open }) => found(open.session(id), "session"),
  "open-task": ({ id }, { open }) => found(open.task(id), "task"),
  "open-question": ({ id }, { open }) => found(open.question(id), "question"),
  "open-page": (input, { open, pluginId }) => {
    if ("page" in input) open.page(input.page);
    else if (!open.screen(pluginId, input.screen)) throw new Error("This plugin has no page with that id.");
  },
  "open-link": async ({ url }, { clicked }) => {
    const address = webAddress(url);
    if (opening || Date.now() - openedAt < LINK_EVERY_MS) throw new Error("Another link is already opening.");
    opening = true;
    try {
      if (!await clicked()) throw new Error("A link opens only after a click or key press in this page.");
      if (!await openExternalChecked(address)) throw new Error("The browser did not open the link.");
      openedAt = Date.now();
    } finally {
      opening = false;
    }
  },
  "follow-conversation": ({ session }, { hasSession, conversations }) => {
    found(hasSession(session), "session");
    conversations.follow(session);
  },
  "stop-conversation": ({ session }, { conversations }) => conversations.stop(session),
  "load-older-turns": ({ session }, { conversations }) => conversations.loadOlder(session),
  "storage-get": async ({ key }, { pluginId }) => (await stored(api.getPluginStorage(pluginId, key))).value ?? null,
  "storage-set": async ({ key, value }, { pluginId }) => { await stored(api.setPluginStorage(pluginId, key, value)); },
  "storage-delete": async ({ key }, { pluginId }) => { await stored(api.deletePluginStorage(pluginId, key)); },
};

export const hostCall = async <Name extends PluginCallName>(name: Name, input: PluginCallInput<Name>, caller: PluginCaller): Promise<unknown> =>
  HOST_CALLS[name](input, caller);
