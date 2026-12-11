import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { TOUR_DEMO_LABEL } from "../src/shared/protocol.ts";
import { VOICE_PRACTICE_LABEL, VOICE_PRACTICE_TITLES, voicePracticeIntent } from "../src/shared/voice-practice.ts";
import { PracticeNameHolders, practiceNameHolders, practiceNameRefusal } from "../src/web/components/PracticeNameHolders.tsx";
import { api, PRACTICE_CALL_SIGN_REQUEST_MS } from "../src/web/lib/api.ts";
import { mkTask } from "./helpers/session-fixture.ts";

// An agent that kept Echo or Nova from before the names were reserved is never renamed on its own:
// Settings > Voice and the practice page say so and offer a New call sign the operator presses.

const practice = mkTask({
  id: "p", title: VOICE_PRACTICE_TITLES.agent, intent: voicePracticeIntent("agent", "Echo"),
  labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL], callSign: "Echo", kind: "chat", status: "running",
});
const tasks = [
  practice,
  mkTask({ id: "run", title: "Fix the parser", callSign: "Echo", status: "running" }),
  mkTask({ id: "hib", title: "Trim the log", callSign: "nova", status: "hibernated" }),
  mkTask({ id: "shelf", title: "Later", callSign: "Nova", status: "backlog" }),
  mkTask({ id: "done", title: "Shipped", callSign: "Echo", status: "done" }),
  mkTask({ id: "plain", title: "Plain", callSign: "Marlowe", status: "running" }),
];

test("only unfinished ordinary work holding a practice name is listed, with the name it holds", () => {
  assert.deepEqual(practiceNameHolders(tasks).map(({ task, name }) => [task.id, name]), [
    ["run", "Echo"],
    ["hib", "nova"],
    ["shelf", "Nova"],
  ]);
  assert.deepEqual(practiceNameHolders([practice, tasks[4]!, tasks[5]!]), [], "practice agents, finished work and other names are not");
});

test("the notice explains each holder and offers New call sign, and is absent when there is none", () => {
  const html = renderToStaticMarkup(createElement(PracticeNameHolders, { tasks: tasks.slice(0, 2) }));
  assert.match(html, /aria-label="Agents holding a practice name"/);
  assert.match(html, /“Fix the parser” was named Echo before Echo was kept for voice practice\. It keeps working, but it does not answer to Echo until you give it a new call sign\./);
  assert.match(html, /aria-label="New call sign for “Fix the parser”"[^>]*>New call sign<\/button>/);
  assert.equal(renderToStaticMarkup(createElement(PracticeNameHolders, { tasks: [practice] })), "");
});

test("only a daemon's own refusal says the task kept its name; a lost answer says it is unconfirmed", () => {
  assert.equal(
    practiceNameRefusal("Fix the parser", "Echo", { error: "no such task", status: 404 }),
    "“Fix the parser” kept Echo. no such task",
  );
  const lost = practiceNameRefusal("Fix the parser", "Echo", { error: "The operation was aborted due to timeout" });
  assert.match(lost, /could not confirm whether “Fix the parser” got a new call sign \(The operation was aborted due to timeout\)/);
  assert.doesNotMatch(lost, /kept Echo/);
});

test("New call sign gives up on a daemon that never answers, so the button comes back", async () => {
  const realFetch = globalThis.fetch;
  const realTimeout = AbortSignal.timeout;
  const deadline = new AbortController();
  let asked: number | undefined;
  AbortSignal.timeout = (ms: number) => { asked = ms; return deadline.signal; };
  // A daemon that never answers: the request ends only when its signal does.
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  })) as typeof fetch;
  try {
    const pending = api.replacePracticeCallSign("run");
    assert.equal(asked, PRACTICE_CALL_SIGN_REQUEST_MS);
    deadline.abort();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.status, undefined, "no answer from the daemon, so no status");
    assert.match(practiceNameRefusal("Fix the parser", "Echo", result), /could not confirm/);
  } finally {
    globalThis.fetch = realFetch;
    AbortSignal.timeout = realTimeout;
  }
});
