import assert from "node:assert/strict";
import fs, { appendFileSync, chmodSync, fstatSync, linkSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { factoryProse, FactoryEvidence, MAX_FACTORY_PROSE, MAX_FACTORY_TOOLS } from "../src/server/factory-droid/evidence.ts";
import { factoryMessages, openFactoryTranscript } from "../src/server/factory-droid/transcript.ts";
import { failFactoryReplyWrites } from "./helpers/factory-transcript.ts";
import { tempDir } from "./temp-root.mjs";

const key = "synthetic-factory-credential";
const turn = () => new FactoryEvidence("native-session", key, () => false);
function delta(evidence: FactoryEvidence, textDelta: string, messageId = "a", blockIndex = 0) {
  evidence.observe({ type: "assistant_text_delta", messageId, blockIndex, textDelta });
}
const replace = (evidence: FactoryEvidence, id: string, text: string, visibility = "both") =>
  evidence.observe({ type: "create_message", message: { id, role: "assistant", visibility, content: [{ type: "text", text }] } });

function tool(evidence: FactoryEvidence, id: string, name = "Execute", extras = {}) {
  evidence.observe({ type: "tool_call", toolUse: { type: "tool_use", id, name, input: { command: "opaque-script-secret" }, ...extras } });
}
function result(evidence: FactoryEvidence, toolUseId: string, extras = {}) {
  evidence.observe({ type: "tool_result", toolUseId, messageId: `result-${toolUseId}`, content: "opaque-result-secret", ...extras });
}

test("live snapshots replace the same turn, and history keeps old text-only rows and append offsets", () => {
  const home = tempDir("factory-transcript-");
  const path = join(home, "mission-transcript.jsonl");
  writeFileSync(path, JSON.stringify({ id: "legacy", role: "assistant", text: "old response", ts: 1 }) + "\n", { mode: 0o600 });
  const writer = openFactoryTranscript(home, key);
  const evidence = turn();
  delta(evidence, "Hello ");
  assert.equal(factoryMessages.live(path), null, "pre-ack data is not visible");
  writer.start("first\nprompt", evidence);
  const partial = factoryMessages.live(path);
  assert.equal(partial?.text, "Hello ");
  assert.strictEqual(factoryMessages.live(path), partial);
  const before = factoryMessages.initial(path);
  assert.deepEqual(before.messages.map(m => [m.role, m.text, m.tools]), [
    ["assistant", "old response", []], ["user", "first\nprompt", []],
  ]);
  delta(evidence, "there! ");
  assert.equal(factoryMessages.live(path)?.text, "Hello there! ");
  evidence.observe({ type: "assistant_text_complete", messageId: "a", blockIndex: 0 });
  delta(evidence, "late and duplicated");
  assert.equal(factoryMessages.live(path)?.text, "Hello there! ");
  replace(evidence, "a", "Hello there, from Droid!");
  replace(evidence, "a", "Hello there, from Droid!");
  writer.finish();
  writer.close();
  writer.close();
  assert.throws(() => writer.start("late", turn()), /cannot accept/);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(factoryMessages.live(path), null);
  const final = factoryMessages.appended(path, before.pos);
  assert.deepEqual(final.messages.map(m => [m.id, m.text]), [[partial?.id, "Hello there, from Droid!"]]);

  appendFileSync(path, '{"role":"assistant","text":"partial');
  const resumed = openFactoryTranscript(home, key);
  const next = turn();
  resumed.start("second prompt", next);
  delta(next, "unfinished");
  resumed.close();
  const appended = factoryMessages.appended(path, final.pos);
  assert.deepEqual(appended.messages.map(m => m.text), ["second prompt", "unfinished"]);
  assert.deepEqual(factoryMessages.initial(path).messages, [...before.messages, ...final.messages, ...appended.messages]);
});

for (const retry of ["finish", "close"] as const) {
  test(`a failed partial transcript append can be retried by ${retry}`, (t) => {
    const writer = openFactoryTranscript(tempDir("factory-transcript-retry-"), key);
    t.after(() => writer.close());
    const evidence = turn();
    writer.start("original prompt", evidence);
    delta(evidence, "original reply");
    const before = readFileSync(writer.path, "utf8");
    const anchor = factoryMessages.initial(writer.path).pos;
    failFactoryReplyWrites(t, 1);

    assert.throws(() => writer.finish(), { code: "ENOSPC" });
    assert.equal(readFileSync(writer.path, "utf8"), before);
    const live = factoryMessages.live(writer.path);
    assert.equal(live?.text, "original reply");
    assert.throws(() => writer.start("too soon", turn()), /cannot accept/);
    delta(evidence, " late evidence");

    writer[retry]();
    writer.finish();
    assert.equal(factoryMessages.live(writer.path), null);
    const tail = readFileSync(writer.path, "utf8").slice(before.length);
    assert.equal(tail, JSON.stringify(live) + "\n");
    assert.deepEqual(factoryMessages.appended(writer.path, anchor).messages, [live]);
    if (retry === "finish") {
      writer.start("next prompt", turn());
    } else {
      assert.throws(() => writer.start("already closed", turn()), /cannot accept/);
    }
  });
}

for (const fault of ["complete", "partial UTF-8", "empty", "different", "extra"] as const) {
  test(`Factory reconciles a reported write failure with tail state ${fault}`, (t) => {
    const writer = openFactoryTranscript(tempDir("factory-tail-"), key);
    t.after(() => writer.close());
    const evidence = turn();
    writer.start("prompt", evidence);
    delta(evidence, "reply café");
    const before = readFileSync(writer.path);
    const write = fs.writeFileSync;
    let expected = Buffer.alloc(0);
    let written = Buffer.alloc(0);
    const mock = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
      const [fd, data] = args;
      if (typeof fd !== "number" || typeof data !== "string") return write(...args);
      expected = Buffer.from(data);
      written = fault === "complete" ? expected
        : fault === "partial UTF-8" ? expected.subarray(0, expected.indexOf("é") + 1)
        : fault === "different" ? Buffer.from("other bytes")
        : fault === "extra" ? Buffer.concat([expected, Buffer.from("unrelated")])
        : Buffer.alloc(0);
      write(fd, written);
      throw Object.assign(new Error("Reported write error"), { code: "EIO" });
    });
    syncBuiltinESMExports();
    try {
      if (fault === "complete") writer.finish();
      else assert.throws(() => writer.finish(), { code: "EIO" });
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(mock.mock.callCount(), 1);
    if (fault === "different" || fault === "extra") {
      assert.throws(() => writer.close(), /transcript changed/);
      assert.deepEqual(readFileSync(writer.path), Buffer.concat([before, written]));
    } else {
      assert.deepEqual(readFileSync(writer.path), fault === "complete" ? Buffer.concat([before, expected]) : before);
      writer.close();
      assert.deepEqual(readFileSync(writer.path), Buffer.concat([before, expected]));
      assert.deepEqual(factoryMessages.initial(writer.path).messages.map(m => m.text), ["prompt", "reply café"]);
    }
    assert.equal(factoryMessages.live(writer.path), null);
  });
}

