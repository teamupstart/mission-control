import assert from "node:assert/strict";
import { appendFileSync, chmodSync, linkSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { factoryMessages, openFactoryTranscript } from "../src/server/factory-droid/transcript.ts";
import { tempDir } from "./temp-root.mjs";

test("Factory joins consecutive deltas per block and keeps append offsets across resume", () => {
  const home = tempDir("factory-transcript-");
  const writer = openFactoryTranscript(home);
  const { path } = writer;
  writer.user("first\nprompt");
  writer.assistant({ messageId: "a", blockIndex: 0, text: "hello " });
  writer.assistant({ messageId: "a", blockIndex: 0, text: "there" });
  writer.assistant({ messageId: "a", blockIndex: 1, text: "next block" });
  writer.assistant({ messageId: "b", blockIndex: 1, text: "last" });
  writer.finish();
  writer.close();
  writer.close();
  assert.throws(() => writer.user("late"), /closed/);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const initial = factoryMessages.initial(path);
  assert.deepEqual(initial.messages.map(m => [m.role, m.text]), [
    ["user", "first\nprompt"], ["assistant", "hello there"], ["assistant", "next block"], ["assistant", "last"],
  ]);
  assert.equal(new Set(initial.messages.map(m => m.id)).size, 4);

  appendFileSync(path, '{"role":"assistant","text":"partial');
  const resumed = openFactoryTranscript(home);
  resumed.user("second prompt");
  resumed.assistant({ messageId: "c", blockIndex: 0, text: "unfinished" });
  resumed.close();
  const appended = factoryMessages.appended(path, initial.pos);
  assert.deepEqual(appended.messages.map(m => m.text), ["second prompt", "unfinished"]);
  assert.deepEqual(factoryMessages.initial(path).messages, [...initial.messages, ...appended.messages]);
});

test("Factory flushes large text blocks without duplicating the final chunk", () => {
  const writer = openFactoryTranscript(tempDir("factory-long-"));
  const text = "x".repeat(256 * 1024);
  writer.assistant({ messageId: "a", blockIndex: 0, text });
  assert.equal(factoryMessages.initial(writer.path).messages[0]?.text, text);
  writer.assistant({ messageId: "a", blockIndex: 0, text: "end" });
  writer.finish();
  writer.close();
  assert.equal(factoryMessages.initial(writer.path).messages.map(m => m.text).join(""), text + "end");
});

test("Factory refuses links and public files before writing transcript data", () => {
  const home = tempDir("factory-private-");
  const file = join(home, "mission-transcript.jsonl");
  writeFileSync(file, "existing", { mode: 0o600 });
  chmodSync(file, 0o644);
  assert.throws(() => openFactoryTranscript(home), /private/);
  chmodSync(file, 0o600);
  const other = tempDir("factory-other-");
  linkSync(file, join(other, "mission-transcript.jsonl"));
  assert.throws(() => openFactoryTranscript(other), /private/);
  const linked = tempDir("factory-linked-");
  symlinkSync(file, join(linked, "mission-transcript.jsonl"));
  assert.throws(() => openFactoryTranscript(linked), { code: "ELOOP" });
  assert.equal(readFileSync(file, "utf8"), "existing");
});
