// The small reader behind a plugin's conversation calls, over a stream this file plays by hand, and
// the helper script's side of the same messages.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { PluginConversationChangeSchema, type PluginConversationChange, type PluginTurn } from "../src/shared/plugin-api/v1/data.ts";
import { PLUGIN_CONNECT } from "../src/shared/plugin-api/v1/messages.ts";
import type { MissionControlForPlugins } from "../src/plugin-sdk/mission-control.ts";
import type { TranscriptMessage, TranscriptStreamMsg } from "../src/shared/types.ts";
import { FollowedConversations, pluginTurn, type ConversationSource } from "../src/web/ui-plugins/conversation.ts";

const say = (id: string, text = id, over: Partial<TranscriptMessage> = {}): TranscriptMessage =>
  ({ id, role: "assistant", text, tools: [], ts: 1_000, ...over });
type Page = Awaited<ReturnType<ConversationSource["before"]>>;

/** A page that follows, put together the way the helper script does it. */
function follower(before: () => Promise<Page> = async () => ({ ok: false, error: "nothing older here" })) {
  const streams: { path: string; open: boolean; say(message: TranscriptStreamMsg): void; drop(): void }[] = [];
  const changes: PluginConversationChange[] = [];
  let turns: PluginTurn[] = [];
  const pages = new FollowedConversations((change) => {
    PluginConversationChangeSchema.parse(change);
    changes.push(change);
    turns = [...change.before, ...(change.reset ? [] : turns), ...change.after];
  }, {
    stream(path, on) {
      const stream = { path, open: true, say: on.message, drop() { stream.open = false; on.lost(); } };
      streams.push(stream);
      return () => { stream.open = false; };
    },
    before,
  });
  return {
    pages, streams, changes,
    line: () => streams.at(-1)!,
    last: () => changes.at(-1)!,
    ids: () => turns.map(({ id }) => id),
    turns: () => turns,
  };
}
const init = (messages: TranscriptMessage[], over: Partial<Extract<TranscriptStreamMsg, { type: "init" }>> = {}): TranscriptStreamMsg =>
  ({ type: "init", messages, start: 100, pos: 200, atStart: false, ...over });
const timers = (t: TestContext) => t.mock.timers.enable({ apis: ["setTimeout"] });

test("the first copy is the last turns, and then only new ones are sent", () => {
  const page = follower();
  page.pages.follow("s1");
  assert.equal(page.line().path, "/api/sessions/s1/transcript/stream");
  page.line().say(init([say("a"), say("b")]));
  assert.deepEqual([page.last().state, page.last().older, page.ids()], ["live", true, ["a", "b"]]);

  page.line().say({ type: "append", messages: [], pos: 200, live: say("live", "Writ") });
  assert.equal(page.last().writing?.text, "Writ");
  assert.deepEqual(page.last().after, [], "a turn that is not finished is not one of the turns");
  page.line().say({ type: "append", messages: [say("c")], pos: 300, live: null });
  assert.deepEqual([page.last().reset, page.last().before, page.last().after.map(({ id }) => id)], [false, [], ["c"]]);
  assert.equal(page.last().writing, null);
  assert.deepEqual(page.ids(), ["a", "b", "c"]);
  page.pages.close();
});

test("older turns go in front, once for two requests, and a page that does not fit is left out", async () => {
  let asked = 0;
  let page: Page = { ok: true, messages: [say("x"), say("y")], start: 0, end: 100, atStart: true };
  const view = follower(async () => { asked += 1; return page; });
  view.pages.follow("s1");
  await view.pages.loadOlder("s1");
  assert.equal(asked, 0, "nothing is older than nothing");
  view.line().say(init([say("a")]));
  await Promise.all([view.pages.loadOlder("s1"), view.pages.loadOlder("s1")]);
  assert.equal(asked, 1);
  assert.deepEqual([view.last().reset, view.last().older, view.ids()], [false, false, ["x", "y", "a"]]);
  await view.pages.loadOlder("s1");
  assert.equal(asked, 1, "there is nothing before the start");

  // The record began again while the page was on its way.
  view.line().say(init([say("b")], { start: 500, pos: 600 }));
  page = { ok: true, messages: [say("z")], start: 0, end: 90, atStart: true };
  await view.pages.loadOlder("s1");
  assert.deepEqual(view.ids(), ["b"]);
  page = { ok: false, error: "The record is gone." };
  await assert.rejects(view.pages.loadOlder("s1"), /The record is gone/);
  view.pages.close();
  await assert.rejects(view.pages.loadOlder("s1"), /does not follow/);
});