for (const change of ["append", "replace", "shrink"] as const) {
  test(`retry refuses to overwrite or follow a changed transcript after rollback: ${change}`, (t) => {
    const writer = openFactoryTranscript(tempDir("factory-tail-change-"), key);
    t.after(() => writer.close());
    const evidence = turn();
    writer.start("prompt", evidence);
    delta(evidence, "settled reply");
    failFactoryReplyWrites(t, 1);
    assert.throws(() => writer.finish(), { code: "ENOSPC" });
    // Even a matching prefix belongs to someone else after a successful rollback.
    if (change === "append") appendFileSync(writer.path, "{");
    if (change === "shrink") fs.truncateSync(writer.path, 1);
    if (change === "replace") {
      fs.renameSync(writer.path, writer.path + ".old");
      fs.copyFileSync(writer.path + ".old", writer.path);
    }
    const before = readFileSync(writer.path);
    assert.throws(() => writer.close(), /transcript changed/);
    assert.deepEqual(readFileSync(writer.path), before);
    if (change === "replace") assert.deepEqual(readFileSync(writer.path + ".old"), before);
    assert.equal(factoryMessages.live(writer.path), null);
  });
}

test("retry repairs the original append boundary even if the first rollback failed", (t) => {
  const writer = openFactoryTranscript(tempDir("factory-transcript-rollback-"), key);
  t.after(() => writer.close());
  const evidence = turn();
  writer.start("prompt", evidence);
  delta(evidence, "reply");
  const before = readFileSync(writer.path, "utf8");
  failFactoryReplyWrites(t, 1);
  const truncate = t.mock.method(fs, "ftruncateSync", () => {
    throw Object.assign(new Error("Simulated rollback failure"), { code: "EIO" });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => writer.finish(), { code: "ENOSPC" });
    assert.ok(readFileSync(writer.path, "utf8").startsWith(before + '{"id":'));
  } finally {
    truncate.mock.restore();
    syncBuiltinESMExports();
  }

  const settled = factoryMessages.live(writer.path);
  writer.close();
  assert.equal(readFileSync(writer.path, "utf8"), before + JSON.stringify(settled) + "\n");
});

