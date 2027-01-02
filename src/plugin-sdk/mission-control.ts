import type { PluginCollection, PluginConversation, PluginConversationChange, PluginData, PluginView } from "@shared/plugin-api/v1/data.ts";
import type {
  HostToPlugin, PLUGIN_CONNECT, PluginCallInput, PluginCallName, PluginChanges, PluginKey, PluginToHost,
} from "@shared/plugin-api/v1/messages.ts";
import type { PluginOperationInput, PluginOperationName, PluginOperationResult } from "@shared/plugin-api/v1/operations.ts";

/**
 * The helper script a plugin's page loads from `/api/plugins/sdk/v1/mission-control.js`. It opens
 * the channel to Mission Control, keeps `window.missionControl.data` up to date, follows the
 * skin, answers the health check and passes on keys the page did not use.
 *
 * Built as one classic script, so a page needs only a `<script>` in its head and it runs before
 * the page's own. It imports types alone: nothing of Mission Control ships inside a plugin.
 */

const CONNECT: typeof PLUGIN_CONNECT = "mission-control:connect";

type Listener = (data: PluginData) => void;
type ConversationListener = (conversation: PluginConversation) => void;
type OpenTarget =
  | { session: string } | { task: string } | { question: string } | { screen: string }
  | { page: Extract<PluginCallInput<"open-page">, { page: string }>["page"] };

let port: MessagePort | null = null;
let data: PluginData | null = null;
const listeners = new Set<Listener>();
const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
const followed = new Map<string, { conversation: PluginConversation; listeners: Set<ConversationListener> }>();
let nextCall = 0;
let becomeReady: Listener;
const ready = new Promise<PluginData>((resolve) => { becomeReady = resolve; });

const send = (message: PluginToHost): void => port?.postMessage(message);

function call<Name extends PluginCallName>(name: Name, input: PluginCallInput<Name>): Promise<unknown> {
  if (!port) return Promise.reject(new Error("This page is not open in Mission Control."));
  const id = nextCall++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    send({ type: "call", id, name, input });
  });
}

function followSkin({ skin }: PluginView): void {
  const { style, dataset } = document.documentElement;
  // Set through the style object, which the page's policy allows where a style attribute is not.
  style.colorScheme = skin.scheme;
  dataset.mcScheme = skin.scheme;
  for (const [name, value] of Object.entries(skin.values)) style.setProperty(`--mc-${name}`, value);
}

/** One listener's mistake must not leave the others with old data. */
function tell<Value>(told: Iterable<(value: Value) => void>, value: Value): void {
  for (const listener of told) {
    try { listener(value); } catch (error) { reportError(error); }
  }
}

function publish(next: PluginData): void {
  const first = data === null;
  data = next;
  if (first) becomeReady(next);
  tell(listeners, next);
}

function changeConversation({ reset, before, after, ...facts }: PluginConversationChange): void {
  const held = followed.get(facts.sessionId);
  if (!held) return;
  held.conversation = { ...facts, turns: [...before, ...(reset ? [] : held.conversation.turns), ...after] };
  tell(held.listeners, held.conversation);
}

function followConversation(sessionId: string, listener: ConversationListener): () => void {
  const held = followed.get(sessionId) ?? {
    conversation: { sessionId, state: "loading", reason: null, writing: null, older: false, turns: [] } satisfies PluginConversation,
    listeners: new Set<ConversationListener>(),
  };
  // Of its own, so the same function can listen twice and stop once.
  const own: ConversationListener = (conversation) => listener(conversation);
  held.listeners.add(own);
  if (!followed.has(sessionId)) {
    followed.set(sessionId, held);
    void ready.then(async () => {
      if (followed.get(sessionId) === held) await call("follow-conversation", { session: sessionId });
    }).catch((error: Error) => {
      if (followed.get(sessionId) !== held) return;
      held.conversation = { ...held.conversation, state: "unavailable", reason: error.message };
      tell(held.listeners, held.conversation);
    });
  }
  // A mistake in this first call must not cost the page its way to stop, and so one of the two places.
  tell([own], held.conversation);
  return () => {
    held.listeners.delete(own);
    if (held.listeners.size > 0 || followed.get(sessionId) !== held) return;
    followed.delete(sessionId);
    void ready.then(() => call("stop-conversation", { session: sessionId })).catch(reportError);
  };
}

function withChanges(before: PluginData, changes: PluginChanges): PluginData {
  const next = { ...before };
  const apply = <Name extends PluginCollection>(name: Name) => {
    const change = changes[name] as { set: PluginData[Name]; remove: string[] } | undefined;
    if (!change) return;
    const items = new Map<string, PluginData[Name][number]>(before[name].map((item) => [item.id, item]));
    for (const id of change.remove) items.delete(id);
    for (const item of change.set) items.set(item.id, item);
    next[name] = [...items.values()] as PluginData[Name];
  };
  apply("sessions");
  apply("tasks");
  apply("workflowRuns");
  apply("questions");
  if (changes.view) next.view = changes.view;
  return next;
}

