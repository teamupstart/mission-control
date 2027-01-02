import type { PLUGIN_OPEN_PAGES, PluginCallInput, PluginCallName } from "@shared/plugin-api/v1/messages.ts";
import {
  PLUGIN_OPERATIONS, isProtectedOperation, type PluginOperationInput, type PluginOperationName,
} from "@shared/plugin-api/v1/operations.ts";
import type { ResidentProfile } from "@shared/residents.ts";
import type { PluginClickAuthorization } from "@shared/session-control-authorization.ts";
import { pluginIssueRequest, type RunUiPluginOperation } from "@shared/ui-plugins.ts";
import { api, previewProductIssue, type ActionResult } from "../lib/api.ts";
import { openExternalChecked } from "../lib/open-external.ts";
import { canAuthorizePluginClick } from "../lib/session-control-authorization.ts";
import { PluginRefusal } from "./channel.ts";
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
  /** The copy the page was loaded from. */
  fingerprint: string;
  open: PluginOpeners;
  residents: readonly ResidentProfile[];
  /** Whether the operator just clicked or pressed a key in the asking page. */
  clicked(): Promise<boolean>;
  hasSession(id: string): boolean;
  /** What the asking page follows. */
  conversations: Pick<FollowedConversations, "follow" | "stop" | "loadOlder">;
  /** Spend that click on one protected action. Null for a background page, which nobody can click. */
  authorize: ((click: PluginClickAuthorization) => Promise<boolean>) | null;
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

const NEEDS_CLICK = "This needs a click or key press in the plugin's own page.";
/** How long a change whose answer was lost is asked for again, always with the same request id. */
const RETRY_FOR_MS = 60_000;
const RETRY_EVERY_MS = 2_000;

/** The profile a plugin named by its id or its name. */
function residentNamed(residents: readonly ResidentProfile[], wanted: string): ResidentProfile {
  const byId = residents.find(({ id }) => id === wanted);
  if (byId) return byId;
  const named = residents.filter(({ name, archivedAt }) => archivedAt === null && name.toLowerCase() === wanted.trim().toLowerCase());
  if (named.length === 1) return named[0]!;
  throw new PluginRefusal("refused", named.length === 0 ? "Mission Control has no resident with that id or name."
    : "More than one resident has that name. Use its id.");
}

/** What the click is spent on, in the words of the button that does the same. */
async function grantFor(operation: PluginOperationName, input: unknown, requestId: string, { residents, clicked }: PluginCaller): Promise<PluginClickAuthorization | null> {
  const as = <Name extends PluginOperationName>(_name: Name) => input as PluginOperationInput<Name>;
  switch (operation) {
    case "set-session-control": return { operation, grant: { requestId, ...as(operation) } };
    case "set-session-settings": return { operation, grant: { requestId, ...as(operation) } };
    case "record-decision": return { operation, grant: { requestId, ...as(operation) } };
    case "launch-resident": {
      const { id, revision } = residentNamed(residents, as(operation).resident);
      return { operation, grant: { requestId, profileId: id, revision } };
    }
    case "report-issue": {
      // The daemon keeps every preview it builds for a day, and only so many. So none without a click.
      if (!await clicked()) return null;
      const preview = await previewProductIssue(pluginIssueRequest(as(operation), requestId));
      if (preview.outcome !== "preview") throw new PluginRefusal("refused", preview.message);
      return { operation, grant: { requestId, draftIdentity: preview.draftIdentity } };
    }
    default: return null;
  }
}

/** Ask for one change until the daemon has answered. The request id makes a repeat harmless. */
async function makeChange(pluginId: string, body: RunUiPluginOperation): Promise<unknown> {
  const giveUpAt = Date.now() + RETRY_FOR_MS;
  for (;;) {
    const reply = await api.runUiPluginOperation(pluginId, body);
    if (reply.ok) return reply.result;
    const reason = reply.error ?? "Mission Control refused this.";
    if (reply.code) throw new PluginRefusal(reply.code, reason);
    // Refused before it reached the plugin's own route: the preview is off, or this is no dashboard.
    if (reply.status !== undefined && reply.status < 500) throw new PluginRefusal(reply.status === 404 ? "not-running" : "refused", reason);
    if (Date.now() + RETRY_EVERY_MS > giveUpAt) {
      throw new PluginRefusal("unknown", "Mission Control did not answer, so this may or may not have happened. Look before you try again.");
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_EVERY_MS));
  }
}

async function act(name: string, asked: unknown, caller: PluginCaller): Promise<unknown> {
  const { pluginId, fingerprint, authorize } = caller;
  if (!Object.hasOwn(PLUGIN_OPERATIONS, name)) throw new PluginRefusal("input", `Mission Control has no change called "${name}".`);
  const operation = name as PluginOperationName;
  const checked = PLUGIN_OPERATIONS[operation].input.safeParse(asked);
  if (!checked.success) throw new PluginRefusal("input", `"${operation}" was called with something it does not accept.`);
  let input: unknown = checked.data;
  const requestId = crypto.randomUUID();
  if (isProtectedOperation(operation)) {
    if (!authorize) throw new PluginRefusal("click", NEEDS_CLICK);
    if (!canAuthorizePluginClick()) throw new PluginRefusal("desktop", "This works only in the Mission Control desktop app.");
    const click = await grantFor(operation, input, requestId, caller);
    if (!click || !await authorize(click)) throw new PluginRefusal("click", NEEDS_CLICK);
    // The click was spent on this profile, whatever name the plugin knew it by.
    if (click.operation === "launch-resident") input = { ...input as object, resident: click.grant.profileId };
  }
  return makeChange(pluginId, { fingerprint, requestId, operation, input });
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
  act: ({ operation, input }, caller) => act(operation, input, caller),
  "storage-get": async ({ key }, { pluginId }) => (await stored(api.getPluginStorage(pluginId, key))).value ?? null,
  "storage-set": async ({ key, value }, { pluginId }) => { await stored(api.setPluginStorage(pluginId, key, value)); },
  "storage-delete": async ({ key }, { pluginId }) => { await stored(api.deletePluginStorage(pluginId, key)); },
};

export const hostCall = async <Name extends PluginCallName>(name: Name, input: PluginCallInput<Name>, caller: PluginCaller): Promise<unknown> =>
  HOST_CALLS[name](input, caller);