for (const recovered of [true, false]) {
  test(`close makes one final rollback attempt when cleanup ${recovered ? "recovers" : "still fails"}`, (t) => {
    const writer = openFactoryTranscript(tempDir("factory-final-rollback-"), key);
    t.after(() => writer.close());
    const evidence = turn();
    writer.start("initial café prompt", evidence);
    delta(evidence, "settled reply");
    const original = readFileSync(writer.path);
    failFactoryReplyWrites(t, 2);
    const truncate = fs.ftruncateSync;
    let attempts = 0;
    const rollback = t.mock.method(fs, "ftruncateSync", (fd: number, offset?: number) => {
      attempts++;
      if (attempts === 2 || (attempts === 3 && !recovered)) {
        throw Object.assign(new Error("Simulated rollback failure"), { code: "EIO" });
      }
      truncate(fd, offset);
    });
    syncBuiltinESMExports();
    t.after(() => { rollback.mock.restore(); syncBuiltinESMExports(); });

    assert.throws(() => writer.finish(), { code: "ENOSPC" });
    assert.deepEqual(readFileSync(writer.path), original);
    assert.throws(() => writer.close(), { code: "ENOSPC" });
    const final = readFileSync(writer.path);
    if (recovered) {
      assert.deepEqual(final, original);
    } else {
      assert.deepEqual(final.subarray(0, original.length), original);
      assert.ok(final.length > original.length);
    }
    assert.equal(factoryMessages.live(writer.path), null);
    assert.throws(() => fstatSync(rollback.mock.calls[0]!.arguments[0]), { code: "EBADF" });
    writer.close();
    assert.deepEqual(rollback.mock.calls.map((call) => call.arguments[1]), [original.length, original.length, original.length]);
  });
}

test("private messages retract, split credentials are withheld, and evidence is bounded", () => {
  const writer = openFactoryTranscript(tempDir("factory-long-"), key);
  const evidence = turn();
  writer.start("visible input", evidence);
  delta(evidence, "Note: synthetic-fact");
  assert.equal(factoryMessages.live(writer.path)?.text, "Note: ");
  delta(evidence, "ory-credential ");
  delta(evidence, "\nAPI_KEY=not-a-recognizable-token ");
  delta(evidence, "\npublic line ");
  assert.match(factoryMessages.live(writer.path)?.text ?? "", /public line/);
  evidence.observe({ type: "thinking_text_delta", messageId: "b", textDelta: "hidden reasoning" });
  replace(evidence, "m", "not for the reader", "llm_only");
  delta(evidence, "late private text ", "m");
  delta(evidence, "retracted response ", "r");
  evidence.observe({ type: "assistant_message_retracted", messageId: "r" });
  delta(evidence, "retracted replay ", "r");
  tool(evidence, "private-tool", "Execute", { modelOnly: true });
  result(evidence, "private-tool");
  for (let i = 0; i <= 200; i++) {
    delta(evidence, "long ".repeat(2048), `msg-${i}`);
    tool(evidence, `tool-${i}`, "private-custom-tool-name");
  }
  writer.close();
  const assistant = factoryMessages.initial(writer.path).messages[1]!;
  assert.ok(assistant.text.length <= MAX_FACTORY_PROSE);
  assert.match(assistant.text, /truncated/);
  assert.ok(assistant.tools.length <= MAX_FACTORY_TOOLS);
  assert.ok(assistant.tools.every(t => t.name === "Droid tool" && t.activity?.state === "unconfirmed"));
  assert.doesNotMatch(readFileSync(writer.path, "utf8"), /synthetic-fact|not-a-recognizable-token|hidden reasoning|late private|not for the reader|retracted|opaque-|private-tool|private-custom-tool-name/);
});