function receive(message: HostToPlugin): void {
  switch (message.type) {
    case "data":
      followSkin(message.data.view);
      publish(message.data);
      break;
    case "changes":
      if (!data) return;
      if (message.changes.view) followSkin(message.changes.view);
      publish(withChanges(data, message.changes));
      break;
    case "conversation":
      changeConversation(message.change);
      break;
    case "ping":
      send({ type: "pong", id: message.id });
      break;
    case "reply": {
      const asked = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.ok) asked?.resolve(message.value);
      else asked?.reject(Object.assign(new Error(message.error), message.code && { code: message.code }));
      break;
    }
  }
}

function connect(event: MessageEvent): void {
  if (event.source !== window.parent || event.data !== CONNECT || !event.ports[0]) return;
  window.removeEventListener("message", connect);
  port = event.ports[0];
  port.onmessage = ({ data: message }: MessageEvent<HostToPlugin>) => receive(message);
  send({ type: "ready" });
}
window.addEventListener("message", connect);

const typesInto = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea, select"));
/** Enter and Space press a focused button or link by themselves, which counts as using them. */
const presses = (event: KeyboardEvent, target: EventTarget | null): boolean =>
  (event.key === "Enter" || event.key === " ") && !event.metaKey && !event.ctrlKey && !event.altKey
  && target instanceof Element && target.closest("a[href], button, summary, [role=button]") !== null;

window.addEventListener("keydown", (event) => {
  // Where the key really went: out here, `event.target` names only the custom element around it.
  const target = event.composedPath()[0] ?? null;
  if (!event.isTrusted || event.isComposing || presses(event, target)) return;
  const typing = typesInto(target);
  // After every handler of the page's own has run: a key it called `preventDefault` on is used.
  setTimeout(() => {
    if (event.defaultPrevented) return;
    const { key, code, metaKey, ctrlKey, altKey, shiftKey, repeat } = event;
    send({ type: "key", key: { key, code, metaKey, ctrlKey, altKey, shiftKey, repeat, typing } satisfies PluginKey });
  });
}, true);

const missionControl = {
  api: 1,
  /** The latest data, or null until Mission Control has sent any. */
  get data(): PluginData | null { return data; },
  /** The first data, once it is there. */
  ready,
  /** Call `listener` with the data now, if there is any, and after every change. Returns a way to stop. */
  onChange(listener: Listener): () => void {
    listeners.add(listener);
    if (data) listener(data);
    return () => { listeners.delete(listener); };
  },
  /** Open something in Mission Control. */
  async open(target: OpenTarget): Promise<void> {
    if ("session" in target) await call("open-session", { id: target.session });
    else if ("task" in target) await call("open-task", { id: target.task });
    else if ("question" in target) await call("open-question", { id: target.question });
    else if ("screen" in target) await call("open-page", { screen: target.screen });
    else await call("open-page", { page: target.page });
  },
  /** Open a web address in the browser. Works only after a click or key press in this page. */
  async openLink(url: string): Promise<void> { await call("open-link", { url }); },
  /**
   * Follow one session's conversation. Calls `listener` with it now and after every change, and
   * returns a way to stop. All plugins together can follow two at once: past that, the
   * conversation's state is `unavailable` and its reason says so.
   */
  followConversation,
  /** Add the turns before the first one of a conversation this page follows. */
  async loadOlder(sessionId: string): Promise<void> { await call("load-older-turns", { session: sessionId }); },
  /**
   * Make one change, as the operator, with this plugin's name beside it. Rejects with the reason,
   * and with a `code` such as `refused` or `click`. Call it once: a lost answer is asked for again
   * here, and the change is never made twice.
   */
  act: <Name extends PluginOperationName>(operation: Name, input: PluginOperationInput<Name>): Promise<PluginOperationResult<Name>> =>
    call("act", { operation, input }) as Promise<PluginOperationResult<Name>>,
  /** Up to 1 MB of the plugin's own texts, kept between visits. */
  storage: {
    get: async (key: string): Promise<string | null> => await call("storage-get", { key }) as string | null,
    set: async (key: string, value: string): Promise<void> => { await call("storage-set", { key, value }); },
    delete: async (key: string): Promise<void> => { await call("storage-delete", { key }); },
  },
} as const;

export type MissionControlForPlugins = typeof missionControl;
Object.defineProperty(window, "missionControl", { value: missionControl, enumerable: true });