test("a reconnect goes on from what it has, keeps the turns, and waits longer each time", (t) => {
  timers(t);
  const page = follower();
  page.pages.follow("s1");
  page.line().say(init([say("a")], { spokenReceipt: "r1", spokenCursor: "c1" }));
  page.line().say({ type: "append", messages: [say("b")], pos: 260, spokenCursor: "c2" });
  page.line().drop();
  assert.deepEqual([page.last().state, page.ids()], ["reconnecting", ["a", "b"]]);
  t.mock.timers.tick(999);
  assert.equal(page.streams.length, 1);
  t.mock.timers.tick(1);
  assert.equal(page.streams.length, 2);
  assert.equal(page.line().path, "/api/sessions/s1/transcript/stream?from=260&spokenReceipt=r1&spokenCursor=c2");
  page.line().drop();
  t.mock.timers.tick(1_000);
  assert.equal(page.streams.length, 2, "the second wait is longer");
  t.mock.timers.tick(1_000);
  page.line().say({ type: "resume", messages: [say("c")], pos: 300 });
  assert.deepEqual([page.last().state, page.last().reset, page.ids()], ["live", false, ["a", "b", "c"]]);
  // That answer named no cursor, so there is none to send back.
  page.line().drop();
  t.mock.timers.tick(1_000);
  assert.equal(page.line().path, "/api/sessions/s1/transcript/stream?from=300&spokenReceipt=r1");
  page.pages.close();
});

test("a cleared conversation starts again, and an agent with no record says so until it has one", (t) => {
  timers(t);
  const page = follower();
  page.pages.follow("s1");
  page.line().say(init([say("a"), say("b")]));
  page.line().say({ type: "append", messages: [say("a", "new")], pos: 40 });
  assert.deepEqual([page.last().reset, page.last().older, page.ids()], [true, false, ["a"]]);
  assert.equal(page.turns()[0]!.text, "new");

  page.pages.stop("s1");
  page.pages.follow("s2");
  page.line().say({ type: "unavailable", reason: "No transcript for this session yet." });
  page.line().drop();
  assert.deepEqual([page.last().state, page.last().reason], ["unavailable", "No transcript for this session yet."]);
  t.mock.timers.tick(1_000);
  page.line().say(init([say("first")], { start: 0, atStart: true }));
  assert.deepEqual([page.last().state, page.last().reason, page.last().older], ["live", null, false]);
  page.pages.close();
});

test("two conversations can be followed at once, in all pages together, and a page that goes frees its own", (t) => {
  timers(t);
  const one = follower();
  const two = follower();
  one.pages.follow("s1");
  one.pages.follow("s1");
  assert.equal(one.streams.length, 1, "following it twice is following it once");
  two.pages.follow("s1");
  assert.throws(() => two.pages.follow("s2"), /can follow 2 conversations at once/);
  assert.equal(two.streams.length, 1);

  one.line().say(init([say("a")]));
  const told = one.changes.length;
  const line = one.line();
  one.pages.close();
  assert.equal(line.open, false, "the connection ends with the page");
  line.say({ type: "append", messages: [say("b")], pos: 300 });
  line.drop();
  t.mock.timers.tick(60_000);
  assert.equal(one.changes.length, told, "nothing is sent to a page that is gone");
  assert.equal(one.streams.length, 1, "nor is the connection made again");

  two.pages.follow("s2");
  two.pages.stop("s2");
  two.pages.stop("s2");
  two.pages.follow("s3");
  assert.throws(() => one.pages.follow("s4"), /at once/, "stopping twice frees one place");
  two.pages.close();
});