test("only a correlated native terminal event confirms a tool result", () => {
  const evidence = turn();
  tool(evidence, "one");
  tool(evidence, "two", "Read");
  tool(evidence, "three", "Edit");
  tool(evidence, "one");
  evidence.observe({ type: "tool_execution_phase_changed", toolUseId: "two", toolName: "Read", phase: "executing" });
  const update = (type: string, fields: Record<string, unknown>, toolName = "Execute") =>
    evidence.observe({ type: "tool_progress_update", toolUseId: "one", toolName, update: { type, ...fields } });
  update("status", { status: "untrusted progress detail" });
  assert.equal(evidence.project("turn")?.tools[0]?.activity?.state, "progress");
  update("message", { text: "first chunk" });
  const partial = evidence.project("turn");
  update("message", { text: "second chunk" });
  update("tool_result", { exitCode: 7, fullOutput: "first chunksecond chunk" });
  update("tool_result", { exitCode: 0 }, "Read");
  result(evidence, "missing");
  result(evidence, "three", { modelOnly: true });
  assert.strictEqual(evidence.project("turn"), partial);
  assert.deepEqual(partial?.tools.map(t => t.activity?.state), ["output", "running", "invoked"]);
  result(evidence, "one");
  result(evidence, "one", { isError: false });
  result(evidence, "two", { isError: false });
  assert.deepEqual(evidence.project("turn", true)?.tools.map(t => t.activity), [
    { state: "failed", exitCode: 7 }, { state: "result", exitCode: undefined }, { state: "unconfirmed" },
  ]);
  assert.doesNotMatch(JSON.stringify(evidence.project("turn", true)), /chunk|opaque-|missing|untrusted progress detail/);
});

test("Factory refuses links and public files before writing transcript data", () => {
  const home = tempDir("factory-private-");
  const file = join(home, "mission-transcript.jsonl");
  writeFileSync(file, "existing", { mode: 0o600 });
  chmodSync(file, 0o644);
  assert.throws(() => openFactoryTranscript(home, key), /private/);
  chmodSync(file, 0o600);
  const other = tempDir("factory-other-");
  linkSync(file, join(other, "mission-transcript.jsonl"));
  assert.throws(() => openFactoryTranscript(other, key), /private/);
  const linked = tempDir("factory-linked-");
  symlinkSync(file, join(linked, "mission-transcript.jsonl"));
  assert.throws(() => openFactoryTranscript(linked, key), { code: "ELOOP" });
  assert.equal(readFileSync(file, "utf8"), "existing");
});

test("factory prose redacts Basic credentials and generic token fields but keeps ordinary prose", () => {
  const mark = "[Factory output redacted]";
  const secrets = [
    "Basic dXNlcjpwYXNzd29yZDEyMw==",
    "Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ",
    'curl -H "X: Basic dXNlcjpwYXNz"',
    '{"token": "synthetic-value"}',
    '{"authToken":"synthetic-value"}',
    "{'token' = 'synthetic-value'}",
    '"sessionToken": "synthetic-value"',
    "Basic YTpi",
    "Basic dGVzdDoxMjPCow==",
    "Basic OnA=",
    "Basic OnA",
    "Basic YTpi.",
    "Basic dXNlcjo=",
    "Basic dXNlcjpwYXNzd29yZDEyMw",
    "Basic Zm9vOmJhcg",
  ];
  for (const secret of secrets) {
    assert.equal(factoryProse(secret, key), mark, secret);
    assert.equal(factoryProse(`before\n${secret}\nafter`, key), `before\n${mark}\nafter`, secret);
    // A streamed snapshot ends mid-value: the held last word must not let the line through.
    assert.equal(factoryProse(`${secret} tail`, key, true), mark, secret);
  }
  assert.equal(factoryProse('{"token": "synthetic-value', key, true), mark);
  const prose = [
    "Basic authentication is discouraged.",
    "Basic Authentication overview",
    "This is a basic configuration of the token bucket.",
    "Basic TypeScript tips",
    "Basic XMLHttpRequest usage",
    "Basic HTTPS",
    "Basic HTTP auth with OAuth",
    "Basic JavaScript",
    "Basic Zm9v",
    "Basic abcd efgh",
    "The token: a short explanation without quotes.",
    "Use the word \"token\" sparingly in prose.",
  ];
  for (const line of prose) {
    assert.equal(factoryProse(line, key), line);
    assert.equal(factoryProse(line + " done", key, true), line + " ");
  }
});