test("a turn is in our own words, without Mission Control's own lines", () => {
  const author = (over: Partial<TranscriptMessage>) => pluginTurn(say("t", "t", { role: "user", ...over })).author;
  assert.equal(pluginTurn(say("t")).author, "agent");
  assert.equal(author({}), "you");
  assert.equal(author({ origin: "remote" }), "you");
  assert.equal(author({ origin: "harness" }), "mission-control");
  assert.equal(author({ origin: "foreman" }), "foreman");
  assert.equal(author({ originUnresolved: true }), "unknown");
  assert.equal(author({ compactionSummary: true }), "agent");
  const tools = pluginTurn(say("t", "", { ts: 0, tools: [
    { name: "Bash", input: JSON.stringify({ command: "npm test" }) },
    { name: "Read", activity: { state: "failed" } },
  ] }));
  assert.equal(tools.at, null);
  assert.deepEqual(tools.tools.map(({ target, failed }) => [target, failed]), [["npm test", false], ["Failed", true]]);

  const page = follower();
  page.pages.follow("s1");
  page.line().say(init([
    say("launch", "the whole contract", { role: "user", presentation: { kind: "launch", displayText: "Fix login" } as never }),
    say("steer", "Use tabs", { role: "user", takenMidTurn: true }),
    say("steer", "Use tabs", { role: "user" }),
    say("steer", "Done"),
  ]));
  assert.deepEqual(page.turns().map(({ id, text }) => [id, text]), [["launch", "Fix login"], ["steer", "Use tabs"], ["steer-2", "Done"]]);
  page.pages.close();
});

test("turns that share an id each get their own, and a fresh start counts again", () => {
  const page = follower();
  page.pages.follow("s1");
  page.line().say(init([say("steer"), say("steer"), say("steer-2"), say("steer-4")]));
  page.line().say({ type: "append", messages: [say("steer"), say("steer")], pos: 300 });
  assert.deepEqual(page.ids(), ["steer", "steer-2", "steer-2-2", "steer-4", "steer-3", "steer-5"]);
  page.line().say(init([say("steer"), say("steer")]));
  assert.deepEqual(page.ids(), ["steer", "steer-2"]);
  page.pages.close();
});

test("a page whose listener fails at once still gets its way to stop, and gives its place back", async () => {
  const heard: string[] = [];
  const failures: unknown[] = [];
  const inFrame = new EventTarget() as EventTarget & Record<string, unknown>;
  inFrame.parent = inFrame;
  const style = { setProperty: () => {} };
  const globals = { window: inFrame, document: { documentElement: { style, dataset: {} } }, reportError: (error: unknown) => failures.push(error) };
  Object.assign(globalThis, globals);
  const { port1, port2 } = new MessageChannel();
  try {
    await import("../src/plugin-sdk/mission-control.ts");
    const { missionControl } = inFrame as unknown as { missionControl: MissionControlForPlugins };
    const asked = new Promise<void>((resolve) => {
      port1.onmessage = ({ data }) => {
        if (data.type !== "call") return;
        heard.push(data.name);
        const stopping = data.name === "stop-conversation";
        port1.postMessage({ type: "reply", id: data.id, ...(stopping ? { ok: false, error: "no such call" } : { ok: true, value: null }) });
        if (stopping) resolve();
      };
    });
    const connect = new Event("message");
    Object.assign(connect, { source: inFrame, data: PLUGIN_CONNECT, ports: [port2] });
    inFrame.dispatchEvent(connect);
    port1.postMessage({ type: "data", api: 1, data: { view: { skin: { scheme: "dark", values: {} } } } });
    await missionControl.ready;
    const stop = missionControl.followConversation("s1", () => { throw new Error("no turns yet"); });
    assert.equal(failures.length, 1, "the mistake is reported");
    await new Promise((resolve) => setImmediate(resolve));
    stop();
    await asked;
    assert.deepEqual(heard, ["follow-conversation", "stop-conversation"]);
    for (let turn = 0; turn < 50 && failures.length < 2; turn++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal((failures[1] as Error | undefined)?.message, "no such call", "a stop that is refused is reported, not thrown");
  } finally {
    port1.close();
    for (const name of Object.keys(globals)) Reflect.deleteProperty(globalThis, name);
  }
});
